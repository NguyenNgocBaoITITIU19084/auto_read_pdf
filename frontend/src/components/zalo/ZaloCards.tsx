// Contact cards and shared locations: the chat bubbles, and the two pickers behind the composer's "+" menu.
import React, { useEffect, useMemo, useState } from 'react';
import { Contact, Copy, Crosshair, ExternalLink, Loader2, MapPin, MessageCircle, Search, Star, Trash2, X } from 'lucide-react';
import type { ZaloPerson } from '../../types';

export interface ContactCard {
  kind: 'contact';
  userId: string;
  name: string;
  phone?: string;
  avatar?: string;
}

export interface LocationCard {
  kind: 'location';
  lat: number;
  lon: number;
  title?: string;
  desc?: string;
}

export type ZaloCard = ContactCard | LocationCard;

/** card_json as stored with a message; null when it is missing or not one we know. */
export function parseCard(raw?: string | null): ZaloCard | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw);
    if (c?.kind === 'contact' && typeof c.userId === 'string' && c.userId) {
      return { kind: 'contact', userId: c.userId, name: String(c.name || c.userId), phone: c.phone || undefined, avatar: c.avatar || undefined };
    }
    if (c?.kind === 'location' && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lon))) {
      return { kind: 'location', lat: Number(c.lat), lon: Number(c.lon), title: c.title || undefined, desc: c.desc || undefined };
    }
  } catch {
    // not JSON: shown as plain text
  }
  return null;
}

const inRange = (lat: number, lon: number) => Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);

/**
 * Coordinates from what people paste: "10.7626, 106.7921", or a Google Maps link
 * (…/@10.76,106.79,15z · …?q=10.76,106.79 · …!3d10.76!4d106.79 · …ll=10.76,106.79).
 * A short maps.app.goo.gl link holds no coordinates; null then.
 */
export function parseCoordinates(text: string): { lat: number; lon: number } | null {
  let s = String(text || '').trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    // a stray % in the text: read it as it is
  }
  s = s.replace(/\s+/g, ' ');
  if (!s) return null;
  const num = '(-?\\d{1,3}(?:\\.\\d+)?)';
  const patterns = [
    new RegExp(`!3d${num}!4d${num}`),
    new RegExp(`@${num},${num}`),
    new RegExp(`[?&](?:q|query|ll|destination|center)=${num},\\s?${num}`),
    new RegExp(`^${num}\\s*[,;]\\s*${num}$`),
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (inRange(lat, lon)) return { lat, lon };
  }
  return null;
}

export const mapsUrl = (lat: number, lon: number) => `https://www.google.com/maps?q=${lat},${lon}`;

function copy(text: string, done: (msg: string) => void, label: string) {
  navigator.clipboard?.writeText(text).then(
    () => done(`Đã sao chép ${label}`),
    () => done(`Không sao chép được ${label}`)
  );
}

const actionBtn = (isOut: boolean) =>
  `flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold cursor-pointer ${
    isOut ? 'text-white hover:bg-blue-700/60' : 'text-blue-600 dark:text-blue-300 hover:bg-slate-100 dark:hover:bg-slate-700'
  }`;

