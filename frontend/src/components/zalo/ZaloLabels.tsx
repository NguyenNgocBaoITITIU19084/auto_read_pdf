import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Pencil, Plus, Tag, Trash2, X } from 'lucide-react';
import type { ZaloLabel, ZaloLabelColor } from '../../types';

export const LABEL_COLORS: ZaloLabelColor[] = ['blue', 'emerald', 'amber', 'rose', 'violet', 'sky', 'orange', 'teal', 'pink', 'slate'];

/** Full class names so Tailwind keeps them. */
const DOT: Record<ZaloLabelColor, string> = {
  blue: 'bg-blue-500',
  emerald: 'bg-emerald-500',
  amber: 'bg-amber-500',
  rose: 'bg-rose-500',
  violet: 'bg-violet-500',
  sky: 'bg-sky-500',
  orange: 'bg-orange-500',
  teal: 'bg-teal-500',
  pink: 'bg-pink-500',
  slate: 'bg-slate-400',
};

const PILL: Record<ZaloLabelColor, string> = {
  blue: 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300',
  emerald: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
  amber: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  rose: 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300',
  violet: 'bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300',
  sky: 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300',
  orange: 'bg-orange-100 text-orange-700 dark:bg-orange-950 dark:text-orange-300',
  teal: 'bg-teal-100 text-teal-700 dark:bg-teal-950 dark:text-teal-300',
  pink: 'bg-pink-100 text-pink-700 dark:bg-pink-950 dark:text-pink-300',
  slate: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
};

export const LabelDot: React.FC<{ color: ZaloLabelColor; className?: string }> = ({ color, className = 'w-2 h-2' }) => (
  <span className={`inline-block rounded-full shrink-0 ${DOT[color] || DOT.slate} ${className}`} />
);

/** A chat row's labels: the first `max` as pills, the rest as "+N". */
export const LabelPills: React.FC<{ ids: number[] | undefined; labels: ZaloLabel[]; max?: number }> = ({ ids, labels, max = 2 }) => {
  if (!ids?.length) return null;
  const mine = ids.map((id) => labels.find((l) => l.id === id)).filter((l): l is ZaloLabel => !!l);
  if (!mine.length) return null;
  const shown = mine.slice(0, max);
  const rest = mine.slice(max);
  return (
    <>
      {shown.map((l) => (
        <span
          key={l.id}
          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium max-w-[7rem] truncate ${PILL[l.color] || PILL.slate}`}
          title={l.name}
        >
          {l.name}
        </span>
      ))}
      {rest.length > 0 && (
        <span className="text-[10px] font-medium text-slate-400" title={rest.map((l) => l.name).join(', ')}>
          +{rest.length}
        </span>
      )}
    </>
  );
};

/** "Nhãn ▾" chip in the filter row: pick one label to narrow the list to it. */
export const LabelFilter: React.FC<{
  labels: ZaloLabel[];
  counts: Record<string, number>;
  value: number | null;
  onChange: (id: number | null) => void;
  onManage: () => void;
}> = ({ labels, counts, value, onChange, onManage }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = labels.find((l) => l.id === value) || null;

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

  const pick = (id: number | null) => {
    setOpen(false);
    onChange(id);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        title={current ? `Đang lọc theo nhãn: ${current.name}` : 'Lọc theo nhãn'}
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors max-w-[10rem] ${
          current
            ? 'bg-blue-600 text-white'
            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
        }`}
      >
        {current ? <LabelDot color={current.color} className="w-2 h-2 ring-1 ring-white/70" /> : <Tag className="w-3 h-3" />}
        <span className="truncate">{current ? current.name : 'Nhãn'}</span>
        <ChevronDown className="w-3 h-3 shrink-0" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full mt-1 z-40 w-56 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl text-xs"
        >
          <button
            role="menuitemradio"
            aria-checked={value === null}
            onClick={() => pick(null)}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <span className="w-3.5 shrink-0">{value === null && <Check className="w-3.5 h-3.5 text-blue-600" />}</span>
            Mọi nhãn
          </button>
          <div className="max-h-64 overflow-y-auto">
            {labels.map((l) => (
              <button
                key={l.id}
                role="menuitemradio"
                aria-checked={value === l.id}
                onClick={() => pick(l.id)}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <span className="w-3.5 shrink-0">{value === l.id && <Check className="w-3.5 h-3.5 text-blue-600" />}</span>
                <LabelDot color={l.color} />
                <span className="flex-1 truncate">{l.name}</span>
                {(counts[String(l.id)] || 0) > 0 && <span className="text-[10px] text-slate-400">{counts[String(l.id)]}</span>}
              </button>
            ))}
            {labels.length === 0 && <p className="px-3 py-2 text-[11px] text-slate-400">Chưa có nhãn nào.</p>}
          </div>
          <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
          <button
            onClick={() => {
              setOpen(false);
              onManage();
            }}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5" /> Quản lý nhãn...
          </button>
        </div>
      )}
    </div>
  );
};

