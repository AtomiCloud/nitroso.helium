import moment from 'moment';

// Parsing and formatting with moment was the largest single CPU cost of a pollee: 2 times per train, for every
// answer. The clock time depends only on the text, and KTMB repeats the same texts in every answer, so each text goes
// through moment once. The result is moment's own, also for odd texts ("Invalid date", 24:00, offsets).
const MAX_ENTRIES = 5_000;
const seen = new Map<string, string>();

/** `HH:mm` (UTC) of a KTMB timestamp, exactly as `moment.utc(value).format('HH:mm')` prints it. */
const utcClock = (value: string): string => {
  const known = seen.get(value);
  if (known !== undefined) return known;
  const clock = moment.utc(value).format('HH:mm');
  // moment reads `undefined` as "now", so only a real text may be remembered
  if (typeof value !== 'string') return clock;
  // a full light pod holds about 2,000 texts; the limit only stops a long-lived process from growing forever
  if (seen.size >= MAX_ENTRIES) seen.clear();
  seen.set(value, clock);
  return clock;
};

export { utcClock };
