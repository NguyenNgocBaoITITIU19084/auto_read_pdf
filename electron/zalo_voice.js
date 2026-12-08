// Native Zalo voice messages (the playable voice bubble, not a file attachment).
//
// zca-js' own `sendVoice` only forwards a URL from the generic file upload, which Zalo stores as a file, so
// the phone shows a voice bubble it cannot play. A real voice message needs the dedicated `/voice/upload`
// route, then the `voice_aac_success` realtime control that carries the playable URL, then a `forward`
// with msgType 3. zca-js ignores that control, so we read it from the listener's websocket ourselves.
// The helpers run through zca's own `custom` API so cookies, encryption and responses match the rest.
// Same approach as Minara CSKH's Zalo adapter (same zca-js 2.4.0).

const { createDecipheriv } = require('crypto');
const { inflateSync, inflateRawSync, gunzipSync } = require('zlib');

/** Zalo caps a voice clip at five minutes; a few MB of AAC. */
const MAX_VOICE_BYTES = 20 * 1024 * 1024;
const UPLOAD_CHUNK = 256000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordOf(value) {
  return value && typeof value === 'object' ? value : null;
}

let lastClientId = Date.now();
function nextClientId() {
  lastClientId = Math.max(Date.now(), lastClientId + 1);
  return lastClientId;
}

/**
 * Chrome's MediaRecorder can put Opus inside MP4; Zalo accepts that but the phone shows a voice bubble
 * that cannot be played. Only AAC is safe, so a clip whose bytes name the Opus codec is refused.
 */
function looksLikeOpus(buffer) {
  return buffer.includes('Opus') || buffer.includes('OpusHead');
}

/** Decode one realtime frame (cmd 601 = control events). Returns its JSON payload, or null. */
function decodeControlFrame(data, cipherKey) {
  if (!Buffer.isBuffer(data) || data.length < 4) return null;
  const version = data[0];
  const cmd = data.readUInt16LE(1);
  const subCmd = data[3];
  if (version !== 1 || cmd !== 601 || subCmd !== 0) return null;
  let parsed;
  try {
    parsed = recordOf(JSON.parse(data.subarray(4).toString('utf8')));
  } catch {
    return null;
  }
  const encrypt = Number(parsed?.encrypt);
  const rawData = typeof parsed?.data === 'string' ? parsed.data : null;
  if (!rawData) return null;
  if (encrypt === 0) {
    try {
      return recordOf(JSON.parse(rawData));
    } catch {
      return null;
    }
  }
  let buffer;
  if (encrypt === 1) {
    buffer = Buffer.from(rawData, 'base64');
  } else if (encrypt === 2 || encrypt === 3) {
    if (!cipherKey) return null;
    const decoded = Buffer.from(rawData, 'base64');
    if (decoded.length < 48) return null;
    const iv = decoded.subarray(0, 16);
    const additionalData = decoded.subarray(16, 32);
    const payload = decoded.subarray(32);
    const tag = payload.subarray(payload.length - 16);
    const body = payload.subarray(0, payload.length - 16);
    const key = Buffer.from(cipherKey, 'base64');
    const algorithm =
      key.length === 16 ? 'aes-128-gcm' : key.length === 24 ? 'aes-192-gcm' : key.length === 32 ? 'aes-256-gcm' : null;
    if (!algorithm) return null;
    try {
      const decipher = createDecipheriv(algorithm, key, iv);
      decipher.setAAD(additionalData);
      decipher.setAuthTag(tag);
      buffer = Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      return null;
    }
    if (encrypt === 3) {
      try {
        return recordOf(JSON.parse(buffer.toString('utf8')));
      } catch {
        return null;
      }
    }
  } else {
    return null;
  }
  for (const inflate of [inflateSync, inflateRawSync, gunzipSync]) {
    try {
      buffer = inflate(buffer);
      break;
    } catch {
      // try the next compression wrapper
    }
  }
  try {
    return recordOf(JSON.parse(buffer.toString('utf8')));
  } catch {
    return null;
  }
}

/** The `voice_aac_success` control in a realtime frame: { fileId, voiceUrl, m4aUrl? }, or null. */
function readVoiceCompletion(data, cipherKey) {
  const payload = decodeControlFrame(data, cipherKey);
  const list = recordOf(payload?.data)?.controls;
  if (!Array.isArray(list)) return null;
  for (const row of list) {
    const content = recordOf(recordOf(row)?.content);
    if (!content || content.act_type !== 'voice_aac_success') continue;
    const fileId = String(content.fileId ?? '');
    let rawData = content.data;
    if (typeof rawData === 'string') {
      try {
        rawData = JSON.parse(rawData);
      } catch {
        continue;
      }
    }
    const values = recordOf(rawData);
    const voiceUrl = values?.['5'] ?? values?.['6'];
    if (!fileId || typeof voiceUrl !== 'string') continue;
    const m4aUrl = values?.['6'];
    return { fileId, voiceUrl, ...(typeof m4aUrl === 'string' ? { m4aUrl } : {}) };
  }
  return null;
}

