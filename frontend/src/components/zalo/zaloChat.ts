// Pure helpers for the Zalo chat: calls, quotes, mentions and what the message menu allows.
import type { translations } from '../../i18n/translations';
import type { ZaloMessage } from '../../types';

export type ZaloChatT = (typeof translations)['vi']['zaloChat'];

export interface ZaloCall {
  video: boolean;
  missed: boolean;
  group: boolean;
  duration: number;
}

export interface ZaloQuote {
  msg_id?: string;
  cli_msg_id?: string;
  sender_id?: string;
  sender_name?: string;
  text?: string;
}

export interface MentionPick {
  uid: string;
  name: string;
}

/** The quick reactions Zalo offers first (zca-js `Reactions` codes). */
export const ZALO_REACTIONS: { icon: string; emoji: string }[] = [
  { icon: '/-strong', emoji: '👍' },
  { icon: '/-heart', emoji: '❤️' },
  { icon: ':>', emoji: '😆' },
  { icon: ':o', emoji: '😮' },
  { icon: ':-((', emoji: '😭' },
  { icon: ':-h', emoji: '😡' },
];

/** uid Zalo uses for "@All" in a group. */
export const MENTION_ALL_UID = '-1';

function parseJson(raw: string | undefined | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));

export function parseCall(raw?: string | null): ZaloCall | null {
  const v = parseJson(raw);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const duration = Number(o.duration);
  return {
    video: !!o.video,
    missed: !!o.missed,
    group: !!o.group,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
  };
}

export function formatCallDuration(seconds: number, t: ZaloChatT): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return fill(t.call.hours, { h, m });
  if (m > 0) return s ? fill(t.call.minutesSeconds, { m, s }) : fill(t.call.minutes, { m });
  return fill(t.call.seconds, { s });
}

export function callLabel(call: ZaloCall, t: ZaloChatT): string {
  const base = call.missed
    ? call.video ? t.call.missedVideo : t.call.missedVoice
    : call.video ? t.call.video : t.call.voice;
  const label = call.group ? `${base} ${t.call.group}` : base;
  return call.duration > 0 && !call.missed ? `${label} · ${formatCallDuration(call.duration, t)}` : label;
}

export function parseQuote(raw?: string | null): ZaloQuote | null {
  const v = parseJson(raw);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v as ZaloQuote;
}

/** Content split into plain text and mention runs (ranges are UTF-16, as Zalo counts). */
export function mentionSegments(content: string, mentionsJson?: string | null): { text: string; uid?: string }[] {
  const raw = parseJson(mentionsJson);
  const list = (Array.isArray(raw) ? raw : [])
    .map((m) => ({ uid: String(m?.uid ?? ''), pos: Number(m?.pos), len: Number(m?.len) }))
    .filter((m) => Number.isInteger(m.pos) && Number.isInteger(m.len) && m.pos >= 0 && m.len > 0 && m.pos + m.len <= content.length)
    .sort((a, b) => a.pos - b.pos);
  const out: { text: string; uid?: string }[] = [];
  let at = 0;
  for (const m of list) {
    if (m.pos < at) continue;
    if (m.pos > at) out.push({ text: content.slice(at, m.pos) });
    out.push({ text: content.slice(m.pos, m.pos + m.len), uid: m.uid });
    at = m.pos + m.len;
  }
  if (at < content.length || out.length === 0) out.push({ text: content.slice(at) });
  return out;
}

/** The "@query" right before the caret (start = index of "@"), or null. "@" must start a word. */
export function activeMentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  // a name may have one space ("Anh Tuấn") but the picker closes after two words or a line break
  if (/\n/.test(query) || query.split(' ').length > 2 || query.length > 30) return null;
  return { start: at, query };
}

/** Replace "@query" (from `start` to the caret) with "@Name ". */
export function insertMention(text: string, caret: number, start: number, name: string): { text: string; caret: number } {
  const token = `@${name} `;
  return { text: text.slice(0, start) + token + text.slice(caret), caret: start + token.length };
}

