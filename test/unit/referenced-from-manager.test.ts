// loadReferenced (DESIGN.md §11.2): the definitions a resource refers to, asked of a
// package manager by the shape CanonicalSource. No network: the manager here is a Map.

import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import {
  type CanonicalSource,
  createRegistry,
  loadReferenced,
  refsOfData,
  refsOfSchema,
  translate,
  validate,
} from '../../src/index';
import { loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

const BASE = 'http://example.org/fhir/StructureDefinition/base-patient';
const PROFILE = 'http://example.org/fhir/StructureDefinition/my-patient';
const EXT = 'http://example.org/fhir/StructureDefinition/my-ext';
const CORE_PATIENT = 'http://hl7.org/fhir/StructureDefinition/Patient';

const sd = (s: Partial<StructureDefinition> & { url: string }): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    name: s.url.split('/').pop(),
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    derivation: 'constraint',
    ...s,
  }) as StructureDefinition;

const baseSd = sd({
  url: BASE,
  version: '1.0.0',
  baseDefinition: CORE_PATIENT,
  differential: {
    element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.gender', path: 'Patient.gender', min: 1 },
    ],
  },
});
const profileSd = sd({
  url: PROFILE,
  version: '2.0.0',
  baseDefinition: BASE,
  differential: {
    element: [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      {
        id: 'Patient.extension:e',
        path: 'Patient.extension',
        sliceName: 'e',
        type: [{ code: 'Extension', profile: [EXT] }],
      },
    ],
  },
});
const extSd = sd({
  url: EXT,
  version: '2.0.0',
  type: 'Extension',
  kind: 'complex-type',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
  context: [{ type: 'element', expression: 'Patient' }],
  differential: {
    element: [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.url', path: 'Extension.url', fixedUri: EXT },
    ],
  },
});

type Held = { sd: unknown; pkg: { name: string; version: string } };

// A manager over a map: url (and url|version) → the resource and its package; a miss
// throws, as fcm does. Every call is recorded.
function managerOf(held: Record<string, Held>) {
  const calls: Array<{ url: string; options?: unknown }> = [];
  const find = (url: string, options?: { version?: string }) => {
    const h = held[options?.version ? `${url}|${options.version}` : url] ?? held[url];
    if (!h) throw new Error(`Cannot resolve canonical URL: ${url}`);
    return h;
  };
  const manager: CanonicalSource = {
    async resolveEntry(url, options) {
      calls.push({ url, options });
      const h = find(url, options);
      return { url, package: h.pkg };
    },
    async resolve(url, options) {
      return find(url, options).sd;
    },
  };
  return { manager, calls };
}

const MY = { name: 'my.ig', version: '2.0.0' };
const BASE_PKG = { name: 'base.ig', version: '1.0.0' };
const isCore = (url: string) => url.startsWith('http://hl7.org/fhir/StructureDefinition/');
const patient = { resourceType: 'Patient', meta: { profile: [PROFILE] } };

describe('what loadReferenced asks for', () => {
  it('meta.profile and extension urls of the resource and of resources in it', () => {
    expect(
      refsOfData({
        resourceType: 'Bundle',
        meta: { profile: [PROFILE] },
        entry: [
          { resource: { resourceType: 'Patient', extension: [{ url: EXT }, { url: 'short' }] } },
        ],
      }),
    ).toEqual([PROFILE, EXT]);
  });

  it('base, profiles of types and extension slices of a schema', () => {
    expect(refsOfSchema(translate(profileSd))).toEqual([BASE, EXT]);
    const s = {
      url: 'x',
      elements: {
        a: { profiles: [{ schema: 'http://a' }] },
        b: { elementReference: { profile: { schema: 'http://b' } } },
      },
    };
    expect(refsOfSchema(s as never)).toEqual(['http://a', 'http://b']);
  });
});