/** Adds `arpVoiceUpload` / `arpVoiceSend` to a logged-in zca-js api (once). */
function installVoiceHelpers(api) {
  if (api.arpVoiceUpload) return api;
  api.custom('arpVoiceUpload', async ({ ctx, utils, props }) => {
    // props are built only by sendVoice below, never taken from the renderer as-is
    const group = props.threadType === 'group';
    const totalChunk = Math.max(1, Math.ceil(props.bytes.length / UPLOAD_CHUNK));
    let last = {};
    for (let chunkId = 1; chunkId <= totalChunk; chunkId += 1) {
      const chunk = props.bytes.subarray((chunkId - 1) * UPLOAD_CHUNK, chunkId * UPLOAD_CHUNK);
      const params = {
        totalChunk,
        fileName: props.fileName,
        clientId: props.clientId,
        totalSize: props.bytes.length,
        chunkId,
        imei: ctx.imei,
        ...(group ? { grid: props.threadId } : { toid: props.threadId }),
        fileType: 'aac',
      };
      const encrypted = utils.encodeAES(JSON.stringify(params));
      if (!encrypted) throw new Error('Không mã hóa được yêu cầu tải tin nhắn thoại.');
      const url = utils.makeURL(`${props.baseUrl}/api/${group ? 'group' : 'message'}/voice/upload`, {
        type: group ? '11' : '2',
        params: encrypted,
      });
      const boundary = `----ArpVoice${Date.now()}${Math.random().toString(16).slice(2)}`;
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="chunkContent"; filename="${props.fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const tail = `\r\n--${boundary}--\r\n`;
      const body = Buffer.concat([Buffer.from(head), chunk, Buffer.from(tail)]);
      const response = await utils.request(url, {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) },
        body,
      });
      last = recordOf(await utils.resolve(response)) || {};
    }
    return last;
  });
  api.custom('arpVoiceSend', async ({ ctx, utils, props }) => {
    const group = props.threadType === 'group';
    const params = {
      ...(group ? { grid: props.threadId, visibility: 0 } : { toId: props.threadId, imei: ctx.imei }),
      ttl: 0,
      zsource: -1,
      msgType: 3,
      clientId: props.clientId,
      msgInfo: JSON.stringify({
        voiceUrl: props.voiceUrl,
        ...(props.m4aUrl ? { m4aUrl: props.m4aUrl } : {}),
        fileSize: props.fileSize,
      }),
    };
    const encrypted = utils.encodeAES(JSON.stringify(params));
    if (!encrypted) throw new Error('Không mã hóa được yêu cầu gửi tin nhắn thoại.');
    const url = utils.makeURL(`${props.baseUrl}/api/${group ? 'group' : 'message'}/forward`);
    const response = await utils.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ params: encrypted }),
    });
    return recordOf(await utils.resolve(response)) || {};
  });
  return api;
}

/**
 * Send an AAC (.m4a) clip as a native voice message. Returns { msgId, voiceUrl }.
 * `bytes` is a Buffer; `threadType` is 'user' or 'group'.
 */
async function sendVoice(api, { threadId, threadType, bytes }) {
  if (!api) throw new Error('Chưa kết nối tài khoản Zalo');
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('Bản ghi âm trống');
  if (bytes.length > MAX_VOICE_BYTES) throw new Error('Bản ghi âm quá dài');
  if (looksLikeOpus(bytes)) throw new Error('Bản ghi dùng codec Opus; Zalo chỉ phát tin nhắn thoại AAC (m4a).');

  const listener = api.listener;
  if (!listener?.ws) throw new Error('Kết nối realtime Zalo chưa sẵn sàng cho tin nhắn thoại.');
  for (let attempt = 0; attempt < 50 && !listener.cipherKey; attempt += 1) await sleep(100);
  const cipherKey = listener.cipherKey;
  if (!cipherKey) throw new Error('Chưa nhận được khóa realtime của Zalo.');
  const baseUrl = api.zpwServiceMap?.file?.[0];
  if (!baseUrl) throw new Error('Zalo không trả về dịch vụ tệp.');

  const ws = listener.ws;
  const completions = new Map();
  const onMessage = (event) => {
    const completion = readVoiceCompletion(event.data, cipherKey);
    if (completion) completions.set(completion.fileId, completion);
  };
  ws.addEventListener('message', onMessage);
  installVoiceHelpers(api);
  try {
    const clientId = nextClientId();
    const fileName = `voice_${clientId}.aac`;
    const uploaded = await api.arpVoiceUpload({ threadId, threadType, clientId, fileName, bytes, baseUrl });
    const fileId = uploaded.fileId ? String(uploaded.fileId) : '';
    if (!fileId) throw new Error('Zalo không trả về mã tệp thoại.');
    let completion;
    for (let attempt = 0; attempt < 150 && !completion; attempt += 1) {
      completion = completions.get(fileId);
      if (!completion) await sleep(100);
    }
    if (!completion) throw new Error('Zalo không trả về link phát cho tin nhắn thoại. Thử gửi lại.');
    const sent = await api.arpVoiceSend({
      threadId,
      threadType,
      clientId,
      voiceUrl: completion.voiceUrl,
      ...(completion.m4aUrl ? { m4aUrl: completion.m4aUrl } : {}),
      fileSize: bytes.length,
      baseUrl,
    });
    return { msgId: sent.msgId ? String(sent.msgId) : '', voiceUrl: completion.m4aUrl || completion.voiceUrl };
  } finally {
    ws.removeEventListener('message', onMessage);
  }
}

module.exports = {
  sendVoice,
  _test: { decodeControlFrame, readVoiceCompletion, looksLikeOpus },
};
