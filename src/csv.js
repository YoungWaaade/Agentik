// CSV / TSV shared by the chat (preview, copy, export) and the server (what the agent is told).
// Pure functions, no DOM, no Node: bytes in, rows out.

export const CSV = /\.(csv|tsv)$/i;
export const CSV_TYPES = ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/tab-separated-values', 'text/x-csv', 'text/comma-separated-values'];
export const CSV_MAX = 50 * 1024 * 1024; // a CSV may be bigger than the other attachments (10 Mo)
export const PREVIEW_BYTES = 1024 * 1024; // the preview only reads the start of the file
export const PREVIEW_ROWS = 50;

export const DELIMITERS = [',', ';', '\t', '|'];
export const delimiterName = (d) => ({ ',': 'virgule', ';': 'point-virgule', '\t': 'tabulation', '|': 'barre verticale' }[d] || d);

// Encoding from the BOM, else UTF-8 if the bytes are valid UTF-8, else windows-1252 (what Excel FR writes,
// a superset of latin-1). `bytes` may be the start of a file: a character cut at the end is not an error.
export function detectEncoding(bytes) {
  const b = bytes;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { encoding: 'utf-8', bom: 3 };
  if (b[0] === 0xff && b[1] === 0xfe) return { encoding: 'utf-16le', bom: 2 };
  if (b[0] === 0xfe && b[1] === 0xff) return { encoding: 'utf-16be', bom: 2 };
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: true });
    return { encoding: 'utf-8', bom: 0 };
  } catch {
    return { encoding: 'windows-1252', bom: 0 };
  }
}

// Bytes → text without the BOM. `partial`: the bytes are only the start of the file.
export function decodeBytes(bytes, { partial = false } = {}) {
  const { encoding, bom } = detectEncoding(bytes);
  const text = new TextDecoder(encoding).decode(bytes.subarray(bom), { stream: partial });
  return { text, encoding, bom: bom > 0 };
}

// Records of `text` split on `delim`, quotes handled (RFC 4180: "" inside quotes, line breaks in quoted
// fields; a quote in the middle of an unquoted field is kept as is). Stops after `maxRows` records.
// `partial`: the text is cut; the last record, possibly incomplete, is dropped unless nothing else came.
// Returns { rows, done } where done = the whole text was read.
export function parseCSV(text, delim = ',', { maxRows = Infinity, partial = false } = {}) {
  const rows = [];
  let row = [], field = '', i = 0, quoted = false, atStart = true;
  const n = text.length;
  const endField = () => { row.push(field); field = ''; atStart = true; };
  const endRow = () => { endField(); rows.push(row); row = []; };
  while (i < n) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && atStart) { quoted = true; atStart = false; i++; continue; }
    if (c === delim) { endField(); i++; continue; }
    if (c === '\n' || c === '\r') {
      endRow();
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      if (rows.length >= maxRows) return { rows, done: i >= n };
      continue;
    }
    field += c; atStart = false; i++;
  }
  // Last record without a final line break.
  if (field !== '' || row.length || quoted) {
    if (partial && rows.length) return { rows, done: false };
    endRow();
  }
  return { rows, done: !partial };
}

// The separator giving the most regular field count over the first records (more than one field).
// A tie goes to the extension's natural one (tab for .tsv), then , ; tab |.
export function detectDelimiter(text, { name = '' } = {}) {
  const sample = text.slice(0, 64 * 1024);
  const prefer = /\.tsv$/i.test(name) ? ['\t', ',', ';', '|'] : DELIMITERS;
  let best = null;
  for (const d of prefer) {
    const { rows } = parseCSV(sample, d, { maxRows: 30, partial: sample.length < text.length });
    const counts = rows.filter((r) => !(r.length === 1 && r[0] === '')).map((r) => r.length);
    if (!counts.length) continue;
    const freq = new Map();
    for (const c of counts) freq.set(c, (freq.get(c) || 0) + 1);
    let mode = 0, hits = 0;
    for (const [c, h] of freq) if (h > hits || (h === hits && c > mode)) { mode = c; hits = h; }
    if (mode < 2) continue;
    const score = hits / counts.length + (counts[0] === mode ? 0.1 : 0);
    if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) < 1e-9 && mode > best.mode)) best = { d, score, mode };
  }
  return best ? best.d : (/\.tsv$/i.test(name) ? '\t' : ',');
}

// Records and columns of a whole file, counted on the bytes (quotes and line breaks are ASCII in UTF-8 and
// windows-1252) so a big file is never decoded. UTF-16 is decoded first. A final empty line is not a record.
export function countRows(bytes, delim) {
  const { encoding, bom } = detectEncoding(bytes);
  if (encoding.startsWith('utf-16')) {
    const text = new TextDecoder(encoding).decode(bytes.subarray(bom));
    return countText(text, delim);
  }
  const D = delim.charCodeAt(0);
  let rows = 0, cols = 0, fields = 1, quoted = false, empty = true, atStart = true;
  for (let i = bom; i < bytes.length; i++) {
    const c = bytes[i];
    if (quoted) { if (c === 0x22) { if (bytes[i + 1] === 0x22) i++; else quoted = false; } continue; }
    if (c === 0x22 && atStart) { quoted = true; atStart = false; empty = false; continue; }
    if (c === D) { fields++; atStart = true; empty = false; continue; }
    if (c === 0x0a || c === 0x0d) {
      if (c === 0x0d && bytes[i + 1] === 0x0a) i++;
      if (!empty) { rows++; if (fields > cols) cols = fields; }
      fields = 1; empty = true; atStart = true; continue;
    }
    atStart = false; empty = false;
  }
  if (!empty) { rows++; if (fields > cols) cols = fields; }
  return { rows, cols };
}
function countText(text, delim) {
  const { rows } = parseCSV(text, delim);
  const kept = rows.filter((r) => !(r.length === 1 && r[0] === ''));
  return { rows: kept.length, cols: kept.reduce((m, r) => Math.max(m, r.length), 0) };
}

