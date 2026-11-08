// Operations overlay: a holographic command console over the 3D scene.
import { store, type Incident } from '../store';
import { h, clear, ago, duration, fmt, priorityColor, resourceName, shortResource, statusColor, statusLabel, toDate, typeLabel, COLORS, STATUS_STEPS } from '../util';
import { lineChart, ring } from './charts';

export function healthScore(): number {
  let score = 100;
  for (const i of store.incidents) {
    if (i.status === 'resolved') continue;
    score -= i.priority === 'P1' ? 30 : i.priority === 'P2' ? 15 : i.priority === 'P3' ? 8 : 3;
  }
  for (const r of store.resources) if (r.status === 'offline') score -= 25;
  for (const f of store.facility) score -= f.status === 'critical' ? 15 : f.status === 'warning' ? 5 : 0;
  return Math.max(0, score);
}

function stepper(status: string) {
  const idx = status === 'escalated' ? 3 : status === 'queued' ? 1 : STATUS_STEPS.indexOf(status as any);
  return h(
    'div.stepper',
    STATUS_STEPS.map((s, i) =>
      h(`div.step${i < idx ? '.done' : ''}${i === idx ? '.now' : ''}${status === 'escalated' && i === idx ? '.bad' : ''}`, h('i'), h('span', s === 'investigating' ? 'investigate' : s)),
    ),
  );
}

export class OpsPanel {
  private el: HTMLElement;
  private cpuChart = h('canvas.ops-chart') as HTMLCanvasElement;
  private memChart = h('canvas.ops-chart.small') as HTMLCanvasElement;
  private parts = {
    health: h('div.ops-health'),
    compute: h('div.ops-compute'),
    incidents: h('div.ops-incidents'),
    facility: h('div.ops-facility'),
    history: h('div.ops-history'),
  };
  visible = false;

  constructor(parent: HTMLElement, private actions: { focus: (id: string) => void; follow: (incidentId: bigint) => void; close: () => void }) {
    this.el = h(
      'section.overlay.ops.holo',
      h('div.corner.tl'),
      h('div.corner.tr'),
      h('div.corner.bl'),
      h('div.corner.br'),
      h('header.overlay-head', h('div', h('div.kicker', 'NORTHMARK COMPUTE & CLOUD · SITE DFW-01'), h('h1', 'OPERATIONS CONSOLE')), h('button.icon-btn', { title: 'Close (Esc)', onclick: () => actions.close() }, '✕')),
      h(
        'div.ops-grid',
        h('div.mod.mod-health', h('div.mod-title', 'INFRASTRUCTURE HEALTH'), this.parts.health),
        h('div.mod.mod-perf', h('div.mod-title', 'LIVE PERFORMANCE', h('span.legend', h('i', { style: { background: COLORS.accent } }), 'CR-1', h('i', { style: { background: COLORS.accent2 } }), 'CR-2')), h('div.chart-cap', 'CPU % · real AWS telemetry'), this.cpuChart, h('div.chart-cap', 'MEMORY %'), this.memChart),
        h('div.mod.mod-compute', h('div.mod-title', 'COMPUTE AVAILABILITY'), this.parts.compute),
        h('div.mod.mod-incidents', h('div.mod-title', 'ACTIVE INCIDENTS · PRIORITY ORDER'), this.parts.incidents),
        h('div.mod.mod-facility', h('div.mod-title', 'FACILITY CONDITIONS ', h('span.sim-badge', 'SIMULATED')), this.parts.facility),
        h('div.mod.mod-history', h('div.mod-title', 'HISTORY & RECOVERY RESULTS'), this.parts.history),
      ),
    );
    parent.append(this.el);
    store.on(() => this.visible && this.render());
    setInterval(() => this.visible && this.renderCharts(), 5000);
  }

  toggle(show: boolean) {
    this.visible = show;
    this.el.classList.toggle('open', show);
    if (show) this.render();
  }

  private render() {
    const score = healthScore();
    const scoreColor = score >= 95 ? COLORS.healthy : score >= 70 ? COLORS.warning : COLORS.critical;
    const open = store.incidents.filter((i) => i.status !== 'resolved');
    clear(
      this.parts.health,
      ring(score, 100, scoreColor, String(score), 'HEALTH INDEX', 150),
      h(
        'div.health-stats',
        h('div.stat', h('b', String(open.length)), h('span', 'OPEN INCIDENTS')),
        h('div.stat', h('b', String(open.filter((i) => i.priority === 'P1').length)), h('span', 'CRITICAL (P1)')),
        h('div.stat', h('b', String(store.technicians.filter((t) => t.isOnDuty).length)), h('span', 'ON DUTY')),
        h('div.stat', h('b', String(store.incidents.filter((i) => i.status === 'resolved').length)), h('span', 'RESOLVED')),
      ),
    );

    clear(
      this.parts.compute,
      store.resources.map((r) => {
        const t = store.tech(r.assignedWorkerId);
        const color = statusColor(r.status);
        return h(
          'button.tile',
          { onclick: () => this.actions.focus(r.resourceId), style: { borderColor: `${color}66` } },
          h('div.tile-head', h('span.dot', { style: { background: color, boxShadow: `0 0 8px ${color}` } }), shortResource(r.resourceId), h('span.tile-state', { style: { color } }, r.status.toUpperCase())),
          h('div.tile-big', `${fmt(r.cpuPercent, 0)}%`, h('small', ' CPU')),
          h('div.tile-sub', `MEM ${fmt(r.memoryPercent, 0)}% · DISK ${fmt(r.diskAvailablePercent, 0)}% free · ${r.runningJobs} jobs`),
          h('div.tile-sub', t ? `◆ Worker ${t.workerId} · ${t.name}` : r.healthy ? 'Available' : 'Health check failing'),
        );
      }),
    );

    const prioRank: Record<string, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };
    const sorted = [...open].sort((a, b) => (prioRank[a.priority] ?? 9) - (prioRank[b.priority] ?? 9) || Number(a.incidentId - b.incidentId));
    clear(this.parts.incidents, sorted.length ? sorted.map((i) => this.incidentCard(i)) : h('div.allclear', h('div.allclear-ring'), h('div', 'ALL SYSTEMS NOMINAL'), h('div.muted', 'No open incidents')));

