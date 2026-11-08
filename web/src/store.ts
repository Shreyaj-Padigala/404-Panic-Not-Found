// Live data layer: one SpacetimeDB connection for the whole app.
// Rows live in the SDK's client cache; this module notifies views when tables change
// (coalesced per animation frame) and wraps auth.
import { DbConnection } from './module_bindings';
import type { Infer } from 'spacetimedb';
import type TechnicianRowT from './module_bindings/technician_table';
import type IncidentRowT from './module_bindings/incident_table';
import type ComputeResourceRowT from './module_bindings/compute_resource_table';
import type FacilitySystemRowT from './module_bindings/facility_system_table';
import type MetricSampleRowT from './module_bindings/metric_sample_table';
import type AgentEventRowT from './module_bindings/agent_event_table';
import type NotificationRowT from './module_bindings/notification_table';
import type CallSessionRowT from './module_bindings/call_session_table';
import type AssignmentRowT from './module_bindings/assignment_table';
import type RecoveryActionRowT from './module_bindings/recovery_action_table';
import type HandoffRowT from './module_bindings/handoff_table';
import type MyAccountRowT from './module_bindings/my_account_table';

export type Technician = Infer<typeof TechnicianRowT>;
export type Incident = Infer<typeof IncidentRowT>;
export type ComputeResource = Infer<typeof ComputeResourceRowT>;
export type FacilitySystem = Infer<typeof FacilitySystemRowT>;
export type MetricSample = Infer<typeof MetricSampleRowT>;
export type AgentEvent = Infer<typeof AgentEventRowT>;
export type Notification = Infer<typeof NotificationRowT>;
export type CallSession = Infer<typeof CallSessionRowT>;
export type Assignment = Infer<typeof AssignmentRowT>;
export type RecoveryAction = Infer<typeof RecoveryActionRowT>;
export type Handoff = Infer<typeof HandoffRowT>;
export type Account = Infer<typeof MyAccountRowT>;

export type TableName =
  | 'technician'
  | 'incident'
  | 'computeResource'
  | 'facilitySystem'
  | 'metricSample'
  | 'agentEvent'
  | 'notification'
  | 'callSession'
  | 'assignment'
  | 'recoveryAction'
  | 'handoff'
  | 'myAccount'
  | 'myAuthStatus';

const TABLES: Array<[TableName, string]> = [
  ['technician', 'technician'],
  ['incident', 'incident'],
  ['computeResource', 'compute_resource'],
  ['facilitySystem', 'facility_system'],
  ['metricSample', 'metric_sample'],
  ['agentEvent', 'agent_event'],
  ['notification', 'notification'],
  ['callSession', 'call_session'],
  ['assignment', 'assignment'],
  ['recoveryAction', 'recovery_action'],
  ['handoff', 'handoff'],
  ['myAccount', 'my_account'],
  ['myAuthStatus', 'my_auth_status'],
];

const TOKEN_KEY = 'panic.stdb.token';

type Listener = (changed: Set<TableName>) => void;

class Store {
  conn!: DbConnection;
  identityHex = '';
  ready = false;
  private listeners = new Set<Listener>();
  private pending = new Set<TableName>();
  private scheduled = false;

  /** Connects, subscribes to everything the UI shows, resolves once the initial data is loaded. */
  connect(uri: string, database: string): Promise<void> {
    let saved: string | undefined;
    try {
      saved = localStorage.getItem(TOKEN_KEY) ?? undefined;
    } catch {
      /* storage unavailable */
    }
    return new Promise((resolve, reject) => {
      const conn = DbConnection.builder()
        .withUri(uri)
        .withDatabaseName(database)
        .withToken(saved)
        .onConnect((c, identity, token) => {
          this.identityHex = identity.toHexString();
          try {
            localStorage.setItem(TOKEN_KEY, token);
          } catch {
            /* ignore */
          }
          c.subscriptionBuilder()
            .onApplied(() => {
              this.ready = true;
              this.notify(TABLES.map(([t]) => t));
              resolve();
            })
            .onError((ctx) => reject(new Error(`subscription failed: ${String((ctx as any).event ?? 'unknown')}`)))
            .subscribe(TABLES.map(([, sql]) => `SELECT * FROM ${sql}`));
        })
        .onConnectError((_ctx, err) => {
          // A stale/invalid saved token: forget it so the next load gets a fresh identity.
          try {
            localStorage.removeItem(TOKEN_KEY);
          } catch {
            /* ignore */
          }
          reject(err);
        })
        .onDisconnect(() => this.notify(['myAccount']))
        .build();
      this.conn = conn;
      for (const [name] of TABLES) {
        const table = (conn.db as any)[name];
        table.onInsert(() => this.notify([name]));
        table.onDelete(() => this.notify([name]));
        table.onUpdate?.(() => this.notify([name]));
      }
    });
  }

