// End-to-end test of the SpacetimeDB module against a running server (real time, ~3 min).
//
//   spacetime start --in-memory                       # terminal 1 (local server)
//   spacetime publish -s local -p . --delete-data --yes panic-test
//   STDB_URL=http://127.0.0.1:3000 STDB_DB=panic-test node test/e2e.mjs
//
// Uses the CLI login token (database owner = first service account) and a fresh anonymous
// identity to check authorization.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';

const URL_ = process.env.STDB_URL ?? 'http://127.0.0.1:3000';
const DB = process.env.STDB_DB ?? 'panic-test';
const cliToml = readFileSync(process.env.SPACETIME_CONFIG ?? `${homedir()}/.config/spacetime/cli.toml`, 'utf8');
const OWNER = cliToml.match(/^spacetimedb_token\s*=\s*"([^"]+)"/m)[1];

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const some = (v) => ({ some: v });
const none = { none: [] };

async function call(reducer, args, token = OWNER) {
  const res = await fetch(`${URL_}/v1/database/${DB}/call/${reducer}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}
async function mustCall(reducer, args) {
  const r = await call(reducer, args);
  assert.ok(r.ok, `${reducer} failed: ${r.status} ${r.text}`);
}
async function mustFail(reducer, args, pattern) {
  const r = await call(reducer, args);
  assert.equal(r.ok, false, `${reducer} should have failed`);
  assert.match(r.text, pattern);
  return r.text;
}
/** Runs SQL and decodes rows to objects (options -> value | null). */
async function sql(query) {
  const res = await fetch(`${URL_}/v1/database/${DB}/sql`, { method: 'POST', headers: { authorization: `Bearer ${OWNER}` }, body: query });
  const body = await res.text();
  assert.ok(res.ok, `sql failed (${query}): ${body}`);
  const [result] = JSON.parse(body);
  const cols = result.schema.elements.map((e) => ({ name: e.name.some, isOption: !!e.algebraic_type.Sum }));
  return result.rows.map((row) =>
    Object.fromEntries(row.map((v, i) => [cols[i].name, cols[i].isOption ? (v[0] === 0 ? v[1] : null) : v])),
  );
}
const one = async (q) => (await sql(q))[0];

const metrics = (resourceId, cpu, opts = {}) =>
  mustCall('record_compute_metrics', [resourceId, cpu, opts.mem ?? 20, opts.disk ?? 80, opts.healthy ?? true, opts.jobs ?? 2, 'e2e-test']);

/** Feeds samples every 5 s for `seconds` (compute-2 stays healthy at 20 %). */
async function feed(seconds, cpu1, cpu2 = 20) {
  for (let t = 0; t <= seconds; t += 5) {
    await metrics('compute-1', cpu1);
    await metrics('compute-2', cpu2);
    if (t + 5 <= seconds) await sleep(5);
  }
}

let step = 0;
const log = (msg) => console.log(`[${String(++step).padStart(2)}] ${msg}`);

// ---------------------------------------------------------------- authorization
log('anonymous identity cannot call service reducers');
const anon = await (await fetch(`${URL_}/v1/identity`, { method: 'POST' })).json();
const denied = await call('record_compute_metrics', ['compute-1', 99, 20, 80, true, 2, 'attacker'], anon.token);
assert.equal(denied.ok, false);
assert.match(denied.text, /not authorized/);

log('service access request + approval flow');
await call('request_service_access', ['e2e-runtime'], anon.token);
const req = await one(`SELECT request_id, label FROM service_access_request`);
assert.equal(req.label, 'e2e-runtime');
await mustCall('approve_service_access', [req.request_id]);
assert.equal((await call('send_notification', [none, none, 'test', 'hello from approved service'], anon.token)).ok, true);

// ---------------------------------------------------------------- seed + duty
log('seed: 8 technicians, 2 compute resources (offline until first sample), 3 simulated facility systems');
assert.equal((await sql('SELECT worker_id FROM technician')).length, 8);
assert.equal((await one(`SELECT status FROM compute_resource WHERE resource_id = 'compute-1'`)).status, 'offline');
assert.equal((await sql('SELECT system_id FROM facility_system WHERE simulated = true')).length, 3);

log('put workers 1-4 on 24-hour shifts for the test');
for (const w of [1, 2, 3, 4]) await mustCall('set_technician_shift', [w, 0, 0]);
assert.equal((await sql('SELECT worker_id FROM technician WHERE is_on_duty = true')).length >= 4, true);

// ---------------------------------------------------------------- detection
log('healthy samples -> both resources green');
await feed(0, 20);
assert.equal((await one(`SELECT status FROM compute_resource WHERE resource_id = 'compute-1'`)).status, 'healthy');

log('CPU 99 % for 20 s -> warning color, but no incident yet (needs 30 s)');
await feed(20, 99);
assert.equal((await one(`SELECT status FROM compute_resource WHERE resource_id = 'compute-1'`)).status, 'warning');
assert.equal((await sql('SELECT incident_id FROM incident')).length, 0);

log('CPU stays > 90 % past 30 s -> INC-0001 cpu_overload P2 opened once (deduplicated)');
await feed(15, 99);
const incs = await sql('SELECT incident_id, code, incident_type, priority, status, required_specialty, original_warning FROM incident');
assert.equal(incs.length, 1);
const inc = incs[0];
assert.equal(inc.code, 'INC-0001');
assert.equal(inc.incident_type, 'cpu_overload');
assert.equal(inc.priority, 'P2');
assert.equal(inc.required_specialty, 'compute_hardware');
console.log(`      ${inc.original_warning}`);

// ---------------------------------------------------------------- assignment rules
log('assessment recorded by the Risk & Remediation agent');
await mustCall('set_incident_assessment', [inc.incident_id, 'Runaway `yes` process consuming 100% of one vCPU', 'High — sustained saturation, no outage yet', 'P2', 'compute_hardware', 'kill_process yes on compute-1']);

log('wrong specialty is rejected (worker 3 = cooling)');
await mustFail('assign_incident', [inc.incident_id, 3, 'test'], /specialty cooling does not match/);

log('off-duty technician is rejected (worker 5)');
await mustFail('assign_incident', [inc.incident_id, 5, 'test'], /not on duty/);

log('assign to worker 2 (Alex Morgan)');
await mustCall('assign_incident', [inc.incident_id, 2, 'Senior compute hardware, on duty, most relevant experience']);
let tech2 = await one('SELECT is_busy, assigned_incident_id, assigned_resource_id, incidents_handled FROM technician WHERE worker_id = 2');
assert.equal(tech2.is_busy, true);
assert.equal(tech2.assigned_resource_id, 'compute-1');
assert.equal((await one(`SELECT assigned_worker_id FROM compute_resource WHERE resource_id = 'compute-1'`)).assigned_worker_id, 2);

log('an incident cannot be assigned twice');
await mustFail('assign_incident', [inc.incident_id, 1, 'test'], /already assigned/);

log('compute-1 already has a technician: worker 1 cannot take a second compute-1 incident');
await mustCall('report_incident', ['memory_pressure', some('compute-1'), 'test memory warning', false]);
const memInc = await one(`SELECT incident_id FROM incident WHERE incident_type = 'memory_pressure'`);
await mustFail('assign_incident', [memInc.incident_id, 1, 'test'], /compute-1 already has assigned technician worker 2/);

log('a busy technician cannot take another incident (worker 2 on a compute-2 incident)');
await mustCall('report_incident', ['disk_exhaustion', some('compute-2'), 'test disk warning', false]);
const diskInc = await one(`SELECT incident_id FROM incident WHERE incident_type = 'disk_exhaustion'`);
await mustFail('assign_incident', [diskInc.incident_id, 2, 'test'], /already handling an active incident/);

log('worker 1 takes the compute-2 incident; the extra compute-1 incident is queued');
await mustCall('assign_incident', [diskInc.incident_id, 1, 'Only eligible compute technician available']);
await mustCall('queue_incident', [memInc.incident_id, 'No on-duty compute technician is free']);
assert.equal((await one(`SELECT status, queue_reason FROM incident WHERE incident_id = ${memInc.incident_id}`)).status, 'queued');

// ---------------------------------------------------------------- recovery + verification
log('resolving while CPU is still high is refused');
await mustFail('verify_and_resolve', [inc.incident_id, 'test'], /cpu_recovered condition not met/);

log('AI-executed recovery recorded on behalf of worker 2');
await mustCall('record_recovery_action', [inc.incident_id, 'agent', 'kill_process', 'compute-1', 'process=yes', true, true, 'pkill -x yes: 1 process terminated']);
const action = await one(`SELECT on_behalf_of_worker_id, ai_executed FROM recovery_action WHERE incident_id = ${inc.incident_id}`);
assert.equal(action.on_behalf_of_worker_id, 2);
assert.equal(action.ai_executed, true);

log('CPU back to 20 % for 30 s -> verification refused (needs 60 s stable)');
await feed(30, 20);
const early = await mustFail('verify_and_resolve', [inc.incident_id, 'test'], /stable for \d+s of required 60s/);
console.log(`      ${early.trim()}`);

log('stable for 60 s -> verified and resolved');
await feed(32, 20);
await mustCall('verify_and_resolve', [inc.incident_id, 'CPU below 50% on fresh samples']);
const resolved = await one(`SELECT status, verification_result, before_metrics, after_metrics FROM incident WHERE incident_id = ${inc.incident_id}`);
assert.equal(resolved.status, 'resolved');
console.log(`      ${resolved.verification_result}`);
tech2 = await one('SELECT is_busy, assigned_incident_id, assigned_resource_id, incidents_handled FROM technician WHERE worker_id = 2');
assert.deepEqual([tech2.is_busy, tech2.assigned_incident_id, tech2.assigned_resource_id, tech2.incidents_handled], [false, null, null, 28]);
assert.equal((await one(`SELECT assigned_worker_id FROM compute_resource WHERE resource_id = 'compute-1'`)).assigned_worker_id, null);
const hist = await one(`SELECT end_reason FROM assignment WHERE incident_id = ${inc.incident_id} AND worker_id = 2`);
assert.equal(hist.end_reason, 'resolved');

// ---------------------------------------------------------------- handoff
log('shift handoff: compute-2 incident moves from worker 1 to worker 2 atomically');
await mustCall('record_handoff', [diskInc.incident_id, 2, 'Disk cleanup in progress on compute-2', 'Verify available storage > 25%']);
const w1 = await one('SELECT is_busy, incidents_handled FROM technician WHERE worker_id = 1');
const w2 = await one('SELECT is_busy, assigned_resource_id FROM technician WHERE worker_id = 2');
assert.deepEqual([w1.is_busy, w1.incidents_handled, w2.is_busy, w2.assigned_resource_id], [false, 4, true, 'compute-2']);
assert.equal((await one(`SELECT assigned_worker_id FROM incident WHERE incident_id = ${diskInc.incident_id}`)).assigned_worker_id, 2);
assert.equal((await one(`SELECT assigned_worker_id FROM compute_resource WHERE resource_id = 'compute-2'`)).assigned_worker_id, 2);

// ---------------------------------------------------------------- escalation
log('escalation keeps the incident open');
await mustCall('escalate_incident', [diskInc.incident_id, 'No placement keeps both resources <= 90% CPU']);
assert.equal((await one(`SELECT status FROM incident WHERE incident_id = ${diskInc.incident_id}`)).status, 'escalated');

// ---------------------------------------------------------------- facility (simulated)
log('simulated water reading past the warning level for 30 s -> P3 water incident (marked simulated)');
for (let t = 0; t <= 30; t += 10) {
  await mustCall('record_facility_reading', ['water', 47_000]);
  if (t < 30) await sleep(10);
}
let water = await one(`SELECT incident_id, priority, simulated, required_specialty, original_warning FROM incident WHERE incident_type = 'water_warning'`);
assert.deepEqual([water.priority, water.simulated, water.required_specialty], ['P3', true, 'cooling']);
console.log(`      ${water.original_warning}`);

log('critical level is an immediate physical risk -> escalated to P1');
await mustCall('record_facility_reading', ['water', 50_500]);
water = await one(`SELECT priority FROM incident WHERE incident_type = 'water_warning'`);
assert.equal(water.priority, 'P1');

// ---------------------------------------------------------------- events, calls
log('agent events are ordered and calls are tracked');
await mustCall('call_started', ['CA123', '3']);
await mustCall('log_agent_event', ['wf-1', some(inc.incident_id), 'investigation', 'tool_call', 'cloudwatch.get_metric_data', '{"metric":"CPUUtilization"}']);
await mustCall('call_ended', ['CA123']);
assert.equal((await one(`SELECT status FROM call_session WHERE call_sid = 'CA123'`)).status, 'ended');
const events = await sql('SELECT seq, summary FROM agent_event');
assert.ok(events.length >= 8, 'expected agent events');

log('no samples for > 30 s -> maintenance tick marks resources offline (gray)');
await sleep(47);
assert.equal((await one(`SELECT status FROM compute_resource WHERE resource_id = 'compute-1'`)).status, 'offline');

console.log(`\nALL ${step} CHECKS PASSED`);
