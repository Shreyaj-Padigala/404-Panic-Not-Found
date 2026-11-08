// Agent 1 — Infrastructure Investigation Agent (Nemotron Super).
// Gathers real evidence through CloudWatch MCP and the read-only Docker MCP, then produces a
// structured root-cause report.
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { chatModel } from '../llm.ts';
import type { EventLogger } from '../events.ts';
import { investigationTools, type Evidence } from './tools.ts';
import type { IncidentRow } from './types.ts';

const MAX_TOOL_ROUNDS = 6;

export const InvestigationReport = z.object({
  affected_resource: z.string().describe('compute-1, compute-2, or the facility system id'),
  summary: z.string().describe('One or two sentences for the dashboard'),
  root_cause: z.string().describe('Most likely root cause, citing the evidence'),
  workload_type: z.enum(['runaway_process', 'job_overload', 'memory_pressure', 'disk_exhaustion', 'application_failure', 'network', 'facility', 'unknown']),
  offending_processes: z.array(z.object({ host_pid: z.number(), command: z.string(), cpu_percent: z.number() })).describe('Non-job processes responsible, if any'),
  migratable_jobs: z.array(z.object({ resource: z.string(), job_id: z.string(), cpu_share: z.number() })).describe('job.js jobs observed (all resources), with nominal CPU share'),
  key_measurements: z.array(z.object({ name: z.string(), value: z.string(), source: z.string() })),
  confidence: z.enum(['low', 'medium', 'high']),
});
export type InvestigationReport = z.infer<typeof InvestigationReport>;

const SYSTEM = `You are the Infrastructure Investigation Agent for a data center operated by NorthMark Compute & Cloud.
Two compute resources (Docker containers compute-1 and compute-2, each limited to 1 vCPU) run real workloads on AWS EC2.
Workloads are "jobs": processes running "job.js --id=<id> --share=<N>" that use about N% CPU and can be migrated between resources.
Any other process using significant CPU is NOT a normal job (for example a runaway process).

Investigate efficiently:
- Use the tools to collect real measurements. Prefer docker_processes + docker_stats for the affected resource, cloudwatch_metric to confirm duration, and check the other resource's load when CPU is involved (it matters for load balancing).
- Do not repeat a tool call you already made. Stop calling tools once the root cause is clear (usually 3-5 calls).
- If a tool returns an error (e.g. CloudWatch unavailable), continue with the other evidence.
- Never invent numbers: every measurement must come from a tool result.
- Refer to people by name or worker ID, never with gendered pronouns.`;

export async function investigate(incident: IncidentRow, context: string, log: EventLogger): Promise<{ report: InvestigationReport; evidence: Evidence[] }> {
  const evidence: Evidence[] = [];
  const tools = investigationTools(log, evidence);
  const byName = new Map<string, (typeof tools)[number]>(tools.map((t) => [t.name, t]));
  const model = chatModel('agents').bindTools(tools);

  const messages: BaseMessage[] = [
    new SystemMessage(SYSTEM),
    new HumanMessage(
      `Incident ${incident.code} (${incident.incidentType}, priority ${incident.priority}) on ${incident.resourceId ?? 'n/a'}.\nOriginal warning: ${incident.originalWarning}\n\nCurrent state from the operations database:\n${context}\n\nInvestigate and determine the root cause.`,
    ),
  ];

  await log('investigation', 'stage', `Investigating ${incident.resourceId ?? incident.code}`);
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const ai = (await model.invoke(messages)) as AIMessage;
    messages.push(ai);
    const calls = ai.tool_calls ?? [];
    if (!calls.length) break;
    const results = await Promise.all(
      calls.map(async (c) => {
        const t = byName.get(c.name);
        const out = t ? await (t as any).invoke(c.args) : JSON.stringify({ error: `unknown tool ${c.name}` });
        return new ToolMessage({ content: String(out), tool_call_id: c.id ?? c.name, name: c.name });
      }),
    );
    messages.push(...results);
  }

  // Final report from the collected evidence only (compact; no raw transcript).
  const lastNote = [...messages].reverse().find((m) => m instanceof AIMessage && typeof m.content === 'string' && m.content.trim());
  const report = await chatModel('agents', { maxTokens: 2000 })
    .withStructuredOutput(InvestigationReport, { method: 'jsonSchema' })
    .invoke([
      new SystemMessage(SYSTEM),
      new HumanMessage(
        `Incident ${incident.code}: ${incident.originalWarning}\n\nEvidence collected (tool results):\n${JSON.stringify(
          evidence.map((e) => ({ source: e.source, tool: e.tool, args: e.args, result: e.result })),
        )}\n\n${lastNote ? `Your notes: ${String(lastNote.content).slice(0, 1500)}\n\n` : ''}Write the final investigation report, based only on this evidence.`,
      ),
    ]);
  const reconciled = reconcileWorkload(report, evidence, incident.resourceId);
  if (reconciled.workload_type !== report.workload_type) {
    await log('investigation', 'decision', `Workload type corrected from evidence: ${report.workload_type} -> ${reconciled.workload_type}`);
  }
  await log('investigation', 'decision', `Root cause identified: ${reconciled.root_cause}`, reconciled);
  return { report: reconciled, evidence };
}

/**
 * The workload type drives which recovery operation is allowed, so it is derived from the evidence
 * in code rather than trusted from the model's label: a non-job process using significant CPU on
 * the affected resource means a runaway process.
 */
export function reconcileWorkload(report: InvestigationReport, evidence: Evidence[], resource: string | null): InvestigationReport {
  const observed = evidence
    .filter((e) => e.tool === 'container_processes' && (e.result as any)?.container === resource)
    .flatMap((e) => ((e.result as any)?.processes ?? []) as Array<{ host_pid: number; cpu_percent: number; command: string; job: unknown }>)
    .filter((p) => !p.job && p.cpu_percent >= 20 && !/(^|\/)node( |$)|server\.js/.test(p.command));
  if (observed.length || report.offending_processes.length) {
    return {
      ...report,
      workload_type: 'runaway_process',
      offending_processes: report.offending_processes.length
        ? report.offending_processes
        : observed.map((p) => ({ host_pid: p.host_pid, command: p.command, cpu_percent: p.cpu_percent })),
    };
  }
  return report;
}
