// 404: Panic Not Found — SpacetimeDB module (primary backend).
//
// Phase 2: data model, seed data, detection thresholds, incident lifecycle, assignment
// rules, recovery verification, handoffs, agent events and service authorization.
// Phase 3 adds password accounts, sessions and admin/technician reducers.
import { SenderError, t, type InferSchema, type ReducerCtx } from 'spacetimedb/server';
import { ScheduleAt, Timestamp } from 'spacetimedb';
import spacetimedb, { maintenanceTimer } from './schema';
import {
  CONDITION_INCIDENTS,
  INCIDENT_STATUSES,
  INCIDENT_TYPES,
  OPEN_STATUSES,
  PRIORITY_RANK,
  SPECIALTIES,
  THRESHOLDS,
  computeConditions,
  facilityLevel,
  facilityPriority,
  incidentCode,
  ineligibilityReasons,
  resourceStatus,
} from './rules';
import { centralMinuteOfDay, formatMinute, isWithinShift } from './time';

export default spacetimedb;

type Ctx = ReducerCtx<InferSchema<typeof spacetimedb>>;
type MetricsValue = { cpuPercent: number; memoryPercent: number; diskAvailablePercent: number; healthy: boolean };

const MICROS = 1_000_000n;
const MAINTENANCE_INTERVAL_MICROS = 15n * MICROS;
const FACILITY_INCIDENT_TYPE: Record<string, string> = {
  cooling: 'cooling_warning',
  water: 'water_warning',
  electrical: 'electrical_warning',
};

// ================================================================== helpers

function nowMicros(ctx: Ctx): bigint {
  return ctx.timestamp.microsSinceUnixEpoch;
}

function secondsSince(ctx: Ctx, ts: Timestamp): number {
  return Number(nowMicros(ctx) - ts.microsSinceUnixEpoch) / 1e6;
}

function requireService(ctx: Ctx): void {
  if (!ctx.db.serviceAccount.identity.find(ctx.sender)) {
    throw new SenderError('not authorized: this reducer is reserved for the backend service');
  }
}

function nextCounter(ctx: Ctx, name: string): bigint {
  const row = ctx.db.counter.name.find(name);
  const value = (row?.value ?? 0n) + 1n;
  if (row) ctx.db.counter.name.update({ name, value });
  else ctx.db.counter.insert({ name, value });
  return value;
}

