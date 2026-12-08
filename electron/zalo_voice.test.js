const test = require('node:test');
const assert = require('node:assert/strict');
const { createCipheriv, randomBytes } = require('crypto');
const { deflateSync } = require('zlib');
const { _test } = require('./zalo_voice');
const bridge = require('./zalo_bridge')._test;

/** A realtime frame: version 1, cmd (LE uint16), subCmd, then the JSON envelope. */
function frame(cmd, envelope) {
  const head = Buffer.alloc(4);
  head[0] = 1;
  head.writeUInt16LE(cmd, 1);
  head[3] = 0;
  return Buffer.concat([head, Buffer.from(JSON.stringify(envelope))]);
}

const control = {
  data: {
    controls: [
      { content: { act_type: 'file_done', fileId: '1', data: { url: 'https://x/file' } } },
      {
        content: {
          act_type: 'voice_aac_success',
          fileId: '777',
          data: JSON.stringify({ 5: 'https://voice-aac-dl.zdn.vn/a.aac', 6: 'https://voice-aac-dl.zdn.vn/a.m4a' }),
        },
      },
    ],
  },
};

test('reads voice_aac_success from a plain (encrypt=0) control frame', () => {
  const r = _test.readVoiceCompletion(frame(601, { encrypt: 0, data: JSON.stringify(control) }), '');
  assert.deepEqual(r, {
    fileId: '777',
    voiceUrl: 'https://voice-aac-dl.zdn.vn/a.aac',
    m4aUrl: 'https://voice-aac-dl.zdn.vn/a.m4a',
  });
});

test('reads voice_aac_success from an AES-GCM, deflated (encrypt=2) frame', () => {
  const key = randomBytes(32);
  const iv = randomBytes(16);
  const aad = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(deflateSync(Buffer.from(JSON.stringify(control)))), cipher.final()]);
  const data = Buffer.concat([iv, aad, body, cipher.getAuthTag()]).toString('base64');
  const r = _test.readVoiceCompletion(frame(601, { encrypt: 2, data }), key.toString('base64'));
  assert.equal(r?.fileId, '777');
});

test('ignores other commands, a wrong key and frames without a voice control', () => {
  assert.equal(_test.readVoiceCompletion(frame(501, { encrypt: 0, data: JSON.stringify(control) }), ''), null);
  assert.equal(_test.readVoiceCompletion('not a buffer', ''), null);
  const onlyFile = { data: { controls: [control.data.controls[0]] } };
  assert.equal(_test.readVoiceCompletion(frame(601, { encrypt: 0, data: JSON.stringify(onlyFile) }), ''), null);
  const bad = Buffer.concat([randomBytes(48)]).toString('base64');
  assert.equal(_test.readVoiceCompletion(frame(601, { encrypt: 2, data: bad }), randomBytes(32).toString('base64')), null);
});

test('refuses Opus clips, accepts AAC', () => {
  assert.equal(_test.looksLikeOpus(Buffer.from('....ftypisom....Opus....')), true);
  assert.equal(_test.looksLikeOpus(Buffer.from('....ftypM4A ....mp4a....')), false);
});

test('a received voice clip is a voice message, even when it carries fileSize', () => {
  const r = bridge.parseObjectPayload(
    { href: 'https://voice-aac-dl.zdn.vn/v.m4a', params: JSON.stringify({ fileSize: 5120, duration: 3000 }) },
    'chat.voice'
  );
  assert.equal(r.msgType, 'voice');
  assert.equal(r.mediaUrl, 'https://voice-aac-dl.zdn.vn/v.m4a');
  assert.equal(r.content, '[Tin nhắn thoại]');
});
