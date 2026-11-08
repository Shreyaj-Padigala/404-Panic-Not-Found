// End-to-end test of accounts, sessions, lockout and technician management (~20 s).
//
//   spacetime publish -s local -p . --delete-data --yes panic-test
//   STDB_URL=http://127.0.0.1:3000 STDB_DB=panic-test node test/auth-e2e.mjs
//
// Each "browser" is a fresh anonymous SpacetimeDB identity.
import assert from 'node:assert/strict';
import { done, log, mustCall, mustFail, newIdentity, one, sql, sqlAs } from './lib.mjs';

const SEED_PASSWORD = 'Datacenter!2026';
const ADMIN = 'shreyajpadigala@gmail.com';

const me = async (id) => (await sqlAs(id.token, 'SELECT * FROM my_account'))[0] ?? null;
const status = async (id) => (await sqlAs(id.token, 'SELECT * FROM my_auth_status'))[0] ?? null;

// ---------------------------------------------------------------- seeded accounts
log('8 seeded technician accounts; private tables are not readable by clients');
assert.equal((await sql(`SELECT email FROM account WHERE role = 'technician'`)).length, 8);
const stranger = await newIdentity();
await assert.rejects(sqlAs(stranger.token, 'SELECT * FROM account'));
await assert.rejects(sqlAs(stranger.token, 'SELECT * FROM session'));
assert.equal((await sqlAs(stranger.token, 'SELECT * FROM technician')).length, 8, 'technician profiles are public');
assert.equal(await me(stranger), null, 'not signed in');

log('seeded technician signs in with the demo password; my_account shows worker 2');
const alex = await newIdentity();
await mustCall('sign_in', ['Alex.Morgan@DataCenter.com ', SEED_PASSWORD], alex.token);
assert.equal((await status(alex)).ok, true);
assert.deepEqual(await me(alex), { email: 'alex.morgan@datacenter.com', name: 'Alex Morgan', role: 'technician', worker_id: 2 });

log('wrong password and unknown email give the same generic message; failures are counted');
const eve = await newIdentity();
await mustCall('sign_in', ['priya.shah@datacenter.com', 'wrong-password'], eve.token);
assert.deepEqual([(await status(eve)).ok, (await status(eve)).message], [false, 'Invalid email or password']);
await mustCall('sign_in', ['nobody@datacenter.com', 'wrong-password'], eve.token);
assert.equal((await status(eve)).message, 'Invalid email or password');
assert.equal((await one(`SELECT failed_attempts FROM account WHERE email = 'priya.shah@datacenter.com'`)).failed_attempts, 1);
assert.equal(await me(eve), null);

log('5 failures lock the account for 5 minutes — even the right password is refused');
for (let i = 0; i < 4; i++) await mustCall('sign_in', ['priya.shah@datacenter.com', 'wrong-password'], eve.token);
assert.match((await status(eve)).message, /locked for 5 minutes/);
const priya = await newIdentity();
await mustCall('sign_in', ['priya.shah@datacenter.com', SEED_PASSWORD], priya.token);
assert.match((await status(priya)).message, /Try again in 5 minutes/);
assert.equal(await me(priya), null);

// ---------------------------------------------------------------- sign up rules
const newbie = await newIdentity();
log('sign-up rejects other domains, look-alike domains, short passwords and existing emails');
await mustFail('sign_up', ['Jane Doe', 'jane@gmail.com', 'longenough1'], /Only @datacenter.com/, newbie.token);
await mustFail('sign_up', ['Jane Doe', 'jane@datacenter.com.evil.io', 'longenough1'], /Only @datacenter.com/, newbie.token);
await mustFail('sign_up', ['Jane Doe', 'jane.doe@datacenter.com', 'short'], /at least 8 characters/, newbie.token);
await mustFail('sign_up', ['Alex Again', 'alex.morgan@datacenter.com', 'longenough1'], /already exists/, newbie.token);
await mustFail('sign_up', ['J', 'jane.doe@datacenter.com', 'longenough1'], /Name must be/, newbie.token);

log('new technician gets the next sequential worker id (9), a pending role, and is signed in');
await mustCall('sign_up', ['  Jane   Doe ', 'Jane.Doe@datacenter.com', 'jane-password-1'], newbie.token);
assert.deepEqual(await me(newbie), { email: 'jane.doe@datacenter.com', name: 'Jane Doe', role: 'technician', worker_id: 9 });
const jane = await one('SELECT specialty, job_title, incidents_handled, active FROM technician WHERE worker_id = 9');
assert.deepEqual([jane.specialty, jane.job_title, jane.incidents_handled, jane.active], ['unassigned', 'Technician (role pending)', 0, true]);
assert.ok((await sql(`SELECT message FROM notification WHERE kind = 'account'`)).some((n) => /Worker 9/.test(n.message)));
const hash = (await one(`SELECT password_hash FROM account WHERE email = 'jane.doe@datacenter.com'`)).password_hash;
assert.match(hash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/, 'only a salted scrypt hash is stored');
assert.ok(!hash.includes('jane-password-1'));

