import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CACHE_VERSION,
  cacheKey,
  cachePrefix,
  converterHash,
  isFresh,
  KEY_FILE,
  readKey,
} from '../../scripts/fixture-cache';

const root = mkdtempSync(join(tmpdir(), 'fixture-cache-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixtureDir(name: string, key?: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  if (key !== undefined) writeFileSync(join(dir, KEY_FILE), `${key}\n`);
  return dir;
}

describe('fixture cache key', () => {
  it('names the cache version, the translator hash and the package', () => {
    expect(cacheKey('hl7.fhir.r4.core', '4.0.1')).toBe(
      `v${CACHE_VERSION} converter:${converterHash()} package:hl7.fhir.r4.core@4.0.1`,
    );
  });

  it('is stable within a process', () => {
    expect(converterHash()).toBe(converterHash());
    expect(converterHash()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a dir written with the current key is fresh', () => {
    const dir = fixtureDir('fresh', cacheKey('pkg', '1.0.0'));
    expect(readKey(dir)).toBe(cacheKey('pkg', '1.0.0'));
    expect(isFresh(dir)).toBe(true);
  });

  it('a dir without a key is stale (fixtures from before the cache key existed)', () => {
    expect(isFresh(fixtureDir('no-key'))).toBe(false);
  });

  it('a dir built by another translator is stale', () => {
    const dir = fixtureDir(
      'other-converter',
      `v${CACHE_VERSION} converter:0000000000000000 package:pkg@1.0.0`,
    );
    expect(isFresh(dir)).toBe(false);
  });

  it('a dir built under another cache version is stale', () => {
    const dir = fixtureDir(
      'other-version',
      `v${CACHE_VERSION + 1} converter:${converterHash()} package:pkg@1.0.0`,
    );
    expect(isFresh(dir)).toBe(false);
    expect(cachePrefix().startsWith(`v${CACHE_VERSION} `)).toBe(true);
  });
});
