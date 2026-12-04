import fs from 'node:fs';
import path from 'node:path';
import { extractStreetsMap, looksLikeRealPage, StreetsMap } from './dtek/lookupCore.ts';
import { fetchDirectDtekKremPage } from '../server/services/multiSourceClient.ts';
import {
  cleanSettlementNameForSort,
  compareStreetsAlphabetically,
} from '../src/services/clientScheduleApi.ts';

const DTEK_KREM_URL = 'https://www.dtek-krem.com.ua/ua/shutdowns';
const MIN_SETTLEMENTS = 500;

export function buildOblastCatalogs(rawMap: StreetsMap): {
  settlements: string[];
  streetsBySettlement: Record<string, string[]>;
  totalStreets: number;
} {
  const settlements = Object.keys(rawMap)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => cleanSettlementNameForSort(a).localeCompare(cleanSettlementNameForSort(b), 'uk'));

  const streetsBySettlement: Record<string, string[]> = {};
  let totalStreets = 0;

  for (const city of settlements) {
    const rawStreets = rawMap[city] ?? [];
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const s of rawStreets) {
      const trimmed = s.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(trimmed);
    }
    clean.sort((a, b) => compareStreetsAlphabetically(a, b));
    streetsBySettlement[city] = clean;
    totalStreets += clean.length;
  }

  return { settlements, streetsBySettlement, totalStreets };
}

async function fetchStreetsViaBrowser(): Promise<StreetsMap | undefined> {
  // Loaded dynamically so playwright-core is never required in app dependencies.
  const pwModule = 'playwright-core';
  const pw = await import(/* @vite-ignore */ pwModule);
  const chromePath = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((p) =>
    fs.existsSync(p)
  );
  const browser = await pw.chromium.launch({
    ...(chromePath ? { executablePath: chromePath } : {}),
    headless: !process.env.DISPLAY,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
  try {
    const context = await browser.newContext({
      locale: 'uk-UA',
      timezoneId: 'Europe/Kyiv',
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    await page.goto(DTEK_KREM_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForFunction(
      () => {
        const ds = (window as any).DisconSchedule;
        return Boolean(ds && ds.streets && Object.keys(ds.streets).length > 100);
      },
      { timeout: 35_000 }
    );
    const streets = (await page.evaluate(() => (window as any).DisconSchedule?.streets)) as StreetsMap | undefined;
    return streets && typeof streets === 'object' ? streets : undefined;
  } finally {
    await browser.close();
  }
}

async function main() {
  let rawMap: StreetsMap | undefined;

  const page = await fetchDirectDtekKremPage();
  if (looksLikeRealPage(page.status, page.bytes)) {
    rawMap = extractStreetsMap(page.html);
    if (rawMap) console.log('[oblast-catalog] fetched via direct curl');
  } else {
    console.log(`[oblast-catalog] curl blocked (status=${page.status}, bytes=${page.bytes}), trying browser...`);
  }

  if (!rawMap) {
    rawMap = await fetchStreetsViaBrowser();
    if (rawMap) console.log('[oblast-catalog] fetched via Chromium');
  }

  if (!rawMap) {
    console.error('[oblast-catalog] failed to extract DisconSchedule.streets');
    process.exit(1);
  }

  const { settlements, streetsBySettlement, totalStreets } = buildOblastCatalogs(rawMap);
  if (settlements.length < MIN_SETTLEMENTS) {
    console.error(`[oblast-catalog] suspiciously small catalog: ${settlements.length} settlements (< ${MIN_SETTLEMENTS})`);
    process.exit(1);
  }

  const settlementsJson = JSON.stringify(settlements);
  const streetsJson = JSON.stringify(streetsBySettlement);

  for (const dir of ['state', 'public/state']) {
    const absDir = path.resolve(process.cwd(), dir);
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(path.join(absDir, 'oblast-settlements.json'), settlementsJson);
    fs.writeFileSync(path.join(absDir, 'oblast-streets.json'), streetsJson);
  }

  console.log(
    `[oblast-catalog] saved ${settlements.length} settlements (${Buffer.byteLength(settlementsJson)} B) ` +
      `and ${totalStreets} streets (${Buffer.byteLength(streetsJson)} B)`
  );
}

const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  main().catch((err) => {
    console.error('[oblast-catalog] error:', err);
    process.exit(1);
  });
}
