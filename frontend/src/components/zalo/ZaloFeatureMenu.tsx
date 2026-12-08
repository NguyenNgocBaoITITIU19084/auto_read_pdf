import React, { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';

export interface FeatureItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  /** Tile colour, as in Zalo's "Tính năng" sheet. */
  color: string;
  onPick: () => void;
}

interface Props {
  items: FeatureItem[];
  disabled?: boolean;
}

/** The composer's "+" button: Zalo's extra message kinds (drawing, contact card, location; text style next). */
export const ZaloFeatureMenu: React.FC<Props> = ({ items, disabled }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Tính năng khác"
        title="Tính năng khác: vẽ hình, danh thiếp, vị trí"
        className={`p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-50 cursor-pointer ${
          open ? 'text-blue-600 bg-blue-50 dark:bg-blue-950/40' : 'text-slate-500 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-slate-800'
        }`}
      >
        <Plus className={`w-4 h-4 transition-transform ${open ? 'rotate-45' : ''}`} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Tính năng"
          className="absolute bottom-full left-0 mb-2 z-30 w-56 p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl grid grid-cols-3 gap-1"
        >
          {items.map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                it.onPick();
              }}
              className="flex flex-col items-center gap-1 p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <span className="w-9 h-9 rounded-full flex items-center justify-center text-white" style={{ background: it.color }}>
                {it.icon}
              </span>
              <span className="text-[11px] text-slate-700 dark:text-slate-200 text-center leading-tight">{it.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
