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

// --- calls --------------------------------------------------------------------------------------------------

test('call log with duration becomes a call message', () => {
  const r = _test.parseObjectPayload(
    { title: 'sendBubbleMessage', description: 'Cuộc gọi thoại', action: 'recommened.calltime', params: JSON.stringify({ duration: 125, calltype: 0 }) },
    'chat.recommended'
  );
  assert.equal(r.msgType, 'call');
  assert.deepEqual({ ...r.call, text: undefined }, { video: false, missed: false, group: false, duration: 125, text: undefined });
  assert.equal(r.content, 'Cuộc gọi thoại · 2 phút 5 giây');
});

test('missed video call', () => {
  const c = _test.describeCall({ action: 'recommened.misscall', title: 'sendVideoCallMessage' }, {}, 'chat.recommended');
  assert.equal(c.missed, true);
  assert.equal(c.video, true);
  assert.equal(c.text, 'Cuộc gọi nhỡ video');
});

test('a call with a thumbnail is still a call, not a photo', () => {
  const r = _test.parseObjectPayload({ title: 'sendGroupCallMessage', thumb: 'https://x/a.jpg', params: { duration: 30 } }, 'chat.recommended');
  assert.equal(r.msgType, 'call');
  assert.equal(r.call.group, true);
});

test('a photo is not a call', () => {
  assert.equal(_test.describeCall({ href: 'https://p/a.jpg', title: 'x.jpg' }, {}, 'chat.photo'), null);
});

test('synced call log and group call notice', () => {
  const synced = _test.parseSyncedMessage({ msgType: 'chat.recommended', content: JSON.stringify({ action: 'recommened.calltime', params: JSON.stringify({ duration: 60 }) }) });
  assert.equal(synced.msgType, 'call');
  assert.equal(synced.content, 'Cuộc gọi thoại · 1 phút');
  const notice = _test.parseSyncedMessage({ msgType: 'webchat', content: 'Bạn bị nhỡ cuộc gọi nhóm với An' });
  assert.equal(notice.msgType, 'call');
  assert.equal(notice.call.missed, true);
  assert.equal(notice.call.group, true);
});

test('live call message carries call_json', () => {
  const r = _test.parseIncomingMessage({ threadId: 't', data: { msgId: '9', msgType: 'chat.recommended', content: { action: 'recommened.misscall', title: 'sendBubbleMessage' } } });
  assert.equal(r.msg_type, 'call');
  assert.equal(JSON.parse(r.call_json).missed, true);
});

// --- refs, mentions, quotes ---------------------------------------------------------------------------------

test('incoming message keeps Zalo ids, mentions and quote', () => {
  const r = _test.parseIncomingMessage({
    threadId: 'g1', type: 1,
    data: {
      msgId: '100', cliMsgId: '200', msgType: 'webchat', uidFrom: 'u1', idTo: 'g1', ts: '1700000000000', cmd: 521, st: 3, at: 0, ttl: 0,
      content: '@An ơi xem', mentions: [{ uid: 'u2', pos: 0, len: 3, type: 0 }, { uid: 'bad', pos: 50, len: 3 }],
      quote: { ownerId: 'u3', cliMsgId: 11, globalMsgId: 22, msg: 'booking?', fromD: 'Bình', attach: '' },
    },
  });
  assert.equal(r.cli_msg_id, '200');
  assert.equal(r.zalo_msg_type, 'webchat');
  assert.equal(JSON.parse(r.raw_meta).cmd, 521);
  assert.deepEqual(JSON.parse(r.mentions_json), [{ uid: 'u2', pos: 0, len: 3 }]);
  assert.deepEqual(JSON.parse(r.quote_json), { msg_id: '22', cli_msg_id: '11', sender_id: 'u3', sender_name: 'Bình', text: 'booking?' });
  assert.equal(r.call_json, '');
});

