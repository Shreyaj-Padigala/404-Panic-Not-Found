// Email via Gmail SMTP (app password).
//
//   warning       — when SpacetimeDB opens an incident (admin + EMAIL_EXTRA_RECIPIENTS)
//   final_report  — after verified resolution (admin)
//   escalation    — when recovery is impossible/failed, e.g. no load-balancing placement (admin)
//
// Every send (or failure) is recorded with record_email; a kind is never sent twice for the same
// incident, so restarts don't duplicate emails.
import nodemailer from 'nodemailer';
import { config } from './config.ts';
import { opt, stdb, tsToDate } from './stdb.ts';
import { centralMinuteOfDay, centralOffsetMinutes } from '../../spacetimedb/src/time.ts';

export type EmailKind = 'warning' | 'final_report' | 'escalation';

let transport: nodemailer.Transporter | null = null;
export const emailConfigured = () => !!config.GMAIL_USER && !!config.GMAIL_APP_PASSWORD;

function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: config.GMAIL_USER, pass: config.GMAIL_APP_PASSWORD },
    });
  }
  return transport;
}

export async function verifyEmail(): Promise<void> {
  await getTransport().verify();
}

export function fmtTime(ts: unknown): string {
  const d = tsToDate(ts);
  if (!d) return '—';
  const m = centralMinuteOfDay(d.getTime());
  const zone = centralOffsetMinutes(d.getTime()) === -300 ? 'CDT' : 'CST';
  return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC (${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')} ${zone})`;
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const resourceName = (id: string | null) => (id ? id.replace(/^compute-(\d+)$/, 'Compute Resource $1') : '—');

function metricsLines(m: any): string[] {
  if (!m) return ['(not available)'];
  return [`CPU utilization: ${m.cpuPercent}%`, `Memory utilization: ${m.memoryPercent}%`, `Disk available: ${m.diskAvailablePercent}%`, `Health check: ${m.healthy ? 'healthy' : 'FAILING'}`];
}

type Composed = { subject: string; text: string; html: string };

function render(title: string, intro: string, rows: Array<[string, string | string[]]>, footer: string): Composed {
  const text = [title, '', intro, '', ...rows.map(([k, v]) => `${k}:\n  ${(Array.isArray(v) ? v : [v]).join('\n  ')}`), '', footer].join('\n');
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:640px;color:#1b1f24">
<h2 style="margin:0 0 4px">${esc(title)}</h2>
<p style="margin:0 0 16px;color:#444">${esc(intro)}</p>
<table style="border-collapse:collapse;width:100%">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee;color:#666;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${(Array.isArray(v) ? v : [v]).map(esc).join('<br>')}</td></tr>`,
    )
    .join('')}</table>
<p style="margin-top:16px;color:#666;font-size:13px">${esc(footer)}</p></div>`;
  return { subject: title, text, html };
}

export function composeWarning(inc: any, resource: any | null): Composed {
  const phone = config.TWILIO_PHONE_NUMBER ? `Call the AI agent at ${config.TWILIO_PHONE_NUMBER}, say your worker ID, and ask it to get the right person to fix this.` : 'Contact the AI agent by phone or chat.';
  return render(
    `[${inc.priority}] ${inc.code} — ${inc.title}`,
    'A new infrastructure warning was detected by 404: Panic Not Found.',
    [
      ['Incident ID', inc.code],
      ['Affected resource', resourceName(inc.resourceId)],
      ['Warning type', inc.incidentType],
      ['Severity / priority', inc.priority],
      ['Original warning', inc.originalWarning],
      ['Current measurements', inc.simulated ? ['[SIMULATED facility reading]', inc.originalWarning] : metricsLines(resource ? { cpuPercent: resource.cpuPercent, memoryPercent: resource.memoryPercent, diskAvailablePercent: resource.diskAvailablePercent, healthy: resource.healthy } : inc.beforeMetrics)],
      ['Detected', fmtTime(inc.createdAt)],
      ['What to do', phone],
    ],
    'Automated alert from 404: Panic Not Found — NorthMark Compute & Cloud.',
  );
}

export async function composeReport(inc: any, kind: 'final_report' | 'escalation'): Promise<Composed> {
  const [tech] = inc.assignedWorkerId != null ? await stdb.sql<any>(`SELECT worker_id, name, job_title FROM technician WHERE worker_id = ${Number(inc.assignedWorkerId)}`) : [];
  const actions = await stdb.sql<any>(`SELECT action, target, ai_executed, succeeded, result, requested_by, executed_at FROM recovery_action WHERE incident_id = ${Number(inc.incidentId)}`);
  const reports = await stdb.sql<any>(`SELECT summary, detail FROM agent_event WHERE kind = 'message'`);
  const report = reports.filter((r) => String(r.summary).startsWith('Final incident report:') && String(r.summary).includes(inc.code)).pop();
  let narrative = '';
  try {
    narrative = report ? JSON.parse(report.detail).summary : '';
  } catch {
    /* keep empty */
  }
  const resolved = kind === 'final_report';
  return render(
    `${resolved ? '[RESOLVED]' : '[ACTION NEEDED]'} ${inc.code} — ${inc.title}`,
    narrative || (resolved ? 'The incident was recovered and verified.' : 'Automated recovery could not resolve this incident; it remains open.'),
    [
      ['Incident ID', inc.code],
      ['Affected resource', resourceName(inc.resourceId)],
      ['Original warning', inc.originalWarning],
      ['Root cause', inc.rootCause ?? '—'],
      ['Severity / priority', `${inc.severity ?? '—'} / ${inc.priority}`],
      ['Assigned technician', tech ? `Worker ${tech.workerId}, ${tech.name} (${tech.jobTitle})` : '—'],
      [
        'Recovery actions',
        actions.length
          ? actions.map((a) => `${a.action} — ${a.target}: ${a.succeeded ? 'succeeded' : 'FAILED'} (${a.aiExecuted ? `AI-executed on behalf of the assigned technician, requested by ${a.requestedBy}` : 'performed by a technician'}) — ${a.result}`)
          : 'No automated action executed',
      ],
      ['AI-executed', actions.some((a) => a.aiExecuted) ? 'Yes — automated actions performed by the system on behalf of the assigned technician (not physical repairs).' : 'No'],
      ['Before', metricsLines(inc.beforeMetrics)],
      ['After', metricsLines(inc.afterMetrics)],
      [resolved ? 'Verification' : 'Why it is still open', resolved ? inc.verificationResult ?? '—' : inc.escalationReason ?? '—'],
      ['Created', fmtTime(inc.createdAt)],
      [resolved ? 'Completed' : 'Status', resolved ? fmtTime(inc.resolvedAt) : 'ESCALATED — still open'],
    ],
    resolved
      ? 'The incident is recorded in the Operations Dashboard and in the technician’s history.'
      : 'Call the AI agent back to terminate specific jobs or processes, or consider adding a new compute resource.',
  );
}

async function alreadySent(incidentId: number, kind: EmailKind): Promise<boolean> {
  const rows = await stdb.sql<any>(`SELECT email_id FROM email_log WHERE kind = '${kind}' AND succeeded = true AND incident_id = ${incidentId}`).catch(async () => {
    // Option-column comparisons may not be supported in SQL filters; fall back to client-side filtering.
    const all = await stdb.sql<any>(`SELECT incident_id, kind, succeeded FROM email_log`);
    return all.filter((r) => r.incidentId === incidentId && r.kind === kind && r.succeeded);
  });
  return rows.length > 0;
}

/** Sends one email of `kind` for an incident unless it was already sent. Never throws. */
export async function sendIncidentEmail(incidentId: number, kind: EmailKind): Promise<'sent' | 'skipped' | 'failed' | 'disabled'> {
  try {
    if (await alreadySent(incidentId, kind)) return 'skipped';
    const [inc] = await stdb.sql<any>(`SELECT * FROM incident WHERE incident_id = ${incidentId}`);
    if (!inc) return 'skipped';
    let msg: Composed;
    if (kind === 'warning') {
      const [resource] = inc.category === 'compute' && inc.resourceId ? await stdb.sql<any>(`SELECT * FROM compute_resource WHERE resource_id = '${inc.resourceId}'`) : [];
      msg = composeWarning(inc, resource ?? null);
    } else {
      msg = await composeReport(inc, kind);
    }
    const to = [config.ADMIN_EMAIL, ...(kind === 'warning' ? config.EMAIL_EXTRA_RECIPIENTS.split(',').map((s) => s.trim()).filter(Boolean) : [])];
    if (!emailConfigured()) {
      console.log(`[email] (not configured) would send ${kind} for ${inc.code} to ${to.join(', ')}: ${msg.subject}`);
      return 'disabled';
    }
    try {
      await getTransport().sendMail({ from: `404: Panic Not Found <${config.GMAIL_USER}>`, to: to.join(', '), subject: msg.subject, text: msg.text, html: msg.html });
      await stdb.call('record_email', [opt(incidentId), kind, to.join(', '), msg.subject, true, '']);
      console.log(`[email] sent ${kind} for ${inc.code} to ${to.join(', ')}`);
      return 'sent';
    } catch (e) {
      const error = (e as Error).message.slice(0, 300);
      await stdb.call('record_email', [opt(incidentId), kind, to.join(', '), msg.subject, false, error]);
      console.error(`[email] ${kind} for ${inc.code} failed: ${error}`);
      return 'failed';
    }
  } catch (e) {
    console.error(`[email] ${kind} for incident ${incidentId}: ${(e as Error).message}`);
    return 'failed';
  }
}

/** Watches for new incidents and sends the warning email (runs inside `npm start`). */
export function startIncidentEmailWatcher(intervalMs = 5000): () => void {
  let stopped = false;
  const seen = new Set<number>();
  const tick = async () => {
    try {
      const incidents = await stdb.sql<{ incidentId: number; status: string }>('SELECT incident_id, status FROM incident');
      for (const i of incidents) {
        if (seen.has(i.incidentId)) continue;
        seen.add(i.incidentId);
        if (i.status !== 'resolved') await sendIncidentEmail(i.incidentId, 'warning');
      }
    } catch (e) {
      console.error(`[email] watcher: ${(e as Error).message}`);
    }
    if (!stopped) setTimeout(tick, intervalMs);
  };
  tick();
  return () => {
    stopped = true;
  };
}
