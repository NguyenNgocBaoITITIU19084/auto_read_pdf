import { useEffect, useState } from 'react';
import { getFuelRolesApi, setFuelRolesApi } from '../../services/api';
import type { FuelRole } from '../../types';
import { apiError } from './fleetUtils';

export const roleLabels = { manager: 'Quản lý', dispatcher: 'Điều phối', guard: 'Bảo vệ' };

export function FuelGroupRoles({ group, draft, onDraft, saved }: {
  group: { thread_id: string; display_name: string };
  draft?: Record<string, FuelRole>;
  onDraft?: (roles: Record<string, FuelRole>) => void;
  saved: () => void;
}) {
  const [roles, setRoles] = useState<Record<string, FuelRole>>({});
  const [members, setMembers] = useState<{ uid: string; name: string; avatar?: string }[]>([]);
  const [initialDraft] = useState(draft);
  const [dirty, setDirty] = useState(!!draft);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const groupId = group.thread_id;
    const bridge = window.electronAPI;
    const options = { groupId, refresh: true };
    const roster = bridge?.zaloGroupInfo ? bridge.zaloGroupInfo(options).then(info => info.members)
      : bridge?.zaloGroupMembers?.(options);
    Promise.all([getFuelRolesApi(groupId), roster?.catch(() => [])])
      .then(([data, live]) => {
        if (!active) return;
        const all = new Map(Object.keys(data.roles).map(uid => [uid, { uid, name: uid }]));
        for (const m of [...data.members, ...(live ?? [])]) all.set(m.uid, m);
        setMembers([...all.values()].sort((a, b) => a.name.localeCompare(b.name, 'vi')));
        setRoles(initialDraft ?? data.roles);
        setLoaded(true);
      }).catch(e => { if (active) setError(apiError(e, 'Không tải được danh sách nhóm')); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [group.thread_id, initialDraft]);

  const save = async () => {
    setError('');
    setBusy(true);
    try {
      await setFuelRolesApi(group.thread_id, roles);
      setDirty(false);
      saved();
    } catch (e) {
      setError(apiError(e, 'Không lưu được vai trò'));
    } finally {
      setBusy(false);
    }
  };
  const filtered = members.filter(m => (m.name + m.uid).toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="flex min-h-0 flex-1 flex-col gap-3 text-sm">
    <h3 className="truncate font-semibold text-sky-700 dark:text-sky-300" title={group.display_name}>{group.display_name || group.thread_id}</h3>
    <div className="flex flex-wrap gap-3 text-xs font-semibold">
      {Object.entries(roleLabels).map(([key, label]) => <span key={key}>{label} · {Object.values(roles).filter(r => r === key).length}</span>)}
    </div>
    <input aria-label="Tìm thành viên" placeholder="Tìm theo tên hoặc ID Zalo" className="w-full rounded-lg border bg-transparent px-3 py-2"
      value={query} onChange={e => setQuery(e.target.value)} />
    <div className="max-h-[40vh] min-h-0 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800 md:max-h-none md:flex-1">
      {busy && !loaded && <p>Đang tải thành viên…</p>}
      {loaded && !members.length && <p>Chưa có thành viên. Kiểm tra kết nối Zalo rồi mở lại nhóm.</p>}
      {loaded && !!members.length && !filtered.length && <p>Không tìm thấy thành viên.</p>}
      {filtered.map(m =>
        <label key={m.uid} className="flex items-center justify-between gap-3 py-2">
          <span aria-hidden="true" className="relative flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-100 text-xs font-semibold text-slate-600">
            {(m.name || m.uid).slice(0, 2).toUpperCase()}
            {m.avatar && <img src={m.avatar} alt="" referrerPolicy="no-referrer" loading="lazy"
              className="absolute inset-0 h-full w-full object-cover" onError={e => { e.currentTarget.hidden = true; }} />}
          </span>
          <span className="min-w-0 flex-1 truncate">{m.name || m.uid}<small className="block text-slate-500">{m.uid}</small></span>
          <select disabled={busy} className="rounded-md border p-1.5 dark:bg-slate-900" value={roles[m.uid] || ''}
            onChange={e => {
              const next = { ...roles };
              if (e.target.value) next[m.uid] = e.target.value as FuelRole;
              else delete next[m.uid];
              setRoles(next);
              setDirty(true);
              onDraft?.(next);
            }}>
            <option value="">Chưa gán</option>
            {Object.entries(roleLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>)}
    </div>
    {error && <p role="alert" className="text-rose-600">{error}</p>}
    <button type="button" onClick={save} disabled={!dirty || !loaded || busy || !members.length}
      className="w-full rounded-lg bg-sky-700 py-2 font-semibold text-white disabled:opacity-50">Lưu phân vai</button>
  </div>;
}
