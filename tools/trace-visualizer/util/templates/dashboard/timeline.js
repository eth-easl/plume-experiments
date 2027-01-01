// Gantt timeline of one run (the layout from layout.py), ported from viewer.js.
// A TimelineGroup keeps several timelines time-synced (shared zoom/pan, row height, filters).

import { esc, fmtBytes, fmtMs, fmtTick, cssVar, showTooltip, hideTooltip, moveTooltip } from './util.js';
import { noteHtml } from './ops.js';

const AXIS_H = 24;
const PAD_L = 84;      // gutter for the section labels
const PAD_R = 8;
const MIN_BAND_H = 14; // minimum height of a section, so its label fits

export class TimelineGroup {
  constructor(bars, { onSelect } = {}) {
    this.bars = bars;
    this.timelines = [];
    this.rowH = 5;
    this.view = { start: 0, duration: 1 };
    this.maxTime = 1;
    this.phaseFilter = null; // index into bars
    this.nodeFilter = null;
    this.onSelect = onSelect || (() => {});
    this.drag = null;
    window.addEventListener('mousemove', e => this._dragMove(e));
    window.addEventListener('mouseup', () => { setTimeout(() => { this.drag = null; }, 0); });
    window.addEventListener('resize', () => this.resize());
  }

  add(host, label, side) {
    const t = new Timeline(this, host, label, side);
    this.timelines.push(t);
    return t;
  }

  clear() {
    this.timelines.forEach(t => t.destroy());
    this.timelines = [];
  }

  /** Recomputes the shared time range after the data changed; keeps the zoom if asked. */
  refit(keepView = false) {
    this.maxTime = Math.max(1, ...this.timelines.map(t => t.data?.max_time || 0));
    if (!keepView) this.view = { start: 0, duration: this.maxTime * 1.02 };
    this.clamp();
    this.resize();
  }

  clamp() {
    const v = this.view;
    v.duration = Math.max(0.05, Math.min(this.maxTime * 1.02, v.duration));
    v.start = Math.max(0, Math.min(v.start, Math.max(0, this.maxTime * 1.02 - v.duration)));
  }

  zoomTo(start, end) {
    const pad = (end - start) * 0.08 || 1;
    this.view = { start: start - pad, duration: end - start + 2 * pad };
    this.clamp();
    this.draw();
  }

  setRowH(newH) {
    const rounded = newH > this.rowH ? Math.ceil(newH) : Math.floor(newH);
    this.rowH = Math.max(2, Math.min(40, rounded));
    this.onRowH?.(this.rowH);
    this.resize();
  }

  fitRows() {
    let fit = Infinity;
    this.timelines.forEach(t => {
      if (!t.data) return;
      const viewport = t.scroller.clientHeight;
      const nSec = t.data.sections.length;
      fit = Math.min(fit, (viewport - AXIS_H - nSec * 2) / t.data.num_slots);
    });
    if (isFinite(fit)) this.setRowH(fit);
  }

  resize() { this.timelines.forEach(t => t.resize()); }
  draw() { this.timelines.forEach(t => t.draw()); }

  _dragMove(e) {
    const d = this.drag;
    if (!d) return;
    if (!(e.buttons & 1)) { this.drag = null; return; }
    if (Math.abs(e.clientX - d.startX) > 3) d.moved = true;
    const drawW = d.t.cssW - PAD_L - PAD_R;
    this.view.start = d.startView - ((e.clientX - d.startX) / drawW) * this.view.duration;
    this.clamp();
    this.draw();
  }
}

class Timeline {
  constructor(group, host, label, side) {
    this.group = group;
    this.side = side;
    this.data = null;
    this.highlight = null; // step key
    this.host = host;
    host.classList.add('tl');
    this.scroller = document.createElement('div');
    this.scroller.className = 'tl-scroll';
    this.canvas = document.createElement('canvas');
    this.scroller.append(this.canvas);
    host.replaceChildren(this.scroller);
    this.cssW = 0;
    this.cssH = 0;
    this._attach();
  }

  destroy() { this.host.replaceChildren(); }

  setData(layout) {
    this.data = layout;
  }

