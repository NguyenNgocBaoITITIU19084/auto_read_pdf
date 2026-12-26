import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, ScanLine } from 'lucide-react';
import { getUnscannedFuelPhotos, type UnscannedFuelPhoto } from '../../services/api';
import { Modal } from '../common/Modal';
import { IconTip } from './IconTip';

const POLL_MS = 20_000;
const PAGE_SIZE = 10;

/** "2026-12-25 08:05:00" -> "08:05 25/12" */
const stamp = (at: string) => `${at.slice(11, 16)} ${at.slice(8, 10)}/${at.slice(5, 7)}`;

/** Photos of the groups watched for fuel / urea that are in no log yet: how many on hover, the list in a popup on
 *  click, and a click on one opens its message. */
export const UnscannedFuelButton: React.FC<{ onOpen: (photo: UnscannedFuelPhoto) => void }> = ({ onOpen }) => {
  const [items, setItems] = useState<UnscannedFuelPhoto[]>([]);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);

  const load = useCallback(() => {
    // on failure (backend busy or restarting) the last list stays
    getUnscannedFuelPhotos().then(setItems).catch(() => {});
  }, []);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const count = items.length;
  const label = count ? `${count} ảnh phiếu chưa được quét` : 'Không có ảnh phiếu nào chưa quét';
  // the list can get shorter while it is open
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  const current = Math.min(page, pages);
  const shown = items.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const pageButton = 'inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg font-semibold cursor-pointer text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-default dark:text-slate-200 dark:hover:bg-slate-800';

  return (
    <>
      <IconTip tip={open ? '' : label} className="inline-flex">
        <button
          type="button"
          onClick={() => {
            load();
            setPage(1);
            setOpen(true);
          }}
          aria-haspopup="dialog"
          aria-label={label}
          className={`relative inline-flex items-center justify-center w-8 h-8 rounded-lg cursor-pointer ${
            count
              ? 'bg-rose-50 text-rose-700 hover:bg-rose-100 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-900/50'
              : 'bg-slate-100 text-slate-500 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700'
          }`}
        >
          <ScanLine className="w-4 h-4" />
          {count > 0 && (
            <span className="absolute -top-1 -right-1 min-w-4 px-1 rounded-full bg-rose-600 text-white text-[10px] font-semibold leading-4 text-center">
              {count > 99 ? '99+' : count}
            </span>
          )}
        </button>
      </IconTip>
      <Modal isOpen={open} onClose={() => setOpen(false)} title={label}>
        {count === 0 ? (
          <p className="text-sm text-slate-500 dark:text-slate-400">Mọi ảnh trong các nhóm theo dõi dầu và urê đã được quét.</p>
        ) : (
          <ul key={current} className="-mx-3 max-h-[58vh] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {shown.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpen(p);
                  }}
                  className="w-full px-3 py-2.5 rounded-lg text-left text-sm cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-slate-500 dark:text-slate-400" title={p.sender_name}>
                      Người gửi: <span className="font-semibold text-slate-800 dark:text-slate-100">{p.sender_name || 'chưa rõ tên'}</span>
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{stamp(p.created_at)}</span>
                  </span>
                  <span className="block truncate text-xs text-slate-500 dark:text-slate-400">
                    {p.product === 'urea' ? 'Urê' : 'Dầu'} · {p.thread_name}
                  </span>
                  <span className="block text-xs break-words text-rose-600 dark:text-rose-400">{p.reason}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {pages > 1 && (
          <nav aria-label="Phân trang" className="mt-4 flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
            <button type="button" disabled={current === 1} onClick={() => setPage(current - 1)} className={pageButton}>
              <ChevronLeft className="w-4 h-4" /> Trước
            </button>
            <span className="tabular-nums">Trang {current} / {pages}</span>
            <button type="button" disabled={current === pages} onClick={() => setPage(current + 1)} className={pageButton}>
              Sau <ChevronRight className="w-4 h-4" />
            </button>
          </nav>
        )}
      </Modal>
    </>
  );
};
