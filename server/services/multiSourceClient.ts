import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  extractAttentionText,
  extractFact,
  looksLikeRealPage,
} from '../../scripts/dtek/lookupCore.ts';
import {
  GroupSchedule,
  RegionId,
  YasnoGroupEntry,
  getKyivTimeContext,
  parseYasnoKyivBundle,
  rolloverGroupSchedule,
  sortGroupCodes,
} from '../../src/services/scheduleNormalizer.ts';
import {
  MRKAKTUZ_KEM_URL,
  MRKAKTUZ_KREM_URL,
  MrKaktuzJson,
  OUTAGE_DATA_UA_KREM_URL,
  OutageDataUaJson,
  RegionSchedulesBundle,
  isMrKaktuzHealthy,
  isOutageMirrorHealthy,
  parseMrKaktuzBundle,
  parseOutageDataUaBundle,
} from '../../src/services/clientScheduleApi.ts';
import {
  KYIV_STREETS_FALLBACK,
  OBLAST_STREETS_FALLBACK,
} from '../../src/services/addressCatalog.ts';

const execFileAsync = promisify(execFile);

const DTEK_KREM_URL = 'https://www.dtek-krem.com.ua/ua/shutdowns';
const YASNO_BASE =
  'https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/25/dsos/902';

const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1';
const DTEK_CURL_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';

export interface DirectDtekKremPage {
  status: number;
  bytes: number;
  html: string;
}

