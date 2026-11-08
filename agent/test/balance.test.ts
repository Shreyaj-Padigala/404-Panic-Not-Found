import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBalance, validateMoves, type ResourceLoad } from '../src/recovery/balance.ts';

const base1 = [{ id: 'ingest-worker', share: 12 }, { id: 'cache-warmer', share: 8 }];
const base2 = [{ id: 'analytics-worker', share: 10 }, { id: 'report-builder', share: 8 }];
const renders = [{ id: 'render-batch-a', share: 25 }, { id: 'render-batch-b', share: 25 }, { id: 'render-batch-c', share: 25 }];
const etls = [{ id: 'etl-batch-a', share: 23 }, { id: 'etl-batch-b', share: 23 }, { id: 'etl-batch-c', share: 23 }];

test('rebalanceable scenario (95 % / 19 %): one move fixes it', () => {
  const loads: ResourceLoad[] = [
    { resource: 'compute-1', measuredCpu: 95.5, jobs: [...base1, ...renders] },
    { resource: 'compute-2', measuredCpu: 19, jobs: base2 },
  ];
  const r = planBalance(loads);
  assert.equal(r.feasible, true);
  if (!r.feasible) return;
  assert.equal(r.moves.length, 1);
  assert.equal(r.moves[0].from, 'compute-1');
  assert.ok(r.projected['compute-1'] <= 90 && r.projected['compute-2'] <= 90, JSON.stringify(r.projected));
});

test('unbalanceable scenario (95 % / 87 %): infeasible, explains why', () => {
  const loads: ResourceLoad[] = [
    { resource: 'compute-1', measuredCpu: 95.4, jobs: [...base1, ...renders] },
    { resource: 'compute-2', measuredCpu: 87.4, jobs: [...base2, ...etls] },
  ];
  const r = planBalance(loads);
  assert.equal(r.feasible, false);
  if (r.feasible) return;
  assert.match(r.reason, /exceeds the capacity of both resources/);
  assert.ok(r.totalLoad > 180);
});

test('whole-job granularity can make it infeasible even under total capacity', () => {
  const loads: ResourceLoad[] = [
    { resource: 'compute-1', measuredCpu: 120, jobs: [{ id: 'big-a', share: 60 }, { id: 'big-b', share: 60 }] },
    { resource: 'compute-2', measuredCpu: 50, jobs: [{ id: 'mid', share: 50 }] },
  ];
  const r = planBalance(loads);
  assert.equal(r.feasible, false);
  if (!r.feasible) assert.match(r.reason, /no placement of whole jobs/);
});

test('validateMoves accepts good proposals and rejects bad ones', () => {
  const loads: ResourceLoad[] = [
    { resource: 'compute-1', measuredCpu: 95, jobs: [...base1, ...renders] },
    { resource: 'compute-2', measuredCpu: 18, jobs: base2 },
  ];
  assert.equal(validateMoves(loads, [{ jobId: 'render-batch-a', from: 'compute-1', to: 'compute-2' }]).ok, true);
  assert.equal(validateMoves(loads, []).ok, false);
  assert.equal(validateMoves(loads, [{ jobId: 'ghost', from: 'compute-1', to: 'compute-2' }]).ok, false);
  const all = [...base1, ...renders].map((j) => ({ jobId: j.id, from: 'compute-1', to: 'compute-2' }));
  const r = validateMoves(loads, all);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /compute-2/);
});