test('buildMentions handles repeats and prefixes', () => {
  const text = '@Anh Tuấn và @Anh, @Anh nhé @Tất cả';
  const m = _test.buildMentions(text, [
    { uid: 'a', name: 'Anh' }, { uid: 'at', name: 'Anh Tuấn' }, { uid: '-1', name: 'Tất cả' },
  ]);
  assert.deepEqual(m.map((x) => [x.uid, text.slice(x.pos, x.pos + x.len)]), [
    ['at', '@Anh Tuấn'], ['a', '@Anh'], ['a', '@Anh'], ['-1', '@Tất cả'],
  ]);
});

test('buildMentions counts UTF-16 units after emoji', () => {
  const text = '😀 @An';
  const [m] = _test.buildMentions(text, [{ uid: 'x', name: 'An' }]);
  assert.equal(text.slice(m.pos, m.pos + m.len), '@An');
});

test('buildQuote from a stored message', () => {
  const q = _test.buildQuote({ msg_id: '1', cli_msg_id: '2', zalo_msg_type: 'webchat', content: 'hi', sender_id: 's', raw_meta: { uidFrom: 'u', ts: '9', ttl: 0 } });
  assert.deepEqual(q, { content: 'hi', msgType: 'webchat', propertyExt: undefined, uidFrom: 'u', msgId: '1', cliMsgId: '2', ts: '9', ttl: 0 });
  assert.equal(_test.buildQuote({ msg_id: '1', cli_msg_id: '' }), null);
});

// --- recalls and receipts -----------------------------------------------------------------------------------

test('undo event and chat.delete give recall items', () => {
  assert.deepEqual(_test.undoItems({ data: { content: { globalMsgId: 5, cliMsgId: 6 } } }), [{ msg_id: '5', cli_msg_id: '6' }]);
  assert.deepEqual(_test.undoItems({ data: { content: { globalMsgId: 0, cliMsgId: 0 } } }), []);
  assert.deepEqual(
    _test.recallItemsFromContent('chat.delete', JSON.stringify([{ globalDelMsgId: '7', clientDelMsgId: '8' }])),
    [{ msg_id: '7', cli_msg_id: '8' }]
  );
  assert.equal(_test.recallItemsFromContent('webchat', 'x'), null);
});

test('receipt items for user and group events', () => {
  const user = _test.receiptItems([{ type: 0, threadId: 'd1', data: { msgId: '5', realMsgId: '0' } }], 'seen', 'me');
  assert.deepEqual(user, [{ thread_id: 'd1', uid: 'd1', name: '', kind: 'seen', msg_ids: ['5'] }]);
  const group = _test.receiptItems(
    [{ type: 1, threadId: 'g', isSelf: true, data: { msgId: '5', groupId: 'g', seenUids: ['me', 'a'], deliveredUids: ['b'] } }],
    'delivered', 'me', (_t, uid) => (uid === 'a' ? 'An' : '')
  );
  assert.deepEqual(group.map((r) => [r.uid, r.kind, r.name]), [['a', 'seen', 'An'], ['b', 'delivered', '']]);
});

test('forwardText splits users and groups and counts what Zalo accepted', async () => {
  const calls = [];
  const zapi = {
    forwardMessage: async (payload, ids, type) => {
      calls.push([payload.message, ids, type]);
      if (type === 1) throw new Error('boom');
      return { success: ids.map((id) => ({ clientId: '1700000000000', msgId: `m${id}` })), fail: [] };
    },
  };
  const r = await _test.forwardText(zapi, 'hi', [
    { threadId: 'u1', threadType: 'user' }, { threadId: 'g1', threadType: 'group' }, { threadId: 'u2' },
  ]);
  assert.deepEqual(r, { sent: 2, failed: 1 });
  assert.deepEqual(calls.map((c) => c[1]), [['u1', 'u2'], ['g1']]);
});

// --- groups -------------------------------------------------------------------------------------------------

