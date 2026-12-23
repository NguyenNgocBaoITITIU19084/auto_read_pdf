import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { translations } from '../../i18n/translations';

vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));

import { ReactionBar, mergeReactions } from './ZaloReactions';
import type { ZaloMessage, ZaloReaction } from '../../types';

const lan = { uid: 'u1', name: 'Lan', avatar: '', mine: false };
const me = { uid: 'me', name: 'Bảo', avatar: '', mine: true };
const reactions: ZaloReaction[] = [
  { icon: '/-heart', count: 6, mine: true, names: ['Lan'], people: [{ ...lan, count: 5 }, { ...me, count: 1 }] },
  { icon: '/-strong', count: 2, mine: false, names: ['Lan'], people: [{ ...lan, count: 2 }] },
];

describe('ReactionBar', () => {
  it('opens a list of who reacted with what, filtered by icon', () => {
    render(<ReactionBar reactions={reactions} isOut={false} />);
    const chip = screen.getByRole('button');
    expect(chip).toHaveTextContent('8');
    fireEvent.click(chip);

    const rows = () => within(screen.getByRole('dialog')).getAllByRole('listitem').map((li) => li.textContent);
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatch(/Lan.*❤️ 5.*👍 2/);
    expect(rows()[1]).toMatch(/Bảo \(Bạn\).*❤️ 1/);

    fireEvent.click(screen.getByRole('tab', { name: '👍 2' }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatch(/Lan.*👍 2/);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('adds up one person over the photos of a group', () => {
    const photo = { reactions: [reactions[1]] } as ZaloMessage;
    const [merged] = mergeReactions([photo, photo]);
    expect(merged.count).toBe(4);
    expect(merged.people).toEqual([{ ...lan, count: 4 }]);
    expect(reactions[1].people![0].count).toBe(2);
  });
});