// ---------------------------------------------------------------- permissions
log('technicians cannot use administrator or service reducers');
await mustFail('admin_update_technician', [9, 'Senior Hacker', 'senior', 'network', 0, 0, 99, true], /administrator only/, newbie.token);
await mustFail('set_technician_shift', [9, 0, 0], /administrator only/, newbie.token);
await mustFail('assign_incident', [1, 9, 'x'], /not authorized/, newbie.token);
await mustFail('reset_admin_account', [], /database owner only/, newbie.token);

log('administrator registers with the one allowed outside email; a second admin is impossible');
const admin = await newIdentity();
await mustCall('sign_up', ['Shreyaj Padigala', ADMIN, 'admin-password-1'], admin.token);
assert.equal((await me(admin)).role, 'admin');
assert.equal((await me(admin)).worker_id, null);
const admin2 = await newIdentity();
await mustFail('sign_up', ['Impostor', ADMIN, 'admin-password-2'], /already exists/, admin2.token);

log('administrator sets the new technician\'s role, specialty and 24 h shift -> on duty');
await mustCall('admin_update_technician', [9, 'Junior Network Technician', 'junior', 'network', 0, 0, 3, true], admin.token);
const jane2 = await one('SELECT job_title, specialty, seniority, incidents_handled, is_on_duty FROM technician WHERE worker_id = 9');
assert.deepEqual([jane2.job_title, jane2.specialty, jane2.seniority, jane2.incidents_handled, jane2.is_on_duty], ['Junior Network Technician', 'network', 'junior', 3, true]);
await mustFail('admin_update_technician', [9, 'X', 'junior', 'network', 0, 0, 0, true], /Job title/, admin.token);
await mustFail('admin_update_technician', [9, 'Tech', 'principal', 'network', 0, 0, 0, true], /Seniority/, admin.token);
await mustFail('admin_update_technician', [9, 'Tech', 'junior', 'plumbing', 0, 0, 0, true], /Specialty/, admin.token);

log('technician can change only their own name');
await mustCall('update_my_name', ['Jane Q. Doe'], newbie.token);
assert.equal((await one('SELECT name FROM technician WHERE worker_id = 9')).name, 'Jane Q. Doe');
assert.equal((await me(newbie)).name, 'Jane Q. Doe');
assert.equal((await one('SELECT name FROM technician WHERE worker_id = 2')).name, 'Alex Morgan');

log('change password: wrong current refused; success signs out other browsers');
const janeLaptop = await newIdentity();
await mustCall('sign_in', ['jane.doe@datacenter.com', 'jane-password-1'], janeLaptop.token);
assert.ok(await me(janeLaptop));
await mustFail('change_password', ['not-my-password', 'jane-password-2'], /incorrect/, newbie.token);
await mustCall('change_password', ['jane-password-1', 'jane-password-2'], newbie.token);
assert.ok(await me(newbie), 'current browser stays signed in');
assert.equal(await me(janeLaptop), null, 'other browser signed out');
await mustCall('sign_in', ['jane.doe@datacenter.com', 'jane-password-2'], janeLaptop.token);
assert.ok(await me(janeLaptop));

log('administrator password reset ends the technician\'s sessions; new password works');
await mustCall('admin_reset_password', [9, 'reset-by-admin-1'], admin.token);
assert.equal(await me(newbie), null);
await mustCall('sign_in', ['jane.doe@datacenter.com', 'reset-by-admin-1'], newbie.token);
assert.ok(await me(newbie));

log('deactivated technician is signed out and cannot sign in');
await mustCall('admin_update_technician', [9, 'Junior Network Technician', 'junior', 'network', 0, 0, 3, false], admin.token);
assert.equal(await me(newbie), null);
await mustCall('sign_in', ['jane.doe@datacenter.com', 'reset-by-admin-1'], newbie.token);
assert.match((await status(newbie)).message, /deactivated/);
assert.equal((await one('SELECT is_on_duty FROM technician WHERE worker_id = 9')).is_on_duty, false);

log('sign out clears the session');
await mustCall('sign_out', [], alex.token);
assert.equal(await me(alex), null);

log('database owner can reset the administrator account (recovery), then it can be registered again');
await mustCall('reset_admin_account', []);
assert.equal(await me(admin), null);
await mustCall('sign_up', ['Shreyaj Padigala', ADMIN, 'admin-password-3'], admin2.token);
assert.equal((await me(admin2)).role, 'admin');

log('passwords never appear in public tables or events');
for (const table of ['technician', 'notification', 'agent_event']) {
  const dump = JSON.stringify(await sqlAs(stranger.token, `SELECT * FROM ${table}`));
  for (const pw of ['jane-password', 'reset-by-admin', 'admin-password', SEED_PASSWORD]) assert.ok(!dump.includes(pw), `${pw} leaked in ${table}`);
}

done();
