// US Central time (America/Chicago) without Intl/ICU — module runtimes may not ship tz data.
// DST: from the 2nd Sunday of March 02:00 CST (08:00 UTC) to the 1st Sunday of November
// 02:00 CDT (07:00 UTC).

const DAY_MS = 86_400_000;

/** Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm). */
function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z: number): { y: number; m: number; d: number } {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

/** Day number of the n-th Sunday (1-based) of a month. 1970-01-01 was a Thursday. */
function nthSunday(y: number, m: number, n: number): number {
  const first = daysFromCivil(y, m, 1);
  const weekday = (((first + 4) % 7) + 7) % 7; // 0 = Sunday
  return first + ((7 - weekday) % 7) + (n - 1) * 7;
}

/** UTC offset of US Central time in minutes (-300 during CDT, -360 during CST). */
export function centralOffsetMinutes(utcMs: number): number {
  const { y } = civilFromDays(Math.floor(utcMs / DAY_MS));
  const dstStart = nthSunday(y, 3, 2) * DAY_MS + 8 * 3_600_000; // 02:00 CST = 08:00 UTC
  const dstEnd = nthSunday(y, 11, 1) * DAY_MS + 7 * 3_600_000; // 02:00 CDT = 07:00 UTC
  return utcMs >= dstStart && utcMs < dstEnd ? -300 : -360;
}

/** Minutes since local midnight in US Central time (0-1439). */
export function centralMinuteOfDay(utcMs: number): number {
  const local = utcMs + centralOffsetMinutes(utcMs) * 60_000;
  return Math.floor((((local % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);
}

/** Whether `minute` falls in a daily shift. Overnight shifts (end < start) wrap midnight. */
export function isWithinShift(minute: number, start: number, end: number): boolean {
  if (start === end) return true; // 24-hour shift
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** Minutes until the shift ends (0 if not on shift). */
export function minutesUntilShiftEnd(minute: number, start: number, end: number): number {
  if (!isWithinShift(minute, start, end) || start === end) return 0;
  return (end - minute + 1440) % 1440;
}

export function formatMinute(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}
