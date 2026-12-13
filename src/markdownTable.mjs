/**
 * Markdown tables: turn a text fragment into a table, or build an empty one.
 * Row and cell breaks are chosen by the caller (printable characters and
 * named non-printing signs).
 */

export const TABLE_LIMITS = {
  minRows: 1,
  maxRows: 50,
  minCols: 1,
  maxCols: 30
};

/** Named signs the dialogs offer as checkboxes. */
export const DELIMITER_TOKENS = {
  lf: '\n',
  cr: '\r',
  tab: '\t',
  vt: '\v',
  ff: '\f',
  nbsp: '\u00A0',
  comma: ',',
  semicolon: ';',
  pipe: '|',
  space: ' '
};

const ESCAPES = {
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  f: '\f',
  '\\': '\\'
};

/**
 * Each character of `extra` is its own delimiter.
 * `\n`, `\r`, `\t`, `\v`, `\f`, and `\\` are read as the matching sign.
 * @param {string} extra
 * @returns {string[]}
 */
export function expandExtraDelimiters(extra) {
  const text = String(extra ?? '');
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      out.push(Object.prototype.hasOwnProperty.call(ESCAPES, next) ? ESCAPES[next] : next);
      i += 1;
      continue;
    }
    out.push(text[i]);
  }
  return [...new Set(out)];
}

/**
 * @param {string[]} tokenIds
 * @param {string} extra
 * @returns {string[]}
 */
export function delimitersFromChoice(tokenIds, extra) {
  const chars = [];
  for (const id of tokenIds || []) {
    const sign = DELIMITER_TOKENS[id];
    if (sign) chars.push(sign);
  }
  chars.push(...expandExtraDelimiters(extra));
  return [...new Set(chars)];
}

/**
 * A Windows line ending is one row break whenever CR or LF is selected.
 * @param {string[]} delimiters
 * @returns {string[]}
 */
export function prepareRowDelimiters(delimiters) {
  const list = [...new Set(delimiters || [])];
  if (list.includes('\n') || list.includes('\r')) {
    list.push('\r\n');
  }
  return [...new Set(list)].sort((a, b) => b.length - a.length);
}

/**
 * Row breaks win: a sign that ends a row is not also a cell break.
 * @param {string[]} cellDelimiters
 * @param {string[]} rowDelimiters
 * @returns {string[]}
 */
export function prepareCellDelimiters(cellDelimiters, rowDelimiters) {
  const row = new Set(prepareRowDelimiters(rowDelimiters));
  return [...new Set(cellDelimiters || [])]
    .filter((sign) => sign && !row.has(sign))
    .sort((a, b) => b.length - a.length);
}

function splitByDelimiters(text, delimiters) {
  if (!delimiters.length) return [text];
  const parts = [];
  let buf = '';
  for (let i = 0; i < text.length;) {
    const match = delimiters.find((sign) => text.startsWith(sign, i));
    if (match) {
      parts.push(buf);
      buf = '';
      i += match.length;
      continue;
    }
    buf += text[i];
    i += 1;
  }
  parts.push(buf);
  return parts;
}

function escapeCell(raw) {
  return String(raw)
    .replace(/\r\n|\r|\n/g, '<br>')
    .replace(/\|/g, '\\|')
    .trim();
}

function renderRow(cells) {
  return `| ${cells.join(' | ')} |`;
}

function renderTable(header, body) {
  const separator = header.map(() => '---');
  const lines = [renderRow(header), renderRow(separator), ...body.map(renderRow)];
  return lines.join('\n');
}

/**
 * @param {string} text
 * @param {string[]} rowDelimiters
 * @param {string[]} cellDelimiters
 * @param {{ firstRowIsHeader?: boolean }} [options]
 * @returns {{ ok: true, markdown: string } | { ok: false, error: string }}
 */
export function textToMarkdownTable(text, rowDelimiters, cellDelimiters, options = {}) {
  const rowsBreaks = prepareRowDelimiters(rowDelimiters);
  if (!rowsBreaks.length) {
    return { ok: false, error: 'Укажите, что считать концом строки.' };
  }

  const source = String(text ?? '').replace(/^\uFEFF/, '');
  let lines = splitByDelimiters(source, rowsBreaks);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  while (lines.length && lines[0] === '') lines.shift();
  if (!lines.length) {
    return { ok: false, error: 'Во фрагменте нет текста.' };
  }

  const cellBreaks = prepareCellDelimiters(cellDelimiters, rowDelimiters);
  const grid = lines.map((line) => splitByDelimiters(line, cellBreaks).map(escapeCell));
  const width = Math.max(...grid.map((row) => row.length), 1);
  const padded = grid.map((row) => {
    const cells = row.slice();
    while (cells.length < width) cells.push('');
    return cells;
  });

  if (!padded.some((row) => row.some((cell) => cell !== ''))) {
    return { ok: false, error: 'Во фрагменте нет текста.' };
  }

  const firstRowIsHeader = options.firstRowIsHeader !== false;
  const header = firstRowIsHeader
    ? padded[0]
    : Array.from({ length: width }, (_, index) => `Столбец ${index + 1}`);
  const body = firstRowIsHeader ? padded.slice(1) : padded;
  return { ok: true, markdown: renderTable(header, body) };
}

/**
 * @param {number} rows total rows, including the header
 * @param {number} columns
 * @returns {{ ok: true, markdown: string } | { ok: false, error: string }}
 */
export function blankMarkdownTable(rows, columns) {
  const rowCount = Number.parseInt(rows, 10);
  const columnCount = Number.parseInt(columns, 10);
  if (!Number.isFinite(rowCount) || rowCount < TABLE_LIMITS.minRows || rowCount > TABLE_LIMITS.maxRows) {
    return { ok: false, error: `Число строк: от ${TABLE_LIMITS.minRows} до ${TABLE_LIMITS.maxRows}.` };
  }
  if (!Number.isFinite(columnCount) || columnCount < TABLE_LIMITS.minCols || columnCount > TABLE_LIMITS.maxCols) {
    return { ok: false, error: `Число столбцов: от ${TABLE_LIMITS.minCols} до ${TABLE_LIMITS.maxCols}.` };
  }

  const header = Array.from({ length: columnCount }, (_, index) => `Столбец ${index + 1}`);
  const empty = Array.from({ length: columnCount }, () => ' ');
  const body = Array.from({ length: rowCount - 1 }, () => empty);
  return { ok: true, markdown: renderTable(header, body) };
}

/**
 * Put a block on its own lines, replacing [start, end).
 * @param {string} value
 * @param {number} start
 * @param {number} end
 * @param {string} block
 * @returns {{ value: string, caret: number }}
 */
export function placeMarkdownBlock(value, start, end, block) {
  const source = String(value ?? '');
  const from = Math.max(0, Math.min(start, end));
  const to = Math.max(0, Math.max(start, end));
  const before = source.slice(0, from);
  const after = source.slice(to);
  const body = String(block ?? '').replace(/\n+$/, '');
  const prefix = before.length && !before.endsWith('\n') ? '\n' : '';
  const inserted = `${prefix}${body}\n`;
  return {
    value: `${before}${inserted}${after}`,
    caret: before.length + inserted.length
  };
}
