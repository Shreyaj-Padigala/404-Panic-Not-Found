import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.NVIDIA_API_KEY ??= 'test';
const { clampPriority, guardOperation } = await import('../src/agents/risk.ts');
const { cpuPercent, memoryPercent } = await import('../src/docker.ts');

const inc = (category: string, incidentType: string) => ({ category, incidentType, priority: 'P2' }) as any;
const report = (workload_type: string, offending_processes: unknown[] = []) => ({ workload_type, offending_processes }) as any;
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
  // Real-run regression: model labelled a runaway as job overload and chose rebalance_jobs.
  assert.equal(guardOperation(report('job_overload', [{ host_pid: 1, command: 'yes', cpu_percent: 82 }]), assessment('rebalance_jobs')), 'kill_process');
});

test('workload type is derived from the process evidence, not the model label', async () => {
  const { reconcileWorkload } = await import('../src/agents/investigation.ts');
  const evidence = [{ source: 'docker-mcp', tool: 'container_processes', args: {}, at: '', result: { container: 'compute-1', processes: [
    { host_pid: 146611, cpu_percent: 82.7, command: 'yes', job: null },
    { host_pid: 2, cpu_percent: 12, command: '/usr/local/bin/node /app/job.js --id=ingest-worker --share=12', job: { id: 'ingest-worker', share: 12 } },
    { host_pid: 3, cpu_percent: 1, command: 'node server.js', job: null },
  ] } }];
  const r = reconcileWorkload({ workload_type: 'job_overload', offending_processes: [] } as any, evidence as any, 'compute-1');
  assert.equal(r.workload_type, 'runaway_process');
  assert.deepEqual(r.offending_processes, [{ host_pid: 146611, command: 'yes', cpu_percent: 82.7 }]);
  const jobsOnly = { ...evidence[0], result: { container: 'compute-1', processes: evidence[0].result.processes.slice(1) } };
  assert.equal(reconcileWorkload({ workload_type: 'job_overload', offending_processes: [] } as any, [jobsOnly] as any, 'compute-1').workload_type, 'job_overload');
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

test('SQL products decode to named fields (incident before/after metrics)', async () => {
  const { decodeValue } = await import('../src/stdb.ts');
  const metricsType = { Product: { elements: [
    { name: { some: 'cpu_percent' }, algebraic_type: { F64: [] } },
    { name: { some: 'memory_percent' }, algebraic_type: { F64: [] } },
    { name: { some: 'disk_available_percent' }, algebraic_type: { F64: [] } },
    { name: { some: 'healthy' }, algebraic_type: { Bool: [] } },
  ] } };
  const optionOfMetrics = { Sum: { variants: [{ name: { some: 'some' }, algebraic_type: metricsType }, { name: { some: 'none' }, algebraic_type: { Product: { elements: [] } } }] } };
  assert.deepEqual(decodeValue([0, [97.5, 3.8, 74, true]], optionOfMetrics), { cpuPercent: 97.5, memoryPercent: 3.8, diskAvailablePercent: 74, healthy: true });
  assert.equal(decodeValue([1, []], optionOfMetrics), null);
  const tsType = { Product: { elements: [{ name: { some: '__timestamp_micros_since_unix_epoch__' }, algebraic_type: { I64: [] } }] } };
  const { tsToDate } = await import('../src/stdb.ts');
  assert.equal(tsToDate(decodeValue([1794131115274486], tsType))?.toISOString(), '2026-11-08T09:45:15.274Z');
});