// What the server keeps about a CSV attachment (and the agent is told): encoding, separator, size.
export function analyzeCSV(bytes, name = '') {
  const head = bytes.subarray(0, PREVIEW_BYTES);
  const { text, encoding, bom } = decodeBytes(head, { partial: bytes.length > head.length });
  const delimiter = detectDelimiter(text, { name });
  const { rows, cols } = countRows(bytes, delimiter);
  return { encoding, bom, delimiter, rows, cols, size: bytes.length };
}

// The preview of the start of a file: the first records and whether that is the whole file.
export function previewCSV(bytes, { name = '', partial = false, maxRows = PREVIEW_ROWS + 1, delimiter } = {}) {
  const { text, encoding, bom } = decodeBytes(bytes, { partial });
  const delim = delimiter || detectDelimiter(text, { name });
  const { rows, done } = parseCSV(text, delim, { maxRows, partial });
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return { rows, done, encoding, bom, delimiter: delim };
}

// ---- Export ----

// A cell starting like a formula (=, @, or + - followed by something other than a number) would run in
// Excel or Sheets: it is prefixed with a quote, the usual protection, so it stays text.
const FORMULA = /^(?:[=@\t\r]|[+-](?![\d.,\s]*$))/;
const safeCell = (v) => { const s = v == null ? '' : String(v); return FORMULA.test(s) ? `'${s}` : s; };

// CSV text of `rows`: a field is quoted when it holds the separator, a quote, a line break or edge spaces.
export function toCSV(rows, { delimiter = ',', bom = false, eol = '\r\n' } = {}) {
  const quote = (v) => {
    const s = safeCell(v);
    return s.includes(delimiter) || /["\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return (bom ? '\uFEFF' : '') + rows.map((r) => r.map(quote).join(delimiter)).join(eol) + (rows.length ? eol : '');
}

// Tab-separated text for the clipboard: Sheets and Excel paste it into cells. Quotes as in CSV for
// cells holding a tab, a quote or a line break (both understand it).
export function toTSV(rows) {
  const quote = (v) => {
    const s = v == null ? '' : String(v);
    return /[\t"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(quote).join('\t')).join('\n');
}

// Decimal comma locales (fr, de…) open a CSV in Excel with ; as the separator.
export const exportDelimiter = (locale) => {
  try { return new Intl.NumberFormat(locale).format(1.5).includes(',') ? ';' : ','; } catch { return ','; }
};

// "12", "-3,5", "1 234,56 €", "12 %", "$1,234.50", "1e3" → numeric (aligned to the right).
const NUM = /^[-+\u2212]?\s?[$€£]?\s?(\d{1,3}([ \u00a0\u202f.,\u2019']\d{3})+|\d+)([.,]\d+)?(e[-+]?\d+)?\s?(%|€|\$|£|k€|M€|[km])?$/i;
export const isNumeric = (s) => NUM.test(String(s).trim());
// A column is numeric when its non-empty cells all are (and there is at least one).
export function numericColumns(rows) {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  return Array.from({ length: width }, (_, c) => {
    let seen = 0;
    for (const r of rows) {
      const v = String(r[c] ?? '').trim();
      if (!v || v === '-' || v === '—') continue;
      if (!isNumeric(v)) return false;
      seen++;
    }
    return seen > 0;
  });
}

// ---- Markdown tables ----

const SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
// Cells of a table line: outer pipes dropped, \| kept as a pipe, pipes inside `code` not splitting.
export function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '', code = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (c === '`') code = !code;
    if (c === '|' && !code) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}
export const isTableStart = (lines, i) => i + 1 < lines.length && lines[i].includes('|') && SEP.test(lines[i + 1]) && lines[i + 1].includes('-')
  && splitRow(lines[i]).length === splitRow(lines[i + 1]).length;
// { header, align, rows, end } for the table starting at line i (end = first line after it).
export function parseTable(lines, i) {
  const header = splitRow(lines[i]);
  const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
  const rows = [];
  let j = i + 2;
  for (; j < lines.length && lines[j].includes('|') && lines[j].trim(); j++) {
    const r = splitRow(lines[j]);
    while (r.length < header.length) r.push('');
    rows.push(r.slice(0, header.length));
  }
  return { header, align, rows, end: j };
}
// Markdown of a cell as plain text, for copy and export: **x**, *x*, `x`, [label](url) → text.
export const plainCell = (s) => String(s)
  .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
  .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2').replace(/<br\s*\/?>/gi, '\n');
