// CLI: npm run setup | npm run telemetry | npm run investigate -- <INC-0001 | incident id>
import { ensureServiceAccess } from './setup.ts';
import { startTelemetry } from './telemetry.ts';
import { runIncidentWorkflow } from './workflow.ts';
import { closeMcp } from './mcp/clients.ts';
import { stdb } from './stdb.ts';
import { usageLog } from './llm.ts';

const [cmd, arg] = process.argv.slice(2);

if (cmd === 'setup') {
  await ensureServiceAccess();
  console.log(`Service identity: ${stdb.identity}`);
} else if (cmd === 'telemetry') {
  await ensureServiceAccess();
  console.log('Streaming compute telemetry to SpacetimeDB (Ctrl+C to stop)...');
  startTelemetry((s) => console.log(`${new Date().toLocaleTimeString()} ${s.resourceId} cpu=${s.cpuPercent}% mem=${s.memoryPercent}% disk_avail=${s.diskAvailablePercent}% jobs=${s.runningJobs} healthy=${s.healthy}`));
} else if (cmd === 'investigate') {
  await ensureServiceAccess();
  if (!arg) throw new Error('usage: npm run investigate -- <INC-0001 | incident id>');
  const incidents = await stdb.sql<{ incidentId: number; code: string }>('SELECT incident_id, code FROM incident');
  const target = incidents.find((i) => i.code === arg.toUpperCase() || String(i.incidentId) === arg);
  if (!target) throw new Error(`incident ${arg} not found (have: ${incidents.map((i) => i.code).join(', ') || 'none'})`);
  const r = await runIncidentWorkflow(target.incidentId, 'cli');
  console.log('\n================ RESULT ================');
  console.log(`${r.incidentCode} in ${(r.durationMs / 1000).toFixed(1)}s`);
  console.log(`Root cause: ${r.report.root_cause}`);
  console.log(`Severity: ${r.assessment.severity} | Priority: ${r.assessment.priority} | Specialty: ${r.assessment.required_specialty}`);
  console.log(`Recovery plan: ${r.assessment.approved_operation} -> ${r.assessment.operation_target}`);
  console.log(r.outcome.assigned ? `Assigned: Worker ${r.outcome.workerId}, ${r.outcome.name} — ${r.outcome.rationale}` : `Queued: ${r.outcome.reason}`);
  console.log(`LLM requests: ${usageLog.length} (${[...new Set(usageLog.map((u) => u.served.split('/')[1]))].join(', ')})`);
  await closeMcp();
  process.exit(0);
} else {
  console.log('usage: npm run setup | npm run telemetry | npm run investigate -- <INC-0001>');
}
