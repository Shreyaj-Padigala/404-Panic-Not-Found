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
    return this.sqlAs<T>(this.token!, query);
  }

  /** Runs SQL as another identity (e.g. a browser user's token, to read their my_account view). */
  async sqlAs<T = Record<string, any>>(token: string, query: string): Promise<T[]> {
    const res = await fetch(this.url('/sql'), { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: query });
    const body = await res.text();
    if (!res.ok) throw new Error(`sql failed (${query}): ${body}`);
    const [result] = JSON.parse(body);
    const cols = result.schema.elements.map((e: any) => ({ name: toCamel(e.name.some), type: e.algebraic_type }));
    return result.rows.map((row: any[]) => Object.fromEntries(row.map((v, i) => [cols[i].name, decodeValue(v, cols[i].type)]))) as T[];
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

/**
 * Decodes SATS-JSON values using their type: options ([0, v] / [1, []]) become value | null, and
 * products (positional arrays) become objects with camelCase field names. Timestamps keep their
 * wire field so tsToDate() can read them.
 */
export function decodeValue(v: any, type: any): any {
  if (isOptionType(type)) return v?.[0] === 0 ? decodeValue(v[1], type.Sum.variants[0].algebraic_type) : null;
  const elements = type?.Product?.elements;
  if (Array.isArray(elements) && Array.isArray(v)) {
    if (elements.length === 1 && elements[0].name?.some === '__timestamp_micros_since_unix_epoch__') return { __timestamp_micros_since_unix_epoch__: v[0] };
    if (elements.every((e: any) => e.name?.some)) {
      return Object.fromEntries(elements.map((e: any, i: number) => [toCamel(e.name.some), decodeValue(v[i], e.algebraic_type)]));
    }
  }
  return v;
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