  bands() {
    let y = AXIS_H;
    return (this.data?.sections || []).map(sec => {
      const band = { y0: y, h: Math.max(sec.num_slots * this.group.rowH, MIN_BAND_H) };
      y += band.h;
      return band;
    });
  }

  contentHeight() {
    const b = this.bands();
    return b.length ? b[b.length - 1].y0 + b[b.length - 1].h : AXIS_H + 40;
  }

  resize() {
    const w = Math.floor(this.scroller.clientWidth);
    if (!w) return;
    const dpr = window.devicePixelRatio || 1;
    this.cssW = w;
    this.cssH = this.contentHeight();
    this.canvas.style.height = this.cssH + 'px';
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(this.cssH * dpr);
    this.draw();
  }

  draw() {
    const c = this.canvas, ctx = c.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = this.cssW, H = this.cssH, g = this.group, bars = g.bars;
    if (!W) return;
    const col = {
      surface: cssVar('--surface'), surface2: cssVar('--surface-2'), border: cssVar('--border'),
      text: cssVar('--text-secondary'), muted: cssVar('--text-muted'), band: cssVar('--band'),
      band2: cssVar('--band-2'), bandLine: cssVar('--band-line'), inv: cssVar('--inv-bg'),
      invEdge: cssVar('--inv-edge'), hl: cssVar('--accent'),
    };
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = col.surface;
    ctx.fillRect(0, 0, W, H);
    const q = this.data;
    if (!q) {
      ctx.fillStyle = col.muted;
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText('No timestamps recorded for this run', PAD_L, AXIS_H + 24);
      return;
    }
    const drawW = W - PAD_L - PAD_R;
    const { start, duration } = g.view;
    const toX = t => PAD_L + ((t - start) / duration) * drawW;
    const ticks = timeTicks(start, duration, drawW).map(t => ({ t, x: toX(t) }))
      .filter(({ x }) => x >= PAD_L && x <= W - PAD_R);
    const B = this.bands();
    const rowH = g.rowH;

    q.sections.forEach((sec, si) => {
      const { y0, h } = B[si];
      if (sec.start !== null && sec.end !== null) {
        const sx0 = Math.max(toX(sec.start), PAD_L), sx1 = Math.min(toX(sec.end), W - PAD_R);
        if (sx1 > sx0) {
          ctx.fillStyle = si % 2 ? col.band2 : col.band;
          ctx.fillRect(sx0, y0, sx1 - sx0, h);
        }
      }
    });

    ctx.strokeStyle = col.border;
    ctx.lineWidth = 1;
    ticks.forEach(({ x }) => {
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, AXIS_H); ctx.lineTo(Math.round(x) + 0.5, H); ctx.stroke();
    });

