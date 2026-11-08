import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeConditions, facilityLevel, incidentCode, ineligibilityReasons, resourceStatus } from '../src/rules.ts';

const tech = { workerId: 2, specialty: 'compute_hardware', isOnDuty: true, isBusy: false, active: true, assignedIncidentId: undefined, assignedResourceId: undefined };

test('eligible technician has no reasons', () => {
  assert.deepEqual(ineligibilityReasons(tech, 'compute_hardware', 'compute-1', undefined), []);
});

test('each hard rule is enforced', () => {
  assert.match(ineligibilityReasons({ ...tech, specialty: 'cooling' }, 'compute_hardware', null, null).join(), /specialty/);
  assert.match(ineligibilityReasons({ ...tech, isOnDuty: false }, 'compute_hardware', null, null).join(), /not on duty/);
  assert.match(ineligibilityReasons({ ...tech, isBusy: true }, 'compute_hardware', null, null).join(), /active incident/);
  assert.match(ineligibilityReasons({ ...tech, assignedResourceId: 'compute-2' }, 'compute_hardware', 'compute-1', null).join(), /already assigned to compute-2/);
  assert.match(ineligibilityReasons(tech, 'compute_hardware', 'compute-1', 1).join(), /compute-1 already has assigned technician worker 1/);
  assert.match(ineligibilityReasons({ ...tech, active: false }, 'compute_hardware', null, null).join(), /inactive/);
});

test('an intern with the right specialty is eligible', () => {
  assert.deepEqual(ineligibilityReasons({ ...tech, specialty: 'network' }, 'network', null, null), []);
});

test('thresholds', () => {
  assert.equal(computeConditions({ cpuPercent: 90, memoryPercent: 50, diskAvailablePercent: 50, healthy: true }).cpu_high, false);
  assert.equal(computeConditions({ cpuPercent: 90.1, memoryPercent: 50, diskAvailablePercent: 50, healthy: true }).cpu_high, true);
  assert.equal(computeConditions({ cpuPercent: 49.9, memoryPercent: 50, diskAvailablePercent: 50, healthy: true }).cpu_recovered, true);
  assert.equal(computeConditions({ cpuPercent: 10, memoryPercent: 86, diskAvailablePercent: 14, healthy: true }).memory_high, true);
  assert.equal(computeConditions({ cpuPercent: 10, memoryPercent: 86, diskAvailablePercent: 14, healthy: true }).disk_low, true);
  assert.equal(facilityLevel(44_999, 45_000, 50_000), 'normal');
  assert.equal(facilityLevel(45_000, 45_000, 50_000), 'warning');
  assert.equal(facilityLevel(50_000, 45_000, 50_000), 'critical');
});

test('hysteresis: an active warning survives one noisy sample and clears only below the clear level', () => {
  const s = (cpu: number) => ({ cpuPercent: cpu, memoryPercent: 10, diskAvailablePercent: 50, healthy: true });
  assert.equal(computeConditions(s(85)).cpu_high, false, 'not active yet: 85 does not start a warning');
  assert.equal(computeConditions(s(85.1), { cpu_high: true }).cpu_high, true, 'active: a dip to 85 keeps it');
  assert.equal(computeConditions(s(79.9), { cpu_high: true }).cpu_high, false, 'clears below 80');
  assert.equal(computeConditions({ ...s(10), diskAvailablePercent: 17 }, { disk_low: true }).disk_low, true);
  assert.equal(computeConditions({ ...s(10), diskAvailablePercent: 21 }, { disk_low: true }).disk_low, false);
});

test('resource colors', () => {
  assert.equal(resourceStatus({ stale: true, worstOpenPriority: 'P1', warningActive: true }), 'offline');
  assert.equal(resourceStatus({ stale: false, worstOpenPriority: 'P1', warningActive: false }), 'critical');
  assert.equal(resourceStatus({ stale: false, worstOpenPriority: 'P2', warningActive: false }), 'warning');
  assert.equal(resourceStatus({ stale: false, worstOpenPriority: null, warningActive: true }), 'warning');
  assert.equal(resourceStatus({ stale: false, worstOpenPriority: null, warningActive: false }), 'healthy');
  assert.equal(incidentCode(7n), 'INC-0007');
});
