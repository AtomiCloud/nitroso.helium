import { afterAll, describe, expect, test } from 'bun:test';
import moment from 'moment';
import pino from 'pino';
import type { SearcherConfig } from '../config/searcher.config.ts';
import { toTiming } from '../lib/poller.ts';
import type { TrainSchedule } from './interface.ts';
import { MobileSearchCore } from './mobile_search_core.ts';

interface Row {
  trainNo: string;
  departDateTime: string;
  arrivalDateTime: string;
  seat: number | string;
  price: number;
}

// The pollee's own mapping before the date fix. The answers below must give the same result, field by field.
const oldMapping = (t: Row): TrainSchedule => ({
  train_service: t.trainNo,
  departure_time: moment.utc(t.departDateTime).format('HH:mm'),
  arrival_time: moment.utc(t.arrivalDateTime).format('HH:mm'),
  available_seats: typeof t.seat === 'number' ? t.seat : Number.parseInt(t.seat, 10),
  min_fare: `MYR ${t.price}`,
});

// The Shuttle Tebrau timetables as KTMB answers them: [train, departure, seats]; the ride takes 5 minutes.
type Slot = readonly [train: string, depart: string, seat: number];
const J_TO_W: readonly Slot[] = [
  ['61', '05:00', 264],
  ['63', '05:30', 257],
  ['65', '06:00', 253],
  ['67', '06:30', 250],
  ['69', '07:00', 240],
  ['71', '07:30', 124],
  ['73', '08:45', 0],
  ['75', '10:00', 0],
  ['77', '11:30', 0],
  ['79', '12:45', 0],
  ['81', '14:00', 0],
  ['83', '15:15', 0],
  ['85', '16:30', 0],
  ['87', '17:45', 0],
  ['89', '19:00', 0],
  ['91', '20:15', 0],
  ['93', '21:30', 0],
  ['95', '22:45', 0],
];
const W_TO_J: readonly Slot[] = [
  ['72', '08:30', 0],
  ['74', '09:45', 0],
  ['76', '11:00', 1],
  ['78', '12:30', 0],
  ['80', '13:45', 0],
  ['82', '15:00', 0],
  ['84', '16:15', 0],
  ['86', '17:30', 0],
  ['88', '18:45', 30],
  ['90', '20:00', 203],
  ['92', '21:15', 216],
  ['94', '22:30', 224],
  ['96', '23:45', 262],
];
const rows = (day: string, slots: readonly Slot[], price: number): Row[] =>
  slots.map(([trainNo, depart, seat]) => {
    const departDateTime = `${day}T${depart}:00`;
    const arrivalDateTime = moment.utc(departDateTime).add(5, 'minutes').format('YYYY-MM-DDTHH:mm:ss');
    return { trainNo, departDateTime, arrivalDateTime, seat, price };
  });

let answer: Row[] = [];
let codes = 0;
const ktmb = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: () =>
    Response.json({
      status: true,
      messages: [],
      messageCode: null,
      data: {
        fromStationDescription: 'JB SENTRAL',
        toStationDescription: 'WOODLANDS CIQ',
        isReturn: false,
        trainService: 'Shuttle',
        trips: answer.map(t => ({
          id: 'i'.repeat(128),
          serviceCategory: 'Shuttle Tebrau',
          arrivalDayOffset: 0,
          currency: 'MYR',
          ...t,
          // KTMB sends new trip codes in every answer
          tripData: `${codes++}`.padEnd(728, 'x'),
        })),
      },
    }),
});
afterAll(() => ktmb.stop(true));

const core = new MobileSearchCore(
  { apiUrl: `http://127.0.0.1:${ktmb.port}`, requestSignature: 'test' } as SearcherConfig,
  pino({ enabled: false }),
);
const poll = async (trips: Row[]): Promise<TrainSchedule[]> => {
  answer = trips;
  return core.trip('user', new Date('2027-02-08'), 'search');
};

describe('a mobile Trip answer gives the same trains, times and seats as before the date fix', () => {
  test.each([
    ['JB to Woodlands, every train', rows('2027-02-08', J_TO_W, 5)],
    ['Woodlands to JB, every train', rows('2027-01-01', W_TO_J, 16.3)],
    ['last day of the year', rows('2026-12-31', W_TO_J, 16.3)],
    ['leap day', rows('2028-02-29', J_TO_W, 5)],
    [
      'a train at midnight and one that arrives after it',
      rows(
        '2027-01-05',
        [
          ['1', '00:00', 3],
          ['2', '23:58', 7],
        ],
        5,
      ),
    ],
    [
      'odd rows: seats as text, an offset, a broken time',
      [
        {
          trainNo: '1',
          departDateTime: '2027-01-05T05:30:00',
          arrivalDateTime: '2027-01-05T05:35:00',
          seat: '12',
          price: 5,
        },
        {
          trainNo: '2',
          departDateTime: '2027-01-05T06:30:00+08:00',
          arrivalDateTime: '2027-01-05T06:35:00+08:00',
          seat: 4,
          price: 5,
        },
        { trainNo: '3', departDateTime: '', arrivalDateTime: '2027-02-30T05:35:00', seat: 9, price: 5 },
      ],
    ],
    ['no trains', []],
  ])('%s', async (_name, trips: Row[]) => {
    // Arrange
    const expected = trips.map(oldMapping);

    // Act: two polls, the second one uses the remembered times
    const first = await poll(trips);
    const second = await poll(trips);

    // Assert: also the exact text that goes to the reserver
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(JSON.stringify(toTiming(second))).toBe(JSON.stringify(toTiming(expected)));
  });

  test('a freed seat shows in the very next poll: only times are remembered, never seats', async () => {
    // Arrange
    const full = rows('2027-02-08', J_TO_W, 5);
    await poll(full);

    // Act
    const next = await poll(full.map(t => (t.trainNo === '73' ? { ...t, seat: 1 } : t)));

    // Assert
    expect(toTiming(next)['08:45']).toBe(1);
    expect(toTiming(next)['10:00']).toBe(0);
  });
});
