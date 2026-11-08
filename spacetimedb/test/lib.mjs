// Shared helpers for end-to-end tests over SpacetimeDB's HTTP API.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';

export const URL_ = process.env.STDB_URL ?? 'http://127.0.0.1:3000';
export const DB = process.env.STDB_DB ?? 'panic-test';
const cliToml = readFileSync(process.env.SPACETIME_CONFIG ?? `${homedir()}/.config/spacetime/cli.toml`, 'utf8');
/** CLI login token = database owner = first service account. */
export const OWNER = cliToml.match(/^spacetimedb_token\s*=\s*"([^"]+)"/m)[1];

export const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
export const some = (v) => ({ some: v });
export const none = { none: [] };

/** A brand-new anonymous identity (like a fresh browser). */
export async function newIdentity() {
  return (await fetch(`${URL_}/v1/identity`, { method: 'POST' })).json();
}

export async function call(reducer, args, token = OWNER) {
  const res = await fetch(`${URL_}/v1/database/${DB}/call/${reducer}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  return { ok: res.ok, status: res.status, text: await res.text() };
}
export async function mustCall(reducer, args, token = OWNER) {
  const r = await call(reducer, args, token);
  assert.ok(r.ok, `${reducer} failed: ${r.status} ${r.text}`);
}
export async function mustFail(reducer, args, pattern, token = OWNER) {
  const r = await call(reducer, args, token);
  assert.equal(r.ok, false, `${reducer} should have failed`);
  assert.match(r.text, pattern);
  return r.text;
}

/** Runs SQL as `token`'s identity and decodes rows to objects (options -> value | null). */
export async function sqlAs(token, query) {
  const res = await fetch(`${URL_}/v1/database/${DB}/sql`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: query });
  const body = await res.text();
  if (!res.ok) throw new Error(`sql failed (${query}): ${body}`);
  const [result] = JSON.parse(body);
  const cols = result.schema.elements.map((e) => ({ name: e.name.some, isOption: !!e.algebraic_type.Sum }));
  return result.rows.map((row) => Object.fromEntries(row.map((v, i) => [cols[i].name, cols[i].isOption ? (v[0] === 0 ? v[1] : null) : v])));
}
export const sql = (q) => sqlAs(OWNER, q);
export const one = async (q) => (await sql(q))[0];

let step = 0;
export const log = (msg) => console.log(`[${String(++step).padStart(2)}] ${msg}`);
export const done = () => console.log(`\nALL ${step} CHECKS PASSED`);
