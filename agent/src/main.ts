// Agent runtime entry point (Phase 4): service access + continuous telemetry.
// Phase 6 adds the HTTP server for Twilio voice and chat requests.
import { ensureServiceAccess } from './setup.ts';
import { startTelemetry } from './telemetry.ts';
import { config } from './config.ts';
import { warmMcp } from './mcp/clients.ts';
import { stdb } from './stdb.ts';
import { startRecovery } from './recovery/recover.ts';

await ensureServiceAccess();
console.log(`404: Panic Not Found agent runtime — database ${config.STDB_DB}, docker ${config.DOCKER_HOST ?? 'local socket'}`);
warmMcp().then((r) => console.log(`[mcp] docker: ${r.docker}; cloudwatch: ${r.cloudwatch}`));
// Resume recoveries that were interrupted (e.g. the runtime restarted after an assignment).
const unfinished = await stdb.sql<{ incidentId: number; code: string; status: string; assignedWorkerId: number | null }>(
  'SELECT incident_id, code, status, assigned_worker_id FROM incident',
);
for (const i of unfinished.filter((i) => ['assigned', 'recovering', 'verifying'].includes(i.status) && i.assignedWorkerId != null)) {
  console.log(`[recovery] resuming ${i.code} (${i.status})`);
  startRecovery(i.incidentId, 'agent (resumed)')
    .then((r) => console.log(`[recovery] ${r.incidentCode}: ${r.resolved ? 'resolved' : `escalated — ${r.escalation}`}`))
    .catch((e) => console.error(`[recovery] ${i.code}: ${(e as Error).message}`));
}
let n = 0;
startTelemetry((s) => {
  if (n++ % 12 === 0) console.log(`[telemetry] ${s.resourceId} cpu=${s.cpuPercent}% mem=${s.memoryPercent}% healthy=${s.healthy}`);
});
