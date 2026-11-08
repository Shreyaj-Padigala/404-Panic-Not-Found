// Docker connection: local socket, or the EC2 host over SSH (DOCKER_HOST=ssh://user@host).
// SSH needs only the key file — no Docker Desktop on the laptop.
import Docker from 'dockerode';
import { readFileSync } from 'node:fs';

// docker-modem calls Node's legacy url.parse() internally for SSH hosts, which prints a harmless
// DEP0170 deprecation warning on every connection. Drop only that specific warning.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
  const code = typeof rest[0] === 'object' ? rest[0]?.code : rest[1];
  if (code === 'DEP0170') return;
  return (emitWarning as any)(warning, ...rest);
}) as typeof process.emitWarning;

export function createDocker(dockerHost = process.env.DOCKER_HOST, sshKeyPath = process.env.SSH_KEY_PATH): Docker {
  if (!dockerHost) return new Docker();
  // docker-modem re-parses DOCKER_HOST with Node's legacy url.parse (DEP0170 warning) even when
  // explicit options are given; hide it during construction since we pass everything explicitly.
  const saved = process.env.DOCKER_HOST;
  delete process.env.DOCKER_HOST;
  try {
    return build(new URL(dockerHost), sshKeyPath);
  } finally {
    process.env.DOCKER_HOST = saved;
  }
}

function build(url: URL, sshKeyPath: string | undefined): Docker {
  if (url.protocol === 'ssh:') {
    return new Docker({
      protocol: 'ssh',
      host: url.hostname,
      port: Number(url.port || 22),
      username: url.username || 'ec2-user',
      sshOptions: sshKeyPath ? { privateKey: readFileSync(sshKeyPath) } : { agent: process.env.SSH_AUTH_SOCK },
    } as Docker.DockerOptions);
  }
  if (url.protocol === 'unix:') return new Docker({ socketPath: url.pathname });
  return new Docker({ host: url.hostname, port: Number(url.port || 2375), protocol: url.protocol.replace(':', '') as 'http' | 'https' });
}

/** Container CPU % relative to its CPU limit (matches `docker stats` for a 1-vCPU container). */
export function cpuPercent(s: Docker.ContainerStats, limitCores: number): number {
  const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
  const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
  const online = s.cpu_stats.online_cpus || s.cpu_stats.cpu_usage.percpu_usage?.length || 1;
  if (cpuDelta <= 0 || sysDelta <= 0) return 0;
  const pctOfOneCore = (cpuDelta / sysDelta) * online * 100;
  return Math.min(100, pctOfOneCore / (limitCores || online));
}

/** Memory % of the container limit, excluding reclaimable page cache (same as `docker stats`). */
export function memoryPercent(s: Docker.ContainerStats): number {
  const stats = s.memory_stats.stats as Record<string, number> | undefined;
  const cache = stats?.inactive_file ?? stats?.total_inactive_file ?? 0;
  const used = Math.max(0, (s.memory_stats.usage ?? 0) - cache);
  return s.memory_stats.limit ? (used / s.memory_stats.limit) * 100 : 0;
}

export const round1 = (n: number) => Math.round(n * 10) / 10;
