// Recovery workflow (runs after assignment, independently of the phone call).
//
//   take_snapshot -> make_plan -> execute_plan -> verify_recovery -> write_report   (LangGraph)
//                      \-> escalate_incident (no safe/feasible action, or execution/verification failed)
//
// - snapshot: fresh read-only evidence from the Docker MCP for both compute resources
// - plan: Nemotron Ultra (thinking on) proposes the approved operations; code validates them
//   (runaway process must be observed and not a job; job moves must keep both resources <= 90 %)
// - execute: Restricted Docker Control API; each action recorded as AI-executed on behalf of the
//   assigned technician (record_recovery_action)
// - verify: SpacetimeDB's verify_and_resolve on fresh telemetry (< 50 % CPU stable for 60 s)
// - report: Nemotron Ultra writes the final incident report (emailed in Phase 6)
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { chatModel } from '../llm.ts';
import { stdb, ReducerError, tsToDate } from '../stdb.ts';
import { centralMinuteOfDay, centralOffsetMinutes } from '../../../spacetimedb/src/time.ts';
import { eventLogger, type EventLogger } from '../events.ts';
import { callMcp } from '../mcp/clients.ts';
import { computeResources } from '../config.ts';
import { controlRequest, startControlApi, type ControlApi, type Operation } from '../control/api.ts';
import { BALANCE_LIMIT, planBalance, validateMoves, type Move, type ResourceLoad } from './balance.ts';
import { startTelemetry } from '../telemetry.ts';
import type { IncidentRow } from '../agents/types.ts';
import { sendIncidentEmail } from '../email.ts';

// ------------------------------------------------------------------ shared Control API instance
let controlApi: Promise<ControlApi> | null = null;
export const getControlApi = () => (controlApi ??= startControlApi());

// ------------------------------------------------------------------ snapshot types
type Proc = { host_pid: number; cpu_percent: number; command: string; job: { id: string; share: number } | null };
type Snapshot = {
  loads: ResourceLoad[];
  processes: Record<string, Proc[]>;
  stats: Record<string, { cpu_percent: number; memory_percent: number }>;
  health: Record<string, { running: boolean; health: string }>;
};

const PlannedAction = z.object({
  operation: z.enum(['kill_process', 'move_job', 'stop_job', 'restart_container']),
  resource: z.string().describe('Resource the action runs on (for move_job: the source resource)'),
  command: z.string().describe('kill_process only: exact command name of the process, e.g. "yes"; otherwise ""'),
  job_id: z.string().describe('move_job/stop_job only; otherwise ""'),
  to: z.string().describe('move_job only: destination resource; otherwise ""'),
});
const Plan = z.object({
  actions: z.array(PlannedAction).describe('Ordered approved operations; empty if no action is needed'),
  expected_outcome: z.string(),
  rationale: z.string(),
});
type Plan = z.infer<typeof Plan>;

const Report = z.object({
  subject: z.string(),
  summary: z.string().describe('Two or three sentences for the administrator'),
  body: z.string().describe('Plain-text report: warning, root cause, severity, technician, actions (AI-executed on behalf of the technician), before/after measurements, verification, timeline'),
});

const RState = Annotation.Root({
  incidentId: Annotation<number>,
  workflowId: Annotation<string>,
  requestedBy: Annotation<string>,
  incident: Annotation<(IncidentRow & { recommendedAction: string | null; rootCause: string | null; severity: string | null }) | null>,
  snapshot: Annotation<Snapshot | null>,
  plan: Annotation<Plan | null>,
  operations: Annotation<Operation[]>,
  escalation: Annotation<string | null>,
  executed: Annotation<Array<{ op: Operation; ok: boolean; summary: string }>>,
  verification: Annotation<string | null>,
  resolved: Annotation<boolean>,
  report: Annotation<z.infer<typeof Report> | null>,
});
type RS = typeof RState.State;

const loggers = new Map<string, EventLogger>();
const logFor = (s: RS) => loggers.get(s.workflowId)!;

