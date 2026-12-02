import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaySchedule,
  GroupSchedule,
  formatKyivUpdatedAt,
  formatShortKyivMoment,
  getKyivTimeContext,
  makeWaitingDay,
  parseDtekFactDay,
  parseUpdatedAtToMs,
  parseYasnoDay,
  parseYasnoKyivBundle,
} from '../src/services/scheduleNormalizer';
import { parseOutageDataUaBundle } from '../src/services/clientScheduleApi';
import {
  fetchMultiSourceSchedules,
  stabilizeRegionSchedules,
} from '../server/services/multiSourceClient';
import {
  buildChangeDedupeHash,
  diffGroupSnapshot,
} from '../server/services/notificationScheduler';

const TODAY = '2026-12-02';
const TOMORROW = '2026-12-03';
// 2026-12-02 00:00 Kyiv (UTC+2)
const TODAY_TS = Date.UTC(2026, 11, 1, 22, 0, 0) / 1000;

function makeGroup(
  region: 'kem' | 'krem',
  grp: string,
  today: DaySchedule,
  tomorrow: DaySchedule
): GroupSchedule {
  return {
    groupKey: `GPV${grp}`,
    displayGroup: grp,
    region,
    today,
    tomorrow,
    source: 'test',
    updatedAt: '02.12.2026 09:44',
  };
}

describe('Kyiv time, formatting and YASNO normalization', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T11:30:00Z')); // 13:30 Kyiv
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('computes tomorrowDateKey accurately on autumn DST 25-hour day', () => {
    // 2026-10-25 is the last Sunday of October (clocks go back 04:00 -> 03:00 in Kyiv)
    const dstStart = new Date('2026-10-24T21:30:00Z'); // 2026-10-25 00:30 EEST (+03:00)
    const ctx = getKyivTimeContext(dstStart);
    expect(ctx.todayDateKey).toBe('2026-10-25');
    expect(ctx.tomorrowDateKey).toBe('2026-10-26');
  });

  it('formats and parses Kyiv updatedAt in winter and summer time', () => {
    expect(formatKyivUpdatedAt('2026-12-02T07:44:15+00:00')).toBe('02.12.2026 09:44');
    expect(formatKyivUpdatedAt('02.12.2026 09:54')).toBe('02.12.2026 09:54');

    const winterMs = parseUpdatedAtToMs('02.12.2026 09:44');
    expect(winterMs).toBe(Date.UTC(2026, 11, 2, 7, 44));

    const summerMs = parseUpdatedAtToMs('15.07.2026 12:00');
    expect(summerMs).toBe(Date.UTC(2026, 6, 15, 9, 0));

    expect(parseUpdatedAtToMs('2026-12-02T07:44:15+00:00')).toBe(Date.parse('2026-12-02T07:44:15+00:00'));

    expect(formatShortKyivMoment('02.12.2026 09:44', '2026-12-02')).toBe('09:44');
    expect(formatShortKyivMoment('2026-12-02T12:49:00Z', '2026-12-02')).toBe('14:49');
    expect(formatShortKyivMoment('01.12.2026 23:10', '2026-12-02')).toBe('01.12 23:10');
  });

  it('sets sourceStale only when outage-data-ua reports lastUpdateStatus.ok === false', () => {
    const stale = parseOutageDataUaBundle(
      {
        lastUpdateStatus: { ok: false, code: 422 },
        fact: { update: '02.12.2026 09:54', data: { [String(TODAY_TS)]: { 'GPV1.1': { '1': 'no' } } } },
      },
      'krem',
      'ДТЭК'
    );
    expect(stale['1.1'].sourceStale).toBe(true);

    const healthy = parseOutageDataUaBundle(
      {
        lastUpdateStatus: { ok: true, code: 200 },
        fact: { update: '02.12.2026 11:14', data: { [String(TODAY_TS)]: { 'GPV1.1': { '1': 'no' } } } },
      },
      'krem',
      'ДТЭК'
    );
    expect(healthy['1.1'].sourceStale).toBeUndefined();

    const noMeta = parseOutageDataUaBundle(
      {
        fact: { update: '02.12.2026 11:14', data: { [String(TODAY_TS)]: { 'GPV1.1': { '1': 'no' } } } },
      },
      'krem',
      'ДТЭК'
    );
    expect(noMeta['1.1'].sourceStale).toBeUndefined();
  });

  it('treats YASNO NotPlaned typo as "on" and filters stale/midnight dates in parseYasnoKyivBundle', () => {
    const day = parseYasnoDay(
      {
        date: `${TODAY}T00:00:00+02:00`,
        status: 'ScheduleApplies',
        slots: [
          { start: 0, end: 600, type: 'NotPlaned' },
          { start: 600, end: 720, type: 'Definite' },
          { start: 720, end: 1440, type: 'NotPlanned' },
        ],
      },
      TODAY
    );
    expect(day.totalOffHours).toBe(2);
    expect(day.slots[0]).toBe('on');
    expect(day.slots[20]).toBe('off');

    const parsed = parseYasnoKyivBundle({
      // Only yesterday -> must be skipped
      '1.1': {
        updatedOn: '2026-12-01T10:00:00+00:00',
        today: { date: '2026-12-01T00:00:00+02:00', status: 'EmergencyShutdowns', slots: [] },
      },
      // Midnight lag: YASNO still keeps today in `.tomorrow`, and empty EmergencyShutdowns on tomorrow
      '2.1': {
        updatedOn: '2026-12-02T07:44:15+00:00',
        today: { date: '2026-12-01T00:00:00+02:00', status: 'ScheduleApplies', slots: [] },
        tomorrow: {
          date: `${TODAY}T00:00:00+02:00`,
          status: 'ScheduleApplies',
          slots: [{ start: 60, end: 180, type: 'Definite' }],
        },
      },
      // Empty EmergencyShutdowns on tomorrow -> normalized to WaitingForSchedule
      '3.1': {
        updatedOn: '2026-12-02T07:44:15+00:00',
        today: { date: `${TODAY}T00:00:00+02:00`, status: 'EmergencyShutdowns', slots: [] },
        tomorrow: { date: `${TOMORROW}T00:00:00+02:00`, status: 'EmergencyShutdowns', slots: [] },
      },
    });

    expect(parsed['1.1']).toBeUndefined();
    expect(parsed['2.1'].today.dateKey).toBe(TODAY);
    expect(parsed['2.1'].today.totalOffHours).toBe(2);
    expect(parsed['2.1'].tomorrow.status).toBe('WaitingForSchedule');
    expect(parsed['3.1'].today.status).toBe('EmergencyShutdowns');
    expect(parsed['3.1'].tomorrow.status).toBe('WaitingForSchedule');
    expect(parsed['3.1'].updatedAt).toBe('02.12.2026 09:44');
  });
});

