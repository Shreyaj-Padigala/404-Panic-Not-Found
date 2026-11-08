// Investigation tools given to the Infrastructure Investigation Agent.
//
// Each tool is a small, strict wrapper around a real MCP tool call (CloudWatch MCP or the
// read-only Docker MCP). Results are condensed before reaching Nemotron (long logs filtered,
// series summarized), identical calls in one workflow are served from a cache, and every call is
// recorded as an agent event (evidence for judges).
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { callMcp, mcpUnavailableReason, type McpServerName } from '../mcp/clients.ts';
import type { EventLogger } from '../events.ts';
import { computeResources } from '../config.ts';

const NAMESPACE = 'PanicNotFound/Compute';
const LOG_GROUP = '/panic-not-found/compute';
const Resource = z.enum(computeResources as [string, ...string[]]).describe('Compute resource id');
const MetricName = z.enum(['CPUUtilization', 'MemoryUtilization', 'DiskAvailablePercent', 'RunningJobs']);

export type Evidence = { source: string; tool: string; args: unknown; result: unknown; at: string };

const r1 = (n: number) => Math.round(n * 10) / 10;
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

function summarizeSeries(points: Array<{ timestamp: string; value: number }>) {
  if (!points.length) return { datapoints: 0, note: 'no datapoints in window' };
  const sorted = [...points].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const values = sorted.map((p) => p.value);
  return {
    datapoints: values.length,
    latest: r1(values[values.length - 1]),
    min: r1(Math.min(...values)),
    max: r1(Math.max(...values)),
    avg: r1(values.reduce((s, v) => s + v, 0) / values.length),
    first_at: sorted[0].timestamp,
    last_at: sorted[sorted.length - 1].timestamp,
    recent: sorted.slice(-8).map((p) => r1(p.value)),
  };
}

export function investigationTools(log: EventLogger, evidence: Evidence[]) {
  const cache = new Map<string, unknown>();

  async function mcp(server: McpServerName, toolName: string, args: Record<string, unknown>, condense: (raw: any) => unknown) {
    const key = `${server}.${toolName}:${JSON.stringify(args)}`;
    // In-flight + completed calls are shared, so parallel duplicates make a single MCP request.
    const existing = cache.get(key) as Promise<unknown> | undefined;
    if (existing) return { ...((await existing) as object), reused_from_earlier_call: true };
    const unavailable = mcpUnavailableReason(server);
    if (unavailable) return { error: unavailable };
    const p = (async () => {
      await log('investigation', 'tool_call', `MCP ${server}.${toolName}`, args);
      const started = Date.now();
      try {
        const result = condense(await callMcp(server, toolName, args));
        evidence.push({ source: `${server}-mcp`, tool: toolName, args, result, at: new Date().toISOString() });
        await log('investigation', 'tool_result', `MCP ${server}.${toolName} ok (${Date.now() - started} ms)`, result);
        return result;
      } catch (e) {
        const error = (e as Error).message.slice(0, 600);
        await log('investigation', 'error', `MCP ${server}.${toolName} failed: ${error}`, error);
        cache.delete(key); // allow a retry later
        return { error };
      }
    })();
    cache.set(key, p);
    return p;
  }
  const json = (v: unknown) => JSON.stringify(v);

  return [
    tool(
      async ({ resource, metric, minutes }) =>
        json(
          await mcp(
            'cloudwatch',
            'get_metric_data',
            {
              namespace: NAMESPACE,
              metric_name: metric,
              dimensions: [{ name: 'ComputeResource', value: resource }],
              start_time: iso(minutes),
              end_time: iso(0),
              statistic: 'AVG',
              target_datapoints: 30,
            },
            (raw) => ({
              resource,
              metric,
              window_minutes: minutes,
              ...summarizeSeries(raw?.metricDataResults?.[0]?.datapoints ?? []),
            }),
          ),
        ),
      {
        name: 'cloudwatch_metric',
        description: 'Real CloudWatch history for one compute resource metric (summary: latest/min/max/avg and recent values). Use it to confirm how long a condition has lasted.',
        schema: z.object({ resource: Resource, metric: MetricName, minutes: z.number().int().min(5).max(180).default(30) }),
      },
    ),
    tool(
      async () =>
        json(
          await mcp('cloudwatch', 'get_active_alarms', { max_items: 25 }, (raw) => ({
            alarms_in_alarm_state: (raw?.metric_alarms ?? [])
              .filter((a: any) => String(a.alarm_name).startsWith('panic-'))
              .map((a: any) => ({ name: a.alarm_name, metric: a.metric_name, threshold: a.threshold, reason: String(a.state_reason).slice(0, 200), since: a.state_updated_timestamp })),
          })),
        ),
      { name: 'cloudwatch_active_alarms', description: 'CloudWatch alarms for the data center that are currently in ALARM state.', schema: z.object({}) },
    ),
    tool(
      async ({ resource, minutes, contains }) => {
        const filter = contains ? `| filter @message like /${contains.replace(/[^a-zA-Z0-9 _.:-]/g, '')}/ ` : '';
        return json(
          await mcp(
            'cloudwatch',
            'execute_log_insights_query',
            {
              log_group_names: [LOG_GROUP],
              start_time: iso(minutes),
              end_time: iso(0),
              query_string: `fields @timestamp, @message | filter @logStream = '${resource}' ${filter}| filter @message not like /job progress/ | sort @timestamp desc | limit 15`,
              limit: 15,
              max_timeout: 20,
            },
            (raw) => ({ resource, status: raw?.status, lines: (raw?.results ?? []).map((r: any) => `${r['@timestamp']} ${String(r['@message']).slice(0, 240)}`) }),
          ),
        );
      },
      {
        name: 'cloudwatch_logs',
        description: 'Recent container logs for a compute resource from CloudWatch Logs (filtered, newest first). Optional substring filter.',
        schema: z.object({ resource: Resource, minutes: z.number().int().min(1).max(120).default(15), contains: z.string().max(40).optional() }),
      },
    ),
    tool(async ({ resource }) => json(await mcp('docker', 'container_stats', { container: resource }, (x) => x)), {
      name: 'docker_stats',
      description: 'Live CPU % (of the 1 vCPU limit) and memory % for a compute resource, from Docker.',
      schema: z.object({ resource: Resource }),
    }),
    tool(async ({ resource }) => json(await mcp('docker', 'container_processes', { container: resource }, (x) => x)), {
      name: 'docker_processes',
      description:
        'Processes in a compute resource sorted by CPU. Job processes (job.js) are migratable workload jobs with a nominal CPU share; anything else using lots of CPU is a non-job (e.g. runaway) process.',
      schema: z.object({ resource: Resource }),
    }),
    tool(async ({ resource }) => json(await mcp('docker', 'container_health', { container: resource }, (x) => x)), {
      name: 'docker_health',
      description: 'Container running state and health-check results for a compute resource.',
      schema: z.object({ resource: Resource }),
    }),
    tool(
      async ({ resource, contains }) =>
        json(await mcp('docker', 'container_logs', { container: resource, minutes: 15, max_lines: 15, ...(contains ? { contains } : {}) }, (x) => x)),
      {
        name: 'docker_logs',
        description: 'Recent container log lines from Docker for a compute resource (routine progress lines removed). Optional substring filter.',
        schema: z.object({ resource: Resource, contains: z.string().max(40).optional() }),
      },
    ),
  ];
}
