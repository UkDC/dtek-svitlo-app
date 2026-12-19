import type { RegionId, SavedAddress } from './scheduleNormalizer';

/**
 * Group and address-outage lookup via the svitlo-lookup Worker, which makes a
 * GitHub Actions runner visit dtek-krem.com.ua / dtek-kem.com.ua (DTEK blocks Cloudflare).
 * Source: cloudflare/lookup/.
 *
 * It takes 20-90 s, and KV between Cloudflare locations is only eventually consistent, so the poll
 * is patient (150 s) and survives a few failed polls.
 */
export const LOOKUP_API_URL: string =
  (import.meta as any).env?.VITE_LOOKUP_API_URL ||
  'https://svitlo-lookup.svitlo-b79d27.workers.dev';

export const STORAGE_KEY_OUTAGES = 'svitlo_address_outages_v1';

export interface OblastAddressQuery {
  city: string;
  street: string;
  house: string;
}

export interface AddressOutageQuery {
  region: RegionId;
  city: string;
  street: string;
  house: string;
}

export interface AddressOutageInfo {
  active: boolean;
  reason?: string;
  startDate?: string;
  endDate?: string;
  updatedAt?: string;
}

export interface AddressOutageRecord {
  checkedAt: string;
  addressKey: string;
  outage: AddressOutageInfo;
}

/** Why a lookup produced no group. Server reasons plus client-side ones. */
export type OblastFailureReason =
  | 'city_not_found'
  | 'city_ambiguous'
  | 'street_not_found'
  | 'street_ambiguous'
  | 'house_not_found'
  | 'group_unknown'
  | 'group_ambiguous'
  | 'blocked'
  | 'parse'
  | 'timeout' // server gave up waiting for the runner
  | 'expired'
  | 'invite' // 401: the code was not accepted
  | 'limit' // 429: daily cap reached
  | 'service' // Worker or GitHub unavailable
  | 'network' // no connection
  | 'cancelled';

export type OblastLookupOutcome =
  | { ok: true; group: string; outage?: AddressOutageInfo }
  | { ok: false; reason: OblastFailureReason; candidates?: string[] };

export type AddressOutageOutcome =
  | { ok: true; outage: AddressOutageInfo; group?: string }
  | { ok: false; reason: OblastFailureReason; candidates?: string[] };

export interface OblastLookupOptions {
  invite: string;
  signal?: AbortSignal;
  onState?: (state: 'queued' | 'running') => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  baseUrl?: string;
  pollIntervalMs?: number;
  totalTimeoutMs?: number;
}

const KNOWN_REASONS: ReadonlySet<string> = new Set([
  'city_not_found', 'city_ambiguous', 'street_not_found', 'street_ambiguous',
  'house_not_found', 'group_unknown', 'group_ambiguous', 'blocked', 'parse',
  'timeout', 'expired',
]);

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function parseClientOutage(raw: unknown): AddressOutageInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.active !== 'boolean') return undefined;
  const out: AddressOutageInfo = { active: o.active };
  if (typeof o.reason === 'string' && o.reason.trim()) out.reason = o.reason.trim();
  if (typeof o.startDate === 'string' && o.startDate.trim()) out.startDate = o.startDate.trim();
  if (typeof o.endDate === 'string' && o.endDate.trim()) out.endDate = o.endDate.trim();
  if (typeof o.updatedAt === 'string' && o.updatedAt.trim()) out.updatedAt = o.updatedAt.trim();
  return out;
}

type RawLookupResult =
  | { ok: true; group?: string; outage?: AddressOutageInfo }
  | { ok: false; reason: OblastFailureReason; candidates?: string[] };

