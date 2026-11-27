import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CSV/TSV in the chat: parsing (separators, quotes, BOM, windows-1252), counting, export, Markdown tables,
// the shared attachment filter and what the agent is told.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentik-csv-'));
process.env.HOME = path.join(tmp, 'home');
process.env.CLAUDE_HUB_DIR = path.join(tmp, '.claude-hub');
process.env.SUPERSEPT_AGENTS_DIR = path.join(tmp, 'agents');
fs.mkdirSync(process.env.HOME, { recursive: true });

const csv = await import('../src/csv.js');
const { attachableFiles, ATTACH_ACCEPT, isCsvFile } = await import('../src/api.js');
const { saveCsvMeta, readCsvMeta } = await import('../server/csv-attach.js');
const chat = await import('../server/chat.js');

const enc = (s) => new TextEncoder().encode(s);
// windows-1252 bytes of a string made of latin-1 characters (plus € = 0x80).
const cp1252 = (s) => Uint8Array.from([...s].map((c) => (c === '€' ? 0x80 : c.charCodeAt(0))));

test('separator detection: , ; tab | and the decimal comma of French files', () => {
  assert.equal(csv.detectDelimiter('a,b,c\n1,2,3\n4,5,6'), ',');
  assert.equal(csv.detectDelimiter('nom;prix;qté\nPomme;1,5;3\nPoire;2,25;10'), ';');
  assert.equal(csv.detectDelimiter('a\tb\n1\t2\n'), '\t');
  assert.equal(csv.detectDelimiter('a|b|c\n1|2|3'), '|');
  // Commas inside quoted fields do not make it a comma file.
  assert.equal(csv.detectDelimiter('"Dupont, Jean";42\n"Martin, Léa";7\n'), ';');
  // One column: falls back to , (or tab for .tsv).
  assert.equal(csv.detectDelimiter('seul\nune\ncolonne'), ',');
  assert.equal(csv.detectDelimiter('seul\nune', { name: 'x.tsv' }), '\t');
});

test('quotes: doubled quotes, separators and line breaks inside quoted fields, CRLF', () => {
  const { rows, done } = csv.parseCSV('id,texte,n\r\n1,"Il a dit ""oui""",2\r\n2,"ligne 1\nligne 2, suite",3\r\n3,,\r\n', ',');
  assert.ok(done);
  assert.deepEqual(rows, [['id', 'texte', 'n'], ['1', 'Il a dit "oui"', '2'], ['2', 'ligne 1\nligne 2, suite', '3'], ['3', '', '']]);
  // A quote in the middle of an unquoted field is kept as it is; no final line break is fine.
  assert.deepEqual(csv.parseCSV('a,5"10\nb,c', ',').rows, [['a', '5"10'], ['b', 'c']]);
  // maxRows stops early.
  const r = csv.parseCSV('a\nb\nc\nd\n', ',', { maxRows: 2 });
  assert.deepEqual(r.rows, [['a'], ['b']]);
  assert.equal(r.done, false);
  // A cut text drops its incomplete last record.
  assert.deepEqual(csv.parseCSV('a,b\n1,"en cou', ',', { partial: true }).rows, [['a', 'b']]);
});

test('encoding: UTF-8 with and without BOM, windows-1252 (Excel FR), UTF-16 with BOM', () => {
  const s = 'prénom;ville\nÉlodie;Besançon\n';
  const plain = csv.decodeBytes(enc(s));
  assert.equal(plain.encoding, 'utf-8'); assert.equal(plain.bom, false); assert.equal(plain.text, s);
  const bom = csv.decodeBytes(Uint8Array.from([0xef, 0xbb, 0xbf, ...enc(s)]));
  assert.equal(bom.encoding, 'utf-8'); assert.equal(bom.bom, true); assert.equal(bom.text, s);
  const latin = csv.decodeBytes(cp1252('prénom;prix\nÉlodie;12 €\n'));
  assert.equal(latin.encoding, 'windows-1252');
  assert.equal(latin.text, 'prénom;prix\nÉlodie;12 €\n');
  const u16 = new Uint8Array(2 + s.length * 2); u16[0] = 0xff; u16[1] = 0xfe;
  for (let i = 0; i < s.length; i++) { u16[2 + i * 2] = s.charCodeAt(i) & 0xff; u16[3 + i * 2] = s.charCodeAt(i) >> 8; }
  assert.equal(csv.decodeBytes(u16).text, s);
  // A multi-byte character cut at the end of a preview is not taken for windows-1252.
  const cut = enc('a;é').subarray(0, 3);
  assert.equal(csv.detectEncoding(cut).encoding, 'utf-8');
});

