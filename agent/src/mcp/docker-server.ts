// Read-only Docker MCP server (stdio). Exposes container inventory, stats, processes, health and
// filtered logs for the compute resources. It never execs into, starts, stops or modifies a
// container — authorized changes go through the separate Docker Control API (Phase 5).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import 'dotenv/config';
import { cpuPercent, createDocker, memoryPercent, round1 } from '../docker.ts';

const docker = createDocker();
const ALLOWED = new Set((process.env.COMPUTE_RESOURCES ?? 'compute-1,compute-2').split(',').map((s) => s.trim()));
const Resource = z.string().describe('Compute resource container name, e.g. compute-1');

function guard(name: string) {
  if (!ALLOWED.has(name)) throw new Error(`unknown compute resource ${name}; allowed: ${[...ALLOWED].join(', ')}`);
  return docker.getContainer(name);
}
const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });

const server = new McpServer({ name: 'panic-docker-readonly', version: '1.0.0' });

server.registerTool(
  'list_containers',
  { description: 'List the compute resource containers with state, health and uptime.', inputSchema: {} },
  async () => {
    const list = await docker.listContainers({ all: true, filters: { label: ['panic.role=compute'] } });
    return ok(list.map((c) => ({ name: c.Names[0]?.replace(/^\//, ''), state: c.State, status: c.Status, image: c.Image })));
  },
);

server.registerTool(
  'container_stats',
  { description: 'Live CPU % (of the container CPU limit), memory %, and limits for one compute resource.', inputSchema: { container: Resource } },
  async ({ container }) => {
    const c = guard(container);
    const [stats, info] = await Promise.all([c.stats({ stream: false }), c.inspect()]);
    const limitCores = (info.HostConfig.NanoCpus ?? 0) / 1e9;
    return ok({
      container,
      cpu_percent: round1(cpuPercent(stats, limitCores)),
      cpu_limit_cores: limitCores || null,
      memory_percent: round1(memoryPercent(stats)),
      memory_limit_mb: Math.round((stats.memory_stats.limit ?? 0) / 1048576),
      pids: stats.pids_stats?.current ?? null,
    });
  },
);

server.registerTool(
  'container_processes',
  {
    description:
      'Processes inside a compute resource sorted by CPU, with command lines. Job processes show their name and nominal CPU share (--share=N). %CPU is averaged over the process lifetime. host_pid is the PID on the EC2 host (inside the container the same process has a different PID).',
    inputSchema: { container: Resource },
  },
  async ({ container }) => {
    const top = await guard(container).top({ ps_args: '-eo pid,pcpu,rss,etime,args' });
    const idx = (k: string) => top.Titles.findIndex((t: string) => t.toUpperCase().replace('%', '') === k);
    const [iPid, iCpu, iRss, iTime, iCmd] = ['PID', 'CPU', 'RSS', 'ELAPSED', 'COMMAND'].map(idx);
    const procs = top.Processes.map((p: string[]) => ({
      host_pid: Number(p[iPid]),
      cpu_percent: Number(p[iCpu]),
      rss_mb: Math.round(Number(p[iRss]) / 1024),
      elapsed: p[iTime],
      command: p[iCmd]?.slice(0, 160),
      job: /job\.js/.test(p[iCmd] ?? '') ? { id: p[iCmd].match(/--id=(\S+)/)?.[1], share: Number(p[iCmd].match(/--share=(\d+)/)?.[1]) } : null,
    }));
    procs.sort((a: { cpu_percent: number }, b: { cpu_percent: number }) => b.cpu_percent - a.cpu_percent);
    return ok({ container, process_count: procs.length, processes: procs.slice(0, 15) });
  },
);

server.registerTool(
  'container_health',
  { description: 'Running state, health-check status, restart count and the last health-check results.', inputSchema: { container: Resource } },
  async ({ container }) => {
    const info = await guard(container).inspect();
    const h = info.State.Health;
    return ok({
      container,
      status: info.State.Status,
      running: info.State.Running,
      health: h?.Status ?? 'none',
      failing_streak: h?.FailingStreak ?? 0,
      last_checks: (h?.Log ?? []).slice(-3).map((l) => ({ exit_code: l.ExitCode, output: l.Output.trim().slice(0, 120), at: l.End })),
      restart_count: info.RestartCount,
      started_at: info.State.StartedAt,
      oom_killed: info.State.OOMKilled,
    });
  },
);

server.registerTool(
  'container_logs',
  {
    description: 'Recent log lines from a compute resource, optionally filtered by a case-insensitive substring. Long output is truncated.',
    inputSchema: { container: Resource, minutes: z.number().int().min(1).max(60).default(10), contains: z.string().max(60).optional(), max_lines: z.number().int().min(1).max(50).default(20) },
  },
  async ({ container, minutes, contains, max_lines }) => {
    const buf = (await guard(container).logs({ stdout: true, stderr: true, since: Math.floor(Date.now() / 1000) - minutes * 60, tail: 500 })) as unknown as Buffer;
    const lines = demux(buf)
      .split('\n')
      .filter((l) => l.trim() && (!contains || l.toLowerCase().includes(contains.toLowerCase())))
      // drop routine periodic noise unless explicitly searched for
      .filter((l) => contains || !/"msg":"job progress"/.test(l));
    return ok({ container, matched: lines.length, lines: lines.slice(-max_lines).map((l) => l.slice(0, 300)) });
  },
);

/** Docker multiplexes stdout/stderr frames (8-byte headers) for non-TTY containers. */
function demux(buf: Buffer): string {
  if (!Buffer.isBuffer(buf)) return String(buf);
  const out: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length && (buf[i] === 1 || buf[i] === 2) && buf[i + 1] === 0) {
    const len = buf.readUInt32BE(i + 4);
    out.push(buf.subarray(i + 8, i + 8 + len));
    i += 8 + len;
  }
  return out.length ? Buffer.concat(out).toString('utf8') : buf.toString('utf8');
}

// Exit quietly if the parent process goes away (closed pipe).
process.stdout.on('error', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
await server.connect(new StdioServerTransport());