/** A contact card bubble: avatar, name, phone; message them or copy the number. */
export const ContactCardBlock: React.FC<{
  card: ContactCard;
  isOut: boolean;
  onMessage?: (card: ContactCard) => void;
  onNotice?: (msg: string) => void;
}> = ({ card, isOut, onMessage, onNotice }) => (
  <div
    data-testid="contact-card"
    className={`w-60 max-w-full mb-1 rounded-lg overflow-hidden border ${
      isOut ? 'border-blue-400/60 bg-blue-700/40' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700/50'
    }`}
  >
    <div className="flex items-center gap-2.5 p-2.5">
      <div className="w-10 h-10 rounded-full overflow-hidden bg-slate-300 dark:bg-slate-600 flex items-center justify-center shrink-0 text-xs font-bold text-slate-700 dark:text-slate-100">
        {card.avatar ? <img src={card.avatar} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" /> : card.name.slice(0, 2).toUpperCase()}
      </div>
      <div className="min-w-0">
        <div className="text-[10px] uppercase tracking-wide opacity-70 flex items-center gap-1">
          <Contact className="w-3 h-3" /> Danh thiếp Zalo
        </div>
        <div className="font-semibold text-xs truncate">{card.name}</div>
        {card.phone && <div className="text-[11px] opacity-80">{card.phone}</div>}
      </div>
    </div>
    <div className={`flex border-t ${isOut ? 'border-blue-400/60' : 'border-slate-200 dark:border-slate-600'}`}>
      {onMessage && (
        <button type="button" onClick={() => onMessage(card)} className={actionBtn(isOut)}>
          <MessageCircle className="w-3.5 h-3.5" /> Nhắn tin
        </button>
      )}
      {card.phone && (
        <button type="button" onClick={() => copy(card.phone!, onNotice ?? (() => {}), 'số điện thoại')} className={actionBtn(isOut)}>
          <Copy className="w-3.5 h-3.5" /> Sao chép SĐT
        </button>
      )}
    </div>
  </div>
);

/** A location bubble: place name, address, and a button out to Google Maps. No embedded map tiles. */
export const LocationCardBlock: React.FC<{ card: LocationCard; isOut: boolean; onNotice?: (msg: string) => void }> = ({
  card,
  isOut,
  onNotice,
}) => {
  const coords = `${card.lat.toFixed(6)}, ${card.lon.toFixed(6)}`;
  return (
    <div
      data-testid="location-card"
      className={`w-60 max-w-full mb-1 rounded-lg overflow-hidden border ${
        isOut ? 'border-blue-400/60 bg-blue-700/40' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700/50'
      }`}
    >
      <div className="flex items-start gap-2.5 p-2.5">
        <span className="w-9 h-9 rounded-full bg-rose-500 text-white flex items-center justify-center shrink-0">
          <MapPin className="w-4 h-4" />
        </span>
        <div className="min-w-0">
          <div className="font-semibold text-xs break-words">{card.title || 'Vị trí'}</div>
          {card.desc && <div className="text-[11px] opacity-80 break-words">{card.desc}</div>}
          <div className="text-[10px] opacity-60 mt-0.5">{coords}</div>
        </div>
      </div>
      <div className={`flex border-t ${isOut ? 'border-blue-400/60' : 'border-slate-200 dark:border-slate-600'}`}>
        <a href={mapsUrl(card.lat, card.lon)} target="_blank" rel="noreferrer" className={actionBtn(isOut)}>
          <ExternalLink className="w-3.5 h-3.5" /> Mở Google Maps
        </a>
        <button type="button" onClick={() => copy(coords, onNotice ?? (() => {}), 'toạ độ')} className={actionBtn(isOut)}>
          <Copy className="w-3.5 h-3.5" /> Toạ độ
        </button>
      </div>
    </div>
  );
};

const Modal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode; footer: React.ReactNode }> = ({
  title,
  onClose,
  children,
  footer,
}) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[80] bg-black/50 flex items-center justify-center p-3" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label={title} className="w-full max-w-md max-h-full flex flex-col rounded-xl bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Đóng" className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto">{children}</div>
        <div className="flex items-center justify-end gap-2 px-3 py-2 border-t border-slate-200 dark:border-slate-800 shrink-0">{footer}</div>
      </div>
    </div>
  );
};

const primaryBtn =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 cursor-pointer';
const ghostBtn = 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer';
const inputCls =
  'w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-2 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500';

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();

/**
 * Pick whose card to send: people from the chat list (drivers first) plus Zalo friends, searchable by name,
 * phone or plate. Only a Zalo user can be sent as a card, so groups are not offered.
 */