    const hl = this.highlight;
    const drawInv = (inv, emphasize) => {
      const x0 = toX(inv.start), x1 = toX(inv.end);
      if (x1 < PAD_L || x0 > W - PAD_R) return;
      const y = B[inv.section].y0 + inv.slot * rowH;
      const w = Math.max(x1 - x0, 1);
      const dimmed = (hl !== null && inv.step !== hl) || (g.nodeFilter !== null && inv.node_id !== g.nodeFilter);
      ctx.globalAlpha = dimmed ? 0.13 : 1;
      ctx.fillStyle = col.inv;
      ctx.strokeStyle = col.invEdge;
      ctx.lineWidth = 0.5;
      ctx.beginPath(); ctx.rect(x0, y + 1, w, rowH - 2); ctx.fill(); if (rowH > 3) ctx.stroke();
      inv.phases.forEach((seg, bi) => {
        if (!seg) return;
        const px0 = toX(seg[0]), px1 = toX(seg[1]);
        if (px1 < PAD_L || px0 > W - PAD_R) return;
        ctx.globalAlpha = g.phaseFilter !== null ? (bi === g.phaseFilter ? 1 : 0.07) : (dimmed ? 0.13 : 1);
        ctx.fillStyle = bars[bi].face;
        ctx.strokeStyle = bars[bi].edge;
        ctx.beginPath(); ctx.rect(px0, y + 1, Math.max(px1 - px0, 0.5), rowH - 2); ctx.fill(); if (rowH > 3) ctx.stroke();
      });
      ctx.globalAlpha = 1;
      if (emphasize && rowH >= 3) {
        ctx.strokeStyle = col.hl;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x0 - 0.5, y + 0.5, w + 1, rowH - 1);
      }
    };
    q.invocations.forEach(inv => { if (hl === null || inv.step !== hl) drawInv(inv, false); });
    if (hl !== null) q.invocations.forEach(inv => { if (inv.step === hl) drawInv(inv, true); });

    // Gutter with the section labels
    ctx.fillStyle = col.surface2;
    ctx.fillRect(0, AXIS_H, PAD_L - 2, H - AXIS_H);
    ctx.strokeStyle = col.border;
    ctx.beginPath(); ctx.moveTo(PAD_L - 1.5, AXIS_H); ctx.lineTo(PAD_L - 1.5, H); ctx.stroke();
    ctx.font = '11px ui-monospace, SF Mono, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    q.sections.forEach((sec, si) => {
      const { y0, h } = B[si];
      if (si > 0) {
        ctx.strokeStyle = col.bandLine;
        ctx.beginPath(); ctx.moveTo(0, y0 + 0.5); ctx.lineTo(W, y0 + 0.5); ctx.stroke();
      }
      ctx.fillStyle = col.text;
      ctx.save();
      ctx.beginPath(); ctx.rect(0, y0, PAD_L - 6, h); ctx.clip();
      ctx.fillText(sec.label, 6, y0 + Math.min(h, 3 * MIN_BAND_H) / 2);
      ctx.restore();
    });
    ctx.textBaseline = 'alphabetic';

    // Axis (sticky: drawn at the scroll offset so it stays visible)
    const ay = this.scroller.scrollTop;
    ctx.fillStyle = col.surface2;
    ctx.fillRect(0, ay, W, AXIS_H);
    ctx.strokeStyle = col.border;
    ctx.beginPath(); ctx.moveTo(0, ay + AXIS_H + 0.5); ctx.lineTo(W, ay + AXIS_H + 0.5); ctx.stroke();
    ctx.fillStyle = col.muted;
    ctx.font = '10px ui-monospace, SF Mono, Menlo, monospace';
    ctx.textAlign = 'center';
    ticks.forEach(({ t, x }) => ctx.fillText(fmtTick(t), x, ay + AXIS_H - 8));
  }

  _attach() {
    const c = this.canvas, g = this.group;
    this.scroller.addEventListener('scroll', () => this.draw());
    this.scroller.addEventListener('wheel', e => {
      const absX = Math.abs(e.deltaX), absY = Math.abs(e.deltaY);
      if (e.shiftKey || absX > absY) {
        e.preventDefault();
        g.setRowH(g.rowH * ((absX > absY ? e.deltaX : e.deltaY) > 0 ? 0.833 : 1.2));
      } else if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const ratio = (e.clientX - rect.left - PAD_L) / (this.cssW - PAD_L - PAD_R);
        const pivot = g.view.start + ratio * g.view.duration;
        g.view.duration *= e.deltaY > 0 ? 1.2 : 0.833;
        g.clamp();
        g.view.start = pivot - ratio * g.view.duration;
        g.clamp();
        g.draw();
      }
    }, { passive: false });
    c.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      g.drag = { t: this, startX: e.clientX, startView: g.view.start, moved: false };
    });
    c.addEventListener('mousemove', e => {
      if (g.drag?.moved) { hideTooltip(); return; }
      const inv = this.hit(e);
      const sec = inv ? null : this.sectionAt(e);
      if (inv) { showTooltip(this.invTooltip(inv), e); c.style.cursor = 'pointer'; }
      else if (sec) { showTooltip(sectionTooltip(sec), e); c.style.cursor = 'default'; }
      else { hideTooltip(); c.style.cursor = 'grab'; }
      moveTooltip(e);
    });
    c.addEventListener('mouseleave', hideTooltip);
    c.addEventListener('click', e => {
      if (g.drag?.moved) return;
      const inv = this.hit(e);
      g.onSelect(this.side, inv && inv.step !== this.highlight ? inv.step : null);
    });
    c.addEventListener('dblclick', e => {
      const inv = this.hit(e);
      if (inv) g.zoomTo(inv.start, inv.end);
    });
  }

  _pos(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  hit(e) {
    if (!this.data) return null;
    const { x, y } = this._pos(e);
    if (x < PAD_L) return null;
    const g = this.group;
    const time = g.view.start + ((x - PAD_L) / (this.cssW - PAD_L - PAD_R)) * g.view.duration;
    const B = this.bands();
    const si = B.findIndex(b => y >= b.y0 && y < b.y0 + b.h);
    if (si < 0) return null;
    const slot = Math.floor((y - B[si].y0) / g.rowH);
    // Accept bars narrower than 3px under the cursor
    const tol = 3 / (this.cssW - PAD_L - PAD_R) * g.view.duration;
    return this.data.invocations.find(inv =>
      inv.section === si && inv.slot === slot && time >= inv.start - tol && time <= inv.end + tol) || null;
  }

  sectionAt(e) {
    if (!this.data) return null;
    const { x, y } = this._pos(e);
    if (x >= PAD_L) return null;
    const si = this.bands().findIndex(b => y >= b.y0 && y < b.y0 + b.h);
    return si < 0 ? null : this.data.sections[si];
  }

  invTooltip(inv) {
    const bars = this.group.bars;
    const row = (l, v) => `<tr><td class="k">${l}</td><td>${v}</td></tr>`;
    const idx = inv.group_index !== null ? ` <span class="muted">[${inv.group_index}-${inv.child_index}]</span>` : '';
    let html = `<div class="tt-title">${esc(inv.id)}${idx}<span class="tt-pin">${this.side}</span></div>`;
    html += '<table>';
    html += row('start', fmtMs(inv.start));
    html += row('duration', fmtMs(inv.end - inv.start));
    if (inv.plan) html += row('plan', esc(inv.plan));
    if (inv.on_remote) html += row('execution', 'remote');
    if (inv.node_id != null) html += row('node', inv.node_id);
    if (inv.group !== null) html += row('step', `${inv.group_size} invocation${inv.group_size === 1 ? '' : 's'} <span class="muted">click to select</span>`);
    // The step's note (what it computes), looked up by the dashboard (see stepInfo)
    const step = inv.step && this.stepInfo ? this.stepInfo(inv.step) : null;
    if (step?.label) html += row('produces', esc(step.label));
    (inv.data || []).forEach(([items, size], i) => {
      if (!items && !size) return;
      html += row(`data ${i}`, `${items ? `${items} item${items === 1 ? '' : 's'}` : ''}${items && size ? ', ' : ''}${size ? fmtBytes(size) : ''}`);
    });
    html += '</table>' + noteHtml(step?.note) + '<div class="tt-section">Phases</div><table>';
    inv.phases.forEach((seg, bi) => {
      if (!seg || seg[1] - seg[0] <= 0) return;
      html += `<tr><td><span class="sw" style="background:${bars[bi].face};border-color:${bars[bi].edge}"></span></td>` +
              `<td>${esc(bars[bi].label)}</td><td class="num">${fmtMs(seg[1] - seg[0])}</td></tr>`;
    });
    return html + '</table>';
  }
}

function sectionTooltip(sec) {
  let html = `<div class="tt-title">${esc(sec.label)}</div>`;
  if (sec.start !== null && sec.end !== null) {
    html += `<table><tr><td class="k">start</td><td>${fmtMs(sec.start)}</td></tr>` +
            `<tr><td class="k">duration</td><td>${fmtMs(sec.end - sec.start)}</td></tr></table>`;
  }
  return html;
}

function timeTicks(start, duration, drawW) {
  const n = Math.max(4, Math.floor(drawW / 90));
  const raw = duration / n;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map(s => s * mag).find(s => s >= raw) || raw;
  const ticks = [];
  for (let t = Math.ceil(start / step) * step; t < start + duration; t += step) ticks.push(t);
  return ticks;
}