describe('loadReferenced: from a package manager', () => {
  it('the profile, its base and its extension, each in its package', async () => {
    const { manager } = managerOf({
      [PROFILE]: { sd: profileSd, pkg: MY },
      [EXT]: { sd: extSd, pkg: MY },
      [BASE]: { sd: baseSd, pkg: BASE_PKG },
    });
    const r = await loadReferenced({ manager, resource: patient, have: isCore });
    expect(r.notFound).toEqual([]);
    expect(r.packages.map((p) => [`${p.name}#${p.version}`, p.schemas.map((s) => s.url)])).toEqual([
      ['my.ig#2.0.0', [PROFILE, EXT]],
      ['base.ig#1.0.0', [BASE]],
    ]);
  });

  it('what the caller has is not asked for; a url is asked once per package it is written in', async () => {
    const { manager, calls } = managerOf({
      [PROFILE]: { sd: profileSd, pkg: MY },
      [EXT]: { sd: extSd, pkg: MY },
    });
    await loadReferenced({
      manager,
      resource: { ...patient, extension: [{ url: EXT }, { url: EXT }] },
      have: (url) => isCore(url) || url === BASE,
    });
    // From the data (twice) — once; from my.ig — once more, in its context.
    expect(
      calls.map((c) => [c.url, (c.options as { sourceContext?: unknown })?.sourceContext]),
    ).toEqual([
      [PROFILE, undefined],
      [EXT, undefined],
      [EXT, { package: MY }],
    ]);
  });

  it('a reference written in a package is asked in the context of that package', async () => {
    const { manager, calls } = managerOf({
      [PROFILE]: { sd: profileSd, pkg: MY },
      [EXT]: { sd: extSd, pkg: MY },
      [BASE]: { sd: baseSd, pkg: BASE_PKG },
    });
    await loadReferenced({ manager, resource: patient, have: isCore });
    expect(calls.find((c) => c.url === BASE)?.options).toEqual({ sourceContext: { package: MY } });
    expect(calls.find((c) => c.url === PROFILE)?.options).toEqual({});
  });

  it('url|version is asked with the version', async () => {
    const { manager, calls } = managerOf({ [`${PROFILE}|2.0.0`]: { sd: profileSd, pkg: MY } });
    await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [`${PROFILE}|2.0.0`] } },
      have: (u) => u !== `${PROFILE}|2.0.0`,
    });
    expect(calls[0]).toEqual({ url: PROFILE, options: { version: '2.0.0' } });
  });

  it('a miss and a resource that is not a StructureDefinition: not found', async () => {
    const { manager } = managerOf({
      [PROFILE]: { sd: { resourceType: 'ValueSet', url: PROFILE }, pkg: MY },
    });
    const r = await loadReferenced({
      manager,
      resource: {
        resourceType: 'Patient',
        meta: { profile: [PROFILE, 'http://nowhere.test/x'] },
      },
    });
    expect(r.packages).toEqual([]);
    expect(r.notFound).toEqual([PROFILE, 'http://nowhere.test/x']);
  });

  it('an entry with no package: not found', async () => {
    const manager: CanonicalSource = {
      resolveEntry: async () => ({ url: PROFILE }),
      resolve: async () => profileSd,
    };
    expect((await loadReferenced({ manager, resource: patient, have: isCore })).notFound).toEqual([
      PROFILE,
    ]);
  });
});

const R4 = 'hl7.fhir.r4.core';
describe.skipIf(!packageFixturesAvailable(R4))('loadReferenced on the R4 core', () => {
  it('before: fs701; after registry.with: the profile applies', async () => {
    const registry = createRegistry({
      packages: [{ name: R4, version: '4.0.1', schemas: loadPackageFixtures(R4) }],
    });
    const before = await validate({ resolve: registry.resolve }, [], patient, { strict: true });
    expect(before.issues.map((i) => i.code)).toContain('fs701');
    const { manager } = managerOf({
      [PROFILE]: { sd: profileSd, pkg: MY },
      [EXT]: { sd: extSd, pkg: MY },
      [BASE]: { sd: baseSd, pkg: BASE_PKG },
    });
    const r = await loadReferenced({
      manager,
      resource: patient,
      have: (url) => registry.resolve(url) !== undefined,
    });
    const after = await validate({ resolve: registry.with(r.packages).resolve }, [], patient, {
      strict: true,
    });
    expect(after.issues.map((i) => i.code)).not.toContain('fs701');
    expect(after.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender')).toBe(
      true,
    );
  });
});

// --- review of bd0d749: the package a reference is written in chooses its version ---------

const PA = 'http://example.org/fhir/StructureDefinition/profile-a';
const PC = 'http://example.org/fhir/StructureDefinition/profile-c';
const PB = 'http://example.org/fhir/StructureDefinition/shared-base';
const A1 = { name: 'a', version: '1' };
const C1 = { name: 'c', version: '1' };
const AC1 = { name: 'ac', version: '1' };
const B1 = { name: 'b', version: '1' };
const B2 = { name: 'b', version: '2' };
const onBase = (url: string) =>
  sd({
    url,
    version: '1',
    baseDefinition: PB,
    differential: { element: [{ id: 'Patient', path: 'Patient' }] },
  });
const sharedBase = (version: string) =>
  sd({
    url: PB,
    version,
    baseDefinition: CORE_PATIENT,
    differential: { element: [{ id: 'Patient', path: 'Patient' }] },
  });

