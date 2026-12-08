import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ZaloProfileCard, profileError } from './ZaloProfileCard';
import type { ZaloProfile } from '../../types';

const profile: ZaloProfile = {
  uid: '7788',
  name: 'Mạnh Hùng',
  zaloName: 'Hùng Zalo',
  avatar: 'a.jpg',
  cover: 'c.jpg',
  status: 'Tài xế container',
  phone: '0909123456',
  gender: 'male',
  birthday: '01/02/1990',
  isFriend: true,
  isBlocked: false,
};

describe('ZaloProfileCard', () => {
  it('shows what the chat knows at once, then the Zalo profile', async () => {
    let resolve!: (p: ZaloProfile) => void;
    const load = vi.fn(() => new Promise<ZaloProfile>((r) => (resolve = r)));
    render(<ZaloProfileCard target={{ uid: '7788', name: 'Hùng', driver: 'Hùng • 51C-12345' }} load={load} onClose={() => {}} />);
    expect(load).toHaveBeenCalledWith('7788');
    expect(screen.getByRole('heading', { name: 'Hùng' })).toBeInTheDocument();
    expect(screen.getByText('Tài xế: Hùng • 51C-12345')).toBeInTheDocument();
    expect(screen.getByText('Đang tải hồ sơ Zalo…')).toBeInTheDocument();
    resolve(profile);
    expect(await screen.findByRole('heading', { name: 'Mạnh Hùng' })).toBeInTheDocument();
    expect(screen.getByText('Tên Zalo: Hùng Zalo')).toBeInTheDocument();
    expect(screen.getByText('Tài xế container')).toBeInTheDocument();
    expect(screen.getByText('0909123456')).toBeInTheDocument();
    expect(screen.getByText('Nam')).toBeInTheDocument();
    expect(screen.getByText('01/02/1990')).toBeInTheDocument();
    expect(screen.getByText('Bạn bè')).toBeInTheDocument();
  });

  it('messages the person and closes on Escape', async () => {
    const onMessage = vi.fn();
    const onClose = vi.fn();
    render(<ZaloProfileCard target={{ uid: '7788', name: 'Hùng' }} load={async () => profile} onMessage={onMessage} onClose={onClose} />);
    await screen.findByText('0909123456');
    fireEvent.click(screen.getByRole('button', { name: /Nhắn tin/ }));
    expect(onMessage).toHaveBeenCalledWith({ uid: '7788', name: 'Mạnh Hùng', phone: '0909123456', avatar: 'a.jpg' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps the saved details when Zalo fails, and has no message button in their own chat', async () => {
    render(
      <ZaloProfileCard
        target={{ uid: '1', name: 'Lan', phone: '0911' }}
        load={() => Promise.reject(new Error("Error invoking remote method 'zalo-user-profile': Error: No handler registered for 'zalo-user-profile'"))}
        onClose={() => {}}
      />
    );
    await waitFor(() => expect(screen.getByText(/khởi động lại/)).toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Lan' })).toBeInTheDocument();
    expect(screen.getByText('0911')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Nhắn tin/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Sao chép SĐT/ })).toBeInTheDocument();
  });

  it('says when Zalo is not connected', () => {
    render(<ZaloProfileCard target={{ uid: '1', name: 'Lan' }} onClose={() => {}} />);
    expect(screen.getByText(/Zalo chưa kết nối/)).toBeInTheDocument();
    expect(screen.getByText('Không công khai số điện thoại')).toBeInTheDocument();
  });

  it('words errors', () => {
    expect(profileError(new Error("Error invoking remote method 'x': Error: Chưa kết nối tài khoản Zalo"))).toBe('Chưa kết nối tài khoản Zalo');
  });
});
