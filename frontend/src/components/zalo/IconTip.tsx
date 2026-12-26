import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface Props {
  /** What the icon means, shown on hover ('' = no tooltip now) */
  tip: string;
  className: string;
  children: React.ReactNode;
}

const MAX_WIDTH = 240;

/** A small icon whose meaning shows on hover at once. The tooltip is drawn on the page itself (fixed, clamped to the
 *  window), so a scrolling list that clips its rows cannot cut it off. `title=""` keeps the row's own native
 *  tooltip from showing over it. */
export const IconTip: React.FC<Props> = ({ tip, className, children }) => {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);

  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setAt({ left: Math.max(8, Math.min(r.left, window.innerWidth - MAX_WIDTH - 8)), top: r.bottom + 6 });
  };
  const hide = () => setAt(null);

  // a list that scrolls under the pointer would leave the tooltip behind: drop it
  useLayoutEffect(() => {
    if (!at) return undefined;
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [at]);

  return (
    <span ref={ref} title="" aria-label={tip || undefined} className={className} onMouseEnter={show} onMouseLeave={hide}>
      {children}
      {at && tip && createPortal(
        <span role="tooltip" style={{ left: at.left, top: at.top, maxWidth: MAX_WIDTH }}
          className="fixed z-[100] pointer-events-none px-2 py-1 rounded-md bg-slate-900/95 text-white text-[11px] font-medium leading-snug shadow-lg">
          {tip}
        </span>,
        document.body,
      )}
    </span>
  );
};
