// Agent 3 — Technician Coordination Agent (Nemotron Super, during the call).
// Hard rules (specialty, on duty, not busy, one resource per technician) are applied with the same
// code SpacetimeDB enforces; Nemotron ranks the eligible technicians (experience, seniority) and
// the assign_incident reducer makes the final, authoritative check.
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { chatModel } from '../llm.ts';
import { stdb, ReducerError } from '../stdb.ts';
import type { EventLogger } from '../events.ts';
import type { IncidentRow, TechnicianRow } from './types.ts';
import type { RiskAssessment } from './risk.ts';
import { ineligibilityReasons, SENIORITY_RANK } from '../../../spacetimedb/src/rules.ts';

const Choice = z.object({
  worker_id: z.number().int(),
  rationale: z.string().describe('Why this technician: expertise, schedule, availability, experience, seniority'),
});

export type AssignmentOutcome =
  | { assigned: true; workerId: number; name: string; rationale: string }
  | { assigned: false; reason: string };

type Candidate = TechnicianRow & { relevantResolved: number };

/** Deterministic fallback ranking: relevant experience, then seniority, then total experience. */
function rank(cands: Candidate[]): Candidate[] {
  return [...cands].sort(
    (a, b) => b.relevantResolved - a.relevantResolved || (SENIORITY_RANK[b.seniority] ?? 0) - (SENIORITY_RANK[a.seniority] ?? 0) || b.incidentsHandled - a.incidentsHandled,
  );
}

export async function coordinate(incident: IncidentRow, assessment: RiskAssessment, log: EventLogger): Promise<AssignmentOutcome> {
  await log('coordination', 'stage', `Finding a ${assessment.required_specialty} technician`);
  const techs = await stdb.sql<TechnicianRow>('SELECT * FROM technician');
  const resources = await stdb.sql<{ resourceId: string; assignedWorkerId: number | null }>('SELECT resource_id, assigned_worker_id FROM compute_resource');
  const history = await stdb.sql<{ incidentId: number; workerId: number; endReason: string | null }>('SELECT incident_id, worker_id, end_reason FROM assignment');
  const pastIncidents = await stdb.sql<{ incidentId: number; incidentType: string }>('SELECT incident_id, incident_type FROM incident');
  const typeOf = new Map(pastIncidents.map((i) => [i.incidentId, i.incidentType]));
  const resource = incident.category === 'compute' ? resources.find((r) => r.resourceId === incident.resourceId) : undefined;

  const evaluated = techs.map((t) => ({
    tech: t,
    reasons: ineligibilityReasons(
      { ...t, assignedIncidentId: t.assignedIncidentId == null ? null : BigInt(t.assignedIncidentId) },
      assessment.required_specialty,
      resource?.resourceId,
      resource?.assignedWorkerId,
    ),
  }));
  const eligible: Candidate[] = evaluated
    .filter((e) => !e.reasons.length)
    .map((e) => ({
      ...e.tech,
      relevantResolved: history.filter((h) => h.workerId === e.tech.workerId && h.endReason === 'resolved' && typeOf.get(h.incidentId) === incident.incidentType).length,
    }));
  await log('coordination', 'tool_result', `Schedule check: ${eligible.length} eligible of ${techs.length} technicians`, {
    eligible: eligible.map((c) => `Worker ${c.workerId} ${c.name} (${c.seniority}, handled ${c.incidentsHandled}, relevant ${c.relevantResolved})`),
    ineligible: evaluated.filter((e) => e.reasons.length && e.tech.specialty === assessment.required_specialty).map((e) => `Worker ${e.tech.workerId}: ${e.reasons.join('; ')}`),
  });

  if (!eligible.length) {
    const reason = `No eligible ${assessment.required_specialty} technician is on duty and available`;
    await stdb.call('queue_incident', [incident.incidentId, reason]);
    await log('coordination', 'decision', `${incident.code} queued: ${reason}`);
    return { assigned: false, reason };
  }

  let ordered = rank(eligible);
  let rationale = 'Highest-ranked eligible technician (relevant experience, then seniority).';
  if (eligible.length > 1) {
    const choice = await chatModel('agents', { maxTokens: 800 })
      .withStructuredOutput(Choice, { method: 'jsonSchema' })
      .invoke([
        new SystemMessage(
          'You are the Technician Coordination Agent. Choose the most suitable technician from the ELIGIBLE list only. ' +
            'Technical expertise matters more than seniority; prefer relevant incident experience; seniority breaks ties. A qualified intern may be chosen if most suitable. ' +
            'In the rationale, refer to technicians by name or worker ID only — never use gendered pronouns (use "they" if needed).',
        ),
        new HumanMessage(
          `Incident ${incident.code}: ${incident.title}. Root cause: ${assessment.rationale}\nRequired specialty: ${assessment.required_specialty}\n` +
            `Eligible technicians:\n${eligible.map((c) => `- worker_id ${c.workerId}: ${c.name}, ${c.jobTitle} (${c.seniority}), ${c.incidentsHandled} incidents handled, ${c.relevantResolved} similar incidents resolved`).join('\n')}`,
        ),
      ]);
    const picked = eligible.find((c) => c.workerId === choice.worker_id);
    if (picked) {
      ordered = [picked, ...ordered.filter((c) => c !== picked)];
      rationale = choice.rationale;
    } else {
      await log('coordination', 'decision', `Model chose worker ${choice.worker_id}, who is not eligible; using deterministic ranking`);
    }
  }

  for (const cand of ordered) {
    try {
      await stdb.call('assign_incident', [incident.incidentId, cand.workerId, rationale]); // the reducer records the assignment event
      return { assigned: true, workerId: cand.workerId, name: cand.name, rationale };
    } catch (e) {
      if (!(e instanceof ReducerError)) throw e;
      await log('coordination', 'error', `SpacetimeDB rejected Worker ${cand.workerId}`, e.message);
      rationale = `Next-best eligible technician after Worker ${cand.workerId} became unavailable.`;
    }
  }
  const reason = 'All eligible technicians became unavailable during assignment';
  await stdb.call('queue_incident', [incident.incidentId, reason]);
  return { assigned: false, reason };
}
