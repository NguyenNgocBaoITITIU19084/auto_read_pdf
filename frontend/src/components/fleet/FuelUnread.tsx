import { useEffect, useState, type FormEvent } from 'react';
import { ImageOff, RefreshCw } from 'lucide-react';
import * as api from '../../services/api';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import { Modal } from '../common/Modal';
import { useToastActions } from '../../context/ToastContext';
import { stamp } from './FuelParts';
import { useFuelProduct } from './fuelProduct';
import { apiError } from './fleetUtils';
import type { FuelPhotoLabel, FuelProofSlot } from '../../types';

const SLOT_NAMES: [FuelProofSlot, string][] = [['odo', 'ODO'], ['pump', 'Cây dầu'], ['plate', 'Biển số'], ['ticket', 'Phiếu']];
const INPUT = 'mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm tabular-nums dark:border-slate-700 dark:bg-slate-950';

/** What the user reads on the photo, when neither OCR nor Gemini could */
function TypeFigures({ busy, save }: { busy: boolean; save: (slot: FuelProofSlot, fields: FuelPhotoLabel['fields']) => void }) {
  const { product, say } = useFuelProduct();
  const [slot, setSlot] = useState<FuelProofSlot | ''>('');
  const [v, setV] = useState({ odo: '', liters: '', ticket_no: '', plate: '' });
  const [invalid, setInvalid] = useState('');
  const field = (key: keyof typeof v, label: string, mode?: 'numeric' | 'decimal') => (
    <label className="block text-xs">{label}
      <input value={v[key]} inputMode={mode} disabled={busy} className={INPUT} onChange={e => setV({ ...v, [key]: e.target.value })} />
    </label>
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!slot || busy) return;
    const odo = v.odo.replace(/[.,\s]/g, '');
    const liters = v.liters.trim().replace(',', '.');
    const withLiters = slot === 'pump' || slot === 'ticket';
    if (slot === 'odo' && !/^\d+$/.test(odo)) return setInvalid('Nhập số ODO, chỉ gồm chữ số');
    if (withLiters && (liters || slot === 'pump') && !(Number(liters) > 0)) return setInvalid('Nhập số lít, ví dụ 185,5');
    if (slot === 'plate' && !v.plate.trim()) return setInvalid('Nhập biển số');
    if (slot === 'ticket' && !liters && !v.ticket_no.trim()) return setInvalid('Nhập số phiếu hoặc số lít');
    setInvalid('');
    save(slot, {
      ...(slot === 'odo' ? { odo: Number(odo) } : {}),
      ...(withLiters && liters ? { liters: Number(liters) } : {}),
      ...(slot === 'ticket' && v.ticket_no.trim() ? { ticket_no: v.ticket_no.trim() } : {}),
      ...(v.plate.trim() ? { plate: v.plate.trim() } : {}),
    });
  };
  return <form onSubmit={submit} className="space-y-2" aria-label="Nhập tay">
    <p className="font-semibold">Nhập tay</p>
    <div className="grid grid-cols-4 gap-1" role="group" aria-label="Loại ảnh">
      {SLOT_NAMES.filter(([s]) => product !== 'urea' || s !== 'ticket').map(([s, name]) => (
        <button key={s} type="button" aria-pressed={slot === s} disabled={busy} onClick={() => { setSlot(s); setInvalid(''); }}
          className={`whitespace-nowrap rounded-md border px-1 py-1.5 text-xs ${slot === s
            ? 'border-sky-700 bg-sky-50 font-semibold text-sky-800 dark:bg-sky-950 dark:text-sky-200' : 'border-slate-300 dark:border-slate-700'}`}>
          {say(name)}</button>
      ))}
    </div>
    {slot === 'odo' && field('odo', 'ODO (km)', 'numeric')}
    {slot === 'ticket' && field('ticket_no', 'Số phiếu')}
    {(slot === 'pump' || slot === 'ticket') && field('liters', 'Số lít', 'decimal')}
    {slot && field('plate', slot === 'plate' ? 'Biển số' : 'Biển số xe, nếu biết (để ghép đúng phiếu)')}
    {invalid && <p role="alert" className="text-xs text-rose-600">{invalid}</p>}
    {slot && <button type="submit" disabled={busy} className="w-full rounded-lg bg-sky-700 py-2 font-semibold text-white disabled:opacity-50">Lưu số</button>}
  </form>;
}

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

  const resolve = async (run: (id: number) => Promise<unknown>, done: string) => {
    if (busy || !current) return;
    setBusy(true);
    setError('');
    try {
      await run(current.id);
      changed();
      addToast(done, 'success');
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
          <TypeFigures key={current.id} busy={busy} save={(slot, fields) =>
            void resolve(id => api.typeUnreadFuelPhoto(id, slot, fields), 'Đã lưu số, ảnh đang được ghép vào phiếu')} />
          <div className="mt-auto flex gap-2">
            <button type="button" disabled={busy} className="flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 py-2 font-semibold dark:border-slate-700"
              onClick={() => void resolve(id => api.resolveUnreadFuelPhoto(id, 'retry'), 'Đã đưa ảnh vào hàng đợi đọc lại')}><RefreshCw className="h-4 w-4" />Đọc lại</button>
            <button type="button" disabled={busy} className="rounded-lg border px-4 py-2"
              onClick={() => void resolve(id => api.resolveUnreadFuelPhoto(id, 'skip'), 'Đã bỏ qua ảnh, vẫn giữ ảnh gốc')}>Bỏ qua</button>
          </div>
          <p className="text-xs text-slate-500">Chỉ xử lý ảnh đang xem. Bỏ qua vẫn giữ ảnh gốc.</p>
        </div>
      </div>}
  </Modal>;
}
