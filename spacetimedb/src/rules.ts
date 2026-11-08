// Deterministic domain rules: thresholds, incident types, priorities, eligibility.
// Pure functions only (no SpacetimeDB imports) so they can be unit tested with plain Node.

export const THRESHOLDS = {
  cpuWarningPercent: 90, // > 90 % ...
  cpuWarningSustainSec: 30, // ... for 30 s opens an incident
  cpuWarningClearPercent: 80, // hysteresis: an active warning only clears below 80 %
  cpuRecoveredPercent: 50, // < 50 % ...
  cpuBalancedPercent: 90, // after load balancing: <= 90 % (the balancing target) ...
  memoryWarningPercent: 85,
  memoryWarningClearPercent: 75,
  memoryRecoveredPercent: 70,
  diskAvailableWarningPercent: 15, // available storage below 15 %
  diskAvailableClearPercent: 20,
  diskAvailableRecoveredPercent: 25,
  warningSustainSec: 30,
  unhealthySustainSec: 10,
  recoveryStableSec: 60, // recovered condition must hold 60 s before resolve
  sampleFreshSec: 20, // newest sample must be this recent to verify / stay online
  offlineAfterSec: 30, // no samples for this long -> resource offline (gray)
  sampleRetentionSec: 3600, // keep 1 h of samples for dashboard graphs
};

export const SPECIALTIES = ['compute_hardware', 'cooling', 'electrical', 'network'] as const;
export type Specialty = (typeof SPECIALTIES)[number];

export const SENIORITY_RANK: Record<string, number> = { senior: 3, junior: 2, intern: 1 };

export const INCIDENT_STATUSES = [
  'open', // detected, nobody working on it yet
  'investigating', // agents investigating
  'queued', // no eligible technician available
  'assigned', // technician assigned, recovery not started
  'recovering', // approved recovery action executing
  'verifying', // waiting for stable recovered telemetry
  'escalated', // recovery not possible / failed — needs a human decision
  'resolved',
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const OPEN_STATUSES: readonly string[] = INCIDENT_STATUSES.filter((s) => s !== 'resolved');

export type IncidentTypeInfo = {
  label: string;
  specialty: Specialty;
  priority: 'P1' | 'P2' | 'P3' | 'P4';
  category: 'compute' | 'facility';
  /** condition key suffix that must hold for `recoveryStableSec` before resolving */
  recoveredCondition: string;
};

export const INCIDENT_TYPES: Record<string, IncidentTypeInfo> = {
  cpu_overload: { label: 'High CPU utilization', specialty: 'compute_hardware', priority: 'P2', category: 'compute', recoveredCondition: 'cpu_recovered' },
  memory_pressure: { label: 'Memory pressure', specialty: 'compute_hardware', priority: 'P2', category: 'compute', recoveredCondition: 'memory_recovered' },
  disk_exhaustion: { label: 'Low available storage', specialty: 'compute_hardware', priority: 'P2', category: 'compute', recoveredCondition: 'disk_recovered' },
  app_failure: { label: 'Application not responding', specialty: 'compute_hardware', priority: 'P1', category: 'compute', recoveredCondition: 'healthy' },
  resource_offline: { label: 'Compute resource offline', specialty: 'compute_hardware', priority: 'P1', category: 'compute', recoveredCondition: 'online' },
  network_degraded: { label: 'Network degradation', specialty: 'network', priority: 'P2', category: 'compute', recoveredCondition: 'network_ok' },
  cooling_warning: { label: 'Cooling temperature above safe threshold', specialty: 'cooling', priority: 'P3', category: 'facility', recoveredCondition: 'normal' },
  water_warning: { label: 'Water consumption approaching daily limit', specialty: 'cooling', priority: 'P3', category: 'facility', recoveredCondition: 'normal' },
  electrical_warning: { label: 'Power demand approaching capacity', specialty: 'electrical', priority: 'P3', category: 'facility', recoveredCondition: 'normal' },
  maintenance: { label: 'Preventive maintenance', specialty: 'compute_hardware', priority: 'P4', category: 'compute', recoveredCondition: 'healthy' },
};

export const PRIORITY_RANK: Record<string, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };

/** Facility readings past the critical level are an immediate physical risk: escalate to P1. */
export function facilityPriority(level: 'warning' | 'critical'): 'P1' | 'P3' {
  return level === 'critical' ? 'P1' : 'P3';
}

