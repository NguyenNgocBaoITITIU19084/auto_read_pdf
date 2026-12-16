import React, { useEffect, useState } from 'react';
import { Camera, ExternalLink, Loader2, MessageCircle, Sparkles, X } from 'lucide-react';
import { Modal } from '../common/Modal';
import { getFuelEvidenceApi } from '../../services/api';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import type { FuelEntry, FuelEvidence } from '../../types';

/** '2026-12-16 09:52:00' -> '16/12/2026 09:52' */
const stamp = (s: string) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)} ${s.slice(11, 16)}` : '');
const nf = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

const readLine = (e: FuelEvidence): string => {
  const r = e.read || {};
  return [
    r.ticket_no, r.plate,
    r.liters != null ? `${nf.format(r.liters)} lít` : '',
    r.odo != null ? `ODO ${nf.format(r.odo)}` : '',
    r.at ? stamp(r.at) : '',
  ].filter(Boolean).join(' · ');
};

interface Props {
  entry: FuelEntry;
  onClose: () => void;
  /** opens the Zalo chat scrolled to this message */
  onOpenInZalo: (threadId: string, messageId: number, createdAt: string) => void;
}

/** The proof of one fill: the Zalo photos / message it was read from, who sent them and when, what each one said,
 *  and a way to open the chat right at them. */
export const FuelEvidenceModal: React.FC<Props> = ({ entry, onClose, onOpenInZalo }) => {
  const [items, setItems] = useState<FuelEvidence[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [big, setBig] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getFuelEvidenceApi(entry.id)
      .then((r) => { if (alive) setItems(r); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [entry.id]);

  const anchor = items?.find((e) => e.id === entry.message_id) ?? items?.[0];
  const title = `Bằng chứng: ${entry.truck || 'chưa rõ xe'} · ${stamp(entry.fuel_at)}`;

  return (
    <Modal isOpen onClose={onClose} title={title} maxWidth="max-w-3xl">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-700 dark:text-slate-200">
          <span><b>{entry.liters != null ? nf.format(entry.liters) : '—'}</b> lít</span>
          <span>Phiếu <b>{entry.ticket_no || '—'}</b></span>
          <span>ODO <b>{entry.odo != null ? nf.format(entry.odo) : '—'}</b></span>
          <span className="text-slate-500">Gửi bởi <b className="text-slate-700 dark:text-slate-200">{entry.sender_name || '—'}</b>
            {entry.thread_name ? <> trong <b className="text-slate-700 dark:text-slate-200">{entry.thread_name}</b></> : null}</span>
          {anchor && (
            <button type="button" onClick={() => onOpenInZalo(anchor.thread_id, anchor.id, anchor.created_at)}
              className="ml-auto inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold bg-sky-600 text-white hover:bg-sky-700">
              <ExternalLink className="w-3.5 h-3.5" />Mở trong Zalo
            </button>
          )}
        </div>

        {failed ? (
          <div className="p-6 text-center text-sm text-rose-600">Không tải được bằng chứng</div>
        ) : items === null ? (
          <div className="p-6 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
        ) : items.length === 0 ? (
          <div className="p-6 text-center text-sm text-slate-500">Dòng này nhập tay, không có tin nhắn Zalo đi kèm.</div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
            {items.map((e) => {
              const isPhoto = e.msg_type === 'image';
              const src = isPhoto ? zaloMessageMediaUrl({ id: e.id, media_url: e.media_url, archive_status: e.archive_status || null }) : '';
              return (
                <div key={e.id} className="rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden bg-white dark:bg-slate-900 flex flex-col">
                  {isPhoto ? (
                    src ? (
                      <button type="button" onClick={() => setBig(src)} className="block bg-slate-100 dark:bg-slate-800" title="Xem ảnh lớn">
                        <img src={src} alt={e.kind_label} loading="lazy" className="w-full h-36 object-cover" />
                      </button>
                    ) : (
                      <div className="h-36 flex items-center justify-center text-xs text-slate-400 bg-slate-100 dark:bg-slate-800">Ảnh không còn</div>
                    )
                  ) : (
                    <div className="h-36 overflow-auto p-2 text-xs whitespace-pre-wrap text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800">{e.content}</div>
                  )}
                  <div className="p-2 space-y-1 text-[11px] text-slate-600 dark:text-slate-300 flex-1">
                    <div className="flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-100">
                      {isPhoto ? <Camera className="w-3 h-3" /> : <MessageCircle className="w-3 h-3" />}
                      {e.kind_label || 'Ảnh'}
                      {e.engine && (
                        <span title={e.engine === 'gemini' ? 'OCR trên máy không đọc được, đã nhờ Gemini đọc' : 'Đọc bằng OCR trên máy'}
                          className={`ml-auto inline-flex items-center gap-0.5 px-1 rounded text-[10px] ${e.engine === 'gemini'
                            ? 'bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300' : 'bg-slate-100 text-slate-500 dark:bg-slate-800'}`}>
                          {e.engine === 'gemini' && <Sparkles className="w-2.5 h-2.5" />}{e.engine === 'gemini' ? 'Gemini' : 'OCR'}
                        </span>
                      )}
                    </div>
                    {isPhoto && <div className="text-slate-800 dark:text-slate-100">{readLine(e) || (e.error || 'Không đọc được số nào')}</div>}
                    <div className="text-slate-400">{e.sender_name} · {stamp(e.created_at)}{e.recalled_at ? ' · đã thu hồi' : ''}</div>
                    <button type="button" onClick={() => onOpenInZalo(e.thread_id, e.id, e.created_at)}
                      className="inline-flex items-center gap-1 text-sky-600 hover:underline">
                      <ExternalLink className="w-3 h-3" />Mở tin này trong Zalo
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {big && (
        <div className="fixed inset-0 z-[200] bg-black/80 flex items-center justify-center p-6" onClick={() => setBig(null)}>
          <img src={big} alt="" className="max-w-full max-h-full object-contain rounded-lg" />
          <button type="button" aria-label="Đóng" onClick={() => setBig(null)}
            className="absolute top-4 right-4 p-2 rounded-full bg-white/15 text-white hover:bg-white/25"><X className="w-5 h-5" /></button>
        </div>
      )}
    </Modal>
  );
};
