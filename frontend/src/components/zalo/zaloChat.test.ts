import { describe, expect, it } from 'vitest';
import { translations } from '../../i18n/translations';
import {
  isActionNotice,
  activeMentionQuery,
  callLabel,
  formatCallDuration,
  insertMention,
  menuState,
  mentionSegments,
  parseCall,
  parseQuote,
  pruneMentions,
  senderDisplayName,
  startsSenderRun,
  ZALO_REACTIONS,
} from './zaloChat';

const vi = translations.vi.zaloChat;
const en = translations.en.zaloChat;

describe('calls', () => {
  it('formats durations in both languages', () => {
    expect(formatCallDuration(125, vi)).toBe('2 phút 5 giây');
    expect(formatCallDuration(120, vi)).toBe('2 phút');
    expect(formatCallDuration(42, en)).toBe('42 s');
    expect(formatCallDuration(3725, vi)).toBe('1 giờ 2 phút');
  });

  it('labels calls', () => {
    expect(callLabel({ video: false, missed: false, group: false, duration: 125 }, vi)).toBe('Cuộc gọi thoại · 2 phút 5 giây');
    expect(callLabel({ video: true, missed: true, group: false, duration: 0 }, en)).toBe('Missed video call');
    expect(callLabel({ video: false, missed: false, group: true, duration: 0 }, vi)).toBe('Cuộc gọi thoại nhóm');
  });

  it('parses call_json safely', () => {
    expect(parseCall('{"video":true,"duration":5}')).toEqual({ video: true, missed: false, group: false, duration: 5 });
    expect(parseCall('')).toBeNull();
    expect(parseCall('nope')).toBeNull();
  });
});

describe('quotes', () => {
  it('parses quote_json', () => {
    expect(parseQuote('{"sender_name":"An","text":"hi","msg_id":"1"}')).toMatchObject({ sender_name: 'An', text: 'hi' });
    expect(parseQuote('')).toBeNull();
  });
});

