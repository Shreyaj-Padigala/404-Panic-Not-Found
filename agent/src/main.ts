// Agent runtime entry point (Phase 4): service access + continuous telemetry.
// Phase 6 adds the HTTP server for Twilio voice and chat requests.
import { ensureServiceAccess } from './setup.ts';
import { startTelemetry } from './telemetry.ts';
import { config } from './config.ts';

await ensureServiceAccess();
console.log(`404: Panic Not Found agent runtime — database ${config.STDB_DB}, docker ${config.DOCKER_HOST ?? 'local socket'}`);
let n = 0;
startTelemetry((s) => {
  if (n++ % 12 === 0) console.log(`[telemetry] ${s.resourceId} cpu=${s.cpuPercent}% mem=${s.memoryPercent}% healthy=${s.healthy}`);
});