export const ContactPickerModal: React.FC<{
  people: ZaloPerson[];
  loadFriends?: () => Promise<ZaloPerson[]>;
  excludeUid?: string;
  onSend: (person: ZaloPerson) => Promise<void>;
  onClose: () => void;
}> = ({ people, loadFriends, excludeUid, onSend, onClose }) => {
  const [friends, setFriends] = useState<ZaloPerson[]>([]);
  const [loadingFriends, setLoadingFriends] = useState(!!loadFriends);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ZaloPerson | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!loadFriends) return;
    let alive = true;
    loadFriends()
      .then((list) => alive && setFriends(list))
      .catch(() => {})
      .finally(() => alive && setLoadingFriends(false));
    return () => {
      alive = false;
    };
  }, [loadFriends]);

  const list = useMemo(() => {
    const seen = new Set<string>();
    const all: ZaloPerson[] = [];
    for (const p of [...people, ...friends]) {
      if (!p.uid || p.uid === excludeUid || seen.has(p.uid)) continue;
      seen.add(p.uid);
      all.push(p);
    }
    const q = fold(query.trim());
    return q ? all.filter((p) => fold(`${p.name} ${p.phone} ${p.extra || ''}`).includes(q)) : all;
  }, [people, friends, query, excludeUid]);

  const send = async () => {
    if (!picked) return;
    setSending(true);
    setError('');
    try {
      await onSend(picked);
      onClose();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Gửi danh thiếp thất bại');
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      title="Gửi danh thiếp"
      onClose={onClose}
      footer={
        <>
          {error && <span className="mr-auto text-[11px] text-rose-600">{error}</span>}
          <button type="button" onClick={onClose} className={ghostBtn}>
            Huỷ
          </button>
          <button type="button" onClick={send} disabled={!picked || sending} className={primaryBtn}>
            {sending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {picked ? `Gửi danh thiếp ${picked.name}` : 'Chọn một người'}
          </button>
        </>
      }
    >
      <div className="p-3 pb-2 sticky top-0 bg-white dark:bg-slate-900">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm theo tên, SĐT, biển số…"
            aria-label="Tìm người"
            className={`${inputCls} pl-8`}
          />
        </div>
      </div>
      <ul className="px-2 pb-2" role="listbox" aria-label="Người có thể gửi danh thiếp">
        {list.map((p) => (
          <li key={p.uid}>
            <button
              type="button"
              role="option"
              aria-selected={picked?.uid === p.uid}
              onClick={() => setPicked(p)}
              className={`w-full flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-left cursor-pointer ${
                picked?.uid === p.uid ? 'bg-blue-50 dark:bg-blue-950/50 ring-1 ring-blue-500' : 'hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <span className="w-8 h-8 rounded-full overflow-hidden bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-[10px] font-bold text-slate-600 dark:text-slate-200 shrink-0">
                {p.avatar ? <img src={p.avatar} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" /> : p.name.slice(0, 2).toUpperCase()}
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-medium text-slate-800 dark:text-slate-100 truncate">{p.name}</span>
                {(p.phone || p.extra) && (
                  <span className="block text-[10px] text-slate-400 truncate">{[p.extra, p.phone].filter(Boolean).join(' · ')}</span>
                )}
              </span>
            </button>
          </li>
        ))}
        {list.length === 0 && !loadingFriends && <li className="px-2 py-4 text-center text-[11px] text-slate-400">Không tìm thấy ai.</li>}
        {loadingFriends && (
          <li className="px-2 py-2 flex items-center gap-2 text-[11px] text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Đang tải danh bạ Zalo…
          </li>
        )}
      </ul>
    </Modal>
  );
};

export interface SavedPlace {
  title: string;
  desc?: string;
  lat: number;
  lon: number;
}

/** Why the computer's position could not be read, in words someone can act on. */
export function geolocationError(code: number | undefined): string {
  if (code === 1) {
    return 'Windows chưa cho app dùng vị trí: mở Settings › Privacy & security › Location, bật "Location services" và "Let desktop apps access your location", rồi bấm lại.';
  }
  if (code === 3) return 'Lấy vị trí quá lâu. Kiểm tra Wi-Fi và Location trong Settings của Windows rồi thử lại.';
  return 'Máy không xác định được vị trí (cần Wi-Fi và Location của Windows đang bật). Có thể dán link Google Maps thay thế.';
}

/** The computer's position from Windows' location service (Wi-Fi based on a desktop, so tens of metres). */
export function currentPosition(): Promise<{ lat: number; lon: number; accuracy: number }> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error(geolocationError(2)));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy }),
      (e) => reject(new Error(geolocationError(e?.code))),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 }
    );
  });
}

const PLACES_KEY = 'zalo-saved-places';

export function loadPlaces(): SavedPlace[] {
  try {
    const list = JSON.parse(localStorage.getItem(PLACES_KEY) || '[]');
    return Array.isArray(list) ? list.filter((p) => p && p.title && Number.isFinite(p.lat) && Number.isFinite(p.lon)) : [];
  } catch {
    return [];
  }
}

function storePlaces(list: SavedPlace[]) {
  try {
    localStorage.setItem(PLACES_KEY, JSON.stringify(list.slice(0, 100)));
  } catch {
    // storage blocked: the list just isn't kept
  }
}

/**
 * Send a location: paste a Google Maps link or coordinates, or pick a saved place (port, ICD, customer
 * warehouse…). No map service is called; coordinates are read from the pasted text.
 */
export const LocationModal: React.FC<{
  onSend: (place: SavedPlace) => Promise<void>;
  onClose: () => void;
  /** Offer "my current location": Windows only (Electron cannot get location permission on macOS). */
  canLocate?: boolean;
}> = ({ onSend, onClose, canLocate = false }) => {
  const [places, setPlaces] = useState<SavedPlace[]>(() => loadPlaces());
  const [link, setLink] = useState('');
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [save, setSave] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [locating, setLocating] = useState(false);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const coords = parseCoordinates(link);
  const shortLink = /goo\.gl|maps\.app/i.test(link) && !coords;

  const useMyLocation = async () => {
    setLocating(true);
    setError('');
    try {
      const p = await currentPosition();
      setLink(`${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`);
      setAccuracy(Math.round(p.accuracy));
      if (!title.trim()) setTitle('Vị trí hiện tại');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : geolocationError(2));
    } finally {
      setLocating(false);
    }
  };

  const pick = (p: SavedPlace) => {
    setLink(`${p.lat}, ${p.lon}`);
    setTitle(p.title);
    setDesc(p.desc || '');
    setSave(false);
  };

  const remove = (p: SavedPlace) => {
    const next = places.filter((x) => x !== p);
    setPlaces(next);
    storePlaces(next);
  };

  const send = async () => {
    if (!coords) return;
    const place: SavedPlace = { title: title.trim() || 'Vị trí', ...(desc.trim() ? { desc: desc.trim() } : {}), ...coords };
    setSending(true);
    setError('');
    try {
      await onSend(place);
      if (save) {
        const next = [place, ...places.filter((p) => p.title !== place.title)];
        storePlaces(next);
      }
      onClose();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Gửi vị trí thất bại');
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      title="Gửi vị trí"
      onClose={onClose}
      footer={
        <>
          {error && <span className="mr-auto text-[11px] text-rose-600">{error}</span>}
          <button type="button" onClick={onClose} className={ghostBtn}>
            Huỷ
          </button>
          <button type="button" onClick={send} disabled={!coords || sending} className={primaryBtn}>
            {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <MapPin className="w-3.5 h-3.5" />}
            Gửi vị trí
          </button>
        </>
      }
    >
      <div className="p-3 space-y-2.5">
        {canLocate && (
        <button
          type="button"
          onClick={useMyLocation}
          disabled={locating}
          className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50 dark:bg-blue-950/40 text-xs font-semibold text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-950 disabled:opacity-60 cursor-pointer"
        >
          {locating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Crosshair className="w-4 h-4" />}
          {locating ? 'Đang lấy vị trí của máy…' : 'Dùng vị trí hiện tại của tôi'}
        </button>
        )}
        <label className="block">
          <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
            {canLocate ? 'Hoặc dán link Google Maps / toạ độ' : 'Link Google Maps hoặc toạ độ'}
          </span>
          <input
            autoFocus
            value={link}
            onChange={(e) => {
              setLink(e.target.value);
              setAccuracy(null);
            }}
            placeholder="https://www.google.com/maps/…@10.7626,106.7921 hoặc 10.7626, 106.7921"
            className={`${inputCls} mt-1`}
          />
          <span className={`block mt-1 text-[10px] ${coords ? 'text-emerald-600' : shortLink ? 'text-amber-600' : 'text-slate-400'}`}>
            {coords
              ? `Toạ độ: ${coords.lat}, ${coords.lon}${accuracy !== null ? ` (sai số khoảng ${accuracy} m)` : ''}`
              : shortLink
              ? 'Link rút gọn không chứa toạ độ: mở link trên trình duyệt rồi copy link đầy đủ, hoặc bấm chuột phải vào điểm trên Google Maps để copy toạ độ.'
              : 'Trên Google Maps: bấm chuột phải vào điểm, chọn dòng toạ độ để copy, rồi dán vào đây.'}
          </span>
        </label>
        <label className="block">
          <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Tên địa điểm</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="vd: Cảng Cát Lái — cổng B" className={`${inputCls} mt-1`} />
        </label>
        <label className="block">
          <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Địa chỉ / ghi chú (không bắt buộc)</span>
          <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="vd: Nguyễn Thị Định, TP Thủ Đức" className={`${inputCls} mt-1`} />
        </label>
        <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
          <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
          Lưu vào địa điểm hay dùng
        </label>

        <div>
          <h4 className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1 mb-1">
            <Star className="w-3 h-3" /> Địa điểm hay dùng
          </h4>
          {places.length === 0 ? (
            <p className="text-[11px] text-slate-400">Chưa có. Tích "Lưu vào địa điểm hay dùng" khi gửi để lần sau chọn nhanh.</p>
          ) : (
            <ul className="space-y-1">
              {places.map((p) => (
                <li key={`${p.title}-${p.lat}-${p.lon}`} className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => pick(p)}
                    className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 rounded-lg text-left hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <MapPin className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                    <span className="min-w-0">
                      <span className="block text-xs text-slate-800 dark:text-slate-100 truncate">{p.title}</span>
                      {p.desc && <span className="block text-[10px] text-slate-400 truncate">{p.desc}</span>}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => remove(p)}
                    aria-label={`Xoá ${p.title}`}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
};
