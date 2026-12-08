import React, { useEffect, useState } from 'react';
import { Cake, Copy, Loader2, MessageCircle, Phone, Truck, User, X } from 'lucide-react';
import type { ZaloProfile } from '../../types';

/** Who the card is about, before (or without) Zalo's answer: what the chat already knows. */
export interface ProfileTarget {
  uid: string;
  name: string;
  avatar?: string;
  phone?: string;
  /** Linked driver and plate, when this person is one of ours. */
  driver?: string;
}

/** A failed profile call, in words: an app not restarted after an update has no handler for it yet. */
export function profileError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  if (/No handler registered/i.test(msg)) return 'App cần khởi động lại để xem hồ sơ Zalo (vừa cập nhật).';
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || 'Không tải được hồ sơ Zalo.';
}

interface Props {
  target: ProfileTarget;
  /** Fetches the Zalo profile; absent when Zalo is not connected or the app is older. */
  load?: (uid: string) => Promise<ZaloProfile>;
  /** "Nhắn tin": absent when the card is opened from that person's own 1:1 chat. */
  onMessage?: (p: { uid: string; name: string; phone: string; avatar: string }) => void;
  onNotice?: (msg: string) => void;
  onClose: () => void;
}

const GENDER: Record<string, string> = { male: 'Nam', female: 'Nữ' };

/** Zalo-style profile: cover, avatar, name, bio, phone and birthday when shared, and the linked driver. */
export const ZaloProfileCard: React.FC<Props> = ({ target, load, onMessage, onNotice, onClose }) => {
  const [profile, setProfile] = useState<ZaloProfile | null>(null);
  const [loading, setLoading] = useState(!!load);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!load) return;
    let live = true;
    setLoading(true);
    setError('');
    load(target.uid)
      .then((p) => live && setProfile(p))
      .catch((e: unknown) => live && setError(profileError(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [load, target.uid]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const name = profile?.name || target.name || 'Người dùng Zalo';
  const avatar = profile?.avatar || target.avatar || '';
  const phone = profile?.phone || target.phone || '';
  const zaloName = profile?.zaloName && profile.zaloName !== name ? profile.zaloName : '';
  const copyPhone = () =>
    navigator.clipboard?.writeText(phone).then(
      () => onNotice?.('Đã sao chép số điện thoại'),
      () => onNotice?.('Không sao chép được số điện thoại')
    );

  const row = 'flex items-center gap-2.5 text-xs text-slate-700 dark:text-slate-200';
  return (
    <div className="fixed inset-0 z-[80] bg-black/50 flex items-center justify-center p-3" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label={`Hồ sơ ${name}`} className="w-full max-w-sm max-h-full overflow-y-auto rounded-xl bg-white dark:bg-slate-900 shadow-2xl">
        <div className="relative h-28 bg-gradient-to-br from-blue-500 to-sky-400">
          {profile?.cover && <img src={profile.cover} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" />}
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="absolute top-2 right-2 p-1.5 rounded-full bg-black/30 text-white hover:bg-black/50 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-4 pb-4">
          <div className="relative -mt-10 flex flex-col items-center text-center">
            <div className="w-20 h-20 rounded-full ring-4 ring-white dark:ring-slate-900 overflow-hidden bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-lg font-bold text-slate-600 dark:text-slate-200">
              {avatar ? <img src={avatar} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" /> : name.slice(0, 2).toUpperCase()}
            </div>
            <h3 className="mt-2 text-base font-semibold text-slate-900 dark:text-slate-50">{name}</h3>
            {zaloName && <div className="text-[11px] text-slate-500">Tên Zalo: {zaloName}</div>}
            {profile?.status && <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 whitespace-pre-line break-words">{profile.status}</p>}
            {profile && (
              <span className="mt-1.5 text-[10px] px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500">
                {profile.isBlocked ? 'Đã chặn' : profile.isFriend ? 'Bạn bè' : 'Chưa kết bạn'}
              </span>
            )}
          </div>

          <div className="mt-4 space-y-2.5">
            {loading && (
              <div className="flex items-center gap-2 text-[11px] text-slate-400">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Đang tải hồ sơ Zalo…
              </div>
            )}
            {error && <p className="text-[11px] text-amber-600">{error}</p>}
            {!load && <p className="text-[11px] text-amber-600">Zalo chưa kết nối: chỉ hiện thông tin đã lưu.</p>}
            {target.driver && (
              <div className={row}>
                <Truck className="w-4 h-4 text-slate-400 shrink-0" /> <span>Tài xế: {target.driver}</span>
              </div>
            )}
            <div className={row}>
              <Phone className="w-4 h-4 text-slate-400 shrink-0" />
              <span className={phone ? '' : 'text-slate-400'}>{phone || 'Không công khai số điện thoại'}</span>
            </div>
            {profile?.gender && (
              <div className={row}>
                <User className="w-4 h-4 text-slate-400 shrink-0" /> <span>{GENDER[profile.gender]}</span>
              </div>
            )}
            {profile?.birthday && (
              <div className={row}>
                <Cake className="w-4 h-4 text-slate-400 shrink-0" /> <span>{profile.birthday}</span>
              </div>
            )}
          </div>

          {(onMessage || phone) && (
            <div className="mt-4 flex gap-2">
              {onMessage && (
                <button
                  type="button"
                  onClick={() => onMessage({ uid: target.uid, name, phone, avatar })}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer"
                >
                  <MessageCircle className="w-4 h-4" /> Nhắn tin
                </button>
              )}
              {phone && (
                <button
                  type="button"
                  onClick={copyPhone}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Copy className="w-4 h-4" /> Sao chép SĐT
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
