import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanSettlementNameForSort,
  cleanStreetNameForSort,
  lookupHouseGroup,
  resetOblastStreetsCache,
  searchSettlements,
  searchStreets,
} from '../src/services/clientScheduleApi';
import { buildOblastCatalogs } from '../scripts/sync-oblast-streets';

describe('Address search and alphabetical sorting', () => {
  afterEach(() => {
    resetOblastStreetsCache();
    vi.unstubAllGlobals();
  });

  it('correctly strips prefixes for clean Ukrainian alphabetical sorting', () => {
    expect(cleanSettlementNameForSort('с. Гатне (Києво-Святошинський район)')).toBe('гатне києво-святошинський район');
    expect(cleanSettlementNameForSort('смт Баришівка')).toBe('баришівка');
    expect(cleanSettlementNameForSort('м. Біла Церква')).toBe('біла церква');

    expect(cleanStreetNameForSort('вул. Хрещатик')).toBe('хрещатик');
    expect(cleanStreetNameForSort('просп. Берестейський')).toBe('берестейський');
    expect(cleanStreetNameForSort('вул. Антоновича')).toBe('антоновича');
  });

  it('settlements list begins alphabetically and search finds a village', async () => {
    const initialList = await searchSettlements('krem', '');
    expect(initialList.length).toBeGreaterThan(10);
    const firstClean = cleanSettlementNameForSort(initialList[0]);
    expect(firstClean.startsWith('а') || firstClean.startsWith('б')).toBe(true);

    const matches = await searchSettlements('krem', 'Гатне');
    expect(matches.some((s) => s.includes('Гатне'))).toBe(true);
  });

  it('Kyiv streets list begins alphabetically', async () => {
    const initialStreets = await searchStreets('kem', 'м. Київ', '');
    expect(initialStreets.length).toBeGreaterThan(10);
    const firstClean = cleanStreetNameForSort(initialStreets[0].name);
    expect(firstClean.startsWith('а')).toBe(true);
  });

  it('village streets are sorted alphabetically and filterable without calling overpass-api.de', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).includes('oblast-streets.json')) {
          return {
            ok: true,
            json: async () => ({
              'с. Гатне': [
                'вул. Абрикосова',
                'вул. Вишнева',
                'вул. Київська',
                'вул. Козацька',
                'вул. Лісова',
                'вул. Миру',
                'вул. Молодіжна',
                'вул. Польова',
                'вул. Садова',
                'вул. Центральна',
                'вул. Шевченка',
              ],
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    const streets = await searchStreets('krem', 'с. Гатне (Фастівський район)', '');
    expect(streets.length).toBe(11);
    expect(streets[0].name).toBe('вул. Абрикосова');
    const names = streets.map((s) => s.name);
    const sorted = [...names].sort((a, b) =>
      cleanStreetNameForSort(a).localeCompare(cleanStreetNameForSort(b), 'uk')
    );
    expect(names).toEqual(sorted);

    const filtered = await searchStreets('krem', 'с. Гатне', 'Козац');
    expect(filtered.map((s) => s.name)).toEqual(['вул. Козацька']);
    expect(urls.some((u) => u.includes('overpass-api.de'))).toBe(false);
  });

  it('buildOblastCatalogs sorts and deduplicates settlements and streets cleanly', () => {
    const built = buildOblastCatalogs({
      'м. Буча': ['вул. Яблунська', 'вул. Вокзальна', 'вул. вокзальна', ''],
      'с. Абрамівка': ['вул. Центральна'],
    });
    expect(built.settlements).toEqual(['с. Абрамівка', 'м. Буча']);
    expect(built.streetsBySettlement['м. Буча']).toEqual(['вул. Вокзальна', 'вул. Яблунська']);
    expect(built.totalStreets).toBe(3);
  });

  it('never invents a DTEK group for a house it has no verified data for', async () => {
    // Hermetic: with the address service unreachable there is no verified data at all.
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    for (const [region, city, street] of [
      ['kem', 'м. Київ', 'вул. Хрещатик'],
      ['krem', 'с. Гатне', 'вул. Центральна'],
    ] as const) {
      const all = await lookupHouseGroup(region, city, street, undefined, '');
      expect(all.houses.length).toBeGreaterThan(10);
      expect(all.houses.every((h) => h.group === undefined)).toBe(true);

      const one = await lookupHouseGroup(region, city, street, undefined, '19');
      expect(one.houses[0].house).toBe('19');
      expect(one.detectedGroup).toBeUndefined();
    }
  });
});