describe('stabilizeRegionSchedules & fetchMultiSourceSchedules', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T11:30:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('preserves rolled-over previous schedule when fetch returns empty, blocks WaitingForSchedule regression, allows EmergencyShutdowns', () => {
    const yesterday = parseDtekFactDay({ '1': 'no' }, TODAY_TS - 86400, '2026-12-01');
    const todayFromTomorrow = parseDtekFactDay({ '5': 'no' }, TODAY_TS, TODAY);
    const prev = {
      '1.1': makeGroup('krem', '1.1', yesterday, todayFromTomorrow),
      '2.1': makeGroup('kem', '2.1', todayFromTomorrow, makeWaitingDay(TOMORROW)),
    };

    // Empty fetch right after midnight rolls yesterday's tomorrow -> today
    const emptyStabilized = stabilizeRegionSchedules(prev, {}, TODAY, TOMORROW);
    expect(emptyStabilized['1.1'].today.dateKey).toBe(TODAY);
    expect(emptyStabilized['1.1'].today.status).toBe('ScheduleApplies');
    expect(emptyStabilized['1.1'].today.totalOffHours).toBe(1);

    // Same-day regression ScheduleApplies -> WaitingForSchedule is blocked
    const nextWaiting = {
      '2.1': makeGroup('kem', '2.1', makeWaitingDay(TODAY), makeWaitingDay(TOMORROW)),
    };
    const stabilizedWaiting = stabilizeRegionSchedules(prev, nextWaiting, TODAY, TOMORROW);
    expect(stabilizedWaiting['2.1'].today.status).toBe('ScheduleApplies');

    // Transition ScheduleApplies -> EmergencyShutdowns passes immediately
    const emergDay = { ...makeWaitingDay(TODAY), status: 'EmergencyShutdowns' as const };
    const nextEmerg = { '2.1': makeGroup('kem', '2.1', emergDay, makeWaitingDay(TOMORROW)) };
    const stabilizedEmerg = stabilizeRegionSchedules(prev, nextEmerg, TODAY, TOMORROW);
    expect(stabilizedEmerg['2.1'].today.status).toBe('EmergencyShutdowns');
  });

  it('uses YASNO as canonical primary for Kyiv even when outage-data-ua has a newer timestamp, and falls back to MrKaktuz for unhealthy krem', async () => {
    const jsonRes = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('app.yasno.ua')) {
          return jsonRes({
            '1.1': {
              updatedOn: '2026-12-02T07:44:15+00:00', // 09:44 Kyiv (older than 09:54!)
              today: { date: `${TODAY}T00:00:00+02:00`, status: 'EmergencyShutdowns', slots: [] },
              tomorrow: { date: `${TOMORROW}T00:00:00+02:00`, status: 'EmergencyShutdowns', slots: [] },
            },
          });
        }
        if (url.includes('Baskerville42') && url.includes('kyiv.json')) {
          return jsonRes({
            lastUpdateStatus: { ok: false, code: 422 },
            fact: {
              update: '02.12.2026 09:54',
              data: { [String(TODAY_TS)]: { 'GPV1.1': { '1': 'no' }, 'GPV2.1': { '2': 'no' } } },
            },
          });
        }
        if (url.includes('Baskerville42') && url.includes('kyiv-region.json')) {
          return jsonRes({
            lastUpdateStatus: { ok: false, code: 500 },
            attention: { text: 'Екстрені в Бучанському районі' },
            fact: {
              update: '02.12.2026 08:00',
              data: { [String(TODAY_TS)]: { 'GPV1.1': { '1': 'yes' } } },
            },
          });
        }
        if (url.includes('mrkaktuz/outages-data')) {
          return jsonRes({
            updatedAt: '2026-12-02T11:19:23+02:00',
            status: { ok: true, sourceUpdatedAt: '02.12.2026 11:14' },
            raw: {
              fact: {
                update: '02.12.2026 11:14',
                data: { [String(TODAY_TS)]: { 'GPV1.1': { '3': 'no' } } },
              },
            },
          });
        }
        return new Response('not found', { status: 404 });
      })
    );

    const bundle = await fetchMultiSourceSchedules(true, { persist: false });
    expect(bundle.kem['1.1'].today.status).toBe('EmergencyShutdowns');
    expect(bundle.kem['1.1'].source).toBe('YASNO API v2');
    // Group missing in YASNO still falls back to outage-data-ua
    expect(bundle.kem['2.1'].today.totalOffHours).toBe(1);
    // Unhealthy krem mirror falls back to MrKaktuz
    expect(bundle.krem['1.1'].source).toContain('MrKaktuz');
    expect(bundle.krem['1.1'].today.totalOffHours).toBe(1);
    expect(bundle.krem['1.1'].updatedAt).toBe('02.12.2026 11:14');
  });

  it('preserves attention.text as emergencyNote when outage-data-ua krem is healthy', async () => {
    const jsonRes = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('app.yasno.ua')) return new Response('down', { status: 503 });
        if (url.includes('Baskerville42') && url.includes('kyiv.json')) {
          return jsonRes({
            fact: { update: '02.12.2026 10:00', data: { [String(TODAY_TS)]: { 'GPV1.1': { '1': 'no' } } } },
          });
        }
        if (url.includes('Baskerville42') && url.includes('kyiv-region.json')) {
          return jsonRes({
            lastUpdateStatus: { ok: true, code: 200 },
            attention: { text: 'У Бучанському районі екстрені відключення.' },
            fact: { update: '02.12.2026 11:14', data: { [String(TODAY_TS)]: { 'GPV1.1': { '2': 'no' } } } },
          });
        }
        return new Response('not found', { status: 404 });
      })
    );

    const bundle = await fetchMultiSourceSchedules(true, { persist: false });
    // Kyiv falls back to outage-data-ua when YASNO is down
    expect(bundle.kem['1.1'].today.totalOffHours).toBe(1);
    // Oblast stays ScheduleApplies while carrying regional notice
    expect(bundle.krem['1.1'].today.status).toBe('ScheduleApplies');
    expect(bundle.krem['1.1'].emergencyNote).toBe('У Бучанському районі екстрені відключення.');
  });
});

