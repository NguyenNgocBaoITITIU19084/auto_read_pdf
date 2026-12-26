import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { UnscannedFuelButton } from './UnscannedFuelButton';

const photo = { id: 7, thread_id: 'g', thread_name: 'Bảo vệ', sender_name: 'Mạnh Hùng', created_at: '2026-12-25 08:05:00', product: 'diesel', reason: 'Chưa được quét' };
const list = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ getUnscannedFuelPhotos: list }));

it('counts on hover, lists on click, and opens the message picked', async () => {
  list.mockResolvedValue([photo]);
  const onOpen = vi.fn();
  render(<UnscannedFuelButton onOpen={onOpen} />);
  const button = await screen.findByRole('button', { name: '1 ảnh phiếu chưa được quét' });
  fireEvent.mouseEnter(button.parentElement!);
  expect(screen.getByRole('tooltip')).toHaveTextContent('1 ảnh phiếu chưa được quét');
  fireEvent.click(button);
  expect(screen.getByText('08:05 25/12')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Mạnh Hùng'));
  expect(onOpen).toHaveBeenCalledWith(photo);
  expect(screen.queryByText('Mạnh Hùng')).toBeNull();
});

it('says so when nothing is left', async () => {
  list.mockResolvedValue([]);
  render(<UnscannedFuelButton onOpen={vi.fn()} />);
  expect(await screen.findByRole('button', { name: 'Không có ảnh phiếu nào chưa quét' })).toBeInTheDocument();
});

it('pages a long list', async () => {
  list.mockResolvedValue(Array.from({ length: 23 }, (_, i) => ({ ...photo, id: i, sender_name: `Người ${i}` })));
  render(<UnscannedFuelButton onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '23 ảnh phiếu chưa được quét' }));
  expect(screen.getAllByRole('listitem')).toHaveLength(10);
  expect(screen.getByRole('button', { name: 'Trước' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Sau' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sau' }));
  expect(screen.getByText('Trang 3 / 3')).toBeInTheDocument();
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.getByRole('button', { name: 'Sau' })).toBeDisabled();
});
