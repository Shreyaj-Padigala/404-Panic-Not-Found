// 404: Panic Not Found — SpacetimeDB schema.
//
// Public tables are readable by every connected client (technicians can see everything);
// all writes go through reducers that check the caller. Private tables hold credentials,
// sessions and internal detection state.
import { schema, table, t } from 'spacetimedb/server';

const Metrics = t.object('Metrics', {
  cpuPercent: t.f64(),
  memoryPercent: t.f64(),
  diskAvailablePercent: t.f64(),
  healthy: t.bool(),
});

// ------------------------------------------------------------------ access control (private)

/** Identities allowed to act as the backend service (agent runtime) or database owner. */
export const serviceAccount = table(
  { name: 'service_account' },
  {
    identity: t.identity().primaryKey(),
    label: t.string(),
    createdAt: t.timestamp(),
  },
);

/** A service asks for access; an existing service account (the owner) approves it by id. */
export const serviceAccessRequest = table(
  { name: 'service_access_request' },
  {
    requestId: t.u64().primaryKey().autoInc(),
    identity: t.identity().unique(),
    label: t.string(),
    requestedAt: t.timestamp(),
  },
);

/** Login accounts. Never public: contains password hashes. */
export const account = table(
  { name: 'account' },
  {
    email: t.string().primaryKey(), // lowercase
    name: t.string(),
    role: t.string(), // 'admin' | 'technician'
    workerId: t.option(t.u32()), // technicians only
    passwordHash: t.string(), // 'scrypt$N$r$p$saltHex$hashHex'
    failedAttempts: t.u32(),
    lockedUntil: t.option(t.timestamp()),
    createdAt: t.timestamp(),
    lastLoginAt: t.option(t.timestamp()),
  },
);

/** Authenticated identity -> account. One account may be signed in from several browsers. */
export const session = table(
  { name: 'session' },
  {
    identity: t.identity().primaryKey(),
    email: t.string().index('btree'),
    createdAt: t.timestamp(),
  },
);

/** Result of the caller's most recent sign-in attempt (read through the my_auth_status view). */
export const authStatus = table(
  { name: 'auth_status' },
  {
    identity: t.identity().primaryKey(),
    ok: t.bool(),
    message: t.string(),
    updatedAt: t.timestamp(),
  },
);

/** Sequential counters (auto-increment ids may have gaps; worker ids / incident codes must not). */
export const counter = table(
  { name: 'counter' },
  {
    name: t.string().primaryKey(),
    value: t.u64(),
  },
);

/** When each detection condition (e.g. "compute-1:cpu_high") became continuously true. */
export const conditionState = table(
  { name: 'condition_state' },
  {
    key: t.string().primaryKey(),
    since: t.timestamp(),
  },
);

/** Repeating timer: duty clock, offline detection, sample retention. */
export const maintenanceTimer = table(
  { name: 'maintenance_timer' },
  {
    scheduledId: t.u64().primaryKey().autoInc(),
    scheduledAt: t.scheduleAt(),
  },
);

// ------------------------------------------------------------------ people (public)

export const technician = table(
  { name: 'technician', public: true },
  {
    workerId: t.u32().primaryKey(),
    name: t.string(),
    email: t.string().unique(),
    jobTitle: t.string(),
    seniority: t.string(), // 'senior' | 'junior' | 'intern'
    specialty: t.string(), // 'compute_hardware' | 'cooling' | 'electrical' | 'network'
    incidentsHandled: t.u32(),
    shiftStartMinute: t.u16(), // minutes after midnight, US Central time
    shiftEndMinute: t.u16(),
    isOnDuty: t.bool(),
    isBusy: t.bool(),
    assignedResourceId: t.option(t.string()),
    assignedIncidentId: t.option(t.u64()),
    active: t.bool(),
    createdAt: t.timestamp(),
  },
);

// ------------------------------------------------------------------ infrastructure (public)

export const computeResource = table(
  { name: 'compute_resource', public: true },
  {
    resourceId: t.string().primaryKey(), // 'compute-1'
    displayName: t.string(),
    status: t.string(), // 'healthy' | 'warning' | 'critical' | 'offline'
    cpuPercent: t.f64(),
    memoryPercent: t.f64(),
    diskAvailablePercent: t.f64(),
    healthy: t.bool(),
    runningJobs: t.u32(),
    lastSampleAt: t.option(t.timestamp()),
    assignedWorkerId: t.option(t.u32()),
    simulated: t.bool(), // false: real AWS/Docker measurements
  },
);

export const metricSample = table(
  { name: 'metric_sample', public: true },
  {
    sampleId: t.u64().primaryKey().autoInc(),
    resourceId: t.string().index('btree'),
    cpuPercent: t.f64(),
    memoryPercent: t.f64(),
    diskAvailablePercent: t.f64(),
    healthy: t.bool(),
    runningJobs: t.u32(),
    source: t.string(), // e.g. 'docker-stats', 'cloudwatch'
    recordedAt: t.timestamp().index('btree'),
  },
);

