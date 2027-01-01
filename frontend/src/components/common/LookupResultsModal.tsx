import React, { useEffect, useState } from 'react';
import { Check, Loader2, Plus } from 'lucide-react';
import { Modal } from './Modal';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import { tf } from '../../services/i18nFormat';

export interface LookupResultItem {
  /** Stable key of the result within this look-up */
  key: string;
  title: string;
  /** Short tags shown next to the title (voyage, event type, port...) */
  tags?: string[];
  fields: [label: string, value: string][];
  /** The ePort row as the search returned it: what gets saved */
  raw: Record<string, any>;
}

/** Pass this (not a fresh []) while nothing is looked up: a new array resets what was added */
export const NO_LOOKUP_ITEMS: LookupResultItem[] = [];

interface LookupResultsModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  icon?: React.ReactNode;
  items: LookupResultItem[];
  /** Saves the picked rows into the list; resolves once they are stored */
  onAdd: (rows: Record<string, any>[]) => Promise<void>;
}

const errorText = (e: any, fallback: string): string => {
  const detail = e?.response?.data?.detail;
  return (typeof detail === 'string' && detail) || e?.message || fallback;
};

/** The results of an ePort look-up, each with a button that adds it to the tab's list (nothing is saved until then). */
export const LookupResultsModal: React.FC<LookupResultsModalProps> = ({ isOpen, onClose, title, icon, items, onAdd }) => {
  const { t } = useApp();
  const { addToast } = useToastActions();
  const lr = t.lookupResult;
  const [addedKeys, setAddedKeys] = useState<Set<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // A new look-up starts with nothing added
  useEffect(() => {
    setAddedKeys(new Set());
    setBusyKey(null);
  }, [items]);

  const pending = items.filter((it) => !addedKeys.has(it.key));

  const add = async (picked: LookupResultItem[], busy: string) => {
    if (picked.length === 0 || busyKey) return;
    setBusyKey(busy);
    try {
      await onAdd(picked.map((it) => it.raw));
      setAddedKeys((prev) => {
        const next = new Set(prev);
        picked.forEach((it) => next.add(it.key));
        return next;
      });
      addToast(tf(lr.addSuccess, { count: picked.length }), 'success');
    } catch (e: any) {
      addToast(errorText(e, t.common.error), 'error');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} maxWidth="max-w-3xl">
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-slate-600 dark:text-slate-300 font-medium">{tf(lr.found, { count: items.length })}</span>
          {items.length > 1 && (
            <button
              type="button"
              disabled={pending.length === 0 || busyKey !== null}
              onClick={() => add(pending, '__all__')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-primary-600 hover:bg-primary-700 text-white shadow-sm disabled:opacity-50"
            >
              {busyKey === '__all__' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : pending.length === 0 ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {pending.length === 0 ? lr.allAdded : tf(lr.addAll, { count: pending.length })}
            </button>
          )}
        </div>

        {items.map((it) => {
          const added = addedKeys.has(it.key);
          return (
            <div key={it.key} className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {icon}
                  <span className="font-bold text-slate-900 dark:text-slate-100 truncate">{it.title}</span>
                  {(it.tags || []).filter(Boolean).map((tag) => (
                    <span key={tag} className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-700 font-mono font-bold text-[11px] text-slate-700 dark:text-slate-200">
                      {tag}
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={added || busyKey !== null}
                  onClick={() => add([it], it.key)}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 disabled:opacity-60"
                >
                  {busyKey === it.key ? <Loader2 className="w-3 h-3 animate-spin" /> : added ? <Check className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
                  {added ? lr.added : lr.add}
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-1">
                {it.fields.map(([label, value]) => (
                  <div key={label} className="min-w-0">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{label}</div>
                    <div className={`truncate ${value ? 'font-semibold text-slate-800 dark:text-slate-100' : 'text-slate-400 italic'}`} title={value}>
                      {value || '-'}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })}

        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700"
          >
            {lr.close}
          </button>
        </div>
      </div>
    </Modal>
  );
};
