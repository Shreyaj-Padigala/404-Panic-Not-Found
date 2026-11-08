// Technician Portal: personal profile, shift dial, assignments, history, handoffs, alerts.
// The administrator additionally gets the roster with an editor and the assignment log.
import { store, cleanError, type Technician } from '../store';
import { h, clear, ago, centralMinuteNow, hhmm, initials, resourceName, statusLabel, typeLabel, when, COLORS, SPECIALTY_LABEL } from '../util';

function shiftDial(start: number, end: number, size = 150): HTMLElement {
  const c = size / 2;
  const r = c - 14;
  const pt = (min: number, rad = r) => {
    const a = (min / 1440) * Math.PI * 2 - Math.PI / 2;
    return [c + rad * Math.cos(a), c + rad * Math.sin(a)];
  };
  const len = start === end ? 1439 : (end - start + 1440) % 1440;
  const [sx, sy] = pt(start);
  const [ex, ey] = pt(start + len);
  const now = centralMinuteNow();
  const [nx, ny] = pt(now, r + 2);
  const ticks = Array.from({ length: 24 }, (_, i) => {
    const [x1, y1] = pt(i * 60, r + 7);
    const [x2, y2] = pt(i * 60, r + (i % 6 === 0 ? 12 : 9));
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="dial-tick"/>`;
  }).join('');
  const el = h('div.dial');
  el.innerHTML = `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
    <circle cx="${c}" cy="${c}" r="${r}" class="dial-track"/>${ticks}
    <path d="M ${sx} ${sy} A ${r} ${r} 0 ${len > 720 ? 1 : 0} 1 ${ex} ${ey}" class="dial-shift"/>
    <line x1="${c}" y1="${c}" x2="${nx}" y2="${ny}" class="dial-needle"/><circle cx="${c}" cy="${c}" r="3" class="dial-hub"/>
    <text x="${c}" y="18" class="dial-lbl">00</text><text x="${size - 12}" y="${c + 4}" class="dial-lbl">06</text>
    <text x="${c}" y="${size - 8}" class="dial-lbl">12</text><text x="12" y="${c + 4}" class="dial-lbl">18</text></svg>
    <div class="dial-center"><b>${hhmm(start)}</b><span>→ ${hhmm(end)}</span><small>CENTRAL</small></div>`;
  return el;
}

function chips(t: Technician) {
  return h(
    'div.chips',
    h('span.chip', { style: { color: t.isOnDuty ? COLORS.healthy : COLORS.offline } }, t.isOnDuty ? '● ON DUTY' : '○ OFF DUTY'),
    h('span.chip', { style: { color: t.isBusy ? COLORS.warning : COLORS.healthy } }, t.isBusy ? '◆ BUSY' : '◇ AVAILABLE'),
    t.active ? null : h('span.chip', { style: { color: COLORS.critical } }, 'DEACTIVATED'),
  );
}

export class PortalPanel {
  private el: HTMLElement;
  private body = h('div.portal-body');
  visible = false;
  private editing: number | null = null;

  constructor(parent: HTMLElement, private actions: { follow: (incidentId: bigint) => void; close: () => void; toast: (msg: string, kind?: string) => void }) {
    this.el = h(
      'section.overlay.portal.holo',
      h('div.corner.tl'),
      h('div.corner.tr'),
      h('div.corner.bl'),
      h('div.corner.br'),
      h('header.overlay-head', h('div', h('div.kicker', 'PERSONNEL · SHIFT & ASSIGNMENTS'), h('h1', 'TECHNICIAN PORTAL')), h('button.icon-btn', { title: 'Close (Esc)', onclick: () => actions.close() }, '✕')),
      this.body,
    );
    parent.append(this.el);
    store.on((c) => this.visible && !this.editing && (c.has('technician') || c.has('assignment') || c.has('incident') || c.has('handoff') || c.has('notification') || c.has('myAccount')) && this.render());
    setInterval(() => this.visible && !this.editing && this.render(), 30_000); // dial needle
  }

  toggle(show: boolean) {
    this.visible = show;
    this.el.classList.toggle('open', show);
    if (show) this.render();
  }

  private render() {
    const me = store.me;
    if (!me) return;
    if (me.role === 'admin') return this.renderAdmin();
    const t = store.tech(me.workerId);
    if (!t) return clear(this.body, h('div.empty', 'Technician profile not found.'));
    clear(this.body, h('div.portal-grid', this.profile(t), this.current(t), this.historyFor(t), this.handoffsFor(t), this.alertsFor(t.workerId), this.settings()));
  }

  private profile(t: Technician) {
    return h(
      'div.mod.profile',
      h('div.mod-title', 'IDENTITY'),
      h(
        'div.profile-row',
        h('div.avatar', initials(t.name)),
        h('div', h('div.profile-name', t.name), h('div.profile-id', `WORKER ID ${String(t.workerId).padStart(3, '0')}`), h('div.muted', t.jobTitle), h('div.muted', `${SPECIALTY_LABEL[t.specialty] ?? t.specialty} · ${t.seniority.toUpperCase()}`)),
      ),
      chips(t),
      h('div.profile-dial', shiftDial(t.shiftStartMinute, t.shiftEndMinute), h('div.profile-stats', h('div.stat', h('b', String(t.incidentsHandled)), h('span', 'INCIDENTS HANDLED')), h('div.stat', h('b', t.email), h('span', 'EMAIL')))),
    );
  }

  private current(t: Technician) {
    const inc = t.assignedIncidentId != null ? store.incidents.find((i) => i.incidentId === t.assignedIncidentId) : undefined;
    return h(
      'div.mod.assignment',
      h('div.mod-title', 'CURRENT ASSIGNMENT'),
      inc
        ? h(
            'div.callout',
            { style: { borderColor: COLORS.warning } },
            h('div.callout-k', `${inc.code} · ${inc.priority} · ${statusLabel(inc.status)}`),
            h('div', `${typeLabel(inc.incidentType)} on ${resourceName(inc.resourceId)}`),
            inc.rootCause ? h('div.muted', inc.rootCause) : null,
            inc.recommendedAction ? h('div.muted', `Plan: ${inc.recommendedAction}`) : null,
            h('div.muted', 'Recovery actions run automatically on your behalf and are recorded as AI-executed.'),
            h('button.btn.btn-ghost', { onclick: () => this.actions.follow(inc.incidentId) }, 'OPEN AGENT TIMELINE'),
          )
        : h('div.callout.ok', h('div.callout-k', 'NO ACTIVE INCIDENT'), h('div.muted', t.isOnDuty ? 'You are available for assignment.' : 'You are off duty.')),
    );
  }

  private historyFor(t: Technician) {
    const rows = store.assignments.filter((a) => a.workerId === t.workerId && a.endedAt).sort((a, b) => Number(b.assignmentId - a.assignmentId));
    return h(
      'div.mod.history',
      h('div.mod-title', 'COMPLETED INCIDENTS'),
      rows.length
        ? h(
            'div.mini-list',
            rows.slice(0, 8).map((a) => {
              const inc = store.incidents.find((i) => i.incidentId === a.incidentId);
              const ai = store.actions.some((x) => x.incidentId === a.incidentId && x.aiExecuted);
              return h(
                'div.mini-row',
                { onclick: () => this.actions.follow(a.incidentId) },
                h('div.mini-main', h('div', `${inc?.code ?? '—'} · ${typeLabel(inc?.incidentType ?? '')}`), h('div.muted', `${resourceName(inc?.resourceId)} · ${when(a.endedAt)}`)),
                ai ? h('span.ai-badge', 'AI-EXECUTED') : null,
                h('span.chip', { style: { color: a.endReason === 'resolved' ? COLORS.healthy : COLORS.accent } }, (a.endReason ?? '').toUpperCase()),
              );
            }),
          )
        : h('div.empty', 'Resolved incidents will be recorded here under your worker ID.'),
    );
  }

  private handoffsFor(t: Technician) {
    const rows = store.handoffs.filter((x) => x.toWorkerId === t.workerId || x.fromWorkerId === t.workerId).sort((a, b) => Number(b.handoffId - a.handoffId));
    return h(
      'div.mod.handoffs',
      h('div.mod-title', 'SHIFT HANDOFFS'),
      rows.length
        ? rows.slice(0, 5).map((x) => {
            const inc = store.incidents.find((i) => i.incidentId === x.incidentId);
            const incoming = x.toWorkerId === t.workerId;
            const other = store.tech(incoming ? x.fromWorkerId : x.toWorkerId);
            return h('div.handoff', h('div.callout-k', `${incoming ? '⇢ RECEIVED FROM' : '⇠ HANDED TO'} ${other?.name ?? `Worker ${incoming ? x.fromWorkerId : x.toWorkerId}`} · ${inc?.code ?? ''}`), h('div', x.summary), h('div.muted', `Next: ${x.nextSteps}`), h('div.muted', ago(x.createdAt)));
          })
        : h('div.empty', 'No handoffs.'),
    );
  }

  private alertsFor(workerId: number | null) {
    const list = store.notifications.filter((n) => workerId == null || n.workerId == null || n.workerId === workerId).slice(0, 8);
    return h('div.mod.alerts', h('div.mod-title', 'ALERTS'), list.length ? h('div.mini-list', list.map((n) => h('div.mini-row', h('span.dot', { style: { background: n.kind.includes('resolved') ? COLORS.healthy : n.kind.includes('escalat') ? COLORS.critical : COLORS.accent } }), h('div.mini-main', h('div', n.message), h('div.muted', ago(n.createdAt)))))) : h('div.empty', 'No alerts.'));
  }

  private settings() {
    const msg = h('div.form-msg');
    const nameIn = h('input', { value: store.me?.name ?? '', minlength: 2, maxlength: 60 }) as HTMLInputElement;
    const cur = h('input', { type: 'password', placeholder: 'current password', autocomplete: 'current-password' }) as HTMLInputElement;
    const next = h('input', { type: 'password', placeholder: 'new password (8+)', autocomplete: 'new-password' }) as HTMLInputElement;
    const run = async (fn: () => Promise<void>, ok: string) => {
      msg.textContent = '';
      try {
        await fn();
        msg.textContent = ok;
        msg.className = 'form-msg ok';
      } catch (e) {
        msg.textContent = cleanError(e);
        msg.className = 'form-msg bad';
      }
    };
    return h(
      'div.mod.settings',
      h('div.mod-title', 'ACCOUNT'),
      h('label.field', h('span', 'DISPLAY NAME'), h('div.inline', nameIn, h('button.btn.btn-ghost', { onclick: () => run(() => store.conn.reducers.updateMyName({ name: nameIn.value }), 'Name updated.') }, 'SAVE'))),
      h('label.field', h('span', 'CHANGE PASSWORD'), cur, h('div.inline', next, h('button.btn.btn-ghost', { onclick: () => run(() => store.conn.reducers.changePassword({ currentPassword: cur.value, newPassword: next.value }), 'Password changed. Other sessions were signed out.') }, 'UPDATE'))),
      msg,
    );
  }

  // ------------------------------------------------------------------ administrator
  private renderAdmin() {
    const techs = store.technicians;
    const log = store.assignments.sort((a, b) => Number(b.assignmentId - a.assignmentId)).slice(0, 12);
    clear(
      this.body,
      h(
        'div.portal-admin',
        h(
          'div.mod.roster',
          h('div.mod-title', `ROSTER · ${techs.length} TECHNICIANS`, h('span.muted', ' — click a card to edit role, specialty and shift')),
          h(
            'div.roster-grid',
            techs.map((t) =>
              h(
                'button.tech-card',
                { onclick: () => this.edit(t) },
                h('div.tech-top', h('div.avatar.sm', initials(t.name)), h('div', h('b', t.name), h('div.muted', `W${String(t.workerId).padStart(3, '0')} · ${t.jobTitle}`))),
                h('div.muted', `${SPECIALTY_LABEL[t.specialty] ?? t.specialty} · ${hhmm(t.shiftStartMinute)}–${hhmm(t.shiftEndMinute)} CT · ${t.incidentsHandled} handled`),
                chips(t),
                t.assignedIncidentId != null ? h('div.tech-assign', `◆ ${store.incidents.find((i) => i.incidentId === t.assignedIncidentId)?.code ?? ''} on ${resourceName(t.assignedResourceId)}`) : null,
              ),
            ),
          ),
        ),
        h(
          'div.mod.assign-log',
          h('div.mod-title', 'ASSIGNMENT LOG'),
          log.length
            ? h(
                'div.mini-list',
                log.map((a) => {
                  const inc = store.incidents.find((i) => i.incidentId === a.incidentId);
                  const t = store.tech(a.workerId);
                  return h('div.mini-row', { onclick: () => this.actions.follow(a.incidentId) }, h('div.mini-main', h('div', `${inc?.code} → Worker ${a.workerId}, ${t?.name ?? ''}`), h('div.muted', a.rationale)), h('span.chip', { style: { color: a.endReason === 'resolved' ? COLORS.healthy : a.endedAt ? COLORS.accent : COLORS.warning } }, (a.endReason ?? 'ACTIVE').toUpperCase()));
                }),
              )
            : h('div.empty', 'No assignments yet.'),
        ),
        this.alertsFor(null),
        this.settings(),
      ),
    );
  }

  private edit(t: Technician) {
    this.editing = t.workerId;
    const msg = h('div.form-msg');
    const f = {
      title: h('input', { value: t.jobTitle }) as HTMLInputElement,
      seniority: h('select', ['senior', 'junior', 'intern'].map((s) => h('option', { value: s, selected: s === t.seniority }, s.toUpperCase()))) as HTMLSelectElement,
      specialty: h('select', Object.entries(SPECIALTY_LABEL).map(([k, v]) => h('option', { value: k, selected: k === t.specialty }, v))) as HTMLSelectElement,
      start: h('input', { type: 'time', value: hhmm(t.shiftStartMinute) }) as HTMLInputElement,
      end: h('input', { type: 'time', value: hhmm(t.shiftEndMinute) }) as HTMLInputElement,
      handled: h('input', { type: 'number', min: 0, value: t.incidentsHandled }) as HTMLInputElement,
      active: h('input', { type: 'checkbox', checked: t.active }) as HTMLInputElement,
      password: h('input', { type: 'password', placeholder: 'new password (8+)', autocomplete: 'new-password' }) as HTMLInputElement,
    };
    const toMin = (v: string) => {
      const [hh, mm] = v.split(':').map(Number);
      return hh * 60 + mm;
    };
    const close = () => {
      this.editing = null;
      modal.remove();
      this.render();
    };
    const modal = h(
      'div.modal-back',
      { onclick: (e: Event) => e.target === modal && close() },
      h(
        'div.modal.holo',
        h('div.corner.tl'),
        h('div.corner.br'),
        h('div.kicker', `WORKER ${String(t.workerId).padStart(3, '0')} · ${t.email}`),
        h('h2', t.name),
        h('div.form-grid', h('label.field', h('span', 'JOB TITLE'), f.title), h('label.field', h('span', 'SENIORITY'), f.seniority), h('label.field', h('span', 'SPECIALTY'), f.specialty), h('label.field', h('span', 'INCIDENTS HANDLED'), f.handled), h('label.field', h('span', 'SHIFT START (CT)'), f.start), h('label.field', h('span', 'SHIFT END (CT)'), f.end)),
        h('label.check', f.active, ' Account active'),
        h(
          'div.modal-actions',
          h('button.btn.btn-ghost', { onclick: close }, 'CANCEL'),
          h(
            'button.btn.btn-primary',
            {
              onclick: async () => {
                try {
                  await store.conn.reducers.adminUpdateTechnician({ workerId: t.workerId, jobTitle: f.title.value, seniority: f.seniority.value, specialty: f.specialty.value, shiftStartMinute: toMin(f.start.value), shiftEndMinute: toMin(f.end.value), incidentsHandled: Number(f.handled.value), active: f.active.checked });
                  this.actions.toast(`Updated Worker ${t.workerId}, ${t.name}`, 'ok');
                  close();
                } catch (e) {
                  msg.textContent = cleanError(e);
                  msg.className = 'form-msg bad';
                }
              },
            },
            'SAVE CHANGES',
          ),
        ),
        h('div.divider'),
        h('label.field', h('span', 'RESET PASSWORD'), h('div.inline', f.password, h('button.btn.btn-ghost', { onclick: async () => { try { await store.conn.reducers.adminResetPassword({ workerId: t.workerId, newPassword: f.password.value }); msg.textContent = 'Password reset; the technician was signed out.'; msg.className = 'form-msg ok'; } catch (e) { msg.textContent = cleanError(e); msg.className = 'form-msg bad'; } } }, 'RESET'))),
        msg,
      ),
    );
    document.body.append(modal);
  }
}
