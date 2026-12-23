import { useState, type ReactNode } from 'react';
import { ChevronDown, ExternalLink, Image, Pencil, X } from 'lucide-react';
import { fuelEvidenceImageUrl, updateFuelEvidenceApi } from '../../services/api';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import type { FuelEntry, FuelEvidence, FuelProofSlot, FuelRole } from '../../types';
import { apiError } from './fleetUtils';
import { useFuelProduct } from './fuelProduct';
import { roleLabels as labels } from './FuelGroupRoles';
import { FuelReviewColumns, nf, proofSlots, stamp } from './FuelParts';

const slotNames = { ticket: 'Phiếu dầu', plate: 'Biển số', pump: 'Cây dầu', odo: 'ODO' };
const slots: Record<FuelRole, FuelProofSlot[]> = {
  manager: ['ticket'], dispatcher: ['ticket'], guard: ['ticket', 'plate', 'pump', 'odo'],
};
const issues: Record<string, string> = {
  reading: 'Đang đọc lại ảnh, vui lòng chờ trước khi duyệt',
  unassigned: 'Có ảnh chưa gán vai trò', guard_group: 'Ảnh bảo vệ phải gửi trong nhóm Zalo',
  senders: 'Bộ ảnh có nhiều người báo, kiểm tra lại từng lượt',
  unsaved: 'Có chứng từ chưa lưu được bản ảnh',
  ticket_no: 'Mã phiếu không khớp', plate: 'Biển số không khớp', liters: 'Số lít không khớp', odo: 'ODO không khớp',
};
const fieldClass = 'w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950';

interface Props {
  entry: FuelEntry;
  messages: FuelEvidence[] | null;
  onPreview: (src: string) => void;
  onSource: (photo: FuelEvidence) => void;
  onChanged: (messages: FuelEvidence[]) => void;
  warnings: ReactNode;
  editDetails: ReactNode;
  fallbackComparison: ReactNode;
}

