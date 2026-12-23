import { describe, expect, test } from 'bun:test';
import { Turns } from './turns.ts';

/** A store with one mark per key, like Redis `SET .. GET`. */
const store = () => {
  const marks = new Map<string, string>();
  return {
    set: async (key: string, value: string) => {
      const before = marks.get(key) ?? null;
      marks.set(key, value);
      return before;
    },
  };
};

describe('Turns', () => {
  test('one poller set alone never waits longer', async () => {
    // Arrange
    let now = 1_000;
    const turns = new Turns(store(), 'k', 'a', 10, () => now);

    // Act / Assert
    for (let i = 0; i < 20; i++, now += 90) expect(await turns.extraWait()).toBe(0);
  });

  test('two sets that poll at the same moment settle half a beat apart, and stay there', async () => {
    // Arrange: a poll takes 90 ms, set b starts 2 ms after set a
    const marks = store();
    let now = 0;
    const sets = ['a', 'b'].map((id, i) => ({
      turns: new Turns(marks, 'k', id, 10, () => now),
      due: 1_000 + i * 2,
      id,
    }));
    const polls: { id: string; at: number }[] = [];

    // Act
    while (now < 20_000) {
      const next = sets.reduce((x, y) => (y.due < x.due ? y : x));
      now = next.due;
      polls.push({ id: next.id, at: now });
      next.due = now + 90 + (await next.turns.extraWait());
    }

    // Assert: gaps between any two polls in the second half of the run
    const late = polls.slice(polls.length / 2);
    const gaps = late.slice(1).map((p, i) => p.at - late[i].at);
    expect(Math.min(...gaps)).toBeGreaterThan(35);
    expect(Math.max(...gaps)).toBeLessThan(55);
  });

  test('waits at most a quarter of a beat longer', async () => {
    // Arrange
    let now = 1_000;
    const marks = store();
    const mine = new Turns(marks, 'k', 'a', 10, () => now);
    await mine.extraWait();
    now += 100;

    // Act: the other set polled at this very moment
    await marks.set('k', `b ${now}`);

    // Assert
    expect(await mine.extraWait()).toBe(25);
  });

  test('a long stall does not make the waits after it long', async () => {
    // Arrange: a steady beat of 100 ms
    let now = 1_000;
    const marks = store();
    const mine = new Turns(marks, 'k', 'a', 10, () => now);
    for (let i = 0; i < 10; i++, now += 100) await mine.extraWait();

    // Act: nothing for 30 s, then the other set polls at the very same moment
    now += 30_000;
    await marks.set('k', `b ${now}`);

    // Assert: a quarter of a beat that is hardly longer than before
    expect(await mine.extraWait()).toBeWithin(20, 31);
  });

  test('a stall right after the first poll does not become the beat', async () => {
    // Arrange
    let now = 1_000;
    const marks = store();
    const mine = new Turns(marks, 'k', 'a', 10, () => now);
    await mine.extraWait();
    now += 30_000;
    await mine.extraWait();

    // Act: the normal beat again, and the other set polls at the very same moment
    now += 100;
    await marks.set('k', `b ${now}`);

    // Assert
    expect(await mine.extraWait()).toBe(25);
  });

  test('a clock that jumps back only skips a beat', async () => {
    // Arrange
    let now = 100_000;
    const marks = store();
    const mine = new Turns(marks, 'k', 'a', 10, () => now);
    for (let i = 0; i < 5; i++, now += 100) await mine.extraWait();
    now -= 60_000;
    await mine.extraWait();

    // Act
    now += 100;
    await marks.set('k', `b ${now}`);

    // Assert
    expect(await mine.extraWait()).toBe(25);
  });

  for (const [name, mark] of [
    ['no mark', null],
    ['a mark of the future', 'b 9999999999999'],
    ['an old mark', 'b 1'],
    ['a broken mark', 'b x'],
    ['an empty mark', ''],
  ] as const)
    test(`${name}: no extra wait`, async () => {
      // Arrange
      let now = 1_000;
      const turns = new Turns({ set: async () => mark }, 'k', 'a', 10, () => now);
      await turns.extraWait();
      now += 100;

      // Act / Assert
      expect(await turns.extraWait()).toBe(0);
    });
});
