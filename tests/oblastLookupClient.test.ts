import { describe, expect, it, vi } from 'vitest';
import {
  canCheckAddressOutage,
  checkAddressOutage,
  formatOutageMoment,
  isOutageRecordFresh,
  lookupOblastGroup,
  makeOutageAddressKey,
  oblastFailureText,
  parseDtekDateTimeToMs,
} from '../src/services/oblastLookup';

const q = { city: ' м. Бориспіль ', street: 'Київський Шлях', house: '9' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function setup(responses: Array<Response | Error>) {
  const queue = [...responses];
  const calls: Array<[string, RequestInit | undefined]> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    const next = queue.shift();
    if (!next) throw new Error('unexpected extra request');
    if (next instanceof Error) throw next;
    return next;
  });
  let t = 0;
  return {
    calls,
    opts: {
      invite: ' CODE ',
      baseUrl: 'https://w.example/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms: number) => {
        t += ms;
      },
      now: () => t,
      pollIntervalMs: 3000,
      totalTimeoutMs: 150_000,
    },
  };
}

describe('lookupOblastGroup', () => {
  it('starts, polls until done and sends trimmed data with the invite header', async () => {
    const states: string[] = [];
    const { opts, calls } = setup([
      json({ id: 'a'.repeat(32) }),
      json({ state: 'queued' }),
      json({ state: 'running' }),
      json({ state: 'done', group: '5.2' }),
    ]);
    const r = await lookupOblastGroup(q, { ...opts, onState: (s) => states.push(s) });
    expect(r).toEqual({ ok: true, group: '5.2' });
    expect(states).toEqual(['queued', 'running']);
    const [url, init] = calls[0];
    expect(url).toBe('https://w.example/start');
    expect((init!.headers as Record<string, string>)['X-Invite']).toBe('CODE');
    expect(JSON.parse(init!.body as string)).toEqual({ city: 'м. Бориспіль', street: 'Київський Шлях', house: '9' });
    // the address never goes into the poll URL
    expect(calls[1][0]).toBe(`https://w.example/result?id=${'a'.repeat(32)}`);
  });

  it('maps start errors', async () => {
    expect(await lookupOblastGroup(q, setup([json({}, 401)]).opts)).toEqual({ ok: false, reason: 'invite' });
    expect(await lookupOblastGroup(q, setup([json({}, 429)]).opts)).toEqual({ ok: false, reason: 'limit' });
    expect(await lookupOblastGroup(q, setup([json({}, 502)]).opts)).toEqual({ ok: false, reason: 'service' });
    expect(await lookupOblastGroup(q, setup([json({ nope: 1 })]).opts)).toEqual({ ok: false, reason: 'service' });
    expect(await lookupOblastGroup(q, setup([new TypeError('offline')]).opts)).toEqual({ ok: false, reason: 'network' });
  });

  it('returns server failure reasons with candidates; unknown reasons become service', async () => {
    const a = setup([json({ id: 'b'.repeat(32) }), json({ state: 'failed', reason: 'street_ambiguous', candidates: ['вул. А', 'пров. А', 5] })]);
    expect(await lookupOblastGroup(q, a.opts)).toEqual({ ok: false, reason: 'street_ambiguous', candidates: ['вул. А', 'пров. А'] });
    const b = setup([json({ id: 'b'.repeat(32) }), json({ state: 'failed', reason: 'mystery' })]);
    expect(await lookupOblastGroup(q, b.opts)).toEqual({ ok: false, reason: 'service' });
  });

  it('survives transient poll failures but gives up after four in a row', async () => {
    const ok = setup([json({ id: 'c'.repeat(32) }), new TypeError('x'), json({}, 500), json({ state: 'done', group: '1.1' })]);
    expect(await lookupOblastGroup(q, ok.opts)).toEqual({ ok: true, group: '1.1' });
    const bad = setup([json({ id: 'c'.repeat(32) }), new TypeError('x'), new TypeError('x'), new TypeError('x'), new TypeError('x')]);
    expect(await lookupOblastGroup(q, bad.opts)).toEqual({ ok: false, reason: 'network' });
  });

  it('keeps polling for the full window (>= 120 s), then times out', async () => {
    const polls = Array.from({ length: 60 }, () => json({ state: 'running' }));
    const { opts, calls } = setup([json({ id: 'd'.repeat(32) }), ...polls]);
    expect(await lookupOblastGroup(q, opts)).toEqual({ ok: false, reason: 'timeout' });
    expect(calls.length - 1).toBe(50); // 150 s / 3 s
  });

  it('stops when aborted', async () => {
    const ctl = new AbortController();
    const { opts } = setup([json({ id: 'e'.repeat(32) }), json({ state: 'running' })]);
    const r = await lookupOblastGroup(q, {
      ...opts,
      signal: ctl.signal,
      sleep: async () => ctl.abort(),
    });
    expect(r).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('has a message for every user-visible reason', () => {
    for (const r of ['city_not_found', 'city_ambiguous', 'street_not_found', 'street_ambiguous', 'house_not_found',
      'group_unknown', 'group_ambiguous', 'blocked', 'parse', 'timeout', 'expired', 'invite', 'limit', 'service', 'network'] as const) {
      expect(oblastFailureText(r).length).toBeGreaterThan(10);
    }
    expect(oblastFailureText('cancelled')).toBe('');
  });
});

describe('checkAddressOutage and outage helpers', () => {
  it('sends region and outage mode and returns outage info', async () => {
    const outage = {
      active: true,
      reason: 'Аварійні ремонтні роботи',
      startDate: '15:08 19.12.2026',
      endDate: '23:00 19.12.2026',
      updatedAt: '20:35 19.12.2026',
    };
    const { opts, calls } = setup([
      json({ id: 'f'.repeat(32) }),
      json({ state: 'done', group: '20.1', outage }),
    ]);
    const res = await checkAddressOutage(
      { region: 'kem', city: '', street: 'Хрещатик', house: '10' },
      opts
    );
    expect(res).toEqual({ ok: true, group: '20.1', outage });
    expect(JSON.parse(calls[0][1]!.body as string)).toEqual({
      region: 'kem',
      mode: 'outage',
      city: 'м. Київ',
      street: 'Хрещатик',
      house: '10',
    });
  });

  it('parses DTEK Kyiv-local date strings in both orders', () => {
    const a = parseDtekDateTimeToMs('15:08 19.12.2026');
    const b = parseDtekDateTimeToMs('19.12.2026 15:08');
    expect(a).not.toBeNull();
    expect(a).toBe(b);
    // December in Europe/Kyiv is UTC+2 -> 13:08Z
    expect(new Date(a!).toISOString()).toBe('2026-12-19T13:08:00.000Z');
    expect(parseDtekDateTimeToMs('invalid')).toBeNull();
    expect(parseDtekDateTimeToMs('15:08 31.02.2026')).toBeNull();
  });

  it('checks freshness for active/inactive records and invalidates on address change', () => {
    const addr = { region: 'krem' as const, city: 'м. Бориспіль', street: 'Київський Шлях', house: '9' };
    const checkedMs = Date.UTC(2026, 11, 19, 18, 41, 0); // 20:41 Kyiv
    const endMs = Date.UTC(2026, 11, 19, 21, 0, 0); // 23:00 Kyiv

    const activeRec = {
      checkedAt: new Date(checkedMs).toISOString(),
      addressKey: makeOutageAddressKey(addr),
      outage: { active: true, reason: 'Аварійні ремонтні роботи', endDate: '23:00 19.12.2026' },
    };
    expect(isOutageRecordFresh(activeRec, addr, endMs + 29 * 60_000)).toBe(true);
    expect(isOutageRecordFresh(activeRec, addr, endMs + 31 * 60_000)).toBe(false);
    expect(isOutageRecordFresh(activeRec, { ...addr, house: '10' }, checkedMs + 1000)).toBe(false);

    const okRec = {
      checkedAt: new Date(checkedMs).toISOString(),
      addressKey: makeOutageAddressKey(addr),
      outage: { active: false },
    };
    expect(isOutageRecordFresh(okRec, addr, checkedMs + 29 * 60_000)).toBe(true);
    expect(isOutageRecordFresh(okRec, addr, checkedMs + 31 * 60_000)).toBe(false);
  });

  it('formats outage moments and checks address eligibility', () => {
    expect(formatOutageMoment('15:08 19.12.2026', '2026-12-19')).toBe('15:08');
    expect(formatOutageMoment('23:00 20.12.2026', '2026-12-19')).toBe('23:00 20.12');
    expect(formatOutageMoment('2026-12-19 20:35', '2026-12-19')).toBe('2026-12-19 20:35');
    expect(canCheckAddressOutage({ region: 'kem', city: '', street: 'Хрещатик', house: '1' })).toBe(true);
    expect(canCheckAddressOutage({ region: 'krem', city: '', street: 'Шевченка', house: '1' })).toBe(false);
    expect(canCheckAddressOutage({ region: 'krem', city: 'м. Бровари', street: 'Шевченка', house: '1' })).toBe(true);
  });
});