describe('mentions', () => {
  it('splits content into text and mention segments', () => {
    const content = 'Chào @An và @Bình nhé';
    const segs = mentionSegments(content, JSON.stringify([{ uid: 'a', pos: 5, len: 3 }, { uid: 'b', pos: 12, len: 5 }]));
    expect(segs).toEqual([
      { text: 'Chào ' },
      { text: '@An', uid: 'a' },
      { text: ' và ' },
      { text: '@Bình', uid: 'b' },
      { text: ' nhé' },
    ]);
  });

  it('ignores bad or overlapping ranges', () => {
    expect(mentionSegments('@An', JSON.stringify([{ uid: 'a', pos: 0, len: 9 }]))).toEqual([{ text: '@An' }]);
    expect(mentionSegments('hi', 'garbage')).toEqual([{ text: 'hi' }]);
  });

  it('finds the @query being typed', () => {
    expect(activeMentionQuery('Chào @An', 8)).toEqual({ start: 5, query: 'An' });
    expect(activeMentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(activeMentionQuery('mail a@b', 8)).toBeNull();
    expect(activeMentionQuery('@An xong rồi', 12)).toBeNull();
  });

  it('inserts a picked name', () => {
    expect(insertMention('Chào @A nhé', 7, 5, 'Anh Tuấn')).toEqual({ text: 'Chào @Anh Tuấn  nhé', caret: 15 });
  });

  it('drops picks whose @name was deleted', () => {
    const picks = [{ uid: 'a', name: 'An' }, { uid: 'b', name: 'Bình' }];
    expect(pruneMentions('hello @An', picks)).toEqual([{ uid: 'a', name: 'An' }]);
  });
});

describe('message menu', () => {
  const base = { id: 1, direction: 'out', msg_type: 'text', content: 'x', cli_msg_id: 'c1', recalled_at: '' } as const;

  it('everything is open for our own text message with a Zalo id', () => {
    const s = menuState(base, true);
    expect(s.reply.disabled).toBe(false);
    expect(s.react.disabled).toBe(false);
    expect(s.recall.hidden).toBe(false);
    expect(s.recall.disabled).toBe(false);
    expect(s.forward.disabled).toBe(false);
    expect(s.copy.disabled).toBe(false);
  });

  it('incoming messages cannot be recalled', () => {
    expect(menuState({ ...base, direction: 'in' }, true).recall.hidden).toBe(true);
  });

  it('a message without a Zalo id only copies and forwards', () => {
    const s = menuState({ ...base, cli_msg_id: '' }, true);
    expect(s.reply.disabled).toBe(true);
    expect(s.reply.reason).toBe('noZaloRef');
    expect(s.react.disabled).toBe(true);
    expect(s.recall.disabled).toBe(true);
    expect(s.forward.disabled).toBe(false);
  });

  it('a recalled message only copies', () => {
    const s = menuState({ ...base, recalled_at: '2026-01-01' }, true);
    expect(s.copy.disabled).toBe(false);
    expect(s.reply.disabled && s.react.disabled && s.forward.disabled).toBe(true);
    expect(s.recall.hidden).toBe(true);
  });

  it('photos, links and stickers forward; files, voice and empty photos do not', () => {
    expect(menuState({ ...base, msg_type: 'image', media_url: 'https://f21-zpc.zdn.vn/a.jpg' }, true).forward.disabled).toBe(false);
    expect(menuState({ ...base, msg_type: 'image', media_url: '', archive_status: 'saved' }, true).forward.disabled).toBe(false);
    expect(menuState({ ...base, msg_type: 'image', media_url: 'https://vnexpress.net/a.html' }, true).forward.disabled).toBe(false);
    expect(menuState({ ...base, msg_type: 'sticker', content: '[^10,501^]' }, true).forward.disabled).toBe(false);
    expect(menuState({ ...base, msg_type: 'image', media_url: '' }, true).forward.reason).toBe('forwardTextOnly');
    expect(menuState({ ...base, msg_type: 'file', content: 'EIR.pdf', media_url: 'https://f9.dlfl.vn/EIR.pdf' }, true).forward.reason).toBe('forwardTextOnly');
    expect(menuState({ ...base, msg_type: 'voice', content: '[Tin nhắn thoại]', media_url: 'https://v.zdn.vn/a.m4a' }, true).forward.reason).toBe('forwardTextOnly');
  });

  it('offline blocks Zalo actions', () => {
    const off = menuState(base, false);
    expect(off.reply.reason).toBe('offline');
    expect(off.copy.disabled).toBe(false);
  });

  it('offers the six Zalo quick reactions', () => {
    expect(ZALO_REACTIONS.map((r) => r.emoji)).toEqual(['👍', '❤️', '😆', '😮', '😭', '😡']);
  });
});

describe('sender names', () => {
  const m = (over: Record<string, string> = {}) =>
    ({ direction: 'in', sender_id: 'a', created_at: '2026-01-01 10:00:00', msg_type: 'text', ...over }) as any;

  it('names the first incoming message of each run', () => {
    expect(startsSenderRun(null, m())).toBe(true);
    expect(startsSenderRun(m(), m({ created_at: '2026-01-01 10:05:00' }))).toBe(false);
    expect(startsSenderRun(m(), m({ sender_id: 'b' }))).toBe(true);
    expect(startsSenderRun(m({ direction: 'out' }), m())).toBe(true);
    expect(startsSenderRun(m(), m({ created_at: '2026-01-01 10:11:00' }))).toBe(true);
    expect(startsSenderRun(null, m({ direction: 'out' }))).toBe(false);
  });

  it('falls back to the member list, then a label', () => {
    expect(senderDisplayName({ sender_id: 'a', sender_name: 'An' }, [], 'X')).toBe('An');
    expect(senderDisplayName({ sender_id: 'a', sender_name: '' }, [{ uid: 'a', name: 'Anh' }], 'X')).toBe('Anh');
    expect(senderDisplayName({ sender_id: 'z', sender_name: '' }, undefined, 'Thành viên')).toBe('Thành viên');
  });
});

describe('isActionNotice', () => {
  it('spots the lines Zalo writes itself', () => {
    expect(isActionNotice({ raw_meta: JSON.stringify({ cmd: 501, content: { action: 'msginfo.actionlist', title: 'X đã ghim' } }) })).toBe(true);
    expect(isActionNotice({ raw_meta: JSON.stringify({ cmd: 501, propertyExt: null }) })).toBe(false);
    expect(isActionNotice({ raw_meta: 'msginfo.actionlist {' })).toBe(false);
    expect(isActionNotice({})).toBe(false);
  });
});