test('groupInfoFromResponse names roles and fills members from profiles', () => {
  const res = {
    gridInfoMap: {
      g1: {
        name: 'Nhóm xe', avt: 'https://a/g.jpg', creatorId: 'boss', adminIds: ['dep'],
        currentMems: [{ id: 'boss', dName: 'Sếp', avatar: '' }, { id: 'me', dName: 'Tôi', avatar: '' }],
        memVerList: ['boss_0', 'me_0', 'dep_1', 'x_2'],
      },
    },
  };
  const info = _test.groupInfoFromResponse(res, 'g1', 'me', { dep_1: { displayName: 'Phó', avatar: 'p.jpg' }, x: { zaloName: 'Xuân' } });
  assert.equal(info.name, 'Nhóm xe');
  assert.equal(info.myRole, 'member');
  assert.deepEqual(info.members.map((m) => [m.uid, m.name, m.role]), [
    ['boss', 'Sếp', 'owner'], ['dep', 'Phó', 'deputy'], ['me', 'Tôi', 'member'], ['x', 'Xuân', 'member'],
  ]);
  assert.deepEqual(info.missing, []);
});

test('groupInfoFromResponse lists uids still needing a profile', () => {
  const info = _test.groupInfoFromResponse({ gridInfoMap: { g: { creatorId: 'me', memVerList: ['me_0', 'a_0'] } } }, 'g', 'me', {});
  assert.equal(info.myRole, 'owner');
  assert.deepEqual(info.missing, ['me', 'a']);
});

test('groupEventEffect: removed, left, re-added, renamed', () => {
  const ev = (type, members, extra = {}) => ({ type, threadId: 'g', data: { groupId: 'g', updateMembers: members, ...extra } });
  assert.deepEqual(_test.groupEventEffect(ev('remove_member', [{ id: 'me' }]), 'me'), { threadId: 'g', left: true, name: '' });
  assert.deepEqual(_test.groupEventEffect(ev('leave', [{ id: 'me' }]), 'me'), { threadId: 'g', left: true, name: '' });
  assert.deepEqual(_test.groupEventEffect(ev('remove_member', [{ id: 'a' }]), 'me'), { threadId: 'g', left: null, name: '' });
  assert.deepEqual(_test.groupEventEffect(ev('join', [{ id: 'me' }]), 'me'), { threadId: 'g', left: false, name: '' });
  assert.deepEqual(_test.groupEventEffect(ev('update', [], { groupName: 'Tên mới' }), 'me'), { threadId: 'g', left: null, name: 'Tên mới' });
  assert.equal(_test.groupEventEffect({}, 'me'), null);
});

test('phone-synced replies keep the quoted message and mentions', () => {
  const m = {
    msgId: '5', cliMsgId: '6', msgType: 1, content: '@An rồi nhé',
    meta: {
      attachs: [], mentions: [{ uid: 'a', pos: 0, len: 3, type: 0 }],
      quote: { attach: '', ownerId: 'me', ts: 1, fromD: '', cliMsgId: '11', globalMsgId: '22', msg: 'Lấy cont chưa?', cliMsgType: 1 },
    },
  };
  const meta = _test.syncedMeta(m, m.content);
  assert.equal(meta.cli_msg_id, '6');
  assert.deepEqual(JSON.parse(meta.quote_json), { msg_id: '22', cli_msg_id: '11', sender_id: 'me', sender_name: '', text: 'Lấy cont chưa?' });
  assert.deepEqual(JSON.parse(meta.mentions_json), [{ uid: 'a', pos: 0, len: 3 }]);
  assert.deepEqual(_test.syncedMeta({ cliMsgId: '1', msgType: 1 }), { cli_msg_id: '1', zalo_msg_type: '1', quote_json: '', mentions_json: '' });
});

test('recalled messages in a phone sync are recognised', () => {
  assert.equal(_test.isSyncedRecall({ msgType: 36, content: 'Tin nhắn đã được thu hồi' }), true);
  assert.equal(_test.isSyncedRecall({ msgType: '36', content: '' }), true);
  assert.equal(_test.isSyncedRecall({ msgType: 1, content: 'Tin nhắn đã được thu hồi' }), true);
  assert.equal(_test.isSyncedRecall({ msgType: 1, content: 'xin chào' }), false);
});

