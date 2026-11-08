import { test } from 'node:test';
import assert from 'node:assert/strict';
import { centralMinuteOfDay, centralOffsetMinutes, isWithinShift, minutesUntilShiftEnd } from '../src/time.ts';

test('central time matches the tz database every 37 minutes across 2024-2028', () => {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const start = Date.UTC(2024, 0, 1);
  const end = Date.UTC(2029, 0, 1);
  for (let t = start; t < end; t += 37 * 60_000) {
    const parts = Object.fromEntries(fmt.formatToParts(t).map((p) => [p.type, p.value]));
    const expected = Number(parts.hour) * 60 + Number(parts.minute);
    assert.equal(centralMinuteOfDay(t), expected, new Date(t).toISOString());
  }
});

test('DST boundaries 2026', () => {
  assert.equal(centralOffsetMinutes(Date.UTC(2026, 2, 8, 7, 59)), -360);
  assert.equal(centralOffsetMinutes(Date.UTC(2026, 2, 8, 8, 0)), -300);
  assert.equal(centralOffsetMinutes(Date.UTC(2026, 10, 1, 6, 59)), -300);
  assert.equal(centralOffsetMinutes(Date.UTC(2026, 10, 1, 7, 0)), -360);
});

test('shifts', () => {
  assert.equal(isWithinShift(13 * 60, 6 * 60, 18 * 60), true);
  assert.equal(isWithinShift(18 * 60, 6 * 60, 18 * 60), false);
  assert.equal(isWithinShift(23 * 60, 12 * 60, 0), true); // 12:00-00:00
  assert.equal(isWithinShift(30, 22 * 60, 6 * 60), true); // overnight
  assert.equal(isWithinShift(7 * 60, 22 * 60, 6 * 60), false);
  assert.equal(minutesUntilShiftEnd(17 * 60 + 45, 6 * 60, 18 * 60), 15);
  assert.equal(minutesUntilShiftEnd(23 * 60, 22 * 60, 6 * 60), 420);
});
