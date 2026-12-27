// Formatting and small DOM helpers shared by the dashboard modules.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function sig(v, digits = 3) {
  if (v === 0) return '0';
  const d = Math.max(0, digits - 1 - Math.floor(Math.log10(Math.abs(v))));
  return v.toFixed(Math.min(d, 2));
}

export function fmtBytes(b) {
  if (b == null) return '–';
  if (b < 1024) return `${Math.round(b)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < units.length - 1);
  return `${sig(b)} ${units[i]}`;
}

export function fmtNum(n) {
  if (n == null) return '–';
  return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

export function fmtMs(ms) {
  if (ms == null) return '–';
  if (ms < 1) return `${Math.round(ms * 1000)} µs`;
  if (ms < 1000) return `${sig(ms)} ms`;
  return `${sig(ms / 1000)} s`;
}

/** Axis labels: compact, no unit switching inside one axis beyond s/ms. */
export function fmtTick(ms) {
  if (ms >= 10000) return (ms / 1000).toFixed(1) + 's';
  if (ms >= 1000) return (ms / 1000).toFixed(2) + 's';
  return (Math.round(ms * 100) / 100) + 'ms';
}

/** mean, followed by the min–max range over runs if it varies. */
export function fmtStat(st, f, plain = false) {
  if (!st) return '–';
  const main = f(st.mean);
  if (st.n > 1 && st.min !== st.max) {
    return plain ? `${main} (${f(st.min)}–${f(st.max)})` : `${main}<span class="rng">${f(st.min)}–${f(st.max)}</span>`;
  }
  return main;
}

export function fmtRange(r, f) {
  if (!r) return '–';
  return r[0] === r[1] ? f(r[0]) : `${f(r[0])} – ${f(r[1])} <span class="rng">Δ ${f(r[1] - r[0])}</span>`;
}

/**
 * Relative change from a to b as HTML. `lowerIsBetter` colors the change (with an arrow, so the
 * direction never depends on color alone); null leaves it neutral.
 */
export function fmtDelta(a, b, lowerIsBetter = true) {
  if (a == null || b == null) return '<span class="muted">–</span>';
  if (a === b) return '<span class="muted">=</span>';
  if (a === 0) return `<span class="delta">new</span>`;
  const pct = (b - a) / a * 100;
  const txt = `${pct > 0 ? '+' : ''}${Math.abs(pct) >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%`;
  const arrow = pct > 0 ? '▲' : '▼';
  if (lowerIsBetter === null || Math.abs(pct) < 1) return `<span class="delta">${arrow} ${txt}</span>`;
  const good = lowerIsBetter ? pct < 0 : pct > 0;
  return `<span class="delta ${good ? 'good' : 'bad'}">${arrow} ${txt}</span>`;
}

export function median(values) {
  const v = values.filter(x => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
}

export function mean(values) {
  const v = values.filter(x => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c);
  return el;
}

export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// ── Shared tooltip ───────────────────────────────────────────────────────────

const tooltip = () => document.getElementById('tooltip');
let pinned = false;

export function showTooltip(html, ev) {
  if (pinned) return;
  const t = tooltip();
  t.innerHTML = html;
  t.style.display = 'block';
  moveTooltip(ev);
}

export function moveTooltip(ev) {
  const t = tooltip();
  if (pinned || !ev || t.style.display !== 'block') return;
  const pad = 14, r = t.getBoundingClientRect();
  let x = ev.clientX + pad, y = ev.clientY + pad;
  if (x + r.width > window.innerWidth - 8) x = Math.max(8, ev.clientX - r.width - pad);
  if (y + r.height > window.innerHeight - 8) y = Math.max(8, window.innerHeight - r.height - 8);
  t.style.left = `${x}px`;
  t.style.top = `${y}px`;
}

export function hideTooltip() {
  if (pinned) return;
  tooltip().style.display = 'none';
}

export function pinTooltip(html, ev) {
  pinned = false;
  showTooltip(html, ev);
  pinned = true;
  tooltip().classList.add('pinned');
}

export function unpinTooltip() {
  pinned = false;
  tooltip().classList.remove('pinned');
  tooltip().style.display = 'none';
}

export function isPinned() { return pinned; }
