// Telemetry pipeline: real Docker measurements for each compute resource -> SpacetimeDB
// (record_compute_metrics), every TELEMETRY_INTERVAL_SEC. SpacetimeDB's deterministic threshold
// logic turns sustained warnings into incidents.
import type Docker from 'dockerode';
import { config, computeResources } from './config.ts';
import { cpuPercent, createDocker, memoryPercent, round1 } from './docker.ts';
import { stdb } from './stdb.ts';

type Slow = { diskAvailablePercent: number; runningJobs: number; at: number };
const SLOW_EVERY_MS = 30_000; // disk + job count change slowly

export type Sample = { resourceId: string; cpuPercent: number; memoryPercent: number; diskAvailablePercent: number; healthy: boolean; runningJobs: number };

async function slowMetrics(c: Docker.Container): Promise<Omit<Slow, 'at'>> {
  // Disk: `df` inside the container (read-only command). Jobs: count job.js processes.
  const exec = await c.exec({ Cmd: ['df', '-P', '/'], AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const out = await new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    stream.on('data', (d: Buffer) => chunks.push(d));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/[\x00-\x08]/g, '')));
  });
  const m = out.match(/\s(\d+)%\s+\/\s*$/m);
  const top = await c.top({ ps_args: '-eo pid,args' });
  return {
    diskAvailablePercent: m ? 100 - Number(m[1]) : 100,
    runningJobs: top.Processes.filter((p: string[]) => /job\.js/.test(p.join(' '))).length,
  };
}

type CpuCounters = { total: number; system: number };

/**
 * CPU % over the whole interval since the previous poll (cumulative counters), not Docker's ~1 s
 * one-shot window — so each 5 s sample is a stable average.
 */
function intervalCpu(stats: Docker.ContainerStats, prev: CpuCounters | undefined, limitCores: number): number {
  if (!prev) return cpuPercent(stats, limitCores);
  const cpuDelta = stats.cpu_stats.cpu_usage.total_usage - prev.total;
  const sysDelta = (stats.cpu_stats.system_cpu_usage ?? 0) - prev.system;
  const online = stats.cpu_stats.online_cpus || 1;
  if (cpuDelta < 0 || sysDelta <= 0) return cpuPercent(stats, limitCores);
  return Math.min(100, ((cpuDelta / sysDelta) * online * 100) / (limitCores || online));
}

export async function sampleResource(docker: Docker, resourceId: string, slow: Map<string, Slow>, prevCpu: Map<string, CpuCounters> = new Map()): Promise<Sample> {
  const c = docker.getContainer(resourceId);
  let info: Docker.ContainerInspectInfo;
  try {
    info = await c.inspect();
  } catch {
    return { resourceId, cpuPercent: 0, memoryPercent: 0, diskAvailablePercent: slow.get(resourceId)?.diskAvailablePercent ?? 100, healthy: false, runningJobs: 0 };
  }
  const health = info.State.Health?.Status;
  const healthy = info.State.Running && health !== 'unhealthy';
  if (!info.State.Running) return { resourceId, cpuPercent: 0, memoryPercent: 0, diskAvailablePercent: slow.get(resourceId)?.diskAvailablePercent ?? 100, healthy: false, runningJobs: 0 };

  const stats = await c.stats({ stream: false });
  let s = slow.get(resourceId);
  if (!s || Date.now() - s.at > SLOW_EVERY_MS) {
    try {
      s = { ...(await slowMetrics(c)), at: Date.now() };
      slow.set(resourceId, s);
    } catch {
      /* keep previous */
    }
  }
  const cpu = intervalCpu(stats, prevCpu.get(resourceId), (info.HostConfig.NanoCpus ?? 0) / 1e9);
  prevCpu.set(resourceId, { total: stats.cpu_stats.cpu_usage.total_usage, system: stats.cpu_stats.system_cpu_usage ?? 0 });
  return {
    resourceId,
    cpuPercent: round1(cpu),
    memoryPercent: round1(memoryPercent(stats)),
    diskAvailablePercent: s?.diskAvailablePercent ?? 100,
    healthy,
    runningJobs: s?.runningJobs ?? 0,
  };
}

/** Runs forever. Returns a stop function. */
export function startTelemetry(onSample?: (s: Sample) => void): () => void {
  const docker = createDocker();
  const slow = new Map<string, Slow>();
  const prevCpu = new Map<string, CpuCounters>();
  let stopped = false;
  let failures = 0;
  const tick = async () => {
    const started = Date.now();
    try {
      const samples = await Promise.all(computeResources.map((r) => sampleResource(docker, r, slow, prevCpu)));
      for (const s of samples) {
        await stdb.call('record_compute_metrics', [s.resourceId, s.cpuPercent, s.memoryPercent, s.diskAvailablePercent, s.healthy, s.runningJobs, 'docker-stats']);
        onSample?.(s);
      }
      if (failures) console.log(`[telemetry] recovered after ${failures} failed cycle(s)`);
      failures = 0;
    } catch (e) {
      if (failures++ % 6 === 0) console.error(`[telemetry] cycle failed: ${(e as Error).message}`);
    }
    if (!stopped) setTimeout(tick, Math.max(0, config.TELEMETRY_INTERVAL_SEC * 1000 - (Date.now() - started)));
  };
  tick();
  return () => {
    stopped = true;
  };
}
