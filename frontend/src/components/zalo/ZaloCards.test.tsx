import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ContactCardBlock,
  ContactPickerModal,
  LocationCardBlock,
  LocationModal,
  loadPlaces,
  mapsUrl,
  parseCard,
  parseCoordinates,
} from './ZaloCards';

afterEach(() => localStorage.clear());

describe('parseCoordinates', () => {
  it('reads plain coordinates and the usual Google Maps links', () => {
    expect(parseCoordinates('10.7626, 106.7921')).toEqual({ lat: 10.7626, lon: 106.7921 });
    expect(parseCoordinates('10.7626,106.7921')).toEqual({ lat: 10.7626, lon: 106.7921 });
    expect(parseCoordinates('https://www.google.com/maps/place/C%E1%BA%A3ng/@10.7626,106.7921,15z/data=x')).toEqual({ lat: 10.7626, lon: 106.7921 });
    expect(parseCoordinates('https://www.google.com/maps?q=10.8,106.6')).toEqual({ lat: 10.8, lon: 106.6 });
    // a place link carries the pin in !3d…!4d…, which wins over the map centre after @
    expect(parseCoordinates('https://www.google.com/maps/place/X/@10.70,106.70,14z/data=!3m1!4b1!4m6!3m5!3d10.7626!4d106.7921')).toEqual({
      lat: 10.7626,
      lon: 106.7921,
    });
  });

  it('gives nothing for short links, text and out-of-range numbers', () => {
    expect(parseCoordinates('https://maps.app.goo.gl/AbCd123')).toBeNull();
    expect(parseCoordinates('Cảng Cát Lái')).toBeNull();
    expect(parseCoordinates('200, 10')).toBeNull();
    expect(parseCoordinates('0, 0')).toBeNull();
    expect(parseCoordinates('100%')).toBeNull();
  });
});

describe('parseCard', () => {
  it('knows contacts and locations, and nothing else', () => {
    expect(parseCard('{"kind":"contact","userId":"77","name":"An"}')).toEqual({ kind: 'contact', userId: '77', name: 'An', phone: undefined, avatar: undefined });
    expect(parseCard('{"kind":"location","lat":10.8,"lon":106.6,"title":"Kho"}')).toMatchObject({ kind: 'location', lat: 10.8, lon: 106.6, title: 'Kho' });
    expect(parseCard('{"kind":"contact"}')).toBeNull();
    expect(parseCard('not json')).toBeNull();
    expect(parseCard('')).toBeNull();
  });
});

describe('card bubbles', () => {
  it('a contact card offers to message them', () => {
    const onMessage = vi.fn();
    const card = { kind: 'contact' as const, userId: '77', name: 'Tài xế An', phone: '0901234567' };
    render(<ContactCardBlock card={card} isOut={false} onMessage={onMessage} />);
    expect(screen.getByText('Tài xế An')).toBeTruthy();
    expect(screen.getByText('0901234567')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Nhắn tin/ }));
    expect(onMessage).toHaveBeenCalledWith(card);
  });

  it('a location links out to Google Maps', () => {
    render(<LocationCardBlock card={{ kind: 'location', lat: 10.7626, lon: 106.7921, title: 'Cảng Cát Lái' }} isOut />);
    expect(screen.getByText('Cảng Cát Lái')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Mở Google Maps/ }).getAttribute('href')).toBe(mapsUrl(10.7626, 106.7921));
  });
});

