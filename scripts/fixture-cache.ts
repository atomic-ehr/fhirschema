// Cache key for test/fixtures — shared by the builder (prepare-fixtures.ts) and
// the test loader (test/test-helpers.ts), so both agree on what "fresh" means.
//
// Fixtures are translate() output, so the key follows the translator:
//
//   v<CACHE_VERSION> converter:<hash of src/converter/**> package:<id>@<version>

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Bump to invalidate every fixture dir by hand — for changes the converter hash
 * cannot see (fixture layout, a filter in prepare-fixtures.ts, …).
 */
export const CACHE_VERSION = 1;

export const KEY_FILE = '.cache-key';

const ROOT = join(import.meta.dir, '..');
const CONVERTER_DIR = join(ROOT, 'src', 'converter');

/** Every file under `dir`, recursively, as sorted repo-relative paths. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(relative(ROOT, full));
  }
  return out.sort();
}

let _converterHash: string | undefined;

/** Hash of the translator sources (paths + contents). Computed once per process. */
export function converterHash(): string {
  if (_converterHash) return _converterHash;
  const hash = createHash('sha256');
  for (const file of listFiles(CONVERTER_DIR)) {
    hash.update(file);
    hash.update('\0');
    hash.update(readFileSync(join(ROOT, file)));
    hash.update('\0');
  }
  _converterHash = hash.digest('hex').slice(0, 16);
  return _converterHash;
}

/** The part of the key every fixture dir must share right now. */
export function cachePrefix(): string {
  return `v${CACHE_VERSION} converter:${converterHash()}`;
}

export function cacheKey(pkgId: string, version: string): string {
  return `${cachePrefix()} package:${pkgId}@${version}`;
}

export function readKey(dir: string): string | undefined {
  try {
    return readFileSync(join(dir, KEY_FILE), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Whether a fixture dir was built by the current translator and cache version. */
export function isFresh(dir: string): boolean {
  return readKey(dir)?.startsWith(`${cachePrefix()} package:`) ?? false;
}
