// The schema cache of a dependency package follows the package's content: a package
// edited in place (`#current`, a local build) is translated again.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPackageSchemas } from '../../src/fsh/packages';

const sd = (url: string) => ({
  resourceType: 'StructureDefinition',
  url,
  name: 'A',
  type: 'A',
  kind: 'logical',
  abstract: false,
  derivation: 'specialization',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
  differential: { element: [{ id: 'A', path: 'A' }] },
});

describe('dependency package schemas', () => {
  let home: string;
  let dir: string;
  let cache: string;
  const writeSd = (url: string) =>
    writeFileSync(join(dir, 'package', 'StructureDefinition-A.json'), JSON.stringify(sd(url)));
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fsh-packages-'));
    dir = join(home, 'example.local#current');
    cache = join(home, 'cache');
    mkdirSync(join(dir, 'package'), { recursive: true });
    writeFileSync(
      join(dir, 'package', 'package.json'),
      JSON.stringify({ name: 'example.local', version: 'current' }),
    );
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('an edited package is translated again, not taken from the cache', () => {
    writeSd('http://example.local/A');
    expect(loadPackageSchemas(dir, cache).schemas.map((s) => s.url)).toEqual([
      'http://example.local/A',
    ]);
    writeSd('http://example.local/B');
    expect(loadPackageSchemas(dir, cache).schemas.map((s) => s.url)).toEqual([
      'http://example.local/B',
    ]);
    expect(loadPackageSchemas(dir).schemas.map((s) => s.url)).toEqual(['http://example.local/B']);
  });

  test('another directory with the same name#version has a cache of its own', () => {
    const copy = join(home, 'copy', 'example.local#current');
    mkdirSync(join(copy, 'package'), { recursive: true });
    writeFileSync(
      join(copy, 'package', 'package.json'),
      JSON.stringify({ name: 'example.local', version: 'current' }),
    );
    writeFileSync(
      join(copy, 'package', 'StructureDefinition-A.json'),
      JSON.stringify(sd('http://example.local/C')),
    );
    writeSd('http://example.local/B');
    loadPackageSchemas(dir, cache);
    expect(loadPackageSchemas(copy, cache).schemas.map((s) => s.url)).toEqual([
      'http://example.local/C',
    ]);
  });
});