/** Keep only the picks whose "@Name" is still in the text. */
export function pruneMentions(text: string, picks: MentionPick[]): MentionPick[] {
  return picks.filter((p, i) => text.includes(`@${p.name}`) && picks.findIndex((q) => q.uid === p.uid) === i);
}

type Reason = 'noZaloRef' | 'forwardTextOnly' | 'offline' | '';
interface ItemState {
  disabled: boolean;
  hidden: boolean;
  reason: Reason;
}

export type MenuMessage = Pick<ZaloMessage, 'direction' | 'msg_type' | 'content'> & {
  cli_msg_id?: string;
  recalled_at?: string;
  media_url?: string;
  archive_status?: string | null;
};

const STICKER_TOKEN = /^\[\^(\d+),(\d+)\^\]$/;

/** Text, a photo (Zalo link or archived copy), a link card or a sticker: what the bridge can send again. */
export function canForward(m: MenuMessage): boolean {
  const content = (m.content || '').trim();
  if (STICKER_TOKEN.test(content)) return true;
  if (m.msg_type === 'image') return !!m.media_url || m.archive_status === 'saved';
  return (m.msg_type === 'text' || m.msg_type === 'other') && !!content;
}

/** Which message-menu items apply to a message. Copy always works; the Zalo actions need a connection and,
 *  except forwarding (sends the text anew), Zalo's client id. A recalled message can only be copied. */
export function menuState(m: MenuMessage, connected: boolean) {
  const recalled = !!m.recalled_at;
  const hasRef = !!m.cli_msg_id;
  const zalo = (needsRef: boolean, extra: Reason = ''): ItemState => {
    if (recalled) return { disabled: true, hidden: false, reason: '' };
    if (!connected) return { disabled: true, hidden: false, reason: 'offline' };
    if (extra) return { disabled: true, hidden: false, reason: extra };
    if (needsRef && !hasRef) return { disabled: true, hidden: false, reason: 'noZaloRef' };
    return { disabled: false, hidden: false, reason: '' };
  };
  return {
    copy: { disabled: !(m.content || '').trim(), hidden: false, reason: '' as Reason },
    reply: zalo(true),
    react: zalo(true),
    forward: zalo(false, canForward(m) ? '' : 'forwardTextOnly'),
    recall: { ...zalo(true), hidden: m.direction !== 'out' || recalled },
  };
}

/** A line Zalo itself writes into the chat ("X đã ghim tin nhắn ..."): shown as a notice, not as a bubble. */
export function isActionNotice(m: { raw_meta?: string | null }): boolean {
  const raw = m.raw_meta || '';
  if (!raw.includes('msginfo.actionlist')) return false;
  try {
    return JSON.parse(raw)?.content?.action === 'msginfo.actionlist';
  } catch {
    return false;
  }
}

type SenderMsg = Pick<ZaloMessage, 'direction' | 'sender_id' | 'created_at' | 'msg_type'>;

/** The sender is named once per run (group and 1:1 chats): on an incoming message whose previous message is
 *  ours, a call, from someone else, or more than 10 minutes older. */
export function startsSenderRun(prev: SenderMsg | null | undefined, m: SenderMsg): boolean {
  if (m.direction !== 'in' || m.msg_type === 'call') return false;
  if (!prev || prev.direction !== 'in' || prev.msg_type === 'call') return true;
  if ((prev.sender_id || '') !== (m.sender_id || '')) return true;
  const gap = Date.parse(m.created_at.replace(' ', 'T')) - Date.parse(prev.created_at.replace(' ', 'T'));
  return !Number.isFinite(gap) || gap > 10 * 60 * 1000;
}

/** The sender's name: what the message carries, else the group member list, else a generic label. */
export function senderDisplayName(
  m: Pick<ZaloMessage, 'sender_id' | 'sender_name'>,
  members: { uid: string; name: string }[] | undefined,
  fallback: string
): string {
  if (m.sender_name) return m.sender_name;
  const hit = members?.find((x) => x.uid === m.sender_id);
  return hit?.name || fallback;
}