// ------------------------------------------------------------------ nodes
async function snapshotNode(s: RS): Promise<Partial<RS>> {
  const [incident] = await stdb.sql<any>(`SELECT * FROM incident WHERE incident_id = ${Number(s.incidentId)}`);
  if (!incident) throw new Error(`incident ${s.incidentId} not found`);
  if (incident.status === 'resolved') throw new Error(`${incident.code} is already resolved`);
  if (incident.assignedWorkerId == null) throw new Error(`${incident.code} has no assigned technician`);
  const log = logFor(s);
  await stdb.call('set_incident_status', [incident.incidentId, 'recovering', `Recovery workflow ${s.workflowId} (${s.requestedBy})`]);
  await log('risk_remediation', 'stage', `Preparing recovery for ${incident.code} on behalf of Worker ${incident.assignedWorkerId}`);

  if (incident.category !== 'compute') return { incident, snapshot: { loads: [], processes: {}, stats: {}, health: {} } };
  const snap: Snapshot = { loads: [], processes: {}, stats: {}, health: {} };
  await Promise.all(
    computeResources.map(async (r) => {
      const [stats, procs, health] = (await Promise.all([
        callMcp('docker', 'container_stats', { container: r }),
        callMcp('docker', 'container_processes', { container: r }),
        callMcp('docker', 'container_health', { container: r }),
      ])) as any[];
      snap.stats[r] = { cpu_percent: stats.cpu_percent, memory_percent: stats.memory_percent };
      snap.processes[r] = procs.processes;
      snap.health[r] = { running: health.running, health: health.health };
      snap.loads.push({ resource: r, measuredCpu: stats.cpu_percent, jobs: procs.processes.filter((p: Proc) => p.job?.id).map((p: Proc) => ({ id: p.job!.id, share: p.job!.share })) });
    }),
  );
  snap.loads.sort((a, b) => a.resource.localeCompare(b.resource));
  await log('risk_remediation', 'tool_result', 'Fresh snapshot via Docker MCP (read-only)', {
    cpu: snap.stats,
    jobs: Object.fromEntries(snap.loads.map((l) => [l.resource, l.jobs.map((j) => `${j.id}:${j.share}%`)])),
  });
  return { incident, snapshot: snap };
}

/** Non-job processes using meaningful CPU (runaway candidates). */
function runaways(snap: Snapshot, resource: string): Proc[] {
  return (snap.processes[resource] ?? []).filter((p) => !p.job && p.cpu_percent >= 20 && !/(^|\/)node( |$)|server\.js/.test(p.command));
}

