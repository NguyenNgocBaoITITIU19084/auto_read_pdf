import { describe, expect, it } from 'vitest';
import { canRemoveMember, filterPeople, groupPermissions, mergePeople } from './zaloGroups';
import type { ZaloConversation } from '../../types';

describe('group permissions', () => {
  it('follows Zalo roles', () => {
    expect(groupPermissions('owner')).toEqual({ canAdd: true, canRename: true, canSetDeputy: true });
    expect(groupPermissions('deputy')).toEqual({ canAdd: true, canRename: true, canSetDeputy: false });
    expect(groupPermissions('member')).toEqual({ canAdd: true, canRename: false, canSetDeputy: false });
  });

  it('decides who can be removed', () => {
    const member = { uid: 'a', role: 'member' as const };
    const deputy = { uid: 'b', role: 'deputy' as const };
    expect(canRemoveMember('owner', deputy, 'me')).toBe(true);
    expect(canRemoveMember('owner', { uid: 'me', role: 'owner' }, 'me')).toBe(false);
    expect(canRemoveMember('deputy', member, 'me')).toBe(true);
    expect(canRemoveMember('deputy', deputy, 'me')).toBe(false);
    expect(canRemoveMember('member', member, 'me')).toBe(false);
  });
});

describe('people', () => {
  const convs = [
    { thread_id: 'u1', thread_type: 'user', display_name: 'Zalo An', driver_name: 'Nguyễn Văn An', vehicle_plate: '51C-123.45', phone: '0901234567', avatar: '' },
    { thread_id: 'u3', thread_type: 'user', display_name: 'Đức', phone: '', avatar: 'd.jpg' },
    { thread_id: 'g1', thread_type: 'group', display_name: 'Nhóm' },
  ] as ZaloConversation[];
  const friends = [
    { uid: 'u1', name: 'An Zalo', avatar: 'a.jpg', phone: '' },
    { uid: 'u2', name: 'Bình', avatar: '', phone: '0987000111' },
  ];

  it('merges friends and 1:1 chats by uid, preferring the driver name', () => {
    const people = mergePeople(friends, convs);
    expect(people.map((p) => p.uid)).toEqual(['u2', 'u3', 'u1']);
    const an = people.find((p) => p.uid === 'u1')!;
    expect(an.name).toBe('Nguyễn Văn An');
    expect(an.avatar).toBe('a.jpg');
    expect(an.phone).toBe('0901234567');
  });

  it('searches name, plate and phone without accents', () => {
    const people = mergePeople(friends, convs);
    expect(filterPeople(people, 'duc').map((p) => p.uid)).toEqual(['u3']);
    expect(filterPeople(people, '51c').map((p) => p.uid)).toEqual(['u1']);
    expect(filterPeople(people, '0987').map((p) => p.uid)).toEqual(['u2']);
    expect(filterPeople(people, '', new Set(['u2'])).map((p) => p.uid)).toEqual(['u3', 'u1']);
  });
});
