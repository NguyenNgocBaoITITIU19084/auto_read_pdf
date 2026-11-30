// Pure helpers for Zalo group management: what our role allows, and the people to pick from.
import type { ZaloConversation, ZaloGroupRole, ZaloPerson } from '../../types';

export function groupPermissions(myRole: ZaloGroupRole) {
  return {
    canAdd: true,
    canRename: myRole === 'owner' || myRole === 'deputy',
    canSetDeputy: myRole === 'owner',
  };
}

/** The owner removes anyone but themself; a deputy removes plain members; a member removes nobody. */
export function canRemoveMember(myRole: ZaloGroupRole, target: { uid: string; role: ZaloGroupRole }, ownId: string): boolean {
  if (target.uid === ownId) return false;
  if (myRole === 'owner') return true;
  if (myRole === 'deputy') return target.role === 'member';
  return false;
}

/** Zalo friends plus the people of 1:1 chats in the app, one entry per uid (the chat adds the driver/plate). */
export function mergePeople(friends: ZaloPerson[], conversations: ZaloConversation[]): ZaloPerson[] {
  const byUid = new Map<string, ZaloPerson>();
  for (const f of friends) if (f.uid) byUid.set(f.uid, { ...f });
  for (const c of conversations) {
    if (c.thread_type !== 'user' || !c.thread_id) continue;
    const name = c.driver_name || c.display_name || '';
    const extra = [c.driver_name, c.vehicle_plate].filter(Boolean).join(' · ');
    const hit = byUid.get(c.thread_id);
    if (hit) {
      byUid.set(c.thread_id, { ...hit, name: c.driver_name || hit.name, phone: hit.phone || c.phone || c.driver_phone || '', extra });
    } else if (name) {
      byUid.set(c.thread_id, { uid: c.thread_id, name, avatar: c.avatar || '', phone: c.driver_phone || c.phone || '', extra });
    }
  }
  return [...byUid.values()].sort((a, b) => a.name.localeCompare(b.name, 'vi'));
}

const fold = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

/** People matching a search over name, phone and driver/plate (accent-insensitive), minus `exclude`. */
export function filterPeople(people: ZaloPerson[], q: string, exclude: Set<string> = new Set()): ZaloPerson[] {
  const needle = fold(q.trim());
  const digits = q.replace(/\D/g, '');
  return people.filter((p) => {
    if (exclude.has(p.uid)) return false;
    if (!needle) return true;
    if (fold(`${p.name} ${p.extra || ''}`).includes(needle)) return true;
    return digits.length >= 3 && p.phone.replace(/\D/g, '').includes(digits);
  });
}
