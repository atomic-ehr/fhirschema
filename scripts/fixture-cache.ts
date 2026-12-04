// test/fixtures is a cache of translate() output. Each fixture dir records the
// CONVERTER_VERSION it was built with (`.cache-version`); a dir whose recorded
// version differs from the current one is stale and gets rebuilt.
//
// Shared by the builder (prepare-fixtures.ts) and the test loader (test-helpers.ts).

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONVERTER_VERSION } from '../src/converter/index.ts';

export const VERSION_FILE = '.cache-version';

/** The converter version a fixture dir was built with, if it recorded one. */
export function readVersion(dir: string): number | undefined {
  try {
    const n = Number.parseInt(readFileSync(join(dir, VERSION_FILE), 'utf8').trim(), 10);
    return Number.isNaN(n) ? undefined : n;
  } catch {
    return undefined;
  }
}

export function writeVersion(dir: string): void {
  writeFileSync(join(dir, VERSION_FILE), `${CONVERTER_VERSION}\n`);
}

/** Whether a fixture dir was built with the current converter version. */
export function isFresh(dir: string): boolean {
  return readVersion(dir) === CONVERTER_VERSION;
}
