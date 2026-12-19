/**
 * Pure helpers for the DTEK Kyiv-oblast (krem) group lookup. No I/O and no dependencies, so that
 * the Actions runner can execute it with plain `node` (type stripping) and vitest can import it.
 *
 * Contract: NEVER guess. Any ambiguity or unexpected format ends in a structured failure reason,
 * so the app can say "could not determine" instead of showing somebody else's schedule.
 */

export const LOOKUP_REASONS = [
  'city_not_found',
  'city_ambiguous',
  'street_not_found',
  'street_ambiguous',
  'house_not_found',
  'group_unknown',
  'group_ambiguous',
  'blocked',
  'parse',
] as const;
export type LookupReason = (typeof LOOKUP_REASONS)[number];

export type LookupRegion = 'krem' | 'kem';
export type LookupMode = 'group' | 'outage';

export interface AddressOutageInfo {
  active: boolean;
  reason?: string;
  startDate?: string;
  endDate?: string;
  updatedAt?: string;
}

export type LookupResult =
  | { ok: true; group?: string; outage?: AddressOutageInfo }
  | { ok: false; reason: LookupReason; candidates?: string[] };

export const MAX_CANDIDATES = 8;

/** Groups that exist for DTEK Kyiv oblast: 1.1 … 6.2 */
export const isKremGroup = (g: string): boolean => /^[1-6]\.[12]$/.test(g);

/** Groups that exist for DTEK Kyiv city: 1.1 … 60.2 */
export const isKemGroup = (g: string): boolean => /^([1-9]|[1-5]\d|60)\.[12]$/.test(g);

// ---------------------------------------------------------------------------------------------
// Page parsing
// ---------------------------------------------------------------------------------------------

/** Imperva / error stubs are tiny; the real page is >1 MB. */
export function looksLikeRealPage(status: number, bytes: number): boolean {
  return status === 200 && bytes >= 20000;
}

export function extractCsrf(html: string): string | undefined {
  return html.match(/<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/i)?.[1];
}

/** Extracts the balanced JSON value that follows `DisconSchedule.<name> = `. */
export function extractAssignedJson(html: string, name: string): unknown {
  const re = new RegExp(`DisconSchedule\\.${name}\\s*=\\s*`);
  const m = re.exec(html);
  if (!m) return undefined;
  const start = m.index + m[0].length;
  const first = html[start];
  if (first !== '{' && first !== '[') return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** city name (as DTEK writes it) -> list of street names. */
export type StreetsMap = Record<string, string[]>;

export function extractStreetsMap(html: string): StreetsMap | undefined {
  const raw = extractAssignedJson(html, 'streets');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: StreetsMap = {};
  for (const [city, streets] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(streets)) continue;
    out[city] = streets.filter((s): s is string => typeof s === 'string');
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Flat street list for Kyiv city (dtek-kem.com.ua), supporting both array and map layouts. */
export function extractStreetsList(html: string): string[] | undefined {
  const raw = extractAssignedJson(html, 'streets');
  if (Array.isArray(raw)) {
    const out = raw.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    return out.length > 0 ? out : undefined;
  }
  if (raw && typeof raw === 'object') {
    const set = new Set<string>();
    for (const streets of Object.values(raw as Record<string, unknown>)) {
      if (!Array.isArray(streets)) continue;
      for (const s of streets) {
        if (typeof s === 'string' && s.trim().length > 0) set.add(s);
      }
    }
    return set.size > 0 ? [...set] : undefined;
  }
  return undefined;
}

export interface DtekFact {
  data: Record<string, Record<string, Record<string, string>>>;
  update?: string;
  today?: number;
}

/** Extracts `DisconSchedule.fact` (daily hourly schedule map) from a DTEK shutdowns HTML page. */
export function extractFact(html: string): DtekFact | undefined {
  const raw = extractAssignedJson(html, 'fact');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!obj.data || typeof obj.data !== 'object' || Array.isArray(obj.data)) return undefined;
  if (Object.keys(obj.data as Record<string, unknown>).length === 0) return undefined;
  return {
    data: obj.data as DtekFact['data'],
    update: typeof obj.update === 'string' ? obj.update : undefined,
    today: typeof obj.today === 'number' ? obj.today : undefined,
  };
}

const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith('#')) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return HTML_ENTITIES[body.toLowerCase()] ?? full;
  });
}

/**
 * Extracts plain text of the `.m-attention__text` notice block from a DTEK shutdowns HTML page.
 * Returns undefined when the block is absent or empty.
 */
export function extractAttentionText(html: string): string | undefined {
  const openRe = /<div\b[^>]*class=(?:"[^"]*\bm-attention__text\b[^"]*"|'[^']*\bm-attention__text\b[^']*')[^>]*>/i;
  const open = openRe.exec(html);
  if (!open) return undefined;
  const start = open.index + open[0].length;
  const divRe = /<\/?div\b[^>]*>/gi;
  divRe.lastIndex = start;
  let depth = 1;
  let end = -1;
  let m: RegExpExecArray | null;
  while ((m = divRe.exec(html))) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) {
      end = m.index;
      break;
    }
  }
  if (end === -1) return undefined;
  const inner = html
    .slice(start, end)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const lines = decodeHtmlEntities(inner)
    .split('\n')
    .map((line) => line.replace(/[ \t\r]+/g, ' ').trim())
    .filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