    clear(
      this.parts.facility,
      store.facility.map((f) => {
        const color = f.status === 'normal' ? COLORS.healthy : statusColor(f.status);
        const v = f.unit === 'L' ? `${Math.round(f.value / 1000)}k` : fmt(f.value, f.unit === '°C' ? 1 : 0);
        return h(
          'button.gauge',
          { onclick: () => this.actions.focus(f.systemId) },
          ring(f.value, f.limit * 1.1, color, v, f.unit, 104),
          h('div.gauge-name', f.displayName),
          h('div.muted', `${f.status.toUpperCase()} · limit ${f.limit.toLocaleString()} ${f.unit}`),
        );
      }),
    );

    const done = store.incidents.filter((i) => i.status === 'resolved' || i.status === 'escalated').slice(0, 8);
    clear(
      this.parts.history,
      done.length
        ? done.map((i) => {
            const act = store.actions.filter((a) => a.incidentId === i.incidentId);
            const t = store.tech(i.assignedWorkerId);
            return h(
              'div.hist-row',
              { onclick: () => this.actions.follow(i.incidentId) },
              h('span.prio', { style: { color: priorityColor(i.priority), borderColor: priorityColor(i.priority) } }, i.priority),
              h('div.hist-main', h('div', h('b', i.code), ` · ${typeLabel(i.incidentType)} · ${shortResource(i.resourceId)}`), h('div.muted', act.length ? act.map((a) => `${a.action.replace('_', ' ')}: ${a.target}`).join(' → ') : i.escalationReason ?? 'no automated action')),
              h('div.hist-side', act.some((a) => a.aiExecuted) ? h('span.ai-badge', 'AI-EXECUTED') : null, h('div.muted', t ? `W${t.workerId} ${t.name.split(' ')[0]}` : '—'), h('div', { style: { color: i.status === 'resolved' ? COLORS.healthy : COLORS.critical } }, i.status === 'resolved' ? `✓ ${duration(i.createdAt, i.resolvedAt)}` : 'ESCALATED')),
            );
          })
        : h('div.empty', 'Resolved incidents and recovery results will appear here.'),
    );
    this.renderCharts();
  }

  private incidentCard(i: Incident) {
    const t = store.tech(i.assignedWorkerId);
    const color = priorityColor(i.priority);
    return h(
      'div.icard',
      { style: { borderLeftColor: color } },
      h('div.icard-head', h('span.prio', { style: { color, borderColor: color } }, i.priority), h('b', i.code), h('span', typeLabel(i.incidentType)), h('span.muted', `· ${resourceName(i.resourceId)}`), i.simulated ? h('span.sim-badge', 'SIM') : null, h('span.muted.right', ago(i.createdAt))),
      stepper(i.status),
      i.rootCause ? h('div.icard-line', h('span.k', 'ROOT CAUSE'), i.rootCause) : h('div.icard-line.muted', i.originalWarning),
      i.recommendedAction ? h('div.icard-line', h('span.k', 'PLAN'), i.recommendedAction) : null,
      i.escalationReason ? h('div.icard-line.bad', h('span.k', 'ESCALATED'), i.escalationReason) : null,
      h(
        'div.icard-foot',
        h('span', t ? `◆ Worker ${t.workerId}, ${t.name}` : i.status === 'queued' ? `Queued: ${i.queueReason ?? ''}` : 'Awaiting assignment — ask the agent'),
        h('span.right', h('button.link', { onclick: () => this.actions.follow(i.incidentId) }, 'AGENT TIMELINE →'), h('button.link', { onclick: () => this.actions.focus(i.resourceId ?? '') }, 'LOCATE')),
      ),
    );
  }

  private renderCharts() {
    const series = (field: 'cpuPercent' | 'memoryPercent') =>
      store.resources.map((r, idx) => ({
        label: r.resourceId,
        color: idx === 0 ? COLORS.accent : COLORS.accent2,
        points: store.samples.filter((s) => s.resourceId === r.resourceId).map((s) => ({ t: toDate(s.recordedAt)!.getTime(), v: s[field] })),
      }));
    requestAnimationFrame(() => {
      lineChart(this.cpuChart, series('cpuPercent'), { threshold: 90, unit: '%' });
      lineChart(this.memChart, series('memoryPercent'), { threshold: 85, unit: '%' });
    });
  }
}

export { statusLabel };
