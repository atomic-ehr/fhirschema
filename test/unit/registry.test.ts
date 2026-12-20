import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { type Context, createCache, validate } from '../../src/index';
import { fromSchemas, type PackageManager } from '../../src/validator/source';
import { compareVersions, generateSnapshot, snapshotSchema } from '../../src/index';
import { createRegistry, type Registry, type RegistryPackage } from '../../src/validator/registry';
import {
  loadPackageFixtures,
  loadRegistryPackage,
  packageFixturesAvailable,
  registryPackageAvailable,
} from '../test-helpers';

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

// This file tests the registry itself — how it picks a version by the dependencies of a
// package — so the validator is given the registry's answers, as FSH gives them
// (src/fsh/index.ts). No package manager stands behind it.
const NO_PACKAGE_MANAGER: PackageManager = {
  resolveEntry: async (url) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
  read: async (entry) => {
    throw Object.assign(new Error(`Unknown reference: ${entry.id}`), { code: 'INVALID_REFERENCE' });
  },
};
const over = (registry: Registry, fhirpath?: false): Context => ({
  fcm: NO_PACKAGE_MANAGER,
  fhirschema: { resolve: fromSchemas(registry) },
  cache: createCache(),
  ...(fhirpath === false ? { fhirpath: false } : {}),
});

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

describe('createRegistry: package names and a closed set of packages', () => {
  const base1 = profile('Base', 'Thing', { version: '1.0.0' });
  const base2 = profile('Base', 'Thing', { version: '2.0.0' });
  const asks = profile('Asks', 'Thing', { base: `${U}Base` });

  it('package names are compared without case (`KBV.Basis` names `kbv.basis`)', () => {
    const registry = createRegistry({
      packages: [
        pkg('kbv.basis#1.0.0', [base1]),
        pkg('kbv.basis#2.0.0', [base2]),
        pkg('Asks.IG#1.0.0', [asks], { 'KBV.Basis': '1.0.0' }),
      ],
      root: ['asks.ig#1.0.0'],
    });
    expect(registry.missing).toEqual([]);
    expect(registry.resolve(`${U}Base`, asks)).toBe(base1);
    expect(registry.resolve(`${U}Base`)).toBe(base1);
    const copy = { ...asks, package_name: 'ASKS.ig', package_version: '1.0.0' } as FHIRSchema;
    expect(registry.resolve(`${U}Base`, copy)).toBe(base1);
    expect(() => createRegistry({ packages: [pkg('a.b#1', []), pkg('A.B#1', [])] })).toThrow(
      'fhirschema registry: package A.B#1 is listed twice',
    );
  });

  describe('`fallback: false`', () => {
    // `asks` depends on a package that is not loaded; `Base` is loaded from elsewhere.
    const packages = [pkg('base#2.0.0', [base2]), pkg('asks#1.0.0', [asks], { base: '1.0.0' })];

    it('by default the latest of everything answers, and `missing` tells', () => {
      const registry = createRegistry({ packages });
      expect(registry.resolve(`${U}Base`, asks)).toBe(base2);
      expect(registry.missing).toEqual([{ package: 'asks#1.0.0', dependency: 'base#1.0.0' }]);
    });

    it('off: a reference of a package is answered by its dependencies or not at all', () => {
      const registry = createRegistry({ packages, fallback: false });
      expect(registry.resolve(`${U}Base`, asks)).toBeUndefined();
      // A pinned version has nothing to choose: that version, wherever it is loaded.
      expect(registry.resolve(`${U}Base|2.0.0`, asks)).toBe(base2);
      expect(registry.resolve(`${U}Base|1.0.0`, asks)).toBeUndefined();
      // A reference written in data has no package to be closed in.
      expect(registry.resolve(`${U}Base`)).toBe(base2);
      // What the package does have is found as before.
      expect(registry.resolve(`${U}Asks`, asks)).toBe(asks);
    });

    it('the validator then reports the base as not found', async () => {
      const Thing = schema('Thing', {
        elements: { meta: { elements: { profile: { type: 'canonical', array: true } } } },
      });
      const registry = createRegistry({
        packages: [...packages, pkg('core#1.0.0', [Thing])],
        fallback: false,
      });
      const data = { resourceType: 'Thing', meta: { profile: [`${U}Asks`] } };
      const result = await validate(over(registry, false), data);
      expect(result.issues.map((i) => `${i.code} ${i.expected}`)).toEqual([`fs701 ${U}Base`]);
    });
  });
});

