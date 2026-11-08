// Restricted Docker Control API — the ONLY component allowed to change compute resources.
//
// - Listens on 127.0.0.1 only and requires a per-process bearer token.
// - Exactly four approved operations: kill_process, move_job, stop_job, restart_container.
// - Only compute-1 / compute-2. Every operation re-checks live state before acting:
//   kill_process refuses PID 1, the job runner and job processes; job operations go through
//   each container's job API (127.0.0.1:8080 inside the container).
// - Every request and result is appended to logs/control-api.log (audit trail).
// The read-only Docker MCP server is used for investigation; this API is used for recovery.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import type Docker from 'dockerode';
import { z } from 'zod';
import { createDocker } from '../docker.ts';
import { computeResources } from '../config.ts';
import { execIn } from './exec.ts';

const Resource = z.enum(computeResources as [string, ...string[]]);
const JobId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

export const OperationSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('kill_process'), resource: Resource, command: z.string().min(1).max(60) }),
  z.object({ operation: z.literal('move_job'), from: Resource, to: Resource, jobId: JobId }),
  z.object({ operation: z.literal('stop_job'), resource: Resource, jobId: JobId }),
  z.object({ operation: z.literal('restart_container'), resource: Resource }),
]);
export type Operation = z.infer<typeof OperationSchema>;
export type OperationResult = { ok: boolean; summary: string; details: unknown };

const PROTECTED = /(^|\/)node( |$)|job\.js|server\.js/;

class ControlError extends Error {}

async function jobApi(docker: Docker, resource: string, method: 'GET' | 'POST', path: string, body?: unknown) {
  const args = ['wget', '-qO-', '-T', '10'];
  if (method === 'POST') args.push('--header=content-type: application/json', `--post-data=${JSON.stringify(body ?? {})}`);
  args.push(`http://127.0.0.1:8080${path}`);
  const r = await execIn(docker.getContainer(resource), args);
  if (r.exitCode !== 0) throw new ControlError(`job API ${method} ${path} on ${resource} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  return JSON.parse(r.stdout);
}

async function listContainerProcesses(docker: Docker, resource: string) {
  // Container-namespace PIDs (what `kill` inside the container needs).
  const r = await execIn(docker.getContainer(resource), ['ps', '-o', 'pid,args']);
  return r.stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ pid: Number(m[1]), args: m[2] }));
}

export async function executeOperation(docker: Docker, op: Operation): Promise<OperationResult> {
  switch (op.operation) {
    case 'kill_process': {
      if (PROTECTED.test(op.command)) throw new ControlError(`refused: "${op.command}" is a protected process (job runner / job)`);
      const procs = await listContainerProcesses(docker, op.resource);
      const targets = procs.filter((p) => p.pid !== 1 && !PROTECTED.test(p.args) && (p.args === op.command || p.args.split(/\s+/)[0].split('/').pop() === op.command));
      if (!targets.length) return { ok: true, summary: `no "${op.command}" process running on ${op.resource} (already stopped)`, details: { killed: [] } };
      const c = docker.getContainer(op.resource);
      for (const t of targets) await execIn(c, ['kill', '-TERM', String(t.pid)]);
      await new Promise((r) => setTimeout(r, 1000));
      const remaining = (await listContainerProcesses(docker, op.resource)).filter((p) => targets.some((t) => t.pid === p.pid));
      for (const t of remaining) await execIn(c, ['kill', '-KILL', String(t.pid)]);
      return {
        ok: true,
        summary: `terminated ${targets.length} "${op.command}" process(es) on ${op.resource} (container PID ${targets.map((t) => t.pid).join(', ')})`,
        details: { killed: targets, forceKilled: remaining.map((p) => p.pid) },
      };
    }
    case 'move_job': {
      if (op.from === op.to) throw new ControlError('source and destination are the same resource');
      const { jobs } = await jobApi(docker, op.from, 'GET', '/jobs');
      const job = (jobs as Array<{ id: string; name: string; cpu_share: number; baseline: boolean }>).find((j) => j.id === op.jobId);
      if (!job) throw new ControlError(`job ${op.jobId} is not running on ${op.from}`);
      const started = await jobApi(docker, op.to, 'POST', '/jobs', { id: job.id, name: job.name, cpu_share: job.cpu_share, baseline: job.baseline });
      await jobApi(docker, op.from, 'POST', `/jobs/${encodeURIComponent(job.id)}/stop`);
      return { ok: true, summary: `moved job ${job.id} (${job.cpu_share}% CPU) from ${op.from} to ${op.to}`, details: { job, startedOn: op.to, started } };
    }
    case 'stop_job': {
      const r = await jobApi(docker, op.resource, 'POST', `/jobs/${encodeURIComponent(op.jobId)}/stop`);
      return { ok: true, summary: `stopped job ${op.jobId} on ${op.resource}`, details: r };
    }
    case 'restart_container': {
      await docker.getContainer(op.resource).restart({ t: 10 });
      return { ok: true, summary: `restarted ${op.resource}`, details: {} };
    }
  }
}

export type ControlApi = { url: string; token: string; close: () => Promise<void> };

/** Starts the Control API on 127.0.0.1 (port 0 = pick a free port). */
export async function startControlApi(port = 0): Promise<ControlApi> {
  const docker = createDocker();
  const token = randomBytes(24).toString('hex');
  mkdirSync('logs', { recursive: true });
  const audit = (entry: unknown) => appendFileSync('logs/control-api.log', `${JSON.stringify({ at: new Date().toISOString(), ...(entry as object) })}\n`);

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
    if (req.method !== 'POST' || req.url !== '/v1/operations') return send(404, { error: 'not found' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 10_000) return send(413, { error: 'body too large' });
    }
    let op: Operation;
    try {
      op = OperationSchema.parse(JSON.parse(raw).operation ? JSON.parse(raw) : {});
    } catch (e) {
      audit({ rejected: raw.slice(0, 300), reason: 'not an approved operation' });
      const issue = e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.') || 'operation'}: ${i.message}`).join('; ') : 'invalid JSON';
      return send(400, { error: `not an approved operation (${issue})`.slice(0, 300) });
    }
    try {
      const result = await executeOperation(docker, op);
      audit({ op, result });
      send(200, result);
    } catch (e) {
      const error = (e as Error).message;
      audit({ op, error });
      send(e instanceof ControlError ? 409 : 500, { ok: false, error });
    }
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, token, close: () => new Promise((r) => server.close(() => r())) };
}

/** Client for the Control API. Throws with the API's error message on refusal/failure. */
export async function controlRequest(api: ControlApi, op: Operation): Promise<OperationResult> {
  const res = await fetch(`${api.url}/v1/operations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(op),
  });
  const body = (await res.json()) as OperationResult & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `control API HTTP ${res.status}`);
  return body;
}
