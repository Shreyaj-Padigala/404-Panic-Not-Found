// Custom canvas/SVG visuals (no chart library): glowing live line charts and ring gauges.
import { h } from '../util';

export type Series = { label: string; color: string; points: Array<{ t: number; v: number }> };

/** Live line chart with glow, threshold line and time axis (last `windowSec` seconds). */
export function lineChart(canvas: HTMLCanvasElement, series: Series[], opts: { windowSec?: number; max?: number; threshold?: number; unit?: string } = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth;
  const hgt = canvas.clientHeight;
  if (!w || !hgt) return;
  canvas.width = w * dpr;
  canvas.height = hgt * dpr;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, hgt);
  const pad = { l: 34, r: 10, t: 10, b: 20 };
  const now = Date.now();
  const win = (opts.windowSec ?? 600) * 1000;
  const max = opts.max ?? 100;
  const x = (t: number) => pad.l + ((t - (now - win)) / win) * (w - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - Math.min(max, Math.max(0, v)) / max) * (hgt - pad.t - pad.b);

  // Grid.
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.fillStyle = 'rgba(140,190,230,0.55)';
  ctx.strokeStyle = 'rgba(60,240,255,0.08)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    ctx.beginPath();
    ctx.moveTo(pad.l, y(v));
    ctx.lineTo(w - pad.r, y(v));
    ctx.stroke();
    ctx.fillText(`${Math.round(v)}${opts.unit ?? ''}`, 2, y(v) + 3);
  }
  for (let m = 0; m <= win / 60000; m += 2) {
    const t = now - m * 60000;
    ctx.fillText(m === 0 ? 'now' : `-${m}m`, x(t) - 10, hgt - 5);
  }
  if (opts.threshold != null) {
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(255,59,92,0.6)';
    ctx.beginPath();
    ctx.moveTo(pad.l, y(opts.threshold));
    ctx.lineTo(w - pad.r, y(opts.threshold));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  for (const s of series) {
    const pts = s.points.filter((p) => p.t >= now - win).sort((a, b) => a.t - b.t);
    if (pts.length < 2) continue;
    // Area fill.
    const grad = ctx.createLinearGradient(0, pad.t, 0, hgt - pad.b);
    grad.addColorStop(0, `${s.color}44`);
    grad.addColorStop(1, `${s.color}00`);
    ctx.beginPath();
    ctx.moveTo(x(pts[0].t), y(0));
    for (const p of pts) ctx.lineTo(x(p.t), y(p.v));
    ctx.lineTo(x(pts[pts.length - 1].t), y(0));
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    // Glowing line.
    ctx.shadowColor = s.color;
    ctx.shadowBlur = 10;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(x(p.t), y(p.v)) : ctx.moveTo(x(p.t), y(p.v))));
    ctx.stroke();
    ctx.shadowBlur = 0;
    const last = pts[pts.length - 1];
    ctx.fillStyle = s.color;
    ctx.beginPath();
    ctx.arc(x(last.t), y(last.v), 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** SVG ring gauge with a value, label and color. */
export function ring(value: number, max: number, color: string, center: string, caption: string, size = 120): HTMLElement {
  const r = size / 2 - 9;
  const c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, value / max));
  const el = h('div.ring', { style: { width: `${size}px`, height: `${size}px` } });
  el.innerHTML = `
    <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
      <circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="ring-track"/>
      <circle cx="${size / 2}" cy="${size / 2}" r="${r + 5}" class="ring-ticks" stroke-dasharray="1 5"/>
      <circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="ring-value" stroke="${color}"
        stroke-dasharray="${c * frac} ${c}" transform="rotate(-90 ${size / 2} ${size / 2})" style="filter: drop-shadow(0 0 6px ${color})"/>
    </svg>
    <div class="ring-center"><div class="ring-num" style="color:${color}">${center}</div><div class="ring-cap">${caption}</div></div>`;
  return el;
}

/** Tiny inline sparkline (SVG). */
export function sparkline(values: number[], color: string, w = 120, hgt = 28, max = 100): HTMLElement {
  const el = h('div.spark');
  if (values.length < 2) return el;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${hgt - (Math.min(max, v) / max) * (hgt - 2) - 1}`).join(' ');
  el.innerHTML = `<svg viewBox="0 0 ${w} ${hgt}" width="${w}" height="${hgt}"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" style="filter: drop-shadow(0 0 3px ${color})"/></svg>`;
  return el;
}