test('forwardKind: text, photo, link card and sticker forward; files, voice and recalled ones do not', () => {
  const k = _test.forwardKind;
  assert.equal(k({ msg_type: 'text', content: 'Xe tới cảng chưa?' }), 'text');
  assert.equal(k({ msg_type: 'image', media_url: 'https://f21-zpc.zdn.vn/jpg/a.jpg' }), 'image');
  assert.equal(k({ msg_type: 'image', media_url: '', content: '' }), 'image');
  assert.equal(k({ msg_type: 'image', media_url: 'https://vnexpress.net/bai-viet.html', content: 'Tiêu đề' }), 'link');
  assert.equal(k({ msg_type: 'sticker', content: '[^10,501^]' }), 'sticker');
  assert.equal(k({ msg_type: 'text', content: '[^10,501^]' }), 'sticker');
  assert.equal(k({ msg_type: 'file', media_url: 'https://f9-zpc.dlfl.vn/x/EIR.pdf', content: 'EIR.pdf' }), null);
  assert.equal(k({ msg_type: 'voice', media_url: 'https://voice-aac-dl.zdn.vn/a.m4a' }), null);
  assert.equal(k({ msg_type: 'text', content: 'đã thu hồi', recalled_at: '2026-12-08 10:00:00' }), null);
});

test('gifsFromGiphy: keeps https GIFs with size and preview, drops the rest', () => {
  const list = _test.gifsFromGiphy([
    {
      id: 'a1',
      original: { url: 'https://media.giphy.com/a1.gif', width: '480', height: '270' },
      preview: { url: 'https://media.giphy.com/a1-preview.gif', width: 100, height: 56 },
    },
    { id: 'b2', original: { url: 'http://media.giphy.com/b2.gif', width: 1, height: 1 } },
    { id: '', original: { url: 'https://media.giphy.com/c3.gif' } },
    { id: 'd4', normal: { url: 'https://media.giphy.com/d4.gif', width: 200, height: 200 } },
  ]);
  assert.deepEqual(list, [
    { id: 'a1', url: 'https://media.giphy.com/a1.gif', previewUrl: 'https://media.giphy.com/a1-preview.gif', width: 480, height: 270 },
    { id: 'd4', url: 'https://media.giphy.com/d4.gif', previewUrl: 'https://media.giphy.com/d4.gif', width: 200, height: 200 },
  ]);
  assert.deepEqual(_test.gifsFromGiphy(null), []);
});

test('a contact card is read as a card, not as a photo of the avatar', () => {
  const obj = {
    action: 'recommened.user',
    params: '7744112233',
    title: 'Tài xế An',
    thumb: 'https://s120-ava-talk.zadn.vn/a.jpg',
    description: JSON.stringify({ phone: '0901234567', qrCodeUrl: 'https://qr.zalo.me/x' }),
  };
  const r = _test.parseObjectPayload(obj, 'chat.recommended');
  assert.equal(r.msgType, 'contact');
  assert.equal(r.content, 'Tài xế An');
  assert.equal(r.mediaUrl, '');
  assert.deepEqual(r.card, {
    kind: 'contact',
    userId: '7744112233',
    name: 'Tài xế An',
    phone: '0901234567',
    avatar: 'https://s120-ava-talk.zadn.vn/a.jpg',
    qr: 'https://qr.zalo.me/x',
  });
  assert.equal(_test.cardFromObject({ action: 'recommened.user', params: 'abc' }, null, ''), null);
});