test('preview of a windows-1252 ;-file and counting on the bytes', () => {
  const bytes = cp1252('Nom;Montant;Note\r\n"Café de la gare";1 234,50;"dit ""ok""\r\nsur 2 lignes"\r\nHôtel;12,5;\r\n');
  const p = csv.previewCSV(bytes, { name: 'export.csv' });
  assert.equal(p.delimiter, ';');
  assert.equal(p.encoding, 'windows-1252');
  assert.deepEqual(p.rows, [['Nom', 'Montant', 'Note'], ['Café de la gare', '1 234,50', 'dit "ok"\r\nsur 2 lignes'], ['Hôtel', '12,5', '']]);
  assert.deepEqual(csv.countRows(bytes, ';'), { rows: 3, cols: 3 });
  const a = csv.analyzeCSV(bytes, 'export.csv');
  assert.deepEqual({ ...a }, { encoding: 'windows-1252', bom: false, delimiter: ';', rows: 3, cols: 3, size: bytes.length });
  // Blank final lines are not records; the BOM is skipped.
  assert.deepEqual(csv.countRows(Uint8Array.from([0xef, 0xbb, 0xbf, ...enc('a,b\n1,2\n\n')]), ','), { rows: 2, cols: 2 });
});

test('a big file: the preview reads the start only, the count reads it all', () => {
  const line = 'id;libellé;montant\n';
  let s = line;
  for (let i = 1; i <= 200000; i++) s += `${i};"article ${i}";${i},50\n`;
  const bytes = enc(s);
  assert.ok(bytes.length > 4 * 1024 * 1024);
  const t = Date.now();
  const p = csv.previewCSV(bytes.subarray(0, csv.PREVIEW_BYTES), { partial: true });
  assert.equal(p.rows.length, csv.PREVIEW_ROWS + 1);
  assert.equal(p.done, false);
  assert.deepEqual(csv.countRows(bytes, ';'), { rows: 200001, cols: 3 });
  assert.ok(Date.now() - t < 2000, 'fast enough');
});

test('CSV export: quoting, formulas neutralised, BOM; TSV for the clipboard', () => {
  const rows = [['nom', 'note', 'n'], ['Dupont, Jean', 'il a dit "oui"', '-3,5'], ['a\nb', ' x', '=SOMME(A1:A2)'], ['@cmd', '+33 6', '-x']];
  const out = csv.toCSV(rows, { delimiter: ',', bom: true });
  assert.ok(out.startsWith('\uFEFF'));
  assert.equal(out.slice(1), 'nom,note,n\r\n"Dupont, Jean","il a dit ""oui""","-3,5"\r\n"a\nb"," x",\'=SOMME(A1:A2)\r\n\'@cmd,+33 6,\'-x\r\n');
  // Read back, it gives the same cells (formulas apart).
  const back = csv.parseCSV(out.slice(1), ',').rows;
  assert.deepEqual(back[1], rows[1]);
  assert.deepEqual(back[2].slice(0, 2), rows[2].slice(0, 2));
  // ; separator: commas no longer need quotes.
  assert.equal(csv.toCSV([['1,5', 'a;b']], { delimiter: ';' }), '1,5;"a;b"\r\n');
  assert.equal(csv.toTSV([['a', 'b\tc'], ['d "e"', 'f\ng']]), 'a\t"b\tc"\n"d ""e"""\t"f\ng"');
  assert.equal(csv.exportDelimiter('fr-FR'), ';');
  assert.equal(csv.exportDelimiter('en-US'), ',');
});

