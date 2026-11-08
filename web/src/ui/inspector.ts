// Inspector: details for the object selected in the 3D scene (slides in from the left).
import { store } from '../store';
import { h, clear, ago, fmt, priorityColor, resourceName, statusColor, statusLabel, toDate, typeLabel, COLORS } from '../util';
import { lineChart, ring } from './charts';
import type { PickId } from '../scene/datacenter';

export class Inspector {
  private el = h('aside.inspector.holo');
  private body = h('div.insp-body');
  private chart = h('canvas.insp-chart') as HTMLCanvasElement;
  private selected: PickId | null = null;

  constructor(parent: HTMLElement, private onClose: () => void) {
    this.el.append(
      h('div.corner.tl'),
      h('div.corner.br'),
      h('button.icon-btn.insp-close', { title: 'Close', onclick: () => this.onClose() }, '✕'),
      this.body,
    );
    parent.append(this.el);
    store.on((changed) => {
      if (this.selected && (changed.has('computeResource') || changed.has('facilitySystem') || changed.has('incident') || changed.has('metricSample') || changed.has('technician'))) this.render();
    });
  }

  show(id: PickId | null) {
    this.selected = id;
    this.el.classList.toggle('open', !!id);
    if (id) this.render();
  }

  private render() {
    const id = this.selected!;
    if (id.startsWith('compute')) this.renderCompute(id);
    else this.renderFacility(id);
  }

  private history(resourceId: string) {
    const list = store.incidents.filter((i) => i.resourceId === resourceId).slice(0, 6);
    if (!list.length) return h('div.empty', 'No incidents recorded for this resource.');
    return h(
      'div.mini-list',
      list.map((i) =>
        h(
          'div.mini-row',
          h('span.prio', { style: { color: priorityColor(i.priority), borderColor: priorityColor(i.priority) } }, i.priority),
          h('div.mini-main', h('div', `${i.code} · ${typeLabel(i.incidentType)}`), h('div.muted', `${statusLabel(i.status)} · ${ago(i.createdAt)}`)),
          h('span.chip', { style: { color: i.status === 'resolved' ? COLORS.healthy : i.status === 'escalated' ? COLORS.critical : COLORS.warning } }, i.status.toUpperCase()),
        ),
      ),
    );
  }

  private renderCompute(id: string) {
    const r = store.resources.find((x) => x.resourceId === id);
    if (!r) return clear(this.body, h('div.empty', 'Waiting for telemetry…'));
    const color = statusColor(r.status);
    const tech = store.tech(r.assignedWorkerId);
    const open = store.incidents.find((i) => i.resourceId === id && i.status !== 'resolved');
    const bar = (label: string, v: number, warnAt: number, invert = false) => {
      const bad = invert ? v < warnAt : v > warnAt;
      return h(
        'div.meter',
        h('div.meter-head', h('span', label), h('b', `${fmt(v)}%`)),
        h('div.meter-track', h('div.meter-fill', { style: { width: `${Math.min(100, v)}%`, background: bad ? COLORS.critical : COLORS.accent } })),
      );
    };
    clear(
      this.body,
      h('div.insp-kicker', 'COMPUTE RESOURCE · REAL AWS EC2 TELEMETRY'),
      h('h2.insp-title', resourceName(id)),
      h('div.insp-status', h('span.dot', { style: { background: color, boxShadow: `0 0 10px ${color}` } }), statusLabel(r.status), h('span.muted', ` · updated ${ago(r.lastSampleAt)}`)),
      h('div.insp-grid', ring(r.cpuPercent, 100, r.cpuPercent > 90 ? COLORS.critical : r.cpuPercent > 75 ? COLORS.warning : COLORS.healthy, `${Math.round(r.cpuPercent)}%`, 'CPU', 118), h('div.insp-meters', bar('MEMORY', r.memoryPercent, 85), bar('DISK AVAILABLE', r.diskAvailablePercent, 15, true), h('div.kv', h('span', 'HEALTH CHECK'), h('b', { style: { color: r.healthy ? COLORS.healthy : COLORS.critical } }, r.healthy ? 'PASSING' : 'FAILING')), h('div.kv', h('span', 'RUNNING JOBS'), h('b', String(r.runningJobs))))),
      h('div.section-title', 'CPU · LAST 10 MIN'),
      this.chart,
      open
        ? h(
            'div.callout',
            { style: { borderColor: priorityColor(open.priority) } },
            h('div.callout-k', `ACTIVE · ${open.code} · ${open.priority}`),
            h('div', typeLabel(open.incidentType), ' — ', statusLabel(open.status)),
            open.rootCause ? h('div.muted', open.rootCause) : null,
            h('div.muted', tech ? `Assigned to Worker ${tech.workerId}, ${tech.name}` : 'No technician assigned yet'),
          )
        : h('div.callout.ok', h('div.callout-k', 'NOMINAL'), h('div.muted', 'No active incident on this resource.')),
      h('div.section-title', 'INCIDENT HISTORY'),
      this.history(id),
    );
    const points = store.samples.filter((s) => s.resourceId === id).map((s) => ({ t: toDate(s.recordedAt)!.getTime(), v: s.cpuPercent }));
    requestAnimationFrame(() => lineChart(this.chart, [{ label: 'CPU', color: COLORS.accent, points }], { threshold: 90, unit: '%' }));
  }

  private renderFacility(id: string) {
    const f = store.facility.find((x) => x.systemId === id);
    if (!f) return clear(this.body, h('div.empty', 'No data'));
    const color = f.status === 'normal' ? COLORS.healthy : statusColor(f.status);
    const val = f.unit === 'L' ? `${Math.round(f.value / 1000)}k` : fmt(f.value, f.unit === '°C' ? 1 : 0);
    clear(
      this.body,
      h('div.insp-kicker', h('span.sim-badge', 'SIMULATED'), ' FACILITY SENSOR'),
      h('h2.insp-title', f.displayName),
      h('div.insp-status', h('span.dot', { style: { background: color, boxShadow: `0 0 10px ${color}` } }), f.status.toUpperCase(), h('span.muted', ` · updated ${ago(f.updatedAt)}`)),
      h(
        'div.insp-grid',
        ring(f.value, f.limit * 1.1, color, val, f.unit, 118),
        h(
          'div.insp-meters',
          h('div.kv', h('span', f.metricLabel.toUpperCase()), h('b', `${f.unit === 'L' ? Math.round(f.value).toLocaleString() : f.value} ${f.unit}`)),
          h('div.kv', h('span', 'WARNING AT'), h('b', `${f.warningAt.toLocaleString()} ${f.unit}`)),
          h('div.kv', h('span', 'CRITICAL AT'), h('b', `${f.criticalAt.toLocaleString()} ${f.unit}`)),
          h('div.kv', h('span', id === 'water' ? 'DAILY LIMIT' : 'LIMIT'), h('b', `${f.limit.toLocaleString()} ${f.unit}`)),
        ),
      ),
      h('div.callout.sim', h('div.callout-k', 'SIMULATED DATA'), h('div.muted', f.note)),
      h('div.section-title', 'INCIDENT HISTORY'),
      this.history(id),
    );
  }
}
