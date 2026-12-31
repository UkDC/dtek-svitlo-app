import {
  GroupSchedule,
  RegionId,
  YasnoGroupEntry,
  formatKyivUpdatedAt,
  getKyivTimeContext,
  kyivDateKeyFromTimestamp,
  normalizeGroupCode,
  parseDtekFactDay,
  parseUpdatedAtToMs,
  parseYasnoKyivBundle,
  rolloverGroupSchedule,
  sortGroupCodes,
} from './scheduleNormalizer';
import {
  KYIV_OBLAST_SETTLEMENTS,
  KYIV_STREETS_FALLBACK,
  OBLAST_STREETS_FALLBACK,
} from './addressCatalog';

export const MRKAKTUZ_KREM_URL =
  'https://raw.githubusercontent.com/mrkaktuz/outages-data/data/dtek-krem.json';
export const MRKAKTUZ_KEM_URL =
  'https://raw.githubusercontent.com/mrkaktuz/outages-data/data/dtek-kem.json';
export const OUTAGE_DATA_UA_KREM_URL =
  'https://raw.githubusercontent.com/Baskerville42/outage-data-ua/main/data/kyiv-region.json';

/**
 * The bot refreshes `state/combined-schedules.json` on `main` every few minutes, but the copy that ships
 * with the Pages build is frozen at the last deploy (sync commits are `[skip ci]`). Only the `main` copy
 * is fresh enough to be trusted for the «emergency» flag.
 */
const SNAPSHOT_MAIN_URL =
  'https://raw.githubusercontent.com/UkDC/dtek-svitlo-app/main/state/combined-schedules.json';

const CACHE_KEY_SCHEDULES = 'svitlo_cached_schedules_v1';

/**
 * YASNO's emergency flag lives only in the server snapshot (the live mirror does not carry it), so it is
 * copied from the snapshot onto the freshly parsed schedule — but ONLY from a fresh snapshot: a stale one
 * would keep «Екстрені відключення» on screen long after they were lifted.
 */
export function carryEmergencyFlag(
  snapshotGroup: GroupSchedule | undefined,
  fresh: GroupSchedule,
  snapshotIsFresh: boolean
): GroupSchedule {
  if (snapshotIsFresh && snapshotGroup?.today?.status === 'EmergencyShutdowns') {
    fresh.today.status = 'EmergencyShutdowns';
  }
  return fresh;
}

export interface RegionSchedulesBundle {
  kem: Record<string, GroupSchedule>;
  krem: Record<string, GroupSchedule>;
  kemGroups: string[];
  kremGroups: string[];
  fetchedAt: string;
  sourceLabel: string;
  fromCache?: boolean;
}

export interface OutageDataUaJson {
  regionId?: string;
  lastUpdated?: string;
  attention?: {
    text?: string | null;
  };
  lastUpdateStatus?: {
    ok?: boolean;
    status?: string;
    code?: number;
    message?: string | null;
    at?: string;
  };
  fact?: {
    data?: Record<string, Record<string, Record<string, string>>>;
    update?: string;
    today?: number;
  };
}

export interface MrKaktuzJson {
  updatedAt?: string;
  status?: {
    ok?: boolean;
    code?: string;
    message?: string | null;
    sourceUpdatedAt?: string | null;
  };
  raw?: {
    fact?: OutageDataUaJson['fact'];
  };
}

export function isOutageMirrorHealthy(raw: OutageDataUaJson | null | undefined): boolean {
  return Boolean(raw?.fact?.data) && raw?.lastUpdateStatus?.ok !== false;
}

export function isMrKaktuzHealthy(raw: MrKaktuzJson | null | undefined): boolean {
  return Boolean(raw?.raw?.fact?.data) && raw?.status?.ok === true;
}

export function parseMrKaktuzBundle(
  raw: MrKaktuzJson | null | undefined,
  region: RegionId,
  sourceName: string
): Record<string, GroupSchedule> {
  if (!raw?.raw?.fact?.data) return {};
  const adapted: OutageDataUaJson = {
    lastUpdated: raw.updatedAt,
    lastUpdateStatus: { ok: raw.status?.ok === true },
    fact: {
      ...raw.raw.fact,
      update: raw.raw.fact.update || raw.status?.sourceUpdatedAt || undefined,
    },
  };
  return parseOutageDataUaBundle(adapted, region, sourceName);
}

