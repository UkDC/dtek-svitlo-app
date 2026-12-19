/**
 * The lookup procedure itself, independent of how HTTP is done (curl on the runner, fakes in tests).
 * Never guesses: every doubt becomes a structured failure.
 */
import {
  extractCsrf,
  extractOutageInfo,
  extractStreetsList,
  extractStreetsMap,
  findCity,
  findHouseEntries,
  findStreet,
  housesOf,
  looksLikeRealPage,
  resolveHouse,
  updateTimestampOf,
} from './lookupCore.ts';
import type { LookupMode, LookupRegion, LookupResult } from './lookupCore.ts';

export interface LookupJob {
  region?: LookupRegion;
  mode?: LookupMode;
  city: string;
  street: string;
  house: string;
}

export interface PageResponse {
  status: number;
  bytes: number;
  html: string;
}
export interface AjaxResponse {
  status: number;
  bytes: number;
  json?: unknown;
}
export interface DtekTransport {
  page(): Promise<PageResponse>;
  homes(csrf: string, city: string, street: string): Promise<AjaxResponse>;
}

const MAX_FIELD = 120;
const noControl = (v: string) => !/[\u0000-\u001f\u007f]/.test(v);

export function parseJob(raw: unknown): LookupJob | undefined {
  const j = raw as Partial<Record<keyof LookupJob, unknown>> | null;
  if (!j || typeof j !== 'object') return undefined;

  let region: LookupRegion | undefined;
  if (j.region !== undefined) {
    if (j.region !== 'krem' && j.region !== 'kem') return undefined;
    region = j.region;
  }

  let mode: LookupMode | undefined;
  if (j.mode !== undefined) {
    if (j.mode !== 'group' && j.mode !== 'outage') return undefined;
    mode = j.mode;
  }

  let city: string;
  if (region === 'kem') {
    if (j.city === undefined || (typeof j.city === 'string' && !j.city.trim())) {
      city = 'м. Київ';
    } else if (typeof j.city === 'string' && j.city.length <= MAX_FIELD && noControl(j.city)) {
      city = j.city;
    } else {
      return undefined;
    }
  } else {
    const v = j.city;
    if (typeof v !== 'string' || !v.trim() || v.length > MAX_FIELD || !noControl(v)) return undefined;
    city = v;
  }

  for (const k of ['street', 'house'] as const) {
    const v = j[k];
    if (typeof v !== 'string' || !v.trim() || v.length > MAX_FIELD || !noControl(v)) return undefined;
  }

  return {
    ...(region ? { region } : {}),
    ...(mode ? { mode } : {}),
    city,
    street: j.street as string,
    house: j.house as string,
  };
}

export async function runLookup(job: LookupJob, dtek: DtekTransport): Promise<LookupResult> {
  const region: LookupRegion = job.region ?? 'krem';
  const mode: LookupMode = job.mode ?? 'group';

  const page = await dtek.page();
  if (!looksLikeRealPage(page.status, page.bytes)) return { ok: false, reason: 'blocked' };

  const csrf = extractCsrf(page.html);
  if (!csrf) return { ok: false, reason: 'parse' };

  let cityName: string;
  let streetName: string;

  if (region === 'kem') {
    const streetList = extractStreetsList(page.html);
    if (!streetList) return { ok: false, reason: 'parse' };
    const street = findStreet(streetList, job.street);
    if (street.kind === 'none') return { ok: false, reason: 'street_not_found' };
    if (street.kind === 'ambiguous') {
      return { ok: false, reason: 'street_ambiguous', candidates: street.candidates };
    }
    cityName = 'м. Київ';
    streetName = street.value;
  } else {
    const streets = extractStreetsMap(page.html);
    if (!streets) return { ok: false, reason: 'parse' };

    const city = findCity(streets, job.city);
    if (city.kind === 'none') return { ok: false, reason: 'city_not_found' };
    if (city.kind === 'ambiguous') {
      return { ok: false, reason: 'city_ambiguous', candidates: city.candidates };
    }

    const street = findStreet(streets[city.value] ?? [], job.street);
    if (street.kind === 'none') return { ok: false, reason: 'street_not_found' };
    if (street.kind === 'ambiguous') {
      return { ok: false, reason: 'street_ambiguous', candidates: street.candidates };
    }
    cityName = city.value;
    streetName = street.value;
  }

  const answer = await dtek.homes(csrf, cityName, streetName);
  if (answer.status !== 200) {
    return { ok: false, reason: answer.status === 403 || answer.bytes < 20 ? 'blocked' : 'parse' };
  }
  const houses = housesOf(answer.json);
  if (!houses) return { ok: false, reason: 'parse' };

  const entries = findHouseEntries(houses, job.house);
  if (entries.length === 0) return { ok: false, reason: 'house_not_found' };

  const outage = extractOutageInfo(entries, updateTimestampOf(answer.json));
  const r = resolveHouse(houses, job.house, region);

  if (mode === 'outage') {
    return { ok: true, ...(r.ok ? { group: r.group } : {}), outage };
  }
  if (!r.ok) return { ok: false, reason: r.reason };
  return {
    ok: true,
    group: r.group,
    ...(outage.active || outage.updatedAt ? { outage } : {}),
  };
}