async function planNode(s: RS): Promise<Partial<RS>> {
  const inc = s.incident!;
  const snap = s.snapshot!;
  const log = logFor(s);
  if (inc.category !== 'compute') {
    // Simulated facility incident: the "repair" is a technician's physical response (modeled).
    return { plan: { actions: [], expected_outcome: 'Technician-performed facility response (simulated system)', rationale: 'No automated action exists for physical facility systems' }, operations: [] };
  }
  const resource = inc.resourceId!;
  const cpuNow = snap.stats[resource]?.cpu_percent ?? 0;
  const runaway = runaways(snap, resource);
  // Prefer a placement that also clears the warning (<= 80 %), otherwise accept the 90 % limit.
  const comfortable = planBalance(snap.loads, 80);
  const balance = comfortable.feasible ? comfortable : planBalance(snap.loads);

  // Deterministic facts handed to the planner (and used to validate its answer).
  const facts = {
    incident: { code: inc.code, type: inc.incidentType, resource, root_cause: inc.rootCause, recommended_action: inc.recommendedAction },
    current_cpu: Object.fromEntries(Object.entries(snap.stats).map(([k, v]) => [k, v.cpu_percent])),
    runaway_candidates: runaway.map((p) => ({ command: p.command.split(/\s+/)[0].split('/').pop(), cpu_percent: p.cpu_percent })),
    jobs: Object.fromEntries(snap.loads.map((l) => [l.resource, l.jobs])),
    balance_check: balance.feasible ? { feasible: true, example_moves: balance.moves, projected: balance.projected } : { feasible: false, reason: balance.reason },
    limit_percent: BALANCE_LIMIT,
  };

  if (!runaway.length && cpuNow < 50 && inc.incidentType === 'cpu_overload') {
    await log('risk_remediation', 'decision', `No action needed: ${resource} CPU is already ${cpuNow}%; proceeding to verification`);
    return { plan: { actions: [], expected_outcome: 'Already recovered', rationale: `CPU ${cpuNow}% with no runaway process` }, operations: [] };
  }
  if (!runaway.length && inc.incidentType === 'cpu_overload' && !balance.feasible) {
    const escalation =
      `Load balancing cannot bring both compute resources to <= ${BALANCE_LIMIT}% CPU: ${balance.reason}. ` +
      `Current load: ${Object.entries(balance.current).map(([k, v]) => `${k} ${v}%`).join(', ')}. ` +
      'Administrator action needed: call back to terminate specific jobs/processes, or consider adding a new compute resource.';
    await log('risk_remediation', 'decision', 'No feasible load-balancing placement — escalating to administrator', { balance });
    return { plan: null, operations: [], escalation };
  }

  await log('risk_remediation', 'stage', 'Planning recovery with Nemotron Ultra');
  const plan = await chatModel('remediation', { maxTokens: 6000 })
    .withStructuredOutput(Plan, { method: 'jsonSchema' })
    .invoke([
      new SystemMessage(
        'You are the Risk & Remediation Agent executing an authorized recovery on behalf of the assigned technician. ' +
          'Use ONLY these operations: kill_process (non-job runaway process, by command name), move_job (migrate a job to the other resource), stop_job (last resort), restart_container (unresponsive resource). ' +
          `After the plan, every compute resource must be at or below ${BALANCE_LIMIT}% CPU. Prefer the fewest, least disruptive actions. Never kill job processes or the job runner (node).`,
      ),
      new HumanMessage(`Facts:\n${JSON.stringify(facts)}\nReturn the recovery plan.`),
    ]);

  // ---------------- validation (code has the final word)
  const ops: Operation[] = [];
  const problems: string[] = [];
  const moves: Move[] = [];
  for (const a of plan.actions) {
    if (a.operation === 'kill_process') {
      const known = runaways(snap, a.resource).map((p) => p.command.split(/\s+/)[0].split('/').pop());
      if (!known.includes(a.command)) problems.push(`kill_process "${a.command}" on ${a.resource} is not an observed runaway process`);
      else ops.push({ operation: 'kill_process', resource: a.resource, command: a.command });
    } else if (a.operation === 'move_job') {
      moves.push({ jobId: a.job_id, from: a.resource, to: a.to });
    } else if (a.operation === 'stop_job') {
      problems.push('stop_job is reserved for operator requests (administrator call-back)');
    } else if (a.operation === 'restart_container') {
      if (inc.incidentType !== 'app_failure') problems.push('restart_container is only approved for application failures');
      else ops.push({ operation: 'restart_container', resource: a.resource });
    }
  }
  if (moves.length) {
    const v = validateMoves(snap.loads, moves);
    if (!v.ok) problems.push(`proposed job moves rejected: ${v.reason}`);
    else for (const m of moves) ops.push({ operation: 'move_job', from: m.from, to: m.to, jobId: m.jobId });
  }
  if (runaway.length && !ops.some((o) => o.operation === 'kill_process')) problems.push('a runaway process is present but the plan does not stop it');

  if (problems.length) {
    // Guardrail: fall back to the deterministic plan.
    const fallback: Operation[] = runaway.length
      ? [...new Set(runaway.map((p) => p.command.split(/\s+/)[0].split('/').pop()!))].map((command) => ({ operation: 'kill_process' as const, resource, command }))
      : balance.feasible
        ? balance.moves.map((m) => ({ operation: 'move_job' as const, from: m.from, to: m.to, jobId: m.jobId }))
        : [];
    await log('risk_remediation', 'decision', 'Guardrails replaced the model plan with the deterministic plan', { problems, model_plan: plan, fallback });
    return { plan, operations: fallback };
  }
  await log('risk_remediation', 'decision', `Recovery plan: ${ops.map(describe).join('; ') || 'no action'}`, { plan });
  return { plan, operations: ops };
}

function describe(op: Operation): string {
  switch (op.operation) {
    case 'kill_process':
      return `terminate "${op.command}" on ${op.resource}`;
    case 'move_job':
      return `move job ${op.jobId} ${op.from} -> ${op.to}`;
    case 'stop_job':
      return `stop job ${op.jobId} on ${op.resource}`;
    case 'restart_container':
      return `restart ${op.resource}`;
  }
}

async function executeNode(s: RS): Promise<Partial<RS>> {
  const inc = s.incident!;
  const log = logFor(s);
  const api = await getControlApi();
  const executed: RS['executed'] = [];
  for (const op of s.operations) {
    await log('risk_remediation', 'tool_call', `Control API: ${describe(op)}`, op);
    let ok = false;
    let summary: string;
    try {
      const r = await controlRequest(api, op);
      ok = r.ok;
      summary = r.summary;
    } catch (e) {
      summary = (e as Error).message;
    }
    executed.push({ op, ok, summary });
    const target = op.operation === 'move_job' ? `${op.jobId}: ${op.from} -> ${op.to}` : `${'command' in op ? op.command : 'jobId' in op ? op.jobId : ''} on ${op.resource}`;
    await stdb.call('record_recovery_action', [inc.incidentId, s.requestedBy, op.operation, target, JSON.stringify(op), true, ok, summary]);
    if (!ok) {
      return { executed, escalation: `Recovery action failed (${describe(op)}): ${summary}` };
    }
  }
  if (!s.operations.length) await log('risk_remediation', 'stage', 'No recovery action required');
  return { executed };
}

