// Chat API for the dashboard's AI sidebar — same brain as the phone agent.
//
// The caller proves who they are with their own SpacetimeDB token: the runtime reads the per-user
// `my_account` view AS that identity, so a request can't impersonate another user. Technicians
// can ask anything; actions that change compute resources are limited to the administrator and
// compute-hardware technicians.
import { stdb } from './stdb.ts';
import { runIncidentWorkflow } from './workflow.ts';
import { authorize, liveInventory, operatorAction, toOperation } from './recovery/operator.ts';
import {
  classifyIntent,
  extractOperatorRequest,
  healthSummary,
  incidentNeedingAssignment,
  latestResolved,
  mentionedResource,
  resourceName,
  warningWords,
  whoIsHandling,
} from './assistant.ts';

export type Account = { email: string; name: string; role: string; workerId: number | null };
export type ChatReply = { reply: string; incidentId?: number; followActivity?: boolean; jobId?: string };

/** Pending "fix this" workflows whose final confirmation the chat polls for. */
const jobs = new Map<string, { done: boolean; reply?: string; incidentId: number; createdAt: number }>();

export async function authenticate(token: string | undefined): Promise<Account | null> {
  if (!token) return null;
  try {
    const [acct] = await stdb.sqlAs<Account>(token, 'SELECT * FROM my_account');
    return acct ?? null;
  } catch {
    return null;
  }
}

export async function handleChat(acct: Account, message: string): Promise<ChatReply> {
  const text = message.trim().slice(0, 500);
  const who = acct.role === 'admin' ? 'admin' : `worker ${acct.workerId}`;
  const { intent } = await classifyIntent(text);
  switch (intent) {
    case 'health':
      return { reply: await healthSummary() };
    case 'who_handling':
      return { reply: await whoIsHandling() };
    case 'latest_resolved':
      return { reply: await latestResolved() };
    case 'goodbye':
      return { reply: 'Anytime. The agents keep watching the data center.' };
    case 'resolve': {
      const resource = mentionedResource(text);
      const inc = await incidentNeedingAssignment(resource);
      if (!inc) {
        if (resource) {
          const [r] = await stdb.sql<any>(`SELECT * FROM compute_resource WHERE resource_id = '${resource}'`);
          const open = (await stdb.sql<any>('SELECT * FROM incident')).find((i) => i.resourceId === resource && i.status !== 'resolved');
          return {
            reply: open
              ? `${resourceName(resource)} already has ${open.code} (${warningWords(open.incidentType)}) in progress — status ${open.status}.`
              : `${resourceName(resource)} is ${r?.status ?? 'unknown'}: CPU ${r?.cpuPercent ?? '?'}%, memory ${r?.memoryPercent ?? '?'}%, ${r?.healthy ? 'health check passing' : 'health check failing'}. There is no active incident to investigate.`,
            incidentId: open ? open.incidentId : undefined,
          };
        }
        return { reply: 'There are no open incidents waiting for a technician right now.' };
      }
      const jobId = `job-${inc.incidentId}-${Date.now().toString(36)}`;
      const job: { done: boolean; reply?: string; incidentId: number; createdAt: number } = { done: false, incidentId: inc.incidentId, createdAt: Date.now() };
      jobs.set(jobId, job);
      runIncidentWorkflow(inc.incidentId, `${who} via chat`)
        .then((r) => {
          job.reply = r.outcome.assigned
            ? `I've assigned ${r.incidentCode} to Worker ${r.outcome.workerId}, ${r.outcome.name}. Root cause: ${r.report.root_cause} Recovery is running on their behalf — you'll get an email when it's verified. Follow it live in the Activity tab.`
            : `${r.incidentCode} is queued: ${r.outcome.reason}.`;
        })
        .catch((e) => (job.reply = `I couldn't complete the investigation: ${(e as Error).message}`))
        .finally(() => (job.done = true));
      return {
        reply: `${capitalize(warningWords(inc.incidentType))} warning detected on ${resourceName(inc.resourceId)} (${inc.code}). Investigating now — the three agents are working; watch them in the Activity tab.`,
        incidentId: inc.incidentId,
        followActivity: true,
        jobId,
      };
    }
    case 'operator_action': {
      const caller = acct.role === 'admin' ? ('admin' as const) : { workerId: acct.workerId! };
      const denied = await authorize(caller);
      if (denied) return { reply: `Sorry — ${denied}. Your role can view everything but cannot change compute resources.` };
      const inventory = await liveInventory();
      const op = toOperation(await extractOperatorRequest(text, inventory), inventory);
      if (!op) return { reply: `I couldn't match that to a running job or process. Jobs now: ${Object.entries(inventory).map(([r, v]) => `${r}: ${v.jobs.join(', ') || 'none'}`).join(' · ')}.` };
      const out = await operatorAction(caller, op);
      out.recovery?.catch(() => {});
      return { reply: `Done — ${out.result.summary}.${out.incidentCode ? ` ${out.incidentCode} is being re-checked and verified.` : ''}`, followActivity: !!out.incidentCode };
    }
    default:
      return { reply: 'I can report data center health, investigate a compute resource, get the right person to fix an incident, tell you who is handling one, show the latest resolved incident, or (for authorized roles) stop a job or process.' };
  }
}

export function pollJob(jobId: string): { done: boolean; reply?: string } | null {
  const job = jobs.get(jobId);
  if (!job) return null;
  if (job.done) setTimeout(() => jobs.delete(jobId), 60_000);
  for (const [id, j] of jobs) if (Date.now() - j.createdAt > 15 * 60_000) jobs.delete(id);
  return { done: job.done, reply: job.reply };
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
