// The query's SQL text next to the dataflow: syntax highlighted, with line numbers and a copy button.

import { esc } from './util.js';

const KEYWORDS = new Set(`
  select from where group by order having limit offset as on join inner left right full outer cross natural using
  and or not in is null like ilike between exists case when then else end distinct all union intersect except with
  recursive asc desc nulls first last over partition rows range unbounded preceding following current row interval
  cast extract date timestamp time true false insert into values update set delete create table view any some
  filter within lateral top fetch next only window qualify substring position trim leading trailing both
`.trim().split(/\s+/));

const FUNCTIONS = new Set(`
  sum avg min max count stddev stddev_samp stddev_pop variance coalesce nullif round abs floor ceil ceiling
  rank dense_rank row_number ntile lag lead grouping rollup cube upper lower length concat year month day
`.trim().split(/\s+/));

const TOKEN = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*')|("(?:[^"]|"")*")|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][\w$]*)|(\s+)|([^\s\w])/g;

/** The SQL as HTML: one <span class="ln"> per line, tokens wrapped in classes. */
export function highlightSql(sql) {
  const lines = [''];
  const push = (text, cls) => {
    text.split('\n').forEach((part, i) => {
      if (i) lines.push('');
      if (part) lines[lines.length - 1] += cls ? `<span class="${cls}">${esc(part)}</span>` : esc(part);
    });
  };
  for (const m of sql.replace(/\s+$/, '').matchAll(TOKEN)) {
    const [t, comment, str, quoted, num, word, space] = m;
    if (comment) push(t, 'sq-c');
    else if (str) push(t, 'sq-s');
    else if (quoted) push(t, 'sq-i');
    else if (num) push(t, 'sq-n');
    else if (word) {
      const w = word.toLowerCase();
      // A function only when it is called: `sum(`, not a column named `year`
      const called = sql[m.index + t.length] === '(' || /^\s*\(/.test(sql.slice(m.index + t.length, m.index + t.length + 4));
      push(t, KEYWORDS.has(w) ? 'sq-k' : FUNCTIONS.has(w) && called ? 'sq-f' : null);
    } else if (space) push(t, null);
    else push(t, 'sq-p');
  }
  return lines.map(l => `<span class="ln">${l || ' '}</span>`).join('');
}

/**
 * Renders the SQL panel. entries: [{sides: ['a'], chips: html, res}] where res is the /api/sql answer
 * (one entry when A and B have the same text).
 */
export function renderSqlPanel(host, entries, { wrap = false, onWrap = () => {} } = {}) {
  host.classList.toggle('wrap', wrap);
  host.replaceChildren();
  if (!entries.length) {
    host.innerHTML = '<div class="sql-empty muted">No query selected.</div>';
    return;
  }
  entries.forEach(({ chips, res, note }) => {
    const block = document.createElement('div');
    block.className = 'sql-block';
    const head = document.createElement('div');
    head.className = 'sql-head';
    const src = res.source ? res.source.split('/').slice(-3).join('/') : null;
    head.innerHTML = `${chips}<span class="mono">${esc(res.query)}.sql</span>` +
      (res.suite ? `<span class="muted">${esc(res.suite)}</span>` : '') +
      (note ? `<span class="muted">${esc(note)}</span>` : '') + '<span class="grow"></span>';
    if (res.sql != null) {
      head.title = res.source;
      const copy = document.createElement('button');
      copy.className = 'btn sql-copy';
      copy.textContent = 'Copy';
      copy.title = `Copy the SQL (${src})`;
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(res.sql);
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Copy failed';
        }
        setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
      });
      const wrapBtn = document.createElement('button');
      wrapBtn.className = 'btn sql-copy' + (wrap ? ' on' : '');
      wrapBtn.textContent = 'Wrap';
      wrapBtn.title = 'Wrap long lines';
      wrapBtn.setAttribute('aria-pressed', String(wrap));
      wrapBtn.addEventListener('click', () => onWrap(!wrap));
      head.append(wrapBtn, copy);
    }
    block.appendChild(head);
    const body = document.createElement('div');
    if (res.sql != null) {
      body.className = 'sql-code';
      body.innerHTML = `<pre>${highlightSql(res.sql)}</pre>`;
    } else {
      body.className = 'sql-empty';
      body.innerHTML = `No SQL file found for ${esc(res.query)}${res.suite ? ` (suite ${esc(res.suite)})` : ' (suite unknown: no runs/*.json)'}. Searched:` +
        `<ul>${(res.searched || []).map(p => `<li class="mono">${esc(p)}</li>`).join('')}</ul>` +
        'Start the dashboard with <span class="mono">--queries DIR</span> to add a place to look.';
    }
    block.appendChild(body);
    host.appendChild(block);
  });
}
