import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ZaloBookingScan, ZaloBookingScanStatus } from '../../types';
import { MessageScanStatus } from './MessageScanStatus';

const scan = (status: ZaloBookingScanStatus) => ({ status } as ZaloBookingScan);

it('shows separate hover explanations when a photo belongs to both records', () => {
  render(<MessageScanStatus overlay onOpenFuel={vi.fn()} message={{ id: 17, booking_scan: scan('saved'), fuel_status: 'added' }} />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  for (const text of ['Đã quét booking', 'Đã thêm vào sổ dầu']) {
    const icon = screen.getByLabelText(text);
    expect(icon.querySelectorAll('svg')).toHaveLength(2);
    fireEvent.mouseEnter(icon);
    expect(screen.getByRole('tooltip')).toHaveTextContent(text);
    fireEvent.mouseLeave(icon);
    expect(screen.queryByRole('tooltip')).toBeNull();
  }
});

it.each(['manual', 'downloading', 'scanning', 'error', 'not_booking', 'no_data', 'expired'] as const)(
  'does not check off incomplete or unsuccessful results (%s)', (status) => {
    const { container } = render(<MessageScanStatus onOpenFuel={vi.fn()} message={{ id: 17, booking_scan: scan(status), fuel_status: 'reading' }} />);
    expect(container).toBeEmptyDOMElement();
  },
);

it('shows only the fuel badge on an unscanned booking candidate', () => {
  render(<MessageScanStatus onOpenFuel={vi.fn()} message={{ id: 17, booking_scan: scan('manual'), fuel_status: 'added' }} />);
  expect(screen.getByLabelText('Đã thêm vào sổ dầu')).toBeInTheDocument();
  expect(screen.queryByLabelText('Đã quét booking')).toBeNull();
});

it('shows a completed scan even while the booking awaits review', () => {
  render(<MessageScanStatus onOpenFuel={vi.fn()} message={{ id: 17, booking_scan: scan('pending_review') }} />);
  expect(screen.getByLabelText('Đã quét booking')).toBeInTheDocument();
  expect(screen.queryByLabelText('Đã thêm vào sổ dầu')).toBeNull();
});

it('opens the linked fuel entry from a photo without opening the image viewer', () => {
  const open = vi.fn();
  const zoom = vi.fn();
  render(
    <div onClick={zoom}>
      <MessageScanStatus overlay onOpenFuel={open} message={{ id: 73, fuel_status: 'added' }} />
    </div>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Mở chi tiết phiếu đổ dầu' }));
  expect(open).toHaveBeenCalledWith(73);
  expect(zoom).not.toHaveBeenCalled();
});