export function parseOutageDataUaBundle(
  raw: OutageDataUaJson,
  region: RegionId,
  sourceName: string
): Record<string, GroupSchedule> {
  const result: Record<string, GroupSchedule> = {};
  const factData = raw?.fact?.data;
  if (!factData) return result;

  const { todayDateKey, tomorrowDateKey } = getKyivTimeContext();

  // Days are keyed by their real Kyiv calendar date, NOT by order: a mirror that still carries
  // yesterday's key (or has no entry for today yet) must never be shown as "today".
  const dayByDateKey = new Map<string, { ts: number; groups: Record<string, Record<string, string>> }>();
  for (const k of Object.keys(factData)) {
    const ts = parseInt(k, 10);
    if (isNaN(ts)) continue;
    dayByDateKey.set(kyivDateKeyFromTimestamp(ts), { ts, groups: factData[k] || {} });
  }

  const todayEntry = dayByDateKey.get(todayDateKey);
  const tomorrowEntry = dayByDateKey.get(tomorrowDateKey);
  if (!todayEntry && !tomorrowEntry) return result;

  const todayTs = todayEntry?.ts ?? 0;
  const tomorrowTs = tomorrowEntry?.ts ?? 0;
  const todayGroups = todayEntry?.groups ?? {};
  const tomorrowGroups = tomorrowEntry?.groups ?? {};

  const allRawGroupKeys = new Set([
    ...Object.keys(todayGroups),
    ...Object.keys(tomorrowGroups),
  ]);

  const updatedAt = formatKyivUpdatedAt(raw.fact?.update || raw.lastUpdated || new Date());
  const attentionText =
    typeof raw.attention?.text === 'string' && raw.attention.text.trim()
      ? raw.attention.text.trim()
      : undefined;
  const sourceStale = raw.lastUpdateStatus?.ok === false;

  for (const rawGroupKey of allRawGroupKeys) {
    const displayGroup = normalizeGroupCode(rawGroupKey);
    if (!displayGroup) continue;

    const todayHourMap = todayGroups[rawGroupKey];
    const tomorrowHourMap = tomorrowGroups[rawGroupKey];

    const todaySchedule = parseDtekFactDay(
      todayHourMap,
      todayTs,
      todayDateKey,
      updatedAt
    );

    const tomorrowSchedule = parseDtekFactDay(
      tomorrowHourMap,
      tomorrowTs,
      tomorrowDateKey,
      updatedAt
    );

    result[displayGroup] = {
      groupKey: rawGroupKey,
      displayGroup,
      region,
      today: todaySchedule,
      tomorrow: tomorrowSchedule,
      source: sourceName,
      updatedAt,
      ...(attentionText ? { emergencyNote: attentionText } : {}),
      ...(sourceStale ? { sourceStale: true } : {}),
    };
  }

  return result;
}

/**
 * Re-labels every group of a bundle against the current Kyiv date (see rolloverGroupSchedule).
 */
export function rolloverBundle(bundle: RegionSchedulesBundle): RegionSchedulesBundle {
  const { todayDateKey, tomorrowDateKey } = getKyivTimeContext();
  const roll = (m: Record<string, GroupSchedule>) => {
    const out: Record<string, GroupSchedule> = {};
    for (const [grp, sched] of Object.entries(m || {})) {
      out[grp] = rolloverGroupSchedule(sched, todayDateKey, tomorrowDateKey);
    }
    return out;
  };
  return { ...bundle, kem: roll(bundle.kem), krem: roll(bundle.krem) };
}

export function loadCachedSchedules(): RegionSchedulesBundle | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY_SCHEDULES);
    if (!raw) return null;
    return rolloverBundle(JSON.parse(raw) as RegionSchedulesBundle);
  } catch {
    return null;
  }
}

export function saveCachedSchedules(bundle: RegionSchedulesBundle): void {
  try {
    localStorage.setItem(CACHE_KEY_SCHEDULES, JSON.stringify(bundle));
  } catch {
    // Ignore storage quota errors
  }
}