// ---------------------------------------------------------------------------------------------
// Name matching (city / street)
// ---------------------------------------------------------------------------------------------

const APOSTROPHES = /[’ʼ`´′‘]/g;

const SETTLEMENT_TYPES = new Set([
  'м', 'місто', 'с', 'село', 'смт', 'селище', 'сел', 'с-ще', 'сщ',
]);
const STREET_TYPES: Record<string, string> = {
  вул: 'вул', вулиця: 'вул',
  пров: 'пров', провулок: 'пров',
  просп: 'просп', проспект: 'просп', 'пр-т': 'просп', 'пр-кт': 'просп',
  бул: 'бул', бульвар: 'бул',
  пл: 'пл', площа: 'пл',
  узв: 'узв', узвіз: 'узв',
  наб: 'наб', набережна: 'наб',
  шосе: 'шосе',
  туп: 'туп', тупик: 'туп',
  проїзд: 'проїзд', 'пр-д': 'проїзд',
  алея: 'алея',
  дорога: 'дорога',
};

function words(name: string): string[] {
  return name
    .toLowerCase()
    .replace(APOSTROPHES, "'")
    .replace(/\([^)]*\)/g, ' ') // "(Бучанський р-н)" style qualifiers
    .replace(/[.,]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export interface ParsedName {
  /** canonical type ("вул", "м", "с", …) or '' */
  type: string;
  /** name words without the type, order-insensitive key */
  core: string;
}

export function parseSettlement(name: string): ParsedName {
  const w = words(name);
  const idx = w.findIndex((x) => SETTLEMENT_TYPES.has(x));
  const type = idx >= 0 ? w[idx] : '';
  const rest = w.filter((_, i) => i !== idx);
  const canon = type === 'місто' ? 'м' : type === 'село' ? 'с' : type === 'селище' ? 'смт' : type;
  return { type: canon, core: rest.join(' ') };
}

export function parseStreet(name: string): ParsedName {
  const w = words(name);
  let type = '';
  const rest: string[] = [];
  for (const x of w) {
    if (!type && STREET_TYPES[x]) type = STREET_TYPES[x];
    else rest.push(x);
  }
  return { type, core: [...rest].sort().join(' ') };
}

export type Pick =
  | { kind: 'ok'; value: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; candidates: string[] };

function pick(
  all: string[],
  parse: (n: string) => ParsedName,
  query: string
): Pick {
  const q = parse(query);
  if (!q.core) return { kind: 'none' };
  let hits = all.filter((n) => parse(n).core === q.core);
  if (hits.length === 0) return { kind: 'none' };
  if (hits.length > 1 && q.type) {
    const typed = hits.filter((n) => parse(n).type === q.type);
    if (typed.length > 0) hits = typed;
  }
  if (hits.length === 1) return { kind: 'ok', value: hits[0] };
  return { kind: 'ambiguous', candidates: hits.slice(0, MAX_CANDIDATES) };
}

export const findCity = (map: StreetsMap, city: string): Pick =>
  pick(Object.keys(map), parseSettlement, city);

export const findStreet = (streets: string[], street: string): Pick =>
  pick(streets, parseStreet, street);

// ---------------------------------------------------------------------------------------------
// House matching
// ---------------------------------------------------------------------------------------------

const LATIN_TO_CYR: Record<string, string> = {
  a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', i: 'і', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х',
};

/** Case, spaces, "-" before a letter, "\" vs "/", Latin lookalikes ("5-А" == "5а" == "5A"). */
export function normalizeHouse(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/^(буд\.?|б\.)\s*/, '')
    .replace(/[\\|]/g, '/')
    .replace(/\s+/g, '')
    .replace(/(\d)-(?=\p{L})/gu, '$1')
    .replace(/[abcehikmoptx]/g, (ch) => LATIN_TO_CYR[ch] ?? ch);
}

export interface HouseEntry {
  sub_type_reason?: unknown;
  sub_type?: unknown;
  type?: unknown;
  start_date?: unknown;
  end_date?: unknown;
}
export type HousesMap = Record<string, HouseEntry | HouseEntry[]>;

function flattenHouseEntry(entry: HouseEntry | HouseEntry[] | undefined): HouseEntry[] {
  if (!entry) return [];
  if (Array.isArray(entry)) return entry.filter((x): x is HouseEntry => !!x && typeof x === 'object');
  return typeof entry === 'object' ? [entry] : [];
}

/** One group from the entry's reasons ("GPV5.2" -> "5.2"); non-GPV reasons (emergencies) are ignored. */
export function groupsOfEntry(
  entry: HouseEntry | HouseEntry[] | undefined,
  region: LookupRegion = 'krem'
): string[] {
  const valid = region === 'kem' ? isKemGroup : isKremGroup;
  const set = new Set<string>();
  for (const item of flattenHouseEntry(entry)) {
    const r = item?.sub_type_reason;
    if (!Array.isArray(r)) continue;
    for (const x of r) {
      const m = typeof x === 'string' ? /^GPV(\d{1,2})\.(\d)$/i.exec(x.trim()) : null;
      if (m && valid(`${m[1]}.${m[2]}`)) set.add(`${m[1]}.${m[2]}`);
    }
  }
  return [...set];
}

export type HouseResult =
  | { ok: true; group: string }
  | { ok: false; reason: 'house_not_found' | 'group_unknown' | 'group_ambiguous' };

function matchHouseHits(houses: HousesMap, house: string): Array<{ key: string; v: HouseEntry | HouseEntry[] }> {
  const q = normalizeHouse(house);
  if (!q) return [];
  const entries = Object.entries(houses).map(([k, v]) => ({ key: normalizeHouse(k), v }));
  const exact = entries.filter((e) => e.key === q);
  if (exact.length > 0) return exact;
  return entries.filter((e) => e.key.startsWith(q + '/'));
}

/**
 * Returns flattened house entries matching the normalised house number (exact first, then "/…" siblings).
 * "12" never matches "12А": that is a different building.
 */
export function findHouseEntries(houses: HousesMap, house: string): HouseEntry[] {
  const hits = matchHouseHits(houses, house);
  const out: HouseEntry[] = [];
  for (const h of hits) {
    out.push(...flattenHouseEntry(h.v));
  }
  return out;
}

/**
 * Exact (normalised) key first. Otherwise keys that are the typed number plus a "/…" part
 * ("12" vs "12/кв.3"): accepted only when ALL of them agree on one group. "12" never matches "12А":
 * that is a different building.
 */
export function resolveHouse(
  houses: HousesMap,
  house: string,
  region: LookupRegion = 'krem'
): HouseResult {
  const hits = matchHouseHits(houses, house);
  if (hits.length === 0) return { ok: false, reason: 'house_not_found' };
  const groups = new Set<string>();
  let unknown = false;
  for (const h of hits) {
    const g = groupsOfEntry(h.v, region);
    if (g.length === 0) unknown = true;
    g.forEach((x) => groups.add(x));
  }
  if (groups.size === 1 && !unknown) return { ok: true, group: [...groups][0] };
  if (groups.size === 0) return { ok: false, reason: 'group_unknown' };
  return { ok: false, reason: 'group_ambiguous' };
}

function cleanText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

/** True for routine stabilization schedule notices so they are not shown as emergency outages. */
export function isStabilizationReason(reason: string): boolean {
  const r = reason.trim();
  if (!r) return false;
  if (/аварійн|ремонт|екстре?н|планов/i.test(r)) return false;
  return /стабілізаційн|графік[уа]?\s+погодин|згідно\s+графік|гпв/i.test(r);
}

/** Extracts an active non-stabilization outage (e.g. emergency repairs) for a matched house. */
export function extractOutageInfo(
  entries: HouseEntry[],
  updateTimestamp?: string
): AddressOutageInfo {
  const updatedAt = cleanText(updateTimestamp, 40);
  const flat = flattenHouseEntry(entries);

  for (const rec of flat) {
    const subType = cleanText(rec.sub_type, 200);
    const startDate = cleanText(rec.start_date, 40);
    const endDate = cleanText(rec.end_date, 40);

    const hasNonStabReason = Boolean(subType && !isStabilizationReason(subType));
    const hasWindowWithoutStab = Boolean(
      startDate && endDate && (!subType || !isStabilizationReason(subType))
    );

    if (hasNonStabReason || hasWindowWithoutStab) {
      return {
        active: true,
        reason: subType || 'Аварійне відключення',
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      };
    }
  }

  return {
    active: false,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** `updateTimestamp` of a getHomeNum answer. */
export function updateTimestampOf(answer: unknown): string | undefined {
  return cleanText((answer as { updateTimestamp?: unknown } | null)?.updateTimestamp, 40);
}

/** `data` of a getHomeNum answer (supports both object map and array layouts). */
export function housesOf(answer: unknown): HousesMap | undefined {
  const d = (answer as { data?: unknown } | null)?.data;
  if (!d || typeof d !== 'object') return undefined;
  if (!Array.isArray(d)) return d as HousesMap;

  if (d.length === 0) return undefined;
  const out: HousesMap = {};
  for (const item of d) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawNum = rec.num ?? rec.house_num ?? rec.house_number ?? rec.name ?? rec.id;
    if (typeof rawNum !== 'string' && typeof rawNum !== 'number') continue;
    const key = String(rawNum).trim();
    if (!key) continue;
    const prev = out[key];
    if (!prev) out[key] = rec as HouseEntry;
    else if (Array.isArray(prev)) prev.push(rec as HouseEntry);
    else out[key] = [prev, rec as HouseEntry];
  }
  return out;
}