const VERIFY_TIMEOUT_MS = 180_000;

async function verifyNode(s: RS): Promise<Partial<RS>> {
  const inc = s.incident!;
  const log = logFor(s);
  await log('coordination', 'stage', 'Verifying recovery on fresh telemetry (needs 60 s stable)');
  if (inc.category === 'compute') await ensureFreshTelemetry(log);
  const deadline = Date.now() + VERIFY_TIMEOUT_MS;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const summary = s.executed.length ? `After ${s.executed.map((e) => e.summary).join('; ')}` : 'Recovered without intervention';
      // After load balancing the target is <= 90 % (balancing limit); otherwise the type's condition.
      const criterion = s.executed.some((e) => e.op.operation === 'move_job') && inc.incidentType === 'cpu_overload' ? 'balanced' : '';
      await stdb.call('verify_and_resolve', [inc.incidentId, summary.slice(0, 400), criterion]);
      const [after] = await stdb.sql<any>(`SELECT verification_result FROM incident WHERE incident_id = ${inc.incidentId}`);
      return { resolved: true, verification: after?.verificationResult ?? 'verified' };
    } catch (e) {
      if (!(e instanceof ReducerError)) throw e;
      const msg = e.message.replace(/^verify_and_resolve:\s*/, '');
      if (msg !== last) await log('coordination', 'message', `Not yet verified: ${msg}`);
      last = msg;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  return { resolved: false, verification: last, escalation: `Recovery could not be verified within ${VERIFY_TIMEOUT_MS / 1000}s: ${last}` };
}

let localTelemetry: (() => void) | null = null;
/** Verification needs fresh samples; start telemetry in this process if none are arriving. */
async function ensureFreshTelemetry(log: EventLogger) {
  const rows = await stdb.sql<{ lastSampleAt: any }>('SELECT last_sample_at FROM compute_resource');
  const freshest = Math.max(0, ...rows.map((r) => tsToDate(r.lastSampleAt)?.getTime() ?? 0));
  if (Date.now() - freshest > 15_000 && !localTelemetry) {
    await log('system', 'stage', 'No fresh telemetry from another runtime — starting telemetry in this process');
    localTelemetry = startTelemetry();
  }
}

async function escalateNode(s: RS): Promise<Partial<RS>> {
  const inc = s.incident!;
  await stdb.call('escalate_incident', [inc.incidentId, s.escalation!.slice(0, 1000)]);
  return {};
}