async function fetchJsonSafe<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = 8000
): Promise<T | null> {
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchAllSchedules(
  forceRefresh = false
): Promise<RegionSchedulesBundle> {
  const isLocalDev =
    Boolean((import.meta as any).env?.DEV) ||
    (typeof window !== 'undefined' &&
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'));

  if (isLocalDev) {
    try {
      const apiRes = await fetch(
        `./api/schedules${forceRefresh ? '?refresh=1' : ''}`,
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        }
      );
      if (apiRes.ok) {
        const contentType = apiRes.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const bundle = (await apiRes.json()) as RegionSchedulesBundle;
          if (bundle && bundle.kem && bundle.krem) {
            saveCachedSchedules(bundle);
            return bundle;
          }
        }
      }
    } catch {
      // Fallback to direct CORS-friendly cloud sources
    }
  }

  const cacheBust = forceRefresh ? `?t=${Date.now()}` : `?t=${Math.floor(Date.now() / 60000)}`;
  // NOTE: do NOT add a `Cache-Control` request header here. It is not CORS-safelisted, so the browser
  // sends a preflight that raw.githubusercontent.com rejects and the "live" fetch fails silently
  // (the app then falls back to the stale repo snapshot). `cache: 'no-store'` + the `?t=` query is enough.
  const fetchOpts: RequestInit = forceRefresh ? { cache: 'no-store' } : { cache: 'default' };

  const [yasnoRaw, mainSnapRaw, mrkKremJson] = await Promise.all([
    // Do NOT append ?t= to /kyiv-schedules so Cloudflare Edge cache (60s) is shared across clients.
    fetchJsonSafe<Record<string, YasnoGroupEntry>>(`${ADDRESS_API_URL}/kyiv-schedules`, {
      cache: forceRefresh ? 'no-cache' : 'default',
    }),
    fetchJsonSafe<RegionSchedulesBundle>(`${SNAPSHOT_MAIN_URL}${cacheBust}`, fetchOpts),
    fetchJsonSafe<MrKaktuzJson>(`${MRKAKTUZ_KREM_URL}${cacheBust}`, fetchOpts),
  ]);

  let kem: Record<string, GroupSchedule> = {};
  let krem: Record<string, GroupSchedule> = {};
  const sourceParts: string[] = [];

  const validSnap = (snap: RegionSchedulesBundle | null): RegionSchedulesBundle | null =>
    snap && (snap.kem || snap.krem) ? snap : null;

  const mainSnap = validSnap(mainSnapRaw);
  const snapshotIsFresh = mainSnap !== null;
  // The Pages copy is requested only when `main` is unreachable (saves a few hundred KB per refresh).
  const repoSnap =
    mainSnap ??
    validSnap(
      await fetchJsonSafe<RegionSchedulesBundle>(
        `./state/combined-schedules.json${cacheBust}`,
        fetchOpts
      )
    );

  if (repoSnap) {
    const rolled = rolloverBundle({
      ...repoSnap,
      kem: repoSnap.kem || {},
      krem: repoSnap.krem || {},
    });
    kem = { ...rolled.kem };
    krem = { ...rolled.krem };
    if (repoSnap.sourceLabel) sourceParts.push(repoSnap.sourceLabel);
  }

  // Kyiv: direct YASNO API v2 via Cloudflare Worker is canonical primary.
  const yasnoGroups = new Set<string>();
  if (yasnoRaw) {
    const parsedYasno = parseYasnoKyivBundle(yasnoRaw, 'YASNO API v2');
    if (Object.keys(parsedYasno).length > 0) {
      for (const [grp, sched] of Object.entries(parsedYasno)) {
        kem[grp] = sched;
        yasnoGroups.add(grp);
      }
      sourceParts.push('YASNO API v2');
    }
  }

  // Kyiv fallback: fetch MrKaktuz dtek-kem.json lazily only when direct YASNO failed and
  // we don't already have a fresh YASNO snapshot from `main` (saves ~395 KB per refresh).
  const hasFreshYasnoSnap =
    snapshotIsFresh &&
    Object.values(kem).some((g) => Boolean(g.source?.includes('YASNO')));
  if (yasnoGroups.size === 0 && !hasFreshYasnoSnap) {
    const mrkKemJson = await fetchJsonSafe<MrKaktuzJson>(
      `${MRKAKTUZ_KEM_URL}${cacheBust}`,
      fetchOpts
    );
    if (mrkKemJson) {
      const parsedKem = parseMrKaktuzBundle(
        mrkKemJson,
        'kem',
        'ДТЭК Киев (MrKaktuz)'
      );
      const kemMirrorHealthy = isMrKaktuzHealthy(mrkKemJson);
      if (Object.keys(parsedKem).length > 0) {
        let usedMirror = false;
        for (const [grp, sched] of Object.entries(parsedKem)) {
          const existing = kem[grp];
          if (snapshotIsFresh && existing && !kemMirrorHealthy) {
            continue;
          }
          const merged = carryEmergencyFlag(existing, sched, snapshotIsFresh);
          if (
            snapshotIsFresh &&
            existing?.tomorrow?.status === 'ScheduleApplies' &&
            merged.tomorrow.status === 'WaitingForSchedule'
          ) {
            merged.tomorrow = existing.tomorrow;
          }
          kem[grp] = merged;
          usedMirror = true;
        }
        if (usedMirror) {
          sourceParts.push('ДТЭК Киев (MrKaktuz)');
        }
      }
    }
  }

  // Oblast: `main` snapshot carries direct DTEK KREM (with emergencyNote); MrKaktuz serves as
  // live client fallback and overrides `main` only when strictly newer (same DTEK fact.update clock).
  if (mrkKremJson) {
    const parsedKrem = parseMrKaktuzBundle(
      mrkKremJson,
      'krem',
      'ДТЭК Киевская обл. (MrKaktuz)'
    );
    const regionHealthy = isMrKaktuzHealthy(mrkKremJson);
    if (Object.keys(parsedKrem).length > 0) {
      let usedMrk = false;
      for (const [grp, sched] of Object.entries(parsedKrem)) {
        const existing = krem[grp];
        if (!existing) {
          krem[grp] = sched;
          usedMrk = true;
          continue;
        }
        if (!regionHealthy) {
          continue;
        }
        if (!snapshotIsFresh) {
          krem[grp] = sched;
          usedMrk = true;
          continue;
        }
        const mkMs = parseUpdatedAtToMs(sched.updatedAt);
        const exMs = parseUpdatedAtToMs(existing.updatedAt);
        const waitingToApplies =
          existing.today.status === 'WaitingForSchedule' &&
          sched.today.status === 'ScheduleApplies';
        const isStrictlyNewer =
          mkMs !== null && (exMs === null || mkMs > exMs);
        if (waitingToApplies || isStrictlyNewer) {
          const merged: GroupSchedule = {
            ...sched,
            ...(existing.emergencyNote && !sched.emergencyNote
              ? { emergencyNote: existing.emergencyNote }
              : {}),
          };
          if (
            existing.tomorrow.status === 'ScheduleApplies' &&
            merged.tomorrow.status === 'WaitingForSchedule'
          ) {
            merged.tomorrow = existing.tomorrow;
          }
          krem[grp] = merged;
          usedMrk = true;
        }
      }
      if (usedMrk) {
        sourceParts.push('ДТЭК Область (MrKaktuz)');
      }
    }
  }

  // Oblast lazy fallback: Baskerville42/outage-data-ua when neither main snapshot nor MrKaktuz
  // provided an active today schedule (e.g. both direct DTEK KREM and MrKaktuz are WAF-blocked).
  const hasActiveKremToday = Object.values(krem).some(
    (g) => g.today.status === 'ScheduleApplies' || g.today.status === 'EmergencyShutdowns'
  );
  if (!hasActiveKremToday) {
    const odKremJson = await fetchJsonSafe<OutageDataUaJson>(
      `${OUTAGE_DATA_UA_KREM_URL}${cacheBust}`,
      fetchOpts
    );
    if (odKremJson && isOutageMirrorHealthy(odKremJson)) {
      const parsedOd = parseOutageDataUaBundle(
        odKremJson,
        'krem',
        'ДТЭК Киевская обл. (Outage-Data-UA)'
      );
      if (Object.keys(parsedOd).length > 0) {
        let usedOd = false;
        for (const [grp, sched] of Object.entries(parsedOd)) {
          const existing = krem[grp];
          if (!existing || !snapshotIsFresh) {
            krem[grp] = sched;
            usedOd = true;
            continue;
          }
          const waitingToApplies =
            existing.today.status === 'WaitingForSchedule' &&
            sched.today.status === 'ScheduleApplies';
          const odMs = parseUpdatedAtToMs(sched.updatedAt);
          const exMs = parseUpdatedAtToMs(existing.updatedAt);
          const isStrictlyNewer = odMs !== null && (exMs === null || odMs > exMs);
          if (waitingToApplies || isStrictlyNewer) {
            const merged: GroupSchedule = {
              ...sched,
              ...(existing.emergencyNote && !sched.emergencyNote
                ? { emergencyNote: existing.emergencyNote }
                : {}),
            };
            if (
              existing.tomorrow.status === 'ScheduleApplies' &&
              merged.tomorrow.status === 'WaitingForSchedule'
            ) {
              merged.tomorrow = existing.tomorrow;
            }
            krem[grp] = merged;
            usedOd = true;
          }
        }
        if (usedOd) {
          sourceParts.push('ДТЭК Область (Outage-Data-UA)');
        }
      }
    }
  }

  const kemGroups = sortGroupCodes(
    Object.keys(kem).length > 0
      ? Object.keys(kem)
      : ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2']
  );
  const kremGroups = sortGroupCodes(
    Object.keys(krem).length > 0
      ? Object.keys(krem)
      : ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2']
  );

  const bundle: RegionSchedulesBundle = {
    kem,
    krem,
    kemGroups,
    kremGroups,
    fetchedAt: new Date().toISOString(),
    sourceLabel:
      sourceParts.length > 0
        ? Array.from(new Set(sourceParts)).join(' • ')
        : 'Оперативное зеркало ДТЭК',
  };

  if (Object.keys(kem).length > 0 || Object.keys(krem).length > 0) {
    saveCachedSchedules(bundle);
    return bundle;
  }

  const cached = loadCachedSchedules();
  if (cached) return { ...cached, fromCache: true };

  return bundle;
}

