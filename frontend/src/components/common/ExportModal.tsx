import React, { useEffect, useMemo, useState } from 'react';
import { Anchor, Download, Layers, Loader2, Plus, Settings2 } from 'lucide-react';
import { Modal } from './Modal';
import { useApp } from '../../context/AppContext';
import { useConfirm } from '../../hooks/useConfirm';
import {
  exportColumnsExcelApi, exportTemplatesApi, exportPortTemplateApi, getPortTemplatesApi, previewPortTemplateApi, PortTemplate,
} from '../../services/api';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { tf } from '../../services/i18nFormat';
import type { ExportColumn, ExportTab, ExportTemplate } from '../../types';
import { TabColumn, buildDraft, buildExportRows, draftToColumns, resolveFilename } from './exportTemplates';
import { ExportTemplateManager, ManagerSelection, Preview, TemplateItem, errorText } from './ExportTemplateManager';
import { FilenameField } from './FilenameField';

interface ExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  data: any[];
  allColumns: TabColumn[];
  /** Which tab's templates to offer */
  tab: ExportTab;
  /** File name of the built-in template */
  filenamePrefix?: string;
  /** Fills {collection} in file names */
  collectionName?: string;
  /** Also offer the ports' container-registration sheets (rows must carry their booking `id`) */
  portTemplates?: boolean;
}

const PORT_INPUT = 'w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500';

/** Rows shown in the preview before exporting */
const PREVIEW_ROWS = 10;

/** A saved template's id, 'all' for the built-in "every column" one, or a port sheet ("port:cat_lai") */
type Choice = number | 'all' | `port:${string}`;

const lastTemplateKey = (tab: ExportTab) => `export_template_${tab}`;
const readLast = (tab: ExportTab): Choice => {
  try {
    const v = localStorage.getItem(lastTemplateKey(tab));
    if (v?.startsWith('port:')) return v as Choice;
    return v && /^\d+$/.test(v) ? Number(v) : 'all';
  } catch {
    return 'all';
  }
};

/** Goods name and owner / phone the port sheets repeat on every row: remembered between exports */
const PORT_FIELDS_KEY = 'port_template_fields';
const readPortFields = (): { goods: string; owner: string } => {
  try {
    const v = JSON.parse(localStorage.getItem(PORT_FIELDS_KEY) || '{}');
    return { goods: String(v?.goods || ''), owner: String(v?.owner || '') };
  } catch {
    return { goods: '', owner: '' };
  }
};
const writeLast = (tab: ExportTab, choice: Choice) => {
  try {
    localStorage.setItem(lastTemplateKey(tab), String(choice));
  } catch {
    /* only a convenience */
  }
};