describe('notificationScheduler dedupe hash and midnight diff', () => {
  it('distinguishes EmergencyShutdowns enable/cancel with identical slots and A->B->A rollbacks', () => {
    const schedA = parseDtekFactDay({ '10': 'no' }, TODAY_TS, TODAY);
    const schedB = parseDtekFactDay({ '12': 'no' }, TODAY_TS, TODAY);
    const emergWithSameSlots: DaySchedule = { ...schedA, status: 'EmergencyShutdowns' };

    const enableEmergHash = buildChangeDedupeHash([
      { dayLabel: 'Сьогодні', prev: schedA, next: emergWithSameSlots },
    ]);
    const cancelEmergHash = buildChangeDedupeHash([
      { dayLabel: 'Сьогодні', prev: emergWithSameSlots, next: schedA },
    ]);
    expect(enableEmergHash).not.toBe(cancelEmergHash);

    const abHash = buildChangeDedupeHash([{ dayLabel: 'Сьогодні', prev: schedA, next: schedB }]);
    const baHash = buildChangeDedupeHash([{ dayLabel: 'Сьогодні', prev: schedB, next: schedA }]);
    expect(abHash).not.toBe(baHash);
    // Same transition repeated before snapshot commit stays identical for deduplication
    expect(abHash).toBe(buildChangeDedupeHash([{ dayLabel: 'Сьогодні', prev: schedA, next: schedB }]));
  });

  it('compares today against prev.tomorrow across midnight', () => {
    const yesterday = parseDtekFactDay({ '1': 'no' }, TODAY_TS - 86400, '2026-12-01');
    const prevTomorrow = parseDtekFactDay({ '5': 'no' }, TODAY_TS, TODAY);
    const nextToday = parseDtekFactDay({ '5': 'no', '6': 'no' }, TODAY_TS, TODAY);
    const nextTomorrow = makeWaitingDay(TOMORROW);

    const { todayDiff, tomorrowDiff, prevToday } = diffGroupSnapshot(
      { today: yesterday, tomorrow: prevTomorrow },
      { today: nextToday, tomorrow: nextTomorrow }
    );
    expect(prevToday).toBe(prevTomorrow);
    expect(todayDiff.hasChanged).toBe(true);
    expect(tomorrowDiff.hasChanged).toBe(false);
  });
});
