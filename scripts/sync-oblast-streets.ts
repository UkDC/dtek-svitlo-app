import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanSettlementNameForSort,
  compareStreetsAlphabetically,
} from '../src/services/clientScheduleApi.ts';

export const UKRPOSHTA_HOUSES_ZIP_URL =
  'https://www.ukrposhta.ua/files/shares/out/houses.zip';

const MIN_SETTLEMENTS = 500;

export function parseUkrposhtaKyivOblastCsv(csvText: string): Record<string, string[]> {
  const byCity = new Map<string, Set<string>>();
  const lines = csvText.split(/\r?\n/);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(';');
    if (cols.length < 7) continue;
    if (cols[0].trim() !== 'Київська') continue;

    const city = cols[4].trim();
    const street = cols[6].trim();
    if (!city) continue;

    let set = byCity.get(city);
    if (!set) {
      set = new Set<string>();
      byCity.set(city, set);
    }
    if (street) set.add(street);
  }

  const out: Record<string, string[]> = {};
  for (const [city, streets] of byCity.entries()) {
    out[city] = Array.from(streets);
  }
  return out;
}

export function buildOblastCatalogs(rawMap: Record<string, string[]>): {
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

async function fetchUkrposhtaCsv(): Promise<string> {
  const res = await fetch(UKRPOSHTA_HOUSES_ZIP_URL, {
    headers: { 'User-Agent': 'svitlo-catalog-sync/1.0' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Ukrposhta houses.zip answered HTTP ${res.status}`);
  }
  const zipBuf = Buffer.from(await res.arrayBuffer());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ukrposhta-'));
  const zipPath = path.join(tmpDir, 'houses.zip');
  try {
    fs.writeFileSync(zipPath, zipBuf);
    const csvBuf = execFileSync('unzip', ['-p', zipPath], {
      maxBuffer: 128 * 1024 * 1024,
    });
    return new TextDecoder('windows-1251').decode(csvBuf);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const csvText = await fetchUkrposhtaCsv();
  const rawMap = parseUkrposhtaKyivOblastCsv(csvText);
  const { settlements, streetsBySettlement, totalStreets } = buildOblastCatalogs(rawMap);

  if (settlements.length < MIN_SETTLEMENTS) {
    console.error(
      `[oblast-catalog] suspiciously small catalog: ${settlements.length} settlements (< ${MIN_SETTLEMENTS})`
    );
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
      `and ${totalStreets} streets (${Buffer.byteLength(streetsJson)} B) from Ukrposhta`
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