test('a shared location keeps its coordinates', () => {
  const obj = {
    title: 'Cảng Cát Lái',
    description: 'Nguyễn Thị Định, TP Thủ Đức',
    thumb: 'https://maps.zdn.vn/static.png',
    params: JSON.stringify({ latitude: 10.7626, longitude: 106.7921 }),
  };
  const r = _test.parseObjectPayload(obj, 'chat.location.new');
  assert.equal(r.msgType, 'location');
  assert.equal(r.content, 'Cảng Cát Lái');
  assert.deepEqual(r.card, { kind: 'location', lat: 10.7626, lon: 106.7921, title: 'Cảng Cát Lái', desc: 'Nguyễn Thị Định, TP Thủ Đức' });
  // the phone sync gives the type as a number: the coordinates alone say it is a location
  assert.equal(_test.parseObjectPayload({ title: 'Kho', params: { lat: 10.8, lon: 106.6 } }, '18').msgType, 'location');
  // out-of-range coordinates are not a location
  assert.equal(_test.cardFromObject({ title: 'x' }, { lat: 200, lon: 5 }, 'chat.location.new'), null);
});

test('a live contact card carries card_json', () => {
  const live = _test.parseIncomingMessage({
    type: 0,
    threadId: 'u1',
    isSelf: false,
    data: {
      msgId: '901',
      cliMsgId: '902',
      uidFrom: 'u1',
      dName: 'Khách',
      ts: '1700000000000',
      msgType: 'chat.recommended',
      content: { action: 'recommened.user', params: '55566677', title: 'Điều phối Bình', thumb: '', description: '' },
    },
  });
  assert.equal(live.msg_type, 'contact');
  assert.deepEqual(JSON.parse(live.card_json), { kind: 'contact', userId: '55566677', name: 'Điều phối Bình' });
});

test('a getUserInfo answer becomes a profile, whatever key Zalo used', () => {
  const user = {
    userId: '7788_0', displayName: 'Mạnh Hùng', zaloName: 'Hùng', avatar: 'a.jpg', cover: 'c.jpg',
    status: 'Tài xế cont', phoneNumber: '0909', gender: 0, sdob: '01/02/1990', isFr: 1, isBlocked: 0,
  };
  const want = {
    uid: '7788', name: 'Mạnh Hùng', zaloName: 'Hùng', avatar: 'a.jpg', cover: 'c.jpg', status: 'Tài xế cont',
    phone: '0909', gender: 'male', birthday: '01/02/1990', isFriend: true, isBlocked: false,
  };
  assert.deepEqual(_test.pickProfile({ changed_profiles: { '7788_0': user } }, '7788'), want);
  assert.deepEqual(_test.pickProfile({ changed_profiles: { '7788': user } }, '7788'), want);
  assert.deepEqual(_test.pickProfile({ changed_profiles: { x: user } }, '7788'), want);
  assert.equal(_test.pickProfile({ changed_profiles: {} }, '7788'), null);
  // no display name: the Zalo name; unknown gender stays empty
  assert.equal(_test.profileFromUser('1', { zaloName: 'Lan', gender: 5 }).name, 'Lan');
  assert.equal(_test.profileFromUser('1', { zaloName: 'Lan', gender: 5 }).gender, '');
});

test('pin topic names the message the way Zalo Web does', () => {
  const ref = { msg_id: '111', cli_msg_id: '222', direction: 'in', sender_id: 'u1', sender_name: 'Anh Tài', thread_id: 't', msg_type: 'text', content: 'Booking ABC' };
  const t = _test.pinTopicFor(ref, 'me', 'Bảo');
  assert.deepEqual(t, {
    type: 2, color: -16777216, emoji: '📌', startTime: -1, duration: -1, repeat: 0,
    params: { client_msg_id: '222', global_msg_id: '111', senderUid: 'u1', senderName: 'Anh Tài', msg_type: 1, title: 'Booking ABC' },
  });
  const mine = _test.pinTopicFor({ ...ref, direction: 'out', msg_type: 'image', zalo_msg_type: 'chat.photo', media_url: 'https://p.zdn.vn/a.jpg', content: '' }, 'me', 'Bảo');
  assert.equal(mine.params.senderUid, 'me');
  assert.equal(mine.params.senderName, 'Bảo');
  assert.equal(mine.params.msg_type, 32);
  assert.equal(mine.params.thumb, 'https://p.zdn.vn/a.jpg');
  assert.equal(mine.emoji, '🌄');
});

