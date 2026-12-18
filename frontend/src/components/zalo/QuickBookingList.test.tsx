import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { lookupBookingTasksApi } from '../../services/api';
import type { BookingTask } from '../../types';
import { QuickBookingList } from './QuickBookingList';

vi.mock('../../services/api', () => ({ lookupBookingTasksApi: vi.fn() }));
const today = { id: 1, 'Booking No': 'TODAY1' } as BookingTask;
const older = { id: 2, 'Booking No': 'SGN123', Vessel: 'Pacific', 'Bộ sưu tập': 'Kho A' } as BookingTask;

it('looks beyond today and keeps opening details separate from inserting a draft', async () => {
  vi.mocked(lookupBookingTasksApi).mockResolvedValueOnce([older]);
  const insert = vi.fn();
  const detail = vi.fn();
  render(<QuickBookingList today={[today]} onInsert={insert} onDetail={detail} />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: ' Pacific ' } });
  fireEvent.click(await screen.findByText('SGN123'));
  expect(lookupBookingTasksApi).toHaveBeenCalledWith('Pacific', 50);
  expect(detail).toHaveBeenCalledWith(older);
  expect(insert).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('+ Chèn vào tin'));
  expect(insert).toHaveBeenCalledWith(older);
  expect(detail).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.getByText('TODAY1')).toBeVisible();
});

it('ignores late results and disables insertion without a chat', async () => {
  let finish!: (rows: BookingTask[]) => void;
  vi.mocked(lookupBookingTasksApi).mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce([]);
  render(<QuickBookingList today={[today]} onDetail={vi.fn()} />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'SGN' } });
  await waitFor(() => expect(lookupBookingTasksApi).toHaveBeenCalledWith('SGN', 50));
  fireEvent.change(input, { target: { value: 'SGNxxxx' } });
  expect(await screen.findByText('Không tìm thấy booking phù hợp.')).toBeVisible();
  await act(async () => finish([older]));
  expect(screen.queryByText('SGN123')).toBeNull();
  fireEvent.click(screen.getByLabelText('Xóa tìm kiếm booking'));
  expect(screen.getByText('+ Chèn vào tin')).toBeDisabled();
});
