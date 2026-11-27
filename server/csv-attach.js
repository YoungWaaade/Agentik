// CSV / TSV attachments: analysed once when uploaded (encoding, separator, rows, columns), kept next to
// the file in <attachment dir>/.csv.json. A file that is not UTF-8 (windows-1252 from Excel FR, UTF-16)
// also gets a UTF-8 copy (.utf8-<name>) for the agent: Claude Code's Read only decodes UTF-8 correctly.
import fs from 'node:fs';
import path from 'node:path';
import { CSV, analyzeCSV, detectEncoding } from '../src/csv.js';

const META = '.csv.json';
export const isCsvName = (name) => CSV.test(String(name || ''));

export function saveCsvMeta(file, buf) {
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  const meta = analyzeCSV(bytes, path.basename(file));
  if (meta.encoding !== 'utf-8') {
    const { bom } = detectEncoding(bytes);
    const utf8 = path.join(path.dirname(file), `.utf8-${path.basename(file)}`);
    fs.writeFileSync(utf8, new TextDecoder(meta.encoding).decode(bytes.subarray(bom)));
    meta.utf8 = utf8;
  }
  fs.writeFileSync(path.join(path.dirname(file), META), JSON.stringify(meta));
  return meta;
}

// The saved analysis of an attachment, or null (not a CSV, or saved before this existed).
export function readCsvMeta(file) {
  if (!isCsvName(file)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(path.dirname(file), META), 'utf8'));
    if (m.utf8 && !fs.existsSync(m.utf8)) delete m.utf8;
    return m;
  } catch { return null; }
}

// What the chat keeps in the message (shown under the preview): no paths but the file's own.
export const publicMeta = (m) => (m ? { rows: m.rows, cols: m.cols, delimiter: m.delimiter, encoding: m.encoding, size: m.size } : undefined);
