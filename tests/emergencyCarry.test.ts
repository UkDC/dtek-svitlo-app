import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { carryEmergencyFlag, fetchAllSchedules } from '../src/services/clientScheduleApi';
import { GroupSchedule, parseDtekFactDay } from '../src/services/scheduleNormalizer';

const TODAY = '2026-11-10';
const TOMORROW = '2026-11-11';
// 2026-11-10 00:00 in Kyiv (UTC+2)
const TODAY_TS = Date.UTC(2026, 10, 9, 22, 0, 0) / 1000;

function group(status: 'ScheduleApplies' | 'EmergencyShutdowns'): GroupSchedule {
  const today = parseDtekFactDay({ '1': 'yes' }, TODAY_TS, TODAY);
  today.status = status;
  return {
    groupKey: 'GPV13.1',
    displayGroup: '13.1',
    region: 'kem',
    today,
    tomorrow: parseDtekFactDay(undefined, 0, TOMORROW),
    source: 'test',
    updatedAt: '12:00',
  };
}

describe('carryEmergencyFlag', () => {
  it('copies the emergency flag only from a fresh snapshot', () => {
    expect(carryEmergencyFlag(group('EmergencyShutdowns'), group('ScheduleApplies'), true).today.status).toBe(
      'EmergencyShutdowns'
    );
    expect(carryEmergencyFlag(group('EmergencyShutdowns'), group('ScheduleApplies'), false).today.status).toBe(
      'ScheduleApplies'
    );
  });

  it('does nothing when the snapshot has no emergency or no such group', () => {
    expect(carryEmergencyFlag(group('ScheduleApplies'), group('ScheduleApplies'), true).today.status).toBe(
      'ScheduleApplies'
    );
    expect(carryEmergencyFlag(undefined, group('ScheduleApplies'), true).today.status).toBe('ScheduleApplies');
  });
});

describe('fetchAllSchedules: a stale Pages snapshot must not keep «emergency» on screen', () => {
  const live = { fact: { data: { [String(TODAY_TS)]: { 'GPV13.1': { '1': 'yes' } } } } };
  const bundle = (status: 'ScheduleApplies' | 'EmergencyShutdowns') => ({
    kem: { '13.1': group(status) },
    krem: {},
    kemGroups: ['13.1'],
    kremGroups: [],
    fetchedAt: '2026-11-10T08:56:00Z',
    sourceLabel: 'snapshot',
  });
  const json = (body: unknown) => ({ ok: true, json: async () => body });
  const missing = { ok: false, json: async () => ({}) };

  function stubFetch(opts: { main: unknown | null; pages: unknown | null }) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('./api/schedules')) return missing;
        if (url.includes('Baskerville42') && url.includes('/kyiv.json')) return json(live);
        if (url.includes('Baskerville42')) return missing;
        if (url.includes('raw.githubusercontent.com/UkDC')) return opts.main ? json(opts.main) : missing;
        if (url.startsWith('./state/')) return opts.pages ? json(opts.pages) : missing;
        return missing;
      })
    );
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-10T13:20:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fresh snapshot from main with emergency → emergency is shown', async () => {
    stubFetch({ main: bundle('EmergencyShutdowns'), pages: bundle('EmergencyShutdowns') });
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('EmergencyShutdowns');
  });

  it('main says the emergency is over, Pages copy is stale → no emergency', async () => {
    stubFetch({ main: bundle('ScheduleApplies'), pages: bundle('EmergencyShutdowns') });
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('ScheduleApplies');
  });

  it('main unreachable, only the stale Pages copy has the emergency → not carried onto live data', async () => {
    stubFetch({ main: null, pages: bundle('EmergencyShutdowns') });
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('ScheduleApplies');
  });

  it('worker /kyiv-schedules overrides stale outage-data-ua', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/kyiv-schedules')) {
          return json({
            '13.1': {
              updatedOn: '2026-11-10T13:00:00+00:00',
              today: { date: `${TODAY}T00:00:00+02:00`, status: 'EmergencyShutdowns', slots: [] },
              tomorrow: { date: `${TOMORROW}T00:00:00+02:00`, status: 'WaitingForSchedule', slots: [] },
            },
          });
        }
        if (url.includes('Baskerville42') && url.includes('/kyiv.json')) return json(live);
        return missing;
      })
    );
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('EmergencyShutdowns');
    expect(r.kem['13.1'].source).toBe('YASNO API v2');
  });

  it('fresh YASNO mainSnap is not overwritten by unhealthy outage-data-ua and keeps tomorrow', async () => {
    const snap = bundle('EmergencyShutdowns');
    snap.kem['13.1'].source = 'YASNO API v2';
    snap.kem['13.1'].tomorrow = parseDtekFactDay({ '1': 'no' }, TODAY_TS + 86400, TOMORROW);
    const unhealthyLive = { ...live, lastUpdateStatus: { ok: false, code: 422 } };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('Baskerville42') && url.includes('/kyiv.json')) return json(unhealthyLive);
        if (url.includes('raw.githubusercontent.com/UkDC')) return json(snap);
        return missing;
      })
    );
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('EmergencyShutdowns');
    expect(r.kem['13.1'].tomorrow.status).toBe('ScheduleApplies');
  });

  it('broken json response does not crash fetchAllSchedules and falls back to cache with fromCache', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    store.set('svitlo_cached_schedules_v1', JSON.stringify(bundle('ScheduleApplies')));

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }))
    );
    const r = await fetchAllSchedules(true);
    expect(r.fromCache).toBe(true);
    expect(r.kem['13.1'].today.status).toBe('ScheduleApplies');
  });
});