const ColorPicker: React.FC<{ value: ZaloLabelColor; onChange: (c: ZaloLabelColor) => void }> = ({ value, onChange }) => (
  <div className="flex flex-wrap gap-1">
    {LABEL_COLORS.map((c) => (
      <button
        key={c}
        type="button"
        onClick={() => onChange(c)}
        aria-label={`Màu ${c}`}
        aria-pressed={value === c}
        className={`w-5 h-5 rounded-full flex items-center justify-center cursor-pointer ${DOT[c]} ${
          value === c ? 'ring-2 ring-offset-1 ring-slate-500 dark:ring-offset-slate-900' : ''
        }`}
      >
        {value === c && <Check className="w-3 h-3 text-white" />}
      </button>
    ))}
  </div>
);

/** Add, rename, recolour and delete labels. */
export const LabelManager: React.FC<{
  labels: ZaloLabel[];
  counts: Record<string, number>;
  onCreate: (name: string, color: ZaloLabelColor) => Promise<void>;
  onUpdate: (id: number, payload: { name?: string; color?: ZaloLabelColor }) => Promise<void>;
  onDelete: (label: ZaloLabel) => Promise<void>;
  onClose: () => void;
}> = ({ labels, counts, onCreate, onUpdate, onDelete, onClose }) => {
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<ZaloLabelColor>('blue');
  const [editing, setEditing] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<ZaloLabelColor>('slate');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const add = () =>
    guard(async () => {
      if (!newName.trim()) return;
      await onCreate(newName.trim(), newColor);
      setNewName('');
    });

  const saveEdit = (l: ZaloLabel) =>
    guard(async () => {
      if (!editName.trim()) return;
      await onUpdate(l.id, { name: editName.trim(), color: editColor });
      setEditing(null);
    });

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 inline-flex items-center gap-2">
            <Tag className="w-4 h-4" /> Quản lý nhãn hội thoại
          </h3>
          <button onClick={onClose} aria-label="Đóng" className="text-slate-400 hover:text-slate-600 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 -mx-1">
          {labels.length === 0 && <p className="text-xs text-slate-400 py-4 text-center">Chưa có nhãn nào.</p>}
          {labels.map((l) =>
            editing === l.id ? (
              <div key={l.id} className="px-1 py-2 space-y-2">
                <input
                  autoFocus
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void saveEdit(l)}
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <div className="flex items-center justify-between gap-2">
                  <ColorPicker value={editColor} onChange={setEditColor} />
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => setEditing(null)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      Huỷ
                    </button>
                    <button
                      disabled={busy || !editName.trim()}
                      onClick={() => void saveEdit(l)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white cursor-pointer"
                    >
                      Lưu
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div key={l.id} className="group flex items-center gap-2 px-1 py-2">
                <LabelDot color={l.color} className="w-2.5 h-2.5" />
                <span className="flex-1 text-xs text-slate-700 dark:text-slate-200 truncate">{l.name}</span>
                <span className="text-[10px] text-slate-400">{counts[String(l.id)] || 0} hội thoại</span>
                <button
                  onClick={() => {
                    setEditing(l.id);
                    setEditName(l.name);
                    setEditColor(l.color);
                  }}
                  aria-label={`Sửa nhãn ${l.name}`}
                  title="Đổi tên / màu"
                  className="p-1 rounded text-slate-400 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  disabled={busy}
                  onClick={() => void guard(() => onDelete(l))}
                  aria-label={`Xoá nhãn ${l.name}`}
                  title="Xoá nhãn"
                  className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )
          )}
        </div>

        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
          <div className="flex gap-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void add()}
              placeholder="Tên nhãn mới, vd: Khách VIP"
              className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button
              disabled={busy || !newName.trim()}
              onClick={() => void add()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Thêm
            </button>
          </div>
          <ColorPicker value={newColor} onChange={setNewColor} />
        </div>
      </div>
    </div>
  );
};
