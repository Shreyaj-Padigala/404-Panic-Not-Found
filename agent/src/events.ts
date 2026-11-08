// Records agent activity in SpacetimeDB (agent_event table) so the dashboard sidebar can show
// stages, tool calls, results and decisions live. Logging never breaks the workflow.
import { EventEmitter } from 'node:events';
import { opt, stdb } from './stdb.ts';

/** In-process feed of agent events (the phone agent speaks short progress milestones from it). */
export const agentBus = new EventEmitter();
agentBus.setMaxListeners(100);
export type BusEvent = { workflowId: string; incidentId: number | null; agent: string; kind: string; summary: string };

export type AgentName = 'investigation' | 'risk_remediation' | 'coordination' | 'system' | 'voice';
export type EventKind = 'stage' | 'tool_call' | 'tool_result' | 'decision' | 'message' | 'error';

export type EventLogger = (agent: AgentName, kind: EventKind, summary: string, detail?: unknown) => Promise<void>;

export function eventLogger(workflowId: string, incidentId: bigint | number | null): EventLogger {
  return async (agent, kind, summary, detail) => {
    const text = detail == null ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail);
    const line = `[${workflowId}] ${agent}/${kind}: ${summary}`;
    if (process.env.AGENT_VERBOSE !== 'false') console.log(line);
    agentBus.emit('event', { workflowId, incidentId: incidentId == null ? null : Number(incidentId), agent, kind, summary } satisfies BusEvent);
    try {
      await stdb.call('log_agent_event', [workflowId, opt(incidentId == null ? null : Number(incidentId)), agent, kind, summary.slice(0, 500), text.slice(0, 8000)]);
    } catch (e) {
      console.warn(`[events] could not record event: ${(e as Error).message}`);
    }
  };
}
