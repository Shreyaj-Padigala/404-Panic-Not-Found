// Shared request understanding + answers used by the phone agent (and the chat sidebar later).
// Answers are built from SpacetimeDB data by code; Nemotron Lightning only classifies requests
// that the fast keyword rules don't recognize, and extracts operator-action details.
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { chatModel } from './llm.ts';
import { stdb } from './stdb.ts';
import { OPEN_STATUSES, PRIORITY_RANK } from '../../spacetimedb/src/rules.ts';

export type Caller = { kind: 'admin'; name: string } | { kind: 'technician'; workerId: number; name: string; specialty: string; active: boolean };

export const INTENTS = ['health', 'resolve', 'who_handling', 'latest_resolved', 'operator_action', 'goodbye', 'other'] as const;
export type Intent = (typeof INTENTS)[number];

export const resourceName = (id: string | null | undefined) => (id ? id.replace(/^compute-(\d+)$/, 'Compute Resource $1') : 'the facility');
const WARNING_WORDS: Record<string, string> = {
  cpu_overload: 'high CPU',
  memory_pressure: 'memory pressure',
  disk_exhaustion: 'low storage',
  app_failure: 'application failure',
  resource_offline: 'offline',
  network_degraded: 'network',
  cooling_warning: 'cooling temperature',
  water_warning: 'water consumption',
  electrical_warning: 'power demand',
  maintenance: 'maintenance',
};
export const warningWords = (type: string) => WARNING_WORDS[type] ?? type.replace(/_/g, ' ');

// ------------------------------------------------------------------ identification
const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, won: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};
const SHORT_HOMOPHONES: Record<string, number> = { to: 2, too: 2, for: 4 };

/** Parses "Worker ID 3", "three", "it's 12", keypad digits, or "admin". */
export function parseWorkerId(speech: string, digits = ''): 'admin' | number | null {
  if (/^\d{1,4}$/.test(digits.trim())) return Number(digits.trim());
  const s = speech.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (/\badmin(istrator)?\b/.test(s)) return 'admin';
  const num = s.match(/\b(\d{1,4})\b/);
  if (num) return Number(num[1]);
  const words = s.split(' ');
  for (const w of words) if (w in NUMBER_WORDS) return NUMBER_WORDS[w];
  if (words.length <= 4) for (const w of words) if (w in SHORT_HOMOPHONES) return SHORT_HOMOPHONES[w];
  return null;
}

export async function lookupCaller(id: 'admin' | number): Promise<Caller | null> {
  if (id === 'admin') return { kind: 'admin', name: 'Administrator' };
  const [t] = await stdb.sql<any>(`SELECT worker_id, name, specialty, active FROM technician WHERE worker_id = ${Number(id)}`);
  return t ? { kind: 'technician', workerId: t.workerId, name: t.name, specialty: t.specialty, active: t.active } : null;
}

