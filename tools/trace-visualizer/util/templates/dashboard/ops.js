// What a function application computes, from plume's note above its statement in the composition
// (parsed by the server: {text, stage, kind, ops: [{op, detail}], split}): operator chips for the
// graph and a section for tooltips.

import { esc } from './util.js';

// Operator -> short label and category (the category picks the chip's tint; the label carries the meaning)
const OPS = {
  JOIN: ['join', 'join'],
  AGGREGATE: ['aggregate', 'agg'],
  FILTER: ['filter', 'filter'],
  DYNAMIC_FILTER_BUILD: ['dyn. filter', 'filter'],
  PROJECTION: ['project', 'proj'],
  TOP_N: ['top-n', 'sort'],
  ORDER_BY: ['sort', 'sort'],
  LIMIT: ['limit', 'sort'],
  WINDOW: ['window', 'other'],
  EXPAND: ['expand', 'other'],
};

export const opLabel = op => (OPS[op.op] || [op.op.toLowerCase()])[0];
const opCat = op => (OPS[op.op] || [null, 'other'])[1];

const CHIP = { h: 15, pad: 5, gap: 3, font: 10 };

let measure = null;
function width(text) {
  measure = measure || document.createElement('canvas').getContext('2d');
  measure.font = `${CHIP.font}px ui-monospace, SF Mono, Menlo, monospace`;  // the font of the graph
  return measure.measureText(text).width;
}

/** The headline of a note: what the application is, e.g. "scan item · split 12". */
export function noteKind(note) {
  if (!note) return '';
  return [note.kind, note.split ? `split ${note.split}` : null].filter(Boolean).join(' · ');
}

/** Width of the chip row of a note's operators (0 without operators). */
export function opsWidth(note) {
  if (!note || !note.ops.length) return 0;
  return note.ops.reduce((w, op) => w + Math.ceil(width(opLabel(op))) + 2 * CHIP.pad + CHIP.gap, -CHIP.gap) + 7 * (note.ops.length - 1);
}

/** Draws the operator chips of a note at (x, y) (top left) into an SVG group; returns the row height. */
export function drawOps(svgEl, parent, note, x, y) {
  if (!note || !note.ops.length) return 0;
  let cx = x;
  note.ops.forEach((op, i) => {
    if (i) {  // a thin arrow between the operators: they run in this order on every item
      const a = svgEl('text', { x: cx + 1, y: y + CHIP.h / 2 + 3.5, class: 'op-arrow' }, parent);
      a.textContent = '›';
      cx += 7;
    }
    const label = opLabel(op);
    const w = Math.ceil(width(label)) + 2 * CHIP.pad;
    const g = svgEl('g', { class: `op-chip op-${opCat(op)}`, transform: `translate(${cx},${y})` }, parent);
    svgEl('rect', { width: w, height: CHIP.h, rx: 4 }, g);
    const t = svgEl('text', { x: w / 2, y: CHIP.h / 2 + 3.5, 'text-anchor': 'middle' }, g);
    t.textContent = label;
    cx += w + CHIP.gap;
  });
  return CHIP.h;
}
export const OP_ROW_H = CHIP.h;

/** A tooltip section: what the application computes, operator by operator with its details. */
export function noteHtml(note) {
  if (!note) return '';
  let h = `<div class="tt-section">What it computes${note.stage != null ? ` <span class="muted">plume stage ${note.stage}</span>` : ''}</div>`;
  if (note.kind) h += `<div class="tt-kind">${esc(noteKind(note))}</div>`;
  if (note.ops.length) {
    h += '<table class="tt-ops">' + note.ops.map((op, i) =>
      `<tr><td class="num muted">${i + 1}</td><td><span class="op-tag op-${opCat(op)}">${esc(opLabel(op))}</span></td>` +
      `<td class="mono">${esc(op.detail || '')}</td></tr>`).join('') + '</table>';
  }
  return h;
}
