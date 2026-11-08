// 404: Panic Not Found — app shell.
import './styles.css';
import { store } from './store';
import { h, $, clear, clock, tzName, initials, fmt, shortResource, statusColor, typeLabel, COLORS } from './util';
import { renderAuth } from './ui/auth';
import { DataCenter, type PickId } from './scene/datacenter';
import { Inspector } from './ui/inspector';
import { OpsPanel, healthScore } from './ui/ops';
import { PortalPanel } from './ui/portal';
import { AgentPanel } from './ui/agent';

type Mode = 'scene' | 'ops' | 'portal';

async function boot() {
  const bootEl = $('#boot');
  const status = $('#boot-status');
  try {
    const cfg = await fetch('/api/config').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const uri = cfg?.stdbUrl ?? import.meta.env.VITE_STDB_URL ?? 'https://maincloud.spacetimedb.com';
    const db = cfg?.stdbDb ?? import.meta.env.VITE_STDB_DB ?? 'panic-not-found-hackutd';
    status.textContent = `LINKING TO SPACETIMEDB · ${db}`;
    await store.connect(uri, db);
  } catch (e) {
    status.textContent = `CONNECTION FAILED — ${(e as Error).message}`;
    status.classList.add('bad');
    return;
  }
  bootEl.classList.add('done');
  setTimeout(() => bootEl.remove(), 600);
  if (store.me) startApp();
  else showAuth();
}

function showAuth() {
  const root = $('#auth');
  root.hidden = false;
  root.classList.remove('leaving');
  renderAuth(root, () => {
    root.hidden = true;
    startApp();
  });
}