/** Tracks when a condition became continuously true. Returns seconds held (or -1 if false). */
function trackCondition(ctx: Ctx, key: string, active: boolean): number {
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

function conditionHeldSec(ctx: Ctx, key: string): number {
  const row = ctx.db.conditionState.key.find(key);
  return row ? secondsSince(ctx, row.since) : -1;
}

function logEvent(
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

function notify(ctx: Ctx, n: { workerId?: number; incidentId?: bigint; kind: string; message: string }) {
  ctx.db.notification.insert({ notificationId: 0n, workerId: n.workerId, incidentId: n.incidentId, kind: n.kind, message: n.message, createdAt: ctx.timestamp });
}

function getIncident(ctx: Ctx, incidentId: bigint) {
  const inc = ctx.db.incident.incidentId.find(incidentId);
  if (!inc) throw new SenderError(`incident ${incidentId} not found`);
  return inc;
}

function requireOpen(inc: { status: string; code: string }) {
  if (inc.status === 'resolved') throw new SenderError(`${inc.code} is already resolved`);
}

function snapshotMetrics(ctx: Ctx, resourceId: string | undefined): MetricsValue | undefined {
  if (!resourceId) return undefined;
  const r = ctx.db.computeResource.resourceId.find(resourceId);
  if (!r) return undefined;
  return { cpuPercent: r.cpuPercent, memoryPercent: r.memoryPercent, diskAvailablePercent: r.diskAvailablePercent, healthy: r.healthy };
}

function openIncidentsFor(ctx: Ctx, resourceId: string) {
  return [...ctx.db.incident.iter()].filter((i) => i.resourceId === resourceId && OPEN_STATUSES.includes(i.status));
}

function refreshResourceStatus(ctx: Ctx, resourceId: string) {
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

function refreshDuty(ctx: Ctx) {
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
function openIncident(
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
function releaseAssignment(ctx: Ctx, incidentId: bigint, workerId: number, endReason: string, countAsHandled: boolean) {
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

// ================================================================== lifecycle

export const init = spacetimedb.init((ctx) => {
  // The identity that publishes the module is the first service account (database owner).
  ctx.db.serviceAccount.insert({ identity: ctx.sender, label: 'database-owner', createdAt: ctx.timestamp });

  const technicians: Array<[string, string, string, string, number, string, string]> = [
    // name, job title, seniority, specialty, incidents handled, shift start, shift end (Central)
    ['Priya Shah', 'Junior Server Hardware Technician', 'junior', 'compute_hardware', 4, '12:00', '00:00'],
    ['Alex Morgan', 'Senior Server Hardware Technician', 'senior', 'compute_hardware', 27, '06:00', '18:00'],
    ['Marcus Reed', 'Senior Cooling Technician', 'senior', 'cooling', 19, '06:00', '18:00'],
    ['Sofia Alvarez', 'Cooling Technician Intern', 'intern', 'cooling', 1, '12:00', '00:00'],
    ['Daniel Kim', 'Senior Electrical Technician', 'senior', 'electrical', 22, '06:00', '18:00'],
    ['Aisha Patel', 'Junior Electrical Technician', 'junior', 'electrical', 6, '12:00', '00:00'],
    ['Ethan Brooks', 'Senior Network Technician', 'senior', 'network', 18, '06:00', '18:00'],
    ['Maya Chen', 'Network Technician Intern', 'intern', 'network', 2, '12:00', '00:00'],
  ];
  const toMinute = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  for (const [name, jobTitle, seniority, specialty, handled, start, end] of technicians) {
    const workerId = Number(nextCounter(ctx, 'worker_id'));
    const [first, last] = name.toLowerCase().split(' ');
    ctx.db.technician.insert({
      workerId,
      name,
      email: `${first}.${last}@datacenter.com`,
      jobTitle,
      seniority,
      specialty,
      incidentsHandled: handled,
      shiftStartMinute: toMinute(start),
      shiftEndMinute: toMinute(end),
      isOnDuty: false,
      isBusy: false,
      assignedResourceId: undefined,
      assignedIncidentId: undefined,
      active: true,
      createdAt: ctx.timestamp,
    });
  }

  for (const [resourceId, displayName] of [['compute-1', 'Compute Resource 1'], ['compute-2', 'Compute Resource 2']]) {
    ctx.db.computeResource.insert({
      resourceId,
      displayName,
      status: 'offline', // gray until the first real sample arrives
      cpuPercent: 0,
      memoryPercent: 0,
      diskAvailablePercent: 100,
      healthy: false,
      runningJobs: 0,
      lastSampleAt: undefined,
      assignedWorkerId: undefined,
      simulated: false,
    });
  }

  const facility = [
    { systemId: 'cooling', displayName: 'Cooling System', metricLabel: 'Supply air temperature', unit: '°C', value: 22.5, warningAt: 27, criticalAt: 32, limit: 27, note: 'Simulated sensor — EC2 exposes no physical facility telemetry.' },
    { systemId: 'water', displayName: 'Facility Water', metricLabel: 'Water consumed today', unit: 'L', value: 31_200, warningAt: 45_000, criticalAt: 50_000, limit: 50_000, note: 'Simulated meter. Fictional municipal daily limit of 50,000 L created for the demo.' },
    { systemId: 'electrical', displayName: 'Electrical Infrastructure', metricLabel: 'Power demand', unit: 'kW', value: 312, warningAt: 425, criticalAt: 475, limit: 500, note: 'Simulated meter. 500 kW facility capacity.' },
  ];
  for (const f of facility) {
    ctx.db.facilitySystem.insert({ ...f, status: 'normal', simulated: true, updatedAt: ctx.timestamp });
  }

  ctx.db.maintenanceTimer.insert({ scheduledId: 0n, scheduledAt: ScheduleAt.interval(MAINTENANCE_INTERVAL_MICROS) });
  refreshDuty(ctx);
});

/** Every 15 s: duty clock, offline (gray) detection, sample retention. */
export const maintenanceTick = spacetimedb.reducer({ onSchedule: maintenanceTimer }, { timer: maintenanceTimer.rowType }, (ctx) => {
  refreshDuty(ctx);
  for (const r of ctx.db.computeResource.iter()) refreshResourceStatus(ctx, r.resourceId);
  const cutoff = nowMicros(ctx) - BigInt(THRESHOLDS.sampleRetentionSec) * MICROS;
  for (const s of ctx.db.metricSample.iter()) {
    if (s.recordedAt.microsSinceUnixEpoch < cutoff) ctx.db.metricSample.sampleId.delete(s.sampleId);
  }
});

// ================================================================== service accounts

/** Any client may ask to become a service; an existing service approves by request id. */
export const requestServiceAccess = spacetimedb.reducer({ label: t.string() }, (ctx, { label }) => {
  if (ctx.db.serviceAccount.identity.find(ctx.sender)) return;
  const existing = ctx.db.serviceAccessRequest.identity.find(ctx.sender);
  if (existing) ctx.db.serviceAccessRequest.requestId.delete(existing.requestId);
  const row = ctx.db.serviceAccessRequest.insert({ requestId: 0n, identity: ctx.sender, label: label.slice(0, 60), requestedAt: ctx.timestamp });
  console.info(`service access requested: request ${row.requestId} (${row.label}) from ${ctx.sender.toHexString()}`);
});

export const approveServiceAccess = spacetimedb.reducer({ requestId: t.u64() }, (ctx, { requestId }) => {
  requireService(ctx);
  const req = ctx.db.serviceAccessRequest.requestId.find(requestId);
  if (!req) throw new SenderError(`request ${requestId} not found`);
  ctx.db.serviceAccessRequest.requestId.delete(requestId);
  if (!ctx.db.serviceAccount.identity.find(req.identity)) {
    ctx.db.serviceAccount.insert({ identity: req.identity, label: req.label, createdAt: ctx.timestamp });
  }
  console.info(`service access approved: ${req.label}`);
});

// ================================================================== telemetry & detection

export const recordComputeMetrics = spacetimedb.reducer(
  {
    resourceId: t.string(),
    cpuPercent: t.f64(),
    memoryPercent: t.f64(),
    diskAvailablePercent: t.f64(),
    healthy: t.bool(),
    runningJobs: t.u32(),
    source: t.string(),
  },
  (ctx, a) => {
    requireService(ctx);
    const r = ctx.db.computeResource.resourceId.find(a.resourceId);
    if (!r) throw new SenderError(`unknown compute resource ${a.resourceId}`);
    const clamp = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
    const sample = { cpuPercent: clamp(a.cpuPercent), memoryPercent: clamp(a.memoryPercent), diskAvailablePercent: clamp(a.diskAvailablePercent), healthy: a.healthy };

    ctx.db.computeResource.resourceId.update({ ...r, ...sample, runningJobs: a.runningJobs, lastSampleAt: ctx.timestamp });
    ctx.db.metricSample.insert({ sampleId: 0n, resourceId: a.resourceId, ...sample, runningJobs: a.runningJobs, source: a.source, recordedAt: ctx.timestamp });

    const held: Record<string, number> = {};
    for (const [cond, active] of Object.entries(computeConditions(sample))) {
      held[cond] = trackCondition(ctx, `${a.resourceId}:${cond}`, active);
    }
    for (const rule of CONDITION_INCIDENTS) {
      if (held[rule.condition] >= rule.sustainSec) {
        const what: Record<string, string> = {
          cpu_overload: `CPU utilization ${sample.cpuPercent}% exceeded ${THRESHOLDS.cpuWarningPercent}% for ${rule.sustainSec}s`,
          memory_pressure: `Memory usage ${sample.memoryPercent}% exceeded ${THRESHOLDS.memoryWarningPercent}% for ${rule.sustainSec}s`,
          disk_exhaustion: `Available storage ${sample.diskAvailablePercent}% below ${THRESHOLDS.diskAvailableWarningPercent}% for ${rule.sustainSec}s`,
          app_failure: `Application health check failing for ${rule.sustainSec}s`,
        };
        openIncident(ctx, { incidentType: rule.type, resourceId: a.resourceId, originalWarning: `${what[rule.type]} on ${a.resourceId} (source: ${a.source})`, simulated: false });
      }
    }
    refreshResourceStatus(ctx, a.resourceId);
  },
);

/** Simulated facility sensor reading (cooling temperature, water consumption, power demand). */
export const recordFacilityReading = spacetimedb.reducer({ systemId: t.string(), value: t.f64() }, (ctx, { systemId, value }) => {
  requireService(ctx);
  const f = ctx.db.facilitySystem.systemId.find(systemId);
  if (!f) throw new SenderError(`unknown facility system ${systemId}`);
  const level = facilityLevel(value, f.warningAt, f.criticalAt);
  ctx.db.facilitySystem.systemId.update({ ...f, value, status: level, updatedAt: ctx.timestamp });

  trackCondition(ctx, `${systemId}:normal`, level === 'normal');
  const heldSec = trackCondition(ctx, `${systemId}:warning`, level !== 'normal');
  if (level === 'normal' || heldSec < THRESHOLDS.warningSustainSec) return;

  const type = FACILITY_INCIDENT_TYPE[systemId];
  const priority = facilityPriority(level);
  const inc = openIncident(ctx, {
    incidentType: type,
    resourceId: systemId,
    originalWarning: `[SIMULATED] ${f.metricLabel} ${value} ${f.unit} reached ${level} level (warning ${f.warningAt}, critical ${f.criticalAt} ${f.unit})`,
    simulated: true,
    priority,
  });
  // An immediate physical safety risk overrides the normal ordering.
  if (priority === 'P1' && inc.priority !== 'P1') {
    ctx.db.incident.incidentId.update({ ...inc, priority: 'P1', updatedAt: ctx.timestamp });
    logEvent(ctx, { workflowId: `detect-${inc.code}`, incidentId: inc.incidentId, agent: 'system', kind: 'decision', summary: `${inc.code} escalated to P1: ${systemId} reached critical level` });
  }
});

// ================================================================== incident lifecycle

/** Opens an incident reported by the agent runtime (e.g. network test, container stopped). */
export const reportIncident = spacetimedb.reducer(
  { incidentType: t.string(), resourceId: t.option(t.string()), originalWarning: t.string(), simulated: t.bool() },
  (ctx, a) => {
    requireService(ctx);
    openIncident(ctx, { incidentType: a.incidentType, resourceId: a.resourceId, originalWarning: a.originalWarning, simulated: a.simulated });
  },
);

export const setIncidentStatus = spacetimedb.reducer({ incidentId: t.u64(), status: t.string(), note: t.string() }, (ctx, { incidentId, status, note }) => {
  requireService(ctx);
  if (!(INCIDENT_STATUSES as readonly string[]).includes(status) || status === 'resolved') {
    throw new SenderError(`invalid status ${status} (resolve with verifyAndResolve)`);
  }
  const inc = getIncident(ctx, incidentId);
  requireOpen(inc);
  ctx.db.incident.incidentId.update({ ...inc, status, updatedAt: ctx.timestamp });
  logEvent(ctx, { workflowId: `incident-${inc.code}`, incidentId, agent: 'system', kind: 'stage', summary: `${inc.code} status: ${status}`, detail: note });
});

/** Risk & Remediation Agent output: root cause, severity, priority, specialty, action. */
export const setIncidentAssessment = spacetimedb.reducer(
  {
    incidentId: t.u64(),
    rootCause: t.string(),
    severity: t.string(),
    priority: t.string(),
    requiredSpecialty: t.string(),
    recommendedAction: t.string(),
  },
  (ctx, a) => {
    requireService(ctx);
    if (!PRIORITY_RANK[a.priority]) throw new SenderError(`invalid priority ${a.priority}`);
    if (!(SPECIALTIES as readonly string[]).includes(a.requiredSpecialty)) throw new SenderError(`invalid specialty ${a.requiredSpecialty}`);
    const inc = getIncident(ctx, a.incidentId);
    requireOpen(inc);
    ctx.db.incident.incidentId.update({
      ...inc,
      rootCause: a.rootCause,
      severity: a.severity,
      priority: a.priority,
      requiredSpecialty: a.requiredSpecialty,
      recommendedAction: a.recommendedAction,
      updatedAt: ctx.timestamp,
    });
    if (inc.resourceId) refreshResourceStatus(ctx, inc.resourceId);
  },
);

/**
 * Assigns an incident. Enforces: required specialty, on duty, not busy, one active incident
 * per technician, one technician per compute resource. Transactions are serialized, so two
 * concurrent assignments can never both succeed for the same technician or resource.
 */
export const assignIncident = spacetimedb.reducer({ incidentId: t.u64(), workerId: t.u32(), rationale: t.string() }, (ctx, { incidentId, workerId, rationale }) => {
  requireService(ctx);
  refreshDuty(ctx);
  const inc = getIncident(ctx, incidentId);
  requireOpen(inc);
  if (inc.assignedWorkerId != null) throw new SenderError(`${inc.code} is already assigned to worker ${inc.assignedWorkerId}`);
  const tech = ctx.db.technician.workerId.find(workerId);
  if (!tech) throw new SenderError(`worker ${workerId} not found`);
  const resource = inc.category === 'compute' && inc.resourceId ? ctx.db.computeResource.resourceId.find(inc.resourceId) : undefined;
  const reasons = ineligibilityReasons(tech, inc.requiredSpecialty, resource?.resourceId, resource?.assignedWorkerId);
  if (reasons.length) throw new SenderError(`worker ${workerId} (${tech.name}) cannot take ${inc.code}: ${reasons.join('; ')}`);

  ctx.db.technician.workerId.update({ ...tech, isBusy: true, assignedIncidentId: incidentId, assignedResourceId: resource?.resourceId });
  if (resource) ctx.db.computeResource.resourceId.update({ ...resource, assignedWorkerId: workerId });
  ctx.db.incident.incidentId.update({ ...inc, assignedWorkerId: workerId, assignedAt: ctx.timestamp, status: 'assigned', queueReason: undefined, updatedAt: ctx.timestamp });
  ctx.db.assignment.insert({ assignmentId: 0n, incidentId, workerId, rationale, assignedAt: ctx.timestamp, endedAt: undefined, endReason: undefined });
  logEvent(ctx, { workflowId: `incident-${inc.code}`, incidentId, agent: 'coordination', kind: 'decision', summary: `${inc.code} assigned to Worker ${workerId}, ${tech.name}`, detail: rationale });
  notify(ctx, { workerId, incidentId, kind: 'assignment', message: `${inc.code} (${inc.title}) has been assigned to you` });
});

export const queueIncident = spacetimedb.reducer({ incidentId: t.u64(), reason: t.string() }, (ctx, { incidentId, reason }) => {
  requireService(ctx);
  const inc = getIncident(ctx, incidentId);
  requireOpen(inc);
  if (inc.assignedWorkerId != null) throw new SenderError(`${inc.code} is already assigned`);
  ctx.db.incident.incidentId.update({ ...inc, status: 'queued', queueReason: reason, updatedAt: ctx.timestamp });
  logEvent(ctx, { workflowId: `incident-${inc.code}`, incidentId, agent: 'coordination', kind: 'decision', summary: `${inc.code} queued: no eligible technician`, detail: reason });
});

/** Records an executed recovery action, attributed to the currently assigned technician. */
export const recordRecoveryAction = spacetimedb.reducer(
  {
    incidentId: t.u64(),
    requestedBy: t.string(),
    action: t.string(),
    target: t.string(),
    parameters: t.string(),
    aiExecuted: t.bool(),
    succeeded: t.bool(),
    result: t.string(),
  },
  (ctx, a) => {
    requireService(ctx);
    const inc = getIncident(ctx, a.incidentId);
    requireOpen(inc);
    ctx.db.recoveryAction.insert({ actionId: 0n, ...a, onBehalfOfWorkerId: inc.assignedWorkerId, executedAt: ctx.timestamp });
    ctx.db.incident.incidentId.update({ ...inc, status: a.succeeded ? 'verifying' : inc.status, updatedAt: ctx.timestamp });
    logEvent(ctx, {
      workflowId: `incident-${inc.code}`,
      incidentId: a.incidentId,
      agent: 'risk_remediation',
      kind: 'tool_result',
      summary: `${a.aiExecuted ? 'AI-executed' : 'Manual'} recovery ${a.action} on ${a.target}: ${a.succeeded ? 'succeeded' : 'FAILED'}`,
      detail: a.result,
    });
  },
);

/**
 * Resolves an incident only if fresh telemetry shows the recovered condition has held for
 * the full stability period. Otherwise throws, leaving the incident open.
 */
export const verifyAndResolve = spacetimedb.reducer({ incidentId: t.u64(), summary: t.string() }, (ctx, { incidentId, summary }) => {
  requireService(ctx);
  const inc = getIncident(ctx, incidentId);
  requireOpen(inc);
  const info = INCIDENT_TYPES[inc.incidentType];
  const key = `${inc.resourceId}:${info.recoveredCondition}`;
  const held = conditionHeldSec(ctx, key);
  let after: MetricsValue | undefined;

  if (inc.category === 'compute') {
    const r = inc.resourceId ? ctx.db.computeResource.resourceId.find(inc.resourceId) : undefined;
    if (!r?.lastSampleAt || secondsSince(ctx, r.lastSampleAt) > THRESHOLDS.sampleFreshSec) {
      throw new SenderError(`cannot verify ${inc.code}: no fresh telemetry for ${inc.resourceId}`);
    }
    if (!r.healthy) throw new SenderError(`cannot verify ${inc.code}: ${r.resourceId} is not healthy`);
    after = snapshotMetrics(ctx, r.resourceId);
  }
  if (held < THRESHOLDS.recoveryStableSec) {
    throw new SenderError(
      held < 0
        ? `cannot verify ${inc.code}: ${info.recoveredCondition} condition not met yet`
        : `cannot verify ${inc.code}: stable for ${Math.floor(held)}s of required ${THRESHOLDS.recoveryStableSec}s`,
    );
  }

  const verification = `${info.recoveredCondition} held for ${Math.floor(held)}s (>= ${THRESHOLDS.recoveryStableSec}s). ${summary}`;
  ctx.db.incident.incidentId.update({ ...inc, status: 'resolved', afterMetrics: after, verificationResult: verification, resolvedAt: ctx.timestamp, updatedAt: ctx.timestamp });
  if (inc.assignedWorkerId != null) releaseAssignment(ctx, incidentId, inc.assignedWorkerId, 'resolved', true);
  logEvent(ctx, { workflowId: `incident-${inc.code}`, incidentId, agent: 'coordination', kind: 'stage', summary: `${inc.code} resolved and verified`, detail: verification });
  notify(ctx, { incidentId, workerId: inc.assignedWorkerId, kind: 'incident_resolved', message: `${inc.code} resolved: ${inc.title}` });
  if (inc.resourceId) refreshResourceStatus(ctx, inc.resourceId);
});

/** Recovery failed or is impossible (e.g. no valid load-balancing split). Incident stays open. */
export const escalateIncident = spacetimedb.reducer({ incidentId: t.u64(), reason: t.string() }, (ctx, { incidentId, reason }) => {
  requireService(ctx);
  const inc = getIncident(ctx, incidentId);
  requireOpen(inc);
  ctx.db.incident.incidentId.update({ ...inc, status: 'escalated', escalationReason: reason, updatedAt: ctx.timestamp });
  logEvent(ctx, { workflowId: `incident-${inc.code}`, incidentId, agent: 'risk_remediation', kind: 'decision', summary: `${inc.code} escalated to administrator`, detail: reason });
  notify(ctx, { incidentId, kind: 'incident_escalated', message: `${inc.code} escalated: ${reason}` });
});

/** Shift handoff: transfers ownership to a qualified incoming technician atomically. */
export const recordHandoff = spacetimedb.reducer(
  { incidentId: t.u64(), toWorkerId: t.u32(), summary: t.string(), nextSteps: t.string() },
  (ctx, { incidentId, toWorkerId, summary, nextSteps }) => {
    requireService(ctx);
    refreshDuty(ctx);
    const inc = getIncident(ctx, incidentId);
    requireOpen(inc);
    const fromWorkerId = inc.assignedWorkerId;
    if (fromWorkerId == null) throw new SenderError(`${inc.code} has no assigned technician to hand off from`);
    if (fromWorkerId === toWorkerId) throw new SenderError('cannot hand off to the same technician');
    const to = ctx.db.technician.workerId.find(toWorkerId);
    if (!to) throw new SenderError(`worker ${toWorkerId} not found`);
    const resourceId = inc.category === 'compute' ? inc.resourceId : undefined;
    // The resource is held by the outgoing technician, which is allowed for a handoff.
    const reasons = ineligibilityReasons(to, inc.requiredSpecialty, resourceId, undefined);
    if (reasons.length) throw new SenderError(`worker ${toWorkerId} (${to.name}) cannot take over ${inc.code}: ${reasons.join('; ')}`);

    releaseAssignment(ctx, incidentId, fromWorkerId, 'handoff', false);
    ctx.db.technician.workerId.update({ ...to, isBusy: true, assignedIncidentId: incidentId, assignedResourceId: resourceId });
    if (resourceId) {
      const r = ctx.db.computeResource.resourceId.find(resourceId);
      if (r) ctx.db.computeResource.resourceId.update({ ...r, assignedWorkerId: toWorkerId });
    }
    const fresh = getIncident(ctx, incidentId);
    ctx.db.incident.incidentId.update({ ...fresh, assignedWorkerId: toWorkerId, assignedAt: ctx.timestamp, updatedAt: ctx.timestamp });
    ctx.db.assignment.insert({ assignmentId: 0n, incidentId, workerId: toWorkerId, rationale: `Shift handoff from worker ${fromWorkerId}`, assignedAt: ctx.timestamp, endedAt: undefined, endReason: undefined });
    ctx.db.handoff.insert({ handoffId: 0n, incidentId, fromWorkerId, toWorkerId, summary, nextSteps, createdAt: ctx.timestamp });
    logEvent(ctx, { workflowId: `incident-${inc.code}`, incidentId, agent: 'coordination', kind: 'decision', summary: `${inc.code} handed off from Worker ${fromWorkerId} to Worker ${toWorkerId}`, detail: summary });
    notify(ctx, { workerId: toWorkerId, incidentId, kind: 'handoff', message: `${inc.code} was handed off to you. Next steps: ${nextSteps}` });
  },
);

// ================================================================== agent activity, alerts, calls

export const logAgentEvent = spacetimedb.reducer(
  { workflowId: t.string(), incidentId: t.option(t.u64()), agent: t.string(), kind: t.string(), summary: t.string(), detail: t.string() },
  (ctx, e) => {
    requireService(ctx);
    logEvent(ctx, { ...e, summary: e.summary.slice(0, 500), detail: e.detail.slice(0, 8000) });
  },
);

export const sendNotification = spacetimedb.reducer(
  { workerId: t.option(t.u32()), incidentId: t.option(t.u64()), kind: t.string(), message: t.string() },
  (ctx, n) => {
    requireService(ctx);
    notify(ctx, n);
  },
);

export const recordEmail = spacetimedb.reducer(
  { incidentId: t.option(t.u64()), kind: t.string(), recipients: t.string(), subject: t.string(), succeeded: t.bool(), error: t.string() },
  (ctx, e) => {
    requireService(ctx);
    ctx.db.emailLog.insert({ emailId: 0n, ...e, incidentId: e.incidentId, sentAt: ctx.timestamp });
  },
);

export const callStarted = spacetimedb.reducer({ callSid: t.string(), callerWorkerId: t.string() }, (ctx, { callSid, callerWorkerId }) => {
  requireService(ctx);
  const existing = ctx.db.callSession.callSid.find(callSid);
  const row = { callSid, callerWorkerId, status: 'active', workflowId: existing?.workflowId, startedAt: existing?.startedAt ?? ctx.timestamp, endedAt: undefined };
  if (existing) ctx.db.callSession.callSid.update(row);
  else ctx.db.callSession.insert(row);
});

export const callLinkedWorkflow = spacetimedb.reducer({ callSid: t.string(), workflowId: t.string() }, (ctx, { callSid, workflowId }) => {
  requireService(ctx);
  const c = ctx.db.callSession.callSid.find(callSid);
  if (!c) throw new SenderError(`call ${callSid} not found`);
  ctx.db.callSession.callSid.update({ ...c, workflowId });
});

export const callEnded = spacetimedb.reducer({ callSid: t.string() }, (ctx, { callSid }) => {
  requireService(ctx);
  const c = ctx.db.callSession.callSid.find(callSid);
  if (c) ctx.db.callSession.callSid.update({ ...c, status: 'ended', endedAt: ctx.timestamp });
});

// ================================================================== demo / operations helpers

/** Change a technician's shift (Central time, minutes after midnight). Admin UI comes in Phase 3. */
export const setTechnicianShift = spacetimedb.reducer(
  { workerId: t.u32(), shiftStartMinute: t.u16(), shiftEndMinute: t.u16() },
  (ctx, { workerId, shiftStartMinute, shiftEndMinute }) => {
    requireService(ctx);
    if (shiftStartMinute >= 1440 || shiftEndMinute >= 1440) throw new SenderError('minutes must be 0-1439');
    const tech = ctx.db.technician.workerId.find(workerId);
    if (!tech) throw new SenderError(`worker ${workerId} not found`);
    ctx.db.technician.workerId.update({ ...tech, shiftStartMinute, shiftEndMinute });
    refreshDuty(ctx);
    console.info(`worker ${workerId} shift set to ${formatMinute(shiftStartMinute)}-${formatMinute(shiftEndMinute)} Central`);
  },
);

