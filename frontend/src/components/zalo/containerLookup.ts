// Container lookup from the Zalo chat: what to look up in a selection, and the newest ePort event per container.

const CONT_RE = /\b([A-Za-z]{4})[\s-]?(\d{6})[\s-]?(\d)\b/g;

/** Container numbers (4 letters + 7 digits, spaces / dashes allowed) in a text, upper-cased, once each. */
export function extractContainerNos(text: string): string[] {
  const out: string[] = [];
  for (const m of (text || '').matchAll(CONT_RE)) {
    const no = `${m[1]}${m[2]}${m[3]}`.toUpperCase();
    if (!out.includes(no)) out.push(no);
  }
  return out;
}

/** ISO 6346 check digit. */
export function checkDigitOk(no: string): boolean {
  const s = (no || '').toUpperCase();
  if (!/^[A-Z]{4}\d{7}$/.test(s)) return false;
  const value = (c: string) => {
    if (/\d/.test(c)) return Number(c);
    // A=10, skipping multiples of 11
    let v = 10;
    for (let code = 65; code < c.charCodeAt(0); code++) {
      v++;
      if (v % 11 === 0) v++;
    }
    return v;
  };
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += value(s[i]) * 2 ** i;
  return (sum % 11) % 10 === Number(s[10]);
}

/** What to look up for a selection: its container numbers, else the selection itself (short, no spaces). */
export function lookupQuery(selection: string): string {
  const nos = extractContainerNos(selection);
  if (nos.length) return nos.join(', ');
  const clean = (selection || '').replace(/\s+/g, '').toUpperCase();
  return clean.length > 0 && clean.length <= 40 ? clean : '';
}

export interface ContainerEventSummary {
  containerno: string;
  site_id: string;
  event_type: string;
  event_time: string;
  location: string;
  fel: string;
  iso: string;
  vgm: string;
  gross: string;
  truck_vessel: string;
  line_oper: string;
  bill_book: string;
  /** How many events ePort returned for this container. */
  events: number;
}

const FIELDS: (keyof ContainerEventSummary)[] = [
  'containerno', 'site_id', 'event_type', 'event_time', 'location', 'fel', 'iso', 'vgm', 'gross', 'truck_vessel',
  'line_oper', 'bill_book',
];

/** ePort rows (keys in either case) → the newest event of each container, in the order first seen. */
export function latestByContainer(rows: Record<string, unknown>[]): ContainerEventSummary[] {
  const byNo = new Map<string, ContainerEventSummary>();
  for (const raw of rows || []) {
    const row: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw || {})) row[k.toLowerCase()] = v === null || v === undefined ? '' : String(v);
    const no = (row.containerno || '').trim().toUpperCase();
    if (!no) continue;
    const item = Object.fromEntries(FIELDS.map((f) => [f, row[f] || ''])) as unknown as ContainerEventSummary;
    item.containerno = no;
    const prev = byNo.get(no);
    if (!prev) {
      byNo.set(no, { ...item, events: 1 });
    } else {
      const events = prev.events + 1;
      byNo.set(no, item.event_time > prev.event_time ? { ...item, events } : { ...prev, events });
    }
  }
  return [...byNo.values()];
}

/** One line per container to send in a chat, e.g.
 *  "TEMU1234567 (CTL): LOAD · 30/11/2026 09:00 · Vị trí: VSL · F · 22G1 · VGM: 25000". Empty parts are left out. */
export function containerResultText(r: ContainerEventSummary, labels: Record<string, string>, site = ''): string {
  const where = r.site_id || site;
  const head = `${r.containerno}${where ? ` (${where})` : ''}`;
  const labelled = (key: keyof ContainerEventSummary) => (r[key] ? `${labels[key] || key}: ${r[key]}` : '');
  const parts = [
    r.event_type,
    r.event_time,
    labelled('location'),
    r.fel,
    r.iso,
    labelled('vgm'),
    labelled('truck_vessel'),
    labelled('bill_book'),
  ].filter((p) => p && String(p).trim());
  return parts.length ? `${head}: ${parts.join(' · ')}` : head;
}
