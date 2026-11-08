// Phone conversation (Twilio webhooks). Short spoken confirmations; details go to SpacetimeDB.
//
//   /twilio/voice           greeting -> "What's your worker ID?"
//   /twilio/gather?step=id  worker ID (or "admin") — the only verification, per project decision
//   /twilio/gather?step=req request: health | resolve | who | latest | operator action | goodbye
//   /twilio/progress        while the agents work: speak milestones, then the assignment, hang up
import { config } from '../config.ts';
import { stdb } from '../stdb.ts';
import { agentBus, type BusEvent } from '../events.ts';
import { runIncidentWorkflow, type WorkflowResult } from '../workflow.ts';
import { operatorAction } from '../recovery/operator.ts';
import { callMcp } from '../mcp/clients.ts';
import { computeResources } from '../config.ts';
import {
  classifyIntent,
  extractOperatorRequest,
  healthSummary,
  incidentNeedingAssignment,
  latestResolved,
  lookupCaller,
  parseWorkerId,
  resourceName,
  warningWords,
  whoIsHandling,
  type Caller,
} from '../assistant.ts';
import { gather, twiml } from './twilio.ts';
import { speak } from './tts.ts';

const THANKS = 'Thank you for calling 404: Panic Not Found.';
const MAX_WAIT_MS = 120_000;

type WorkflowRun = {
  incidentCode: string;
  workflowId: string | null;
  milestones: string[];
  result?: WorkflowResult;
  error?: string;
  startedAt: number;
};
type CallState = { caller: Caller | null; idAttempts: number; turns: number; run?: WorkflowRun };
const calls = new Map<string, CallState>();

const state = (sid: string) => {
  let s = calls.get(sid);
  if (!s) calls.set(sid, (s = { caller: null, idAttempts: 0, turns: 0 }));
  return s;
};
const say = async (...lines: string[]) => (await Promise.all(lines.filter((l) => l.trim()).map((l) => speak(l)))).join('');
const askRequest = async (prompt: string) =>
  twiml(gather('/twilio/gather?step=req', await say(prompt), ['data center health', 'fix this', 'who is handling', 'latest resolved', 'stop job', 'compute one', 'compute two']));
const hangup = async (...lines: string[]) => twiml(`${await say(...lines)}<Hangup/>`);

async function endCall(sid: string) {
  calls.delete(sid);
  await stdb.call('call_ended', [sid]).catch(() => {});
}

// ------------------------------------------------------------------ entry points
export async function onIncomingCall(sid: string, from: string): Promise<string> {
  state(sid);
  await stdb.call('call_started', [sid, '']).catch((e) => console.error(`[call] call_started: ${e.message}`));
  console.log(`[call] ${sid} incoming from ${from.replace(/\d(?=\d{4})/g, '•')}`);
  return twiml(gather('/twilio/gather?step=id', await say("Welcome to 404: Panic Not Found. What's your worker ID?"), ['admin', 'worker ID'], { timeout: 8 }));
}

export async function onGather(sid: string, step: string, speech: string, digits: string): Promise<string> {
  const s = state(sid);
  console.log(`[call] ${sid} ${step}: "${speech}"${digits ? ` digits=${digits}` : ''}`);
  if (step === 'id') return identify(sid, s, speech, digits);
  if (!s.caller) return twiml(gather('/twilio/gather?step=id', await say("Sorry, what's your worker ID?"), ['admin']));
  return handleRequest(sid, s, speech);
}

async function identify(sid: string, s: CallState, speech: string, digits: string): Promise<string> {
  const id = parseWorkerId(speech, digits);
  const caller = id == null ? null : await lookupCaller(id);
  if (!caller || (caller.kind === 'technician' && !caller.active)) {
    if (++s.idAttempts >= 3) {
      await endCall(sid);
      return hangup("I couldn't find that worker ID.", THANKS);
    }
    const msg = id == null ? "Sorry, I didn't catch that. Please say or type your worker ID." : `I couldn't find worker ${id}. Please say your worker ID again.`;
    return twiml(gather('/twilio/gather?step=id', await say(msg), ['admin', 'worker ID'], { timeout: 8 }));
  }
  s.caller = caller;
  await stdb.call('call_started', [sid, caller.kind === 'admin' ? 'admin' : String(caller.workerId)]).catch(() => {});
  const first = caller.kind === 'admin' ? 'Hi, administrator.' : `Hi ${caller.name.split(' ')[0]}.`;
  return askRequest(`${first} How can I help?`);
}

async function handleRequest(sid: string, s: CallState, text: string): Promise<string> {
  if (++s.turns > 8) {
    await endCall(sid);
    return hangup(THANKS);
  }
  if (!text.trim()) return askRequest('Sorry, I didn\'t hear anything. How can I help?');
  const { intent } = await classifyIntent(text);
  switch (intent) {
    case 'health':
      return askRequest(`${await healthSummary()} Anything else?`);
    case 'who_handling':
      return askRequest(`${await whoIsHandling()} Anything else?`);
    case 'latest_resolved':
      return askRequest(`${await latestResolved()} Anything else?`);
    case 'resolve':
      return startResolve(sid, s);
    case 'operator_action':
      return operator(sid, s, text);
    case 'goodbye':
      await endCall(sid);
      return hangup(THANKS);
    default:
      return askRequest('I can report data center health, get the right person to fix an incident, tell you who is handling one, or stop a job or process. What would you like?');
  }
}

