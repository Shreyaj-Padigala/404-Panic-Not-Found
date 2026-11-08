// Operator-requested actions (e.g. the administrator calling back to terminate a job or process
// after a capacity escalation). Role-checked, executed through the Restricted Docker Control API,
// recorded on the incident, then the recovery workflow re-plans and verifies.
import { stdb } from '../stdb.ts';
import { eventLogger } from '../events.ts';
import { controlRequest, OperationSchema, type Operation, type OperationResult } from '../control/api.ts';
import { getControlApi, startRecovery, type RecoveryResult } from './recover.ts';
import { OPEN_STATUSES } from '../../../spacetimedb/src/rules.ts';
import { callMcp } from '../mcp/clients.ts';
import { computeResources } from '../config.ts';

/** Live jobs and notable non-job processes per compute resource (read-only Docker MCP). */
export async function liveInventory(): Promise<Record<string, { jobs: string[]; processes: string[] }>> {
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
  return inventory;
}

/** Converts an extracted request into an approved Control API operation, or null if it doesn't match the live inventory. */
export function toOperation(req: { operation: string; resource: string; job_id: string; command: string; to: string }, inventory: Record<string, { jobs: string[]; processes: string[] }>) {
  return req.operation === 'stop_job' && inventory[req.resource]?.jobs.includes(req.job_id) ? { operation: 'stop_job', resource: req.resource, jobId: req.job_id }
    : req.operation === 'kill_process' && inventory[req.resource]?.processes.includes(req.command) ? { operation: 'kill_process', resource: req.resource, command: req.command }
    : req.operation === 'move_job' && inventory[req.resource]?.jobs.includes(req.job_id) && computeResources.includes(req.to) ? { operation: 'move_job', from: req.resource, to: req.to, jobId: req.job_id }
    : req.operation === 'restart_container' && computeResources.includes(req.resource) ? { operation: 'restart_container', resource: req.resource }
    : null;
}

export type Caller = 'admin' | { workerId: number };

/** Returns why the caller may not run this operation, or null if allowed. */
export async function authorize(caller: Caller): Promise<string | null> {
  if (caller === 'admin') return null;
  const [tech] = await stdb.sql<any>(`SELECT worker_id, name, specialty, active FROM technician WHERE worker_id = ${Number(caller.workerId)}`);
  if (!tech) return `worker ${caller.workerId} not found`;
  if (!tech.active) return `worker ${caller.workerId} is deactivated`;
  // Compute-resource operations require the compute hardware role.
  if (tech.specialty !== 'compute_hardware') return `Worker ${tech.workerId} (${tech.specialty}) is not authorized to change compute resources`;
  return null;
}

export async function operatorAction(caller: Caller, opInput: unknown, incidentCode?: string): Promise<{ result: OperationResult; incidentCode: string | null; recovery: Promise<RecoveryResult> | null }> {
  const op: Operation = OperationSchema.parse(opInput);
  const who = caller === 'admin' ? 'admin' : `worker:${caller.workerId}`;
  const denied = await authorize(caller);
  if (denied) throw new Error(`not authorized: ${denied}`);

  const resource = op.operation === 'move_job' ? op.from : op.resource;
  const incidents = await stdb.sql<any>('SELECT incident_id, code, status, category, resource_id, assigned_worker_id FROM incident');
  const open = incidents.filter((i) => OPEN_STATUSES.includes(i.status) && i.category === 'compute');
  // The incident this action serves: named explicitly, else one on the same resource, else an
  // escalated capacity incident (e.g. stopping a job on compute-2 to make room for compute-1).
  const incident =
    (incidentCode ? open.find((i) => i.code === incidentCode.toUpperCase()) : undefined) ??
    open.find((i) => i.resourceId === resource) ??
    open.find((i) => i.status === 'escalated') ??
    null;
  if (incidentCode && !incident) throw new Error(`open incident ${incidentCode} not found`);
  const log = eventLogger(`op-${Date.now().toString(36)}`, incident?.incidentId ?? null);
  await log('risk_remediation', 'tool_call', `Operator request from ${who}: ${JSON.stringify(op)}`);

  const result = await controlRequest(await getControlApi(), op);
  await log('risk_remediation', 'tool_result', `Operator action executed: ${result.summary}`, result);
  if (!incident) return { result, incidentCode: null, recovery: null };

  const target = op.operation === 'move_job' ? `${op.jobId}: ${op.from} -> ${op.to}` : `${'command' in op ? op.command : 'jobId' in op ? op.jobId : ''} on ${op.resource}`;
  await stdb.call('record_recovery_action', [incident.incidentId, who, op.operation, target, JSON.stringify(op), true, result.ok, result.summary]);
  // Re-plan and verify (e.g. after a job is stopped, load balancing may now be feasible).
  const recovery = incident.assignedWorkerId != null ? startRecovery(incident.incidentId, `${who} (operator follow-up)`) : null;
  return { result, incidentCode: incident.code, recovery };
}
