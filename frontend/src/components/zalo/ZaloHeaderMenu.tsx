import React, { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';

export interface HeaderMenuItem {
  key: string;
  label: React.ReactNode;
  icon: React.ReactNode;
  onPick: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** Draw a divider above this item. */
  dividerBefore?: boolean;
}

/** The Zalo top bar's "⋯" menu: the less-used actions, so the bar itself stays short. */
export const ZaloHeaderMenu: React.FC<{ items: HeaderMenuItem[] }> = ({ items }) => {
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

  if (items.length === 0) return null;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Thao tác khác"
        title="Thao tác khác"
        className={`inline-flex items-center justify-center w-8 h-8 rounded-lg cursor-pointer ${
          open
            ? 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100'
            : 'bg-slate-100 hover:bg-slate-200 text-slate-600 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300'
        }`}
      >
        <MoreHorizontal className="w-4 h-4" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1.5 z-40 w-56 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl"
        >
          {items.map((it) => (
            <React.Fragment key={it.key}>
              {it.dividerBefore && <div className="my-1 border-t border-slate-100 dark:border-slate-800" />}
              <button
                type="button"
                role="menuitem"
                disabled={it.disabled}
                onClick={() => {
                  setOpen(false);
                  it.onPick();
                }}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium text-left cursor-pointer disabled:opacity-50 disabled:cursor-default ${
                  it.danger
                    ? 'text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40'
                    : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
              >
                <span className="w-4 h-4 flex items-center justify-center shrink-0">{it.icon}</span>
                {it.label}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
};
