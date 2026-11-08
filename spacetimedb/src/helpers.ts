// Shared helpers for reducers (context type, counters, conditions, events, duty clock,
// incident creation and assignment release).
import { SenderError, type InferSchema, type ReducerCtx } from 'spacetimedb/server';
import { Timestamp } from 'spacetimedb';
import spacetimedb from './schema';
import { INCIDENT_TYPES, OPEN_STATUSES, PRIORITY_RANK, THRESHOLDS, incidentCode, resourceStatus } from './rules';
import { centralMinuteOfDay, isWithinShift } from './time';

export type Ctx = ReducerCtx<InferSchema<typeof spacetimedb>>;
export type MetricsValue = { cpuPercent: number; memoryPercent: number; diskAvailablePercent: number; healthy: boolean };

export const MICROS = 1_000_000n;
export const MAINTENANCE_INTERVAL_MICROS = 15n * MICROS;
export const FACILITY_INCIDENT_TYPE: Record<string, string> = {
  cooling: 'cooling_warning',
  water: 'water_warning',
  electrical: 'electrical_warning',
};

// ================================================================== helpers

export function nowMicros(ctx: Ctx): bigint {
  return ctx.timestamp.microsSinceUnixEpoch;
}

export function secondsSince(ctx: Ctx, ts: Timestamp): number {
  return Number(nowMicros(ctx) - ts.microsSinceUnixEpoch) / 1e6;
}

export function requireService(ctx: Ctx): void {
  if (!ctx.db.serviceAccount.identity.find(ctx.sender)) {
    throw new SenderError('not authorized: this reducer is reserved for the backend service');
  }
}

export function nextCounter(ctx: Ctx, name: string): bigint {
  const row = ctx.db.counter.name.find(name);
  const value = (row?.value ?? 0n) + 1n;
  if (row) ctx.db.counter.name.update({ name, value });
  else ctx.db.counter.insert({ name, value });
  return value;
}

/** Tracks when a condition became continuously true. Returns seconds held (or -1 if false). */
export function trackCondition(ctx: Ctx, key: string, active: boolean): number {
  const row = ctx.db.conditionState.key.find(key);
  if (!active) {
    if (row) ctx.db.conditionState.key.delete(key);
    return -1;
  }
  if (!row) {
    ctx.db.conditionState.insert({ key, since: ctx.timestamp });
    return 0;
  }
  return secondsSince(ctx, row.since);
}

export function conditionHeldSec(ctx: Ctx, key: string): number {
  const row = ctx.db.conditionState.key.find(key);
  return row ? secondsSince(ctx, row.since) : -1;
}

export function logEvent(
  ctx: Ctx,
  e: { workflowId: string; incidentId?: bigint; agent: string; kind: string; summary: string; detail?: string },
) {
  ctx.db.agentEvent.insert({
    eventId: 0n,
    seq: nextCounter(ctx, 'agent_event'),
    workflowId: e.workflowId,
    incidentId: e.incidentId,
    agent: e.agent,
    kind: e.kind,
    summary: e.summary,
    detail: e.detail ?? '',
    createdAt: ctx.timestamp,
  });
}

export function notify(ctx: Ctx, n: { workerId?: number; incidentId?: bigint; kind: string; message: string }) {
  ctx.db.notification.insert({ notificationId: 0n, workerId: n.workerId, incidentId: n.incidentId, kind: n.kind, message: n.message, createdAt: ctx.timestamp });
}

export function getIncident(ctx: Ctx, incidentId: bigint) {
  const inc = ctx.db.incident.incidentId.find(incidentId);
  if (!inc) throw new SenderError(`incident ${incidentId} not found`);
  return inc;
}

export function requireOpen(inc: { status: string; code: string }) {
  if (inc.status === 'resolved') throw new SenderError(`${inc.code} is already resolved`);
}

export function snapshotMetrics(ctx: Ctx, resourceId: string | undefined): MetricsValue | undefined {
  if (!resourceId) return undefined;
  const r = ctx.db.computeResource.resourceId.find(resourceId);
  if (!r) return undefined;
  return { cpuPercent: r.cpuPercent, memoryPercent: r.memoryPercent, diskAvailablePercent: r.diskAvailablePercent, healthy: r.healthy };
}

export function openIncidentsFor(ctx: Ctx, resourceId: string) {
  return [...ctx.db.incident.iter()].filter((i) => i.resourceId === resourceId && OPEN_STATUSES.includes(i.status));
}