  /** The caller's SpacetimeDB token (sent to the agent runtime to prove who is chatting). */
  token(): string | null {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(tables: TableName[]) {
    for (const t of tables) this.pending.add(t);
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      const changed = new Set(this.pending);
      this.pending.clear();
      this.scheduled = false;
      for (const l of this.listeners) {
        try {
          l(changed);
        } catch (e) {
          console.error(e);
        }
      }
    });
  }

  // ------------------------------------------------------------ typed reads
  private rows<T>(name: TableName): T[] {
    return [...(this.conn.db as any)[name].iter()] as T[];
  }
  get technicians() {
    return this.rows<Technician>('technician').sort((a, b) => a.workerId - b.workerId);
  }
  get incidents() {
    return this.rows<Incident>('incident').sort((a, b) => Number(b.incidentId - a.incidentId));
  }
  get resources() {
    return this.rows<ComputeResource>('computeResource').sort((a, b) => a.resourceId.localeCompare(b.resourceId));
  }
  get facility() {
    return this.rows<FacilitySystem>('facilitySystem');
  }
  get samples() {
    return this.rows<MetricSample>('metricSample');
  }
  get events() {
    return this.rows<AgentEvent>('agentEvent').sort((a, b) => Number(a.seq - b.seq));
  }
  get notifications() {
    return this.rows<Notification>('notification').sort((a, b) => Number(b.notificationId - a.notificationId));
  }
  get calls() {
    return this.rows<CallSession>('callSession');
  }
  get assignments() {
    return this.rows<Assignment>('assignment');
  }
  get actions() {
    return this.rows<RecoveryAction>('recoveryAction');
  }
  get handoffs() {
    return this.rows<Handoff>('handoff');
  }
  get me(): Account | null {
    return this.rows<Account>('myAccount')[0] ?? null;
  }
  get authStatus(): { ok: boolean; message: string; updatedAt: { toDate(): Date } } | null {
    return this.rows<any>('myAuthStatus')[0] ?? null;
  }
  tech(workerId: number | undefined | null) {
    return workerId == null ? undefined : this.technicians.find((t) => t.workerId === workerId);
  }

  // ------------------------------------------------------------ auth
  /** Signs in; resolves with an error message or null on success. */
  async signIn(email: string, password: string): Promise<string | null> {
    const before = this.authStatus?.updatedAt.toDate().getTime() ?? 0;
    await this.conn.reducers.signIn({ email, password });
    await this.waitFor(() => (this.authStatus?.updatedAt.toDate().getTime() ?? 0) > before, 5000);
    const st = this.authStatus;
    if (!st?.ok) return st?.message ?? 'Sign-in failed';
    await this.waitFor(() => !!this.me, 5000);
    return this.me ? null : 'Signed in, but the account could not be loaded';
  }

  async signUp(name: string, email: string, password: string): Promise<string | null> {
    try {
      await this.conn.reducers.signUp({ name, email, password });
    } catch (e) {
      return cleanError(e);
    }
    await this.waitFor(() => !!this.me, 5000);
    return this.me ? null : 'Account created — please sign in';
  }

  async signOut() {
    await this.conn.reducers.signOut({});
  }

  private waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      if (cond()) return resolve();
      const started = Date.now();
      const off = this.on(() => {
        if (cond() || Date.now() - started > timeoutMs) {
          off();
          resolve();
        }
      });
      setTimeout(() => {
        off();
        resolve();
      }, timeoutMs);
    });
  }
}

/** Reducer errors arrive as Error objects with the SenderError message. */
export function cleanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/^.*?(SenderError:|Error:)\s*/i, '').trim() || 'Request failed';
}

export const store = new Store();