// ------------------------------------------------------------------ resolve: run the agents while the caller listens
async function startResolve(sid: string, s: CallState): Promise<string> {
  const inc = await incidentNeedingAssignment();
  if (!inc) return askRequest('There are no open incidents waiting for a technician right now. Anything else?');
  const who = s.caller!.kind === 'admin' ? 'admin' : `worker ${(s.caller as any).workerId}`;
  const run: WorkflowRun = { incidentCode: inc.code, workflowId: null, milestones: [], startedAt: Date.now() };
  s.run = run;

  const onEvent = (e: BusEvent) => {
    if (e.incidentId !== inc.incidentId) return;
    if (!run.workflowId && e.workflowId.startsWith('wf-')) {
      run.workflowId = e.workflowId;
      stdb.call('call_linked_workflow', [sid, e.workflowId]).catch(() => {});
    }
    if (e.workflowId !== run.workflowId) return;
    if (e.agent === 'investigation' && e.kind === 'decision' && e.summary.startsWith('Root cause identified')) run.milestones.push('Root cause identified.');
    if (e.agent === 'coordination' && e.kind === 'stage') run.milestones.push('Finding the right technician.');
  };
  agentBus.on('event', onEvent);
  runIncidentWorkflow(inc.incidentId, `${who} via phone`)
    .then((r) => (run.result = r))
    .catch((e) => (run.error = (e as Error).message))
    .finally(() => agentBus.off('event', onEvent));

  const label = warningWords(inc.incidentType);
  return twiml(`${await say(`${capitalize(label)} warning detected.`, `Investigating ${resourceName(inc.resourceId)}.`)}<Redirect method="POST">/twilio/progress</Redirect>`);
}

export async function onProgress(sid: string): Promise<string> {
  const s = calls.get(sid);
  const run = s?.run;
  if (!run) return hangup(THANKS);
  const lines = run.milestones.splice(0);
  if (run.result) {
    const o = run.result.outcome;
    await endCall(sid);
    // The call ends here; recovery continues independently (Phase 5).
    return o.assigned
      ? hangup(...lines, `I've assigned this incident to Worker ${o.workerId}, ${o.name}. You'll receive an email when the task is complete.`, THANKS)
      : hangup(...lines, 'No eligible technician is available right now, so the incident is queued and will be assigned as soon as someone is on duty.', THANKS);
  }
  if (run.error) {
    await endCall(sid);
    return hangup(`Sorry, I couldn't complete the investigation: ${run.error.slice(0, 120)}.`, THANKS);
  }
  if (Date.now() - run.startedAt > MAX_WAIT_MS) {
    await endCall(sid);
    return hangup('This is taking longer than expected. The investigation will continue and you will receive an email with the result.', THANKS);
  }
  return twiml(`${lines.length ? await say(...lines) : '<Pause length="2"/>'}<Redirect method="POST">/twilio/progress</Redirect>`);
}

// ------------------------------------------------------------------ operator actions (admin / compute technicians)
async function operator(sid: string, s: CallState, text: string): Promise<string> {
  const c = s.caller!;
  if (c.kind === 'technician' && c.specialty !== 'compute_hardware') {
    return askRequest(`Sorry, your role doesn't allow changes to compute resources. Anything else?`);
  }
  const inventory: Record<string, { jobs: string[]; processes: string[] }> = {};
  await Promise.all(
    computeResources.map(async (r) => {
      const p = (await callMcp('docker', 'container_processes', { container: r })) as any;
      inventory[r] = {
        jobs: p.processes.filter((x: any) => x.job?.id).map((x: any) => x.job.id),
        processes: p.processes.filter((x: any) => !x.job && x.cpu_percent >= 5 && !/node/.test(x.command)).map((x: any) => x.command.split(/\s+/)[0].split('/').pop()),
      };
    }),
  );
  const req = await extractOperatorRequest(text, inventory);
  const op =
    req.operation === 'stop_job' && inventory[req.resource]?.jobs.includes(req.job_id) ? { operation: 'stop_job', resource: req.resource, jobId: req.job_id }
    : req.operation === 'kill_process' && inventory[req.resource]?.processes.includes(req.command) ? { operation: 'kill_process', resource: req.resource, command: req.command }
    : req.operation === 'move_job' && inventory[req.resource]?.jobs.includes(req.job_id) && computeResources.includes(req.to) ? { operation: 'move_job', from: req.resource, to: req.to, jobId: req.job_id }
    : req.operation === 'restart_container' && computeResources.includes(req.resource) ? { operation: 'restart_container', resource: req.resource }
    : null;
  if (!op) return askRequest("Sorry, I couldn't match that to a job or process. Please say the job name and the compute resource, for example: stop job E T L batch A on compute two.");
  try {
    const out = await operatorAction(c.kind === 'admin' ? 'admin' : { workerId: c.workerId }, op);
    out.recovery?.catch((e) => console.error(`[call] recovery after operator action: ${(e as Error).message}`));
    await endCall(sid);
    return hangup(`Done. ${capitalize(speakable(out.result.summary))}.`, out.incidentCode ? `${out.incidentCode} is being re-checked, and you'll receive an email with the result.` : '', THANKS);
  } catch (e) {
    return askRequest(`Sorry, that action was refused: ${(e as Error).message.slice(0, 120)}. Anything else?`);
  }
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Makes control-API summaries readable aloud ("compute-2" -> "Compute Resource 2", drops PIDs). */
const speakable = (s: string) => s.replace(/compute-(\d+)/g, 'Compute Resource $1').replace(/\s*\(container PID[^)]*\)/g, '').replace(/-/g, ' ');

export async function onCallStatus(sid: string, status: string): Promise<void> {
  if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(status)) {
    calls.delete(sid);
    await stdb.call('call_ended', [sid]).catch(() => {});
    console.log(`[call] ${sid} ${status}`);
  }
}

export const twilioConfigured = () => !!config.TWILIO_AUTH_TOKEN && !!config.PUBLIC_BASE_URL;
