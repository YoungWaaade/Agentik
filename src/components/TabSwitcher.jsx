import { useEffect, useRef, useState } from 'react';
import { LuChevronDown, LuSearch } from 'react-icons/lu';

// Case- and accent-insensitive, like the tab search of Chrome or VS Code.
export const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const filterTabs = (items, q) => {
  const f = fold(q).trim();
  return f ? items.filter((it) => fold(it.title).includes(f)) : items;
};

// Keeps the active tab inside the visible part of a scrolling tab bar.
export function useRevealActive(scrollRef, key) {
  useEffect(() => {
    const sc = scrollRef.current;
    const tab = sc?.querySelector('.tab.active');
    if (!tab) return;
    const cell = tab.closest('.tab-cell') || tab;
    const left = cell.offsetLeft - sc.offsetLeft;
    const right = left + cell.offsetWidth;
    if (left < sc.scrollLeft) sc.scrollLeft = left;
    else if (right > sc.scrollLeft + sc.clientWidth) sc.scrollLeft = right - sc.clientWidth;
  }, [scrollRef, key]);
}

// « ▾ » at the end of the tab bar: every open tab, with a search field. ↑/↓ + Entrée opens, Échap closes.
export default function TabSwitcher({ items, active, onPick }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const listRef = useRef(null);
  const shown = filterTabs(items, q);

  const show = () => {
    setQ('');
    setSel(Math.max(0, items.findIndex((it) => it.id === active)));
    setOpen(true);
  };
  const anchor = useRef(null);
  // Outside click closes. Own listener (not Dropdown's deferred one): it lives exactly as long as the menu.
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (!anchor.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  const pick = (it) => { if (!it) return; setOpen(false); onPick(it.id); };

  useEffect(() => { listRef.current?.querySelector('.tab-switcher-item.selected')?.scrollIntoView({ block: 'nearest' }); }, [sel, open]);

  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => (shown.length ? (s + 1) % shown.length : 0)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => (shown.length ? (s - 1 + shown.length) % shown.length : 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
  };

  return (
    <span className="menu-anchor tab-switcher" ref={anchor}>
      <button className={`tab-switcher-btn ${open ? 'open' : ''}`} title="Tous les onglets" aria-label="Tous les onglets" aria-expanded={open} onClick={() => (open ? setOpen(false) : show())}>
        <LuChevronDown size={14} />
      </button>
      {open && (
        <div className="popover tab-switcher-menu">
          <label className="tab-switcher-search">
            <LuSearch size={13} />
            <input autoFocus value={q} placeholder="Rechercher un onglet" onChange={(e) => { setQ(e.target.value); setSel(0); }} onKeyDown={onKey} />
          </label>
          <div className="tab-switcher-list" ref={listRef} role="listbox">
            {shown.map((it, i) => (
              <button key={it.id} role="option" aria-selected={it.id === active}
                className={`popover-item tab-switcher-item ${i === sel ? 'selected' : ''} ${it.id === active ? 'current' : ''}`}
                onMouseMove={() => i !== sel && setSel(i)} onClick={() => pick(it)} title={it.title}>
                {it.icon}<span className="flex-1 fade-r">{it.title}</span>
              </button>
            ))}
            {!shown.length && <div className="tab-switcher-empty">Aucun onglet</div>}
          </div>
        </div>
      )}
    </span>
  );
}
