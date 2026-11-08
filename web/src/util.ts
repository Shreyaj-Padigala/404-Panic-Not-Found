// Small DOM + formatting helpers (no framework).

type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, any>;

/** h('div.card#id', { onclick, style: {...}, data-x }, children) */
export function h(tag: string, attrs: Attrs | Child = {}, ...children: Child[]): HTMLElement {
  if (attrs instanceof Node || typeof attrs !== 'object' || Array.isArray(attrs) || attrs === null) {
    children.unshift(attrs as Child);
    attrs = {};
  }
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const el = document.createElement(name || 'div');
  for (const part of rest) {
    if (part.startsWith('.')) el.classList.add(part.slice(1));
    else if (part.startsWith('#')) el.id = part.slice(1);
  }
  for (const [k, v] of Object.entries(attrs as Attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') el.className += ` ${v}`;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el: HTMLElement, children: Child[]) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
export function clear(el: HTMLElement, ...children: Child[]) {
  el.replaceChildren();
  append(el, children);
  return el;
}

// ------------------------------------------------------------ time (US Central)
const central = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const centralShort = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', timeZoneName: 'short' });

export const toDate = (ts: any): Date | null => (ts == null ? null : typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts));
export const clock = (d = new Date()) => central.format(d);
export const tzName = (d = new Date()) => zone.formatToParts(d).find((p) => p.type === 'timeZoneName')?.value ?? 'CT';
export const when = (ts: any) => {
  const d = toDate(ts);
  return d ? centralShort.format(d) : '—';
};
export function ago(ts: any): string {
  const d = toDate(ts);
  if (!d) return '—';
  const s = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function duration(from: any, to: any = new Date()): string {
  const a = toDate(from);
  const b = toDate(to);
  if (!a || !b) return '—';
  const s = Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
export const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
export function centralMinuteNow(): number {
  const [hh, mm] = central.format(new Date()).split(':').map(Number);
  return (hh % 24) * 60 + mm;
}

// ------------------------------------------------------------ domain labels
export const resourceName = (id?: string | null) =>
  !id ? '—' : id.replace(/^compute-(\d+)$/, 'Compute Resource $1').replace(/^(cooling|water|electrical)$/, (m) => ({ cooling: 'Cooling System', water: 'Facility Water', electrical: 'Electrical' })[m]!);
export const shortResource = (id?: string | null) => (!id ? '—' : id.replace(/^compute-(\d+)$/, 'CR-$1').toUpperCase());

const TYPE_LABEL: Record<string, string> = {
  cpu_overload: 'CPU overload',
  memory_pressure: 'Memory pressure',
  disk_exhaustion: 'Disk exhaustion',
  app_failure: 'Application failure',
  resource_offline: 'Resource offline',
  network_degraded: 'Network degradation',
  cooling_warning: 'Cooling warning',
  water_warning: 'Water consumption',
  electrical_warning: 'Power demand',
  maintenance: 'Maintenance',
};
export const typeLabel = (t: string) => TYPE_LABEL[t] ?? t.replace(/_/g, ' ');

export const SPECIALTY_LABEL: Record<string, string> = {
  compute_hardware: 'Compute Hardware',
  cooling: 'Cooling Systems',
  electrical: 'Electrical Systems',
  network: 'Network Infrastructure',
  unassigned: 'Role pending',
};

export const STATUS_STEPS = ['open', 'investigating', 'assigned', 'recovering', 'verifying', 'resolved'] as const;
export const statusLabel = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const COLORS = {
  healthy: '#2bffb4',
  warning: '#ffad33',
  critical: '#ff3b5c',
  offline: '#6b7a90',
  accent: '#3cf0ff',
  accent2: '#8b7bff',
};
export const statusColor = (s: string) => (COLORS as any)[s] ?? (s === 'normal' ? COLORS.healthy : COLORS.accent);
export const priorityColor = (p: string) => ({ P1: COLORS.critical, P2: COLORS.warning, P3: '#ffd84d', P4: COLORS.accent })[p] ?? COLORS.accent;

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

export const fmt = (n: number | undefined | null, digits = 1) => (n == null || Number.isNaN(n) ? '—' : n.toFixed(digits));
export const big = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `${Math.round(n)}`);
