import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.NVIDIA_API_KEY ??= 'test';
const { clampPriority, guardOperation } = await import('../src/agents/risk.ts');
const { cpuPercent, memoryPercent } = await import('../src/docker.ts');

const inc = (category: string, incidentType: string) => ({ category, incidentType, priority: 'P2' }) as any;
const report = (workload_type: string) => ({ workload_type }) as any;
const assessment = (approved_operation: string) => ({ approved_operation }) as any;

test('priority is clamped to the policy for the incident category', () => {
  assert.equal(clampPriority(inc('compute', 'cpu_overload'), 'P1'), 'P2', 'CPU overload without outage is P2');
  assert.equal(clampPriority(inc('compute', 'app_failure'), 'P2'), 'P1', 'application outage is P1');
  assert.equal(clampPriority(inc('compute', 'cpu_overload'), 'P3'), 'P2');
  assert.equal(clampPriority(inc('compute', 'cpu_overload'), 'P4'), 'P2');
  assert.equal(clampPriority(inc('facility', 'water_warning'), 'P2'), 'P3');
  assert.equal(clampPriority(inc('facility', 'water_warning'), 'P1'), 'P1');
});

test('recovery operation must match the diagnosed workload', () => {
  assert.equal(guardOperation(report('runaway_process'), assessment('rebalance_jobs')), 'kill_process');
  assert.equal(guardOperation(report('runaway_process'), assessment('kill_process')), 'kill_process');
  assert.equal(guardOperation(report('job_overload'), assessment('kill_process')), 'rebalance_jobs');
  assert.equal(guardOperation(report('job_overload'), assessment('stop_job')), 'stop_job');
  assert.equal(guardOperation(report('unknown'), assessment('none')), 'none');
});

test('docker CPU % is relative to the CPU limit; memory excludes page cache', () => {
  const stats = {
    cpu_stats: { cpu_usage: { total_usage: 2_000_000_000 }, system_cpu_usage: 10_000_000_000, online_cpus: 2 },
    precpu_stats: { cpu_usage: { total_usage: 1_000_000_000 }, system_cpu_usage: 8_000_000_000 },
    memory_stats: { usage: 300, limit: 1000, stats: { inactive_file: 100 } },
  } as any;
  // 1e9 / 2e9 * 2 cpus = 100 % of one core; limit 1 core -> 100 %, limit 2 cores -> 50 %
  assert.equal(cpuPercent(stats, 1), 100);
  assert.equal(cpuPercent(stats, 2), 50);
  assert.equal(memoryPercent(stats), 20);
});

test('SQL timestamps decode from [micros]', async () => {
  const { tsToDate } = await import('../src/stdb.ts');
  assert.equal(tsToDate([1794131115274486])?.toISOString(), '2026-11-08T09:45:15.274Z');
  assert.equal(tsToDate(null), null);
});