export async function fetchDirectDtekKremPage(): Promise<DirectDtekKremPage> {
  try {
    const { stdout } = await execFileAsync(
      'curl',
      [
        '-sS',
        '--max-time',
        '8',
        '-A',
        DTEK_CURL_UA,
        '-H',
        'Accept: text/html,application/xhtml+xml',
        '-H',
        'Accept-Language: uk-UA,uk;q=0.9',
        '-w',
        '\n%{http_code}',
        DTEK_KREM_URL,
      ],
      { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
    );
    const splitIdx = stdout.lastIndexOf('\n');
    const html = splitIdx >= 0 ? stdout.slice(0, splitIdx) : '';
    const status = Number((splitIdx >= 0 ? stdout.slice(splitIdx + 1) : stdout).trim()) || 0;
    const bytes = Buffer.byteLength(html, 'utf8');
    return { status, bytes, html };
  } catch {
    return { status: 0, bytes: 0, html: '' };
  }
}

export function parseDirectDtekKremHtml(html: string): Record<string, GroupSchedule> {
  const fact = extractFact(html);
  if (!fact) return {};
  const attentionText = extractAttentionText(html);
  return parseOutageDataUaBundle(
    {
      fact,
      ...(attentionText ? { attention: { text: attentionText } } : {}),
      lastUpdateStatus: { ok: true, code: 200 },
    },
    'krem',
    'ДТЭК Киевская обл.'
  );
}

let cachedBundle: RegionSchedulesBundle | null = null;
let lastFetchTimestamp = 0;

/**
 * Fetches YASNO API v2 planned-outages for Kyiv (region 25, dso 902)
 */
export async function fetchYasnoKyivSchedules(): Promise<Record<string, GroupSchedule>> {
  try {
    const res = await fetch(`${YASNO_BASE}/planned-outages`, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return {};

    const raw = (await res.json()) as Record<string, YasnoGroupEntry>;
    return parseYasnoKyivBundle(raw, 'YASNO API v2');
  } catch {
    // Non-fatal: fallback to Outage-Data-UA mirror
    return {};
  }
}

/**
 * Protects a region from being wiped with `{}` on upstream timeout / midnight lag, and prevents
 * intraday regressions from `ScheduleApplies` back to `WaitingForSchedule` on the same date.
 */
export function stabilizeRegionSchedules(
  prevRegion: Record<string, GroupSchedule> | undefined,
  nextRegion: Record<string, GroupSchedule>,
  todayDateKey: string,
  tomorrowDateKey: string
): Record<string, GroupSchedule> {
  const rolledPrev: Record<string, GroupSchedule> = {};
  for (const [grp, sched] of Object.entries(prevRegion || {})) {
    if (sched) {
      rolledPrev[grp] = rolloverGroupSchedule(sched, todayDateKey, tomorrowDateKey);
    }
  }

  if (Object.keys(nextRegion).length === 0) {
    return rolledPrev;
  }

  const out: Record<string, GroupSchedule> = { ...rolledPrev };
  for (const [grp, nextSched] of Object.entries(nextRegion)) {
    const prevSched = rolledPrev[grp];
    if (!prevSched) {
      out[grp] = nextSched;
      continue;
    }

    const keepToday =
      prevSched.today.dateKey === nextSched.today.dateKey &&
      prevSched.today.status === 'ScheduleApplies' &&
      nextSched.today.status === 'WaitingForSchedule';
    const keepTomorrow =
      prevSched.tomorrow.dateKey === nextSched.tomorrow.dateKey &&
      prevSched.tomorrow.status === 'ScheduleApplies' &&
      nextSched.tomorrow.status === 'WaitingForSchedule';

    out[grp] = {
      ...nextSched,
      today: keepToday ? prevSched.today : nextSched.today,
      tomorrow: keepTomorrow ? prevSched.tomorrow : nextSched.tomorrow,
    };
  }
  return out;
}

function loadPreviousSnapshotBundle(): RegionSchedulesBundle | null {
  try {
    const file = path.resolve(process.cwd(), 'state', 'combined-schedules.json');
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as RegionSchedulesBundle;
    return parsed && (parsed.kem || parsed.krem) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Aggregates operational sources:
 * - Kyiv (`kem`): YASNO API v2 canonical primary, MrKaktuz `dtek-kem.json` fallback
 * - Oblast (`krem`): direct `dtek-krem.com.ua` (HTML `DisconSchedule.fact` + `.m-attention__text`) primary,
 *   MrKaktuz `dtek-krem.json` first fallback, Baskerville42 `outage-data-ua` (`kyiv-region.json`) second fallback
 * Saves the unified RegionSchedulesBundle to state/combined-schedules.json
 */
export async function fetchMultiSourceSchedules(
  forceRefresh = false,
  options?: {
    persist?: boolean;
    fetchDirectKrem?: () => Promise<DirectDtekKremPage>;
  }
): Promise<RegionSchedulesBundle> {
  const now = Date.now();
  if (!forceRefresh && cachedBundle && now - lastFetchTimestamp < 60_000) {
    return cachedBundle;
  }

  const prevBundle = loadPreviousSnapshotBundle();
  const directKremLoader = options?.fetchDirectKrem ?? fetchDirectDtekKremPage;

  const [yasnoKemMap, directKremPage] = await Promise.all([
    fetchYasnoKyivSchedules(),
    directKremLoader().catch((): DirectDtekKremPage => ({ status: 0, bytes: 0, html: '' })),
  ]);

  let kem: Record<string, GroupSchedule> = { ...yasnoKemMap };
  let krem: Record<string, GroupSchedule> = {};
  const activeSources: string[] = [];

  if (Object.keys(kem).length > 0) {
    activeSources.push('YASNO API v2');
  } else {
    // Kyiv fallback: MrKaktuz dtek-kem.json only when YASNO returned nothing
    try {
      const mkRes = await fetch(`${MRKAKTUZ_KEM_URL}?t=${now}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8000),
      });
      if (mkRes.ok) {
        const mk = (await mkRes.json()) as MrKaktuzJson;
        if (isMrKaktuzHealthy(mk)) {
          const parsedMk = parseMrKaktuzBundle(mk, 'kem', 'ДТЭК Киев (MrKaktuz)');
          if (Object.keys(parsedMk).length > 0) {
            kem = parsedMk;
            activeSources.push('MrKaktuz Киев');
          }
        }
      }
    } catch {
      // ignore -> stabilizeRegionSchedules preserves previous snapshot
    }
  }

  // Oblast primary: direct dtek-krem.com.ua/ua/shutdowns (DisconSchedule.fact + .m-attention__text)
  if (looksLikeRealPage(directKremPage.status, directKremPage.bytes)) {
    const parsedDirect = parseDirectDtekKremHtml(directKremPage.html);
    if (Object.keys(parsedDirect).length > 0) {
      krem = parsedDirect;
      activeSources.push('ДТЭК КРЕМ');
    }
  }

  // Oblast fallback: MrKaktuz dtek-krem.json when direct DTEK fetch is blocked or empty
  if (Object.keys(krem).length === 0) {
    try {
      const mkRes = await fetch(`${MRKAKTUZ_KREM_URL}?t=${now}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8000),
      });
      if (mkRes.ok) {
        const mk = (await mkRes.json()) as MrKaktuzJson;
        if (isMrKaktuzHealthy(mk)) {
          const parsedMk = parseMrKaktuzBundle(mk, 'krem', 'ДТЭК Киевская обл. (MrKaktuz)');
          if (Object.keys(parsedMk).length > 0) {
            krem = parsedMk;
            activeSources.push('MrKaktuz Область');
          }
        }
      }
    } catch {
      // ignore -> stabilizeRegionSchedules preserves previous snapshot
    }
  }

  // Oblast fallback 2: Baskerville42 outage-data-ua when both direct DTEK KREM and MrKaktuz are blocked
  if (Object.keys(krem).length === 0) {
    try {
      const odRes = await fetch(`${OUTAGE_DATA_UA_KREM_URL}?t=${now}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8000),
      });
      if (odRes.ok) {
        const od = (await odRes.json()) as OutageDataUaJson;
        if (isOutageMirrorHealthy(od)) {
          const parsedOd = parseOutageDataUaBundle(
            od,
            'krem',
            'ДТЭК Киевская обл. (Outage-Data-UA)'
          );
          if (Object.keys(parsedOd).length > 0) {
            krem = parsedOd;
            activeSources.push('Outage-Data-UA Область');
          }
        }
      }
    } catch {
      // ignore -> stabilizeRegionSchedules preserves previous snapshot
    }
  }

  const { todayDateKey, tomorrowDateKey } = getKyivTimeContext();
  kem = stabilizeRegionSchedules(prevBundle?.kem, kem, todayDateKey, tomorrowDateKey);
  krem = stabilizeRegionSchedules(prevBundle?.krem, krem, todayDateKey, tomorrowDateKey);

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
      activeSources.length > 0
        ? activeSources.join(' + ')
        : 'Резервный кэш ДТЭК',
  };

  if (Object.keys(kem).length > 0 || Object.keys(krem).length > 0) {
    cachedBundle = bundle;
    lastFetchTimestamp = now;
    if (options?.persist !== false) {
      try {
        const stateDir = path.resolve(process.cwd(), 'state');
        const publicStateDir = path.resolve(process.cwd(), 'public/state');
        fs.mkdirSync(stateDir, { recursive: true });
        fs.mkdirSync(publicStateDir, { recursive: true });
        const payload = JSON.stringify(bundle, null, 2);
        // Skip the write when only `fetchedAt` differs, so the bot does not commit identical data every run.
        const stripTs = (json: string) => json.replace(/"fetchedAt":\s*"[^"]*"/, '"fetchedAt": ""');
        for (const dir of [stateDir, publicStateDir]) {
          const file = path.join(dir, 'combined-schedules.json');
          let unchanged = false;
          try {
            unchanged =
              fs.existsSync(file) &&
              stripTs(fs.readFileSync(file, 'utf-8')) === stripTs(payload);
          } catch {
            // ignore -> rewrite
          }
          if (!unchanged) fs.writeFileSync(file, payload);
        }
      } catch {
        // Non-fatal
      }
    }
  }

  return bundle;
}

/**
 * Live street search via YASNO API v2 (for Kyiv) or DTEK AJAX / fallback catalog
 */
export async function searchStreetsServer(
  region: RegionId,
  city: string,
  query: string
): Promise<Array<{ id?: number; name: string }>> {
  const q = query.trim();
  const yasnoAddrBase =
    'https://app.yasno.ua/api/blackout-service/public/shutdowns/addresses/v2';
  if (region === 'kem' && q.length >= 2) {
    try {
      const res = await fetch(
        `${yasnoAddrBase}/streets?regionId=25&dsoId=902&query=${encodeURIComponent(q)}`,
        {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        }
      );
      if (res.ok) {
        const list = (await res.json()) as Array<{ id: number; value: string }>;
        if (Array.isArray(list) && list.length > 0) {
          return list.slice(0, 20).map((item) => ({
            id: item.id,
            name: item.value,
          }));
        }
      }
    } catch {
      // fallback below
    }
  }

  const qLower = q.toLowerCase();
  if (region === 'kem') {
    return KYIV_STREETS_FALLBACK.filter((s) =>
      s.name.toLowerCase().includes(qLower)
    ).map((s) => ({ id: s.id, name: s.name }));
  }

  return OBLAST_STREETS_FALLBACK.filter((s) =>
    s.toLowerCase().includes(qLower)
  ).map((name) => ({ name }));
}

/**
 * Live house search & automatic DTEK group resolution via YASNO API v2 (for Kyiv) + fallback
 */
export async function lookupHouseGroupServer(
  region: RegionId,
  _city: string,
  street: string,
  streetId: number | undefined,
  houseQuery: string
): Promise<{
  houses: Array<{ id?: number; house: string; group?: string }>;
  detectedGroup?: string;
}> {
  const yasnoAddrBase =
    'https://app.yasno.ua/api/blackout-service/public/shutdowns/addresses/v2';
  if (region === 'kem') {
    let resolvedStreetId = streetId;
    if (!resolvedStreetId && street.trim().length >= 2) {
      const cleanName = street
        .replace(/^(вул\.|просп\.|пров\.|бул\.)\s*/i, '')
        .trim();
      const streets = await searchStreetsServer('kem', 'м. Київ', cleanName);
      if (streets.length > 0 && streets[0].id) {
        resolvedStreetId = streets[0].id;
      }
    }

    if (resolvedStreetId) {
      try {
        const q = houseQuery.trim() || '1';
        const housesRes = await fetch(
          `${yasnoAddrBase}/houses?regionId=25&dsoId=902&streetId=${resolvedStreetId}&query=${encodeURIComponent(
            q
          )}`,
          {
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
            signal: AbortSignal.timeout(5000),
          }
        );

        if (housesRes.ok) {
          const rawHouses = (await housesRes.json()) as Array<{
            id: number;
            value: string;
          }>;

          const topHouses = rawHouses.slice(0, 12);
          let detectedGroup: string | undefined;

          // Match exact house or first house to resolve group
          const exactMatch =
            topHouses.find(
              (h) => h.value.toLowerCase() === houseQuery.trim().toLowerCase()
            ) || topHouses[0];

          if (exactMatch) {
            const grpRes = await fetch(
              `${yasnoAddrBase}/group?regionId=25&dsoId=902&streetId=${resolvedStreetId}&houseId=${exactMatch.id}`,
              {
                headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
                signal: AbortSignal.timeout(4000),
              }
            );
            if (grpRes.ok) {
              const grpData = (await grpRes.json()) as {
                group?: number;
                subgroup?: number;
              };
              if (grpData?.group) {
                detectedGroup = `${grpData.group}.${grpData.subgroup || 1}`;
              }
            }
          }

          return {
            houses: topHouses.map((h) => ({
              id: h.id,
              house: h.value,
              group:
                exactMatch && h.id === exactMatch.id ? detectedGroup : undefined,
            })),
            detectedGroup,
          };
        }
      } catch {
        // Fallback below
      }
    }

    const fallbackStreet = KYIV_STREETS_FALLBACK.find(
      (s) =>
        (streetId && s.id === streetId) ||
        s.name.toLowerCase().includes(street.trim().toLowerCase())
    );
    if (fallbackStreet?.houses) {
      const hClean = houseQuery.trim();
      return {
        houses: Object.entries(fallbackStreet.houses).map(([house, group]) => ({
          house,
          group,
        })),
        detectedGroup: fallbackStreet.houses[hClean],
      };
    }
  }

  return { houses: [] };
}
