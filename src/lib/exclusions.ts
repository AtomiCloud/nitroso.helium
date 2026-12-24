// How many trains one run may take off a date that is already open. KTMB does
// drop single trains; a longer list is far more likely a bad or partial answer.
const MAX_NEW_EXCLUSIONS = 2;
// And how many a direction may have in all before no more are added, so that
// several runs of bad answers cannot empty a date two trains at a time.
const MAX_EXCLUSIONS = 4;

type Refusal = 'empty' | 'too-many';

interface ExclusionChange {
  // what to store for this direction
  excluded: string[];
  // set when (part of) KTMB's answer was not believed
  refused?: Refusal;
  // what KTMB's answer adds to / takes off the stored list
  added: string[];
  removed: string[];
}

// The exclusions to store for one direction of a date that is ALREADY OPEN,
// given what is stored and the trains KTMB lists now. Trains may always come
// back. Trains are only taken off when the answer can be believed:
//   - an answer with no trains at all changes nothing;
//   - an answer that would take off more than MAX_NEW_EXCLUSIONS, or leave more
//     than MAX_EXCLUSIONS off in all, takes off none.
const nextExclusions = (timetable: string[], stored: string[], running: string[]): ExclusionChange => {
  if (running.length === 0) {
    // a direction stored as "no trains" is simply not open yet: nothing to refuse
    const open = timetable.some(t => !stored.includes(t));
    return { excluded: stored, added: [], removed: [], ...(open && { refused: 'empty' as const }) };
  }
  const excluded = timetable.filter(t => !running.includes(t));
  const added = excluded.filter(t => !stored.includes(t));
  const removed = stored.filter(t => running.includes(t));
  if (added.length > MAX_NEW_EXCLUSIONS || (added.length > 0 && excluded.length > MAX_EXCLUSIONS))
    return { excluded: stored.filter(t => !running.includes(t)), refused: 'too-many', added, removed };
  return { excluded, added, removed };
};

export { nextExclusions, MAX_NEW_EXCLUSIONS, MAX_EXCLUSIONS };
export type { ExclusionChange, Refusal };
