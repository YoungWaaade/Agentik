// Preview of a CSV/TSV attachment in its message: the first rows in the chat's table, with the file's
// name, size and shape. Only the start of the file is fetched (HTTP Range, 1 Mo) and parsed up to 50
// rows, so a 50 Mo file never weighs on the page; the row and column counts come from the server, which
// analysed the whole file at upload.
import { useEffect, useState } from 'react';
import { LuFileSpreadsheet, LuLoaderCircle, LuTriangleAlert } from 'react-icons/lu';
import { attachmentUrl } from '../api.js';
import { previewCSV, decodeBytes, delimiterName, PREVIEW_BYTES, PREVIEW_ROWS } from '../csv.js';
import DataTable, { downloadBlob, csvFileName } from './DataTable.jsx';

export const fileSize = (n) => (n == null ? '' : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} Mo` : n >= 1024 ? `${Math.round(n / 1024)} Ko` : `${n} o`);
const nf = (n) => Number(n).toLocaleString('fr-FR');
const ENC = { 'utf-8': 'UTF-8', 'windows-1252': 'Windows-1252', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16' };

export default function CsvPreview({ file }) {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let alive = true;
    const ctl = new AbortController();
    (async () => {
      try {
        const res = await fetch(attachmentUrl(file.path), { headers: { Range: `bytes=0-${PREVIEW_BYTES - 1}` }, signal: ctl.signal });
        if (!res.ok) throw new Error(res.status === 404 ? 'fichier introuvable' : `erreur ${res.status}`);
        const total = Number((res.headers.get('Content-Range') || '').split('/')[1]) || file.csv?.size || file.size || null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        await new Promise((r) => setTimeout(r)); // let the page paint first
        const partial = total ? total > bytes.length : res.status === 206;
        const p = previewCSV(bytes, { name: file.name, partial, delimiter: file.csv?.delimiter, maxRows: PREVIEW_ROWS + 1 });
        if (alive) setState({ ...p, total, partial });
      } catch (e) {
        if (alive && e.name !== 'AbortError') setState({ error: e.message });
      }
    })();
    return () => { alive = false; ctl.abort(); };
  }, [file.path]);

  const meta = file.csv || {};
  const size = meta.size ?? state.total ?? file.size;
  const head = (
    <div className="csv-head">
      <span className="csv-icon"><LuFileSpreadsheet size={15} /></span>
      <a className="csv-name" href={attachmentUrl(file.path)} download={file.name} title={`Télécharger ${file.name} (fichier d'origine)`}>{file.name}</a>
      {size != null && <span className="csv-size">{fileSize(size)}</span>}
    </div>
  );
  if (state.loading) return <div className="csv-preview">{head}<div className="csv-status"><LuLoaderCircle size={13} className="spin" /> Lecture du fichier…</div></div>;
  if (state.error) return <div className="csv-preview">{head}<div className="csv-status error"><LuTriangleAlert size={13} /> Aperçu impossible : {state.error}</div></div>;

  const [header = [], ...body] = state.rows;
  const shown = body.slice(0, PREVIEW_ROWS);
  const cut = body.length > PREVIEW_ROWS || !state.done;
  const rows = meta.rows != null ? meta.rows - 1 : null; // without the header
  const cols = meta.cols ?? Math.max(header.length, ...shown.map((r) => r.length));
  const caption = [
    rows != null ? `${nf(rows)} ligne${rows > 1 ? 's' : ''} × ${nf(cols)} colonne${cols > 1 ? 's' : ''}` : `${cut ? 'au moins ' : ''}${nf(body.length)} lignes × ${nf(cols)} colonnes`,
    cut ? `aperçu des ${nf(shown.length)} premières` : null,
    `${delimiterName(state.delimiter)} · ${ENC[state.encoding] || state.encoding}${state.bom ? ' (BOM)' : ''}`,
  ].filter(Boolean).join(' · ');

  // The whole file in UTF-8 with a BOM, same separator: what Excel opens with the right accents.
  const exportAll = async () => {
    const res = await fetch(attachmentUrl(file.path));
    if (!res.ok) throw new Error(String(res.status));
    const { text } = decodeBytes(new Uint8Array(await res.arrayBuffer()));
    downloadBlob(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }), csvFileName(file.name));
  };
  return (
    <div className="csv-preview">
      {head}
      {header.length ? (
        <DataTable header={header} rows={shown} name={file.name} caption={caption} className="dt-csv" onExport={exportAll}
          copyTitle={cut ? `Copier les ${shown.length} lignes affichées (se colle dans Sheets ou Excel)` : undefined} />
      ) : <div className="csv-status">Fichier vide.</div>}
    </div>
  );
}
