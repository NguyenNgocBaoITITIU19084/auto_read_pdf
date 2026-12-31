/** iCalendar (.ics, RFC 5545) files built in the browser: booking cut-offs for Outlook, Google Calendar or a phone. */
import type { Booking } from '../types';

export interface IcsEvent {
  uid: string;
  summary: string;
  description?: string;
  /** Vietnam wall clock: 'YYYY-MM-DD HH:MM' (timed) or 'YYYY-MM-DD' (all day) */
  start: string;
  allDay?: boolean;
  /** timed events only; default 30 */
  minutes?: number;
  /** timed events only: remind this many minutes before (none when absent) */
  alarmMinutes?: number;
}

const VN_OFFSET_HOURS = 7;
const pad = (n: number) => String(n).padStart(2, '0');

/** '2026-12-31 08:30' (VN) -> '20261231T013000Z' */
export function vnToUtcStamp(local: string, plusMinutes = 0): string {
  const [d, t = '00:00'] = local.trim().split(/[ T]/);
  const [y, m, day] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  const at = new Date(Date.UTC(y, m - 1, day, hh - VN_OFFSET_HOURS, mm + plusMinutes));
  return `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}T${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}00Z`;
}

const dateStamp = (day: string, plusDays = 0) => {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d + plusDays));
  return `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`;
};

/** TEXT value: backslash, comma, semicolon and line breaks escaped */
export const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** One content line folded at 75 octets of UTF-8, never inside a character; continuation lines start with a space. */
export function foldLine(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = '';
  let size = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    const limit = out.length ? 74 : 75; // the leading space of a continuation counts
    if (size + n > limit) {
      out.push(cur);
      cur = '';
      size = 0;
    }
    cur += ch;
    size += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

export function buildIcs(events: IcsEvent[], name: string, now: Date = new Date()): string {
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Auto Read PDF Pro//Booking cut-off//VI', 'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH', `X-WR-CALNAME:${icsText(name)}`, 'X-WR-TIMEZONE:Asia/Ho_Chi_Minh'];
  for (const e of events) {
    lines.push('BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${stamp}`);
    if (e.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${dateStamp(e.start)}`, `DTEND;VALUE=DATE:${dateStamp(e.start, 1)}`, 'TRANSP:TRANSPARENT');
    } else {
      lines.push(`DTSTART:${vnToUtcStamp(e.start)}`, `DTEND:${vnToUtcStamp(e.start, e.minutes ?? 30)}`);
    }
    lines.push(`SUMMARY:${icsText(e.summary)}`);
    if (e.description) lines.push(`DESCRIPTION:${icsText(e.description)}`);
    if (!e.allDay && e.alarmMinutes) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(e.summary)}`, `TRIGGER:-PT${e.alarmMinutes}M`, 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

const field = (b: Booking, key: string) => {
  const v = b[key];
  return v == null || v === 'null' ? '' : String(v).trim();
};

/** One event per booking at its cut-off (the calendar's "Hạn cut-off"); bookings without one are left out.
 * These are cut-off deadlines, not delivery appointments. */
export function bookingCutoffEvents(items: Booking[], deadlineKey: string, allDayKey: string): IcsEvent[] {
  return items.flatMap((b) => {
    const deadline = field(b, deadlineKey);
    if (!/^\d{4}-\d{2}-\d{2}/.test(deadline)) return [];
    const no = field(b, 'Booking No') || `#${b.id}`;
    const qty = [field(b, "Q'ty"), field(b, 'Equipment Type')].filter(Boolean).join(' × ');
    const description = [
      ['Booking', no], ['Hãng tàu', field(b, 'Carrier')], ['Tàu', field(b, 'Vessel')], ['ETD', field(b, 'ETD')],
      ['Số lượng', qty], ['Lấy rỗng', field(b, 'Empty Pick Up CY')], ['Hạ hàng', field(b, 'Full return CY')],
      ['Ghi chú', field(b, 'Ghi chú')],
    ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');
    const allDay = !!b[allDayKey] || !/\d{2}:\d{2}/.test(deadline.slice(10));
    return [{
      uid: `booking-${b.id}-cutoff@auto-read-pdf`,
      summary: ['Cut-off', no, field(b, 'Carrier'), field(b, 'Vessel')].filter(Boolean).join(' · '),
      description, start: allDay ? deadline.slice(0, 10) : deadline.slice(0, 16), allDay, alarmMinutes: allDay ? undefined : 120,
    }];
  });
}

/** Saves the text as a file through the browser (works in Electron too). */
export function downloadText(text: string, file: string, type = 'text/calendar;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file;
  a.click();
  URL.revokeObjectURL(url);
}
