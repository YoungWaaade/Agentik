import { CSV, CSV_TYPES, CSV_MAX } from './csv.js';

async function req(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

export const api = {
  get: (u) => req('GET', u),
  post: (u, b) => req('POST', u, b || {}),
  put: (u, b) => req('PUT', u, b),
  patch: (u, b) => req('PATCH', u, b),
  del: (u) => req('DELETE', u),
};

export const wsUrl = (p) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${p}`;

export function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}j`;
}

export const STATUS = {
  working: { label: 'En cours', color: 'var(--amber-500)' },
  waiting: { label: 'Attend ton input', color: 'var(--yellow-500)' },
  review: { label: 'À revoir', color: 'var(--green-500)' },
  error: { label: 'Erreur', color: 'var(--red-500)' },
  idle: { label: 'Inactif', color: 'var(--muted-foreground)' },
  done: { label: 'Terminé', color: 'var(--dim)' },
};

// Upload a file to ~/.claude-hub/attachments; returns { path, name, size }.
export async function uploadFile(f) {
  const csv = isCsvFile(f);
  if (csv && f.size > CSV_MAX) throw new Error(`${f.name} fait ${(f.size / 1024 / 1024).toFixed(0)} Mo : un CSV peut faire 50 Mo au plus. Découpe-le ou filtre-le avant de l'envoyer.`);
  if (!csv && f.size > 10 * 1024 * 1024) throw new Error(`${f.name || 'Le fichier'} dépasse 10 Mo`);
  let name = f.name || `image-${Date.now()}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
  // A zip typed as such but without the extension still has to be served and described as a zip.
  if (/^application\/(x-)?zip(-compressed)?$/.test(f.type || '') && !/\.zip$/i.test(name)) name = `${name.replace(/\.[^.]*$/, '') || 'archive'}.zip`;
  // Same for a CSV/TSV typed as such (Excel's application/vnd.ms-excel included) without its extension.
  if (csv && !CSV.test(name)) name = `${name.replace(/\.[^.]*$/, '') || 'tableau'}.${f.type === 'text/tab-separated-values' ? 'tsv' : 'csv'}`;
  const res = await fetch(`/api/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "l'envoi du fichier a échoué");
  return data;
}
// …/attachments/<id>/<name> → the URL serving it.
export const attachmentUrl = (p) => {
  const [id, name] = String(p).split('/').slice(-2);
  return `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(name)}`;
};
// Files the chat accepts: images, CSV/TSV (see isCsvFile), Markdown (type text/markdown, text/x-markdown or empty depending on the
// browser) and zip archives (application/zip, application/x-zip-compressed or empty: then by extension).
export const MARKDOWN = /\.(md|markdown)$/i;
export const ZIP = /\.zip$/i;
const ZIP_TYPES = ['application/zip', 'application/x-zip-compressed'];
export const ATTACH_ACCEPT = 'image/*,.md,.markdown,text/markdown,text/x-markdown,.zip,application/zip,application/x-zip-compressed,.csv,.tsv,text/csv,text/tab-separated-values';
// CSV/TSV: text/csv, text/tab-separated-values, application/vnd.ms-excel (Windows with Excel) or empty,
// then by extension. application/vnd.ms-excel alone is also an .xls: only taken with a .csv/.tsv name.
export const isCsvFile = (f) => {
  const t = f.type || '';
  if (CSV.test(f.name || '')) return !t || t === 'application/octet-stream' || t.startsWith('text/') || CSV_TYPES.includes(t);
  return t === 'text/csv' || t === 'text/tab-separated-values';
};
export const attachableFiles = (list) => [...(list || [])].filter((f) => f.type?.startsWith('image/') || /^text\/(x-)?markdown$/.test(f.type || '') || MARKDOWN.test(f.name || '')
  || ZIP_TYPES.includes(f.type || '') || (ZIP.test(f.name || '') && (!f.type || f.type === 'application/octet-stream' || ZIP_TYPES.includes(f.type)))
  || isCsvFile(f));