async function reportNode(s: RS): Promise<Partial<RS>> {
  const log = logFor(s);
  const [inc] = await stdb.sql<any>(`SELECT * FROM incident WHERE incident_id = ${s.incidentId}`);
  const [tech] = await stdb.sql<any>(`SELECT worker_id, name, job_title FROM technician WHERE worker_id = ${Number(inc.assignedWorkerId ?? s.incident!.assignedWorkerId)}`);
  const actions = await stdb.sql<any>(`SELECT action, target, ai_executed, succeeded, result, requested_by FROM recovery_action WHERE incident_id = ${s.incidentId}`);
  // All facts are formatted by code (times, labels); the model only writes the prose.
  const fmtTime = (ts: unknown) => {
    const d = tsToDate(ts);
    if (!d) return null;
    const m = centralMinuteOfDay(d.getTime());
    const zone = centralOffsetMinutes(d.getTime()) === -300 ? 'CDT' : 'CST';
    return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC (${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')} ${zone})`;
  };
  const metrics = (m: any) =>
    m ? { cpu_utilization_percent: m.cpuPercent, memory_utilization_percent: m.memoryPercent, disk_available_percent: m.diskAvailablePercent, healthy: m.healthy } : null;
  const outcome = inc.status === 'resolved' ? 'RESOLVED' : 'ESCALATED — still open';
  const facts = {
    outcome,
    incident: {
      code: inc.code,
      title: inc.title,
      resource: inc.resourceId,
      original_warning: inc.originalWarning,
      root_cause: inc.rootCause,
      severity: inc.severity,
      priority: inc.priority,
      escalation_reason: inc.escalationReason,
      created: fmtTime(inc.createdAt),
      resolved: fmtTime(inc.resolvedAt),
    },
    assigned_technician: tech ? `Worker ${tech.workerId}, ${tech.name} (${tech.jobTitle})` : null,
    recovery_actions: actions.map((a: any) => ({ action: a.action, target: a.target, executed_by: a.aiExecuted ? 'AI agent on behalf of the assigned technician' : 'technician', requested_by: a.requestedBy, succeeded: a.succeeded, result: a.result })),
    measurements_before: metrics(inc.beforeMetrics),
    measurements_after: metrics(inc.afterMetrics),
    verification: inc.verificationResult ?? s.verification,
  };
  await log('coordination', 'stage', 'Writing the final incident report');
  const report = await chatModel('remediation', { maxTokens: 6000 })
    .withStructuredOutput(Report, { method: 'jsonSchema' })
    .invoke([
      new SystemMessage(
        'You write data center incident reports for the administrator of NorthMark Compute & Cloud. Use only the facts given. ' +
          'State clearly that recovery actions were AI-executed by the system on behalf of the assigned technician (not physical repairs by a person). ' +
          'Include before/after measurements (use the field names exactly: disk_available_percent is AVAILABLE space) and the verification result. Copy times exactly as given; never convert or invent them. ' +
          'Subject format: "[OUTCOME] CODE — title on resource" (e.g. "[RESOLVED] INC-0001 — High CPU utilization on compute-1"). ' +
          'Summary: what happened, what the AI did on whose behalf, and the verified result. Refer to people by name or worker ID, never with gendered pronouns.',
      ),
      new HumanMessage(JSON.stringify(facts)),
    ]);
  await log('coordination', 'message', `Final incident report: ${report.subject}`, report);
  // Email the administrator: final report when resolved, capacity/escalation notice otherwise.
  const kind = inc.status === 'resolved' ? 'final_report' : 'escalation';
  const sent = await sendIncidentEmail(s.incidentId, kind);
  await log('coordination', 'stage', `Administrator email (${kind}): ${sent}`);
  return { report };
}

// ------------------------------------------------------------------ graph
export const recoveryGraph = new StateGraph(RState)
  .addNode('take_snapshot', snapshotNode)
  .addNode('make_plan', planNode)
  .addNode('execute_plan', executeNode)
  .addNode('verify_recovery', verifyNode)
  .addNode('escalate_incident', escalateNode)
  .addNode('write_report', reportNode)
  .addEdge(START, 'take_snapshot')
  .addEdge('take_snapshot', 'make_plan')
  .addConditionalEdges('make_plan', (s: RS) => (s.escalation ? 'escalate_incident' : 'execute_plan'), ['escalate_incident', 'execute_plan'])
  .addConditionalEdges('execute_plan', (s: RS) => (s.escalation ? 'escalate_incident' : 'verify_recovery'), ['escalate_incident', 'verify_recovery'])
  .addConditionalEdges('verify_recovery', (s: RS) => (s.resolved ? 'write_report' : 'escalate_incident'), ['write_report', 'escalate_incident'])
  .addEdge('escalate_incident', 'write_report')
  .addEdge('write_report', END)
  .compile();

export type RecoveryResult = {
  workflowId: string;
  incidentCode: string;
  resolved: boolean;
  escalation: string | null;
  executed: RS['executed'];
  verification: string | null;
  report: z.infer<typeof Report> | null;
  durationMs: number;
};

const running = new Map<number, Promise<RecoveryResult>>();

/** Starts (or joins) the recovery workflow for an assigned incident. */
export function startRecovery(incidentId: number, requestedBy = 'agent'): Promise<RecoveryResult> {
  const existing = running.get(incidentId);
  if (existing) return existing;
  const workflowId = `rec-${incidentId}-${Date.now().toString(36)}`;
  const log = eventLogger(workflowId, incidentId);
  loggers.set(workflowId, log);
  const started = Date.now();
  const p = (async () => {
    try {
      const f = await recoveryGraph.invoke(
        { incidentId, workflowId, requestedBy, incident: null, snapshot: null, plan: null, operations: [], escalation: null, executed: [], verification: null, resolved: false, report: null },
        { recursionLimit: 20 },
      );
      const result: RecoveryResult = {
        workflowId,
        incidentCode: f.incident!.code,
        resolved: f.resolved,
        escalation: f.escalation,
        executed: f.executed,
        verification: f.verification,
        report: f.report,
        durationMs: Date.now() - started,
      };
      await log('system', 'stage', `Recovery workflow ${result.resolved ? 'resolved the incident' : 'escalated the incident'} in ${(result.durationMs / 1000).toFixed(1)}s`);
      return result;
    } catch (e) {
      await log('system', 'error', `Recovery workflow failed: ${(e as Error).message}`);
      throw e;
    } finally {
      running.delete(incidentId);
      loggers.delete(workflowId);
    }
  })();
  running.set(incidentId, p);
  return p;
}
