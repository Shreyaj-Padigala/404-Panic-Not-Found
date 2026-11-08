// A single CPU job. Runs real work (counting primes in successive number ranges) using a
// duty cycle so that it consumes roughly `share` percent of one CPU core.
// Each job is its own OS process so it is visible in `ps` / `docker top` and can be
// stopped or migrated independently.
'use strict';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.join('=')];
  }),
);

const id = args.id;
const name = args.name;
const share = Math.max(1, Math.min(100, Number(args.share) || 10));
const WINDOW_MS = 100;
const busyMs = (WINDOW_MS * share) / 100;

// Allocation-free work keeps CPU usage close to the requested share (no GC threads).
let candidate = 2;
let primesFound = 0;
let records = 0;

function isPrime(n) {
  if (n < 4) return n > 1;
  if (n % 2 === 0) return false;
  for (let d = 3; d * d <= n; d += 2) if (n % d === 0) return false;
  return true;
}

function work() {
  const start = performance.now();
  while (performance.now() - start < busyMs) {
    for (let i = 0; i < 25; i++) {
      if (isPrime(candidate)) primesFound++;
      candidate = candidate >= 50_000_000 ? 2 : candidate + 1;
    }
    records += 25;
  }
  setTimeout(work, Math.max(0, WINDOW_MS - (performance.now() - start)));
}

const log = (msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', source: 'job', job_id: id, job: name, msg, ...extra }));

log('job started', { cpu_share: share, pid: process.pid });
setInterval(() => log('job progress', { records_processed: records, primes_found: primesFound }), 60_000).unref();

process.on('SIGTERM', () => {
  log('job stopping', { records_processed: records, primes_found: primesFound });
  process.exit(0);
});

work();