export function FuelReconciliation({ entry, messages, onPreview, onSource, onChanged, warnings, editDetails, fallbackComparison }: Props) {
  const [editing, setEditing] = useState<FuelEvidence | null>(null);
  const { say } = useFuelProduct();
  const report = entry.reconciliation;
  if (!report) return null;
  const asked = (role: FuelRole) => role === 'guard' && !(messages ?? []).some(m => m.role === 'guard' && m.slot === 'ticket')
    ? slots.guard.filter(slot => proofSlots(entry).includes(slot)) : slots[role];
  const remaining = (messages ?? []).filter(m => m.msg_type === 'image' && (!m.role || !m.slot || !slots[m.role].includes(m.slot)));

  const tile = (m: FuelEvidence) => {
    const src = m.saved ? fuelEvidenceImageUrl(m.id) :
      zaloMessageMediaUrl({ id: m.id, media_url: m.media_url, archive_status: m.archive_status || null });
    const value = m.slot === 'pump' ? fmt(m.read.liters, ' L') : m.slot === 'odo' ? fmt(m.read.odo, ' km') :
      [m.read.ticket_no, m.read.plate, m.read.liters != null ? fmt(m.read.liters, ' L') : ''].filter(Boolean).join(' · ');
    return (
      <article key={m.id} className="min-w-0 overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
        <button type="button" disabled={!src} onClick={() => src && onPreview(src)} aria-label={m.kind_label}
          className="flex h-40 w-full items-center justify-center overflow-hidden bg-slate-100 hover:ring-2 hover:ring-inset hover:ring-sky-500 focus-visible:outline-sky-500 sm:h-52 lg:h-64 dark:bg-slate-800">
          {src ? <img loading="lazy" src={src} alt={m.kind_label} className="block max-h-full max-w-full object-contain" /> : <Image className="w-4 text-slate-400" />}
        </button>
        <div className="min-w-0 px-3 py-2.5">
          <p className="text-[11px] text-slate-500">{m.kind_label}</p>
          <p className="break-words text-xs font-semibold tabular-nums">{value || 'Chưa đọc được số'}</p>
          <p className="mt-0.5 text-[11px] text-slate-500" title={m.thread_name}>{m.sender_name} · {stamp(m.created_at)}</p>
          {m.role === 'guard' && m.content && <p className="mt-1 whitespace-pre-wrap break-words text-xs">{m.content}</p>}
          {m.photo_status === 'reread_failed' && <p className="text-xs text-amber-700 dark:text-amber-300">
            Đọc lại thất bại. Đang giữ kết quả cũ. {m.error}
          </p>}
          {m.recalled_at && <p className="text-[11px] text-amber-700 dark:text-amber-300">Tin đã thu hồi</p>}
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs">
            <button type="button" onClick={() => setEditing(m)} className="inline-flex items-center gap-1 text-slate-600 hover:text-sky-700 dark:text-slate-300">
              <Pencil className="w-3" />Gán / sửa
            </button>
            {m.source_available !== false && <button type="button" onClick={() => onSource(m)} className="inline-flex items-center gap-1 text-sky-700 hover:underline dark:text-sky-300">
              <ExternalLink className="w-3" />Tin Zalo
            </button>}
            {m.source_available === false && <span className="text-slate-500">Tin gốc đã mất</span>}
          </div>
        </div>
      </article>
    );
  };

  const roles: FuelRole[] = (['manager', 'dispatcher', 'guard'] as FuelRole[]).filter(role => role === 'guard' || report.counts[role]);
  const read = (role: FuelRole, slot: FuelProofSlot) => messages?.find(m => m.role === role && m.slot === slot)?.read;
  const hasRoles = roles.some(role => report.counts[role] > 0);
  const measurements = [
    {
      label: 'Số lít',
      values: roles.map(role => fmt(role !== 'guard' ? read(role, 'ticket')?.liters : report.actual_liters, ' L')),
    },
    {
      label: 'Biển số',
      values: roles.map(role => (role !== 'guard' ? read(role, 'ticket')?.plate : read(role, 'plate')?.plate) || '—'),
    },
    {
      label: 'ODO',
      values: roles.map(role => fmt(role !== 'guard' ? read(role, 'ticket')?.odo : report.actual_odo, '')),
    },
  ];

  return (
    <section aria-label={say('Đối chiếu đổ dầu')} className="flex min-h-0 flex-1 flex-col">
      <FuelReviewColumns evidence={
        <>
          {messages === null && <p className="text-sm text-slate-500">Đang tải chứng từ…</p>}
          {!!remaining.length && <section aria-label="Ảnh cần phân loại" className="space-y-2">
            <h5 className="text-sm font-semibold">Ảnh cần phân loại <span className="ml-1 text-xs font-normal text-slate-500">{remaining.length}</span></h5>
            <div className="grid gap-2 sm:grid-cols-2">{remaining.map(tile)}</div>
          </section>}
          <div className="space-y-2">
            {roles.length === 1 && <p className="text-xs text-slate-500">Chưa thấy phiếu gửi duyệt. Có thể duyệt bằng bộ ảnh Bảo vệ.</p>}
            {roles.map(role => {
              const assigned = (messages ?? []).filter(m => m.role === role && m.slot && slots[role].includes(m.slot));
              const missing = asked(role).filter(slot => !assigned.some(m => m.slot === slot));
              const unread = slots[role].filter(slot => report.missing.some(key => key.startsWith(`${role}.${slot}.`)));
              return (
                <details key={role} open={report.counts[role] > 0 || undefined}
                  className="group rounded-lg border border-slate-200 dark:border-slate-800">
                  <summary className="flex min-h-10 cursor-pointer list-none items-center gap-x-2 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800/60 [&::-webkit-details-marker]:hidden">
                    <span className="text-sm font-medium">{labels[role]}</span>
                    <span className="ml-auto rounded bg-slate-100 px-1.5 py-0.5 text-xs tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300">{report.counts[role]}/{asked(role).length} ảnh</span>
                    <ChevronDown className="h-4 w-4 text-slate-400 group-open:rotate-180" />
                  </summary>
                  <div className="space-y-2 border-t border-slate-100 px-3 py-2.5 dark:border-slate-800">
                    {!!missing.length && <p className="text-xs text-slate-500">Thiếu {missing.map(slot => say(slotNames[slot])).join(' · ')}</p>}
                    {!!unread.length && <p className="text-xs text-amber-700 dark:text-amber-300">Chưa đọc đủ số trên {unread.map(slot => say(slotNames[slot])).join(' · ')}</p>}
                    {!!assigned.length && <div className="grid gap-2 sm:grid-cols-2">{assigned.map(tile)}</div>}
                  </div>
                </details>
              );
            })}
          </div>
        </>
      } numbers={
        <>
          <div className="overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3.5 py-2.5 dark:bg-slate-800/60">
              <h4 className="text-sm font-semibold">{say('Đối chiếu đổ dầu')}</h4>
              <span className={report.state === 'matched' ? 'text-xs font-medium text-emerald-700 dark:text-emerald-400' : 'text-xs font-medium text-amber-700 dark:text-amber-300'}>
                {{ matched: 'Khớp đủ chứng từ', waiting: 'Chờ bổ sung', review: 'Cần đối soát' }[report.state]}
              </span>
            </div>
            {hasRoles && (
              <table className="w-full table-fixed text-xs tabular-nums">
                <thead className="text-right text-slate-500">
                  <tr>
                    <th scope="col" className="w-[26%] px-3 py-2 text-left font-medium">Chỉ số</th>
                    {roles.map(role => <th scope="col" key={role} className="px-3 py-2 font-medium">{labels[role]}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {measurements.map(({ label, values }) => (
                    <tr key={label}>
                      <th scope="row" className="py-2 pl-3 text-left font-normal text-slate-600 dark:text-slate-400">{label}</th>
                      {values.map((value, index) => (
                        <td key={roles[index]} className="break-words py-2 pl-1.5 pr-1.5 text-right font-semibold last:pr-3">{value}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <dl className="grid grid-cols-2 gap-3 border-t border-slate-100 px-3.5 py-2 text-xs dark:border-slate-800">
              <Metric label="Giờ tạo phiếu" value={stamp(report.issued_at) || '—'} />
              <Metric label="Giờ đổ thực tế (ảnh Zalo)" value={stamp(report.guard_sent_at) || '—'} />
            </dl>
            {report.issues.length > 0 && <ul className="space-y-1 border-t border-amber-100 bg-amber-50/60 px-3.5 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/25 dark:text-amber-300">
              {report.issues.map(key => <li key={key}>{issues[key] || key}</li>)}
            </ul>}
          </div>

          {!hasRoles && fallbackComparison}
          {warnings}
          {editDetails}
        </>
      } />
      {editing && <PhotoEditor key={editing.id} entryId={entry.id} photo={editing} close={() => setEditing(null)}
        saved={items => { onChanged(items); setEditing(null); }} />}
    </section>
  );
}

function fmt(value: number | null | undefined, unit: string) {
  return value == null ? '—' : nf.format(value) + unit;
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-slate-500">{label}</dt><dd className="mt-0.5 font-semibold">{value}</dd></div>;
}

function PhotoEditor({ entryId, photo, close, saved }: {
  entryId: number; photo: FuelEvidence; close: () => void; saved: (messages: FuelEvidence[]) => void;
}) {
  const { say } = useFuelProduct();
  const [role, setRole] = useState<FuelRole | ''>(photo.role || '');
  const [slot, setSlot] = useState<FuelProofSlot>(photo.slot || 'ticket');
  const [appKind, setAppKind] = useState(photo.read.app_kind || 'unknown');
  const [remember, setRemember] = useState(false);
  const [attach, setAttach] = useState('');
  const [ticket, setTicket] = useState(photo.read.ticket_no || '');
  const [plate, setPlate] = useState(photo.read.plate || '');
  const [liters, setLiters] = useState(photo.read.liters?.toString() || '');
  const [odo, setOdo] = useState(photo.read.odo?.toString() || '');
  const [at, setAt] = useState(photo.read.at?.slice(0, 19).replace(' ', 'T') || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    if (!role || busy) return;
    setBusy(true);
    setError('');
    try {
      const fields = {
        ...(role !== 'guard' ? { app_kind: appKind } : {}),
        ...((slot === 'ticket' || slot === 'pump') && at ? { at: at.length === 16 ? at + ':00' : at } : {}),
        ...(slot === 'ticket' && ticket.trim() ? { ticket_no: ticket.trim() } : {}),
        ...((slot === 'ticket' || slot === 'plate') && plate.trim() ? { plate: plate.trim() } : {}),
        ...((slot === 'ticket' || slot === 'pump') && liters.trim() ? { liters: Number(liters.replace(',', '.')) } : {}),
        ...((slot === 'ticket' || slot === 'odo') && odo.trim() ? { odo: Number(odo) } : {}),
      };
      if (Object.values(fields).some(v => typeof v === 'number' && !Number.isFinite(v))) {
        setError('Kiểm tra lại số lít và ODO');
        return;
      }
      saved(await updateFuelEvidenceApi(entryId, photo.id, { role, slot, remember, attach_ticket: attach.trim(), fields }));
    } catch (e) {
      setError(apiError(e, 'Không lưu được chứng từ'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[180] grid place-items-center bg-slate-950/55 p-4">
      <form role="dialog" aria-modal="true" aria-label="Gán chứng từ"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
        onSubmit={event => { event.preventDefault(); void save(); }}
        className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 text-slate-900 shadow-lg dark:bg-slate-900 dark:text-slate-100">
        <div className="flex items-start justify-between gap-2">
          <div><h4 className="font-semibold">Gán chứng từ</h4><p className="text-xs text-slate-500">{photo.sender_name} · {stamp(photo.created_at)}</p></div>
          <button type="button" onClick={close} aria-label="Đóng"><X className="w-4" /></button>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs">
          <label>Vai trò<select required autoFocus className={fieldClass} value={role} onChange={e => {
            const value = e.target.value as FuelRole | '';
            setRole(value);
            if (value !== 'guard') setSlot('ticket');
          }}>
            <option value="">Chọn vai trò</option>
            {(Object.keys(labels) as FuelRole[]).map(r => <option value={r} key={r}>{labels[r]}</option>)}
          </select></label>
          <label>Loại ảnh<select className={fieldClass} value={slot} onChange={e => setSlot(e.target.value as FuelProofSlot)}>
            {(role ? slots[role] : slots.guard).map(s => <option value={s} key={s}>{say(slotNames[s])}</option>)}
          </select></label>
          {role && role !== 'guard' && <label className="col-span-2">Mẫu phiếu<select className={fieldClass} value={appKind}
            onChange={e => setAppKind(e.target.value as typeof appKind)}>
            <option value="unknown">Chưa rõ</option><option value="new">App mới</option><option value="old">App cũ</option>
          </select></label>}
          {slot === 'ticket' && <label>Mã trên ảnh<input className={fieldClass} value={ticket} onChange={e => setTicket(e.target.value)} /></label>}
          {(slot === 'ticket' || slot === 'plate') && <label>Biển số<input className={fieldClass} value={plate} onChange={e => setPlate(e.target.value)} /></label>}
          {(slot === 'ticket' || slot === 'pump') && <label>Số lít<input className={fieldClass} inputMode="decimal" value={liters} onChange={e => setLiters(e.target.value)} /></label>}
          {(slot === 'ticket' || slot === 'odo') && <label>ODO<input className={fieldClass} inputMode="numeric" value={odo} onChange={e => setOdo(e.target.value)} /></label>}
          {(slot === 'ticket' || slot === 'pump') && <label className="col-span-2">
            {slot === 'pump' ? 'Ngày giờ đổ trên ảnh' : 'Ngày giờ lập phiếu'}
            <input type="datetime-local" step={1} className={fieldClass} value={at} onChange={e => setAt(e.target.value)} />
          </label>}
          <label className="col-span-2">Chuyển sang mã phiếu khác<input className={fieldClass} value={attach} onChange={e => setAttach(e.target.value)} placeholder="Chỉ nhập khi ảnh bị ghép nhầm" /></label>
        </div>
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />Áp dụng cho ảnh chưa gán của người này trong lượt đổ</label>
        {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}
        <button type="submit" disabled={!role || busy} className="w-full rounded-md bg-sky-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">Lưu chứng từ</button>
      </form>
    </div>
  );
}
