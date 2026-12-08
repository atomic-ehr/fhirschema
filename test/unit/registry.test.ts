import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { compareVersions, createRegistry, type RegistryPackage, validate } from '../../src/index';
import { loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A registry that knows packages. A reference without a version is resolved the way
// FHIR R6 says: in the package of the schema the reference is written in and in its
// dependencies first, then among everything that is loaded. docs/canonical-versions.md.

const U = 'http://example.org/StructureDefinition/';
const schema = (name: string, more: Record<string, unknown> = {}) =>
  ({
    url: `${U}${name}`,
    name,
    type: name,
    kind: 'resource',
    class: 'resource',
    ...more,
  }) as unknown as FHIRSchema;
const profile = (name: string, of: string, more: Record<string, unknown> = {}) =>
  schema(name, { type: of, class: 'profile', derivation: 'constraint', ...more });
const pkg = (
  id: string,
  schemas: FHIRSchema[],
  dependencies?: Record<string, string>,
): RegistryPackage => {
  const [name, version] = id.split('#') as [string, string];
  return { name, version, schemas, ...(dependencies ? { dependencies } : {}) };
};

describe('compareVersions', () => {
  const sorted = (versions: Array<string | undefined>) => [...versions].sort(compareVersions);

  it('SemVer: numbers, not text; a pre-release is before its release', () => {
    expect(sorted(['10.0.0', '9.0.0', '8.0.0', '8.0.0-ballot', '8.0.1'])).toEqual([
      '8.0.0-ballot',
      '8.0.0',
      '8.0.1',
      '9.0.0',
      '10.0.0',
    ]);
    expect(sorted(['6.0.0-ballot4', '6.0.0-ballot10', '6.0.0-snapshot1'])).toEqual([
      '6.0.0-ballot10',
      '6.0.0-ballot4',
      '6.0.0-snapshot1',
    ]);
    expect(sorted(['1.0.0-rc.10', '1.0.0-rc.2', '1.0.0-rc'])).toEqual([
      '1.0.0-rc',
      '1.0.0-rc.2',
      '1.0.0-rc.10',
    ]);
    expect(compareVersions('4.0', '4.0.0')).toBe(0);
    expect(compareVersions('1.0.0+build1', '1.0.0+build2')).toBe(0);
  });

  it('dates, with and without separators', () => {
    expect(sorted(['2024-03-01', '20231105', '2024-01'])).toEqual([
      '20231105',
      '2024-01',
      '2024-03-01',
    ]);
  });

  it('anything else, or a mix: alphabetical', () => {
    expect(sorted(['draft-b', 'draft-a'])).toEqual(['draft-a', 'draft-b']);
    expect(compareVersions('2024-01-01', '1.0.0')).toBeGreaterThan(0);
  });

  it('no version is before any version', () => {
    // (Array.sort puts `undefined` last whatever the comparator says: compare directly.)
    expect(compareVersions(undefined, '1.0.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', undefined)).toBeGreaterThan(0);
    expect(compareVersions(undefined, undefined)).toBe(0);
  });
});

describe('createRegistry: which version a reference means', () => {
  const base1 = profile('Base', 'Thing', { version: '1.0.0' });
  const base2 = profile('Base', 'Thing', { version: '2.0.0' });
  const base3rc = profile('Base', 'Thing', { version: '3.0.0-rc1' });
  const usesOne = profile('UsesOne', 'Thing', { version: '1.0.0', base: `${U}Base` });
  const usesTwo = profile('UsesTwo', 'Thing', { version: '1.0.0', base: `${U}Base` });
  const deep = profile('Deep', 'Thing', { version: '1.0.0', base: `${U}Base` });
  const alone = profile('Alone', 'Thing', { version: '1.0.0', base: `${U}Base` });

  const registry = createRegistry({
    packages: [
      pkg('base#1.0.0', [base1]),
      pkg('base#2.0.0', [base2]),
      pkg('base#3.0.0-rc1', [base3rc]),
      pkg('one#1.0.0', [usesOne], { base: '1.0.0' }),
      pkg('two#1.0.0', [usesTwo], { base: '2.0.0' }),
      // depends on `base` only through `one`
      pkg('deep#1.0.0', [deep], { one: '1.0.0' }),
      // names no dependency at all
      pkg('alone#1.0.0', [alone]),
    ],
  });

  it('a pinned version is that version, whoever asks', () => {
    expect(registry.resolve(`${U}Base|1.0.0`)).toBe(base1);
    expect(registry.resolve(`${U}Base|2.0.0`, usesOne)).toBe(base2);
    expect(registry.resolve(`${U}Base|9.9.9`, usesOne)).toBeUndefined();
  });

  it('no version: the version in the dependencies of the package the reference is in', () => {
    expect(registry.resolve(`${U}Base`, usesOne)).toBe(base1);
    expect(registry.resolve(`${U}Base`, usesTwo)).toBe(base2);
  });

  it('dependencies are followed all the way down', () => {
    expect(registry.resolve(`${U}Base`, deep)).toBe(base1);
  });

  it('not found in the dependencies: the latest of everything that is loaded', () => {
    expect(registry.resolve(`${U}Base`, alone)).toBe(base3rc);
  });

  it('a reference written in data belongs to no package: the latest', () => {
    expect(registry.resolve(`${U}Base`)).toBe(base3rc);
  });

  it('`root`: data is resolved as if it were in these packages', () => {
    const rooted = createRegistry({
      packages: [
        pkg('base#1.0.0', [base1]),
        pkg('base#2.0.0', [base2]),
        pkg('one#1.0.0', [usesOne], { base: '1.0.0' }),
      ],
      root: ['one#1.0.0'],
    });
    expect(rooted.resolve(`${U}Base`)).toBe(base1);
    // …and a schema of a package still resolves from its own package.
    expect(rooted.resolve(`${U}Base`, base2)).toBe(base2);
  });

  it('several versions in the dependencies: the latest of them', () => {
    const both = profile('Both', 'Thing', { base: `${U}Base` });
    const r = createRegistry({
      packages: [
        pkg('base#1.0.0', [base1]),
        pkg('base#2.0.0', [base2]),
        pkg('base#3.0.0-rc1', [base3rc]),
        pkg('both#1.0.0', [both], { base: '1.0.0', other: '1.0.0' }),
        pkg('other#1.0.0', [], { base: '2.0.0' }),
      ],
    });
    expect(r.resolve(`${U}Base`, both)).toBe(base2);
  });

  it('a schema that is not one of the registry objects is placed by its package fields', () => {
    const copy = { ...usesOne, package_name: 'one', package_version: '1.0.0' } as FHIRSchema;
    expect(registry.resolve(`${U}Base`, copy)).toBe(base1);
    // No package is known for it: as for data.
    expect(registry.resolve(`${U}Base`, { ...usesOne } as FHIRSchema)).toBe(base3rc);
  });

  it('versions(): every loaded version, the latest first', () => {
    expect(registry.versions(`${U}Base`).map((s) => s.version)).toEqual([
      '3.0.0-rc1',
      '2.0.0',
      '1.0.0',
    ]);
    expect(registry.versions(`${U}Nope`)).toEqual([]);
  });
});

describe('createRegistry: type names', () => {
  const thing4 = schema('Thing', { version: '4.0.1' });
  const thing5 = schema('Thing', { version: '5.0.0' });
  const onFour = profile('OnFour', 'Thing', { base: `${U}Thing` });
  // A profile that is named like the type must not answer for the type.
  const impostor = profile('Thing', 'Thing', { url: `${U}impostor`, version: '9.0.0' });
  const registry = createRegistry({
    packages: [
      pkg('core#4.0.1', [thing4]),
      pkg('core#5.0.0', [thing5]),
      pkg('ig#1.0.0', [onFour, impostor], { core: '4.0.1' }),
    ],
  });

  it('a type name is resolved like a canonical: from the core the package depends on', () => {
    expect(registry.resolve('Thing', onFour)).toBe(thing4);
    expect(registry.resolve(`${U}Thing`, onFour)).toBe(thing4);
    expect(registry.resolve('Thing')).toBe(thing5);
  });

  it('a profile answers to its url only', () => {
    expect(registry.resolve(`${U}impostor`)).toBe(impostor);
    expect(registry.versions('Thing')).toEqual([thing5, thing4]);
  });
});

describe('createRegistry: packages', () => {
  const a = profile('Same', 'Thing', { version: '1.0.0', description: 'from near' });
  const b = profile('Same', 'Thing', { version: '1.0.0', description: 'from far' });
  const asks = profile('Asks', 'Thing', { base: `${U}Same` });

  it('the same url and version in two packages: the closest by dependencies wins', () => {
    const registry = createRegistry({
      packages: [
        pkg('far#1.0.0', [b]),
        pkg('near#1.0.0', [a]),
        pkg('middle#1.0.0', [], { far: '1.0.0' }),
        pkg('asks#1.0.0', [asks], { middle: '1.0.0', near: '1.0.0' }),
      ],
    });
    expect(registry.resolve(`${U}Same`, asks)).toBe(a);
    // Nobody is closer: the package listed first.
    expect(registry.resolve(`${U}Same`)).toBe(b);
  });

  it('a dependency `4.0.x` is the highest patch version that is loaded', () => {
    const t0 = schema('Thing', { version: '4.0.0' });
    const t1 = schema('Thing', { version: '4.0.1' });
    const t5 = schema('Thing', { version: '5.0.0' });
    const on = profile('On', 'Thing', { base: `${U}Thing` });
    const registry = createRegistry({
      packages: [
        pkg('core#4.0.0', [t0]),
        pkg('core#4.0.1', [t1]),
        pkg('core#5.0.0', [t5]),
        pkg('ig#1.0.0', [on], { core: '4.0.x' }),
      ],
    });
    expect(registry.resolve(`${U}Thing`, on)).toBe(t1);
    expect(registry.missing).toEqual([]);
  });

  it('`missing` lists dependencies that are not loaded', () => {
    const registry = createRegistry({
      packages: [pkg('ig#1.0.0', [asks], { core: '4.0.1', 'hl7.terminology': '6.2.0' })],
    });
    expect(registry.missing).toEqual([
      { package: 'ig#1.0.0', dependency: 'core#4.0.1' },
      { package: 'ig#1.0.0', dependency: 'hl7.terminology#6.2.0' },
    ]);
  });

  it('a package listed twice, an unknown root: an error at once', () => {
    expect(() => createRegistry({ packages: [pkg('a#1', []), pkg('a#1', [])] })).toThrow(
      'fhirschema registry: package a#1 is listed twice',
    );
    expect(() => createRegistry({ packages: [pkg('a#1', [])], root: ['b#1'] })).toThrow(
      'fhirschema registry: root package b#1 is not among the packages',
    );
  });
});

// ─── with the validator ───────────────────────────────────────────────────────

describe('validate() with a registry of packages', () => {
  const Thing = schema('Thing', {
    version: '1.0.0',
    elements: {
      resourceType: { type: 'code' },
      meta: { elements: { profile: { type: 'canonical', array: true } } },
      code: { type: 'code' },
      note: { type: 'string' },
      part: { type: 'Part' },
    },
  });
  const part = (version: string, required: string[]) =>
    schema('Part', {
      version,
      kind: 'complex-type',
      class: 'type',
      elements: { a: { type: 'string' }, b: { type: 'string' } },
      required,
    });
  const base = (version: string, required: string[]) =>
    profile('Base', 'Thing', { version, base: `${U}Thing`, required });
  const Leaf = profile('Leaf', 'Thing', { version: '1.0.0', base: `${U}Base` });

  const packages = (leafDependsOn: string): RegistryPackage[] => [
    pkg('core#1.0.0', [Thing, part('1.0.0', ['a'])]),
    pkg('core#2.0.0', [schema('Thing', { ...Thing, version: '2.0.0' }), part('2.0.0', ['b'])]),
    pkg('base#1.0.0', [base('1.0.0', ['note'])], { core: '1.0.0' }),
    pkg('base#2.0.0', [base('2.0.0', ['code'])], { core: '1.0.0' }),
    pkg('leaf#1.0.0', [Leaf], { base: leafDependsOn, core: '1.0.0' }),
  ];
  const codes = async (options: Parameters<typeof createRegistry>[0], data: unknown) => {
    const registry = createRegistry(options);
    const result = await validate({ resolve: registry.resolve }, [], data, { fhirpath: false });
    return result.issues.map((i) => `${i.code} ${i.path.join('.')}`);
  };
  const leaf = { resourceType: 'Thing', meta: { profile: [`${U}Leaf`] } };

  it('`base` without a version: the version the package of the profile depends on', async () => {
    expect(await codes({ packages: packages('1.0.0'), root: ['leaf#1.0.0'] }, leaf)).toEqual([
      'fs301 note',
    ]);
    expect(await codes({ packages: packages('2.0.0'), root: ['leaf#1.0.0'] }, leaf)).toEqual([
      'fs301 code',
    ]);
  });

  it('`meta.profile` without a version: the root packages, else the latest', async () => {
    const data = { resourceType: 'Thing', meta: { profile: [`${U}Base`] } };
    expect(await codes({ packages: packages('1.0.0'), root: ['leaf#1.0.0'] }, data)).toEqual([
      'fs301 note',
    ]);
    expect(await codes({ packages: packages('1.0.0') }, data)).toEqual(['fs301 code']);
  });

  it('the type of an element: from the core of the schema that names it', async () => {
    const withB = { resourceType: 'Thing', part: { b: 'x' } };
    const withA = { resourceType: 'Thing', part: { a: 'x' } };
    // Root leaf → core 1.0.0: `Thing` 1.0.0 names `Part`, and in its package `a` is required.
    const rooted = { packages: packages('1.0.0'), root: ['leaf#1.0.0'] };
    expect(await codes(rooted, withB)).toEqual(['fs301 part.a']);
    expect(await codes(rooted, withA)).toEqual([]);
    // No root: `resourceType` means the latest `Thing` (2.0.0), and the `Part` of its package.
    const latest = { packages: packages('1.0.0') };
    expect(await codes(latest, withB)).toEqual([]);
    expect(await codes(latest, withA)).toEqual(['fs301 part.b']);
  });

  it('a schema of another package names a type: the core that package depends on', async () => {
    // `Holder` is the only version of itself; the latest `Part` is 2.0.0, but the package
    // of `Holder` depends on core 1.0.0. The element is nested, so the node of `inner.part`
    // has to know which schema it is written in.
    const Holder = schema('Holder', {
      elements: {
        resourceType: { type: 'code' },
        part: { type: 'Part' },
        inner: { elements: { part: { type: 'Part' } } },
      },
    });
    const all = [...packages('1.0.0'), pkg('holder#1.0.0', [Holder], { core: '1.0.0' })];
    const data = { resourceType: 'Holder', part: { b: 'x' }, inner: { part: { b: 'x' } } };
    expect(await codes({ packages: all }, data)).toEqual(['fs301 part.a', 'fs301 inner.part.a']);
  });

  it('a pinned version that is not loaded stays an error', async () => {
    const pinned = profile('Pinned', 'Thing', { base: `${U}Base|3.0.0` });
    const all = [...packages('1.0.0'), pkg('pinned#1.0.0', [pinned], { base: '2.0.0' })];
    const registry = createRegistry({ packages: all, root: ['pinned#1.0.0'] });
    const result = await validate(
      { resolve: registry.resolve },
      [],
      { resourceType: 'Thing', meta: { profile: [`${U}Pinned`] } },
      { fhirpath: false },
    );
    expect(result.issues.map((i) => `${i.code} ${i.expected} got ${i.got}`)).toEqual([
      `fs701 ${U}Base|3.0.0 got ${U}Base|2.0.0`,
    ]);
  });
});

// US Core 3.1.0 requires Patient.gender; 8.0.0 does not.
const REAL = ['hl7.fhir.r4.core', 'hl7.fhir.us.core@3.1.0', 'hl7.fhir.us.core@8.0.0'];
describe.skipIf(!REAL.every(packageFixturesAvailable))(
  'on real packages (R4 + two US Core)',
  () => {
    const UC = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient';
    const mine = (name: string) =>
      ({
        url: `http://example.org/StructureDefinition/${name}`,
        name,
        type: 'Patient',
        kind: 'resource',
        class: 'profile',
        derivation: 'constraint',
        base: UC,
      }) as FHIRSchema;
    const core = { 'hl7.fhir.r4.core': '4.0.1' };
    const registry = () =>
      createRegistry({
        packages: [
          pkg('hl7.fhir.r4.core#4.0.1', loadPackageFixtures('hl7.fhir.r4.core')),
          pkg('hl7.fhir.us.core#3.1.0', loadPackageFixtures('hl7.fhir.us.core@3.1.0'), core),
          pkg('hl7.fhir.us.core#8.0.0', loadPackageFixtures('hl7.fhir.us.core@8.0.0'), core),
          pkg('old.ig#1.0.0', [mine('OldPatient')], { ...core, 'hl7.fhir.us.core': '3.1.0' }),
          pkg('new.ig#1.0.0', [mine('NewPatient')], { ...core, 'hl7.fhir.us.core': '8.0.0' }),
        ],
      });
    const patient = (profileName: string) => ({
      resourceType: 'Patient',
      meta: { profile: [`http://example.org/StructureDefinition/${profileName}`] },
      identifier: [{ system: 'http://example.org/mrn', value: '1' }],
      name: [{ family: 'Shaw' }],
    });
    const required = async (data: unknown) => {
      const r = await validate({ resolve: registry().resolve }, [], data, { fhirpath: false });
      return r.issues.filter((i) => i.code === 'fs301').map((i) => i.path.join('.'));
    };

    it('the same `base` url means the US Core each IG depends on', async () => {
      expect(await required(patient('OldPatient'))).toEqual(['gender']);
      expect(await required(patient('NewPatient'))).toEqual([]);
    });

    it('a pinned `meta.profile` picks its version; an unpinned one the latest', async () => {
      const direct = (ref: string) => ({ ...patient('x'), meta: { profile: [ref] } });
      expect(await required(direct(`${UC}|3.1.0`))).toEqual(['gender']);
      expect(await required(direct(`${UC}|8.0.0`))).toEqual([]);
      expect(await required(direct(UC))).toEqual([]);
    });
  },
);