describe('LocationModal', () => {
  it('sends a pasted place and keeps it when asked', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<LocationModal onSend={onSend} onClose={onClose} />);
    const sendBtn = screen.getByRole('button', { name: /Gửi vị trí/ }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText(/google\.com\/maps/), { target: { value: '10.7626, 106.7921' } });
    fireEvent.change(screen.getByPlaceholderText(/Cảng Cát Lái/), { target: { value: 'Cảng Cát Lái' } });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ title: 'Cảng Cát Lái', lat: 10.7626, lon: 106.7921 }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(loadPlaces()).toEqual([{ title: 'Cảng Cát Lái', lat: 10.7626, lon: 106.7921 }]);
  });

  it('a saved place fills the form; a short link explains itself', () => {
    localStorage.setItem('zalo-saved-places', JSON.stringify([{ title: 'ICD Sóng Thần', lat: 10.9, lon: 106.75 }]));
    render(<LocationModal onSend={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'ICD Sóng Thần' }));
    expect((screen.getByPlaceholderText(/Cảng Cát Lái/) as HTMLInputElement).value).toBe('ICD Sóng Thần');
    fireEvent.change(screen.getByPlaceholderText(/google\.com\/maps/), { target: { value: 'https://maps.app.goo.gl/x' } });
    expect(screen.getByText(/Link rút gọn không chứa toạ độ/)).toBeTruthy();
  });

  it('shows why a send failed and stays open', async () => {
    const onClose = vi.fn();
    render(<LocationModal onSend={vi.fn().mockRejectedValue(new Error('Zalo chưa kết nối'))} onClose={onClose} />);
    fireEvent.change(screen.getByPlaceholderText(/google\.com\/maps/), { target: { value: '10.8, 106.6' } });
    fireEvent.click(screen.getByRole('button', { name: /Gửi vị trí/ }));
    expect(await screen.findByText('Zalo chưa kết nối')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ContactPickerModal', () => {
  const people = [
    { uid: '1', name: 'Tài xế An', avatar: '', phone: '0901', extra: '51C-12345' },
    { uid: '2', name: 'Khách Bình', avatar: '', phone: '' },
  ];

  it('searches people and friends without accents, skips the open chat, and sends the pick', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const loadFriends = vi.fn().mockResolvedValue([
      { uid: '3', name: 'Điều phối Cường', avatar: '', phone: '' },
      { uid: '1', name: 'Tài xế An (bạn bè)', avatar: '', phone: '' },
    ]);
    render(<ContactPickerModal people={people} loadFriends={loadFriends} excludeUid="2" onSend={onSend} onClose={vi.fn()} />);
    await screen.findByText('Điều phối Cường');
    expect(screen.queryByText('Khách Bình')).toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    fireEvent.change(screen.getByRole('textbox', { name: 'Tìm người' }), { target: { value: 'dieu phoi' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.change(screen.getByRole('textbox', { name: 'Tìm người' }), { target: { value: '51C' } });
    fireEvent.click(screen.getByRole('option', { name: /Tài xế An/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi danh thiếp Tài xế An' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(people[0]));
  });
});

describe('current location', () => {
  const setGeo = (impl: (ok: PositionCallback, fail: PositionErrorCallback) => void) =>
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: vi.fn(impl) } });

  it('fills the coordinates from the computer and sends them', async () => {
    setGeo((ok) => ok({ coords: { latitude: 10.80123456, longitude: 106.6654321, accuracy: 35 } } as GeolocationPosition));
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<LocationModal onSend={onSend} onClose={vi.fn()} canLocate />);
    fireEvent.click(screen.getByRole('button', { name: /Dùng vị trí hiện tại/ }));
    expect(await screen.findByText(/sai số khoảng 35 m/)).toBeTruthy();
    expect((screen.getByPlaceholderText(/Cảng Cát Lái/) as HTMLInputElement).value).toBe('Vị trí hiện tại');
    fireEvent.click(screen.getByRole('button', { name: /Gửi vị trí/ }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ title: 'Vị trí hiện tại', lat: 10.801235, lon: 106.665432 }));
  });

  it('says where to allow location when the computer refuses', async () => {
    setGeo((_ok, fail) => fail({ code: 1 } as GeolocationPositionError));
    render(<LocationModal onSend={vi.fn()} onClose={vi.fn()} canLocate />);
    fireEvent.click(screen.getByRole('button', { name: /Dùng vị trí hiện tại/ }));
    expect(await screen.findByText(/Let desktop apps access your location/)).toBeTruthy();
  });

  it('has no current-location button unless the app can locate (macOS)', () => {
    render(<LocationModal onSend={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Dùng vị trí hiện tại/ })).toBeNull();
  });
});