async function runLookupRequest(
  payload: Record<string, unknown>,
  opts: OblastLookupOptions
): Promise<RawLookupResult> {
  const f = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const base = (opts.baseUrl ?? LOOKUP_API_URL).replace(/\/+$/, '');
  const interval = opts.pollIntervalMs ?? 3000;
  const total = opts.totalTimeoutMs ?? 150_000;
  const cancelled = (): RawLookupResult => ({ ok: false, reason: 'cancelled' });

  let id: string;
  try {
    const res = await f(`${base}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Invite': opts.invite.trim() },
      body: JSON.stringify(payload),
      signal: opts.signal,
    });
    if (res.status === 401) return { ok: false, reason: 'invite' };
    if (res.status === 429) return { ok: false, reason: 'limit' };
    if (!res.ok) return { ok: false, reason: 'service' };
    const body = await res.json().catch(() => null);
    if (!body || typeof body.id !== 'string') return { ok: false, reason: 'service' };
    id = body.id;
  } catch {
    return opts.signal?.aborted ? cancelled() : { ok: false, reason: 'network' };
  }

  const deadline = now() + total;
  let failedPolls = 0;
  while (now() < deadline) {
    await sleep(interval);
    if (opts.signal?.aborted) return cancelled();
    try {
      const res = await f(`${base}/result?id=${encodeURIComponent(id)}`, { signal: opts.signal });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json();
      failedPolls = 0;
      if (body.state === 'done') {
        const group = typeof body.group === 'string' ? body.group : undefined;
        const outage = parseClientOutage(body.outage);
        if (group || outage) {
          return {
            ok: true,
            ...(group ? { group } : {}),
            ...(outage ? { outage } : {}),
          };
        }
        return { ok: false, reason: 'service' };
      }
      if (body.state === 'failed') {
        const reason = KNOWN_REASONS.has(body.reason) ? (body.reason as OblastFailureReason) : 'service';
        const candidates = Array.isArray(body.candidates)
          ? body.candidates.filter((c: unknown): c is string => typeof c === 'string')
          : undefined;
        return { ok: false, reason, ...(candidates?.length ? { candidates } : {}) };
      }
      if (body.state === 'queued' || body.state === 'running') opts.onState?.(body.state);
    } catch {
      if (opts.signal?.aborted) return cancelled();
      if (++failedPolls >= 4) return { ok: false, reason: 'network' };
    }
  }
  return { ok: false, reason: 'timeout' };
}

export async function lookupOblastGroup(
  query: OblastAddressQuery,
  opts: OblastLookupOptions
): Promise<OblastLookupOutcome> {
  const result = await runLookupRequest(
    {
      city: query.city.trim(),
      street: query.street.trim(),
      house: query.house.trim(),
    },
    opts
  );
  if (!result.ok) return result;
  if (!result.group) return { ok: false, reason: 'service' };
  return {
    ok: true,
    group: result.group,
    ...(result.outage ? { outage: result.outage } : {}),
  };
}

export async function checkAddressOutage(
  query: AddressOutageQuery,
  opts: OblastLookupOptions
): Promise<AddressOutageOutcome> {
  const city = query.region === 'kem' ? 'м. Київ' : query.city.trim();
  const result = await runLookupRequest(
    {
      region: query.region,
      mode: 'outage',
      city,
      street: query.street.trim(),
      house: query.house.trim(),
    },
    opts
  );
  if (!result.ok) return result;
  if (!result.outage) return { ok: false, reason: 'service' };
  return {
    ok: true,
    outage: result.outage,
    ...(result.group ? { group: result.group } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Address outage cache, freshness, and date formatting helpers
// ---------------------------------------------------------------------------------------------

export function makeOutageAddressKey(
  address: Pick<SavedAddress, 'region' | 'city' | 'street' | 'house'>
): string {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const city = address.region === 'kem' ? 'м. київ' : norm(address.city);
  return `${address.region}|${city}|${norm(address.street)}|${norm(address.house)}`;
}

export function canCheckAddressOutage(
  address: Pick<SavedAddress, 'region' | 'city' | 'street' | 'house'>
): boolean {
  return Boolean(
    address.street.trim() && address.house.trim() && (address.region === 'kem' || address.city.trim())
  );
}

export function loadOutageRecords(): Record<string, AddressOutageRecord> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_OUTAGES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, AddressOutageRecord> = {};
    for (const [id, rec] of Object.entries(parsed as Record<string, unknown>)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const r = rec as Record<string, unknown>;
      const outage = parseClientOutage(r.outage);
      if (typeof r.checkedAt === 'string' && typeof r.addressKey === 'string' && outage) {
        out[id] = { checkedAt: r.checkedAt, addressKey: r.addressKey, outage };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveOutageRecord(addressId: string, record: AddressOutageRecord): void {
  try {
    const current = loadOutageRecords();
    current[addressId] = record;
    localStorage.setItem(STORAGE_KEY_OUTAGES, JSON.stringify(current));
  } catch {
    // storage unavailable
  }
}

export function clearOutageRecord(addressId: string): void {
  try {
    const current = loadOutageRecords();
    if (!(addressId in current)) return;
    delete current[addressId];
    localStorage.setItem(STORAGE_KEY_OUTAGES, JSON.stringify(current));
  } catch {
    // storage unavailable
  }
}

interface ParsedDtekDate {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function parseDtekDateParts(value: string | undefined): ParsedDtekDate | null {
  if (!value) return null;
  const s = value.trim();
  // "15:08 19.12.2026"
  let m = /^(\d{1,2}):(\d{2})\s+(\d{2})\.(\d{2})\.(\d{4})$/.exec(s);
  if (m) {
    return {
      hour: Number(m[1]),
      minute: Number(m[2]),
      day: Number(m[3]),
      month: Number(m[4]),
      year: Number(m[5]),
    };
  }
  // "19.12.2026 15:08"
  m = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    return {
      day: Number(m[1]),
      month: Number(m[2]),
      year: Number(m[3]),
      hour: Number(m[4]),
      minute: Number(m[5]),
    };
  }
  return null;
}

function kyivOffsetMinutesAt(utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const hour = get('hour') === 24 ? 0 : get('hour');
  const kyivAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
  return Math.round((kyivAsUtc - utcMs) / 60_000);
}

/** Parses DTEK Kyiv-local date strings ("HH:MM DD.MM.YYYY" or "DD.MM.YYYY HH:MM") into UTC ms. */
export function parseDtekDateTimeToMs(value: string | undefined): number | null {
  const p = parseDtekDateParts(value);
  if (!p) return null;
  if (p.month < 1 || p.month > 12 || p.day < 1 || p.day > 31 || p.hour > 23 || p.minute > 59) {
    return null;
  }
  const naiveUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  const check = new Date(naiveUtc);
  if (
    check.getUTCFullYear() !== p.year ||
    check.getUTCMonth() !== p.month - 1 ||
    check.getUTCDate() !== p.day
  ) {
    return null;
  }
  // Two-pass offset resolution for DST boundaries
  const off1 = kyivOffsetMinutesAt(naiveUtc);
  const guess = naiveUtc - off1 * 60_000;
  const off2 = kyivOffsetMinutesAt(guess);
  return naiveUtc - off2 * 60_000;
}

export function isOutageRecordFresh(
  record: AddressOutageRecord | undefined,
  address: Pick<SavedAddress, 'region' | 'city' | 'street' | 'house'>,
  nowMs: number = Date.now()
): boolean {
  if (!record) return false;
  if (record.addressKey !== makeOutageAddressKey(address)) return false;
  const checkedMs = Date.parse(record.checkedAt);
  if (!Number.isFinite(checkedMs)) return false;

  if (record.outage.active) {
    const endMs = parseDtekDateTimeToMs(record.outage.endDate);
    if (endMs !== null) {
      const expiresAt = Math.min(endMs + 30 * 60_000, checkedMs + 12 * 3600_000);
      return nowMs < expiresAt;
    }
    return nowMs - checkedMs < 4 * 3600_000;
  }

  return nowMs - checkedMs < 30 * 60_000;
}

export function formatOutageMoment(value: string | undefined, todayDateKey?: string): string {
  if (!value) return '';
  const p = parseDtekDateParts(value);
  if (!p) return value.trim();
  const time = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  const dateKey = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  if (todayDateKey && dateKey === todayDateKey) return time;
  return `${time} ${String(p.day).padStart(2, '0')}.${String(p.month).padStart(2, '0')}`;
}

/** User-facing text (Ukrainian). `candidates` are shown separately as buttons. */
export function oblastFailureText(reason: OblastFailureReason): string {
  switch (reason) {
    case 'city_not_found':
      return 'Населений пункт не знайдено на сайті ДТЕК. Перевірте написання (наприклад, «м. Бориспіль»).';
    case 'city_ambiguous':
      return 'На сайті ДТЕК є кілька таких населених пунктів. Оберіть свій:';
    case 'street_not_found':
      return 'Вулицю не знайдено на сайті ДТЕК для цього населеного пункту. Перевірте написання.';
    case 'street_ambiguous':
      return 'Схожих вулиць кілька. Оберіть свою:';
    case 'house_not_found':
      return 'Будинок з таким номером не знайдено на цій вулиці. Спробуйте інший запис номера (наприклад, «24Б» замість «24 б»).';
    case 'group_unknown':
    case 'group_ambiguous':
      return 'ДТЕК не дав однозначної групи для цього будинку. Оберіть групу вручну нижче.';
    case 'blocked':
    case 'parse':
      return 'Сайт ДТЕК зараз не вдалося опитати. Спробуйте пізніше або оберіть групу вручну нижче.';
    case 'timeout':
    case 'expired':
      return 'Перевірка тривала надто довго. Спробуйте ще раз або оберіть групу вручну нижче.';
    case 'invite':
      return 'Код-запрошення не підійшов. Перевірте його.';
    case 'limit':
      return 'Сьогодні ліміт перевірок вичерпано. Спробуйте завтра або оберіть групу вручну нижче.';
    case 'service':
      return 'Сервіс визначення групи зараз недоступний. Спробуйте пізніше або оберіть групу вручну нижче.';
    case 'network':
      return 'Немає зв’язку із сервісом. Перевірте інтернет і спробуйте ще раз.';
    case 'cancelled':
      return '';
  }
}
