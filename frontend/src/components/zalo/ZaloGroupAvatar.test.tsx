import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ZaloConvAvatar } from './ZaloGroupAvatar';
import type { ZaloConversation } from '../../types';

const conv = (over: Partial<ZaloConversation>): ZaloConversation =>
  ({ thread_id: 'g1', thread_type: 'group', display_name: 'Nhóm', avatar: '', ...over }) as ZaloConversation;

describe('ZaloConvAvatar', () => {
  it('stacks three faces and the member count for a group without a picture', () => {
    const { container } = render(
      <ZaloConvAvatar conv={conv({ member_count: 6, member_avatars: ['https://a/1', 'https://a/2', 'https://a/3', 'https://a/4'] })} title="Nhóm" />
    );
    expect(screen.getByTestId('group-avatar')).toBeInTheDocument();
    expect(container.querySelectorAll('img')).toHaveLength(3);
    expect(screen.getByText('6')).toBeInTheDocument();
  });

  it('shows four faces when the group size is unknown', () => {
    const { container } = render(
      <ZaloConvAvatar conv={conv({ member_avatars: ['https://a/1', 'https://a/2', 'https://a/3', 'https://a/4'] })} title="Nhóm" />
    );
    expect(container.querySelectorAll('img')).toHaveLength(4);
  });

  it("keeps a group's own picture", () => {
    const { container } = render(
      <ZaloConvAvatar conv={conv({ avatar: 'https://g/own', member_avatars: ['https://a/1', 'https://a/2'] })} title="Nhóm" />
    );
    expect(screen.queryByTestId('group-avatar')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://g/own');
  });

  it('falls back to initials', () => {
    render(<ZaloConvAvatar conv={conv({ thread_type: 'user' })} title="bảo" />);
    expect(screen.getByText('BẢ')).toBeInTheDocument();
  });
});