export function refreshResourceStatus(ctx: Ctx, resourceId: string) {
  const r = ctx.db.computeResource.resourceId.find(resourceId);
  if (!r) return;
  const stale = !r.lastSampleAt || secondsSince(ctx, r.lastSampleAt) > THRESHOLDS.offlineAfterSec;
  const worst = openIncidentsFor(ctx, resourceId)
    .map((i) => i.priority)
    .sort((a, b) => (PRIORITY_RANK[a] ?? 9) - (PRIORITY_RANK[b] ?? 9))[0];
  const warningActive = ['cpu_high', 'memory_high', 'disk_low', 'unhealthy'].some((c) => conditionHeldSec(ctx, `${resourceId}:${c}`) >= 0);
  const status = resourceStatus({ stale, worstOpenPriority: worst ?? null, warningActive });
  if (status !== r.status) ctx.db.computeResource.resourceId.update({ ...r, status });
}

export function refreshDuty(ctx: Ctx) {
  const minute = centralMinuteOfDay(Number(nowMicros(ctx) / 1000n));
  for (const tech of ctx.db.technician.iter()) {
    const onDuty = tech.active && isWithinShift(minute, tech.shiftStartMinute, tech.shiftEndMinute);
    if (onDuty !== tech.isOnDuty) {
      ctx.db.technician.workerId.update({ ...tech, isOnDuty: onDuty });
      notify(ctx, { workerId: tech.workerId, kind: 'shift', message: `${tech.name} is now ${onDuty ? 'On Duty' : 'Off Duty'}` });
    }
  }
}

/** Creates an incident unless the same type is already open for the same resource. */
export function openIncident(
  ctx: Ctx,
  o: { incidentType: string; resourceId?: string; originalWarning: string; title?: string; simulated: boolean; priority?: string },
) {
  const info = INCIDENT_TYPES[o.incidentType];
  if (!info) throw new SenderError(`unknown incident type ${o.incidentType}`);
  const duplicate = [...ctx.db.incident.iter()].find(
    (i) => i.incidentType === o.incidentType && i.resourceId === o.resourceId && OPEN_STATUSES.includes(i.status),
  );
  if (duplicate) return duplicate;

  const n = nextCounter(ctx, 'incident');
  const code = incidentCode(n);
  const row = ctx.db.incident.insert({
    incidentId: n,
    code,
    incidentType: o.incidentType,
    category: info.category,
    resourceId: o.resourceId,
    title: o.title ?? `${info.label}${o.resourceId ? ` on ${o.resourceId}` : ''}`,
    originalWarning: o.originalWarning,
    priority: o.priority ?? info.priority,
    status: 'open',
    simulated: o.simulated,
    requiredSpecialty: info.specialty,
    rootCause: undefined,
    severity: undefined,
    recommendedAction: undefined,
    assignedWorkerId: undefined,
    assignedAt: undefined,
    queueReason: undefined,
    escalationReason: undefined,
    beforeMetrics: info.category === 'compute' ? snapshotMetrics(ctx, o.resourceId) : undefined,
    afterMetrics: undefined,
    verificationResult: undefined,
    createdAt: ctx.timestamp,
    updatedAt: ctx.timestamp,
    resolvedAt: undefined,
  });
  logEvent(ctx, { workflowId: `detect-${code}`, incidentId: n, agent: 'system', kind: 'stage', summary: `${code} opened: ${row.title}`, detail: o.originalWarning });
  notify(ctx, { incidentId: n, kind: 'incident_opened', message: `${code} [${row.priority}] ${row.title}` });
  if (o.resourceId) refreshResourceStatus(ctx, o.resourceId);
  return row;
}

/** Frees the technician and resource held by an incident; closes the open assignment row. */
export function releaseAssignment(ctx: Ctx, incidentId: bigint, workerId: number, endReason: string, countAsHandled: boolean) {
  const tech = ctx.db.technician.workerId.find(workerId);
  if (tech && tech.assignedIncidentId === incidentId) {
    ctx.db.technician.workerId.update({
      ...tech,
      isBusy: false,
      assignedIncidentId: undefined,
      assignedResourceId: undefined,
      incidentsHandled: tech.incidentsHandled + (countAsHandled ? 1 : 0),
    });
  }
  for (const r of ctx.db.computeResource.iter()) {
    if (r.assignedWorkerId === workerId) ctx.db.computeResource.resourceId.update({ ...r, assignedWorkerId: undefined });
  }
  for (const a of ctx.db.assignment.incidentId.filter(incidentId)) {
    if (a.workerId === workerId && !a.endedAt) ctx.db.assignment.assignmentId.update({ ...a, endedAt: ctx.timestamp, endReason });
  }
}
