import React from 'react';
import type { ZaloConversation } from '../../types';

/** Where each circle sits in the square, by how many circles there are (like Zalo's group picture). */
const LAYOUTS: Record<number, string[]> = {
  2: ['top-0 left-0', 'bottom-0 right-0'],
  3: ['top-0 left-1/2 -translate-x-1/2', 'bottom-0 left-0', 'bottom-0 right-0'],
  4: ['top-0 left-0', 'top-0 right-0', 'bottom-0 left-0', 'bottom-0 right-0'],
};

/**
 * A chat's picture. A group without its own picture shows up to three members' faces and, in the last
 * spot, how many people it has, like Zalo; anything else shows its avatar or its initials.
 */
export const ZaloConvAvatar: React.FC<{ conv: ZaloConversation; title: string; className?: string }> = ({
  conv,
  title,
  className = 'w-9 h-9',
}) => {
  const [failed, setFailed] = React.useState<string[]>([]);
  const onError = (src: string) => setFailed(prev => prev.includes(src) ? prev : [...prev, src]);
  const avatar = conv.avatar && !failed.includes(conv.avatar) ? conv.avatar : '';
  const initials = title.trim().slice(0, 2).toUpperCase();
  const faces = conv.thread_type === 'group' && !avatar ? (conv.member_avatars || []).filter(src => src && !failed.includes(src)).slice(0, 4) : [];
  const count = conv.member_count || 0;
  if (faces.length >= 2 || (faces.length === 1 && count > 1)) {
    // the last spot says how many when the group has more people than the circles show
    const showCount = count > Math.min(faces.length, 4);
    const shown = showCount ? faces.slice(0, 3) : faces;
    const slots = shown.length + (showCount ? 1 : 0);
    const spots = LAYOUTS[slots] || LAYOUTS[4];
    const circle =
      'absolute w-[58%] h-[58%] rounded-full ring-2 ring-white dark:ring-slate-900 overflow-hidden bg-slate-200 dark:bg-slate-700';
    return (
      <div className={`relative shrink-0 ${className}`} data-testid="group-avatar">
        {shown.map((src, i) => (
          <span key={src + i} className={`${circle} ${spots[i]}`}>
            <img src={src} onError={() => onError(src)} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" />
          </span>
        ))}
        {showCount && (
          <span
            className={`${circle} ${spots[slots - 1]} flex items-center justify-center text-[9px] font-semibold text-slate-600 dark:text-slate-200`}
          >
            {count > 99 ? '99+' : count}
          </span>
        )}
      </div>
    );
  }
  const single = avatar || faces[0] || '';
  return (
    <div
      className={`${className} rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-xs font-bold text-slate-700 dark:text-slate-200 shrink-0 overflow-hidden`}
    >
      {single ? <img src={single} onError={() => onError(single)} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" /> : initials}
    </div>
  );
};