// ─── with the converter ───────────────────────────────────────────────────────

describe('the converter passes the referring definition to the resolver', () => {
  it('snapshotSchema: `base` is resolved from the schema it is written in', () => {
    const base1 = profile('Base', 'Thing', { version: '1.0.0', required: ['note'] });
    const base2 = profile('Base', 'Thing', { version: '2.0.0', required: ['code'] });
    const leaf = profile('Leaf', 'Thing', { base: `${U}Base` });
    const registry = createRegistry({
      packages: [
        pkg('base#1.0.0', [base1]),
        pkg('base#2.0.0', [base2]),
        pkg('leaf#1.0.0', [leaf], { base: '1.0.0' }),
      ],
    });
    expect(snapshotSchema(leaf, { resolve: registry.resolve }).required).toEqual(['note']);
    // A resolver that takes the url alone still works: it gets the latest here.
    const byUrl = (ref: string) => registry.resolve(ref);
    expect(snapshotSchema(leaf, { resolve: byUrl }).required).toEqual(['code']);
  });

  it('generateSnapshot: `from` is the definition the reference is written in', async () => {
    const sd = (name: string, more: Partial<StructureDefinition>): StructureDefinition =>
      ({
        resourceType: 'StructureDefinition',
        url: `${U}${name}`,
        name,
        kind: 'resource',
        abstract: false,
        type: 'Thing',
        ...more,
      }) as StructureDefinition;
    const Thing = sd('Thing', {
      derivation: 'specialization',
      differential: {
        element: [
          { path: 'Thing' },
          { path: 'Thing.note', min: 0, max: '1', type: [{ code: 'Note' }] },
        ],
      },
    });
    const base = (version: string, min: number) =>
      sd('Base', {
        version,
        derivation: 'constraint',
        baseDefinition: `${U}Thing`,
        differential: { element: [{ path: 'Thing.note', min }] },
      });
    const leaf = sd('Leaf', {
      derivation: 'constraint',
      baseDefinition: `${U}Base`,
      // A child of `note` is constrained, so the type of `note` has to be looked up.
      differential: {
        element: [
          { path: 'Thing.note', short: 'leaf' },
          { path: 'Thing.note.text', min: 1 },
        ],
      },
    });
    const Note = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Note',
      name: 'Note',
      kind: 'complex-type',
      abstract: false,
      type: 'Note',
      derivation: 'specialization',
      differential: {
        element: [
          { path: 'Note' },
          { path: 'Note.text', min: 0, max: '1', type: [{ code: 'string' }] },
        ],
      },
    } as StructureDefinition;
    const asked: string[] = [];
    const resolver = (input: { canonical: string; from?: StructureDefinition }) => {
      const what = input.canonical.startsWith(U) ? input.canonical.slice(U.length) : 'type';
      asked.push(`${what} from ${input.from?.name}`);
      if (input.canonical === `${U}Thing`) return Thing;
      if (input.canonical === Note.url) return Note;
      // Two versions of `Base`: which one depends on who asks.
      if (input.canonical === `${U}Base`)
        return input.from?.name === 'Leaf' ? base('1', 1) : base('2', 0);
      return undefined;
    };
    const out = await generateSnapshot(leaf, { resolver });
    const note = out.snapshot?.element.find((e) => e.path === 'Thing.note');
    expect(note?.min).toBe(1);
    expect(asked.filter((line) => !line.startsWith('type'))).toEqual([
      'Base from Leaf',
      'Thing from Base',
    ]);
    // The type of an element: asked for from the definition the snapshot is made for.
    expect([...new Set(asked.filter((line) => line.startsWith('type')))]).toEqual([
      'type from Leaf',
    ]);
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
    const result = await validate(over(registry, false), data);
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
    const result = await validate(over(registry, false), {
      resourceType: 'Thing',
      meta: { profile: [`${U}Pinned`] },
    });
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
      const r = await validate(over(registry(), false), data);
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

const WITH_PACKAGE_JSON = [
  'hl7.fhir.r4.core',
  'hl7.fhir.r5.core',
  'hl7.fhir.us.core@3.1.0',
  'hl7.fhir.us.core@8.0.0',
  'hl7.fhir.uv.ips@1.1.0',
];
describe.skipIf(!WITH_PACKAGE_JSON.every(registryPackageAvailable))(
  'on real packages with their own package.json',
  () => {
    // Read once: the registry knows the package of a schema by the object it was given.
    let loaded: RegistryPackage[] | undefined;
    const packages = () => {
      loaded ??= WITH_PACKAGE_JSON.map(loadRegistryPackage);
      return loaded;
    };
    const registry = () => createRegistry({ packages: packages() });
    const H = 'http://hl7.org/fhir/StructureDefinition/';
    const find = (name: string, version: string, url: string) =>
      packages()
        .find((p) => p.name === name && p.version === version)
        ?.schemas.find((s) => s.url === url) as FHIRSchema;

    it('dependencies come from package.json; the ones that are not loaded are listed', () => {
      const missing = registry().missing.map((m) => `${m.package} → ${m.dependency}`);
      expect(missing).toContain('hl7.fhir.us.core#8.0.0 → hl7.terminology.r4#6.4.0');
      expect(missing).toContain('hl7.fhir.uv.ips#1.1.0 → fhir.dicom#2022.4.20221006');
      expect(missing.filter((line) => line.includes('core#4.0.1'))).toEqual([]);
    });

    it('a profile of an R4 guide gets the R4 core although R5 is loaded and later', () => {
      const r = registry();
      const ips = find(
        'hl7.fhir.uv.ips',
        '1.1.0',
        'http://hl7.org/fhir/uv/ips/StructureDefinition/Patient-uv-ips',
      );
      expect(r.resolve('Patient')?.version).toBe('5.0.0');
      expect(r.resolve('Patient', ips)?.version).toBe('4.0.1');
      expect(r.resolve(`${H}HumanName`, ips)?.version).toBe('4.0.1');
    });

    it('the FHIRPath engine gets the same core as the resource: per-1 of R4, not of R5', async () => {
      // Dates of different precision: R4 `start <= end` cannot be decided (an error, as in
      // the Java validator); R5 compares `lowBoundary()` / `highBoundary()` and passes.
      const data = {
        resourceType: 'Patient',
        address: [{ period: { start: '2020', end: '2020-05' } }],
      };
      const per1 = async (root: string[] | undefined) => {
        const r = createRegistry({ packages: packages(), ...(root ? { root } : {}) });
        const result = await validate(over(r), data);
        return result.issues.filter((i) => i.rule?.key === 'per-1').map((i) => i.code);
      };
      expect(await per1(['hl7.fhir.us.core#3.1.0'])).toEqual(['fs601']);
      expect(await per1(undefined)).toEqual([]);
    });

    it('a US Core profile refers to the US Core of its own release', () => {
      const r = registry();
      const UC = 'http://hl7.org/fhir/us/core/StructureDefinition/';
      const old = find('hl7.fhir.us.core', '3.1.0', `${UC}us-core-encounter`);
      const recent = find('hl7.fhir.us.core', '8.0.0', `${UC}us-core-encounter`);
      expect(r.resolve(`${UC}us-core-patient`, old)?.version).toBe('3.1.0');
      expect(r.resolve(`${UC}us-core-patient`, recent)?.version).toBe('8.0.0');
    });
  },
);
