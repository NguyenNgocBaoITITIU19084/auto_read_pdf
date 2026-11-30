// Group management: the right-hand panel of a group chat (rename, members and roles, add/remove, leave),
// the people picker (Zalo friends + 1:1 chats) and the "new group" dialog.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Crown, LogOut, MoreVertical, Pencil, RefreshCw, Search, Shield, UserMinus, UserPlus, Users, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useToast } from '../../context/ToastContext';
import type { ZaloConversation, ZaloGroupInfo, ZaloGroupRole, ZaloPerson } from '../../types';
import { canRemoveMember, filterPeople, groupPermissions, mergePeople } from './zaloGroups';

const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));

const electron = () => (window as any).electronAPI as import('../../types').ElectronAPI | undefined;

const Avatar: React.FC<{ name: string; src?: string; size?: number }> = ({ name, src, size = 28 }) => (
  <span
    style={{ width: size, height: size }}
    className="rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden flex items-center justify-center text-[10px] font-bold text-slate-600 dark:text-slate-200 shrink-0"
  >
    {src ? <img src={src} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" /> : name.slice(0, 2).toUpperCase()}
  </span>
);

const RoleBadge: React.FC<{ role: ZaloGroupRole }> = ({ role }) => {
  const { t } = useApp();
  if (role === 'member') return null;
  return (
    <span
      className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold ${
        role === 'owner' ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300' : 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300'
      }`}
    >
      {role === 'owner' ? <Crown className="w-3 h-3" /> : <Shield className="w-3 h-3" />}
      {t.zaloGroup.roles[role]}
    </span>
  );
};

/** Zalo friends + 1:1 chats, searchable, multi-select. */
export const PeoplePicker: React.FC<{
  conversations: ZaloConversation[];
  exclude?: Set<string>;
  selected: string[];
  onChange: (uids: string[]) => void;
}> = ({ conversations, exclude, selected, onChange }) => {
  const { t } = useApp();
  const [friends, setFriends] = useState<ZaloPerson[]>([]);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState('');
  useEffect(() => {
    const api = electron();
    if (!api?.zaloListFriends) return;
    let alive = true;
    setLoading(true);
    api
      .zaloListFriends({})
      .then((list) => alive && setFriends(list))
      .catch(() => {})
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);
  const people = useMemo(() => mergePeople(friends, conversations), [friends, conversations]);
  const shown = useMemo(() => filterPeople(people, q, exclude).slice(0, 200), [people, q, exclude]);
  const toggle = (uid: string) => onChange(selected.includes(uid) ? selected.filter((x) => x !== uid) : [...selected, uid]);
  return (
    <div className="flex flex-col min-h-0">
      <div className="relative">
        <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-400" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t.zaloGroup.search}
          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 pl-8 pr-2 py-1.5 text-xs"
        />
      </div>
      <div className="text-[10px] text-slate-400 mt-1">{fill(t.zaloGroup.selected, { n: selected.length })}</div>
      <ul className="flex-1 overflow-y-auto mt-1 max-h-72" data-testid="people-list">
        {shown.map((p) => (
          <li key={p.uid}>
            <label className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer text-xs">
              <input type="checkbox" checked={selected.includes(p.uid)} onChange={() => toggle(p.uid)} />
              <Avatar name={p.name} src={p.avatar} size={24} />
              <span className="flex-1 min-w-0">
                <span className="block truncate text-slate-700 dark:text-slate-200">{p.name}</span>
                {(p.extra || p.phone) && <span className="block truncate text-[10px] text-slate-400">{[p.extra, p.phone].filter(Boolean).join(' · ')}</span>}
              </span>
            </label>
          </li>
        ))}
        {loading && <li className="px-2 py-1 text-[10px] text-slate-400"><RefreshCw className="inline w-3 h-3 animate-spin" /></li>}
        {!loading && shown.length === 0 && <li className="px-2 py-1 text-[10px] text-slate-400">{t.zaloGroup.noPeople}</li>}
      </ul>
    </div>
  );
};

/** Right-hand panel of a group chat. */
export const ZaloGroupPanel: React.FC<{
  conv: ZaloConversation;
  ownId: string;
  connected: boolean;
  conversations: ZaloConversation[];
  /** Bumped when a group event for this chat arrives, to reload. */
  refreshKey?: number;
  onClose: () => void;
  onChanged: () => void;
}> = ({ conv, ownId, connected, conversations, refreshKey = 0, onClose, onChanged }) => {
  const { t } = useApp();
  const tg = t.zaloGroup;
  const { addToast } = useToast();
  const [info, setInfo] = useState<ZaloGroupInfo | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [toAdd, setToAdd] = useState<string[]>([]);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const left = !!conv.left_at;

  const load = useCallback(
    async (refresh = false) => {
      const api = electron();
      if (!api?.zaloGroupInfo || !connected || left) return;
      setLoading(true);
      setError('');
      try {
        setInfo(await api.zaloGroupInfo({ groupId: conv.thread_id, refresh }));
      } catch (e: any) {
        setError(e?.message || String(e));
      } finally {
        setLoading(false);
      }
    },
    [conv.thread_id, connected, left]
  );
  useEffect(() => {
    setInfo(null);
    setAdding(false);
    setRenaming(false);
    void load(refreshKey > 0);
  }, [load, refreshKey]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) addToast(ok, 'success');
      onChanged();
      await load(true);
    } catch (e: any) {
      addToast(fill(tg.failed, { error: e?.message || String(e) }), 'error');
    } finally {
      setBusy(false);
      setMenuFor(null);
    }
  };

  const api = electron();
  const perms = groupPermissions(info?.myRole || 'member');
  const memberIds = useMemo(() => new Set(info?.members.map((m) => m.uid) || []), [info]);

  return (
    <div className="flex flex-col h-full" data-testid="group-panel">
      <div className="px-3 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <span className="text-xs font-bold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5">
          <Users className="w-3.5 h-3.5" />
          {tg.manage}
        </span>
        <button type="button" onClick={onClose} title={tg.close} className="text-slate-400 hover:text-slate-600 cursor-pointer">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        <div className="flex items-center gap-2">
          <Avatar name={conv.display_name} src={info?.avatar || conv.avatar} size={40} />
          <div className="min-w-0 flex-1">
            {renaming ? (
              <form
                className="flex gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    await api!.zaloRenameGroup!({ groupId: conv.thread_id, name: newName });
                    setRenaming(false);
                  }, tg.renamed);
                }}
              >
                <input
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={tg.renamePlaceholder}
                  className="flex-1 min-w-0 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-1.5 py-1 text-xs"
                />
                <button type="submit" disabled={!newName.trim() || busy} className="px-2 rounded bg-blue-600 text-white text-[11px] font-semibold disabled:opacity-50 cursor-pointer">
                  {tg.save}
                </button>
                <button type="button" onClick={() => setRenaming(false)} className="px-1.5 text-[11px] text-slate-500 cursor-pointer">
                  {tg.cancel}
                </button>
              </form>
            ) : (
              <div className="flex items-center gap-1">
                <span className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">{info?.name || conv.display_name}</span>
                {perms.canRename && info && !left && (
                  <button
                    type="button"
                    title={tg.rename}
                    aria-label={tg.rename}
                    onClick={() => {
                      setNewName(info.name || conv.display_name);
                      setRenaming(true);
                    }}
                    className="text-slate-400 hover:text-blue-600 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
            {info && <div className="text-[11px] text-slate-500">{fill(tg.yourRole, { role: tg.roles[info.myRole] })}</div>}
          </div>
        </div>

        {left ? (
          <p className="text-[11px] rounded-md bg-slate-100 dark:bg-slate-800 px-2.5 py-2 text-slate-600 dark:text-slate-300">{tg.leftNotice}</p>
        ) : !connected ? (
          <p className="text-[11px] text-rose-600">{tg.offline}</p>
        ) : loading && !info ? (
          <p className="text-[11px] text-slate-400">{tg.loading}</p>
        ) : error ? (
          <div className="text-[11px] text-rose-600 space-y-1">
            <p>{fill(tg.loadFailed, { error })}</p>
            <button type="button" onClick={() => void load(true)} className="underline cursor-pointer">
              {tg.reload}
            </button>
          </div>
        ) : info ? (
          <>
            {adding ? (
              <div className="space-y-2 rounded-lg border border-slate-200 dark:border-slate-700 p-2">
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">{tg.addMembers}</div>
                <PeoplePicker conversations={conversations} exclude={memberIds} selected={toAdd} onChange={setToAdd} />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setAdding(false)} className="px-2 py-1 text-[11px] text-slate-500 cursor-pointer">
                    {tg.cancel}
                  </button>
                  <button
                    type="button"
                    disabled={toAdd.length === 0 || busy}
                    onClick={() =>
                      void run(async () => {
                        const res = await api!.zaloAddGroupMembers!({ groupId: conv.thread_id, memberIds: toAdd });
                        const failed = res.errorMembers.length;
                        addToast(fill(tg.added, { n: toAdd.length - failed }), failed ? 'error' : 'success');
                        if (failed) addToast(fill(tg.someFailed, { n: failed }), 'error');
                        setToAdd([]);
                        setAdding(false);
                      })
                    }
                    className="px-2.5 py-1 rounded bg-blue-600 text-white text-[11px] font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    {fill(tg.add, { n: toAdd.length })}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAdding(true)}
                className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 text-xs font-semibold cursor-pointer"
              >
                <UserPlus className="w-3.5 h-3.5" />
                {tg.addMembers}
              </button>
            )}

            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] font-semibold text-slate-500">{fill(tg.members, { n: info.members.length })}</span>
                <button type="button" onClick={() => void load(true)} title={tg.reload} className="text-slate-400 hover:text-blue-600 cursor-pointer">
                  <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <ul className="space-y-0.5" data-testid="member-list">
                {info.members.map((m) => {
                  const removable = canRemoveMember(info.myRole, m, ownId);
                  const deputyAction = perms.canSetDeputy && m.uid !== ownId && m.role !== 'owner';
                  const hasMenu = removable || deputyAction;
                  return (
                    <li key={m.uid} className="relative flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs">
                      <Avatar name={m.name} src={m.avatar} size={26} />
                      <span className="flex-1 min-w-0 truncate text-slate-700 dark:text-slate-200">
                        {m.name} {m.uid === ownId && <span className="text-slate-400">{tg.you}</span>}
                      </span>
                      <RoleBadge role={m.role} />
                      {hasMenu && (
                        <button
                          type="button"
                          aria-label={`menu-${m.uid}`}
                          disabled={busy}
                          onClick={() => setMenuFor(menuFor === m.uid ? null : m.uid)}
                          className="text-slate-400 hover:text-slate-700 cursor-pointer"
                        >
                          <MoreVertical className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {menuFor === m.uid && (
                        <div role="menu" className="absolute right-1 top-full z-20 w-44 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg py-1">
                          {deputyAction && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() =>
                                void run(
                                  () => api!.zaloSetGroupDeputy!({ groupId: conv.thread_id, memberId: m.uid, on: m.role !== 'deputy' }),
                                  fill(m.role === 'deputy' ? tg.deputyOff : tg.deputyOn, { name: m.name })
                                )
                              }
                              className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <Shield className="w-3.5 h-3.5" />
                              {m.role === 'deputy' ? tg.removeDeputy : tg.makeDeputy}
                            </button>
                          )}
                          {removable && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                if (!window.confirm(fill(tg.removeConfirm, { name: m.name }))) return;
                                void run(
                                  () => api!.zaloRemoveGroupMembers!({ groupId: conv.thread_id, memberIds: [m.uid] }),
                                  fill(tg.removed, { name: m.name })
                                );
                              }}
                              className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                            >
                              <UserMinus className="w-3.5 h-3.5" />
                              {tg.removeMember}
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="pt-1 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                disabled={busy}
                title={info.myRole === 'owner' ? tg.ownerLeaveHint : undefined}
                onClick={() => {
                  if (!window.confirm(fill(tg.leaveConfirm, { name: info.name || conv.display_name }))) return;
                  void run(() => api!.zaloLeaveGroup!({ groupId: conv.thread_id }), tg.left);
                }}
                className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                {tg.leave}
              </button>
              {info.myRole === 'owner' && <p className="text-[10px] text-slate-400 text-center">{tg.ownerLeaveHint}</p>}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
};

/** "New group": a name and at least one person (zca-js refuses an empty member list). */
export const CreateGroupDialog: React.FC<{
  conversations: ZaloConversation[];
  onClose: () => void;
  onCreated: (groupId: string, name: string) => void;
}> = ({ conversations, onClose, onCreated }) => {
  const { t } = useApp();
  const tg = t.zaloGroup;
  const { addToast } = useToast();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    const api = electron();
    if (!api?.zaloCreateGroup) return;
    setBusy(true);
    try {
      const res = await api.zaloCreateGroup({ name: name.trim(), memberIds: picked });
      addToast(fill(tg.created, { name: name.trim() || res.groupId }), 'success');
      if (res.errorMembers.length) addToast(fill(tg.someFailed, { n: res.errorMembers.length }), 'error');
      onCreated(res.groupId, name.trim());
    } catch (e: any) {
      addToast(fill(tg.failed, { error: e?.message || String(e) }), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-label={tg.createTitle}
        onMouseDown={(e) => e.stopPropagation()}
        className="w-[440px] max-h-[85vh] flex flex-col rounded-xl bg-white dark:bg-slate-900 shadow-2xl border border-slate-200 dark:border-slate-700"
      >
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{tg.createTitle}</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 space-y-3 flex-1 min-h-0 flex flex-col">
          <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
            {tg.groupName}
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={tg.groupNamePlaceholder}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-normal"
            />
          </label>
          <PeoplePicker conversations={conversations} selected={picked} onChange={setPicked} />
          <p className="text-[10px] text-slate-400">{tg.pickHint}</p>
        </div>
        <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-700 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-md text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer">
            {tg.cancel}
          </button>
          <button
            type="button"
            disabled={picked.length < 1 || busy}
            onClick={() => void create()}
            className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
          >
            {fill(tg.createBtn, { n: picked.length })}
          </button>
        </div>
      </div>
    </div>
  );
};
