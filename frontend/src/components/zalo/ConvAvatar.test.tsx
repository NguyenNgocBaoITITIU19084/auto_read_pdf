import { describe, expect, it } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { ConvAvatar } from './ZaloChatParts';

describe('ConvAvatar', () => {
  it('shows the picture when there is one', () => {
    const { container } = render(<ConvAvatar src="https://s120-ava-talk.zadn.vn/a.jpg" name="Mạnh hùng" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://s120-ava-talk.zadn.vn/a.jpg');
  });

  it('falls back to the first two letters without a picture or when it fails to load', () => {
    const { container, getByText, rerender } = render(<ConvAvatar src="" name="Báo Mới" />);
    expect(getByText('BÁ')).toBeInTheDocument();
    rerender(<ConvAvatar src="https://expired.example/a.jpg" name="Zalo" />);
    fireEvent.error(container.querySelector('img')!);
    expect(getByText('ZA')).toBeInTheDocument();
  });
});
