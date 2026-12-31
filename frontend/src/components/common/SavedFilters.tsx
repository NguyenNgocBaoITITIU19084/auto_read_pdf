import { useEffect, useRef, useState } from 'react';
import { Bookmark, BookmarkPlus, Check, X } from 'lucide-react';

export interface SavedFilter<T> {
  name: string;
  value: T;
}

export interface SavedFiltersLabels {
  button: string;
  save: string;
  namePlaceholder: string;
  empty: string;
  remove: string;
  hint: string;
}

const MAX = 20;

export function readSavedFilters<T>(key: string): SavedFilter<T>[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(list) ? list.filter((f) => f && typeof f.name === 'string' && 'value' in f) : [];
  } catch {
    return [];
  }
}

function write<T>(key: string, list: SavedFilter<T>[]) {
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(0, MAX)));
  } catch { /* storage full or off: the list just is not kept */ }
}

/** Named snapshots of a list's filters, kept on this computer (one storage key per list). Saving under a name that
 * exists replaces it. Page and selection are never saved: applying a filter is like changing it by hand. */
export function SavedFilters<T>({ storageKey, current, onApply, labels, canSave = true, describe }: {
  storageKey: string;
  current: T;
  onApply: (value: T) => void;
  labels: SavedFiltersLabels;
  /** false when nothing is filtered (nothing worth saving) */
  canSave?: boolean;
  /** a short line under the name (what the filter keeps) */
  describe?: (value: T) => string;
}) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<SavedFilter<T>[]>(() => readSavedFilters<T>(storageKey));
  const [name, setName] = useState('');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => setList(readSavedFilters<T>(storageKey)), [storageKey]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);

  const update = (next: SavedFilter<T>[]) => { setList(next); write(storageKey, next); };
  const save = () => {
    const n = name.trim();
    if (!n) return;
    update([{ name: n, value: current }, ...list.filter((f) => f.name !== n)]);
    setName('');
  };

  return <div ref={box} className="relative shrink-0">
    <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={labels.hint}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800">
      <Bookmark className="h-3.5 w-3.5" />{labels.button}
      {list.length > 0 && <span className="rounded-full bg-slate-100 px-1.5 text-[10px] leading-4 dark:bg-slate-800">{list.length}</span>}
    </button>
    {open && <div role="dialog" aria-label={labels.button}
      className="absolute right-0 z-40 mt-1 w-72 rounded-xl border border-slate-200 bg-white p-2 text-sm shadow-lg dark:border-slate-700 dark:bg-slate-900">
      {!list.length && <p className="px-2 py-2 text-xs text-slate-500">{labels.empty}</p>}
      <ul className="max-h-64 overflow-y-auto">
        {list.map((f) => <li key={f.name} className="group flex items-center gap-1 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800">
          <button type="button" onClick={() => { onApply(f.value); setOpen(false); }} className="min-w-0 flex-1 px-2 py-1.5 text-left">
            <span className="block truncate font-semibold">{f.name}</span>
            {describe && <span className="block truncate text-[11px] text-slate-500">{describe(f.value)}</span>}
          </button>
          <button type="button" aria-label={`${labels.remove} ${f.name}`} title={labels.remove}
            onClick={() => update(list.filter((x) => x.name !== f.name))}
            className="rounded p-1 text-slate-400 hover:text-rose-600"><X className="h-3.5 w-3.5" /></button>
        </li>)}
      </ul>
      <form className="mt-1 flex gap-1 border-t border-slate-100 pt-2 dark:border-slate-800" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={labels.namePlaceholder}
          aria-label={labels.namePlaceholder} disabled={!canSave}
          className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-transparent px-2 py-1 text-xs disabled:opacity-50 dark:border-slate-700" />
        <button type="submit" disabled={!canSave || !name.trim()} title={labels.save}
          className="inline-flex items-center gap-1 rounded-lg bg-sky-700 px-2 py-1 text-xs font-semibold text-white disabled:opacity-50">
          {list.some((f) => f.name === name.trim()) ? <Check className="h-3.5 w-3.5" /> : <BookmarkPlus className="h-3.5 w-3.5" />}{labels.save}
        </button>
      </form>
    </div>}
  </div>;
}
