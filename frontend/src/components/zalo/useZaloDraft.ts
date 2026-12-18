import { useSyncExternalStore } from 'react';
import type { ZaloMessage } from '../../types';
import type { MentionPick } from './zaloChat';

interface PendingAttachment {
  id: number;
  file: File;
  previewUrl?: string;
}

interface Draft {
  text: string;
  attachments: PendingAttachment[];
  replyTo: ZaloMessage | null;
  mentions: MentionPick[];
}

const empty: Draft = { text: '', attachments: [], replyTo: null, mentions: [] };

// Window-local memory survives tab unmounts without writing private messages or files to disk.
const accounts = new Map<string, Map<string, Draft>>();
const lastChat = new Map<string, string>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function rememberChat(uid: string, thread: string) {
  if (uid) lastChat.set(uid, thread);
}

export function resumeChat(uid: string) {
  const thread = lastChat.get(uid);
  return thread && accounts.get(uid)?.has(thread) ? thread : '';
}

function release(files: PendingAttachment[]) {
  for (const file of files) if (file.previewUrl) URL.revokeObjectURL(file.previewUrl);
}

export function discardAccountDrafts(uid: string) {
  accounts.get(uid)?.forEach((draft) => release(draft.attachments));
  accounts.delete(uid);
  lastChat.delete(uid);
  listeners.forEach((notify) => notify());
}

type Change<T> = T | ((previous: T) => T);

export function useZaloDraft(uid: string, thread: string) {
  const getDraft = (id: string) => accounts.get(uid)?.get(id);
  const snapshot = useSyncExternalStore(subscribe, () => accounts.get(uid));
  const draft = snapshot?.get(thread) ?? empty;

  function save(id: string, next: Draft) {
    if (!uid || !id) return;
    const drafts = new Map(accounts.get(uid));
    const old = drafts.get(id);
    if (old && old.attachments !== next.attachments) {
      release(old.attachments.filter((file) => !next.attachments.includes(file)));
    }
    if (next.text || next.replyTo || next.attachments.length) {
      drafts.set(id, next);
    } else {
      drafts.delete(id);
    }
    accounts.set(uid, drafts);
    listeners.forEach((notify) => notify());
  }

  function update<K extends keyof Draft>(key: K, change: Change<Draft[K]>, id = thread) {
    const current = getDraft(id) ?? empty;
    const value = typeof change === 'function' ? change(current[key]) : change;
    save(id, { ...current, [key]: value });
  }

  return {
    composerText: draft.text, replyTo: draft.replyTo, attachments: draft.attachments, mentionPicks: draft.mentions,
    getDraft: (id: string) => snapshot?.get(id),
    setComposerText: (change: Change<string>, id = thread) => update('text', change, id),
    setReplyTo: (message: ZaloMessage | null) => update('replyTo', message),
    setAttachments: (change: Change<PendingAttachment[]>) => update('attachments', change),
    setMentionPicks: (change: Change<MentionPick[]>) => update('mentions', change),
    // An acknowledgement may arrive after switching tabs or starting another message.
    clearSentDraft: () => {
      const current = getDraft(thread);
      if (!current) return;
      if (current === draft) save(thread, empty);
      else if (draft.attachments.length) {
        save(thread, { ...current, attachments: current.attachments.filter((a) => !draft.attachments.includes(a)) });
      }
    },
  };
}