let started = false;
function startApp() {
  if (started) return location.reload();
  started = true;
  const app = $('#app');
  app.hidden = false;

  // ---------------------------------------------------------------- 3D scene
  const dc = new DataCenter($('#scene'));
  document.body.classList.toggle('lite', dc.lite);
  const overlays = $('#overlays');
  const inspector = new Inspector(overlays, () => dc.select(null));
  const toasts = h('div.toasts');
  document.body.append(toasts);
  const toast = (msg: string, kind = 'info') => {
    const t = h(`div.toast.${kind}`, msg);
    toasts.append(t);
    setTimeout(() => t.classList.add('out'), 5200);
    setTimeout(() => t.remove(), 5800);
  };

  let mode: Mode = 'scene';
  const agent = new AgentPanel(overlays, (open) => document.body.classList.toggle('agent-open', open));
  const setMode = (m: Mode) => {
    mode = m;
    ops.toggle(m === 'ops');
    portal.toggle(m === 'portal');
    document.body.dataset.mode = m;
    dc.setPaused(m !== 'scene');
    for (const b of navButtons) b.classList.toggle('active', b.dataset.mode === m);
  };
  const focus = (id: string) => {
    if (!id) return;
    setMode('scene');
    dc.select(id as PickId);
  };
  const follow = (incidentId: bigint) => agent.follow(incidentId);
  const ops = new OpsPanel(overlays, { focus, follow, close: () => setMode('scene') });
  const portal = new PortalPanel(overlays, { follow, close: () => setMode('scene'), toast });
  dc.onSelect((id) => inspector.show(id));

  // ---------------------------------------------------------------- HUD
  const me = store.me!;
  const navButtons = (['scene', 'ops', 'portal'] as Mode[]).map((m, i) =>
    h('button.nav', { 'data-mode': m, onclick: () => setMode(m), title: `${['Data center', 'Operations', 'Portal'][i]} (${i + 1})` }, h('span.nav-k', String(i + 1)), ['DATA CENTER', 'OPERATIONS', m === 'portal' && me.role === 'admin' ? 'PERSONNEL' : 'MY PORTAL'][i]),
  );
  const healthPill = h('div.health-pill');
  const clockEl = h('div.clock');
  const bell = h('button.icon-btn.bell', { title: 'Alerts', onclick: () => setMode('portal') }, '🔔', h('span.bell-count'));
  const aiBtn = h('button.ai-launch', { title: 'AI agent (A)', onclick: () => agent.setOpen(!agent.open) }, h('span.ai-core'), h('span', 'AI AGENT'));
  const userMenu = h(
    'div.user',
    h('div.avatar.sm', initials(me.name)),
    h('div.user-id', h('b', me.name), h('span', me.role === 'admin' ? 'ADMINISTRATOR' : `WORKER ${String(me.workerId ?? '').padStart(3, '0')}`)),
    h('button.icon-btn', { title: 'Sign out', onclick: async () => { await store.signOut(); location.reload(); } }, '⏻'),
  );
  clear(
    $('#hud-top'),
    h('div.brand', h('div.brand-mark', '404'), h('div', h('div.brand-title', 'PANIC NOT FOUND'), h('div.brand-sub', 'DFW-01 · AUTONOMOUS OPS'))),
    h('nav.navs', navButtons),
    h('div.hud-right', healthPill, clockEl, aiBtn, bell, userMenu),
  );
  const strip = $('#hud-bottom');

  const tick = () => {
    clockEl.innerHTML = `<b>${clock()}</b><span>${tzName()}</span>`;
  };
  tick();
  setInterval(tick, 1000);

  const knownNotifications = new Set(store.notifications.map((n) => String(n.notificationId)));
  const refresh = () => {
    // Scene state.
    const assigned = new Set(store.resources.filter((r) => r.assignedWorkerId != null).map((r) => r.resourceId));
    dc.update({
      resources: store.resources.map((r) => ({ id: r.resourceId, status: r.status, cpu: r.cpuPercent, mem: r.memoryPercent, disk: r.diskAvailablePercent, assigned: assigned.has(r.resourceId) })),
      facility: store.facility.map((f) => ({ id: f.systemId, status: f.status, value: f.value, unit: f.unit })),
    });
    // Health pill.
    const score = healthScore();
    const open = store.incidents.filter((i) => i.status !== 'resolved');
    const color = score >= 95 ? COLORS.healthy : score >= 70 ? COLORS.warning : COLORS.critical;
    clear(healthPill, h('span.dot', { style: { background: color, boxShadow: `0 0 10px ${color}` } }), h('b', String(score)), h('span', open.length ? `${open.length} OPEN` : 'NOMINAL'));
    healthPill.style.borderColor = `${color}66`;
    // Bottom telemetry strip.
    clear(
      strip,
      store.resources.map((r) => {
        const c = statusColor(r.status);
        return h('button.strip-item', { onclick: () => focus(r.resourceId) }, h('span.dot', { style: { background: c, boxShadow: `0 0 8px ${c}` } }), h('b', shortResource(r.resourceId)), h('span', `CPU ${fmt(r.cpuPercent, 0)}%`), h('span.strip-bar', h('i', { style: { width: `${Math.min(100, r.cpuPercent)}%`, background: r.cpuPercent > 90 ? COLORS.critical : COLORS.accent } })), h('span.muted', `MEM ${fmt(r.memoryPercent, 0)}%`));
      }),
      h('span.strip-sep'),
      store.facility.map((f) => h('button.strip-item', { onclick: () => focus(f.systemId) }, h('span.dot', { style: { background: f.status === 'normal' ? COLORS.healthy : statusColor(f.status) } }), h('b', f.systemId.toUpperCase()), h('span', f.unit === 'L' ? `${Math.round(f.value / 1000)}k L` : `${f.value} ${f.unit}`), h('span.sim-badge', 'SIM'))),
      h('span.strip-sep'),
      h('div.ticker', open.length ? open.slice(0, 3).map((i) => h('span.tick-item', { style: { color: i.priority === 'P1' ? COLORS.critical : COLORS.warning } }, `▲ ${i.code} ${typeLabel(i.incidentType)} · ${i.status.toUpperCase()}`)) : h('span.muted', 'ALL SYSTEMS NOMINAL · telemetry streaming from AWS EC2')),
    );
    // Toasts for new notifications that concern me.
    let mine = 0;
    for (const n of store.notifications) {
      const key = String(n.notificationId);
      const forMe = n.workerId == null || n.workerId === me.workerId || me.role === 'admin';
      if (forMe && !['shift'].includes(n.kind)) mine++;
      if (knownNotifications.has(key)) continue;
      knownNotifications.add(key);
      // The administrator also sees technicians' personal alerts — label whose they are.
      const text = me.role === 'admin' && n.workerId != null ? `Worker ${n.workerId} · ${n.message.replace(/ to you\b/, '')}` : n.message;
      if (forMe && n.kind !== 'shift') toast(text, n.kind.includes('resolved') ? 'ok' : n.kind.includes('escalat') || n.kind.includes('opened') ? 'warn' : 'info');
    }
    (bell.querySelector('.bell-count') as HTMLElement).textContent = mine ? String(Math.min(99, mine)) : '';
    if (!store.me) location.reload(); // signed out elsewhere (e.g. password changed)
  };
  store.on(refresh);
  refresh();
  setInterval(refresh, 5000); // relative times, offline detection

  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).closest('input, textarea, select')) return;
    if (e.key === '1') setMode('scene');
    else if (e.key === '2') setMode('ops');
    else if (e.key === '3') setMode('portal');
    else if (e.key.toLowerCase() === 'a') agent.setOpen(!agent.open);
    else if (e.key === 'Escape') {
      if (mode !== 'scene') setMode('scene');
      else dc.select(null);
    }
  });
  setMode('scene');
  setTimeout(() => toast(`Welcome, ${me.name.split(' ')[0]}. Click a glowing rack or system to inspect it.`, 'info'), 1600);
}

boot();
