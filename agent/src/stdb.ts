// SpacetimeDB HTTP client for the agent runtime (reducer calls + SQL reads) with its own
// service identity. The identity token is stored in STDB_TOKEN_FILE (git-ignored).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { config } from './config.ts';

type Json = unknown;

/** SpacetimeDB SATS-JSON option helpers for reducer arguments. */
export const some = (v: Json) => ({ some: v });
export const none = { none: [] as [] };
export const opt = (v: Json | null | undefined) => (v == null ? none : some(v));

export class ReducerError extends Error {}

class SpacetimeClient {
  private token: string | null = null;
  identity: string | null = null;

  private url(path: string) {
    return `${config.STDB_URL}/v1/database/${encodeURIComponent(config.STDB_DB)}${path}`;
  }

  /** Loads the saved service identity or creates a new one. */
  async init(): Promise<void> {
    if (this.token) return;
    if (existsSync(config.STDB_TOKEN_FILE)) {
      const saved = JSON.parse(readFileSync(config.STDB_TOKEN_FILE, 'utf8'));
      this.token = saved.token;
      this.identity = saved.identity;
      return;
    }
    const res = await fetch(`${config.STDB_URL}/v1/identity`, { method: 'POST' });
    if (!res.ok) throw new Error(`could not create SpacetimeDB identity: ${res.status} ${await res.text()}`);
    const created = (await res.json()) as { identity: string; token: string };
    writeFileSync(config.STDB_TOKEN_FILE, JSON.stringify(created, null, 2), { mode: 0o600 });
    this.token = created.token;
    this.identity = created.identity;
  }

  async call(reducer: string, args: Json[]): Promise<void> {
    await this.init();
    const res = await fetch(this.url(`/call/${reducer}`), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!res.ok) throw new ReducerError(`${reducer}: ${(await res.text()).trim()}`);
  }

  /** Runs SQL and decodes rows into objects (option columns become value | null). */
  async sql<T = Record<string, any>>(query: string): Promise<T[]> {
    await this.init();
    const res = await fetch(this.url('/sql'), { method: 'POST', headers: { authorization: `Bearer ${this.token}` }, body: query });
    const body = await res.text();
    if (!res.ok) throw new Error(`sql failed (${query}): ${body}`);
    const [result] = JSON.parse(body);
    const cols = result.schema.elements.map((e: any) => ({ name: toCamel(e.name.some), isOption: isOptionType(e.algebraic_type) }));
    return result.rows.map((row: any[]) =>
      Object.fromEntries(row.map((v, i) => [cols[i].name, cols[i].isOption ? (v[0] === 0 ? v[1] : null) : v])),
    ) as T[];
  }

  /** True when this identity is an approved service account (tested with a harmless reducer). */
  async isAuthorized(): Promise<boolean> {
    try {
      await this.call('log_agent_event', ['startup', none, 'system', 'stage', 'Agent runtime connected', '']);
      return true;
    } catch (e) {
      if (e instanceof ReducerError && /not authorized/.test(e.message)) return false;
      throw e;
    }
  }
}

function isOptionType(t: any): boolean {
  const variants = t?.Sum?.variants;
  return Array.isArray(variants) && variants.length === 2 && variants[0].name?.some === 'some' && variants[1].name?.some === 'none';
}

const toCamel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

export const stdb = new SpacetimeClient();

/** Escapes a string literal for SpacetimeDB SQL. */
export const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** SQL JSON encodes a Timestamp as a one-element product: [microsSinceUnixEpoch]. */
export function tsToDate(ts: unknown): Date | null {
  if (ts == null) return null;
  const micros = Array.isArray(ts) ? ts[0] : typeof ts === 'object' && '__timestamp_micros_since_unix_epoch__' in (ts as object) ? (ts as any).__timestamp_micros_since_unix_epoch__ : ts;
  const n = Number(micros);
  return Number.isFinite(n) ? new Date(n / 1000) : null;
}