export interface StreetSearchItem {
  id?: number;
  name: string;
}

export interface HouseLookupResult {
  house: string;
  group?: string;
  /** YASNO house id (Kyiv only); lets us resolve the group for exactly this house */
  id?: number;
}

/**
 * Read-only proxy to the YASNO address API (Kyiv city only). YASNO sends no CORS headers, so the
 * browser cannot call it directly (docs/ARCHITECTURE.md §2). Source: cloudflare/address/.
 */
export const ADDRESS_API_URL: string =
  (import.meta as any).env?.VITE_ADDRESS_API_URL ||
  'https://svitlo-address.svitlo-b79d27.workers.dev';

const proxyCache = new Map<string, Promise<any>>();
function proxyGet<T = any>(pathAndQuery: string): Promise<T | null> {
  let p = proxyCache.get(pathAndQuery);
  if (!p) {
    p = fetch(`${ADDRESS_API_URL}${pathAndQuery}`, { signal: AbortSignal.timeout(6000) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    proxyCache.set(pathAndQuery, p);
    // never cache failures: a flaky network must not stick for the whole session
    p.then((v) => {
      if (v === null) proxyCache.delete(pathAndQuery);
    });
  }
  return p;
}

const stripStreetPrefix = (name: string) =>
  name.replace(/^(вул\.|просп\.|пров\.|бул\.|пл\.|узв\.|шосе|наб\.|пр-т)\s*/i, '').trim();

/**
 * Resolve the CURRENT YASNO street id by name. YASNO renumbers its internal ids from time to time,
 * so the id stored in kyiv-streets.json is only a hint: it is used only if YASNO still returns it
 * for this street name. A stale id would silently point to a different street.
 */
async function resolveYasnoStreetId(
  street: string,
  hintId?: number
): Promise<number | 'service' | undefined> {
  const clean = stripStreetPrefix(street);
  const tokens = normalizeSearchTokens(clean).filter((t) => t.length >= 2);
  if (tokens.length === 0) return undefined;
  const longest = [...tokens].sort((a, b) => b.length - a.length)[0];
  // YASNO lists names capitalised ("Хрещатик"); do not rely on its search being case-insensitive.
  const probe = longest.charAt(0).toUpperCase() + longest.slice(1);
  const list: Array<{ id: number; value: string }> | null = await proxyGet(
    `/streets?query=${encodeURIComponent(probe)}`
  );
  if (!list) return 'service';
  const candidates = list.filter((c) => matchesTokens(c.value, street));
  if (hintId !== undefined && candidates.some((c) => c.id === hintId)) return hintId;
  if (candidates.length === 1) return candidates[0].id;
  const exact = candidates.filter(
    (c) => stripStreetPrefix(c.value).toLowerCase() === clean.toLowerCase()
  );
  if (exact.length === 1) return exact[0].id;
  return undefined; // ambiguous -> do NOT guess
}

export type LookupFailure = 'service' | 'street' | 'house' | 'group';

const LATIN_TO_CYR: Record<string, string> = {
  a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', i: 'і', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х',
};

/** Compare house numbers tolerantly: case, spaces, backslash vs "/", Latin lookalike letters. */
export function normalizeHouseNumber(value: string): string {
  return value
    .toLowerCase()
    .replace(/^(буд\.?|б\.)\s*/, '')
    .replace(/[\\|]/g, '/')
    .replace(/\s+/g, '')
    .replace(/[abcehikmoptx]/g, (ch) => LATIN_TO_CYR[ch] ?? ch);
}

/** Real group for a Kyiv house via YASNO. Never invents a group. */
async function lookupKyivHouseViaProxy(
  street: string,
  streetId: number | undefined,
  houseQuery: string
): Promise<{
  houses: HouseLookupResult[];
  detectedGroup?: string;
  failure?: LookupFailure;
} | null> {
  const sid = await resolveYasnoStreetId(street, streetId);
  if (sid === 'service') return null;
  if (!sid) return { houses: [], failure: 'street' };
  const fetchHouses = (q: string) =>
    proxyGet<Array<{ id: number; value: string }>>(
      `/houses?streetId=${sid}&query=${encodeURIComponent(q || '1')}`
    );
  let list = await fetchHouses(houseQuery);
  if (!list) return null;

  const wanted = normalizeHouseNumber(houseQuery);
  const findExact = (l: Array<{ id: number; value: string }>) =>
    l.filter((h) => normalizeHouseNumber(h.value) === wanted);
  let exact = wanted ? findExact(list) : [];

  // "17/3" may be stored differently by YASNO: also ask for the base number and match tolerantly.
  const base = houseQuery.trim().match(/^\d+/)?.[0];
  if (wanted && exact.length === 0 && base && base !== houseQuery.trim()) {
    const extra = await fetchHouses(base);
    if (extra) {
      const seen = new Set(list.map((h) => h.id));
      list = [...extra.filter((h) => !seen.has(h.id)), ...list];
      exact = findExact(list);
    }
  }

  const houses: HouseLookupResult[] = list.map((h) => ({ house: h.value, id: h.id }));
  if (!wanted) return { houses };
  // several different YASNO entries for one input -> ambiguous, do NOT guess
  if (exact.length !== 1) {
    return { houses, failure: exact.length === 0 ? 'house' : 'group' };
  }
  const g: { group?: number; subgroup?: number } | null = await proxyGet(
    `/group?streetId=${sid}&houseId=${exact[0].id}`
  );
  if (g?.group) return { houses, detectedGroup: `${g.group}.${g.subgroup || 1}` };
  return { houses, failure: 'group' };
}

// In-memory caches of full Kyiv streets (~3,406), Kyiv Oblast settlements & official DTEK streets map
let cachedKyivStreets: StreetSearchItem[] | null = null;
let cachedOblastSettlements: string[] | null = null;
let cachedOblastStreetsByExact: Map<string, string[]> | null = null;
let cachedOblastStreetsByClean: Map<string, string[]> | null = null;

/** Resets in-memory oblast streets cache (used in tests). */
export function resetOblastStreetsCache(): void {
  cachedOblastStreetsByExact = null;
  cachedOblastStreetsByClean = null;
}

async function ensureOblastStreetsMapLoaded(): Promise<boolean> {
  if (cachedOblastStreetsByExact !== null) {
    return cachedOblastStreetsByExact.size > 0;
  }
  const byExact = new Map<string, string[]>();
  const byClean = new Map<string, string[]>();
  try {
    const res = await fetch('./state/oblast-streets.json');
    if (res.ok) {
      const data = (await res.json()) as Record<string, unknown>;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [city, streets] of Object.entries(data)) {
          if (!Array.isArray(streets)) continue;
          const cleanStreets = streets.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
          if (cleanStreets.length === 0) continue;
          byExact.set(city.trim().toLowerCase(), cleanStreets);
          const stripped = city.replace(/\s*\([^)]*\)\s*$/, '').trim();
          const cleanKey = cleanSettlementNameForSort(stripped);
          if (cleanKey && !byClean.has(cleanKey)) {
            byClean.set(cleanKey, cleanStreets);
          }
        }
      }
    }
  } catch {
    // ignore -> fallback to OBLAST_STREETS_FALLBACK + Nominatim
  }
  cachedOblastStreetsByExact = byExact;
  cachedOblastStreetsByClean = byClean;
  return byExact.size > 0;
}