test('numbers: French and English formats are numeric, text is not', () => {
  for (const v of ['12', '-3,5', '1 234,56 €', '1 234', '12 %', '$1,234.50', '0.5', '−7', '3k€']) assert.ok(csv.isNumeric(v), v);
  for (const v of ['abc', '12 pommes', '2024-01-05', 'v1.2.3', '']) assert.ok(!csv.isNumeric(v), v);
  assert.deepEqual(csv.numericColumns([['a', '1'], ['b', ''], ['c', '2,5']]), [false, true]);
});

test('Markdown tables: alignment, escaped pipes, pipes in code, short rows', () => {
  const lines = ['Voici :', '| Nom | Prix | Code |', '|:---|---:|:-:|', '| A \\| B | 12,5 | `x|y` |', '| C |', '', 'fin'];
  assert.ok(!csv.isTableStart(lines, 0));
  assert.ok(csv.isTableStart(lines, 1));
  const t = csv.parseTable(lines, 1);
  assert.deepEqual(t.header, ['Nom', 'Prix', 'Code']);
  assert.deepEqual(t.align, ['left', 'right', 'center']);
  assert.deepEqual(t.rows, [['A | B', '12,5', '`x|y`'], ['C', '', '']]);
  assert.equal(t.end, 5);
  assert.equal(csv.plainCell('**gras** et [lien](https://x.fr) `code`'), 'gras et lien code');
  // A line with pipes but no |---| line is not a table.
  assert.ok(!csv.isTableStart(['a | b', 'c | d'], 0));
});

test('the shared filter takes CSV/TSV by type, or by extension when the type is empty', () => {
  const f = (name, type) => ({ name, type });
  const kept = attachableFiles([
    f('a.csv', 'text/csv'), f('b.csv', 'application/vnd.ms-excel'), f('c.csv', ''), f('d.tsv', 'text/tab-separated-values'), f('e.TSV', ''),
    f('noext', 'text/csv'), f('f.xls', 'application/vnd.ms-excel'), f('g.csv', 'application/pdf'), f('h.xlsx', ''),
  ]).map((x) => x.name);
  assert.deepEqual(kept, ['a.csv', 'b.csv', 'c.csv', 'd.tsv', 'e.TSV', 'noext']);
  assert.ok(isCsvFile(f('x.csv', 'text/plain')));
  for (const t of ['.csv', '.tsv', 'text/csv', 'text/tab-separated-values']) assert.ok(ATTACH_ACCEPT.split(',').includes(t), t);
});

test('the agent is told the shape, reads the UTF-8 copy of a windows-1252 file, and big files in pieces', () => {
  const dir = path.join(process.env.CLAUDE_HUB_DIR, 'attachments', 'csv1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'ventes.csv');
  const buf = Buffer.from(cp1252('Région;CA\r\nÎle-de-France;1 200\r\nBretagne;800\r\n'));
  fs.writeFileSync(file, buf);
  const meta = saveCsvMeta(file, buf);
  assert.equal(meta.encoding, 'windows-1252');
  assert.equal(fs.readFileSync(meta.utf8, 'utf8'), 'Région;CA\r\nÎle-de-France;1 200\r\nBretagne;800\r\n');
  assert.deepEqual(readCsvMeta(file), meta);
  const note = chat.attachmentNote([{ path: file, name: 'ventes.csv', csv: meta }]);
  assert.match(note, /Fichier CSV joint : .*ventes\.csv/);
  assert.match(note, /point-virgule/);
  assert.match(note, /windows-1252/);
  assert.match(note, /3 lignes en comptant l'en-tête, 2 colonnes/);
  assert.ok(note.includes(meta.utf8));
  assert.doesNotMatch(note, /par morceaux/);

  const big = path.join(dir, 'gros.csv');
  const bigBuf = Buffer.from('a,b\n' + '1,2\n'.repeat(100000));
  fs.writeFileSync(big, bigBuf);
  const m2 = saveCsvMeta(big, bigBuf);
  assert.equal(m2.utf8, undefined);
  const note2 = chat.attachmentNote([{ path: big, name: 'gros.csv', csv: m2 }, { path: '/x/y.png', name: 'y.png' }]);
  assert.match(note2, /virgule/);
  assert.match(note2, /par morceaux/);
  assert.match(note2, /100\s001 lignes/);
  assert.match(note2, /Fichiers joints, lis-les avec l'outil Read : \/x\/y\.png/);
});
