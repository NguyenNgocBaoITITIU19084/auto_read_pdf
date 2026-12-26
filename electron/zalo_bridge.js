const fs = require('fs');
const path = require('path');
const { Zalo, LoginQRCallbackEventType, ThreadType } = require('zca-js');
const { createReconnector, watchSocket, closeKind, loginErrorKind, withTimeout } = require('./zalo_reconnect');
const zaloVoice = require('./zalo_voice');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomSafeDelayMs() {
  return 1500 + Math.floor(Math.random() * 1500);
}

function formatTs(tsMs) {
  const num = Number(tsMs);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  try {
    const d = new Date(num);
    const parts = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d);
    return parts.replace('T', ' ');
  } catch {
    return undefined;
  }
}

function safeJsonParse(str) {
  if (typeof str !== 'string') return null;
  const trimmed = str.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

// Tested apart: with a caption after the link, the link's own extension must still count.
function isImageUrlOrExt(url, name = '') {
  return [url, name].some((s) => /\.(png|jpe?g|gif|webp|bmp|heic|jxl)(\?|$)/i.test(String(s || '')));
}

const CALL_TITLES = /^send(Bubble|GroupCall|Call|VideoCall)Message$/i;
const CALL_NOTICE_RE = /^(cuộc gọi nhóm đã kết thúc|bạn bị nhỡ cuộc gọi|bạn đã nhỡ cuộc gọi)/i;

function toNum(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function formatCallDurationVi(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h} giờ ${m} phút`;
  if (m > 0) return sec ? `${m} phút ${sec} giây` : `${m} phút`;
  return `${sec} giây`;
}

// Zalo call logs: "chat.recommended" with a call action (recommened.calltime / recommened.misscall), title
// "sendBubbleMessage" / "sendGroupCallMessage", description "Cuộc gọi…", details in `params`. Returns
// { video, missed, group, duration, text } (text is the Vietnamese line used for previews) or null.
function describeCall(payload, params = {}, rawType = '') {
  if (!payload || typeof payload !== 'object') return null;
  const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
  const title = str(payload.title);
  const description = str(payload.description).trim();
  const actionOnly = str(payload.action).toLowerCase();
  const action = `${actionOnly} ${rawType}`.toLowerCase();
  const isCall =
    CALL_TITLES.test(title) ||
    /call|misscall/.test(actionOnly) ||
    /^(cuộc gọi|bạn bị nhỡ|bạn đã nhỡ)/i.test(description) ||
    payload.callType !== undefined ||
    params.callType !== undefined ||
    params.calltype !== undefined;
  if (!isCall) return null;
  const group = /group/i.test(title) || /group/.test(action) || /nhóm/i.test(description) || Boolean(params.isGroupCall);
  const flag = (v) => v === true || v === 1 || v === '1';
  const video =
    /video/i.test(`${title} ${description} ${action}`) ||
    flag(params.isVideo) || flag(params.isVideoCall) || flag(params.video) ||
    toNum(params.calltype) === 1 || toNum(params.callType) === 1 || toNum(payload.callType) === 1;
  const duration = toNum(params.duration) ?? toNum(params.callDuration) ?? toNum(payload.duration);
  const missed =
    /miss/.test(action) || /nhỡ|missed|không trả lời|từ chối/i.test(description) || (duration !== null && duration <= 0);
  let text;
  if (description && !/^cuộc gọi( nhóm| video)?$/i.test(description) && !duration) {
    // Zalo already wrote a full sentence ("Bạn bị nhỡ cuộc gọi nhóm với …")
    text = description;
  } else {
    const label = `${missed ? 'Cuộc gọi nhỡ' : 'Cuộc gọi'}${video ? ' video' : missed ? '' : ' thoại'}${group ? ' nhóm' : ''}`;
    text = duration && duration > 0 ? `${label} · ${formatCallDurationVi(duration)}` : label;
  }
  return { video: !!video, missed: !!missed, group: !!group, duration: duration && duration > 0 ? duration : 0, text };
}

function callFromNotice(text) {
  const t = String(text || '').trim();
  if (!CALL_NOTICE_RE.test(t)) return null;
  return { video: /video/i.test(t), missed: /nhỡ/i.test(t), group: /nhóm/i.test(t), duration: 0, text: t };
}

const MAX_GIF_BYTES = 15 * 1024 * 1024;

/** Giphy results from Zalo as the picker needs them; entries without an https GIF are dropped. */
function gifsFromGiphy(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const g of list) {
    const media = g?.original?.url ? g.original : g?.hd?.url ? g.hd : g?.normal;
    const url = String(media?.url || '');
    if (!g?.id || !/^https:\/\//i.test(url)) continue;
    const preview = String(g.preview?.url || g.normal?.url || url);
    out.push({
      id: String(g.id),
      url,
      previewUrl: /^https:\/\//i.test(preview) ? preview : url,
      width: Number(media.width) || 0,
      height: Number(media.height) || 0,
    });
  }
  return out;
}

/**
 * A contact card ("chat.recommended", action "recommened.user" — Zalo's spelling) or a shared location
 * ("chat.location.new", coordinates in params) as { msgType, content, card }; null for anything else.
 * `card` is what the chat bubble needs, stored as card_json.
 */
/** A Zalo user's profile, as the profile card shows it. `p` is a User from getUserInfo. */
function profileFromUser(uid, p) {
  if (!p || typeof p !== 'object') return null;
  const gender = p.gender === 0 ? 'male' : p.gender === 1 ? 'female' : '';
  return {
    uid: String(p.userId || uid || '').replace(/_0$/, ''),
    name: String(p.displayName || p.zaloName || ''),
    zaloName: String(p.zaloName || ''),
    avatar: String(p.avatar || ''),
    cover: String(p.cover || ''),
    status: String(p.status || ''),
    phone: String(p.phoneNumber || ''),
    gender,
    birthday: String(p.sdob || ''),
    isFriend: Number(p.isFr) === 1,
    isBlocked: Number(p.isBlocked) === 1,
  };
}

/** The profile for `uid` in a getUserInfo answer, whichever key form Zalo used. */
function pickProfile(res, uid) {
  const all = { ...(res?.unchanged_profiles || {}), ...(res?.changed_profiles || {}) };
  const hit = all[uid] || all[`${uid}_0`] || Object.values(all).find((p) => p && String(p.userId || '').replace(/_0$/, '') === uid);
  return profileFromUser(uid, hit);
}

function cardFromObject(obj, params, mt) {
  if (String(obj.action || '') === 'recommened.user') {
    const userId = String(obj.params ?? '').trim();
    if (!/^\d{3,30}$/.test(userId)) return null;
    const info = safeJsonParse(obj.description) || {};
    const name = String(obj.title || '').trim() || 'Danh thiếp Zalo';
    const phone = String(info.phone || info.phoneNumber || '').trim();
    const avatar = String(obj.thumb || '');
    const qr = String(info.qrCodeUrl || '');
    return {
      msgType: 'contact',
      content: name,
      card: {
        kind: 'contact',
        userId,
        name,
        ...(phone ? { phone } : {}),
        ...(/^https:\/\//i.test(avatar) ? { avatar } : {}),
        ...(/^https:\/\//i.test(qr) ? { qr } : {}),
      },
    };
  }
  const lat = Number(params?.latitude ?? params?.lat);
  const lon = Number(params?.longitude ?? params?.lon);
  const looksLikeLocation = mt.includes('location') || (params && ('latitude' in params || 'lat' in params));
  if (looksLikeLocation && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon)) {
    const title = String(obj.title || '').trim();
    const desc = String(obj.description || '').trim();
    return {
      msgType: 'location',
      content: title || desc || 'Vị trí',
      card: { kind: 'location', lat, lon, ...(title ? { title } : {}), ...(desc && desc !== title ? { desc } : {}) },
    };
  }
  return null;
}

function parseObjectPayload(obj, rawMsgType = '') {
  if (!obj || typeof obj !== 'object') return null;
  const params = safeJsonParse(obj.params) || (typeof obj.params === 'object' ? obj.params : null);
  const href = String(obj.hdUrl || obj.href || obj.url || params?.hdUrl || params?.href || '');
  const thumb = String(obj.thumb || params?.thumb || '');
  const title = String(obj.title || params?.fileName || params?.name || obj.fileName || '');
  const desc = String(obj.description || '');
  const mt = String(obj.type || rawMsgType || '').toLowerCase();
  const checksum = String(params?.checksum || obj.checksum || '');

  const call = describeCall(obj, params || {}, rawMsgType);
  if (call) return { msgType: 'call', mediaUrl: '', content: call.text, checksum: '', call };
  const card = cardFromObject(obj, params, mt);
  if (card) return { ...card, mediaUrl: '', checksum: '' };

  if (href || thumb) {
    // A voice clip carries fileSize too, so check it before the generic file test.
    if (mt.includes('voice') || mt.includes('audio')) {
      return { msgType: 'voice', mediaUrl: href || thumb, content: '[Tin nhắn thoại]', checksum };
    }
    // A photo's title is its caption: "xe 51C-123.45" is no file name.
    const looksLikeFile =
      mt.includes('file') ||
      (!/photo/i.test(rawMsgType) && title && !isImageUrlOrExt(href, title) && (params?.fileSize || params?.checksum || /\.\w{2,5}$/.test(title)));
    if (looksLikeFile) {
      return {
        msgType: 'file',
        mediaUrl: href || thumb,
        content: title || desc || 'Tệp đính kèm',
        checksum,
      };
    }
    if (mt.includes('video')) {
      return { msgType: 'file', mediaUrl: href || thumb, content: title || '[Video]', checksum };
    }
    const preferredImage =
      href && href.toLowerCase().split('?')[0].endsWith('.jxl') && thumb && !thumb.toLowerCase().split('?')[0].endsWith('.jxl')
        ? thumb
        : href || thumb;
    return {
      msgType: 'image',
      mediaUrl: preferredImage,
      content: title || desc || '',
      checksum,
    };
  }
  if (title || desc) {
    return { msgType: 'text', mediaUrl: '', content: [title, desc].filter(Boolean).join(' — '), checksum: '' };
  }
  return null;
}

function parseSyncedMessage(m) {
  let msgType = 'text';
  let content = typeof m.content === 'string' ? m.content : '';
  let mediaUrl = '';
  let checksum = '';
  let call = null;
  let card = null;

  const attachs = Array.isArray(m.meta?.attachs) ? m.meta.attachs : Array.isArray(m.meta?.attachments) ? m.meta.attachments : [];
  if (attachs.length > 0) {
    const parsedAtt = parseObjectPayload(attachs[0], String(m.msgType || ''));
    if (parsedAtt) {
      msgType = parsedAtt.msgType;
      mediaUrl = parsedAtt.mediaUrl;
      checksum = parsedAtt.checksum || '';
      call = parsedAtt.call || null;
      card = parsedAtt.card || null;
      if (!content || safeJsonParse(content)) {
        content = parsedAtt.content;
      }
    }
  }

  const jsonContent = safeJsonParse(content);
  if (jsonContent) {
    const parsedObj = parseObjectPayload(jsonContent, String(m.msgType || ''));
    if (parsedObj) {
      msgType = parsedObj.msgType;
      if (!mediaUrl) mediaUrl = parsedObj.mediaUrl;
      if (!checksum) checksum = parsedObj.checksum || '';
      if (parsedObj.call) call = parsedObj.call;
      if (parsedObj.card) card = parsedObj.card;
      content = parsedObj.content;
    } else if (jsonContent.msg || jsonContent.text) {
      content = String(jsonContent.msg || jsonContent.text);
    } else {
      content = String(jsonContent.title || jsonContent.description || '[Tin nhắn đa phương tiện]');
    }
  }

  if (!call && msgType === 'text') {
    call = callFromNotice(content);
    if (call) msgType = 'call';
  }

  if (!content && !mediaUrl) {
    content = '[Tin nhắn đa phương tiện]';
  }

  return { msgType, content, mediaUrl, checksum, call, card };
}

// A live sticker arrives as { id, catId, type }. Store it in the same "[^catId,id^]" form the phone
// sync uses, so one renderer shows both.
function stickerToken(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.href || obj.thumb || obj.hdUrl) return '';
  if (obj.id === undefined || obj.id === null || obj.catId === undefined || obj.catId === null) return '';
  return `[^${obj.catId},${obj.id}^]`;
}

// How long our own reaction waits for its echo before it is saved without one.
const REACTION_ECHO_MS = 3000;
// Waits before a message is offered to the backend again (a restart takes a while).
const SAVE_RETRY_MS = [1000, 3000, 10000, 30000];
const GROUP_FETCH_GAP_MS = 120000;

function parseJsonObject(value) {
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(value) || {};
  } catch {
    return {};
  }
}

// One row per reacted message, one event per tap. Zalo reports a reaction by the target's global id (gMsgID), which
// is the msg_id we store; an empty icon means the person took the reaction back.
function reactionItems(reaction, ownId) {
  const data = reaction?.data || {};
  // Parsed by zca-js for a live reaction, still a JSON string in the recent list (`old_reactions`).
  const content = parseJsonObject(data.content);
  const senderId = reaction?.isSelf ? String(ownId || data.uidFrom || '') : String(data.uidFrom || '');
  const targets = Array.isArray(content.rMsg) ? content.rMsg : [];
  return targets
    .map((t) => ({
      msg_id: String(t?.gMsgID || ''),
      thread_id: String(reaction?.threadId || ''),
      sender_id: senderId,
      sender_name: reaction?.isSelf ? '' : String(data.dName || ''),
      icon: String(content.rIcon || ''),
      created_at: formatTs(data.ts),
      event_id: String(data.msgId || ''),
    }))
    .filter((it) => it.msg_id && it.msg_id !== '0' && it.sender_id);
}

// The fields Zalo needs back to quote a message or report it seen (kept per message as `raw_meta`).
function zaloMeta(data) {
  const meta = {
    uidFrom: String(data.uidFrom ?? ''),
    idTo: String(data.idTo ?? ''),
    ts: String(data.ts ?? ''),
    ttl: Number(data.ttl || 0),
    st: Number(data.st || 0),
    at: Number(data.at || 0),
    cmd: Number(data.cmd || 0),
    propertyExt: data.propertyExt ?? null,
  };
  // A quote of a photo or file sends the original object back.
  if (data.content && typeof data.content === 'object') meta.content = data.content;
  return meta;
}

function cleanId(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return s && s !== '0' ? s : '';
}

// Mention ranges that fit inside `content` (UTF-16 positions, as Zalo counts), sorted, not overlapping.
function normalizeMentions(raw, content) {
  if (!Array.isArray(raw) || !content) return [];
  const out = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const pos = Number(m.pos);
    const len = Number(m.len);
    if (!Number.isInteger(pos) || !Number.isInteger(len) || pos < 0 || len <= 0 || pos + len > content.length) continue;
    out.push({ uid: String(m.uid ?? ''), pos, len });
  }
  out.sort((a, b) => a.pos - b.pos);
  return out.filter((m, i) => i === 0 || m.pos >= out[i - 1].pos + out[i - 1].len);
}

// Where each picked "@Name" sits in the final text. Scans left to right so a repeated name or a name that is
// the start of a longer one ("@Anh" / "@Anh Tuấn") lands on the right occurrence; longer names win at a spot.
function buildMentions(text, picks) {
  const msg = String(text || '');
  const people = (Array.isArray(picks) ? picks : [])
    .filter((p) => p && p.uid && p.name)
    .map((p) => ({ uid: String(p.uid), token: `@${p.name}` }))
    .sort((a, b) => b.token.length - a.token.length);
  if (people.length === 0) return [];
  const out = [];
  let i = 0;
  while (i < msg.length) {
    if (msg[i] === '@') {
      const hit = people.find((p) => msg.startsWith(p.token, i));
      if (hit) {
        out.push({ pos: i, uid: hit.uid, len: hit.token.length });
        i += hit.token.length;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

function quoteFromData(q) {
  if (!q || typeof q !== 'object') return null;
  let text = typeof q.msg === 'string' ? q.msg : '';
  if (!text && q.attach) {
    const att = safeJsonParse(q.attach);
    text = att ? String(att.title || att.description || '') : '';
  }
  return {
    msg_id: cleanId(q.globalMsgId),
    cli_msg_id: cleanId(q.cliMsgId),
    sender_id: String(q.ownerId || ''),
    sender_name: String(q.fromD || ''),
    text: text || (q.attach ? '[Tệp/ảnh]' : ''),
  };
}

// A recall arrives as an `undo` event, or as a message of type chat.undo / chat.delete naming what was removed.
function undoItems(undo) {
  const c = undo?.data?.content || {};
  const item = { msg_id: cleanId(c.globalMsgId), cli_msg_id: cleanId(c.cliMsgId) };
  return item.msg_id || item.cli_msg_id ? [item] : [];
}

function recallItemsFromContent(msgType, content) {
  const type = String(msgType || '');
  if (type !== 'chat.undo' && type !== 'chat.delete') return null;
  let parsed = content;
  if (typeof content === 'string') parsed = safeJsonParse(content);
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  return list
    .map((e) => ({
      msg_id: cleanId(e?.globalDelMsgId ?? e?.globalMsgId),
      cli_msg_id: cleanId(e?.clientDelMsgId ?? e?.cliMsgId),
    }))
    .filter((it) => it.msg_id || it.cli_msg_id);
}

// Delivered / seen events → one receipt per reader. In a group zca-js flags the whole event isSelf as soon as we
// are among the readers, so only our own uid is dropped, never the event.
function receiptItems(events, kind, ownId, nameOf = () => '') {
  const out = [];
  for (const ev of Array.isArray(events) ? events : []) {
    const data = ev?.data || {};
    const threadId = String(ev?.threadId || data.groupId || data.idTo || '');
    const msgIds = [cleanId(data.msgId), cleanId(data.realMsgId)].filter(Boolean);
    if (!threadId || msgIds.length === 0) continue;
    const isGroup = ev?.type === ThreadType.Group;
    if (isGroup) {
      const seen = (data.seenUids || []).map(String);
      const delivered = kind === 'seen' ? [] : (data.deliveredUids || []).map(String);
      for (const uid of new Set([...seen, ...delivered])) {
        if (!uid || uid === String(ownId)) continue;
        out.push({ thread_id: threadId, uid, name: nameOf(threadId, uid), kind: seen.includes(uid) ? 'seen' : kind, msg_ids: msgIds });
      }
    } else {
      const seenNow = kind === 'seen' || Number(data.seen || 0) > 0 || (data.seenUids || []).length > 0;
      out.push({ thread_id: threadId, uid: threadId, name: '', kind: seenNow ? 'seen' : 'delivered', msg_ids: msgIds });
    }
  }
  return out;
}

function parseIncomingMessage(msg) {
  const data = msg?.data || {};
  const isGroup = msg?.type === ThreadType.Group;
  const threadId = String(msg?.threadId || data.idTo || data.uidFrom || '');
  const senderId = String(data.uidFrom || threadId);
  const senderName = String(data.dName || '');
  const msgId = String(data.msgId || data.cliMsgId || '');

  let msgType = 'text';
  let content = '';
  let mediaUrl = '';
  let checksum = '';
  let call = null;
  let card = null;

  if (typeof data.content === 'string') {
    const parsed = safeJsonParse(data.content);
    const objRes = parsed ? parseObjectPayload(parsed, data.msgType) : null;
    if (objRes) {
      msgType = objRes.msgType;
      content = objRes.content;
      mediaUrl = objRes.mediaUrl;
      checksum = objRes.checksum || '';
      call = objRes.call || null;
      card = objRes.card || null;
    } else {
      content = data.content;
      call = callFromNotice(content);
      if (call) msgType = 'call';
    }
  } else if (data.content && typeof data.content === 'object' && stickerToken(data.content)) {
    msgType = 'sticker';
    content = stickerToken(data.content);
  } else if (data.content && typeof data.content === 'object') {
    const objRes = parseObjectPayload(data.content, data.msgType);
    if (objRes) {
      msgType = objRes.msgType;
      content = objRes.content;
      mediaUrl = objRes.mediaUrl;
      checksum = objRes.checksum || '';
      call = objRes.call || null;
      card = objRes.card || null;
    } else {
      msgType = 'other';
      content = String(data.content.title || data.content.description || '');
    }
  }

  return {
    thread_id: threadId,
    msg_id: msgId || undefined,
    thread_type: isGroup ? 'group' : 'user',
    // dName on a message you sent (from the phone or here) is your own name, not the chat's.
    display_name: isGroup || msg?.isSelf ? '' : senderName,
    sender_id: senderId,
    sender_name: senderName,
    msg_type: msgType,
    content,
    media_url: mediaUrl,
    media_checksum: checksum,
    created_at: formatTs(data.ts),
    cli_msg_id: cleanId(data.cliMsgId),
    zalo_msg_type: String(data.msgType || ''),
    raw_meta: JSON.stringify(zaloMeta(data)),
    mentions_json: (() => {
      const m = msgType === 'text' ? normalizeMentions(data.mentions, content) : [];
      return m.length ? JSON.stringify(m) : '';
    })(),
    quote_json: (() => {
      const q = quoteFromData(data.quote);
      return q ? JSON.stringify(q) : '';
    })(),
    call_json: call ? JSON.stringify({ video: call.video, missed: call.missed, group: call.group, duration: call.duration }) : '',
    card_json: card ? JSON.stringify(card) : '',
  };
}

// The phone sync gives a recalled message as type 36 with the sentence below instead of its text.
const SYNCED_RECALL_TEXT = 'Tin nhắn đã được thu hồi';
function isSyncedRecall(m) {
  return Number(m?.msgType) === 36 || String(m?.content || '').trim() === SYNCED_RECALL_TEXT;
}

// The Zalo fields a phone-synced message keeps (enough to reply to or react on it; not to report it seen),
// with the message it replies to and its mentions (`meta.quote` / `meta.mentions` in the sync data).
function syncedMeta(m, content = '') {
  const quote = quoteFromData(m?.meta?.quote);
  const mentions = normalizeMentions(m?.meta?.mentions, content);
  return {
    cli_msg_id: cleanId(m?.cliMsgId),
    zalo_msg_type: String(m?.msgType || ''),
    quote_json: quote && (quote.msg_id || quote.cli_msg_id || quote.text) ? JSON.stringify(quote) : '',
    mentions_json: mentions.length ? JSON.stringify(mentions) : '',
  };
}

// zca-js `quote` for a stored message (from GET /messages/{id}/zalo-ref); null when Zalo could not find it.
function buildQuote(ref) {
  if (!ref || !ref.cli_msg_id || !ref.msg_id) return null;
  const meta = ref.raw_meta && typeof ref.raw_meta === 'object' ? ref.raw_meta : {};
  return {
    content: meta.content !== undefined ? meta.content : String(ref.content || ''),
    msgType: String(ref.zalo_msg_type || 'webchat'),
    propertyExt: meta.propertyExt ?? undefined,
    uidFrom: String(meta.uidFrom || ref.sender_id || ''),
    msgId: String(ref.msg_id),
    cliMsgId: String(ref.cli_msg_id),
    ts: String(meta.ts || ''),
    ttl: Number(meta.ttl || 0),
  };
}

// Forward a text to several chats, one zca-js call per thread type. Returns how many copies Zalo accepted.
async function forwardText(zapi, text, targets) {
  let sent = 0;
  let failed = 0;
  for (const type of ['user', 'group']) {
    const ids = targets
      .filter((t) => (t?.threadType === 'group' ? 'group' : 'user') === type)
      .map((t) => String(t.threadId))
      .filter(Boolean);
    if (ids.length === 0) continue;
    try {
      const res = await zapi.forwardMessage({ message: text }, ids, type === 'group' ? ThreadType.Group : ThreadType.User);
      sent += (res?.success || []).length;
      failed += (res?.fail || []).length;
    } catch {
      failed += ids.length;
    }
  }
  return { sent, failed };
}

// Zalo's own file/photo hosts; a link card stores the page it points to instead.
const ZALO_FILE_HOST = /(^|\.)(zdn\.vn|zadn\.vn|dlfl\.vn|zaloapp\.com)$/i;
const STICKER_TOKEN = /^\[\^(\d+),(\d+)\^\]$/;

/** What a stored message forwards as: text, sticker, photo, link, or null when Zalo can't take it again. */
function forwardKind(ref) {
  if (!ref || ref.recalled_at) return null;
  const content = String(ref.content || '').trim();
  const url = String(ref.media_url || '');
  if (ref.msg_type === 'sticker' || STICKER_TOKEN.test(content)) return STICKER_TOKEN.test(content) ? 'sticker' : null;
  if (ref.msg_type === 'image') {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      host = '';
    }
    if (url && /^https?:/i.test(url) && host && !ZALO_FILE_HOST.test(host)) return 'link';
    return 'image';
  }
  if ((ref.msg_type === 'text' || ref.msg_type === 'other') && content) return 'text';
  return null;
}

// A group as the panel shows it, from getGroupInfo (+ getGroupMembersInfo profiles for members not in
// currentMems). Roles: owner = creatorId, deputy = adminIds. `missing` = uids that still need a profile.
function groupInfoFromResponse(res, groupId, ownId, profiles = {}) {
  const g = res?.gridInfoMap?.[String(groupId)] || {};
  const ownerId = String(g.creatorId || '');
  const deputyIds = (g.adminIds || []).map(String);
  const byUid = new Map();
  for (const m of g.currentMems || []) {
    const uid = String(m?.id || '');
    if (uid) byUid.set(uid, { uid, name: String(m.dName || m.zaloName || ''), avatar: String(m.avatar || '') });
  }
  const ids = [...(g.memVerList || []).map((v) => String(v).replace(/_\d+$/, '')), ...(g.memberIds || []).map(String), ...byUid.keys()];
  for (const [key, p] of Object.entries(profiles || {})) {
    const uid = String(key).replace(/_\d+$/, '');
    if (!byUid.has(uid) || !byUid.get(uid).name) {
      byUid.set(uid, { uid, name: String(p?.displayName || p?.zaloName || ''), avatar: String(p?.avatar || '') });
    }
  }
  const all = [...new Set(ids)].filter(Boolean);
  const roleOf = (uid) => (uid === ownerId ? 'owner' : deputyIds.includes(uid) ? 'deputy' : 'member');
  const rank = { owner: 0, deputy: 1, member: 2 };
  const members = all
    .filter((uid) => byUid.get(uid)?.name)
    .map((uid) => ({ ...byUid.get(uid), role: roleOf(uid) }))
    .sort((a, b) => rank[a.role] - rank[b.role] || a.name.localeCompare(b.name, 'vi'));
  return {
    groupId: String(groupId),
    name: String(g.name || ''),
    avatar: String(g.fullAvt || g.avt || ''),
    ownerId,
    deputyIds,
    myRole: ownId ? roleOf(String(ownId)) : 'member',
    members,
    missing: all.filter((uid) => !byUid.get(uid)?.name),
  };
}

// What a group event means for the app: we were removed / left (left: true), added back (left: false),
// or the group was renamed (name). Null when it is not a group event.
function groupEventEffect(event, ownId) {
  const threadId = String(event?.threadId || event?.data?.groupId || '');
  if (!threadId || !event?.type) return null;
  const ids = (event.data?.updateMembers || []).map((m) => String(typeof m === 'object' ? m?.id : m));
  const mine = !!ownId && ids.includes(String(ownId));
  let left = null;
  if ((event.type === 'remove_member' || event.type === 'leave' || event.type === 'block_member') && mine) left = true;
  if (event.type === 'join' && mine) left = false;
  const name = event.type === 'update' ? String(event.data?.groupName || '') : '';
  return { threadId, left, name };
}

// ---- Pinned messages on Zalo ("board" topics; not in zca-js, shapes read from Zalo Web) ----
// A pinned message is a topic of type 2 whose params name the message. A 1:1 chat keeps its pins on the friend board
// (at most 3, as Zalo Web enforces), a group on the group board; both carry a version that each change must send.
const PIN_TOPIC_MESSAGE = 2;
const PIN_LIMIT_ONE_ONE = 3;

/** The topic that pins this message on Zalo, or null for a kind the app does not pin there (kept in the app only). */
function pinTopicFor(ref, ownId = '', ownName = '') {
  if (!ref || !ref.msg_id || !ref.cli_msg_id || ref.recalled_at) return null;
  const out = ref.direction === 'out';
  const params = {
    client_msg_id: String(ref.cli_msg_id),
    global_msg_id: String(ref.msg_id),
    senderUid: String(out ? ownId : ref.sender_id || ref.thread_id || ''),
    senderName: String(out ? ownName : ref.sender_name || ''),
  };
  let emoji;
  if (ref.msg_type === 'text') {
    if (!String(ref.content || '').trim()) return null;
    Object.assign(params, { msg_type: 1, title: String(ref.content) });
    emoji = '📌';
  } else if (ref.msg_type === 'image' && ref.media_url && ref.zalo_msg_type === 'chat.photo') {
    // only a real photo: link previews (news, music) are stored as images too, with the page as media_url
    Object.assign(params, { msg_type: 32, thumb: String(ref.media_url), title: String(ref.content || '') });
    emoji = '🌄';
  } else {
    return null;
  }
  return { type: PIN_TOPIC_MESSAGE, color: -16777216, emoji, startTime: -1, duration: -1, repeat: 0, params };
}

/** {topics, version} from a board list answer: the friend board says data/version, the group board may differ. */
function pinBoardFromResponse(res) {
  const r = res || {};
  const raw = r.data ?? r.topics ?? r.items ?? [];
  const topics = (Array.isArray(raw) ? raw : []).map((t) => {
    let params = t?.params;
    if (typeof params === 'string') params = safeJsonParse(params) || {};
    return { ...t, params: params || {} };
  });
  return { topics, version: Number(r.version ?? r.boardVersion ?? 0) || 0 };
}

/** The pinned messages of a board answer, as {topicId, topicType, msg_id, cli_msg_id}, in Zalo's order. */
function pinnedMessagesOf(topics) {
  return (topics || [])
    .filter((t) => Number(t?.type) === PIN_TOPIC_MESSAGE)
    .map((t) => ({
      topicId: String(t.id ?? t.topicId ?? ''),
      topicType: PIN_TOPIC_MESSAGE,
      msg_id: cleanId(t.params?.global_msg_id),
      cli_msg_id: cleanId(t.params?.client_msg_id),
    }))
    .filter((t) => t.topicId && (t.msg_id || t.cli_msg_id));
}

function samePinnedMessage(pin, ref) {
  return (!!pin.msg_id && pin.msg_id === String(ref.msg_id || '')) ||
    (!!pin.cli_msg_id && pin.cli_msg_id === String(ref.cli_msg_id || ''));
}

function createZaloBridge({ userDataDir, backendRequest, backendOrigin = '', sendToRenderer, showMainWindow, isAppFocused, Notification, log, ZaloClass = Zalo }) {
  const sessionFile = path.join(userDataDir, 'zalo-session.json');
  let api = null;
  let listenerConnected = false;
  // Reactions are counted per tap, so events are saved one after the other, in the order Zalo sent them.
  let reactionQueue = Promise.resolve();
  // Our own reactions waiting for the listener's echo: message id -> callbacks (see react).
  const ownReactionWaiters = new Map();
  // start() on a zca-js listener throws "Already started" while its socket exists, so track it ourselves.
  let listenerStarted = false;
  // One restore/login at a time: a backend restart re-fires `ready`, and a second login on the same
  // credentials kicks the first one (DuplicateConnection).
  let connectPromise = null;
  // Logging out or quitting while a login is running: its result must not be used any more.
  let session = 0;
  let socketWatch = null;
  // Contacts are fetched once per account and run, not again on every reconnect.
  let contactsSyncedFor = '';
  // Group id -> when its history was last asked for on this connection.
  const groupFetchedAt = new Map();
  // Thread id -> the time of its last message before this connection saved any (a promise): what is newer was missed.
  const lastKnownAt = new Map();
  const reconnector = createReconnector({
    connect: () => {
      if (!api && state.status !== 'qr_pending') restoreSession().catch(() => {});
    },
  });
  let state = {
    status: 'disconnected', // 'disconnected' | 'qr_pending' | 'connected' | 'error'
    uid: '',
    displayName: '',
    phone: '',
    avatar: '',
    lastError: '',
  };

  async function syncSessionToBackend() {
    try {
      await backendRequest('POST', '/api/v1/zalo/session', {
        uid: state.uid,
        display_name: state.displayName,
        phone: state.phone,
        avatar: state.avatar,
        status: state.status,
        last_error: state.lastError,
      });
    } catch (e) {
      log(`Failed to sync session to backend: ${e.message}`);
    }
  }

  function getState() {
    return { ...state, reconnecting: reconnector.waiting, hasSavedSession: !!readSavedCredentials() };
  }

  function emitState(extra = {}) {
    sendToRenderer('zalo-status', { ...getState(), ...extra });
  }

  function readSavedCredentials() {
    try {
      if (!fs.existsSync(sessionFile)) return null;
      const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
      if (raw && raw.cookie && raw.imei && raw.userAgent) return raw;
    } catch (e) {
      log(`Could not read saved session: ${e.message}`);
    }
    return null;
  }

  function saveCredentials(creds) {
    try {
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(sessionFile, JSON.stringify(creds, null, 2), 'utf8');
    } catch (e) {
      log(`Could not save session: ${e.message}`);
    }
  }

  function clearCredentials() {
    try {
      if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile);
    } catch (e) {}
  }

  // Detach the current api first, then close its socket: the `closed` event of a stopped api then sees
  // it is no longer current and is ignored instead of being reported as a lost connection.
  function stopListener() {
    const old = api;
    api = null;
    socketWatch?.stop();
    socketWatch = null;
    listenerConnected = false;
    listenerStarted = false;
    try {
      if (old?.listener) old.listener.stop();
    } catch (e) {}
  }

  function startListener(target) {
    if (listenerStarted) return;
    listenerStarted = true;
    try {
      target.listener.start({ retryOnClose: false });
      socketWatch?.stop();
      socketWatch = target.listener.ws
        ? watchSocket(target.listener.ws, { onDead: (why) => log(`Zalo socket ${why}, reconnecting`) })
        : null;
    } catch (e) {
      listenerStarted = false;
      throw e;
    }
  }

  /** Saves to the backend, trying again when it is restarting or busy: Zalo does not send a message twice.
   * Repeats are harmless, the backend knows a message by its id. Gives up when another account logs in. */
  async function saveWithRetry(url, body, uid) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return { res: await backendRequest('POST', url, body), retried: attempt > 0 };
      } catch (e) {
        const rejected = /^HTTP 4\d\d/.test(e?.message || '');
        if (rejected || attempt >= SAVE_RETRY_MS.length) throw e;
        await sleep(SAVE_RETRY_MS[attempt]);
        if (state.uid !== uid) throw e;
      }
    }
  }

  async function applyRecalls(items, uid = state.uid) {
    if (!items || items.length === 0) return;
    const { res } = await saveWithRetry('/api/v1/zalo/messages/recalls', items, uid);
    for (const threadId of res?.threads || []) {
      sendToRenderer('zalo-message-received', { recall: true, conversation: { thread_id: threadId } });
    }
  }

  function knownUntil(threadId) {
    if (!lastKnownAt.has(threadId)) {
      const asked = backendRequest('GET', `/api/v1/zalo/conversations/${encodeURIComponent(threadId)}`)
        .then((conv) => String(conv?.last_message_at || ''))
        .catch(() => '');
      lastKnownAt.set(threadId, asked);
    }
    return lastKnownAt.get(threadId);
  }

  /** One message from Zalo (live or old) into the database; null when it is a recall or belongs to no chat. */
  async function saveMessage(msg, uid, { history = false } = {}) {
    const recalls = recallItemsFromContent(msg?.data?.msgType, msg?.data?.content);
    if (recalls) {
      await applyRecalls(recalls, uid);
      return null;
    }
    // zca-js knows our own messages by sender "0"; a history may carry our real id instead.
    const byId = !msg.isSelf && !!uid && String(msg?.data?.uidFrom || '') === uid;
    const mine = msg.isSelf || byId;
    const parsed = parseIncomingMessage(
      byId ? { ...msg, isSelf: true, threadId: msg.type === ThreadType.Group ? msg.threadId : msg.data.idTo } : msg
    );
    if (!parsed.thread_id) return null;
    // Asked before a live message is saved too: it would move the time.
    const before = await knownUntil(parsed.thread_id);
    if (history) Object.assign(parsed, { is_history: true, unread_after: before });
    const endpoint = mine ? '/api/v1/zalo/messages/outgoing' : '/api/v1/zalo/messages/incoming';
    return { parsed, ...(await saveWithRetry(endpoint, parsed, uid)) };
  }

  /** Messages Zalo gives back after a gap, oldest first so unread counts and previews end up right. */
  async function saveHistory(messages, uid) {
    const ts = (m) => Number(m?.data?.ts || 0);
    let inserted = 0;
    let failed = 0;
    let changed = false;
    for (const msg of [...messages].sort((a, b) => ts(a) - ts(b))) {
      if (state.uid !== uid) break;
      try {
        const saved = await saveMessage(msg, uid, { history: true });
        if (saved?.res && !saved.res.duplicate) {
          changed = true;
          if (!saved.res.updated) inserted += 1;
        }
      } catch (e) {
        failed += 1;
        log(`Old message not saved (${msg?.data?.msgType || ''} ${msg?.data?.msgId || ''}): ${e.message}`);
      }
    }
    if (changed) sendToRenderer('zalo-message-received', { history: true });
    return { inserted, failed };
  }

  async function attachConnectedApi(connectedApi, { autoSyncMessages = false } = {}) {
    if (api && api !== connectedApi) stopListener();
    api = connectedApi;
    const isCurrent = () => api === connectedApi;
    groupFetchedAt.clear();
    lastKnownAt.clear();
    let uid = '';
    let displayName = '';
    let avatar = '';
    let phone = '';

    try {
      uid = String(api.getOwnId?.() || '');
      const info = await withTimeout(Promise.resolve(connectedApi.fetchAccountInfo?.()), 15000, 'timeout');
      const profile = info?.profile || info || {};
      displayName = String(profile.displayName || profile.zaloName || '');
      avatar = String(profile.avatar || '');
      phone = String(profile.phoneNumber || '');
      if (!uid && profile.userId) uid = String(profile.userId);
    } catch (e) {
      log(`fetchAccountInfo warning: ${e.message}`);
      if (uid && uid === state.uid) ({ displayName, avatar, phone } = state);
    }
    if (!isCurrent()) return;

    state = {
      status: 'connected',
      uid,
      displayName,
      phone,
      avatar,
      lastError: '',
    };
    await syncSessionToBackend();
    emitState();

    const listener = connectedApi.listener;

    listener.on('connected', () => {
      if (!isCurrent()) return;
      listenerConnected = true;
      log('Zalo listener connected');
      reconnector.opened();
    });

    // Only once Zalo has set the connection up: it was seen closing sockets as NOT_AUTHENTICATED within
    // milliseconds of opening, which is when this used to be sent.
    listener.once('cipher_key', () => {
      if (!isCurrent()) return;
      // Zalo never re-sends what arrived while we were away: ask for the recent messages on every (re)connect.
      // Answered by `old_messages`; the ones already stored are skipped.
      try {
        listener.requestOldMessages?.(ThreadType.User);
        listener.requestOldMessages?.(ThreadType.Group);
      } catch (e) {
        log(`requestOldMessages warning: ${e.message}`);
      }
      catchUpWatched(isCurrent);
      // Ask once for the recent reactions Zalo keeps (what Zalo Web shows on open); answered by `old_reactions`.
      try {
        listener.requestOldReactions?.(ThreadType.User);
        listener.requestOldReactions?.(ThreadType.Group);
      } catch (e) {
        log(`requestOldReactions warning: ${e.message}`);
      }
    });

    const saveReactions = async (reactions) => {
      const ownId = String(connectedApi.getOwnId?.() || state.uid || '');
      const items = reactions.flatMap((r) => reactionItems(r, ownId));
      if (items.length === 0) return;
      const res = await backendRequest('POST', '/api/v1/zalo/reactions', items);
      if (Number(res?.changed || 0) > 0) {
        for (const threadId of new Set(items.map((it) => it.thread_id))) {
          sendToRenderer('zalo-message-received', { reaction: true, conversation: { thread_id: threadId } });
        }
      }
    };

    const queueReactions = (reactions) => {
      const saved = reactionQueue.then(() => saveReactions(reactions));
      reactionQueue = saved.catch(() => {});
      return saved;
    };

    listener.on('reaction', async (reaction) => {
      if (!isCurrent()) return;
      try {
        await queueReactions([reaction]);
        if (reaction.isSelf) {
          for (const it of reactionItems(reaction, '1')) ownReactionWaiters.get(it.msg_id)?.shift()?.();
        }
      } catch (e) {
        log(`Reaction error: ${e.message}`);
      }
    });

    listener.on('old_reactions', async (reactions) => {
      if (!isCurrent() || !Array.isArray(reactions)) return;
      try {
        await queueReactions(reactions);
      } catch (e) {
        log(`Old reactions error: ${e.message}`);
      }
    });

    listener.on('group_event', async (event) => {
      if (!isCurrent()) return;
      try {
        const ownId = String(connectedApi.getOwnId?.() || state.uid || '');
        const effect = groupEventEffect(event, ownId);
        if (!effect) return;
        dropGroup(effect.threadId);
        const path = `/api/v1/zalo/conversations/${encodeURIComponent(effect.threadId)}`;
        if (effect.left !== null) await backendRequest('POST', `${path}/left`, { left: effect.left }).catch(() => {});
        if (effect.name) await backendRequest('PATCH', path, { display_name: effect.name }).catch(() => {});
        sendToRenderer('zalo-message-received', { group: true, conversation: { thread_id: effect.threadId } });
      } catch (e) {
        log(`Group event error: ${e.message}`);
      }
    });

    listener.on('undo', async (undo) => {
      if (!isCurrent()) return;
      try {
        await applyRecalls(undoItems(undo));
      } catch (e) {
        log(`Undo error: ${e.message}`);
      }
    });

    // Zalo does not document these events: keep a few raw samples in the log to check the parsing.
    let receiptSamples = 0;
    const saveReceipts = async (events, kind) => {
      if (receiptSamples < 5) {
        receiptSamples += 1;
        try {
          log(`Zalo ${kind} sample: ${JSON.stringify(events).slice(0, 600)}`);
        } catch {}
      }
      const ownId = String(connectedApi.getOwnId?.() || state.uid || '');
      const items = receiptItems(events, kind, ownId, memberName);
      if (items.length === 0) return;
      const res = await backendRequest('POST', '/api/v1/zalo/receipts', items);
      if (Number(res?.changed || 0) > 0) {
        for (const threadId of new Set(items.map((it) => it.thread_id))) {
          sendToRenderer('zalo-message-received', { receipt: true, conversation: { thread_id: threadId } });
        }
      }
    };

    listener.on('seen_messages', async (events) => {
      if (!isCurrent()) return;
      try {
        await saveReceipts(events, 'seen');
      } catch (e) {
        log(`Seen error: ${e.message}`);
      }
    });

    listener.on('delivered_messages', async (events) => {
      if (!isCurrent()) return;
      try {
        await saveReceipts(events, 'delivered');
      } catch (e) {
        log(`Delivered error: ${e.message}`);
      }
    });

    listener.on('old_messages', async (messages, type) => {
      if (!isCurrent() || !Array.isArray(messages)) return;
      const res = await saveHistory(messages, uid);
      log(`Missed ${type === ThreadType.Group ? 'group' : 'user'} messages: received ${messages.length}, new ${res.inserted}, failed ${res.failed}`);
    });

    listener.on('message', async (msg) => {
      if (!isCurrent()) return;
      try {
        const saved = await saveMessage(msg, uid);
        if (!saved) return;
        const { parsed, res } = saved;
        // A repeat is not redrawn, unless the save was retried: its first try may have gone through unnoticed.
        if (res && (!res.duplicate || saved.retried)) {
          sendToRenderer('zalo-message-received', res);
          const conv = res.conversation;
          if (!msg.isSelf && conv && conv.driver_id && !isAppFocused() && Notification?.isSupported?.()) {
            const title = `Zalo tài xế: ${conv.driver_name || conv.display_name}`;
            const body = parsed.content || (parsed.msg_type === 'image' ? 'Đã gửi một hình ảnh' : 'Tin nhắn mới');
            const n = new Notification({ title, body });
            n.on('click', () => {
              showMainWindow();
              sendToRenderer('zalo-open-thread', { threadId: parsed.thread_id });
            });
            n.show();
          }
        }
      } catch (e) {
        log(`Incoming message lost (${msg?.data?.msgType || ''} ${msg?.data?.msgId || ''}): ${e.message}`);
      }
    });

    // zca-js's own retry covers only some close codes and reuses the old login, so it stays off: we log in
    // again with the saved session instead (see zalo_reconnect.js).
    listener.on('closed', async (code, reason) => {
      if (!isCurrent()) return;
      log(`Zalo listener closed (${code}): ${reason || ''}`);
      api = null;
      listenerConnected = false;
      listenerStarted = false;
      await connectionLost(closeKind(code, reason), `mã ${code}`);
    });

    listener.on('error', (err) => {
      if (!isCurrent()) return;
      log(`Zalo listener error: ${err?.message || err}`);
    });

    startListener(connectedApi);

    if (contactsSyncedFor && contactsSyncedFor === uid && !autoSyncMessages) return;

    // Run post-login sync strictly sequentially: wait listener -> syncContacts -> syncMessagesFromPhone
    (async () => {
      try {
        await ensureListenerConnected();
        sendToRenderer('zalo-sync-progress', { stage: 'syncing_contacts', message: 'Đang đồng bộ danh bạ & nhóm Zalo...' });
        const contactRes = await syncContacts();
        contactsSyncedFor = uid;
        sendToRenderer('zalo-sync-progress', {
          stage: 'contacts_done',
          message: `Đã đồng bộ ${contactRes?.synced || 0} bạn bè & nhóm.`,
        });
        if (autoSyncMessages) {
          await syncMessagesFromPhone();
        } else {
          sendToRenderer('zalo-sync-progress', { stage: 'done', message: 'Hoàn tất kết nối.' });
        }
      } catch (e) {
        log(`Sequential post-login sync warning: ${e.message}`);
        sendToRenderer('zalo-sync-progress', { stage: 'error', message: e?.message || 'Lỗi đồng bộ dữ liệu' });
      }
    })();
  }

  async function syncContacts() {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const items = [];
    try {
      const friends = await api.getAllFriends?.();
      if (Array.isArray(friends)) {
        for (const f of friends) {
          if (!f?.userId) continue;
          items.push({
            thread_id: String(f.userId),
            thread_type: 'user',
            display_name: String(f.displayName || f.zaloName || f.username || f.userId),
            avatar: String(f.avatar || ''),
            phone: String(f.phoneNumber || ''),
          });
        }
      }
    } catch (e) {
      log(`getAllFriends warning: ${e.message}`);
    }

    try {
      const groupsRes = await api.getAllGroups?.();
      const groupIds = Object.keys(groupsRes?.gridVerMap || {});
      if (groupIds.length > 0 && api.getGroupInfo) {
        for (let i = 0; i < groupIds.length; i += 40) {
          const chunk = groupIds.slice(i, i + 40);
          const infoRes = await api.getGroupInfo(chunk);
          const map = infoRes?.gridInfoMap || {};
          for (const gid of chunk) {
            const g = map[gid];
            items.push({
              thread_id: String(gid),
              thread_type: 'group',
              display_name: String(g?.name || `Nhóm ${gid}`),
              avatar: String(g?.avt || g?.fullAvt || ''),
              phone: '',
              // for the stacked picture of a group without its own: its size and a few members' faces
              member_count: Number(g?.totalMember || (g?.memVerList || []).length || 0),
              member_avatars: (g?.currentMems || [])
                .map((m) => String(m?.avatar || ''))
                .filter((a) => /^https:\/\//i.test(a))
                .slice(0, 4),
            });
          }
        }
      }
    } catch (e) {
      log(`getAllGroups warning: ${e.message}`);
    }

    if (items.length > 0) {
      await backendRequest('POST', '/api/v1/zalo/conversations/batch', items);
      sendToRenderer('zalo-message-received', { synced: items.length });
    }
    return { synced: items.length };
  }

  async function ensureListenerConnected() {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    if (listenerConnected) return;
    const target = api;
    await new Promise((resolve, reject) => {
      const onConn = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        target.listener.removeListener('connected', onConn);
        reject(new Error('Không thể kết nối WebSocket Zalo (timeout)'));
      }, 15000);
      target.listener.once('connected', onConn);
      // attachConnectedApi already started the socket; only start it here if nothing has.
      if (!listenerStarted) {
        try {
          startListener(target);
        } catch (e) {
          clearTimeout(timer);
          target.listener.removeListener('connected', onConn);
          reject(e);
        }
      }
    });
  }

  // `days` widens the window past zca-js's default (14 days) to pull older history from the phone.
  async function syncMessagesFromPhone({ days } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    if (typeof api.syncMessages !== 'function') {
      throw new Error('Phiên bản zca-js hiện tại không hỗ trợ đồng bộ từ điện thoại');
    }

    try {
      await ensureListenerConnected();
      const ownId = String(api.getOwnId?.() || state.uid || '');
      sendToRenderer('zalo-sync-progress', { stage: 'waiting_phone', message: 'Vui lòng mở Zalo trên điện thoại và bấm Xác nhận đồng bộ...' });

      const res = await api.syncMessages({
        deviceName: 'Auto Read PDF Pro',
        messages: true,
        ...(Number(days) > 0 ? { from: Date.now() - Math.min(Number(days), 365) * 86400000 } : {}),
        confirmTimeout: 120000,
        batchTimeout: 60000,
        onProgress: (p) => {
          if (p.type === 'device_status') {
            sendToRenderer('zalo-sync-progress', {
              stage: 'waiting_phone',
              message: `Trạng thái điện thoại: ${p.status} — vui lòng mở Zalo trên điện thoại để xác nhận.`,
            });
          } else if (p.type === 'conversations') {
            sendToRenderer('zalo-sync-progress', {
              stage: 'syncing',
              message: `Đang nhận ${p.total} cuộc hội thoại từ điện thoại...`,
            });
          } else if (p.type === 'messages') {
            sendToRenderer('zalo-sync-progress', {
              stage: 'syncing',
              message: `Đang đồng bộ ${p.conversations}/${p.totalConversations} hội thoại (${p.messages} tin nhắn)...`,
            });
          }
        },
      });

      const batch = [];
      const recalls = [];
      const userThreadsToResolve = new Set();
      for (const conv of res?.conversations || []) {
        const tid = String(conv?.threadId || '');
        if (!tid) continue;
        const tType = conv.type === ThreadType.Group ? 'group' : 'user';
        if (tType === 'user') userThreadsToResolve.add(tid);
        for (const m of conv.messages || []) {
          const msgId = m.msgId && m.msgId !== '0' ? String(m.msgId) : String(m.cliMsgId || '');
          const uidFrom = String(m.uidFrom || '');
          const isSelf = !!ownId && uidFrom === ownId;
          const recalled = recallItemsFromContent(m.msgType, m.content);
          if (recalled) {
            recalls.push(...recalled);
            continue;
          }
          if (isSyncedRecall(m)) {
            // Stored without text (the phone no longer has it); a copy received earlier keeps its content.
            recalls.push({ msg_id: msgId, cli_msg_id: cleanId(m.cliMsgId) });
            batch.push({
              ...syncedMeta(m),
              thread_id: tid,
              msg_id: msgId || undefined,
              thread_type: tType,
              direction: isSelf ? 'out' : 'in',
              sender_id: uidFrom,
              sender_name: '',
              msg_type: 'text',
              content: '',
              created_at: formatTs(m.ts),
            });
            continue;
          }
          const parsed = parseSyncedMessage(m);
          batch.push({
            ...syncedMeta(m, parsed.msgType === 'text' ? parsed.content : ''),
            call_json: parsed.call
              ? JSON.stringify({ video: parsed.call.video, missed: parsed.call.missed, group: parsed.call.group, duration: parsed.call.duration })
              : '',
            card_json: parsed.card ? JSON.stringify(parsed.card) : '',
            thread_id: tid,
            msg_id: msgId || undefined,
            thread_type: tType,
            direction: isSelf ? 'out' : 'in',
            sender_id: uidFrom,
            sender_name: '',
            msg_type: parsed.msgType,
            content: parsed.content,
            media_url: parsed.mediaUrl,
            media_checksum: parsed.checksum,
            created_at: formatTs(m.ts),
          });
        }
      }

      let inserted = 0;
      for (let i = 0; i < batch.length; i += 250) {
        const chunk = batch.slice(i, i + 250);
        const r = await backendRequest('POST', '/api/v1/zalo/messages/batch', chunk);
        inserted += Number(r?.inserted || 0);
      }
      // Recalls only after every original message from this sync has a row.
      if (recalls.length > 0) {
        await backendRequest('POST', '/api/v1/zalo/messages/recalls', recalls).catch((e) => log(`Sync recalls: ${e.message}`));
      }

      // Resolve display names & avatars for non-friend user threads
      if (userThreadsToResolve.size > 0 && typeof api.getUserInfo === 'function') {
        const uids = [...userThreadsToResolve];
        const profileUpdates = [];
        for (let i = 0; i < uids.length; i += 30) {
          try {
            const infoRes = await api.getUserInfo(uids.slice(i, i + 30));
            const profiles = infoRes?.changed_profiles || {};
            for (const [uid, p] of Object.entries(profiles)) {
              if (!p) continue;
              profileUpdates.push({
                thread_id: String(uid),
                thread_type: 'user',
                display_name: String(p.displayName || p.zaloName || ''),
                avatar: String(p.avatar || ''),
                phone: String(p.phoneNumber || ''),
              });
            }
          } catch {}
        }
        if (profileUpdates.length > 0) {
          await backendRequest('POST', '/api/v1/zalo/conversations/batch', profileUpdates).catch(() => {});
        }
      }

      sendToRenderer('zalo-sync-progress', { stage: 'done', message: `Đã đồng bộ ${inserted} tin nhắn mới.` });
      sendToRenderer('zalo-message-received', { history: true });
      return { conversations: (res?.conversations || []).length, inserted };
    } catch (e) {
      const errMsg = e?.message || String(e);
      log(`syncMessagesFromPhone error: ${errMsg}`);
      sendToRenderer('zalo-sync-progress', { stage: 'error', message: `Lỗi đồng bộ: ${errMsg}` });
      throw new Error(errMsg);
    }
  }

  /** The newest messages of a group, from Zalo's cloud: fills what was missed. Asked again only after a while. */
  async function fetchGroupHistory(groupId) {
    const id = String(groupId || '');
    if (!api || !id || typeof api.getCloudMessage !== 'function') return { inserted: 0 };
    if (Date.now() - (groupFetchedAt.get(id) ?? -Infinity) < GROUP_FETCH_GAP_MS) return { inserted: 0 };
    groupFetchedAt.set(id, Date.now());
    const uid = state.uid;
    try {
      const page = await api.getCloudMessage(id);
      const res = await saveHistory(page?.groupMsgs || [], uid);
      if (res.inserted || res.failed) log(`Group history: received ${page.groupMsgs.length}, new ${res.inserted}, failed ${res.failed}`);
      return { inserted: res.inserted };
    } catch (e) {
      groupFetchedAt.delete(id);
      log(`Group history error: ${e.message}`);
      throw e;
    }
  }

  /** Groups read for fuel reports or bookings must be complete, and their reports read, without anyone opening them. */
  async function catchUpWatched(isCurrent) {
    try {
      const res = await backendRequest('GET', '/api/v1/zalo/conversations?limit=500');
      const groups = (res?.items || []).filter(
        (c) => c.thread_type === 'group' && !c.left_at && (c.watch_fuel || c.watch_urea || c.watch_booking)
      );
      for (const g of groups) {
        if (!isCurrent()) return;
        await fetchGroupHistory(g.thread_id).catch(() => {});
        await sleep(randomSafeDelayMs());
      }
    } catch (e) {
      log(`Watched groups warning: ${e.message}`);
    }
    if (!isCurrent()) return;
    // Messages saved but never read into the fuel log, and photos that failed while the network was down.
    try {
      const res = await backendRequest('POST', '/api/v1/fuel/catch-up', undefined, 60000);
      if (res?.added || res?.photos) log(`Fuel catch-up: ${res.added} new rows, ${res.photos} photos read again`);
    } catch (e) {
      log(`Fuel catch-up warning: ${e.message}`);
    }
  }

  /** Not connected any more: try again by ourselves, or say what the user has to do. */
  async function connectionLost(kind, detail) {
    const retrying = reconnector.failed(kind);
    // The app started without a network: keep showing the chats of the account that was logged in.
    if (retrying && !state.uid) {
      const known = await backendRequest('GET', '/api/v1/zalo/session').catch(() => null);
      if (known?.uid) {
        state = { ...state, uid: known.uid, displayName: known.display_name || '', phone: known.phone || '', avatar: known.avatar || '' };
      }
    }
    if (api) return; // connected again meanwhile
    if (retrying) {
      state = { ...state, status: 'disconnected', lastError: `Mất kết nối Zalo (${detail}). Đang tự kết nối lại...` };
    } else if (kind === 'kicked') {
      state = {
        ...state,
        status: 'disconnected',
        lastError: 'Phiên Zalo bị ngắt do đăng nhập ở nơi khác. Bấm "Kết nối lại" hoặc quét lại QR.',
      };
    } else {
      state = {
        status: 'disconnected', uid: '', displayName: '', phone: '', avatar: '',
        lastError: 'Phiên Zalo đã hết hạn hoặc bị đăng xuất (có thể do đăng nhập Zalo Web/PC ở nơi khác), vui lòng quét mã QR.',
      };
    }
    if (!retrying || state.uid) await syncSessionToBackend();
    emitState();
    if (!retrying && !isAppFocused() && Notification?.isSupported?.()) {
      const n = new Notification({ title: 'Zalo đã ngừng nhận tin', body: state.lastError });
      n.on('click', () => showMainWindow());
      n.show();
    }
  }

  async function restoreSession() {
    if (api) return getState();
    if (connectPromise) return connectPromise;
    const creds = readSavedCredentials();
    if (!creds) return getState();
    const mine = session;
    connectPromise = (async () => {
      try {
        const zalo = new ZaloClass({ selfListen: true, checkUpdate: false });
        const restoredApi = await withTimeout(zalo.login(creds), 45000, 'Zalo không phản hồi');
        if (mine !== session) return getState();
        await attachConnectedApi(restoredApi);
        log('Restored Zalo session successfully');
      } catch (e) {
        if (mine !== session) return getState();
        const kind = loginErrorKind(e);
        log(`Zalo session restore failed (${kind}): ${e.message}`);
        stopListener();
        await connectionLost(kind, kind === 'refused' ? 'Zalo từ chối phiên' : 'lỗi mạng');
      }
      return getState();
    })().finally(() => {
      connectPromise = null;
    });
    return connectPromise;
  }

  /** The computer woke up: the socket is probably dead without anyone having noticed. */
  function checkConnection() {
    if (api) socketWatch?.checkNow();
    else reconnector.retryNow();
  }

  /** Messages are being followed (or will be again shortly): closing the window must not end that. */
  function isTracking() {
    return !!(api || connectPromise || reconnector.waiting);
  }

  async function loginQR() {
    // A restore still running (app start, backend restart) may connect on its own: wait for it rather
    // than racing it with a second login.
    if (connectPromise) await connectPromise.catch(() => {});
    if (api) return getState();
    const wasRetrying = reconnector.waiting;
    reconnector.cancel();
    stopListener();
    state = { ...state, status: 'qr_pending', lastError: '' };
    emitState();

    try {
      const zalo = new ZaloClass({ selfListen: true, checkUpdate: false });
      let capturedCreds = null;
      const loggedInApi = await zalo.loginQR(
        { userAgent: DEFAULT_USER_AGENT, language: 'vi' },
        (event) => {
          if (event.type === LoginQRCallbackEventType.QRCodeGenerated) {
            sendToRenderer('zalo-qr', {
              stage: 'generated',
              image: `data:image/png;base64,${event.data.image}`,
            });
          } else if (event.type === LoginQRCallbackEventType.QRCodeScanned) {
            sendToRenderer('zalo-qr', {
              stage: 'scanned',
              displayName: event.data?.display_name || '',
              avatar: event.data?.avatar || '',
            });
          } else if (event.type === LoginQRCallbackEventType.QRCodeExpired) {
            sendToRenderer('zalo-qr', { stage: 'expired' });
          } else if (event.type === LoginQRCallbackEventType.QRCodeDeclined) {
            sendToRenderer('zalo-qr', { stage: 'declined' });
          } else if (event.type === LoginQRCallbackEventType.GotLoginInfo) {
            capturedCreds = event.data;
          }
        }
      );

      if (capturedCreds) {
        saveCredentials(capturedCreds);
      } else {
        const cookie = await loggedInApi.getCookie?.();
        const ctx = loggedInApi.getContext?.();
        if (cookie && ctx?.imei) {
          saveCredentials({
            cookie: typeof cookie.toJSON === 'function' ? cookie.toJSON().cookies : cookie,
            imei: ctx.imei,
            userAgent: ctx.userAgent || DEFAULT_USER_AGENT,
          });
        }
      }

      await attachConnectedApi(loggedInApi, { autoSyncMessages: true });
      return getState();
    } catch (e) {
      log(`Zalo QR login failed: ${e.message}`);
      state = { ...state, status: 'error', lastError: e.message || 'Đăng nhập QR thất bại' };
      // The QR window was opened while we were reconnecting and then left: go on with the saved session.
      if (wasRetrying && !api) reconnector.failed('lost');
      await syncSessionToBackend();
      emitState();
      throw e;
    }
  }

  async function logout() {
    session += 1;
    reconnector.cancel();
    contactsSyncedFor = '';
    try {
      if (api?.logout) await api.logout().catch(() => {});
    } finally {
      stopListener();
      clearCredentials();
      state = { status: 'disconnected', uid: '', displayName: '', phone: '', avatar: '', lastError: '' };
      try {
        await backendRequest('POST', '/api/v1/zalo/logout', {});
      } catch (e) {
        await syncSessionToBackend();
      }
      emitState();
    }
    return getState();
  }

  async function sendMessage({
    threadId, threadType = 'user', text, bookingNo = '', displayName = '', phone = '', quoteMessageId = null, mentions = [],
  }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('Nội dung tin nhắn trống');

    const zType = threadType === 'group' ? ThreadType.Group : ThreadType.User;
    let quote = null;
    let quoteRecord = null;
    if (quoteMessageId) {
      const ref = await messageRef(quoteMessageId);
      quote = buildQuote(ref);
      if (!quote) throw new Error('Không trả lời được tin này trên Zalo (thiếu mã tin). Hãy đồng bộ lại rồi thử lại.');
      quoteRecord = { msg_id: ref.msg_id, cli_msg_id: ref.cli_msg_id, sender_id: ref.sender_id, sender_name: ref.sender_name, text: ref.content };
    }
    // Positions are taken on the final (trimmed) text; Zalo only accepts mentions in groups.
    const ranges = threadType === 'group' ? buildMentions(cleanText, mentions) : [];
    const payload = quote || ranges.length
      ? { msg: cleanText, ...(quote ? { quote } : {}), ...(ranges.length ? { mentions: ranges } : {}) }
      : cleanText;
    const res = await api.sendMessage(payload, String(threadId), zType);
    const msgId = res?.message?.msgId ? String(res.message.msgId) : `local_${Date.now()}`;

    const recorded = await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
      thread_id: String(threadId),
      msg_id: msgId,
      thread_type: threadType,
      display_name: displayName,
      phone,
      msg_type: 'text',
      content: cleanText,
      booking_no: bookingNo || '',
      status: 'sent',
      quote_json: quoteRecord ? JSON.stringify(quoteRecord) : '',
      mentions_json: ranges.length ? JSON.stringify(ranges.map(({ uid, pos, len }) => ({ uid, pos, len }))) : '',
    });
    sendToRenderer('zalo-message-received', recorded);
    return recorded;
  }

  // One encrypted call to a Zalo service zca-js has no function for (see pinTopicFor). `withImei` adds the device id
  // the group board asks for; a GET carries the params in the query, a POST in the body.
  function boardRequest({ service, path: apiPath, method = 'GET', params, withImei = false }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    if (!api.appBoardRequest) {
      const target = api;
      target.custom('appBoardRequest', async ({ ctx, utils, props }) => {
        const base = target.zpwServiceMap?.[props.service]?.[0];
        if (!base) throw new Error('Zalo chưa cấp địa chỉ cho bảng ghim');
        const body = props.withImei ? { ...props.params, imei: ctx.imei } : props.params;
        const encrypted = utils.encodeAES(JSON.stringify(body));
        if (!encrypted) throw new Error('Không mã hoá được yêu cầu');
        const res = props.method === 'POST'
          ? await utils.request(utils.makeURL(`${base}${props.path}`), { method: 'POST', body: new URLSearchParams({ params: encrypted }) })
          : await utils.request(utils.makeURL(`${base}${props.path}`, { params: encrypted }), { method: 'GET' });
        return utils.resolve(res);
      });
    }
    return api.appBoardRequest({ service, path: apiPath, method, params, withImei }).then(
      (res) => {
        log(`[pin] ${apiPath} ok: ${JSON.stringify(res).slice(0, 600)}`);
        return res;
      },
      (e) => {
        log(`[pin] ${apiPath} failed: ${e?.code ?? ''} ${e?.message || e}`);
        throw e;
      },
    );
  }

  async function zaloPinBoard(threadId, isGroup) {
    const res = isGroup
      ? await boardRequest({ service: 'group_board', path: '/api/board/pin/list', params: { groupId: threadId, boardVersion: 0 }, withImei: true })
      : await boardRequest({ service: 'friend_board', path: '/api/friendboard/list', params: { conversationId: threadId, version: 0 }, withImei: true });
    return pinBoardFromResponse(res);
  }

  async function savePins(threadId, pins) {
    return backendRequest('POST', `/api/v1/zalo/conversations/${encodeURIComponent(threadId)}/pins/zalo-sync`,
      pins.map((p) => ({ msg_id: p.msg_id, cli_msg_id: p.cli_msg_id })));
  }

  /** Read the chat's pins from Zalo and match the app's to them. Returns the app's pins of the chat. */
  async function syncPins({ threadId, threadType = 'user' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const board = await zaloPinBoard(String(threadId), threadType === 'group');
    return savePins(String(threadId), pinnedMessagesOf(board.topics));
  }

  /**
   * Pin (or unpin) a message on Zalo, then in the app. A message Zalo cannot pin is refused with `appOnly`, so the
   * caller can pin it in the app alone.
   */
  async function setPinned({ messageId, pinned }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const ref = await messageRef(messageId);
    const threadId = String(ref.thread_id);
    const isGroup = ref.thread_type === 'group';
    const board = await zaloPinBoard(threadId, isGroup);
    let pins = pinnedMessagesOf(board.topics);
    const current = pins.find((p) => samePinnedMessage(p, ref));
    if (pinned && !current) {
      const topic = pinTopicFor(ref, state.uid, state.displayName);
      if (!topic) {
        const err = new Error('Loại tin này chưa ghim được lên Zalo.');
        err.appOnly = true;
        throw err;
      }
      if (!isGroup && board.topics.length >= PIN_LIMIT_ONE_ONE) {
        throw new Error(`Zalo chỉ cho ghim tối đa ${PIN_LIMIT_ONE_ONE} tin trong một cuộc trò chuyện. Bỏ bớt một tin ghim rồi thử lại.`);
      }
      const sent = { ...topic, params: JSON.stringify(topic.params), pinAct: 1 };
      if (isGroup) {
        await boardRequest({ service: 'group_board', path: '/api/board/topic/createv2', method: 'POST', withImei: true,
          params: { grid: threadId, ...sent, src: 1 } });
      } else {
        await boardRequest({ service: 'friend_board', path: '/api/friendboard/create',
          params: { conversationId: threadId, topic: { ...sent, src: -1 }, version: board.version, lang: 'vi' } });
      }
    } else if (!pinned && current) {
      const topic = { topicId: current.topicId, topicType: current.topicType };
      if (isGroup) {
        await boardRequest({ service: 'group_board', path: '/api/board/unpinv2', withImei: true,
          params: { grid: threadId, topic, boardVersion: board.version } });
      } else {
        await boardRequest({ service: 'friend_board', path: '/api/friendboard/multi_unpin',
          params: { conversationId: threadId, topics: [topic], version: board.version, lang: 'vi' } });
      }
    }
    // Zalo's own list decides what the app shows: a pin made on the phone appears, one removed there goes. Zalo took
    // the command (it did not throw), so a list that does not show it yet is not a refusal: keep the app in step.
    pins = pinnedMessagesOf((await zaloPinBoard(threadId, isGroup)).topics);
    const result = await savePins(threadId, pins);
    if (pinned && !pins.some((p) => samePinnedMessage(p, ref))) {
      log(`[pin] message ${messageId} sent to Zalo but not in its list yet`);
      await backendRequest('POST', `/api/v1/zalo/messages/${Number(messageId)}/pin`, { on_zalo: true });
      return backendRequest('GET', `/api/v1/zalo/conversations/${encodeURIComponent(threadId)}/pins`);
    }
    if (!pinned && pins.some((p) => samePinnedMessage(p, ref))) throw new Error('Zalo chưa bỏ ghim tin này, hãy thử lại.');
    if (!pinned) await backendRequest('DELETE', `/api/v1/zalo/messages/${Number(messageId)}/pin`);
    return pinned ? result : backendRequest('GET', `/api/v1/zalo/conversations/${encodeURIComponent(threadId)}/pins`);
  }

  async function messageRef(messageId) {
    const ref = await backendRequest('GET', `/api/v1/zalo/messages/${Number(messageId)}/zalo-ref`);
    if (!ref || !ref.msg_id) throw new Error('Không tìm thấy tin nhắn');
    return ref;
  }

  const zType = (t) => (t === 'group' ? ThreadType.Group : ThreadType.User);

  // Our own reaction; an empty icon takes it back. The listener's echo saves it (with its event id, so it counts
  // once); only when no echo comes is it saved here.
  async function react({ messageId, icon = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const ref = await messageRef(messageId);
    if (!ref.cli_msg_id) throw new Error('Tin này không thả cảm xúc được trên Zalo (thiếu mã tin).');
    const key = String(ref.msg_id);
    let onEcho;
    const echoed = new Promise((resolve) => { onEcho = () => resolve(true); });
    ownReactionWaiters.set(key, [...(ownReactionWaiters.get(key) || []), onEcho]);
    let seen = false;
    try {
      await api.addReaction(String(icon || ''), {
        data: { msgId: key, cliMsgId: String(ref.cli_msg_id) },
        threadId: String(ref.thread_id),
        type: zType(ref.thread_type),
      });
      seen = await Promise.race([echoed, new Promise((resolve) => setTimeout(() => resolve(false), REACTION_ECHO_MS))]);
    } finally {
      const left = (ownReactionWaiters.get(key) || []).filter((fn) => fn !== onEcho);
      if (left.length > 0) ownReactionWaiters.set(key, left);
      else ownReactionWaiters.delete(key);
    }
    if (seen) return { ok: true };
    const ownId = String(api.getOwnId?.() || state.uid || '');
    await backendRequest('POST', '/api/v1/zalo/reactions', [
      { msg_id: String(ref.msg_id), thread_id: String(ref.thread_id), sender_id: ownId, icon: String(icon || ''), created_at: formatTs(Date.now()) },
    ]);
    sendToRenderer('zalo-message-received', { reaction: true, conversation: { thread_id: ref.thread_id } });
    return { ok: true };
  }

  async function recall({ messageId }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const ref = await messageRef(messageId);
    if (ref.direction !== 'out') throw new Error('Chỉ thu hồi được tin do mình gửi.');
    if (!ref.cli_msg_id) throw new Error('Tin này không thu hồi được trên Zalo (thiếu mã tin).');
    await api.undo({ msgId: String(ref.msg_id), cliMsgId: String(ref.cli_msg_id) }, String(ref.thread_id), zType(ref.thread_type));
    await backendRequest('POST', `/api/v1/zalo/messages/${Number(messageId)}/recalled`);
    sendToRenderer('zalo-message-received', { recall: true, conversation: { thread_id: ref.thread_id } });
    return { ok: true };
  }

  // Text only (zca-js forwardMessage); one call per thread type. Zalo answers with a client id per copy (a
  // timestamp, not the target), so the copies are not recorded here: the listener's selfListen echo of each one
  // records it in its real chat.
  async function forward({ messageId, targets = [] }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const ref = await messageRef(messageId);
    const kind = forwardKind(ref);
    if (kind === 'text') return forwardText(api, String(ref.content), targets);
    if (!kind) throw new Error('Chưa chuyển tiếp được loại tin này (chỉ chữ, ảnh, link, nhãn dán).');
    // Zalo's forward carries text only: a photo, link or sticker goes out again as a copy, one chat at a time.
    let send;
    if (kind === 'sticker') {
      const [, , stickerId] = STICKER_TOKEN.exec(String(ref.content).trim());
      const [detail] = await api.getStickersDetail(Number(stickerId));
      if (!detail?.id || !detail?.type) throw new Error('Không lấy được thông tin nhãn dán từ Zalo.');
      const sticker = { id: Number(detail.id), cateId: Number(detail.cateId), type: Number(detail.type) };
      send = (threadId, type) => api.sendSticker(sticker, threadId, type);
    } else if (kind === 'link') {
      const link = String(ref.media_url);
      send = (threadId, type) => api.sendLink({ link }, threadId, type);
    } else {
      const photo = await forwardPhotoBytes(ref);
      send = (threadId, type) =>
        api.sendMessage(
          { msg: '', attachments: [{ data: photo.data, filename: photo.filename, metadata: { totalSize: photo.data.length } }] },
          threadId,
          type
        );
    }
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const threadId = String(t?.threadId || '');
      if (!threadId) continue;
      if (i > 0) await sleep(400);
      try {
        await send(threadId, zType(t.threadType));
        sent += 1;
      } catch (e) {
        failed += 1;
        log(`forward ${kind} to ${threadId} failed: ${e.message}`);
      }
    }
    return { sent, failed };
  }

  // A photo to forward: the archived copy when there is one (Zalo's link may have expired), else Zalo's link.
  async function forwardPhotoBytes(ref) {
    const sources = [];
    if (backendOrigin) sources.push(`${backendOrigin}/api/v1/zalo/messages/${Number(ref.id)}/file`);
    if (/^https?:/i.test(String(ref.media_url || ''))) sources.push(String(ref.media_url));
    for (const url of sources) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) continue;
        const data = Buffer.from(await res.arrayBuffer());
        if (data.length === 0) continue;
        const type = String(res.headers.get('content-type') || '');
        const ext = /png/i.test(type) ? 'png' : /webp/i.test(type) ? 'webp' : 'jpg';
        return { data, filename: `anh_chuyen_tiep.${ext}` };
      } catch {
        // try the next source
      }
    }
    throw new Error('Không tải được ảnh để chuyển tiếp (link Zalo có thể đã hết hạn).');
  }

  // Tell Zalo we read a chat up to its newest incoming message (what Zalo Web does when a chat is opened).
  async function sendSeen({ threadId }) {
    if (!api || !threadId) return { sent: false };
    const target = await backendRequest('GET', `/api/v1/zalo/conversations/${encodeURIComponent(String(threadId))}/seen-target`);
    if (!target || !target.msg_id) return { sent: false };
    const m = target.raw_meta || {};
    await api.sendSeenEvent(
      {
        msgId: String(target.msg_id),
        cliMsgId: String(target.cli_msg_id),
        uidFrom: String(m.uidFrom || ''),
        idTo: String(m.idTo || threadId),
        msgType: String(target.zalo_msg_type || 'webchat'),
        st: Number(m.st || 0),
        at: Number(m.at || 0),
        cmd: Number(m.cmd || 0),
        ts: String(m.ts || ''),
      },
      zType(target.thread_type)
    );
    return { sent: true, msgId: String(target.msg_id) };
  }

  // Groups as Zalo reports them (members with roles), cached 10 minutes; shared by the group panel, @mentions
  // and the "seen by" names. Any change made here or reported by a group event drops the cache entry.
  const memberCache = new Map();
  function memberName(threadId, uid) {
    const hit = memberCache.get(String(threadId));
    const m = hit?.info.members.find((x) => x.uid === String(uid));
    return m ? m.name : '';
  }
  async function loadGroup(groupId, refresh = false) {
    if (!api || !groupId) throw new Error('Chưa kết nối tài khoản Zalo');
    const key = String(groupId);
    const hit = memberCache.get(key);
    if (hit && !refresh && Date.now() - hit.at < 10 * 60 * 1000) return hit.info;
    const ownId = String(api.getOwnId?.() || state.uid || '');
    const res = await api.getGroupInfo(key);
    let info = groupInfoFromResponse(res, key, ownId, {});
    const profiles = {};
    for (let i = 0; i < info.missing.length; i += 50) {
      try {
        const r = await api.getGroupMembersInfo(info.missing.slice(i, i + 50));
        Object.assign(profiles, r?.profiles || {});
      } catch (e) {
        log(`getGroupMembersInfo warning: ${e.message}`);
      }
    }
    if (info.missing.length) info = groupInfoFromResponse(res, key, ownId, profiles);
    memberCache.set(key, { at: Date.now(), info });
    return info;
  }
  function dropGroup(groupId) {
    memberCache.delete(String(groupId));
  }
  // Members to @mention (everyone but us).
  async function getGroupMembers({ groupId, refresh = false } = {}) {
    if (!api || !groupId) return [];
    const ownId = String(api.getOwnId?.() || state.uid || '');
    const info = await loadGroup(groupId, refresh);
    return info.members.filter((m) => m.uid !== ownId).map(({ uid, name, avatar }) => ({ uid, name, avatar }));
  }

  async function groupInfo({ groupId, refresh = false } = {}) {
    return loadGroup(groupId, refresh);
  }

  const groupChanged = (groupId) => {
    dropGroup(groupId);
    sendToRenderer('zalo-message-received', { group: true, conversation: { thread_id: String(groupId) } });
  };

  async function createGroup({ name = '', memberIds = [] } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const members = [...new Set(memberIds.map(String).filter(Boolean))];
    if (members.length < 1) throw new Error('Chọn ít nhất 1 người để tạo nhóm.');
    const res = await api.createGroup({ name: String(name || '').trim() || undefined, members });
    const groupId = String(res?.groupId || '');
    if (!groupId) throw new Error('Zalo không trả về mã nhóm.');
    await backendRequest('POST', '/api/v1/zalo/conversations', {
      thread_id: groupId, thread_type: 'group', display_name: String(name || '').trim() || 'Nhóm mới',
    });
    groupChanged(groupId);
    return { groupId, errorMembers: (res?.errorMembers || []).map(String) };
  }

  async function renameGroup({ groupId, name } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Tên nhóm trống');
    await api.changeGroupName(clean, String(groupId));
    await backendRequest('PATCH', `/api/v1/zalo/conversations/${encodeURIComponent(String(groupId))}`, { display_name: clean });
    groupChanged(groupId);
    return { ok: true };
  }

  async function addGroupMembers({ groupId, memberIds = [] } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const res = await api.addUserToGroup(memberIds.map(String), String(groupId));
    groupChanged(groupId);
    return { errorMembers: (res?.errorMembers || []).map(String) };
  }

  async function removeGroupMembers({ groupId, memberIds = [] } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const res = await api.removeUserFromGroup(memberIds.map(String), String(groupId));
    groupChanged(groupId);
    return { errorMembers: (res?.errorMembers || []).map(String) };
  }

  async function setGroupDeputy({ groupId, memberId, on = true } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    if (on) await api.addGroupDeputy(String(memberId), String(groupId));
    else await api.removeGroupDeputy(String(memberId), String(groupId));
    groupChanged(groupId);
    return { ok: true };
  }

  async function leaveGroup({ groupId } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    await api.leaveGroup(String(groupId));
    await backendRequest('POST', `/api/v1/zalo/conversations/${encodeURIComponent(String(groupId))}/left`, { left: true });
    groupChanged(groupId);
    return { ok: true };
  }

  // Zalo friends to pick from (create group / add members), cached 10 minutes.
  let friendsCache = null;
  const profileCache = new Map();
  const PROFILE_TTL_MS = 5 * 60 * 1000;

  /** Someone's Zalo profile (name, avatar, cover, bio, phone when they share it), cached a few minutes. */
  async function getUserProfile({ uid, refresh = false } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const id = String(uid || '').trim();
    if (!/^\d+$/.test(id)) throw new Error('Mã người dùng Zalo không hợp lệ');
    const hit = profileCache.get(id);
    if (hit && !refresh && Date.now() - hit.at < PROFILE_TTL_MS) return hit.profile;
    const profile = pickProfile(await api.getUserInfo(id), id);
    if (!profile) throw new Error('Không lấy được hồ sơ Zalo của người này');
    profileCache.set(id, { at: Date.now(), profile });
    return profile;
  }

  async function listFriends({ refresh = false } = {}) {
    if (!api) return [];
    if (friendsCache && !refresh && Date.now() - friendsCache.at < 10 * 60 * 1000) return friendsCache.list;
    const res = await api.getAllFriends();
    const list = (Array.isArray(res) ? res : [])
      .map((u) => ({
        uid: String(u?.userId || ''),
        name: String(u?.displayName || u?.zaloName || ''),
        avatar: String(u?.avatar || ''),
        phone: String(u?.phoneNumber || ''),
      }))
      .filter((u) => u.uid && u.name);
    friendsCache = { at: Date.now(), list };
    return list;
  }

  const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

  // Files come from the renderer as bytes (no disk path needed). Each attachment is recorded right away
  // under the msgId Zalo returns; the self-echo from the listener later fills in its CDN link.
  async function sendFiles({ threadId, threadType = 'user', caption = '', files = [], displayName = '', phone = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    if (!Array.isArray(files) || files.length === 0) throw new Error('Chưa chọn tệp nào');
    const sources = files.map((f, i) => {
      const data = Buffer.from(f.data);
      let filename = String(f.name || `tep_${i + 1}`).replace(/[\\/:*?"<>|]/g, '_');
      if (!/\.[^.]+$/.test(filename)) filename += '.bin';
      const metadata = { totalSize: data.length };
      if (IMAGE_EXT.test(filename) && f.width && f.height) {
        metadata.width = Number(f.width);
        metadata.height = Number(f.height);
      }
      return { data, filename, metadata };
    });

    const zType = threadType === 'group' ? ThreadType.Group : ThreadType.User;
    const cleanCaption = String(caption || '').trim();
    const res = await api.sendMessage({ msg: cleanCaption, attachments: sources }, String(threadId), zType);

    const ids = Array.isArray(res?.attachment) ? res.attachment : [];
    const recorded = [];
    for (let i = 0; i < sources.length; i++) {
      const isImage = IMAGE_EXT.test(sources[i].filename);
      const msgId = ids[i]?.msgId ? String(ids[i].msgId) : `local_${Date.now()}_${i}`;
      recorded.push(
        await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
          thread_id: String(threadId),
          msg_id: msgId,
          thread_type: threadType,
          display_name: displayName,
          phone,
          msg_type: isImage ? 'image' : 'file',
          content: isImage ? '' : sources[i].filename,
          status: 'sent',
        })
      );
      // Zalo sends the file's link back later, and now and then not at all: hand the bytes we already have to the
      // booking watch (used only when this chat is watched).
      if (isImage || /\.pdf$/i.test(sources[i].filename)) {
        backendRequest(
          'POST',
          '/api/v1/zalo/messages/local-copy',
          { msg_id: msgId, file_name: sources[i].filename, data_b64: sources[i].data.toString('base64') },
          60000
        ).catch((e) => log(`local-copy warning: ${e.message}`));
      }
    }
    if (cleanCaption && res?.message?.msgId) {
      recorded.push(
        await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
          thread_id: String(threadId),
          msg_id: String(res.message.msgId),
          thread_type: threadType,
          display_name: displayName,
          phone,
          msg_type: 'text',
          content: cleanCaption,
          status: 'sent',
        })
      );
    }
    sendToRenderer('zalo-message-received', { conversation: { thread_id: String(threadId) } });
    return { sent: sources.length, recorded };
  }

  // --- Stickers: Zalo's suggested keywords, search by keyword, send ---
  let stickerKeywordCache = { at: 0, list: [] };
  async function stickerKeywords() {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    if (stickerKeywordCache.list.length && Date.now() - stickerKeywordCache.at < 3600_000) return stickerKeywordCache.list;
    const res = await api.getStickerSuggestedKeywords();
    const list = (res?.keywords || []).map((k) => String(k).trim()).filter(Boolean).slice(0, 24);
    stickerKeywordCache = { at: Date.now(), list };
    return list;
  }

  async function searchStickers({ keyword = '' } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const word = String(keyword).trim().slice(0, 50);
    if (!word) return [];
    let ids;
    try {
      // `/sticker/search` answers "not found" for everything; this is the suggest endpoint Zalo's own composer uses.
      ids = await api.getStickers(word);
    } catch (e) {
      const msg = String(e?.message || e).toLowerCase();
      if (msg.includes('không tìm thấy') || msg.includes('not found')) return [];
      throw e;
    }
    const unique = [...new Set((ids || []).map(Number).filter((id) => Number.isFinite(id) && id > 0))].slice(0, 60);
    if (unique.length === 0) return [];
    const details = await api.getStickersDetail(unique);
    return (details || [])
      .map((d) => ({
        id: Number(d.id),
        cateId: Number(d.cateId),
        type: Number(d.type),
        url: String(d.stickerWebpUrl || d.stickerUrl || ''),
        text: String(d.text || ''),
      }))
      .filter((s) => s.id > 0 && s.url && Number.isFinite(s.cateId) && s.type);
  }

  async function sendSticker({ threadId, threadType = 'user', sticker, displayName = '', phone = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const id = Number(sticker?.id);
    const cateId = Number(sticker?.cateId);
    const type = Number(sticker?.type);
    if (!(id > 0) || !Number.isFinite(cateId) || !(type > 0)) throw new Error('Nhãn dán không hợp lệ');
    const zType = threadType === 'group' ? ThreadType.Group : ThreadType.User;
    const res = await api.sendSticker({ id, cateId, type }, String(threadId), zType);
    const recorded = await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
      thread_id: String(threadId),
      msg_id: res?.msgId ? String(res.msgId) : `local_${Date.now()}`,
      thread_type: threadType === 'group' ? 'group' : 'user',
      display_name: displayName,
      phone,
      msg_type: 'sticker',
      content: `[^${cateId},${id}^]`,
      status: 'sent',
    });
    sendToRenderer('zalo-message-received', { conversation: { thread_id: String(threadId) } });
    return { sent: 1, recorded };
  }

  // --- GIF: Zalo's own Giphy search (trending when no keyword), sent as an animated photo ---
  // Only a GIF this bridge listed can be sent: the renderer passes its id, never a URL to fetch.
  const gifCache = new Map();
  async function searchGifs({ keyword = '' } = {}) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const word = String(keyword).trim().slice(0, 50);
    const res = word ? await api.searchGiphyGif(word, 0, 30) : await api.getGiphyGifTrending(0, 30);
    const list = gifsFromGiphy(res?.data_list);
    for (const g of list) gifCache.set(g.id, g);
    if (gifCache.size > 600) {
      for (const id of [...gifCache.keys()].slice(0, gifCache.size - 600)) gifCache.delete(id);
    }
    return list;
  }

  async function sendGif({ threadId, threadType = 'user', gif, displayName = '', phone = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const known = gifCache.get(String(gif?.id || ''));
    if (!known) throw new Error('GIF không còn trong danh sách, hãy tìm lại.');
    const res = await fetch(known.url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Không tải được GIF (${res.status}).`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_GIF_BYTES) throw new Error('GIF quá lớn để gửi qua Zalo.');
    if (data.subarray(0, 4).toString('latin1') !== 'GIF8') throw new Error('Tệp tải về không phải GIF.');
    const zType = threadType === 'group' ? ThreadType.Group : ThreadType.User;
    const sent = await api.sendMessage(
      {
        msg: '',
        attachments: [
          { data, filename: `gif_${known.id}.gif`, metadata: { totalSize: data.length, width: known.width, height: known.height } },
        ],
      },
      String(threadId),
      zType
    );
    const msgId = Array.isArray(sent?.attachment) && sent.attachment[0]?.msgId ? String(sent.attachment[0].msgId) : '';
    const recorded = await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
      thread_id: String(threadId),
      msg_id: msgId || `local_${Date.now()}`,
      thread_type: threadType === 'group' ? 'group' : 'user',
      display_name: displayName,
      phone,
      msg_type: 'image',
      content: '',
      media_url: known.url,
      status: 'sent',
    });
    sendToRenderer('zalo-message-received', { conversation: { thread_id: String(threadId) } });
    return { sent: 1, recorded };
  }

  // --- Contact card: Zalo's own card of a user (tap opens their profile on the phone) ---
  async function sendCard({ threadId, threadType = 'user', contact, displayName = '', phone = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const userId = String(contact?.userId || '').trim();
    if (!/^\d{3,30}$/.test(userId)) throw new Error('Danh thiếp không hợp lệ');
    const cardPhone = String(contact?.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
    const zType = threadType === 'group' ? ThreadType.Group : ThreadType.User;
    const res = await api.sendCard({ userId, ...(cardPhone ? { phoneNumber: cardPhone } : {}) }, String(threadId), zType);
    const name = String(contact?.name || '').trim().slice(0, 120) || 'Danh thiếp Zalo';
    const avatar = String(contact?.avatar || '');
    const card = {
      kind: 'contact',
      userId,
      name,
      ...(cardPhone ? { phone: cardPhone } : {}),
      ...(/^https:\/\//i.test(avatar) ? { avatar } : {}),
    };
    const recorded = await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
      thread_id: String(threadId),
      msg_id: res?.msgId ? String(res.msgId) : `local_${Date.now()}`,
      thread_type: threadType === 'group' ? 'group' : 'user',
      display_name: displayName,
      phone,
      msg_type: 'contact',
      content: name,
      card_json: JSON.stringify(card),
      status: 'sent',
    });
    sendToRenderer('zalo-message-received', { conversation: { thread_id: String(threadId) } });
    return { sent: 1, recorded };
  }

  // --- Location: Zalo's native map card. zca-js has no call for it, so it goes through `forward` with
  // msgType 7 (what Zalo's own clients send), via zca's `custom` so cookies and encryption match. ---
  function installLocationHelper() {
    if (api.arpSendLocation) return;
    api.custom('arpSendLocation', async ({ ctx, utils, props }) => {
      // props are built only by sendLocation below
      const group = props.threadType === 'group';
      const params = {
        ...(group ? { grid: props.threadId, visibility: 0 } : { toId: props.threadId, imei: ctx.imei }),
        ttl: 0,
        msgType: 7,
        clientId: String(Date.now()),
        msgInfo: JSON.stringify({ title: props.title, desc: props.desc, appId: '', lat: props.lat, lon: props.lon, placeId: '' }),
      };
      const encrypted = utils.encodeAES(JSON.stringify(params));
      if (!encrypted) throw new Error('Không mã hóa được yêu cầu gửi vị trí.');
      const url = utils.makeURL(`${props.baseUrl}/api/${group ? 'group' : 'message'}/forward`, { nretry: '0' });
      const response = await utils.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ params: encrypted }),
      });
      return (await utils.resolve(response)) || {};
    });
  }

  async function sendLocation({ threadId, threadType = 'user', location, displayName = '', phone = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const lat = Number(location?.lat);
    const lon = Number(location?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      throw new Error('Toạ độ không hợp lệ');
    }
    const title = String(location?.title || '').trim().slice(0, 120) || 'Vị trí';
    const desc = String(location?.desc || '').trim().slice(0, 300);
    const baseUrl = api.zpwServiceMap?.file?.[0];
    if (!baseUrl) throw new Error('Zalo không trả về dịch vụ gửi vị trí.');
    installLocationHelper();
    const type = threadType === 'group' ? 'group' : 'user';
    const res = await api.arpSendLocation({ threadId: String(threadId), threadType: type, lat, lon, title, desc, baseUrl });
    const card = { kind: 'location', lat, lon, title, ...(desc ? { desc } : {}) };
    const recorded = await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
      thread_id: String(threadId),
      msg_id: res?.msgId ? String(res.msgId) : `local_${Date.now()}`,
      thread_type: type,
      display_name: displayName,
      phone,
      msg_type: 'location',
      content: title,
      card_json: JSON.stringify(card),
      status: 'sent',
    });
    sendToRenderer('zalo-message-received', { conversation: { thread_id: String(threadId) } });
    return { sent: 1, recorded };
  }

  // A recorded clip (AAC in .m4a, from the composer) sent as a native Zalo voice message.
  async function sendVoice({ threadId, threadType = 'user', data, displayName = '', phone = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const bytes = Buffer.from(data || []);
    const type = threadType === 'group' ? 'group' : 'user';
    const res = await zaloVoice.sendVoice(api, { threadId: String(threadId), threadType: type, bytes });
    const recorded = await backendRequest('POST', '/api/v1/zalo/messages/outgoing', {
      thread_id: String(threadId),
      msg_id: res.msgId || `local_${Date.now()}`,
      thread_type: type,
      display_name: displayName,
      phone,
      msg_type: 'voice',
      content: '[Tin nhắn thoại]',
      media_url: res.voiceUrl,
      status: 'sent',
    });
    sendToRenderer('zalo-message-received', { conversation: { thread_id: String(threadId) } });
    return { sent: 1, recorded };
  }

  async function sendBatch({ recipients = [], text, bookingNo = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const results = [];
    for (let i = 0; i < recipients.length; i++) {
      const r = recipients[i];
      if (i > 0) {
        await sleep(randomSafeDelayMs());
      }
      try {
        const res = await sendMessage({
          threadId: r.threadId,
          threadType: r.threadType || 'user',
          text,
          bookingNo,
          displayName: r.displayName || '',
          phone: r.phone || '',
        });
        results.push({ threadId: r.threadId, ok: true, data: res });
      } catch (e) {
        results.push({ threadId: r.threadId, ok: false, error: e.message });
      }
    }
    return results;
  }

  async function findUserByPhone({ phone, driverId = null, driverName = '' }) {
    if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
    const cleanPhone = String(phone || '').trim();
    if (!cleanPhone) throw new Error('Số điện thoại trống');
    const user = await api.findUser(cleanPhone);
    if (!user || !user.uid) throw new Error(`Không tìm thấy Zalo cho SĐT ${cleanPhone}`);

    const conv = await backendRequest('POST', '/api/v1/zalo/conversations', {
      thread_id: String(user.uid),
      thread_type: 'user',
      display_name: String(user.display_name || user.zalo_name || driverName || cleanPhone),
      avatar: String(user.avatar || ''),
      phone: cleanPhone,
      driver_id: driverId,
    });
    return conv;
  }

  return {
    getState,
    restoreSession,
    loginQR,
    logout,
    sendMessage,
    sendBatch,
    sendFiles,
    sendVoice,
    stickerKeywords,
    searchStickers,
    sendSticker,
    searchGifs,
    sendGif,
    sendCard,
    sendLocation,
    findUserByPhone,
    syncContacts,
    syncMessagesFromPhone,
    fetchGroupHistory,
    react,
    recall,
    forward,
    setPinned,
    syncPins,
    sendSeen,
    getGroupMembers,
    groupInfo,
    createGroup,
    renameGroup,
    addGroupMembers,
    removeGroupMembers,
    setGroupDeputy,
    leaveGroup,
    listFriends,
    getUserProfile,
    checkConnection,
    isTracking,
    stop() {
      session += 1;
      reconnector.cancel();
      stopListener();
    },
  };
}

module.exports = {
  createZaloBridge,
  _test: {
    reactionItems, parseObjectPayload, parseSyncedMessage, parseIncomingMessage, describeCall, normalizeMentions, buildMentions,
    quoteFromData, undoItems, forwardKind, recallItemsFromContent, receiptItems, zaloMeta, buildQuote, syncedMeta, forwardText, groupInfoFromResponse, groupEventEffect, isSyncedRecall, pinTopicFor, pinBoardFromResponse, pinnedMessagesOf, gifsFromGiphy, cardFromObject, profileFromUser, pickProfile,
  },
};