test('kinds Zalo cannot pin from here stay in the app', () => {
  const ref = { msg_id: '1', cli_msg_id: '2', direction: 'in', msg_type: 'text', content: 'x' };
  assert.equal(_test.pinTopicFor({ ...ref, cli_msg_id: '' }), null); // synced from the phone
  assert.equal(_test.pinTopicFor({ ...ref, recalled_at: '2026-12-01' }), null);
  assert.equal(_test.pinTopicFor({ ...ref, msg_type: 'sticker' }), null);
  assert.equal(_test.pinTopicFor({ ...ref, content: '  ' }), null);
  // a news link preview is stored as an image with the page as media_url
  assert.equal(_test.pinTopicFor({ ...ref, msg_type: 'image', zalo_msg_type: 'chat.recommended', media_url: 'https://baomoi.com/x' }), null);
});

test('pinned messages are read from a board answer', () => {
  const board = _test.pinBoardFromResponse({
    version: 7,
    data: [
      { id: 'T1', type: 2, params: JSON.stringify({ global_msg_id: '111', client_msg_id: '222' }) },
      { id: 'T2', type: 0, params: '{"title":"ghi chú"}' },
      { id: 'T3', type: 2, params: { global_msg_id: '0', client_msg_id: '333' } },
    ],
  });
  assert.equal(board.version, 7);
  assert.deepEqual(_test.pinnedMessagesOf(board.topics), [
    { topicId: 'T1', topicType: 2, msg_id: '111', cli_msg_id: '222' },
    { topicId: 'T3', topicType: 2, msg_id: '', cli_msg_id: '333' },
  ]);
  assert.equal(_test.pinBoardFromResponse({ boardVersion: 3, topics: [] }).version, 3);
});

// --- reactions ----------------------------------------------------------------------------------------------

test('a reaction carries its event id, whether its content is parsed (live) or a JSON string (recent list)', () => {
  const content = { rMsg: [{ gMsgID: '777', cMsgID: '1', msgType: 1 }], rIcon: '/-heart', rType: 5, source: 6 };
  const event = (c) => ({ threadId: 't1', isSelf: false, data: { msgId: '9001', uidFrom: 'u1', dName: 'A', ts: '1700000000000', content: c } });
  const live = _test.reactionItems(event(content), 'me');
  assert.equal(live.length, 1);
  assert.equal(live[0].msg_id, '777');
  assert.equal(live[0].icon, '/-heart');
  assert.equal(live[0].event_id, '9001');
  assert.deepEqual(_test.reactionItems(event(JSON.stringify(content)), 'me'), live);
  assert.deepEqual(_test.reactionItems(event('not json'), 'me'), []);
});

test('a photo stays a photo whatever its caption says', () => {
  const kind = (content, msgType = 'chat.photo') =>
    _test.parseIncomingMessage({ threadId: 't', data: { msgId: '1', msgType, content, ts: '1700000000000' } }).msg_type;
  const href = 'https://photo-stal-1.zdn.vn/a/b.jpg';
  assert.equal(kind({ href, title: 'phiếu xe 51C-123.45' }), 'image');
  assert.equal(kind({ href, title: 'phiếu', params: JSON.stringify({ fileSize: '12' }) }), 'image');
  assert.equal(kind({ href: 'https://photo-stal-1.zdn.vn/a/b', title: 'xe 51C-123.45' }), 'image');
  assert.equal(kind(fileObj, 'share.file'), 'file');
  // the phone sync gives a number for the type: the link's extension decides
  assert.equal(_test.parseSyncedMessage({ msgType: '15', content: JSON.stringify({ href, title: 'xe 51C-123.45' }) }).msgType, 'image');
});
