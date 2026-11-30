import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { translations } from '../../i18n/translations';

let collection: { id: number } | null = { id: 7 };
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi, activeCollection: collection }) }));
const searchContainersApi = vi.fn();
const getSpItcCaptchaApi = vi.fn();
vi.mock('../../services/api', () => ({
  searchContainersApi: (...a: unknown[]) => searchContainersApi(...a),
  getSpItcCaptchaApi: () => getSpItcCaptchaApi(),
}));

import { ContainerLookupCard } from './ContainerLookupCard';

beforeEach(() => {
  collection = { id: 7 };
  searchContainersApi.mockReset();
  getSpItcCaptchaApi.mockReset();
  localStorage.setItem('last_container_site_id', 'CTL');
});

describe('ContainerLookupCard', () => {
  it('looks selected container numbers up right away and shows the newest event', async () => {
    searchContainersApi.mockResolvedValue({
      count: 2,
      items: [
        { containerno: 'CSQU3054383', event_type: 'GATE IN', event_time: '2026-11-29 08:00', location: 'A1' },
        { containerno: 'CSQU3054383', event_type: 'LOAD', event_time: '2026-11-30 09:00', location: 'VSL', fel: 'F' },
      ],
    });
    render(<ContainerLookupCard initialQuery="CSQU3054383" x={0} y={0} onClose={() => {}} />);
    await waitFor(() => expect(searchContainersApi).toHaveBeenCalledWith(7, 'CTL', 'CSQU3054383', false, false, undefined, undefined));
    expect(await screen.findByText('LOAD')).toBeInTheDocument();
    expect(screen.getByText('VSL')).toBeInTheDocument();
    expect(screen.getByText('CTL · 2 tác nghiệp')).toBeInTheDocument();
  });

  it('says when ePort has nothing', async () => {
    searchContainersApi.mockResolvedValue({ count: 0, items: [], message: '' });
    render(<ContainerLookupCard initialQuery="CSQU3054383" x={0} y={0} onClose={() => {}} />);
    expect(await screen.findByText('Không tìm thấy thông tin trên ePort')).toBeInTheDocument();
  });

  it('SP-ITC asks for its code before searching, then moves to the next one', async () => {
    localStorage.setItem('last_container_site_id', 'ITC');
    getSpItcCaptchaApi.mockResolvedValue({ session_id: 's1', image_data: 'data:image/png;base64,AA' });
    searchContainersApi.mockResolvedValue({
      count: 1, items: [{ containerno: 'CSQU3054383', event_type: 'DISCHARGE', event_time: 't' }],
      remaining: ['TEMU1234567'], next_captcha: { session_id: 's2', image_data: 'data:image/png;base64,BB' },
    });
    render(<ContainerLookupCard initialQuery="CSQU3054383, TEMU1234567" x={0} y={0} onClose={() => {}} />);
    await screen.findByAltText('Mã xác nhận SP-ITC');
    expect(searchContainersApi).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText('Nhập mã trong ảnh'), { target: { value: 'ab12' } });
    fireEvent.click(screen.getByText('Tra cứu'));
    await waitFor(() =>
      expect(searchContainersApi).toHaveBeenCalledWith(7, 'ITC', 'CSQU3054383, TEMU1234567', false, false, 'ab12', 's1')
    );
    expect(await screen.findByText('DISCHARGE')).toBeInTheDocument();
    expect(screen.getByText('Còn 1 cont — nhập mã mới để tra tiếp')).toBeInTheDocument();
    expect((screen.getByPlaceholderText('Số container, cách nhau bằng dấu phẩy') as HTMLInputElement).value).toBe('TEMU1234567');
  });

  it('needs a collection', async () => {
    collection = null;
    render(<ContainerLookupCard initialQuery="CSQU3054383" x={0} y={0} onClose={() => {}} />);
    expect(await screen.findByText('Chọn một bộ sưu tập ở tab Tra cứu Cont trước')).toBeInTheDocument();
    expect(searchContainersApi).not.toHaveBeenCalled();
  });

  it('warns about a wrong check digit', () => {
    localStorage.setItem('last_container_site_id', 'ITC');
    getSpItcCaptchaApi.mockResolvedValue({ session_id: 's1', image_data: '' });
    render(<ContainerLookupCard initialQuery="CSQU3054384" x={0} y={0} onClose={() => {}} />);
    expect(screen.getByText(/Số kiểm tra không khớp/)).toBeInTheDocument();
  });
});

describe('ContainerLookupCard insert', () => {
  it('inserts one result or all of them', async () => {
    searchContainersApi.mockResolvedValue({
      count: 2,
      items: [
        { containerno: 'CSQU3054383', event_type: 'LOAD', event_time: '30/11 09:00', location: 'VSL' },
        { containerno: 'TEMU1234567', event_type: 'GATE OUT', event_time: '29/11 10:00' },
      ],
    });
    const onInsert = vi.fn();
    render(<ContainerLookupCard initialQuery="CSQU3054383 TEMU1234567" x={0} y={0} onInsert={onInsert} onClose={() => {}} />);
    await screen.findByText('LOAD');
    fireEvent.click(screen.getAllByText('Chèn vào tin')[0]);
    expect(onInsert).toHaveBeenLastCalledWith('CSQU3054383 (CTL): LOAD · 30/11 09:00 · Vị trí bãi: VSL');
    fireEvent.click(screen.getByText('Chèn tất cả (2)'));
    expect(onInsert).toHaveBeenLastCalledWith('CSQU3054383 (CTL): LOAD · 30/11 09:00 · Vị trí bãi: VSL\nTEMU1234567 (CTL): GATE OUT · 29/11 10:00');
  });

  it('has no insert button without a chat to insert into', async () => {
    searchContainersApi.mockResolvedValue({ count: 1, items: [{ containerno: 'CSQU3054383', event_type: 'LOAD' }] });
    render(<ContainerLookupCard initialQuery="CSQU3054383" x={0} y={0} onClose={() => {}} />);
    await screen.findByText('LOAD');
    expect(screen.queryByText('Chèn vào tin')).toBeNull();
  });
});