// A manager that answers PB by the package the reference is written in, as fcm does with
// sourceContext: from package a the base is b#1, from package c it is b#2.
function contextManager(home: { a: typeof A1; c: typeof C1 }) {
  const calls: Array<{ url: string; within?: string }> = [];
  const answer = (url: string, options?: { sourceContext?: { package?: { name: string } } }) => {
    if (url === PA) return { sd: onBase(PA), pkg: home.a };
    if (url === PC) return { sd: onBase(PC), pkg: home.c };
    if (url === PB) {
      const from = options?.sourceContext?.package?.name;
      return from === 'c' ? { sd: sharedBase('2'), pkg: B2 } : { sd: sharedBase('1'), pkg: B1 };
    }
    throw new Error(`Cannot resolve canonical URL: ${url}`);
  };
  const manager: CanonicalSource = {
    async resolveEntry(url, options) {
      calls.push({ url, within: options?.sourceContext?.package?.name });
      return { url, package: answer(url, options).pkg };
    },
    async resolve(url, options) {
      return answer(url, options).sd;
    },
  };
  return { manager, calls };
}

const keysOf = (r: { packages: Array<{ name: string; version: string }> }) =>
  r.packages.map((p) => `${p.name}#${p.version}`).sort();

describe('loadReferenced: a url is asked once per package it is written in', () => {
  it('two profiles on two versions of one base get both, whatever the order', async () => {
    for (const order of [
      [PA, PC],
      [PC, PA],
    ]) {
      const { manager, calls } = contextManager({ a: A1, c: C1 });
      const r = await loadReferenced({
        manager,
        resource: { resourceType: 'Patient', meta: { profile: order } },
        have: isCore,
      });
      expect(keysOf(r)).toEqual(['a#1', 'b#1', 'b#2', 'c#1']);
      expect(
        calls
          .filter((c) => c.url === PB)
          .map((c) => c.within)
          .sort(),
      ).toEqual(['a', 'c']);
    }
  });

  it('what the manager answered becomes a dependency, so the registry finds that version', async () => {
    const { manager } = contextManager({ a: A1, c: C1 });
    const r = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA, PC] } },
      have: isCore,
    });
    expect(r.packages.find((p) => p.name === 'a')?.dependencies).toEqual({ b: '1' });
    expect(r.packages.find((p) => p.name === 'c')?.dependencies).toEqual({ b: '2' });
    const reg = createRegistry({ packages: r.packages });
    const a = reg.resolve(PA);
    const c = reg.resolve(PC);
    expect(reg.resolve(PB, a)?.version).toBe('1');
    expect(reg.resolve(PB, c)?.version).toBe('2');
  });

  it('a definition the manager returns twice is kept and walked once', async () => {
    const { manager, calls } = contextManager({ a: AC1, c: AC1 });
    const r = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA, PC] } },
      have: isCore,
    });
    const ac = r.packages.find((p) => p.name === 'ac');
    expect(ac?.schemas.map((s) => s.url)).toEqual([PA, PC]);
    expect(r.packages.find((p) => p.name === 'b')?.schemas).toHaveLength(1);
    expect(calls.filter((c) => c.url === PB)).toHaveLength(1);
  });

  it('have is told the package a reference is written in', async () => {
    const { manager } = contextManager({ a: A1, c: C1 });
    const seen: Array<[string, string | undefined]> = [];
    await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA] } },
      have: (url, within) => {
        seen.push([url, within?.name]);
        return isCore(url);
      },
    });
    expect(seen).toContainEqual([PA, undefined]);
    expect(seen).toContainEqual([PB, 'a']);
  });
});

describe('registry.with: one package that comes back with other definitions', () => {
  it('two loads of one package join: both definitions resolve, the old registry is untouched', async () => {
    const { manager } = contextManager({ a: AC1, c: AC1 });
    const first = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA] } },
      have: isCore,
    });
    const second = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PC] } },
      have: (url) => isCore(url) || url === PB,
    });
    const reg = createRegistry({ packages: first.packages });
    const next = reg.with(second.packages);
    expect(next.resolve(PA)?.url).toBe(PA);
    expect(next.resolve(PC)?.url).toBe(PC);
    expect(reg.resolve(PC)).toBeUndefined();
    expect(first.packages.find((p) => p.name === 'ac')?.schemas).toHaveLength(1);
  });

  it('a definition already in the package is not added twice', async () => {
    const { manager } = contextManager({ a: AC1, c: AC1 });
    const first = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA] } },
      have: isCore,
    });
    const reg = createRegistry({ packages: first.packages }).with(first.packages);
    expect(reg.versions(PA)).toHaveLength(1);
  });
});

