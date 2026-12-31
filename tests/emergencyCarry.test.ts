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

describe('fetchAllSchedules: Variant B sources and stale Pages protection', () => {
  const mrkLiveKem = {
    updatedAt: '2026-11-10T12:05:00+02:00',
    status: { ok: true, sourceUpdatedAt: '10.11.2026 12:00' },
    raw: { fact: { update: '10.11.2026 12:00', data: { [String(TODAY_TS)]: { 'GPV13.1': { '1': 'yes' } } } } },
  };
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
        if (url.includes('mrkaktuz/outages-data') && url.includes('dtek-kem.json')) return json(mrkLiveKem);
        if (url.includes('mrkaktuz/outages-data')) return missing;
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

  it('worker /kyiv-schedules is primary and skips lazy dtek-kem.json and Baskerville42 kyiv fetch', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes('/kyiv-schedules')) {
          return json({
            '13.1': {
              updatedOn: '2026-11-10T13:00:00+00:00',
              today: { date: `${TODAY}T00:00:00+02:00`, status: 'EmergencyShutdowns', slots: [] },
              tomorrow: { date: `${TOMORROW}T00:00:00+02:00`, status: 'WaitingForSchedule', slots: [] },
            },
          });
        }
        return missing;
      })
    );
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('EmergencyShutdowns');
    expect(r.kem['13.1'].source).toBe('YASNO API v2');
    expect(urls.some((u) => u.includes('kyiv.json'))).toBe(false);
    expect(urls.some((u) => u.includes('dtek-kem.json'))).toBe(false);
  });

  it('fresh YASNO mainSnap skips lazy dtek-kem.json fetch and keeps emergency + tomorrow', async () => {
    const snap = bundle('EmergencyShutdowns');
    snap.kem['13.1'].source = 'YASNO API v2';
    snap.kem['13.1'].tomorrow = parseDtekFactDay({ '1': 'no' }, TODAY_TS + 86400, TOMORROW);
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes('raw.githubusercontent.com/UkDC')) return json(snap);
        return missing;
      })
    );
    const r = await fetchAllSchedules(true);
    expect(r.kem['13.1'].today.status).toBe('EmergencyShutdowns');
    expect(r.kem['13.1'].tomorrow.status).toBe('ScheduleApplies');
    expect(urls.some((u) => u.includes('dtek-kem.json'))).toBe(false);
  });

  it('krem keeps direct DTEK from mainSnap with emergencyNote unless MrKaktuz is strictly newer', async () => {
    const kremSnap: GroupSchedule = {
      groupKey: 'GPV1.1',
      displayGroup: '1.1',
      region: 'krem',
      today: parseDtekFactDay({ '1': 'no' }, TODAY_TS, TODAY, '10.11.2026 12:00'),
      tomorrow: parseDtekFactDay(undefined, 0, TOMORROW),
      source: 'ДТЭК Киевская обл.',
      updatedAt: '10.11.2026 12:00',
      emergencyNote: 'Стабілізаційні відключення',
    };
    const snap = { ...bundle('ScheduleApplies'), krem: { '1.1': kremSnap }, kremGroups: ['1.1'] };

    // Case 1: MrKaktuz has same or older timestamp -> keep direct DTEK from mainSnap
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('raw.githubusercontent.com/UkDC')) return json(snap);
        if (url.includes('dtek-krem.json')) {
          return json({
            updatedAt: '2026-11-10T12:05:00+02:00',
            status: { ok: true, sourceUpdatedAt: '10.11.2026 12:00' },
            raw: { fact: { update: '10.11.2026 12:00', data: { [String(TODAY_TS)]: { 'GPV1.1': { '2': 'no', '3': 'no' } } } } },
          });
        }
        return missing;
      })
    );
    const sameTs = await fetchAllSchedules(true);
    expect(sameTs.krem['1.1'].source).toBe('ДТЭК Киевская обл.');
    expect(sameTs.krem['1.1'].today.totalOffHours).toBe(1);
    expect(sameTs.krem['1.1'].emergencyNote).toBe('Стабілізаційні відключення');

    // Case 2: MrKaktuz has strictly newer timestamp -> adopt newer slots while preserving emergencyNote
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('raw.githubusercontent.com/UkDC')) return json(snap);
        if (url.includes('dtek-krem.json')) {
          return json({
            updatedAt: '2026-11-10T13:10:00+02:00',
            status: { ok: true, sourceUpdatedAt: '10.11.2026 13:05' },
            raw: { fact: { update: '10.11.2026 13:05', data: { [String(TODAY_TS)]: { 'GPV1.1': { '2': 'no', '3': 'no' } } } } },
          });
        }
        return missing;
      })
    );
    const newerMrk = await fetchAllSchedules(true);
    expect(newerMrk.krem['1.1'].source).toContain('MrKaktuz');
    expect(newerMrk.krem['1.1'].today.totalOffHours).toBe(2);
    expect(newerMrk.krem['1.1'].emergencyNote).toBe('Стабілізаційні відключення');
  });

  it('krem lazily falls back to Baskerville42 outage-data-ua when mainSnap is WaitingForSchedule and MrKaktuz is blocked', async () => {
    const waitingKrem: GroupSchedule = {
      groupKey: 'GPV2.1',
      displayGroup: '2.1',
      region: 'krem',
      today: parseDtekFactDay(undefined, 0, TODAY),
      tomorrow: parseDtekFactDay(undefined, 0, TOMORROW),
      source: 'ДТЭК Киевская обл. (MrKaktuz)',
      updatedAt: '09.11.2026 10:02',
    };
    const snap = { ...bundle('ScheduleApplies'), krem: { '2.1': waitingKrem }, kremGroups: ['2.1'] };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('raw.githubusercontent.com/UkDC')) return json(snap);
        if (url.includes('mrkaktuz/outages-data') && url.includes('dtek-krem.json')) {
          return json({
            updatedAt: '2026-11-10T10:00:00+02:00',
            status: { ok: false, code: 'waf_blocked' },
            raw: { fact: { update: '09.11.2026 10:02', data: {} } },
          });
        }
        if (url.includes('Baskerville42/outage-data-ua') && url.includes('kyiv-region.json')) {
          return json({
            lastUpdated: '2026-11-10T11:01:00Z',
            attention: { text: 'Відновлено планові графіки. Резервні дані.' },
            lastUpdateStatus: { ok: true, code: 200 },
            fact: {
              update: null,
              today: TODAY_TS,
              data: { [String(TODAY_TS)]: { 'GPV2.1': { '4': 'no', '5': 'no' } } },
            },
          });
        }
        return missing;
      })
    );
    const r = await fetchAllSchedules(true);
    expect(r.krem['2.1'].source).toContain('Outage-Data-UA');
    expect(r.krem['2.1'].today.status).toBe('ScheduleApplies');
    expect(r.krem['2.1'].today.totalOffHours).toBe(2);
    expect(r.krem['2.1'].updatedAt).toBe('10.11.2026 13:01');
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