// ------------------------------------------------------------------ intent
const RULES: Array<[Intent, RegExp]> = [
  ['goodbye', /\b(bye|goodbye|that'?s all|that is all|nothing else|no thanks|no thank you|hang up)\b/],
  ['operator_action', /\b(stop|terminate|kill|end|restart|move|shut down)\b.*\b(job|process|compute|container|batch|worker)\b/],
  ['who_handling', /\bwho('?s| is)\b.*\b(handling|working|assigned|on it|fixing)\b/],
  ['latest_resolved', /\b(latest|last|most recent|recent)\b.*\bresolved\b|\bresolved incident\b/],
  ['resolve', /\b(fix|resolve|repair|right person|someone|somebody|assign|dispatch|take care|handle (it|this)|asap|investigate|look into|diagnose)\b/],
  ['health', /\b(health|healthy|status|how('?s| is| are)\b.*\b(doing|data ?cent(er|re)|things|looking)|what('?s| is) (going on|happening)|any (issues|problems|incidents))\b/],
];

const IntentSchema = z.object({ intent: z.enum(INTENTS) });

export async function classifyIntent(text: string): Promise<{ intent: Intent; by: 'rules' | 'nemotron' }> {
  const s = text.toLowerCase();
  if (!s.trim()) return { intent: 'other', by: 'rules' };
  for (const [intent, re] of RULES) if (re.test(s)) return { intent, by: 'rules' };
  const r = await chatModel('voice', { maxTokens: 200 })
    .withStructuredOutput(IntentSchema, { method: 'jsonSchema' })
    .invoke([
      new SystemMessage(
        'Classify a data center technician\'s request. health = current status of the data center/resources; resolve = find someone to fix/investigate a problem; ' +
          'who_handling = who is working on an incident; latest_resolved = most recently resolved incident; operator_action = stop/terminate/kill/move/restart a specific job, process or compute resource; ' +
          'goodbye = ending the call; other = anything else.',
      ),
      new HumanMessage(text),
    ]);
  return { intent: r.intent, by: 'nemotron' };
}

// ------------------------------------------------------------------ answers from SpacetimeDB
type Inc = { incidentId: number; code: string; incidentType: string; resourceId: string | null; priority: string; status: string; assignedWorkerId: number | null; createdAt: any; resolvedAt: any; title: string };

export async function healthSummary(): Promise<string> {
  const resources = await stdb.sql<any>('SELECT resource_id, status, cpu_percent FROM compute_resource');
  const facility = await stdb.sql<any>('SELECT system_id, display_name, status FROM facility_system');
  const incidents = (await stdb.sql<Inc>('SELECT * FROM incident')).filter((i) => OPEN_STATUSES.includes(i.status));
  const parts: string[] = [];
  for (const r of resources) {
    const inc = incidents.find((i) => i.resourceId === r.resourceId);
    if (r.status === 'offline') parts.push(`${resourceName(r.resourceId)} is offline`);
    else if (inc) parts.push(`${resourceName(r.resourceId)} has a ${warningWords(inc.incidentType)} warning${inc.assignedWorkerId != null ? `, assigned to Worker ${inc.assignedWorkerId}` : ''}`);
    else if (r.status !== 'healthy') parts.push(`${resourceName(r.resourceId)} is at ${Math.round(r.cpuPercent)} percent CPU`);
  }
  for (const f of facility) if (f.status !== 'normal') parts.push(`the simulated ${f.displayName.toLowerCase()} reading is at ${f.status} level`);
  if (!parts.length) return 'All compute resources and facility systems are healthy.';
  const healthyCount = resources.filter((r) => r.status === 'healthy' && !incidents.some((i) => i.resourceId === r.resourceId)).length;
  return `${capitalize(parts.join('. '))}.${healthyCount ? ' Other resources are healthy.' : ''}`;
}

/** "compute resource 1" / "compute two" / "CR-2" mentioned in a request. */
export function mentionedResource(text: string): string | null {
  const m = text.toLowerCase().match(/\b(?:compute(?:\s+resource)?|cr)[\s-]*(one|two|1|2)\b/);
  return m ? `compute-${{ one: '1', two: '2', '1': '1', '2': '2' }[m[1]]}` : null;
}

/** The incident a "get someone to fix this" request refers to: most urgent unassigned open one (optionally on a resource). */
export async function incidentNeedingAssignment(resourceId?: string | null): Promise<Inc | null> {
  const open = (await stdb.sql<Inc>('SELECT * FROM incident')).filter((i) => ['open', 'queued', 'investigating'].includes(i.status) && i.assignedWorkerId == null && (!resourceId || i.resourceId === resourceId));
  open.sort((a, b) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || a.incidentId - b.incidentId);
  return open[0] ?? null;
}

export async function whoIsHandling(): Promise<string> {
  const incidents = (await stdb.sql<Inc>('SELECT * FROM incident')).filter((i) => OPEN_STATUSES.includes(i.status));
  if (!incidents.length) return 'There are no open incidents right now.';
  const techs = await stdb.sql<any>('SELECT worker_id, name FROM technician');
  const lines = incidents.map((i) => {
    const t = techs.find((x) => x.workerId === i.assignedWorkerId);
    return t ? `${i.code}, the ${warningWords(i.incidentType)} incident on ${resourceName(i.resourceId)}, is assigned to Worker ${t.workerId}, ${t.name}` : `${i.code} on ${resourceName(i.resourceId)} is not assigned yet`;
  });
  return `${lines.join('. ')}.`;
}

export async function latestResolved(): Promise<string> {
  const resolved = (await stdb.sql<Inc>('SELECT * FROM incident')).filter((i) => i.status === 'resolved');
  if (!resolved.length) return 'No incidents have been resolved yet.';
  const last = resolved.sort((a, b) => b.incidentId - a.incidentId)[0];
  const [t] = last.assignedWorkerId != null ? await stdb.sql<any>(`SELECT name FROM technician WHERE worker_id = ${last.assignedWorkerId}`) : [];
  return `The latest resolved incident is ${last.code}, a ${warningWords(last.incidentType)} warning on ${resourceName(last.resourceId)}${t ? `, handled by Worker ${last.assignedWorkerId}, ${t.name}, with an AI-executed recovery` : ''}.`;
}

// ------------------------------------------------------------------ operator action extraction
const OperatorRequest = z.object({
  operation: z.enum(['stop_job', 'kill_process', 'move_job', 'restart_container', 'unclear']),
  resource: z.string().describe('compute-1 or compute-2 (for move_job: the source)'),
  job_id: z.string().describe('exact job id from the list, or ""'),
  command: z.string().describe('exact process command from the list for kill_process, or ""'),
  to: z.string().describe('destination for move_job, or ""'),
});
export type OperatorRequest = z.infer<typeof OperatorRequest>;

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const RESOURCE_WORDS: Record<string, string> = { one: '1', won: '1', two: '2', to: '2', too: '2', '1': '1', '2': '2' };

/**
 * Deterministic matching against the live inventory (preferred for actions that change
 * infrastructure): verb -> operation, "compute two" -> compute-2, and job ids matched letter by
 * letter ("E T L batch A" -> etl-batch-a). Returns null if anything is ambiguous.
 */
export function parseOperatorRequest(text: string, inventory: Record<string, { jobs: string[]; processes: string[] }>): OperatorRequest | null {
  const t = text.toLowerCase();
  const operation = /\b(move|migrate|shift)\b/.test(t) ? 'move_job'
    : /\brestart|reboot\b/.test(t) ? 'restart_container'
    : /\b(kill|terminate|stop|end|shut down)\b/.test(t) ? null // job vs process decided below
    : undefined;
  if (operation === undefined) return null;
  const resources = [...t.matchAll(/\bcompute(?:\s+resource)?\s*(one|won|two|to|too|1|2)\b/g)].map((m) => `compute-${RESOURCE_WORDS[m[1]]}`);
  const flat = letters(t);
  const jobs = Object.entries(inventory).flatMap(([r, inv]) => inv.jobs.map((j) => ({ r, j })));
  const jobHits = jobs.filter(({ j }) => flat.includes(letters(j)));
  const longest = jobHits.length ? Math.max(...jobHits.map(({ j }) => letters(j).length)) : 0;
  const jobMatch = jobHits.filter(({ j }) => letters(j).length === longest);
  const procHits = Object.entries(inventory).flatMap(([r, inv]) => inv.processes.filter((p) => new RegExp(`\\b${p}\\b`).test(t)).map((p) => ({ r, p })));

  if (operation === 'restart_container') return resources.length === 1 ? { operation, resource: resources[0], job_id: '', command: '', to: '' } : null;
  if (operation === 'move_job') {
    if (jobMatch.length !== 1) return null;
    const from = jobMatch[0].r;
    const to = resources.find((r) => r !== from) ?? Object.keys(inventory).find((r) => r !== from) ?? '';
    return { operation, resource: from, job_id: jobMatch[0].j, command: '', to };
  }
  // stop/kill/terminate: a named job -> stop_job; a named process -> kill_process
  const scoped = (r: string) => !resources.length || resources.includes(r);
  const jobsInScope = jobMatch.filter(({ r }) => scoped(r));
  if (jobsInScope.length === 1) return { operation: 'stop_job', resource: jobsInScope[0].r, job_id: jobsInScope[0].j, command: '', to: '' };
  const procsInScope = procHits.filter(({ r }) => scoped(r));
  if (procsInScope.length === 1) return { operation: 'kill_process', resource: procsInScope[0].r, job_id: '', command: procsInScope[0].p, to: '' };
  return null;
}

/** Maps a spoken request onto an exact approved operation: deterministic first, Nemotron fallback. */
export async function extractOperatorRequest(text: string, inventory: Record<string, { jobs: string[]; processes: string[] }>): Promise<OperatorRequest> {
  const exact = parseOperatorRequest(text, inventory);
  if (exact) return exact;
  return chatModel('voice', { maxTokens: 300 })
    .withStructuredOutput(OperatorRequest, { method: 'jsonSchema' })
    .invoke([
      new SystemMessage(
        'Map the spoken request to one approved operation using ONLY ids from the inventory. Speech-to-text may spell ids as words ' +
          '(e.g. "etl batch a" = "etl-batch-a", "compute two" = "compute-2"). If you cannot map it confidently, use operation "unclear".',
      ),
      new HumanMessage(`Inventory: ${JSON.stringify(inventory)}\nRequest: ${text}`),
    ]);
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
