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

  it('what the caller has is not asked for; each url is asked once', async () => {
    const { manager, calls } = managerOf({
      [PROFILE]: { sd: profileSd, pkg: MY },
      [EXT]: { sd: extSd, pkg: MY },
    });
    await loadReferenced({
      manager,
      resource: { ...patient, extension: [{ url: EXT }, { url: EXT }] },
      have: (url) => isCore(url) || url === BASE,
    });
    expect(calls.map((c) => c.url)).toEqual([PROFILE, EXT]);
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
