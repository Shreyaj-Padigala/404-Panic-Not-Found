// CLI: npm run setup | npm run telemetry | npm run investigate -- <INC-0001 | incident id>
import { ensureServiceAccess } from './setup.ts';
import { startTelemetry } from './telemetry.ts';
import { runIncidentWorkflow } from './workflow.ts';
import { callMcp, closeMcp, warmMcp } from './mcp/clients.ts';
import { chatModel, modelName } from './llm.ts';
import { config } from './config.ts';
import { cartesiaConfigured, synthesize } from './voice/tts.ts';
import { emailConfigured, verifyEmail } from './email.ts';
import { stdb } from './stdb.ts';
import { startRecovery, type RecoveryResult } from './recovery/recover.ts';
import { operatorAction, type Caller } from './recovery/operator.ts';
import { usageLog } from './llm.ts';

const [cmd, arg] = process.argv.slice(2);

process.on('unhandledRejection', async (e) => {
  console.error(`\nError: ${(e as Error)?.message ?? e}`);
  await closeMcp();
  process.exit(1);
});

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
  await check('Twilio credentials + phone number', async () => {
    const n = await twilioNumber();
    const expected = `${(config.PUBLIC_BASE_URL ?? '').replace(/\/$/, '')}/twilio/voice`;
    return `${n.phone_number} voice webhook ${n.voice_url === expected ? 'OK' : `is "${n.voice_url || '(none)'}" — run npm run phone-setup`}`;
  });
  await check('Cartesia text-to-speech', async () => {
    if (!cartesiaConfigured()) throw new Error('CARTESIA_API_KEY or PUBLIC_BASE_URL missing in .env');
    const audio = await synthesize('Welcome to 404: Panic Not Found.', 10_000);
    return `${Math.round(audio.length / 1024)} KB of audio`;
  });
  await check('Gmail SMTP', async () => {
    if (!emailConfigured()) throw new Error('GMAIL_USER or GMAIL_APP_PASSWORD missing in .env');
    await verifyEmail();
    return `signed in as ${config.GMAIL_USER}`;
  });
  await check('Public URL (ngrok -> this laptop)', async () => {
    if (!config.PUBLIC_BASE_URL) throw new Error('PUBLIC_BASE_URL missing in .env');
    const res = await fetch(`${config.PUBLIC_BASE_URL.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} — is ngrok running, and is npm start running?`);
    return 'reachable';
  });
  console.log('');
  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
  console.log(results.every((r) => r[1]) ? '\nAll checks passed.' : '\nSome checks failed — see details above (CloudWatch server log: agent/logs/cloudwatch-mcp.log).');
  await closeMcp();
  process.exit(0);
} else if (cmd === 'phone-setup') {
  // Points the Twilio number's voice webhook and status callback at this runtime (through ngrok).
  if (!config.PUBLIC_BASE_URL) throw new Error('set PUBLIC_BASE_URL in .env first');
  const n = await twilioNumber();
  const base = config.PUBLIC_BASE_URL.replace(/\/$/, '');
  const body = new URLSearchParams({ VoiceUrl: `${base}/twilio/voice`, VoiceMethod: 'POST', StatusCallback: `${base}/twilio/status`, StatusCallbackMethod: 'POST' });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers/${n.sid}.json`, { method: 'POST', headers: twilioAuth(), body });
  if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  console.log(`Configured ${n.phone_number}:\n  voice webhook  -> ${base}/twilio/voice\n  status updates -> ${base}/twilio/status`);
  process.exit(0);
} else if (cmd === 'investigate') {
  await ensureServiceAccess();
  const warming = warmMcp(); // start MCP servers while the incident is loaded
  if (!arg) throw new Error('usage: npm run investigate -- <INC-0001 | incident id>');
  const target = await findIncident(arg);
  console.log(`MCP servers: ${JSON.stringify(await warming)}`);
  const r = await runIncidentWorkflow(target.incidentId, 'cli');
  console.log('\n================ RESULT ================');
  console.log(`${r.incidentCode} in ${(r.durationMs / 1000).toFixed(1)}s`);
  console.log(`Root cause: ${r.report.root_cause}`);
  console.log(`Severity: ${r.assessment.severity} | Priority: ${r.assessment.priority} | Specialty: ${r.assessment.required_specialty}`);
  console.log(`Recovery plan: ${r.assessment.approved_operation} -> ${r.assessment.operation_target}`);
  console.log(r.outcome.assigned ? `Assigned: Worker ${r.outcome.workerId}, ${r.outcome.name} — ${r.outcome.rationale}` : `Queued: ${r.outcome.reason}`);
  if (r.recovery) {
    console.log('\n(The phone call would end here.) Recovery continues automatically...');
    printRecovery(await r.recovery);
  }
  console.log(`LLM requests: ${usageLog.length} (${[...new Set(usageLog.map((u) => u.served.split('/')[1]))].join(', ')})`);
  await closeMcp();
  process.exit(0);
} else if (cmd === 'recover') {
  await ensureServiceAccess();
  const target = await findIncident(arg);
  printRecovery(await startRecovery(target.incidentId, 'cli'));
  await closeMcp();
  process.exit(0);
} else if (cmd === 'action') {
  // npm run action -- <admin|workerId> kill_process compute-1 yes
  // npm run action -- admin stop_job compute-2 etl-batch-a
  // npm run action -- admin move_job compute-1 compute-2 render-batch-a
  // optional: --incident INC-0002
  await ensureServiceAccess();
  const argv = process.argv.slice(2);
  const incIdx = argv.indexOf('--incident');
  const incidentCode = incIdx >= 0 ? argv[incIdx + 1] : undefined;
  if (incIdx >= 0) argv.splice(incIdx, 2);
  const [, who, operation, ...rest] = argv;
  const caller: Caller = who === 'admin' ? 'admin' : { workerId: Number(who) };
  const op =
    operation === 'kill_process' ? { operation, resource: rest[0], command: rest[1] }
    : operation === 'stop_job' ? { operation, resource: rest[0], jobId: rest[1] }
    : operation === 'move_job' ? { operation, from: rest[0], to: rest[1], jobId: rest[2] }
    : operation === 'restart_container' ? { operation, resource: rest[0] }
    : null;
  if (!op) throw new Error('usage: npm run action -- <admin|workerId> kill_process|stop_job|move_job|restart_container ...');
  const out = await operatorAction(caller, op, incidentCode);
  console.log(`Executed: ${out.result.summary}`);
  if (out.recovery) {
    console.log(`${out.incidentCode}: re-planning and verifying...`);
    printRecovery(await out.recovery);
  }
  await closeMcp();
  process.exit(0);
} else {
  console.log('usage: npm run setup | check | phone-setup | telemetry | investigate -- <INC> | recover -- <INC> | action -- <admin|workerId> <operation> ...');
}

function twilioAuth() {
  if (!config.TWILIO_ACCOUNT_SID || !config.TWILIO_AUTH_TOKEN) throw new Error('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN missing in .env');
  return { authorization: `Basic ${Buffer.from(`${config.TWILIO_ACCOUNT_SID}:${config.TWILIO_AUTH_TOKEN}`).toString('base64')}` };
}

async function twilioNumber(): Promise<{ sid: string; phone_number: string; voice_url: string }> {
  if (!config.TWILIO_PHONE_NUMBER) throw new Error('TWILIO_PHONE_NUMBER missing in .env');
  const q = new URLSearchParams({ PhoneNumber: config.TWILIO_PHONE_NUMBER });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers.json?${q}`, { headers: twilioAuth() });
  if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const n = ((await res.json()) as any).incoming_phone_numbers?.[0];
  if (!n) {
    const all = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers.json`, { headers: twilioAuth() });
    const owned = all.ok ? (((await all.json()) as any).incoming_phone_numbers ?? []).map((x: any) => x.phone_number) : [];
    throw new Error(
      `${config.TWILIO_PHONE_NUMBER} is not a number on this Twilio account. ` +
        (owned.length ? `Numbers this account owns: ${owned.join(', ')} — put one of them in TWILIO_PHONE_NUMBER.` : 'This account owns no phone numbers yet — buy/claim one in the Twilio Console (Phone Numbers -> Buy a number).'),
    );
  }
  return n;
}

async function findIncident(code: string | undefined) {
  if (!code) throw new Error('missing incident, e.g. INC-0001');
  const incidents = await stdb.sql<{ incidentId: number; code: string }>('SELECT incident_id, code FROM incident');
  const target = incidents.find((i) => i.code === code.toUpperCase() || String(i.incidentId) === code);
  if (!target) throw new Error(`incident ${code} not found (have: ${incidents.map((i) => i.code).join(', ') || 'none'})`);
  return target;
}

function printRecovery(r: RecoveryResult) {
  console.log('\n================ RECOVERY ================');
  console.log(`${r.incidentCode}: ${r.resolved ? 'RESOLVED' : 'ESCALATED (still open)'} in ${(r.durationMs / 1000).toFixed(1)}s`);
  for (const e of r.executed) console.log(`  ${e.ok ? 'done' : 'FAILED'}: ${e.summary}`);
  if (!r.executed.length) console.log('  no automated action executed');
  if (r.verification) console.log(`Verification: ${r.verification}`);
  if (r.escalation) console.log(`Escalation: ${r.escalation}`);
  if (r.report) console.log(`\nReport: ${r.report.subject}\n${r.report.summary}`);
}
