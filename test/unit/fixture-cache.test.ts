import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isFresh, readVersion, VERSION_FILE, writeVersion } from '../../scripts/fixture-cache';
import { CONVERTER_VERSION } from '../../src/converter/index';

const root = mkdtempSync(join(tmpdir(), 'fixture-cache-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixtureDir(name: string, recorded?: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  if (recorded !== undefined) writeFileSync(join(dir, VERSION_FILE), recorded);
  return dir;
}

describe('fixture cache version', () => {
  it('a dir stamped with the current converter version is fresh', () => {
    const dir = fixtureDir('fresh');
    writeVersion(dir);
    expect(readVersion(dir)).toBe(CONVERTER_VERSION);
    expect(isFresh(dir)).toBe(true);
  });

  it('a dir with no recorded version is stale (fixtures from before versioning)', () => {
    const dir = fixtureDir('unversioned');
    expect(readVersion(dir)).toBeUndefined();
    expect(isFresh(dir)).toBe(false);
  });

  it('a dir built with another converter version is stale', () => {
    const dir = fixtureDir('older', `${CONVERTER_VERSION + 1}\n`);
    expect(readVersion(dir)).toBe(CONVERTER_VERSION + 1);
    expect(isFresh(dir)).toBe(false);
  });

  it('an unreadable version file counts as no version', () => {
    const dir = fixtureDir('garbage', 'not-a-number\n');
    expect(readVersion(dir)).toBeUndefined();
    expect(isFresh(dir)).toBe(false);
  });
});
