// CLI: npm run setup | npm run telemetry | npm run investigate -- <INC-0001 | incident id>
import { ensureServiceAccess } from './setup.ts';
import { startTelemetry } from './telemetry.ts';
import { runIncidentWorkflow } from './workflow.ts';
import { callMcp, closeMcp, warmMcp } from './mcp/clients.ts';
import { chatModel, modelName } from './llm.ts';
import { config } from './config.ts';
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
} else if (cmd === 'check') {
  // Tests each external dependency separately and prints the real error for any failure.
  const results: Array<[string, boolean, string]> = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    const t = Date.now();
    try {
      results.push([name, true, `${await fn()} (${Date.now() - t} ms)`]);
    } catch (e) {
      results.push([name, false, (e as Error).message.slice(0, 700)]);
    }
  };
  await check('SpacetimeDB service access', async () => {
    await stdb.init();
    if (!(await stdb.isAuthorized())) throw new Error('not approved yet — run npm run setup');
    return `${config.STDB_DB} as ${stdb.identity?.slice(0, 12)}…`;
  });
  await check('Docker MCP (EC2 over SSH)', async () => {
    const list = (await callMcp('docker', 'list_containers', {})) as Array<{ name: string; status: string }>;
    return list.map((c) => `${c.name}: ${c.status}`).join(', ') || 'no compute containers found';
  });
  await check('CloudWatch MCP: active alarms', async () => {
    const r = (await callMcp('cloudwatch', 'get_active_alarms', { max_items: 10 })) as any;
    return `${(r?.metric_alarms ?? []).length} alarm(s) in ALARM state`;
  });
  await check('CloudWatch MCP: compute-1 CPU metric', async () => {
    const r = (await callMcp('cloudwatch', 'get_metric_data', {
      namespace: 'PanicNotFound/Compute',
      metric_name: 'CPUUtilization',
      dimensions: [{ name: 'ComputeResource', value: 'compute-1' }],
      start_time: new Date(Date.now() - 15 * 60_000).toISOString(),
      end_time: new Date().toISOString(),
      statistic: 'AVG',
      target_datapoints: 10,
    })) as any;
    const pts = r?.metricDataResults?.[0]?.datapoints ?? [];
    return `${pts.length} datapoints${pts.length ? `, latest ${pts[pts.length - 1].value.toFixed(1)}%` : ''}`;
  });
  await check(`NVIDIA ${modelName('voice')}`, async () => String((await chatModel('voice').invoke('Reply with just: ok')).content).slice(0, 40));
  console.log('');
  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
  console.log(results.every((r) => r[1]) ? '\nAll checks passed.' : '\nSome checks failed — see details above (CloudWatch server log: agent/logs/cloudwatch-mcp.log).');
  await closeMcp();
  process.exit(0);
} else if (cmd === 'investigate') {
  await ensureServiceAccess();
  const warming = warmMcp(); // start MCP servers while the incident is loaded
  if (!arg) throw new Error('usage: npm run investigate -- <INC-0001 | incident id>');
  const incidents = await stdb.sql<{ incidentId: number; code: string }>('SELECT incident_id, code FROM incident');
  const target = incidents.find((i) => i.code === arg.toUpperCase() || String(i.incidentId) === arg);
  if (!target) throw new Error(`incident ${arg} not found (have: ${incidents.map((i) => i.code).join(', ') || 'none'})`);
  console.log(`MCP servers: ${JSON.stringify(await warming)}`);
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
  console.log('usage: npm run setup | npm run check | npm run telemetry | npm run investigate -- <INC-0001>');
}