/** Export dialog: pick a template, name the file, export. Templates are made and edited in their own window. */
export const ExportModal: React.FC<ExportModalProps> = ({
  isOpen, onClose, data, allColumns, tab, filenamePrefix = 'export_data', collectionName, portTemplates = false,
}) => {
  const { t, addToast } = useApp();
  const e = t.exportManager;
  const confirm = useConfirm();
  const builtInFilename = `${filenamePrefix}_{date}`;

  const [templates, setTemplates] = useState<ExportTemplate[]>([]);
  const [choice, setChoice] = useState<Choice>('all');
  const [fileName, setFileName] = useState(builtInFilename);
  const [busy, setBusy] = useState(false);
  const [manager, setManager] = useState<ManagerSelection | null>(null);

  const [ports, setPorts] = useState<PortTemplate[]>([]);
  const [goods, setGoods] = useState('');
  const [owner, setOwner] = useState('');
  const [portPreview, setPortPreview] = useState<{ headers: string[]; rows: string[][]; total: number } | null>(null);

  const chosen = typeof choice === 'number' ? templates.find((x) => x.id === choice) || null : null;
  const port = typeof choice === 'string' && choice.startsWith('port:') ? ports.find((p) => `port:${p.id}` === choice) || null : null;
  const select = (next: Choice, list = templates, portList = ports) => {
    const template = typeof next === 'number' ? list.find((x) => x.id === next) || null : null;
    const nextPort = typeof next === 'string' ? portList.find((p) => `port:${p.id}` === next) || null : null;
    setChoice(template || nextPort ? next : 'all');
    setFileName(template?.filename || (nextPort ? `${nextPort.id.toUpperCase()}_{date}` : builtInFilename));
  };

  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    if (portTemplates) {
      const fields = readPortFields();
      setGoods(fields.goods);
      setOwner(fields.owner);
    }
    Promise.all([exportTemplatesApi.list(tab), portTemplates ? getPortTemplatesApi().catch(() => []) : Promise.resolve([])])
      .then(([list, portList]) => {
        if (!alive) return;
        setTemplates(list);
        setPorts(portList);
        select(readLast(tab), list, portList);
      })
      .catch(() => {
        if (!alive) return;
        addToast(e.loadFailed, 'error');
        select('all', []);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, tab]);

  // A port sheet is built by the server (one row per container): preview what it will write
  const ids = useMemo(() => data.map((r) => r?.id).filter((id): id is number => typeof id === 'number'), [data]);
  const portRequest = useDebouncedValue(port ? JSON.stringify({ template: port.id, ids, goods, owner }) : '', 300);
  useEffect(() => {
    if (!isOpen || !portRequest) return setPortPreview(null);
    let alive = true;
    previewPortTemplateApi(JSON.parse(portRequest), PREVIEW_ROWS)
      .then((res) => alive && setPortPreview(res))
      .catch((err) => alive && addToast(errorText(err, t.common.error), 'error'));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, portRequest]);
  const portColumns = useMemo(
    () => (portPreview?.headers || []).map((h, i) => ({ key: String(i), header: h, label: h, color: null, fill: 'header' as const, included: true })),
    [portPreview],
  );
  const portRows = useMemo(() => (portPreview?.rows || []).map((r) => Object.fromEntries(r.map((v, i) => [String(i), v]))), [portPreview]);

  /** The chosen template's columns with their headers (blank = the table's label). */
  const columns: ExportColumn[] = useMemo(() => {
    const draft = buildDraft(chosen, allColumns, { name: '', filename: '' });
    return draftToColumns(draft).map((c) => ({ ...c, header: c.header || allColumns.find((a) => a.key === c.key)?.label || c.key }));
  }, [chosen, allColumns]);

  const remove = async (template: ExportTemplate) => {
    if (!(await confirm({ message: tf(e.deleteConfirm, { name: template.name }), confirmText: e.delete, danger: true }))) return;
    try {
      await exportTemplatesApi.remove(template.id);
      const list = templates.filter((x) => x.id !== template.id);
      setTemplates(list);
      if (choice === template.id) select('all', list);
      addToast(tf(e.deleted, { name: template.name }), 'success');
    } catch (err) {
      addToast(errorText(err, t.common.error), 'error');
    }
  };

  const doExport = async () => {
    if (data.length === 0) return addToast(e.noData, 'error');
    if (columns.length === 0) return addToast(e.noColumns, 'error');
    const file = resolveFilename(fileName, { collection: collectionName, fallback: filenamePrefix });
    setBusy(true);
    try {
      const blob = port
        ? await exportPortTemplateApi({ template: port.id, ids, goods, owner }, file)
        : await exportColumnsExcelApi(buildExportRows(data, columns), columns, file);
      if (port) {
        try {
          localStorage.setItem(PORT_FIELDS_KEY, JSON.stringify({ goods, owner }));
        } catch { /* only a convenience */ }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file;
      a.click();
      URL.revokeObjectURL(url);
      writeLast(tab, choice);
      addToast(tf(e.exported, { file }), 'success');
      onClose();
    } catch (err) {
      addToast(errorText(err, t.common.error), 'error');
    } finally {
      setBusy(false);
    }
  };


  /** The template's headers on one line (the preview on the right shows them in full). */
  const headerSummary = (cols: ExportColumn[]) => {
    const names = cols.map((c) => c.header || allColumns.find((a) => a.key === c.key)?.label || c.key).join(', ');
    return (
      <span className="mt-0.5 block truncate text-[11px] text-slate-500 dark:text-slate-400" title={names}>
        {names}
      </span>
    );
  };

  /** The chosen template's columns for the preview (table labels where no header was given). */
  const previewColumns = useMemo(
    () => buildDraft(chosen, allColumns, { name: '', filename: '' }).columns.filter((c) => c.included),
    [chosen, allColumns],
  );

  return (
    <>
      <Modal isOpen={isOpen && manager === null} onClose={onClose} title={e.title} maxWidth="max-w-[1280px]">
        <div className="flex gap-5 h-[calc(90vh-7.5rem)] min-h-[420px]">
          {/* Templates */}
          <aside className="w-[340px] shrink-0 flex flex-col min-h-0">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{e.chooseTemplate}</span>
              <span className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setManager(typeof choice === 'number' ? choice : templates[0]?.id ?? 'new')}
                  title={e.manage}
                  className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Settings2 className="w-3.5 h-3.5" />
                  {e.manage}
                </button>
                <button
                  type="button"
                  onClick={() => setManager('new')}
                  className="flex items-center gap-1 rounded-lg border border-primary-200 dark:border-primary-800 bg-primary-50 dark:bg-primary-950/40 px-2 py-1 text-[11px] font-semibold text-primary-700 dark:text-primary-300 hover:bg-primary-100"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {e.newTemplate}
                </button>
              </span>
            </div>

            <div role="radiogroup" aria-label={e.chooseTemplate} className="flex-1 min-h-0 overflow-y-auto space-y-1.5 p-0.5 pr-1.5">
              <button
                type="button"
                role="radio"
                aria-checked={choice === 'all'}
                onClick={() => select('all')}
                className={`w-full text-left rounded-lg px-2.5 py-2 transition-colors ${
                  choice === 'all'
                    ? 'border border-primary-200 dark:border-primary-800 bg-primary-50 dark:bg-primary-950/50'
                    : 'border border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/70'
                }`}
              >
                <span className={`flex items-center gap-1.5 text-xs font-semibold ${choice === 'all' ? 'text-primary-700 dark:text-primary-300' : 'text-slate-700 dark:text-slate-200'}`}>
                  <Layers className="w-3.5 h-3.5" />
                  {e.builtIn}
                  <span className="font-normal text-[10px] text-slate-400">· {tf(e.columnsCount, { count: allColumns.length })}</span>
                </span>
              </button>
              {templates.map((x) => (
                <div key={x.id} role="radio" aria-checked={choice === x.id}>
                  <TemplateItem
                    template={x}
                    active={choice === x.id}
                    onSelect={() => select(x.id)}
                    onEdit={() => setManager(x.id)}
                    onDelete={() => void remove(x)}
                  >
                    {headerSummary(x.columns)}
                  </TemplateItem>
                </div>
              ))}
              {templates.length === 0 && (
                <p className="rounded-lg border border-dashed border-slate-200 dark:border-slate-700 px-3 py-3 text-center text-[11px] text-slate-500 dark:text-slate-400">
                  {e.noTemplatesHint}
                </p>
              )}
              {ports.length > 0 && (
                <p className="pt-2 px-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{e.portTemplates}</p>
              )}
              {ports.map((p) => {
                const active = choice === `port:${p.id}`;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => select(`port:${p.id}`)}
                    className={`w-full text-left rounded-lg px-2.5 py-2 transition-colors ${
                      active
                        ? 'border border-primary-200 dark:border-primary-800 bg-primary-50 dark:bg-primary-950/50'
                        : 'border border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/70'
                    }`}
                  >
                    <span className={`flex items-center gap-1.5 text-xs font-semibold ${active ? 'text-primary-700 dark:text-primary-300' : 'text-slate-700 dark:text-slate-200'}`}>
                      <Anchor className="w-3.5 h-3.5" />
                      {p.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-slate-500 dark:text-slate-400">{e.portTemplateHint}</span>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Preview of the file + file name + export */}
          <section className="flex-1 min-w-0 flex flex-col gap-3 min-h-0">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{e.filePreview}</span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                {port
                  ? tf(e.filePreviewInfo, { shown: portRows.length, rows: portPreview?.total ?? 0, columns: portColumns.length })
                  : tf(e.filePreviewInfo, { shown: Math.min(PREVIEW_ROWS, data.length), rows: data.length, columns: previewColumns.length })}
              </span>
            </div>
            <div className="flex-1 min-h-0 flex flex-col">
              {port
                ? <Preview columns={portColumns} data={portRows} emptyText={e.loadingPreview} rows={PREVIEW_ROWS} className="flex-1 min-h-0" raw />
                : <Preview columns={previewColumns} data={data} emptyText={e.noColumns} rows={PREVIEW_ROWS} className="flex-1 min-h-0" />}
            </div>

            {port && (
              <div className="shrink-0 grid grid-cols-2 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <label className="block">
                  <span className="block mb-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300">{e.portGoods}</span>
                  <input value={goods} onChange={(ev) => setGoods(ev.target.value)} className={PORT_INPUT} />
                </label>
                <label className="block">
                  <span className="block mb-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300">{e.portOwner}</span>
                  <input value={owner} onChange={(ev) => setOwner(ev.target.value)} className={PORT_INPUT} />
                </label>
              </div>
            )}

            <div className="shrink-0 pt-3 border-t border-slate-100 dark:border-slate-800">
              <FilenameField
                label={e.filename}
                value={fileName}
                onChange={setFileName}
                collectionName={collectionName}
                fallback={filenamePrefix}
              />
            </div>

            <div className="shrink-0 flex items-center justify-between gap-3">
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                {port
                  ? `${tf(e.rows, { count: portPreview?.total ?? 0 })} · ${tf(e.portBookings, { count: ids.length })}`
                  : `${tf(e.rows, { count: data.length })} · ${tf(e.columnsCount, { count: columns.length })}`}
              </span>
              <span className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-semibold rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => void doExport()}
                  disabled={busy || data.length === 0 || (port ? ids.length === 0 : columns.length === 0)}
                  className="flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white shadow-sm"
                >
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                  {busy ? e.exporting : e.export}
                </button>
              </span>
            </div>
          </section>
        </div>
      </Modal>

      <ExportTemplateManager
        isOpen={isOpen && manager !== null}
        onClose={() => setManager(null)}
        tab={tab}
        allColumns={allColumns}
        data={data}
        templates={templates}
        initial={manager ?? 'new'}
        defaultFilename={builtInFilename}
        collectionName={collectionName}
        onChanged={(list, selectId) => {
          setTemplates(list);
          if (selectId !== null) select(selectId, list);
          else if (typeof choice === 'number' && !list.some((x) => x.id === choice)) select('all', list);
        }}
      />
    </>
  );
};
