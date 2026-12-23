import React, { useEffect, useState } from 'react';
import { Power } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { Switch } from './Switch';

/** Open the app when the computer starts. Hidden where the app cannot do that (browser, development). */
export const OpenAtLoginCard: React.FC = () => {
  const { t, addToast } = useApp();
  const c = t.settingsCenter;
  const [state, setState] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    window.electronAPI?.getOpenAtLogin?.().then(setState).catch(() => {});
  }, []);

  if (!state?.supported) return null;

  const toggle = async () => {
    const wanted = !state.enabled;
    setBusy(true);
    try {
      const next = await window.electronAPI!.setOpenAtLogin!(wanted);
      setState(next);
      if (next.enabled !== wanted) addToast(c.openAtLoginFailed, 'error');
    } catch {
      addToast(c.openAtLoginFailed, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700/60 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="p-1.5 rounded-lg shrink-0 bg-primary-100 dark:bg-primary-900/50 text-primary-600 dark:text-primary-400">
          <Power className="w-4 h-4" />
        </div>
        <div className="min-w-0">
          <span className="text-xs font-bold text-slate-900 dark:text-slate-100">{c.openAtLogin}</span>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">{c.openAtLoginDesc}</p>
        </div>
      </div>
      <Switch checked={state.enabled} onChange={toggle} label={c.openAtLogin} busy={busy} disabled={busy} />
    </div>
  );
};
