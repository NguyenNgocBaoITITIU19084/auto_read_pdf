import { Fragment, useState, type ReactNode } from 'react';
import { DndContext, DragOverlay, PointerSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { ArrowLeft, ArrowRight, BarChart3, Check, GripVertical, RotateCcw } from 'lucide-react';
import { useApp } from '../../context/AppContext';

const STORAGE_KEY = 'dashboard.layout.v1';
const DEFAULT_ORDER = [
  'bookings', 'customs', 'yard', 'watchlist', 'fleet', 'alerts', 'messaging', 'fuel', 'urea',
  'carriers', 'sites', 'equipment', 'events', 'storage', 'resources',
] as const;
type Id = typeof DEFAULT_ORDER[number];
export type DashboardWidget = { id: Id; label: string; content: ReactNode; width: string };

function readOrder(): Id[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (Array.isArray(saved)) {
      const valid = saved.filter((id): id is Id => DEFAULT_ORDER.includes(id));
      // An order saved before the urea card existed: the card goes next to the fuel one, not to the bottom
      if (!valid.includes('urea') && valid.includes('fuel')) valid.splice(valid.indexOf('fuel') + 1, 0, 'urea');
      return [...new Set([...valid, ...DEFAULT_ORDER])];
    }
  } catch { /* Use the defaults if browser storage is unavailable. */ }
  return [...DEFAULT_ORDER];
}

function Widget({ widget, editing, previous, next, move }: {
  widget: DashboardWidget; editing: boolean; previous?: Id; next?: Id; move: (from: Id, to: Id) => void;
}) {
  const { t } = useApp();
  const L = t.dashboard.layout;
  const { id, label, content, width } = widget;
  const drag = useDraggable({ id, disabled: !editing });
  const drop = useDroppable({ id, disabled: !editing });
  const button = 'rounded p-1 hover:bg-sky-100 dark:hover:bg-sky-900 disabled:opacity-30';
  return (
    <div ref={drop.setNodeRef} data-widget={id}
      className={`flex min-w-0 grow flex-col rounded-xl ${width} ${drag.isDragging ? 'opacity-40' :
        drop.isOver ? 'ring-2 ring-sky-500 ring-offset-2 dark:ring-offset-slate-950' : ''}`}>
      {editing && <div className="mb-1 flex items-center gap-1 rounded-lg border border-slate-200 bg-white p-1 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
        <button type="button" ref={drag.setNodeRef} {...drag.attributes} {...drag.listeners}
          aria-label={`${L.move} ${label}`} title={label}
          onKeyDown={e => {
            const target = ['ArrowLeft', 'ArrowUp'].includes(e.key) ? previous :
              ['ArrowRight', 'ArrowDown'].includes(e.key) ? next : undefined;
            if (target) { e.preventDefault(); move(id, target); }
          }}
          className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-1 p-1 text-left active:cursor-grabbing">
          <GripVertical className="h-4 w-4 shrink-0 text-sky-500" /><span className="truncate">{label}</span>
        </button>
        <button type="button" className={button} aria-label={`${L.earlier} · ${label}`} title={L.earlier}
          disabled={!previous} onClick={() => previous && move(id, previous)}><ArrowLeft className="h-4 w-4" /></button>
        <button type="button" className={button} aria-label={`${L.later} · ${label}`} title={L.later}
          disabled={!next} onClick={() => next && move(id, next)}><ArrowRight className="h-4 w-4" /></button>
      </div>}
      <div className="min-w-0 flex-1 [&>*:first-child]:h-full">{content}</div>
    </div>
  );
}

export function DashboardLayout({ widgets, editing, finish }: {
  widgets: DashboardWidget[]; editing: boolean; finish: () => void;
}) {
  const { t, addToast } = useApp();
  const L = t.dashboard.layout;
  const [saved, setSaved] = useState(readOrder);
  const [order, setOrder] = useState(saved);
  const [active, setActive] = useState<DashboardWidget | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const visible = order.flatMap(id => widgets.filter(w => w.id === id && w.content));
  const charts = visible.map((w, i) => ['carriers', 'sites', 'equipment', 'events'].includes(w.id) ? i : -1)
    .filter(i => i >= 0);
  const chartHeading = charts.length === 4 && charts[3] - charts[0] === 3 ? charts[0] : -1;
  const move = (from: Id, to: Id) => {
    if (from === to) return;
    const updated = order.filter(id => id !== from);
    updated.splice(order.indexOf(to), 0, from);
    setOrder(updated);
  };
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(order));
      setSaved(order);
      finish();
    } catch { addToast(L.error, 'error'); }
  };

  return <>
    {editing && <div className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-xl border border-sky-200 bg-white p-2 text-xs shadow-md dark:border-sky-800 dark:bg-slate-900 dark:text-slate-200">
      <span className="mr-auto px-2 text-slate-600 dark:text-slate-300">{L.hint}</span>
      <button type="button" className="flex items-center gap-1 rounded-lg px-2 py-2 hover:bg-slate-100 dark:hover:bg-slate-800"
        onClick={() => setOrder([...DEFAULT_ORDER])}><RotateCcw className="h-3.5 w-3.5" />{L.reset}</button>
      <button type="button" className="rounded-lg px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800"
        onClick={() => { setOrder(saved); finish(); }}>{t.common.cancel}</button>
      <button type="button" className="flex items-center gap-1 rounded-lg bg-sky-700 px-3 py-2 font-semibold text-white hover:bg-sky-800"
        onClick={save}><Check className="h-4 w-4" />{t.common.save}</button>
    </div>}
    <DndContext sensors={sensors} collisionDetection={pointerWithin}
      onDragStart={({ active }) => setActive(visible.find(w => w.id === active.id) ?? null)}
      onDragCancel={() => setActive(null)}
      onDragEnd={({ active, over }) => {
        setActive(null);
        if (over) move(active.id as Id, over.id as Id);
      }}>
      <div className="flex flex-wrap gap-4">
        {visible.map((widget, i) => <Fragment key={widget.id}>
          {i === chartHeading && <h3 className="flex basis-full items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
            <BarChart3 className="h-4 w-4 text-primary-600 dark:text-primary-400" />{t.dashboard.distributions.title}
          </h3>}
          <Widget widget={widget} editing={editing} previous={visible[i - 1]?.id} next={visible[i + 1]?.id} move={move} />
        </Fragment>)}
      </div>
      <DragOverlay dropAnimation={null}>
        {active && <div className="flex items-center gap-1 rounded-lg bg-sky-700 px-2 py-2 text-xs font-semibold text-white shadow-lg">
          <GripVertical className="h-4 w-4 shrink-0" /><span className="truncate">{active.label}</span>
        </div>}
      </DragOverlay>
    </DndContext>
  </>;
}