export type FacilityLevel = 'normal' | 'warning' | 'critical';
export function facilityLevel(value: number, warningAt: number, criticalAt: number, higherIsWorse = true): FacilityLevel {
  const past = (limit: number) => (higherIsWorse ? value >= limit : value <= limit);
  if (past(criticalAt)) return 'critical';
  if (past(warningAt)) return 'warning';
  return 'normal';
}

export type MetricSample = {
  cpuPercent: number;
  memoryPercent: number;
  diskAvailablePercent: number;
  healthy: boolean;
};

/**
 * Conditions for one compute sample (sustain timing handled by the caller).
 * Warnings use hysteresis: they start past the warning threshold but, once active, only clear past
 * a lower "clear" threshold — so one noisy sample doesn't reset a sustained overload.
 */
export function computeConditions(s: MetricSample, wasActive: Record<string, boolean> = {}): Record<string, boolean> {
  const T = THRESHOLDS;
  return {
    cpu_high: wasActive.cpu_high ? s.cpuPercent >= T.cpuWarningClearPercent : s.cpuPercent > T.cpuWarningPercent,
    cpu_recovered: s.cpuPercent < T.cpuRecoveredPercent,
    cpu_balanced: s.cpuPercent <= T.cpuBalancedPercent,
    memory_high: wasActive.memory_high ? s.memoryPercent >= T.memoryWarningClearPercent : s.memoryPercent > T.memoryWarningPercent,
    memory_recovered: s.memoryPercent < T.memoryRecoveredPercent,
    disk_low: wasActive.disk_low ? s.diskAvailablePercent <= T.diskAvailableClearPercent : s.diskAvailablePercent < T.diskAvailableWarningPercent,
    disk_recovered: s.diskAvailablePercent > T.diskAvailableRecoveredPercent,
    unhealthy: !s.healthy,
    healthy: s.healthy,
    online: true,
  };
}

/** Which incident a sustained condition opens. */
export const CONDITION_INCIDENTS: Array<{ condition: string; type: string; sustainSec: number }> = [
  { condition: 'unhealthy', type: 'app_failure', sustainSec: THRESHOLDS.unhealthySustainSec },
  { condition: 'cpu_high', type: 'cpu_overload', sustainSec: THRESHOLDS.cpuWarningSustainSec },
  { condition: 'memory_high', type: 'memory_pressure', sustainSec: THRESHOLDS.warningSustainSec },
  { condition: 'disk_low', type: 'disk_exhaustion', sustainSec: THRESHOLDS.warningSustainSec },
];

export type TechnicianLike = {
  workerId: number;
  specialty: string;
  isOnDuty: boolean;
  isBusy: boolean;
  active: boolean;
  assignedIncidentId: bigint | undefined | null;
  assignedResourceId: string | undefined | null;
};

/**
 * Hard assignment rules. Returns the reasons a technician cannot take an incident
 * (empty array = eligible). Ranking among eligible technicians (experience, seniority)
 * is done by the Technician Coordination Agent.
 */
export function ineligibilityReasons(
  tech: TechnicianLike,
  requiredSpecialty: string,
  resourceId: string | undefined | null,
  resourceAssignedWorkerId: number | undefined | null,
): string[] {
  const reasons: string[] = [];
  if (!tech.active) reasons.push('account inactive');
  if (tech.specialty !== requiredSpecialty) reasons.push(`specialty ${tech.specialty} does not match required ${requiredSpecialty}`);
  if (!tech.isOnDuty) reasons.push('not on duty');
  if (tech.isBusy || tech.assignedIncidentId != null) reasons.push('already handling an active incident');
  if (tech.assignedResourceId != null) reasons.push(`already assigned to ${tech.assignedResourceId}`);
  if (resourceId && resourceAssignedWorkerId != null && resourceAssignedWorkerId !== tech.workerId) {
    reasons.push(`${resourceId} already has assigned technician worker ${resourceAssignedWorkerId}`);
  }
  return reasons;
}

/** Display status color for a resource. */
export function resourceStatus(opts: { stale: boolean; worstOpenPriority: string | null; warningActive: boolean }): 'healthy' | 'warning' | 'critical' | 'offline' {
  if (opts.stale) return 'offline';
  if (opts.worstOpenPriority === 'P1') return 'critical';
  if (opts.worstOpenPriority || opts.warningActive) return 'warning';
  return 'healthy';
}

export function incidentCode(n: bigint | number): string {
  return `INC-${String(n).padStart(4, '0')}`;
}