/** Physical facility systems. Readings are SIMULATED (EC2 has no physical sensors). */
export const facilitySystem = table(
  { name: 'facility_system', public: true },
  {
    systemId: t.string().primaryKey(), // 'cooling' | 'water' | 'electrical'
    displayName: t.string(),
    metricLabel: t.string(),
    unit: t.string(),
    value: t.f64(),
    warningAt: t.f64(),
    criticalAt: t.f64(),
    limit: t.f64(), // e.g. fictional municipal daily water limit
    status: t.string(), // 'normal' | 'warning' | 'critical'
    simulated: t.bool(),
    note: t.string(),
    updatedAt: t.timestamp(),
  },
);

// ------------------------------------------------------------------ incidents (public)

export const incident = table(
  { name: 'incident', public: true },
  {
    incidentId: t.u64().primaryKey(), // sequential (counter), shown as INC-0001
    code: t.string(),
    incidentType: t.string(),
    category: t.string(), // 'compute' | 'facility'
    resourceId: t.option(t.string()), // compute-1 / compute-2 / facility system id
    title: t.string(),
    originalWarning: t.string(),
    priority: t.string(), // P1..P4
    status: t.string().index('btree'),
    simulated: t.bool(),
    requiredSpecialty: t.string(),
    rootCause: t.option(t.string()),
    severity: t.option(t.string()),
    recommendedAction: t.option(t.string()),
    assignedWorkerId: t.option(t.u32()),
    assignedAt: t.option(t.timestamp()),
    queueReason: t.option(t.string()),
    escalationReason: t.option(t.string()),
    beforeMetrics: t.option(Metrics),
    afterMetrics: t.option(Metrics),
    verificationResult: t.option(t.string()),
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
    resolvedAt: t.option(t.timestamp()),
  },
);

/** Assignment history: who owned an incident and how ownership ended. */
export const assignment = table(
  { name: 'assignment', public: true },
  {
    assignmentId: t.u64().primaryKey().autoInc(),
    incidentId: t.u64().index('btree'),
    workerId: t.u32().index('btree'),
    rationale: t.string(),
    assignedAt: t.timestamp(),
    endedAt: t.option(t.timestamp()),
    endReason: t.option(t.string()), // 'resolved' | 'handoff' | 'reassigned'
  },
);

/** Recovery actions. AI-executed actions are attributed to the assigned technician. */
export const recoveryAction = table(
  { name: 'recovery_action', public: true },
  {
    actionId: t.u64().primaryKey().autoInc(),
    incidentId: t.u64().index('btree'),
    onBehalfOfWorkerId: t.option(t.u32()),
    requestedBy: t.string(), // 'agent' | 'worker:3' | 'admin'
    action: t.string(), // 'kill_process' | 'move_job' | 'stop_job' | 'restart_container' | ...
    target: t.string(),
    parameters: t.string(),
    aiExecuted: t.bool(),
    succeeded: t.bool(),
    result: t.string(),
    executedAt: t.timestamp(),
  },
);

export const handoff = table(
  { name: 'handoff', public: true },
  {
    handoffId: t.u64().primaryKey().autoInc(),
    incidentId: t.u64().index('btree'),
    fromWorkerId: t.u32(),
    toWorkerId: t.u32(),
    summary: t.string(),
    nextSteps: t.string(),
    createdAt: t.timestamp(),
  },
);

// ------------------------------------------------------------------ agent activity (public)

export const agentEvent = table(
  { name: 'agent_event', public: true },
  {
    eventId: t.u64().primaryKey().autoInc(),
    seq: t.u64().index('btree'), // explicit ordering
    workflowId: t.string().index('btree'),
    incidentId: t.option(t.u64()),
    agent: t.string(), // 'investigation' | 'risk_remediation' | 'coordination' | 'system' | 'voice'
    kind: t.string(), // 'stage' | 'tool_call' | 'tool_result' | 'decision' | 'message' | 'error'
    summary: t.string(),
    detail: t.string(),
    createdAt: t.timestamp(),
  },
);

/** In-app alerts. workerId = none means broadcast to everyone. */
export const notification = table(
  { name: 'notification', public: true },
  {
    notificationId: t.u64().primaryKey().autoInc(),
    workerId: t.option(t.u32()),
    incidentId: t.option(t.u64()),
    kind: t.string(),
    message: t.string(),
    createdAt: t.timestamp(),
  },
);

export const emailLog = table(
  { name: 'email_log', public: true },
  {
    emailId: t.u64().primaryKey().autoInc(),
    incidentId: t.option(t.u64()),
    kind: t.string(), // 'warning' | 'final_report' | 'capacity' | 'escalation'
    recipients: t.string(),
    subject: t.string(),
    succeeded: t.bool(),
    error: t.string(),
    sentAt: t.timestamp(),
  },
);

/** Phone calls in progress (drives the admin's auto-opening chat sidebar). */
export const callSession = table(
  { name: 'call_session', public: true },
  {
    callSid: t.string().primaryKey(),
    callerWorkerId: t.string(), // '3' or 'admin'
    status: t.string(), // 'active' | 'ended'
    workflowId: t.option(t.string()),
    startedAt: t.timestamp(),
    endedAt: t.option(t.timestamp()),
  },
);

const spacetimedb = schema({
  serviceAccount,
  serviceAccessRequest,
  account,
  session,
  authStatus,
  counter,
  conditionState,
  maintenanceTimer,
  technician,
  computeResource,
  metricSample,
  facilitySystem,
  incident,
  assignment,
  recoveryAction,
  handoff,
  agentEvent,
  notification,
  emailLog,
  callSession,
});

export default spacetimedb;
export { Metrics };
