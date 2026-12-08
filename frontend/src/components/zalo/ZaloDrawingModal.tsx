import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Eraser, Pen, Redo2, Trash2, Undo2, X } from 'lucide-react';

export const DRAW_COLORS = ['#0f172a', '#e11d48', '#f97316', '#eab308', '#16a34a', '#2563eb', '#9333ea', '#ffffff'];
export const DRAW_SIZES = [3, 6, 12];
const CANVAS_W = 960;
const CANVAS_H = 640;

type Point = { x: number; y: number };
/** One finished action on the drawing: a stroke (pen or eraser) or clearing the page. */
export type DrawAction = { kind: 'stroke'; color: string; size: number; erase: boolean; points: Point[] } | { kind: 'clear' };

/** Paint the actions onto a white page. Shared by the live canvas and the exported picture. */
export function paint(ctx: CanvasRenderingContext2D, actions: DrawAction[], width: number, height: number) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  let start = 0;
  actions.forEach((a, i) => {
    if (a.kind === 'clear') start = i + 1;
  });
  for (const a of actions.slice(start)) {
    if (a.kind !== 'stroke' || a.points.length === 0) continue;
    ctx.strokeStyle = a.erase ? '#ffffff' : a.color;
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = a.erase ? a.size * 3 : a.size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (a.points.length === 1) {
      ctx.beginPath();
      ctx.arc(a.points[0].x, a.points[0].y, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(a.points[0].x, a.points[0].y);
    for (const p of a.points.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.stroke();
  }
}

/** True when the page shows nothing (no stroke since the last clear). */
export function isBlank(actions: DrawAction[]): boolean {
  for (let i = actions.length - 1; i >= 0; i--) {
    if (actions[i].kind === 'clear') return true;
    if (actions[i].kind === 'stroke') return false;
  }
  return true;
}

interface Props {
  onClose: () => void;
  /** The finished drawing as a PNG, added to the message like a pasted photo. */
  onDone: (file: File) => void;
}

/** "Vẽ hình": a small sketch pad. The result goes into the composer as a photo, so a caption can go with it. */
export const ZaloDrawingModal: React.FC<Props> = ({ onClose, onDone }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [actions, setActions] = useState<DrawAction[]>([]);
  const [undone, setUndone] = useState<DrawAction[]>([]);
  const [color, setColor] = useState(DRAW_COLORS[1]);
  const [size, setSize] = useState(DRAW_SIZES[1]);
  const [erase, setErase] = useState(false);
  const live = useRef<DrawAction | null>(null);

  const redraw = useCallback(() => {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    paint(ctx, live.current ? [...actions, live.current] : actions, CANVAS_W, CANVAS_H);
  }, [actions]);

  useEffect(() => {
    redraw();
  }, [redraw]);

  const commit = (a: DrawAction) => {
    setActions((list) => [...list, a]);
    setUndone([]);
  };
  const undo = () => {
    if (actions.length === 0) return;
    setUndone((u) => [actions[actions.length - 1], ...u]);
    setActions((list) => list.slice(0, -1));
  };
  const redo = () => {
    if (undone.length === 0) return;
    setActions((list) => [...list, undone[0]]);
    setUndone((u) => u.slice(1));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const toCanvas = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * CANVAS_W, y: ((e.clientY - r.top) / r.height) * CANVAS_H };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button > 0) return; // left button or touch/pen only
    e.currentTarget.setPointerCapture(e.pointerId);
    live.current = { kind: 'stroke', color, size, erase, points: [toCanvas(e)] };
    redraw();
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const a = live.current;
    if (!a || a.kind !== 'stroke') return;
    a.points.push(toCanvas(e));
    redraw();
  };
  const onUp = () => {
    const a = live.current;
    live.current = null;
    if (a) commit(a);
  };

  const finish = () => {
    const canvas = document.createElement('canvas');
    canvas.width = CANVAS_W;
    canvas.height = CANVAS_H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    paint(ctx, actions, CANVAS_W, CANVAS_H);
    canvas.toBlob((blob) => {
      if (!blob) return;
      onDone(new File([blob], `hinh_ve_${Date.now()}.png`, { type: 'image/png' }));
    }, 'image/png');
  };

  const blank = isBlank(actions);
  const toolBtn = 'p-1.5 rounded-lg cursor-pointer disabled:opacity-40 disabled:cursor-default';

  return (
    <div className="fixed inset-0 z-[80] bg-black/50 flex items-center justify-center p-3" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label="Vẽ hình" className="w-full max-w-3xl max-h-full flex flex-col rounded-xl bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200 dark:border-slate-800">
          <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">Vẽ hình</h3>
          <button type="button" onClick={onClose} className={`${toolBtn} text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800`} aria-label="Đóng">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-1" role="radiogroup" aria-label="Màu bút">
            {DRAW_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={!erase && color === c}
                aria-label={`Màu ${c}`}
                onClick={() => {
                  setColor(c);
                  setErase(false);
                }}
                className={`w-6 h-6 rounded-full border cursor-pointer ${
                  !erase && color === c ? 'ring-2 ring-offset-1 ring-blue-500 dark:ring-offset-slate-900' : ''
                } ${c === '#ffffff' ? 'border-slate-300' : 'border-transparent dark:border-slate-500'}`}
                style={{ background: c }}
              />
            ))}
          </div>
          <div className="flex items-center gap-1" role="radiogroup" aria-label="Độ dày nét">
            {DRAW_SIZES.map((s) => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={size === s}
                aria-label={`Nét ${s}px`}
                onClick={() => setSize(s)}
                className={`w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer ${
                  size === s ? 'bg-blue-50 dark:bg-blue-950/50 ring-1 ring-blue-500' : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <span className="rounded-full bg-slate-700 dark:bg-slate-200" style={{ width: s + 2, height: s + 2 }} />
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setErase(false)}
              aria-pressed={!erase}
              data-tip="Bút"
              aria-label="Bút"
              className={`${toolBtn} ${!erase ? 'bg-blue-50 text-blue-600 dark:bg-blue-950/50' : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'}`}
            >
              <Pen className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setErase(true)}
              aria-pressed={erase}
              data-tip="Tẩy"
              aria-label="Tẩy"
              className={`${toolBtn} ${erase ? 'bg-blue-50 text-blue-600 dark:bg-blue-950/50' : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'}`}
            >
              <Eraser className="w-4 h-4" />
            </button>
            <button type="button" onClick={undo} disabled={actions.length === 0} data-tip="Hoàn tác (Ctrl+Z)" aria-label="Hoàn tác" className={`${toolBtn} text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800`}>
              <Undo2 className="w-4 h-4" />
            </button>
            <button type="button" onClick={redo} disabled={undone.length === 0} data-tip="Làm lại (Ctrl+Shift+Z)" aria-label="Làm lại" className={`${toolBtn} text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800`}>
              <Redo2 className="w-4 h-4" />
            </button>
            <button type="button" onClick={() => commit({ kind: 'clear' })} disabled={blank} data-tip="Xoá hết" aria-label="Xoá hết" className={`${toolBtn} text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800`}>
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 p-3 bg-slate-100 dark:bg-slate-950 flex items-center justify-center overflow-hidden">
          <canvas
            ref={canvasRef}
            width={CANVAS_W}
            height={CANVAS_H}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            aria-label="Khung vẽ"
            className={`max-w-full max-h-[60vh] aspect-[3/2] rounded-lg shadow bg-white touch-none ${erase ? 'cursor-cell' : 'cursor-crosshair'}`}
          />
        </div>

        <div className="flex items-center justify-end gap-2 px-3 py-2 border-t border-slate-200 dark:border-slate-800">
          <span className="mr-auto text-[11px] text-slate-400">Hình vẽ được thêm vào tin nhắn như một ảnh, có thể viết kèm chữ rồi bấm Gửi.</span>
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            Huỷ
          </button>
          <button
            type="button"
            onClick={finish}
            disabled={blank}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 cursor-pointer"
          >
            Thêm vào tin nhắn
          </button>
        </div>
      </div>
    </div>
  );
};
