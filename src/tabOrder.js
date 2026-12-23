// Tabs the user can drag to put side by side.
// Agent chat conversations: the order lives in localStorage (agentik-tab-order:<agent>, shared by the windows).
// It keeps the closed ones too, so a conversation reopened (⌘⇧T, History) comes back at its place; the ones it
// does not know yet (new conversations) go at the end, by number.
import { useEffect, useRef, useState } from 'react';

const orderKey = (agent) => `agentik-tab-order:${agent}`;
export function readOrder(agent) {
  try { const v = JSON.parse(localStorage.getItem(orderKey(agent))); return Array.isArray(v) ? v : []; } catch { return []; }
}

// `items` sorted by `order` (array of ids), unknown ones after, in their given order.
export function sortByOrder(items, order, idOf) {
  const pos = new Map(order.map((id, i) => [id, i]));
  return items
    .map((it, i) => ({ it, i, p: pos.has(idOf(it)) ? pos.get(idOf(it)) : Infinity }))
    .sort((a, b) => a.p - b.p || a.i - b.i)
    .map((x) => x.it);
}

// `ids` with `id` moved just before (or after) `target`.
export function moveId(ids, id, target, after = false) {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return ids;
  const rest = ids.filter((x) => x !== id);
  const i = rest.indexOf(target) + (after ? 1 : 0);
  return [...rest.slice(0, i), id, ...rest.slice(i)];
}

// Saves the conversation order after a drag: the saved order (ids that still exist), plus the open tabs it did not
// know, then the open slots refilled in the dragged order. Closed conversations keep their slot.
export function mergeOrder(saved, orderedOpen, allIds) {
  const known = new Set(allIds);
  const open = new Set(orderedOpen);
  const out = saved.filter((id) => known.has(id));
  for (const id of orderedOpen) if (!out.includes(id)) out.push(id);
  let j = 0;
  return out.map((id) => (open.has(id) ? orderedOpen[j++] : id));
}
export function saveOrder(agent, orderedOpen, allIds) {
  localStorage.setItem(orderKey(agent), JSON.stringify(mergeOrder(readOrder(agent), orderedOpen, allIds)));
  dispatchEvent(new CustomEvent('agentik:tab-order', { detail: { agent } }));
}

export function useConvOrder(agent) {
  const [order, setOrder] = useState(() => readOrder(agent));
  useEffect(() => {
    setOrder(readOrder(agent));
    const reload = (e) => { if (!e.detail || e.detail.agent === agent) setOrder(readOrder(agent)); };
    const storage = (e) => { if (e.key === orderKey(agent)) setOrder(readOrder(agent)); };
    addEventListener('agentik:tab-order', reload);
    addEventListener('storage', storage);
    return () => { removeEventListener('agentik:tab-order', reload); removeEventListener('storage', storage); };
  }, [agent]);
  return order;
}

// Drag and drop between the cells of a tab bar (HTML5 drag events, so the shrinking tabs and the scrolling bar
// both work). Returns the props of a cell and a class for the drop marker. Near the edges of the scrolling bar
// the bar scrolls by itself, to reach the hidden tabs.
export function useTabDrag({ onMove, scrollRef }) {
  const [drag, setDrag] = useState(null); // { id, over, after }
  const dragRef = useRef(null);
  dragRef.current = drag;
  const cellProps = (id, { disabled = false } = {}) => ({
    draggable: !disabled,
    onDragStart: (e) => {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/x-agentik-tab', String(id)); } catch {}
      setDrag({ id, over: null, after: false });
    },
    onDragOver: (e) => {
      const d = dragRef.current;
      if (!d) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const r = e.currentTarget.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      if (d.over !== id || d.after !== after) setDrag({ ...d, over: id, after });
      const sc = scrollRef?.current;
      if (sc) {
        const b = sc.getBoundingClientRect();
        if (e.clientX < b.left + 40) sc.scrollLeft -= 12;
        else if (e.clientX > b.right - 40) sc.scrollLeft += 12;
      }
    },
    onDrop: (e) => {
      const d = dragRef.current;
      if (!d) return;
      e.preventDefault();
      if (d.over != null && d.over !== d.id) onMove(d.id, d.over, d.after);
      setDrag(null);
    },
    onDragEnd: () => setDrag(null),
  });
  const cellClass = (id) => (!drag ? '' : drag.id === id ? ' dragging' : drag.over === id && drag.over !== drag.id ? (drag.after ? ' drop-after' : ' drop-before') : '');
  return { cellProps, cellClass, dragging: !!drag };
}