export function cleanSettlementNameForSort(name: string): string {
  return name
    .toLowerCase()
    .replace(/^(с\.|м\.|смт)\s+/i, '')
    .replace(/['’ʼ"()]/g, '')
    .trim();
}

export function cleanStreetNameForSort(name: string): string {
  return name
    .toLowerCase()
    .replace(/^(вул\.|пров\.|просп\.|бул\.|площа|набережна|алея|узвіз|тупик|шосе|проїзд)\s+/i, '')
    .replace(/['’ʼ"()]/g, '')
    .trim();
}

export function compareStreetsAlphabetically(aName: string, bName: string): number {
  const ca = cleanStreetNameForSort(aName);
  const cb = cleanStreetNameForSort(bName);
  const cyrA = /^[а-яіїєґ]/i.test(ca);
  const cyrB = /^[а-яіїєґ]/i.test(cb);
  if (cyrA !== cyrB) return cyrA ? -1 : 1;
  return ca.localeCompare(cb, 'uk');
}

async function ensureKyivStreetsLoaded(): Promise<StreetSearchItem[]> {
  if (cachedKyivStreets && cachedKyivStreets.length > 50) {
    return cachedKyivStreets;
  }
  const byName = new Map<string, StreetSearchItem>();
  try {
    const res = await fetch('./state/kyiv-streets.json');
    if (res.ok) {
      const list = (await res.json()) as StreetSearchItem[];
      if (Array.isArray(list)) {
        for (const item of list) {
          const key = item.name.toLowerCase();
          byName.set(key, item);
        }
      }
    }
  } catch {
    // ignore
  }

  for (const s of KYIV_STREETS_FALLBACK) {
    const key = s.name.toLowerCase();
    const existing = byName.get(key);
    if (!existing || (!existing.id && s.id)) {
      byName.set(key, { id: s.id, name: s.name });
    }
  }

  const all = Array.from(byName.values());
  all.sort((a, b) => compareStreetsAlphabetically(a.name, b.name));
  cachedKyivStreets = all;
  return cachedKyivStreets;
}

async function ensureOblastSettlementsLoaded(): Promise<string[]> {
  if (cachedOblastSettlements && cachedOblastSettlements.length > 50) {
    return cachedOblastSettlements;
  }
  const seen = new Set<string>();
  const combined: string[] = [];
  try {
    const res = await fetch('./state/oblast-settlements.json');
    if (res.ok) {
      const list = (await res.json()) as string[];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!seen.has(item)) {
            seen.add(item);
            combined.push(item);
          }
        }
      }
    }
  } catch {
    // ignore
  }

  for (const item of KYIV_OBLAST_SETTLEMENTS) {
    if (!seen.has(item)) {
      seen.add(item);
      combined.push(item);
    }
  }

  combined.sort((a, b) =>
    cleanSettlementNameForSort(a).localeCompare(cleanSettlementNameForSort(b), 'uk')
  );
  cachedOblastSettlements = combined;
  return combined;
}

/**
 * Normalizes query for Ukrainian/Russian fuzzy matching (e.g. "и" -> "і", strips "вул.", etc.)
 */
function normalizeSearchTokens(input: string): string[] {
  const cleaned = input
    .toLowerCase()
    .replace(
      /^(вул\.|вулиця|ул\.|улица|просп\.|проспект|пров\.|провулок|бул\.|бульвар|с\.|село|м\.|місто|смт)\s+/i,
      ''
    )
    .replace(/['’ʼ"]/g, '')
    .trim();
  if (!cleaned) return [];
  return cleaned.split(/\s+/).filter(Boolean);
}

function matchesTokens(target: string, rawQuery: string): boolean {
  const tLower = target.toLowerCase().replace(/['’ʼ"]/g, '');
  const qLower = rawQuery.trim().toLowerCase().replace(/['’ʼ"]/g, '');
  if (!qLower) return true;
  if (tLower.includes(qLower)) return true;

  const tokens = normalizeSearchTokens(rawQuery);
  if (tokens.length === 0) return true;

  return tokens.every((tok) => {
    if (tLower.includes(tok)) return true;
    const ukVariant = tok
      .replace(/и/g, 'і')
      .replace(/е/g, 'є')
      .replace(/ъ/g, '')
      .replace(/ы/g, 'и');
    return tLower.includes(ukVariant);
  });
}

function formatOsmRoadName(raw: string): string {
  const s = raw.trim();
  if (/ вулиця$/i.test(s)) return 'вул. ' + s.replace(/ вулиця$/i, '').trim();
  if (/^вулиця /i.test(s)) return 'вул. ' + s.replace(/^вулиця /i, '').trim();
  if (/ провулок$/i.test(s)) return 'пров. ' + s.replace(/ провулок$/i, '').trim();
  if (/^провулок /i.test(s)) return 'пров. ' + s.replace(/^провулок /i, '').trim();
  if (/ проспект$/i.test(s)) return 'просп. ' + s.replace(/ проспект$/i, '').trim();
  if (/^проспект /i.test(s)) return 'просп. ' + s.replace(/^проспект /i, '').trim();
  if (/ бульвар$/i.test(s)) return 'бул. ' + s.replace(/ бульвар$/i, '').trim();
  if (/^бульвар /i.test(s)) return 'бул. ' + s.replace(/^бульвар /i, '').trim();
  return s;
}

/**
 * Searches settlements for Kyiv Oblast (`krem`) across all 1,038+ settlements + live Nominatim CORS API
 */
export async function searchSettlements(
  region: RegionId,
  query: string
): Promise<string[]> {
  if (region === 'kem') return ['м. Київ'];

  const allLocal = await ensureOblastSettlementsLoaded();
  const q = query.trim();

  if (!q) {
    return allLocal.slice(0, 30);
  }

  const localMatches = allLocal.filter((s) => matchesTokens(s, q));

  // Prioritize settlements whose name starts with the query token, then alphabetical
  const tokens = normalizeSearchTokens(q);
  const firstTok = tokens[0] || q.toLowerCase();
  localMatches.sort((a, b) => {
    const aClean = cleanSettlementNameForSort(a);
    const bClean = cleanSettlementNameForSort(b);
    const aStarts = aClean.startsWith(firstTok) ? 0 : 1;
    const bStarts = bClean.startsWith(firstTok) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return aClean.localeCompare(bClean, 'uk');
  });

  const topMatches = localMatches.slice(0, 30);

  // If user typed 2+ chars, also query Nominatim (CORS: *) for exact district details if needed
  if (q.length >= 2 && topMatches.length < 6) {
    try {
      const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&accept-language=uk&countrycodes=ua&addressdetails=1&limit=10&q=${encodeURIComponent(
        `${q}, Київська область`
      )}`;
      const res = await fetch(nomUrl, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const items = (await res.json()) as any[];
        for (const it of items) {
          const name =
            it.address?.village ||
            it.address?.town ||
            it.address?.city ||
            it.address?.hamlet ||
            it.name;
          const district = it.address?.county || it.address?.district || '';
          if (name) {
            const prefix = it.address?.city
              ? 'м. '
              : it.address?.town
              ? 'смт '
              : 'с. ';
            const label = district
              ? `${prefix}${name} (${district})`
              : `${prefix}${name}`;
            if (!topMatches.includes(label)) {
              topMatches.push(label);
            }
          }
        }
      }
    } catch {
      // ignore network error
    }
  }

  return topMatches.slice(0, 20);
}

/**
 * Looks up official DTEK KREM streets for a Kyiv Oblast settlement from the static catalog
 * (`./state/oblast-streets.json`), falling back to common street names when unavailable.
 */
async function ensureVillageStreetsLoaded(rawCity: string, cleanCity: string): Promise<string[]> {
  if (!cleanCity) return OBLAST_STREETS_FALLBACK;

  await ensureOblastStreetsMapLoaded();
  if (cachedOblastStreetsByExact && cachedOblastStreetsByClean) {
    const exactHit = cachedOblastStreetsByExact.get(rawCity.trim().toLowerCase());
    if (exactHit && exactHit.length > 0) return exactHit;

    const cleanKey = cleanSettlementNameForSort(cleanCity);
    const cleanHit = cachedOblastStreetsByClean.get(cleanKey);
    if (cleanHit && cleanHit.length > 0) return cleanHit;
  }

  return [...OBLAST_STREETS_FALLBACK].sort((a, b) =>
    compareStreetsAlphabetically(a, b)
  );
}

/**
 * Searches streets for Kyiv (`kem`, ~3,400 streets) or Kyiv Oblast (`krem`, official DTEK catalog + Nominatim fallback)
 */
export async function searchStreets(
  region: RegionId,
  city: string,
  query: string
): Promise<StreetSearchItem[]> {
  const q = query.trim();

  if (region === 'kem') {
    const allStreets = await ensureKyivStreetsLoaded();
    if (!q) {
      return allStreets.slice(0, 30);
    }

    const matched = allStreets.filter((s) => matchesTokens(s.name, q));

    // Prioritize streets that start with the query token, then alphabetical
    const tokens = normalizeSearchTokens(q);
    const firstTok = tokens[0] || q.toLowerCase();
    matched.sort((a, b) => {
      const aClean = cleanStreetNameForSort(a.name);
      const bClean = cleanStreetNameForSort(b.name);
      const aStarts = aClean.startsWith(firstTok) ? 0 : 1;
      const bStarts = bClean.startsWith(firstTok) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return compareStreetsAlphabetically(a.name, b.name);
    });

    if (matched.length > 0) {
      return matched.slice(0, 30);
    }

    // Live Nominatim fallback for newly renamed Kyiv streets
    try {
      const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&accept-language=uk&countrycodes=ua&addressdetails=1&limit=12&q=${encodeURIComponent(
        `${q}, Київ`
      )}`;
      const res = await fetch(nomUrl, { signal: AbortSignal.timeout(3500) });
      if (res.ok) {
        const data = (await res.json()) as any[];
        const seen = new Set<string>();
        const out: StreetSearchItem[] = [];
        for (const item of data) {
          const road = item.address?.road || item.name;
          if (road) {
            const formatted = formatOsmRoadName(road);
            if (!seen.has(formatted)) {
              seen.add(formatted);
              out.push({ name: formatted });
            }
          }
        }
        if (out.length > 0) {
          out.sort((a, b) => compareStreetsAlphabetically(a.name, b.name));
          return out;
        }
      }
    } catch {
      // ignore
    }

    return [];
  }

  // Kyiv Oblast (krem): search streets inside the chosen settlement (e.g. "с. Гатне")
  const cleanCity = city
    .replace(/^(м\.|с\.|смт)\s+/i, '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim();

  const villageStreets = await ensureVillageStreetsLoaded(city, cleanCity);
  const results: StreetSearchItem[] = [];
  const seenNames = new Set<string>();

  const addStreet = (rawName: string) => {
    const formatted = formatOsmRoadName(rawName);
    if (formatted && !seenNames.has(formatted.toLowerCase())) {
      if (!q || matchesTokens(formatted, q)) {
        seenNames.add(formatted.toLowerCase());
        results.push({ name: formatted });
      }
    }
  };

  for (const s of villageStreets) {
    addStreet(s);
  }

  // If user typed a specific street query and few local matches found, also check Nominatim
  if (q.length >= 2 && results.length < 5) {
    try {
      const searchQ = `${q}, ${cleanCity}, Київська область`;
      const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&accept-language=uk&countrycodes=ua&addressdetails=1&limit=15&q=${encodeURIComponent(
        searchQ
      )}`;
      const res = await fetch(nomUrl, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const items = (await res.json()) as any[];
        for (const item of items) {
          const road =
            item.address?.road ||
            (item.category === 'highway' ? item.name : '');
          if (road) addStreet(road);
        }
      }
    } catch {
      // ignore
    }
  }

  results.sort((a, b) => compareStreetsAlphabetically(a.name, b.name));

  return results.slice(0, 30);
}

/**
 * House number autocomplete + group lookup.
 *
 * The group is only returned when it comes from verified catalog data. It is NEVER guessed:
 * an earlier version derived a "group" from a hash of the address, which showed a made-up
 * schedule as fact. Without verified data `detectedGroup` is undefined and the user picks the
 * group manually (check it on dtek-kem.com.ua / dtek-krem.com.ua).
 */
export async function lookupHouseGroup(
  region: RegionId,
  city: string,
  street: string,
  streetId: number | undefined,
  houseQuery: string
): Promise<{
  houses: HouseLookupResult[];
  detectedGroup?: string;
  failure?: LookupFailure;
}> {
  const hClean = houseQuery.trim();
  let failure: LookupFailure | undefined;

  // 1. Check known YASNO street catalog first (instant, 0ms latency)
  if (region === 'kem' && street.trim()) {
    const foundStreet = KYIV_STREETS_FALLBACK.find(
      (s) =>
        (streetId && s.id === streetId) ||
        s.name.toLowerCase() === street.trim().toLowerCase() ||
        s.aliases?.some((a) => a.toLowerCase() === street.trim().toLowerCase()) ||
        (street.trim().length >= 5 && matchesTokens(s.name, street))
    );
    if (foundStreet?.houses) {
      let exactGroup =
        foundStreet.houses[hClean] ||
        foundStreet.houses[hClean.toUpperCase()] ||
        foundStreet.houses[hClean.toLowerCase()];

      // Also check composite house keys, e.g. "17" in "17/19"
      if (!exactGroup && hClean) {
        for (const [h, grp] of Object.entries(foundStreet.houses)) {
          const parts = h.split(/[\s/]+/);
          if (parts.includes(hClean)) {
            exactGroup = grp;
            break;
          }
        }
      }

      const rawHouses = Object.entries(foundStreet.houses)
        .filter(([h]) => {
          if (!hClean) return true;
          return h.toLowerCase().includes(hClean.toLowerCase());
        })
        .map(([house, group]) => ({ house, group }));

      // If user typed a house number not explicitly listed, add it
      if (hClean && !rawHouses.some((x) => x.house.toLowerCase() === hClean.toLowerCase())) {
        rawHouses.unshift({ house: hClean, group: exactGroup });
      }

      // Sort houses numerically
      rawHouses.sort((a, b) => {
        if (hClean) {
          const aExact = a.house.toLowerCase() === hClean.toLowerCase() ? 0 : 1;
          const bExact = b.house.toLowerCase() === hClean.toLowerCase() ? 0 : 1;
          if (aExact !== bExact) return aExact - bExact;
          const aStarts = a.house.toLowerCase().startsWith(hClean.toLowerCase()) ? 0 : 1;
          const bStarts = b.house.toLowerCase().startsWith(hClean.toLowerCase()) ? 0 : 1;
          if (aStarts !== bStarts) return aStarts - bStarts;
        }
        return a.house.localeCompare(b.house, undefined, {
          numeric: true,
          sensitivity: 'base',
        });
      });

      if (rawHouses.length > 0) {
        return { houses: rawHouses, detectedGroup: exactGroup };
      }
    }
  }

  // 2. Kyiv city: real lookup through the YASNO proxy (house list + group of the exact house)
  if (region === 'kem' && street.trim()) {
    const real = await lookupKyivHouseViaProxy(street, streetId, hClean);
    if (real && real.houses.length > 0) return real;
    // null: the service did not answer or the street could not be pinned down unambiguously
    failure = real?.failure ?? 'service';
  }

  // 3. Fallback: plain sequential house numbers (1..80), NO group (we never guess groups)
  const baseNumbers: string[] = [];
  for (let i = 1; i <= 80; i++) {
    baseNumbers.push(String(i));
  }

  const candidateNumbers: string[] = [];
  if (hClean) {
    candidateNumbers.push(
      hClean,
      `${hClean}А`,
      `${hClean}Б`,
      `${hClean}В`,
      `${hClean}/1`,
      `${hClean}/2`
    );
  }

  for (const n of baseNumbers) {
    if (!hClean || n.startsWith(hClean) || n === hClean) {
      if (!candidateNumbers.includes(n)) candidateNumbers.push(n);
    }
  }

  const houses: HouseLookupResult[] = candidateNumbers.slice(0, 80).map((h) => ({
    house: h,
  }));

  return { houses, detectedGroup: undefined, failure };
}

