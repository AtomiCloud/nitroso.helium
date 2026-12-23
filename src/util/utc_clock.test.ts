import { describe, expect, spyOn, test } from 'bun:test';
import moment from 'moment';
import { utcClock } from './utc_clock.ts';

// The expression the pollee used before: the new function must print exactly the same for every text.
const momentClock = (value: string): string => moment.utc(value).format('HH:mm');

const pad = (n: number): string => String(n).padStart(2, '0');

describe('utcClock prints exactly what moment printed', () => {
  test('every minute of the day, on ordinary days, month ends, leap day and new year', () => {
    // Arrange
    const days = ['2026-12-31', '2027-01-01', '2027-02-28', '2028-02-29', '2027-03-14', '2027-03-28', '2027-10-31'];
    const texts = days.flatMap(d =>
      Array.from({ length: 1440 }, (_, m) => `${d}T${pad(Math.floor(m / 60))}:${pad(m % 60)}:00`),
    );

    // Act: twice, so the remembered answer is checked too
    const first = texts.map(utcClock);
    const second = texts.map(utcClock);

    // Assert
    expect(first).toEqual(texts.map(momentClock));
    expect(second).toEqual(first);
    expect(first[0]).toBe('00:00');
    expect(first[1439]).toBe('23:59');
  });

  test.each([
    ['midnight', '2027-01-05T00:00:00', '00:00'],
    ['24:00 is the next midnight', '2027-01-05T24:00:00', '00:00'],
    ['seconds are dropped, not rounded', '2027-01-05T05:30:59', '05:30'],
    ['fractions', '2027-01-05T05:30:00.1234567', '05:30'],
    ['no seconds', '2027-01-05T05:30', '05:30'],
    ['a space instead of T', '2027-01-05 05:30:00', '05:30'],
    ['UTC mark', '2027-01-05T05:30:00Z', '05:30'],
    ['Singapore/Malaysia offset is converted to UTC', '2027-01-05T05:30:00+08:00', '21:30'],
    ['date only', '2027-01-05', '00:00'],
    ['30 February', '2027-02-30T05:30:00', 'Invalid date'],
    ['29 February in a common year', '2027-02-29T05:30:00', 'Invalid date'],
    ['hour 25', '2027-01-05T25:30:00', 'Invalid date'],
    ['empty', '', 'Invalid date'],
  ])('%s', (_name, text, expected) => {
    // Act
    const first = utcClock(text);
    const second = utcClock(text);

    // Assert
    expect(momentClock(text)).toBe(expected);
    expect(first).toBe(expected);
    expect(second).toBe(expected);
  });

  test('null (a broken answer) stays "Invalid date"', () => {
    // Arrange
    const broken = null as unknown as string;

    // Act / Assert
    expect(utcClock(broken)).toBe(momentClock(broken));
    expect(utcClock(broken)).toBe('Invalid date');
  });

  test('a missing time follows the clock as before: it is never remembered', () => {
    // Arrange: moment reads `undefined` as "now"
    const missing = undefined as unknown as string;
    const realNow = moment.now;
    try {
      moment.now = () => Date.UTC(2027, 0, 5, 1, 2);
      expect(utcClock(missing)).toBe('01:02');

      // Act
      moment.now = () => Date.UTC(2027, 0, 5, 3, 4);

      // Assert
      expect(utcClock(missing)).toBe('03:04');
    } finally {
      moment.now = realNow;
    }
  });

  test('stays right after more different texts than it remembers', () => {
    // Arrange: 12,000 texts, more than twice the limit
    const texts = Array.from({ length: 12_000 }, (_, i) =>
      new Date(Date.UTC(2027, 0, 1) + i * 60_000).toISOString().slice(0, 19),
    );

    // Act
    const clocks = texts.map(utcClock);

    // Assert
    expect(clocks).toEqual(texts.map(momentClock));
    expect(utcClock(texts[0])).toBe('00:00');
  });

  test('sends each different text through moment only once', () => {
    // Arrange: texts no other test uses
    const texts = ['2031-05-06T07:08:00', '2031-05-06T09:10:00'];
    const parse = spyOn(moment, 'utc');
    try {
      // Act
      for (let poll = 0; poll < 50; poll++) expect(texts.map(utcClock)).toEqual(['07:08', '09:10']);

      // Assert
      expect(parse.mock.calls.length).toBe(texts.length);
    } finally {
      parse.mockRestore();
    }
  });
});
