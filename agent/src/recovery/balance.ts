// Deterministic load-balancing math (pure; unit tested).
//
// Each resource's load = non-job overhead (measured CPU - nominal job shares: job runner, etc.,
// which stays put) + the CPU shares of the jobs placed on it. A placement is feasible when every
// resource stays at or below the limit (90 %).

export const BALANCE_LIMIT = 90;

export type Job = { id: string; share: number };
export type ResourceLoad = { resource: string; measuredCpu: number; jobs: Job[] };
export type Move = { jobId: string; from: string; to: string };
export type Projection = Record<string, number>;

const r1 = (n: number) => Math.round(n * 10) / 10;

export function overheads(loads: ResourceLoad[]): Record<string, number> {
  return Object.fromEntries(loads.map((l) => [l.resource, Math.max(0, l.measuredCpu - l.jobs.reduce((s, j) => s + j.share, 0))]));
}

/** Projected CPU per resource after applying moves. Throws on invalid moves. */
export function project(loads: ResourceLoad[], moves: Move[]): Projection {
  const where = new Map<string, string>();
  const share = new Map<string, number>();
  for (const l of loads) for (const j of l.jobs) {
    where.set(j.id, l.resource);
    share.set(j.id, j.share);
  }
  for (const m of moves) {
    if (where.get(m.jobId) !== m.from) throw new Error(`job ${m.jobId} is not on ${m.from}`);
    if (!loads.some((l) => l.resource === m.to)) throw new Error(`unknown resource ${m.to}`);
    where.set(m.jobId, m.to);
  }
  const over = overheads(loads);
  const out: Projection = {};
  for (const l of loads) out[l.resource] = over[l.resource];
  for (const [id, res] of where) out[res] += share.get(id)!;
  for (const k of Object.keys(out)) out[k] = r1(out[k]);
  return out;
}

export type BalanceResult =
  | { feasible: true; moves: Move[]; projected: Projection; current: Projection }
  | { feasible: false; reason: string; current: Projection; minimumAchievableMax: number; totalLoad: number };

/**
 * Exhaustive search over job placements (2 resources, up to ~16 jobs). Prefers the fewest moves,
 * then the lowest maximum load.
 */
export function planBalance(loads: ResourceLoad[], limit = BALANCE_LIMIT): BalanceResult {
  const current = project(loads, []);
  const jobs = loads.flatMap((l) => l.jobs.map((j) => ({ ...j, home: l.resource })));
  const resources = loads.map((l) => l.resource);
  if (resources.length !== 2) throw new Error('planBalance supports exactly two compute resources');
  if (jobs.length > 16) throw new Error('too many jobs for exhaustive search');
  const over = overheads(loads);
  const total = r1(Object.values(over).reduce((s, v) => s + v, 0) + jobs.reduce((s, j) => s + j.share, 0));

  let best: { moves: Move[]; max: number } | null = null;
  let minMax = Infinity;
  for (let mask = 0; mask < 1 << jobs.length; mask++) {
    const load: Record<string, number> = { [resources[0]]: over[resources[0]], [resources[1]]: over[resources[1]] };
    const moves: Move[] = [];
    jobs.forEach((j, i) => {
      const to = mask & (1 << i) ? resources[1] : resources[0];
      load[to] += j.share;
      if (to !== j.home) moves.push({ jobId: j.id, from: j.home, to });
    });
    const max = Math.max(...Object.values(load));
    minMax = Math.min(minMax, max);
    if (max <= limit && (!best || moves.length < best.moves.length || (moves.length === best.moves.length && max < best.max))) {
      best = { moves, max };
    }
  }
  if (!best) {
    return {
      feasible: false,
      current,
      totalLoad: total,
      minimumAchievableMax: r1(minMax),
      reason:
        total > limit * resources.length
          ? `combined load ${total}% exceeds the capacity of both resources at ${limit}% (${limit * resources.length}%)`
          : `no placement of whole jobs keeps both resources at or below ${limit}% (best achievable maximum ${r1(minMax)}%)`,
    };
  }
  return { feasible: true, moves: best.moves, projected: project(loads, best.moves), current };
}

/** Validates a proposed set of moves (e.g. from Nemotron). */
export function validateMoves(loads: ResourceLoad[], moves: Move[], limit = BALANCE_LIMIT): { ok: true; projected: Projection } | { ok: false; reason: string } {
  try {
    const projected = project(loads, moves);
    const over = Object.entries(projected).filter(([, v]) => v > limit);
    if (over.length) return { ok: false, reason: `projected load over ${limit}%: ${over.map(([k, v]) => `${k} ${v}%`).join(', ')}` };
    return { ok: true, projected };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}
