// Agent 2 — Risk & Remediation Agent, assessment step (Nemotron Super, during the call).
// Severity, priority, cascading risks, required specialty and the approved recovery operation.
// Execution of the recovery (after the call) is Phase 5.
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { chatModel } from '../llm.ts';
import type { EventLogger } from '../events.ts';
import type { InvestigationReport } from './investigation.ts';
import type { IncidentRow } from './types.ts';
import { INCIDENT_TYPES, SPECIALTIES } from '../../../spacetimedb/src/rules.ts';

export const APPROVED_OPERATIONS = ['kill_process', 'rebalance_jobs', 'stop_job', 'restart_container', 'cleanup_disk', 'facility_response', 'none'] as const;

export const RiskAssessment = z.object({
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  priority: z.enum(['P1', 'P2', 'P3', 'P4']),
  urgency: z.string().describe('How soon action is needed and why (one sentence)'),
  cascading_risks: z.array(z.string()).describe('What could fail next if nothing is done'),
  required_specialty: z.enum(SPECIALTIES),
  recommended_action: z.string().describe('Safest effective corrective action, one or two sentences'),
  approved_operation: z.enum(APPROVED_OPERATIONS),
  operation_target: z.string().describe('What the operation acts on, e.g. "process yes (pid 2071) on compute-1" or "jobs render-batch-a, render-batch-b from compute-1 to compute-2"'),
  rationale: z.string(),
});
export type RiskAssessment = z.infer<typeof RiskAssessment>;

const SYSTEM = `You are the Risk & Remediation Agent for a data center (NorthMark Compute & Cloud).
Priority policy (follow it strictly):
- P1 Critical: compute failure / application outage, or immediate physical equipment danger.
- P2 High: internal compute-resource warnings without outage (CPU overload, memory pressure, disk exhaustion).
- P3 Medium: facility resource warnings (water overconsumption, cooling inefficiency, power demand).
- P4 Low: preventive maintenance.
Internal compute problems generally outrank facility consumption warnings; immediate physical safety risks override this.

Approved recovery operations (choose the safest one that fixes the root cause):
- kill_process: terminate a non-job runaway process.
- rebalance_jobs: move migratable jobs to the other compute resource so both stay <= 90% CPU.
- stop_job: stop a specific job (only if rebalancing cannot work).
- restart_container: restart an unresponsive compute resource.
- cleanup_disk: delete disposable files in the test volume.
- facility_response: a technician-performed physical response (simulated facility systems).
- none: no safe automated action.
Required specialty: compute_hardware for compute-resource workload/configuration problems; cooling for cooling and water; electrical for power; network for connectivity.
Never use gendered pronouns for people.`;

/** Priorities allowed by policy; outside these, the incident type's default is used. */
export function clampPriority(incident: IncidentRow, p: string): string {
  const outage = ['app_failure', 'resource_offline'].includes(incident.incidentType);
  const allowed = incident.category === 'facility' ? ['P1', 'P3'] : outage ? ['P1'] : ['P2'];
  return allowed.includes(p) ? p : INCIDENT_TYPES[incident.incidentType]?.priority ?? incident.priority;
}

/** The operation must match the diagnosed workload. */
export function guardOperation(report: InvestigationReport, a: RiskAssessment): RiskAssessment['approved_operation'] {
  const expected: Partial<Record<InvestigationReport['workload_type'], RiskAssessment['approved_operation'][]>> = {
    runaway_process: ['kill_process'],
    job_overload: ['rebalance_jobs', 'stop_job'],
    disk_exhaustion: ['cleanup_disk'],
    application_failure: ['restart_container'],
    facility: ['facility_response'],
  };
  const workload = report.offending_processes?.length ? 'runaway_process' : report.workload_type;
  const ok = expected[workload];
  return !ok || ok.includes(a.approved_operation) ? a.approved_operation : ok[0];
}

export async function assessRisk(incident: IncidentRow, report: InvestigationReport, otherOpen: IncidentRow[], log: EventLogger): Promise<RiskAssessment> {
  await log('risk_remediation', 'stage', 'Assessing severity and recovery strategy');
  const raw = await chatModel('agents', { maxTokens: 2000 })
    .withStructuredOutput(RiskAssessment, { method: 'jsonSchema' })
    .invoke([
      new SystemMessage(SYSTEM),
      new HumanMessage(
        `Incident ${incident.code} (${incident.incidentType}) on ${incident.resourceId}: ${incident.originalWarning}\n` +
          `Investigation report: ${JSON.stringify(report)}\n` +
          `Other open incidents: ${otherOpen.length ? otherOpen.map((i) => `${i.code} ${i.priority} ${i.title} [${i.status}]`).join('; ') : 'none'}\n` +
          'Assess the risk and choose the recovery strategy.',
      ),
    ]);
  const priority = clampPriority(incident, raw.priority) as RiskAssessment['priority'];
  const assessment: RiskAssessment = {
    ...raw,
    priority,
    // Only P1 (outage / immediate physical danger) is "critical".
    severity: raw.severity === 'critical' && priority !== 'P1' ? 'high' : raw.severity,
    approved_operation: guardOperation(report, raw),
    required_specialty: (INCIDENT_TYPES[incident.incidentType]?.category === 'compute' && report.workload_type !== 'network' ? 'compute_hardware' : raw.required_specialty) as RiskAssessment['required_specialty'],
  };
  if (assessment.priority !== raw.priority || assessment.severity !== raw.severity || assessment.approved_operation !== raw.approved_operation || assessment.required_specialty !== raw.required_specialty) {
    await log('risk_remediation', 'decision', 'Guardrails adjusted the assessment to policy', { model: raw, enforced: assessment });
  }
  await log('risk_remediation', 'decision', `Severity ${assessment.severity}, ${assessment.priority}; action: ${assessment.approved_operation} (${assessment.operation_target})`, assessment);
  return assessment;
}
