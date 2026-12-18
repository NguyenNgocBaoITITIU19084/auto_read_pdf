import { useState } from 'react';
import { Loader2, Search, X } from 'lucide-react';
import type { BookingTask } from '../../types';
import { useBookingLookup } from './useBookingLookup';

interface Props {
  today: BookingTask[];
  onDetail: (task: BookingTask) => void;
  onInsert?: (task: BookingTask) => void;
}

export function QuickBookingList({ today, onDetail, onInsert }: Props) {
  const [query, setQuery] = useState('');
  const term = query.trim();
  const { results, loading, failed } = useBookingLookup(query, 50);
  const tasks = term ? results : today;
  const hint = !term ? 'Không có booking cần xử lý hôm nay.'
    : term.length < 2 ? 'Nhập ít nhất 2 ký tự để tìm booking.'
    : loading ? 'Đang tìm booking…'
    : failed ? 'Không thể tìm booking. Vui lòng thử lại.'
    : 'Không tìm thấy booking phù hợp.';

  return (
    <>
      <div className="relative shrink-0 mx-2.5 mt-2.5">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
        <input
          aria-label="Tìm booking theo số booking, tên tàu hoặc hãng tàu"
          placeholder="Số booking, tên tàu, hãng tàu…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.stopPropagation();
              setQuery('');
            }
          }}
          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 pl-8 pr-8 py-2 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        {query && (
          <button type="button" aria-label="Xóa tìm kiếm booking" onClick={() => setQuery('')}
            className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1.5 text-slate-400 hover:text-blue-500 cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      <div key={term} className="flex-1 overflow-y-auto p-2.5 space-y-2">
        {!tasks.length && (
          <p role="status" className="flex items-center justify-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 py-4">
            {loading && <Loader2 className="w-3 h-3 animate-spin" />}{hint}
          </p>
        )}
        {tasks.map((task) => (
          <div key={task.id} className="relative rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 hover:border-blue-400 hover:bg-blue-50/50 dark:hover:bg-slate-800">
            <button type="button" onClick={() => onDetail(task)} title="Bấm để xem toàn bộ thông tin booking"
              className="block w-full rounded-lg text-left p-2.5 space-y-1 cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400">
              <span className="block text-xs font-bold text-slate-800 dark:text-slate-100 pr-20 break-all">
                {task['Booking No'] || 'Chưa có số booking'}
              </span>
              <span className="block text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {[task.Carrier, [task["Q'ty"], task['Equipment Type']].filter(Boolean).join('x')].filter(Boolean).join(' • ')}
              </span>
              {term && (
                <span className="block text-[11px] text-slate-500 dark:text-slate-400 break-words">
                  {[task.Vessel, task['Bộ sưu tập']].filter(Boolean).join(' · ')}
                </span>
              )}
              <span className="block text-[11px] text-amber-600 dark:text-amber-400 truncate">
                Cut-off: {task['Hạn cut-off'] || '-'}
              </span>
            </button>
            <button type="button" onClick={() => onInsert?.(task)} disabled={!onInsert}
              title={onInsert ? 'Chèn booking vào tin đang soạn' : 'Chọn cuộc trò chuyện để chèn booking'}
              className="absolute top-1.5 right-1.5 p-1 text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-40 cursor-pointer">
              + Chèn vào tin
            </button>
          </div>
        ))}
        {term && tasks.length === 50 && <p className="text-[11px] text-center text-slate-400">Hiển thị 50 kết quả đầu. Nhập thêm ký tự để thu hẹp.</p>}
      </div>
    </>
  );
}
