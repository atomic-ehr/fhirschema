// The dependency packages of FSH, read from an unpacked package directory and offered to the
// validator as a package manager; the key of the translation cache follows their files.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  definitionsPackage,
  loadPackages,
  packageManager,
  packageNames,
  packagesKey,
  withDefinitions,
} from '../../src/fsh/packages';

const sd = (url: string, name = 'A') => ({
  resourceType: 'StructureDefinition',
  url,
  name,
  id: name.toLowerCase(),
  type: name,
  kind: 'logical',
  abstract: false,
  derivation: 'specialization',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
  differential: { element: [{ id: name, path: name }] },
});

describe('FSH dependency packages', () => {
  let home: string;
  const write = (id: string, json: object, deps: Record<string, string> = {}) => {
    const [name, version] = id.split('#');
    const root = join(home, id, 'package');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name, version, dependencies: deps }),
    );
    writeFileSync(join(root, 'StructureDefinition-A.json'), JSON.stringify(json));
  };
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fsh-packages-'));
    write('core.local#1.0.0', sd('http://core.local/StructureDefinition/Patient', 'Patient'));
    write('example.local#current', sd('http://example.local/A', 'MyThing'), {
      'core.local': '1.0.0',
    });
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('dependencies are followed; a missing one is an error naming it', () => {
    const packages = loadPackages(['example.local#current'], 'core.local', home);
    expect(packages.map((p) => `${p.name}#${p.version}`)).toEqual(['example.local#current']);
    expect(() => loadPackages(['no.such#1.0.0'], 'core.local', home)).toThrow('no.such#1.0.0');
    const both = loadPackages(['core.local#1.0.0', 'example.local#current'], 'x', home);
    expect(both.map((p) => p.name)).toEqual(['core.local', 'example.local']);
  });

  test('the manager finds a StructureDefinition by url, with its package', async () => {
    const manager = packageManager(loadPackages(['example.local#current'], 'core.local', home));
    expect(await manager.resolveEntry('http://example.local/A')).toEqual({
      package: { name: 'example.local', version: 'current' },
    });
    expect(((await manager.resolve('http://example.local/A')) as { name: string }).name).toBe(
      'MyThing',
    );
    await expect(manager.resolveEntry('http://example.local/Z')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('a bare name is found by name, id or the tail of the url', () => {
    const urlOf = packageNames(loadPackages(['example.local#current'], 'core.local', home), 'x');
    expect(urlOf('MyThing')).toBe('http://example.local/A');
    expect(urlOf('mything')).toBe('http://example.local/A');
    expect(urlOf('http://other/Z')).toBe('http://other/Z');
    expect(urlOf('Nothing')).toBeUndefined();
  });

  test('the definitions of the FSH come before the packages', async () => {
    const manager = packageManager(loadPackages(['example.local#current'], 'core.local', home));
    const own = [sd('http://example.local/A', 'Mine')];
    const both = withDefinitions(own, manager);
    expect(((await both.resolve('http://example.local/A')) as { name: string }).name).toBe('Mine');
    expect(await definitionsPackage(own).resolveEntry('http://example.local/A')).toEqual({
      package: { name: 'fsh', version: '0.0.0' },
    });
  });

  test('an edited package or another directory gets another cache key', () => {
    const key = () => packagesKey(loadPackages(['example.local#current'], 'core.local', home));
    const before = key();
    expect(key()).toBe(before);
    write('example.local#current', sd('http://example.local/B', 'MyThingWithALongerName'), {
      'core.local': '1.0.0',
    });
    expect(key()).not.toBe(before);
    const other = join(home, 'copy');
    mkdirSync(join(other, 'example.local#current', 'package'), { recursive: true });
    writeFileSync(
      join(other, 'example.local#current', 'package', 'package.json'),
      JSON.stringify({ name: 'example.local', version: 'current' }),
    );
    expect(packagesKey(loadPackages(['example.local#current'], 'x', other))).not.toBe(key());
  });
});
