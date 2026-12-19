import { describe, expect, it } from 'vitest';
import { parseJob, runLookup } from '../scripts/dtek/lookupRun.ts';
import type { DtekTransport } from '../scripts/dtek/lookupRun.ts';

const streets = {
  'м. Бориспіль': ['вул. Київський Шлях', 'вул. Лесі Українки', 'пров. Лесі Українки'],
  'с. Дудки': ['вул. Центральна'],
  'м. Буча': [],
  'с. Буча': [],
};
const realPage =
  `<meta name="csrf-token" content="tok">` +
  `<script>DisconSchedule.streets = ${JSON.stringify(streets)};</script>` +
  ' '.repeat(25000);

const houses = {
  '9': { sub_type_reason: ['GPV1.1'] },
  '24Б': { sub_type_reason: ['GPV2.1'] },
  '5-А': { sub_type_reason: ['GPV3.2'] },
  '1/кв.61': { sub_type_reason: ['GPV4.1'] },
  '40': { sub_type_reason: ['GPV5.1', 'GPV6.1'] },
};

function fake(over: Partial<DtekTransport> = {}) {
  const calls: Array<[string, string, string]> = [];
  const t: DtekTransport = {
    page: async () => ({ status: 200, bytes: realPage.length, html: realPage }),
    homes: async (csrf, city, street) => {
      calls.push([csrf, city, street]);
      return { status: 200, bytes: 500, json: { result: true, data: houses } };
    },
    ...over,
  };
  return { t, calls };
}

const job = (house: string, city = 'Бориспіль', street = 'вулиця Київський Шлях') => ({ city, street, house });

describe('parseJob', () => {
  it('accepts a well-formed job and rejects the rest', () => {
    expect(parseJob({ city: 'a', street: 'b', house: 'c' })).toEqual({ city: 'a', street: 'b', house: 'c' });
    expect(parseJob({ city: 'a', street: 'b' })).toBeUndefined();
    expect(parseJob({ city: 'a', street: 'b', house: ' ' })).toBeUndefined();
    expect(parseJob({ city: 'a', street: 'b', house: 'x'.repeat(121) })).toBeUndefined();
    expect(parseJob({ city: 'a\n', street: 'b', house: 'c' })).toBeUndefined();
    expect(parseJob(null)).toBeUndefined();
  });
});

