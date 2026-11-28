const test = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('./zalo_bridge');

const fileObj = {
  href: 'https://f9-zpc.dlfl.vn/x/EIR.pdf',
  title: 'EIR.pdf',
  params: JSON.stringify({ fileSize: '1234', checksum: '018acc46d329d68ea78909ec8c3ae2c6' }),
};

test('file payload carries the checksum', () => {
  const r = _test.parseObjectPayload(fileObj, 'share.file');
  assert.equal(r.msgType, 'file');
  assert.equal(r.checksum, '018acc46d329d68ea78909ec8c3ae2c6');
});

test('photo payload has an empty checksum', () => {
  const r = _test.parseObjectPayload({ href: 'https://photo.zdn.vn/a.jpg' }, 'chat.photo');
  assert.equal(r.checksum, '');
});

test('synced and incoming messages pass the checksum on', () => {
  const synced = _test.parseSyncedMessage({ msgType: 'share.file', content: JSON.stringify(fileObj) });
  assert.equal(synced.checksum, '018acc46d329d68ea78909ec8c3ae2c6');
  const incoming = _test.parseIncomingMessage({ threadId: 't1', data: { msgId: '1', msgType: 'share.file', content: fileObj, ts: '1700000000000' } });
  assert.equal(incoming.media_checksum, '018acc46d329d68ea78909ec8c3ae2c6');
});
