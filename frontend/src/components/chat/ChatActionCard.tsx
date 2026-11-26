import React, { useState } from 'react';
import { Check, MessageSquare, X } from 'lucide-react';
import type { ChatAction } from '../../types/chat';

interface ChatActionCardProps {
  action: ChatAction;
  onConfirmZalo: (action: ChatAction, editedText: string) => void;
}

export const ChatActionCard: React.FC<ChatActionCardProps> = ({ action, onConfirmZalo }) => {
  const [text, setText] = useState(action.text);
  const [status, setStatus] = useState<'pending' | 'confirmed' | 'cancelled'>('pending');

  if (action.type !== 'zalo_draft') return null;

  return (
    <div className="mt-2 rounded-xl border border-blue-200 dark:border-blue-800/70 bg-blue-50/70 dark:bg-blue-950/30 p-3 text-xs">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 font-semibold text-blue-700 dark:text-blue-300">
          <MessageSquare className="w-3.5 h-3.5" />
          <span>Xác nhận soạn tin Zalo</span>
        </div>
        {action.bookingNo && (
          <span className="px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-900/60 text-blue-700 dark:text-blue-300 font-mono text-[10px]">
            {action.bookingNo}
          </span>
        )}
      </div>

      <div className="text-slate-600 dark:text-slate-300 mb-1.5">
        Người nhận: <strong className="text-slate-900 dark:text-white">{action.recipientName}</strong>
        {!action.threadId && (
          <span className="ml-1.5 text-amber-600 dark:text-amber-400">(Chưa khớp thread tự động — sẽ mở tab Zalo)</span>
        )}
      </div>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={status !== 'pending'}
        rows={3}
        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-70"
      />

      <div className="mt-2 flex items-center justify-end gap-2">
        {status === 'pending' ? (
          <>
            <button
              type="button"
              onClick={() => setStatus('cancelled')}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="w-3.5 h-3.5" />
              Hủy
            </button>
            <button
              type="button"
              onClick={() => {
                setStatus('confirmed');
                onConfirmZalo(action, text);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700"
            >
              <Check className="w-3.5 h-3.5" />
              Xác nhận gửi qua Zalo
            </button>
          </>
        ) : status === 'confirmed' ? (
          <span className="text-emerald-600 dark:text-emerald-400 font-medium">Đã chuyển sang Zalo để gửi</span>
        ) : (
          <span className="text-slate-400">Đã hủy</span>
        )}
      </div>
    </div>
  );
};
