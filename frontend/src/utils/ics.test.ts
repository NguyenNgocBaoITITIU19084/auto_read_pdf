import { describe, expect, it } from 'vitest';
import type { Booking } from '../types';
import { bookingCutoffEvents, buildIcs, foldLine, icsText, vnToUtcStamp } from './ics';

const b = (over: Record<string, unknown>) => ({ id: 7, 'Booking No': 'BK123', Carrier: 'CMA', ...over } as unknown as Booking);

describe('ics', () => {
  it('turns Vietnam time into UTC, across midnight too', () => {
    expect(vnToUtcStamp('2026-12-31 08:30')).toBe('20261231T013000Z');
    expect(vnToUtcStamp('2027-01-01 03:00')).toBe('20261231T200000Z');
    expect(vnToUtcStamp('2026-12-31 23:45', 30)).toBe('20261231T171500Z');
  });

  it('escapes text', () => {
    expect(icsText('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne');
  });

  it('folds at 75 octets without cutting a Vietnamese character', () => {
    const line = 'SUMMARY:' + 'Hạn cắt máng tàu '.repeat(10);
    const folded = foldLine(line);
    const enc = new TextEncoder();
    const parts = folded.split('\r\n');
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p) => expect(enc.encode(p).length).toBeLessThanOrEqual(75));
    expect(parts.map((p, i) => (i ? p.slice(1) : p)).join('')).toBe(line);
  });

  it('writes timed and all-day cut-offs, skipping bookings without one', () => {
    const events = bookingCutoffEvents([
      b({ 'Hạn cut-off': '2026-12-31 10:00', Vessel: 'WAN HAI 302' }),
      b({ id: 8, 'Hạn cut-off': '2027-01-02', 'Cut-off cả ngày': true }),
      b({ id: 9, 'Hạn cut-off': '' }),
    ], 'Hạn cut-off', 'Cut-off cả ngày');
    expect(events).toHaveLength(2);
    const ics = buildIcs(events, 'Cut-off booking', new Date(Date.UTC(2026, 11, 31, 0, 0, 0)));
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('UID:booking-7-cutoff@auto-read-pdf');
    expect(ics).toContain('DTSTART:20261231T030000Z');
    expect(ics).toContain('TRIGGER:-PT120M');
    expect(ics).toContain('SUMMARY:Cut-off · BK123 · CMA · WAN HAI 302');
    expect(ics).toContain('DTSTART;VALUE=DATE:20270102\r\nDTEND;VALUE=DATE:20270103');
    expect(ics).toContain('DTSTAMP:20261231T000000Z');
    expect(ics.split('\r\n').filter((l) => l === 'BEGIN:VALARM')).toHaveLength(1);
  });
});
