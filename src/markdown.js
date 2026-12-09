// Block structure of the chat's Markdown (pure, no React; rendered by Markdown in AgentChat.jsx).
// Blocks: para {lines}, heading {level, text}, quote {children}, list {ordered, start, items: [{children}]},
// code {lang, text}, hr, table {header, align, rows}. Inline formatting (bold, links…) is left in the text.
import { isTableStart, parseTable } from './csv.js';

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+•]|(\d{1,9})[.)])\s+(.*)$/;
const blank = (l) => !l.trim();
const indentOf = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;
// Remove up to n columns of leading spaces.
const dedent = (l, n) => { let i = 0; while (i < n && (l[i] === ' ' || l[i] === '\t')) i++; return l.slice(i); };

// A line that starts a block other than a paragraph (so it ends the paragraph above).
const startsBlock = (lines, i) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || HR.test(lines[i]) || QUOTE.test(lines[i])
  || ITEM.test(lines[i]) || isTableStart(lines, i);

export function parseBlocks(text, depth = 0) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }

    let m = FENCE.exec(line);
    if (m) {
      const close = new RegExp(`^\\s{0,3}${m[1][0] === '`' ? '`' : '~'}{${m[1].length},}\\s*$`);
      const body = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      i++; // closing fence (or end of text when it was never closed)
      out.push({ type: 'code', lang: m[2] || '', text: body.join('\n') });
      continue;
    }
    if ((m = HEADING.exec(line))) { out.push({ type: 'heading', level: m[1].length, text: m[2] }); i++; continue; }
    if (HR.test(line)) { out.push({ type: 'hr' }); i++; continue; }
    if (isTableStart(lines, i)) { const t = parseTable(lines, i); out.push({ type: 'table', header: t.header, align: t.align, rows: t.rows }); i = t.end; continue; }

    if (QUOTE.test(line)) {
      // Quoted lines, plus "lazy" lines that continue a quoted paragraph without the ">".
      const body = [];
      while (i < lines.length && (QUOTE.test(lines[i]) || (!blank(lines[i]) && body.length && !blank(body[body.length - 1]) && !startsBlock(lines, i)))) {
        body.push(lines[i].replace(QUOTE, ''));
        i++;
      }
      out.push({ type: 'quote', children: depth > 20 ? [{ type: 'para', lines: body }] : parseBlocks(body.join('\n'), depth + 1) });
      continue;
    }

    if ((m = ITEM.exec(line))) {
      const base = indentOf(line), ordered = !!m[3];
      const list = { type: 'list', ordered, start: ordered ? Number(m[3]) : 1, items: [] };
      while (i < lines.length) {
        const im = ITEM.exec(lines[i]);
        if (!im || indentOf(lines[i]) !== base || !!im[3] !== ordered) break;
        const content = base + im[2].length + 1; // column where the item's text starts
        const body = [im[4]];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (blank(l)) {
            // A blank line stays in the list when the list (or this item) goes on after it.
            let j = i; while (j < lines.length && blank(lines[j])) j++;
            if (j < lines.length && (indentOf(lines[j]) >= content || (ITEM.test(lines[j]) && indentOf(lines[j]) === base))) { body.push(''); i++; continue; }
            break;
          }
          const ind = indentOf(l);
          if (ind >= content || (ITEM.test(l) && ind > base)) { body.push(dedent(l, Math.min(ind, content))); i++; continue; }
          if (ITEM.test(l) || startsBlock(lines, i)) break;
          body.push(l.trim()); i++; // lazy continuation of the item's paragraph
        }
        while (body.length && blank(body[body.length - 1])) body.pop();
        list.items.push({ children: depth > 20 ? [{ type: 'para', lines: body }] : parseBlocks(body.join('\n'), depth + 1) });
        while (i < lines.length && blank(lines[i]) && i + 1 < lines.length && ITEM.test(lines[i + 1]) && indentOf(lines[i + 1]) === base) i++;
      }
      out.push(list);
      continue;
    }

    const para = [];
    while (i < lines.length && !blank(lines[i]) && (para.length === 0 || !startsBlock(lines, i))) { para.push(lines[i].trim()); i++; }
    out.push({ type: 'para', lines: para });
  }
  return out;
}