describe('loadReferenced: what the review of the fixes asked for', () => {
  const onBaseIn = (url: string) => onBase(url);
  const plain = () =>
    managerOf({
      [PA]: { sd: onBaseIn(PA), pkg: A1 },
      [PC]: { sd: onBaseIn(PC), pkg: C1 },
      [PB]: { sd: sharedBase('1'), pkg: B1 },
    });

  it('a package does not depend on itself', async () => {
    const { manager } = managerOf({
      [PROFILE]: { sd: profileSd, pkg: MY },
      [EXT]: { sd: extSd, pkg: MY },
      [BASE]: { sd: baseSd, pkg: BASE_PKG },
    });
    const r = await loadReferenced({ manager, resource: patient, have: isCore });
    expect(r.packages.find((p) => p.name === 'my.ig')?.dependencies).toEqual({
      'base.ig': '1.0.0',
    });
  });

  it('the same definition answered from two packages is kept once', async () => {
    const { manager, calls } = plain();
    const r = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA, PC] } },
      have: isCore,
    });
    expect(calls.filter((c) => c.url === PB)).toHaveLength(2);
    expect(r.packages.find((p) => p.name === 'b')?.schemas).toHaveLength(1);
  });

  it('a url missing from two packages is not found once', async () => {
    const { manager } = managerOf({
      [PA]: { sd: onBaseIn(PA), pkg: A1 },
      [PC]: { sd: onBaseIn(PC), pkg: C1 },
    });
    const r = await loadReferenced({
      manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA, PC] } },
      have: isCore,
    });
    expect(r.notFound).toEqual([PB]);
  });
});

describe('registry.with: dependencies that come later', () => {
  it('a package joined later with its dependencies finds that version', () => {
    const pa = translate(onBase(PA));
    const b1 = translate(sharedBase('1'));
    const b2 = translate(sharedBase('2'));
    const reg = createRegistry({
      packages: [
        { name: 'a', version: '1', schemas: [pa] },
        { name: 'b', version: '1', schemas: [b1] },
        { name: 'b', version: '2', schemas: [b2] },
      ],
    });
    expect(reg.resolve(PB, reg.resolve(PA))?.version).toBe('2');
    const next = reg.with([{ name: 'a', version: '1', schemas: [], dependencies: { b: '1' } }]);
    expect(next.resolve(PB, next.resolve(PA))?.version).toBe('1');
  });
});

// Review of 17aec03: a reference with a version does not choose the version of the same
// url written without one. A and C in one package; A says `base: B` (the manager answers
// b#1), C says `base: B|2` (b#2).
describe('loadReferenced: a pinned reference does not set the version of an unpinned one', () => {
  const onPinnedBase = (url: string) =>
    sd({
      url,
      version: '1',
      baseDefinition: `${PB}|2`,
      differential: { element: [{ id: 'Patient', path: 'Patient' }] },
    });
  const pinned = () =>
    managerOf({
      [PA]: { sd: onBase(PA), pkg: AC1 },
      [PC]: { sd: onPinnedBase(PC), pkg: AC1 },
      [PB]: { sd: sharedBase('1'), pkg: B1 },
      [`${PB}|2`]: { sd: sharedBase('2'), pkg: B2 },
    });

  it('in one call, whatever the order', async () => {
    for (const order of [
      [PA, PC],
      [PC, PA],
    ]) {
      const r = await loadReferenced({
        manager: pinned().manager,
        resource: { resourceType: 'Patient', meta: { profile: order } },
        have: isCore,
      });
      expect(r.packages.find((p) => p.name === 'ac')?.dependencies).toEqual({ b: '1' });
      const reg = createRegistry({ packages: r.packages });
      expect(reg.resolve(PB, reg.resolve(PA))?.version).toBe('1');
      expect(reg.resolve(`${PB}|2`, reg.resolve(PC))?.version).toBe('2');
    }
  });

  it('in two calls joined by with, whatever the order', async () => {
    for (const order of [
      [PA, PC],
      [PC, PA],
    ]) {
      const results = [];
      for (const profile of order) {
        results.push(
          await loadReferenced({
            manager: pinned().manager,
            resource: { resourceType: 'Patient', meta: { profile: [profile] } },
            have: isCore,
          }),
        );
      }
      const reg = createRegistry({ packages: results[0]?.packages ?? [] }).with(
        results[1]?.packages ?? [],
      );
      expect(reg.resolve(PB, reg.resolve(PA))?.version).toBe('1');
      expect(reg.resolve(`${PB}|2`, reg.resolve(PC))?.version).toBe('2');
    }
  });

  it('with fallback: false the pinned version is still found', async () => {
    const r = await loadReferenced({
      manager: pinned().manager,
      resource: { resourceType: 'Patient', meta: { profile: [PA, PC] } },
      have: isCore,
    });
    const reg = createRegistry({ packages: r.packages, fallback: false });
    expect(reg.resolve(PB, reg.resolve(PA))?.version).toBe('1');
    expect(reg.resolve(`${PB}|2`, reg.resolve(PC))?.version).toBe('2');
  });
});
