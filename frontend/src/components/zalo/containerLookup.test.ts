import { describe, expect, it } from 'vitest';
import { checkDigitOk, containerResultText, extractContainerNos, latestByContainer, lookupQuery } from './containerLookup';

describe('extractContainerNos', () => {
  it('finds container numbers written in the usual ways', () => {
    expect(extractContainerNos('Cont TEMU1234567 và tclu 765432-1, lại TEMU1234567')).toEqual(['TEMU1234567', 'TCLU7654321']);
    expect(extractContainerNos('MSKU 123456 7')).toEqual(['MSKU1234567']);
    expect(extractContainerNos('booking 123456789')).toEqual([]);
  });
});

describe('checkDigitOk', () => {
  it('checks the ISO 6346 digit', () => {
    expect(checkDigitOk('CSQU3054383')).toBe(true);
    expect(checkDigitOk('CSQU3054384')).toBe(false);
    expect(checkDigitOk('ABC')).toBe(false);
  });
});

describe('lookupQuery', () => {
  it('uses the container numbers in the selection, else the cleaned selection', () => {
    expect(lookupQuery('xe 51C chở TEMU1234567 nhé')).toBe('TEMU1234567');
    expect(lookupQuery('  temu 12345 ')).toBe('TEMU12345');
    expect(lookupQuery('a'.repeat(80))).toBe('');
  });
});

describe('latestByContainer', () => {
  it('keeps the newest event of each container, whatever the key case', () => {
    const rows = [
      { CONTAINERNO: 'TEMU1234567', EVENT_TYPE: 'GATE IN', EVENT_TIME: '2026-11-29 08:00:00', LOCATION: 'A1' },
      { containerno: 'TEMU1234567', event_type: 'LOAD', event_time: '2026-11-30 09:00:00', location: 'VSL' },
      { containerno: 'TCLU7654321', event_type: 'GATE OUT', event_time: '2026-11-28 10:00:00' },
    ];
    const out = latestByContainer(rows);
    expect(out.map((r) => [r.containerno, r.event_type, r.events])).toEqual([
      ['TEMU1234567', 'LOAD', 2],
      ['TCLU7654321', 'GATE OUT', 1],
    ]);
    expect(out[0].location).toBe('VSL');
  });
});

describe('containerResultText', () => {
  const labels = { location: 'Vị trí', vgm: 'VGM', truck_vessel: 'Xe/Tàu', bill_book: 'Bill/Booking' };
  it('writes one readable line, leaving out empty fields', () => {
    const [r] = latestByContainer([
      { containerno: 'TEMU1234567', site_id: 'CTL', event_type: 'LOAD', event_time: '30/11/2026 09:00', location: 'VSL', fel: 'F', iso: '22G1', vgm: '25000' },
    ]);
    expect(containerResultText(r, labels)).toBe('TEMU1234567 (CTL): LOAD · 30/11/2026 09:00 · Vị trí: VSL · F · 22G1 · VGM: 25000');
  });

  it('falls back to the searched port and to the bare number', () => {
    const [r] = latestByContainer([{ containerno: 'TEMU1234567' }]);
    expect(containerResultText(r, labels, 'ITC')).toBe('TEMU1234567 (ITC)');
  });
});
