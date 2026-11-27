// One table component for the chat: Markdown tables of the replies and the preview of a CSV attachment.
// Horizontal scroll, header kept on top when it scrolls, light zebra, the given column alignment (numbers
// to the right otherwise), and two buttons: Copy (tab-separated, pastes into Sheets/Excel cells) and
// Export CSV (download, UTF-8 with BOM so Excel reads the accents).
import { useEffect, useMemo, useRef, useState } from 'react';
import { LuCheck, LuCopy, LuDownload } from 'react-icons/lu';
import { toCSV, toTSV, exportDelimiter, numericColumns } from '../csv.js';

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not allowed: old way */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const csvFileName = (base) => `${String(base || 'tableau').replace(/\.(csv|tsv)$/i, '').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'tableau'}.csv`;

// header: cells of the first row; rows: the others; plain(cell) → the text copied/exported;
// render(cell) → what is shown. onExport replaces the default export (a CSV preview exports the whole file).
export default function DataTable({ header, rows, align = [], render = (v) => v, plain = (v) => v, name = 'tableau', caption, onExport, copyTitle, className = '' }) {
  const plainRows = useMemo(() => [header, ...rows].map((r) => r.map((c) => plain(c ?? ''))), [header, rows, plain]);
  const numeric = useMemo(() => numericColumns(plainRows.slice(1)), [plainRows]);
  const [done, setDone] = useState(null); // 'copy' | 'export' | 'copy-error' just happened
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = (v) => { setDone(v); clearTimeout(timer.current); timer.current = setTimeout(() => setDone(null), 1600); };
  const alignOf = (c) => align[c] || (numeric[c] ? 'right' : undefined);

  const copy = async () => flash((await copyText(toTSV(plainRows))) ? 'copy' : 'copy-error');
  const exportCsv = async () => {
    try {
      if (onExport) await onExport();
      else downloadBlob(new Blob([toCSV(plainRows, { delimiter: exportDelimiter(navigator.language), bom: true })], { type: 'text/csv;charset=utf-8' }), csvFileName(name));
      flash('export');
    } catch { flash('export-error'); }
  };
  const width = Math.max(header.length, ...rows.map((r) => r.length));
  const cells = (r) => Array.from({ length: width }, (_, c) => r[c] ?? '');

  return (
    <div className={`dt ${className}`}>
      <div className="dt-scroll" tabIndex={0}>
        <table className="dt-table">
          <thead>
            <tr>{cells(header).map((h, c) => <th key={c} style={{ textAlign: alignOf(c) }} className={numeric[c] ? 'num' : undefined}>{render(h)}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>{cells(r).map((v, c) => <td key={c} style={{ textAlign: alignOf(c) }} className={numeric[c] ? 'num' : undefined}>{render(v)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dt-bar">
        {caption && <span className="dt-caption">{caption}</span>}
        <span className="flex-1" />
        <button type="button" className="dt-btn" onClick={copy} title={copyTitle || 'Copier le tableau (se colle dans Sheets ou Excel)'}>
          {done === 'copy' ? <LuCheck size={12} /> : <LuCopy size={12} />} {done === 'copy' ? 'Copié' : done === 'copy-error' ? 'Copie impossible' : 'Copier'}
        </button>
        <button type="button" className="dt-btn" onClick={exportCsv} title="Télécharger en CSV (UTF-8, s'ouvre dans Excel)">
          {done === 'export' ? <LuCheck size={12} /> : <LuDownload size={12} />} {done === 'export-error' ? 'Export impossible' : 'Exporter CSV'}
        </button>
      </div>
    </div>
  );
}