describe('runLookup', () => {
  it('resolves a group and sends DTEK its own spelling', async () => {
    const { t, calls } = fake();
    expect(await runLookup(job('9'), t)).toEqual({ ok: true, group: '1.1' });
    expect(calls).toEqual([['tok', 'м. Бориспіль', 'вул. Київський Шлях']]);
  });

  it.each([
    ['24б', '2.1'],
    ['24Б', '2.1'],
    ['5а', '3.2'],
    ['1', '4.1'],
  ])('house %s -> %s', async (house, group) => {
    expect(await runLookup(job(house), fake().t)).toEqual({ ok: true, group });
  });

  it('reports blocked for Imperva stubs (212 / 958 bytes) and non-200', async () => {
    for (const bytes of [212, 958]) {
      const { t } = fake({ page: async () => ({ status: 200, bytes, html: 'x'.repeat(bytes) }) });
      expect(await runLookup(job('9'), t)).toEqual({ ok: false, reason: 'blocked' });
    }
    const { t } = fake({ page: async () => ({ status: 403, bytes: 100000, html: realPage }) });
    expect(await runLookup(job('9'), t)).toEqual({ ok: false, reason: 'blocked' });
  });

  it('reports parse when the page layout changed', async () => {
    const html = '<html>' + ' '.repeat(25000) + '</html>';
    const { t } = fake({ page: async () => ({ status: 200, bytes: html.length, html }) });
    expect(await runLookup(job('9'), t)).toEqual({ ok: false, reason: 'parse' });
  });

  it('city / street failures never call the ajax endpoint', async () => {
    const a = fake();
    expect(await runLookup(job('9', 'Нікуди'), a.t)).toEqual({ ok: false, reason: 'city_not_found' });
    expect(await runLookup(job('9', 'Буча'), a.t)).toMatchObject({
      ok: false,
      reason: 'city_ambiguous',
      candidates: expect.arrayContaining(['м. Буча', 'с. Буча']),
    });
    expect(await runLookup(job('9', 'Бориспіль', 'Невідома'), a.t)).toEqual({
      ok: false,
      reason: 'street_not_found',
    });
    expect(await runLookup(job('9', 'Бориспіль', 'Лесі Українки'), a.t)).toMatchObject({
      ok: false,
      reason: 'street_ambiguous',
      candidates: ['вул. Лесі Українки', 'пров. Лесі Українки'],
    });
    expect(a.calls).toHaveLength(0);
  });

  it('house failures', async () => {
    expect(await runLookup(job('77'), fake().t)).toEqual({ ok: false, reason: 'house_not_found' });
    expect(await runLookup(job('40'), fake().t)).toEqual({ ok: false, reason: 'group_ambiguous' });
  });

  it('ajax failures', async () => {
    const mk = (r: { status: number; bytes: number; json?: unknown }) => fake({ homes: async () => r }).t;
    expect(await runLookup(job('9'), mk({ status: 403, bytes: 212 }))).toEqual({ ok: false, reason: 'blocked' });
    expect(await runLookup(job('9'), mk({ status: 500, bytes: 3000 }))).toEqual({ ok: false, reason: 'parse' });
    expect(await runLookup(job('9'), mk({ status: 200, bytes: 50, json: { result: false } }))).toEqual({
      ok: false,
      reason: 'parse',
    });
    expect(await runLookup(job('9'), mk({ status: 200, bytes: 50, json: { data: {} } }))).toEqual({
      ok: false,
      reason: 'house_not_found',
    });
  });

  it('includes outage details in krem group lookup when active or timestamped', async () => {
    const { t } = fake({
      homes: async () => ({
        status: 200,
        bytes: 500,
        json: {
          result: true,
          updateTimestamp: '20:35 19.12.2026',
          data: {
            '9': {
              sub_type_reason: ['GPV2.1'],
              sub_type: 'Аварійні ремонтні роботи',
              start_date: '15:08 19.12.2026',
              end_date: '23:00 19.12.2026',
            },
          },
        },
      }),
    });
    expect(await runLookup(job('9'), t)).toEqual({
      ok: true,
      group: '2.1',
      outage: {
        active: true,
        reason: 'Аварійні ремонтні роботи',
        startDate: '15:08 19.12.2026',
        endDate: '23:00 19.12.2026',
        updatedAt: '20:35 19.12.2026',
      },
    });
  });

  it('supports Kyiv city (kem) outage mode with flat street list and group 20.1', async () => {
    const kemPage =
      `<meta name="csrf-token" content="ktok">` +
      `<script>DisconSchedule.streets = ["вул. Хрещатик", "вул. Лесі Українки"];</script>` +
      ' '.repeat(25000);
    const { t, calls } = fake({
      page: async () => ({ status: 200, bytes: kemPage.length, html: kemPage }),
      homes: async (csrf, city, street) => {
        calls.push([csrf, city, street]);
        return {
          status: 200,
          bytes: 400,
          json: {
            result: true,
            updateTimestamp: '20:35 19.12.2026',
            data: {
              '10': {
                sub_type_reason: ['GPV20.1'],
                sub_type: 'Аварійні ремонтні роботи',
                start_date: '18:20 19.12.2026',
                end_date: '22:30 19.12.2026',
              },
              '12': {
                sub_type_reason: [],
                sub_type: '',
              },
            },
          },
        };
      },
    });

    const parsed = parseJob({ region: 'kem', mode: 'outage', city: '', street: 'Хрещатик', house: '10' });
    expect(parsed).toEqual({ region: 'kem', mode: 'outage', city: 'м. Київ', street: 'Хрещатик', house: '10' });
    expect(await runLookup(parsed!, t)).toEqual({
      ok: true,
      group: '20.1',
      outage: {
        active: true,
        reason: 'Аварійні ремонтні роботи',
        startDate: '18:20 19.12.2026',
        endDate: '22:30 19.12.2026',
        updatedAt: '20:35 19.12.2026',
      },
    });
    expect(calls[0]).toEqual(['ktok', 'м. Київ', 'вул. Хрещатик']);

    // House without GPV group still succeeds in outage mode
    const noGroup = parseJob({ region: 'kem', mode: 'outage', street: 'Хрещатик', house: '12' });
    expect(await runLookup(noGroup!, t)).toEqual({
      ok: true,
      outage: {
        active: false,
        updatedAt: '20:35 19.12.2026',
      },
    });
  });

  it('rejects invalid region or mode in parseJob', () => {
    expect(parseJob({ region: 'od', city: 'a', street: 'b', house: '1' })).toBeUndefined();
    expect(parseJob({ mode: 'other', city: 'a', street: 'b', house: '1' })).toBeUndefined();
    expect(parseJob({ region: 'kem', street: 'Хрещатик', house: ' ' })).toBeUndefined();
  });
});
