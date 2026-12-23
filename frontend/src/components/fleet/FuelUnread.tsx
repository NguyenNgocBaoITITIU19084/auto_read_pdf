import { useEffect, useState } from 'react';
import { ImageOff, RefreshCw } from 'lucide-react';
import * as api from '../../services/api';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import { Modal } from '../common/Modal';
import { useToastActions } from '../../context/ToastContext';
import { stamp } from './FuelParts';
import { useFuelProduct } from './fuelProduct';
import { apiError } from './fleetUtils';

export function FuelUnread({ close, changed, openSource }: {
  close: () => void;
  changed: () => void;
  openSource?: (thread: string, id: number, at: string, uid?: string) => void;
}) {
  const { addToast } = useToastActions();
  const { say, scope } = useFuelProduct();
  const [items, setItems] = useState<api.UnreadFuelPhoto[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    api.getUnreadFuelPhotos(scope).then(rows => {
      if (active) { setItems(rows); setIndex(0); setBroken(false); }
    }).catch(e => { if (active) setError(apiError(e, 'Không tải được danh sách ảnh')); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [reload, scope]);
  const current = items[index];
  const src = !current ? '' : current.saved ? api.fuelEvidenceImageUrl(current.id)
    : zaloMessageMediaUrl({ ...current, media_url: current.media_url ?? '', archive_status: current.archive_status || null });

  const resolve = async (action: 'retry' | 'skip') => {
    if (busy || !current) return;
    setBusy(true);
    setError('');
    try {
      await api.resolveUnreadFuelPhoto(current.id, action);
      changed();
      addToast(action === 'skip' ? 'Đã bỏ qua ảnh, vẫn giữ ảnh gốc' :
        'Đã đưa ảnh vào hàng đợi đọc lại', 'success');
      if (items.length === 1) close();
      else {
        setItems(items.filter(item => item.id !== current.id));
        setIndex(Math.min(index, items.length - 2));
        setBroken(false);
      }
    } catch (e) {
      setError(apiError(e, 'Không xử lý được ảnh'));
    } finally { setBusy(false); }
  };

  return <Modal isOpen onClose={close} title="Ảnh chưa đọc được" maxWidth="max-w-4xl">
    {error && <p role="alert" className="mb-3 text-sm text-rose-600">{error}
      <button type="button" className="ml-3 underline" onClick={() => setReload(v => v + 1)}>Tải lại</button></p>}
    {!current ? <p className="text-sm">{busy ? 'Đang tải ảnh…' : !error && 'Không còn ảnh cần xử lý.'}</p> :
      <div className="grid gap-5 md:grid-cols-[1fr_18rem]">
        <div className="grid h-[48vh] min-w-0 place-items-center overflow-auto rounded-xl bg-slate-100 dark:bg-slate-800">
          {src && !broken ? <img key={current.id} src={src} alt="Ảnh Zalo chưa đọc được" onError={() => setBroken(true)}
            className="max-h-[48vh] max-w-full object-contain" /> :
            <div className="p-6 text-center text-sm text-slate-500"><ImageOff className="mx-auto mb-2" />Không có ảnh để xem trước</div>}
        </div>
        <div className="flex min-w-0 flex-col gap-4 text-sm">
          <div className="flex items-center justify-between">
            <button type="button" disabled={busy || index === 0} className="text-sky-700 disabled:text-slate-400"
              onClick={() => { setBroken(false); setIndex(index - 1); }}>← Trước</button>
            <span>{index + 1} / {items.length}</span>
            <button type="button" disabled={busy || index + 1 === items.length} className="text-sky-700 disabled:text-slate-400"
              onClick={() => { setBroken(false); setIndex(index + 1); }}>Sau →</button>
          </div>
          <div className="break-words"><p className="font-semibold">{current.sender_name || 'Chưa rõ người gửi'}</p>
            <p>{current.thread_name}</p><p className="text-xs text-slate-500">{stamp(current.created_at)}</p></div>
          <p className="max-h-36 overflow-auto break-words rounded-lg bg-amber-50 p-3 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {current.error || say('Không nhận diện được thông tin đổ dầu.')}</p>
          {openSource && current.source_available && <button type="button" className="text-left text-sky-700 dark:text-sky-300"
            onClick={() => { close(); openSource(current.thread_id, current.id, current.created_at, current.account_uid); }}>Mở tin Zalo</button>}
          <div className="mt-auto flex gap-2">
            <button type="button" disabled={busy} className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-sky-700 py-2 font-semibold text-white"
              onClick={() => void resolve('retry')}><RefreshCw className="h-4 w-4" />Đọc lại</button>
            <button type="button" disabled={busy} className="rounded-lg border px-4 py-2"
              onClick={() => void resolve('skip')}>Bỏ qua</button>
          </div>
          <p className="text-xs text-slate-500">Chỉ xử lý ảnh đang xem. Bỏ qua vẫn giữ ảnh gốc.</p>
        </div>
      </div>}
  </Modal>;
}
