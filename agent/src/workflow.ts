// LangGraph incident workflow: load -> investigate -> assess -> coordinate.
// The same workflow is triggered by the phone agent and the chat sidebar (Phases 6-7).
// Recovery execution and verification after assignment are added in Phase 5.
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { stdb } from './stdb.ts';
import { eventLogger, type EventLogger } from './events.ts';
import { chatModel } from './llm.ts';
import { investigate, InvestigationReport } from './agents/investigation.ts';
import { assessRisk, type RiskAssessment } from './agents/risk.ts';
import { coordinate, type AssignmentOutcome } from './agents/coordination.ts';
import type { Evidence } from './agents/tools.ts';
import type { ComputeResourceRow, IncidentRow } from './agents/types.ts';
import { startRecovery, type RecoveryResult } from './recovery/recover.ts';
import { OPEN_STATUSES } from '../../spacetimedb/src/rules.ts';

const State = Annotation.Root({
  incidentId: Annotation<number>,
  workflowId: Annotation<string>,
  requestedBy: Annotation<string>,
  incident: Annotation<IncidentRow | null>,
  otherOpen: Annotation<IncidentRow[]>,
  report: Annotation<InvestigationReport | null>,
  evidence: Annotation<Evidence[]>,
  assessment: Annotation<RiskAssessment | null>,
  outcome: Annotation<AssignmentOutcome | null>,
});
type S = typeof State.State;

const loggers = new Map<string, EventLogger>();
const logFor = (s: S) => loggers.get(s.workflowId)!;

async function load(s: S): Promise<Partial<S>> {
  const all = await stdb.sql<IncidentRow>('SELECT * FROM incident');
  const incident = all.find((i) => i.incidentId === s.incidentId) ?? null;
  if (!incident) throw new Error(`incident ${s.incidentId} not found`);
  if (!OPEN_STATUSES.includes(incident.status)) throw new Error(`${incident.code} is ${incident.status}`);
  if (incident.assignedWorkerId != null) throw new Error(`${incident.code} is already assigned to Worker ${incident.assignedWorkerId}`);
  await stdb.call('set_incident_status', [incident.incidentId, 'investigating', `Workflow ${s.workflowId} started by ${s.requestedBy}`]);
  await logFor(s)('system', 'stage', `${incident.code} workflow started (requested by ${s.requestedBy})`);
  return { incident, otherOpen: all.filter((i) => i.incidentId !== incident.incidentId && OPEN_STATUSES.includes(i.status)) };
}

async function investigateNode(s: S): Promise<Partial<S>> {
  const inc = s.incident!;
  const log = logFor(s);
  if (inc.category === 'facility') {
    // Simulated facility systems: no container telemetry exists, so reason over the simulated readings.
    const [facility] = await stdb.sql(`SELECT * FROM facility_system WHERE system_id = '${inc.resourceId}'`);
    await log('investigation', 'tool_result', `Simulated facility reading for ${inc.resourceId}`, facility);
    const report = await chatModel('agents', { maxTokens: 1500 })
      .withStructuredOutput(InvestigationReport, { method: 'jsonSchema' })
      .invoke([
        new SystemMessage('You investigate data center facility incidents. The readings are SIMULATED (no physical sensors on EC2); say so in the summary.'),
        new HumanMessage(`Incident ${inc.code}: ${inc.originalWarning}\nFacility system state: ${JSON.stringify(facility)}\nWrite the investigation report (workload_type "facility").`),
      ]);
    await log('investigation', 'decision', `Root cause identified: ${report.root_cause}`, report);
    return { report, evidence: [] };
  }
  const resources = await stdb.sql<ComputeResourceRow>('SELECT * FROM compute_resource');
  const context = resources
    .map((r) => `- ${r.resourceId}: status ${r.status}, CPU ${r.cpuPercent}%, memory ${r.memoryPercent}%, disk available ${r.diskAvailablePercent}%, healthy ${r.healthy}, jobs ${r.runningJobs}`)
    .join('\n');
  const { report, evidence } = await investigate(inc, context, log);
  return { report, evidence };
}

async function assessNode(s: S): Promise<Partial<S>> {
  const inc = s.incident!;
  const assessment = await assessRisk(inc, s.report!, s.otherOpen, logFor(s));
  await stdb.call('set_incident_assessment', [
    inc.incidentId,
    s.report!.root_cause,
    `${assessment.severity} — ${assessment.urgency}`,
    assessment.priority,
    assessment.required_specialty,
    assessment.recommended_action.trim() === assessment.approved_operation
      ? `${assessment.approved_operation} — ${assessment.operation_target}`
      : `${assessment.approved_operation}: ${assessment.recommended_action}`,
  ]);
  return { assessment };
}

async function coordinateNode(s: S): Promise<Partial<S>> {
  const outcome = await coordinate(s.incident!, s.assessment!, logFor(s));
  return { outcome };
}

export const incidentGraph = new StateGraph(State)
  .addNode('load', load)
  .addNode('investigate', investigateNode)
  .addNode('assess', assessNode)
  .addNode('coordinate', coordinateNode)
  .addEdge(START, 'load')
  .addEdge('load', 'investigate')
  .addEdge('investigate', 'assess')
  .addEdge('assess', 'coordinate')
  .addEdge('coordinate', END)
  .compile();

export type WorkflowResult = {
  workflowId: string;
  incidentCode: string;
  report: InvestigationReport;
  assessment: RiskAssessment;
  outcome: AssignmentOutcome;
  durationMs: number;
  /** Recovery started automatically after assignment (runs independently of the caller). */
  recovery: Promise<RecoveryResult> | null;
};

const running = new Map<number, Promise<WorkflowResult>>();

/** Runs (or joins the already-running) response workflow for an incident. */
export function runIncidentWorkflow(incidentId: number, requestedBy: string): Promise<WorkflowResult> {
  const existing = running.get(incidentId);
  if (existing) return existing;
  const workflowId = `wf-${incidentId}-${Date.now().toString(36)}`;
  const log = eventLogger(workflowId, incidentId);
  loggers.set(workflowId, log);
  const started = Date.now();
  const p = (async () => {
    try {
      const final = await incidentGraph.invoke({ incidentId, workflowId, requestedBy, incident: null, otherOpen: [], report: null, evidence: [], assessment: null, outcome: null });
      const result: WorkflowResult = {
        workflowId,
        incidentCode: final.incident!.code,
        report: final.report!,
        assessment: final.assessment!,
        outcome: final.outcome!,
        durationMs: Date.now() - started,
        recovery: null,
      };
      await log('system', 'stage', `Workflow complete in ${(result.durationMs / 1000).toFixed(1)}s`, { outcome: result.outcome });
      if (result.outcome.assigned) {
        // The call can end now; recovery continues on its own.
        result.recovery = startRecovery(incidentId, 'agent');
        result.recovery.catch((e) => console.error(`[recovery] ${result.incidentCode}: ${(e as Error).message}`));
      }
      return result;
    } catch (e) {
      await log('system', 'error', `Workflow failed: ${(e as Error).message}`);
      throw e;
    } finally {
      running.delete(incidentId);
      loggers.delete(workflowId);
    }
  })();
  running.set(incidentId, p);
  return p;
}
