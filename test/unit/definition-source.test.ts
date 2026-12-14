// Where definitions come from (DESIGN.md §11.2): validate() asks a source, through a
// cache, in rounds. No network: the sources here are Maps, and every question is counted.

import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONVERTER_VERSION } from '../../src/converter';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  cacheKey,
  fileSchemaCache,
  memorySchemaCache,
  refsOfData,
  refsOfSchema,
  sourceOf,
  translate,
  validate,
} from '../../src/index';
import { createRegistry } from '../../src/validator/registry';
import { askMisses, type DefinitionSource, emptyLearned } from '../../src/validator/source';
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
const onBase = (url: string, base: string, version = '1') =>
  sd({
    url,
    version,
    baseDefinition: base,
    differential: { element: [{ id: 'Patient', path: 'Patient' }] },
  });

type Pkg = { name: string; version: string };
type Held = { sd: StructureDefinition | FHIRSchema; pkg: Pkg };
type Call = { url: string; version?: string; within?: string };

// A source over a function: (url, version, the package asking) → what it holds. A miss
// throws, as fcm does. Every question is recorded.
function sourceOver(answer: (url: string, version?: string, within?: string) => Held | undefined) {
  const calls: Call[] = [];
  const source: DefinitionSource = {
    async resolve(url, options) {
      const within = options?.sourceContext?.package?.name;
      calls.push({
        url,
        ...(options?.version ? { version: options.version } : {}),
        ...(within ? { within } : {}),
      });
      const h = answer(url, options?.version, within);
      if (!h) throw new Error(`Cannot resolve canonical URL: ${url}`);
      return { ...h.sd, package_name: h.pkg.name, package_version: h.pkg.version };
    },
  };
  return { source, calls };
}
const asked = (calls: Call[], url: string) => calls.filter((c) => c.url === url);

const MY = { name: 'my.ig', version: '2.0.0' };
const BASE_PKG = { name: 'base.ig', version: '1.0.0' };

describe('what a round asks for', () => {
  it('from the data: meta.profile and extension urls of the resource and of resources in it', () => {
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

  it('from an answer: base, profiles of types, elementReference.profile and extension slices', () => {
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

describe('askMisses: the source, its answers and their closure', () => {
  const held: Record<string, Held> = {
    [PROFILE]: { sd: profileSd, pkg: MY },
    [BASE]: { sd: baseSd, pkg: BASE_PKG },
    [EXT]: { sd: extSd, pkg: MY },
  };
  const plain = () =>
    sourceOver((url) => (url.startsWith('http://example.org/') ? held[url] : undefined));

  it('the profile, its base and its extension, each in its package; core misses are not found', async () => {
    const { source, calls } = plain();
    const learned = emptyLearned();
    const found = await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }]);
    expect(found).toBe(3);
    expect(learned.registry.resolve(PROFILE)?.url).toBe(PROFILE);
    expect(learned.registry.packageOf(learned.registry.resolve(BASE) as FHIRSchema)).toEqual(
      BASE_PKG,
    );
    expect(asked(calls, CORE_PATIENT)).toHaveLength(1);
  });

  it('a reference written in a package is asked in its context; the answer becomes its dependency', async () => {
    const { source, calls } = plain();
    const learned = emptyLearned();
    await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }]);
    expect(asked(calls, BASE)).toEqual([{ url: BASE, within: 'my.ig' }]);
    const profile = learned.registry.resolve(PROFILE) as FHIRSchema;
    expect(learned.registry.resolve(BASE, profile)?.version).toBe('1.0.0');
  });

  it('a url is asked once per package it is written in, also across calls', async () => {
    const { source, calls } = plain();
    const learned = emptyLearned();
    await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }, { ref: PROFILE }]);
    await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }]);
    expect(asked(calls, PROFILE)).toHaveLength(1);
    await askMisses(source, memorySchemaCache(), learned, [
      { ref: PROFILE, within: { name: 'other', version: '1' } },
    ]);
    expect(asked(calls, PROFILE)).toHaveLength(2);
  });

  it('an answer without its package: the package is asked of resolveEntry', async () => {
    const source: DefinitionSource = {
      resolve: async (url) => (url === PROFILE ? { ...profileSd } : undefined) as never,
      resolveEntry: async () => ({ package: MY }),
    };
    const learned = emptyLearned();
    await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }]);
    expect(learned.registry.packageOf(learned.registry.resolve(PROFILE) as FHIRSchema)).toEqual(MY);
  });

  it('a question answered already (by another validation meanwhile) counts as found, asked of nobody', async () => {
    const { source, calls } = plain();
    const learned = emptyLearned();
    learned.answers.set(cacheKey(PROFILE), translate(profileSd));
    expect(await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }])).toBe(1);
    expect(calls).toEqual([]);
  });

  it('url|version is asked with the version', async () => {
    const { source, calls } = plain();
    await askMisses(source, memorySchemaCache(), emptyLearned(), [{ ref: `${BASE}|1.0.0` }]);
    expect(asked(calls, BASE)).toEqual([{ url: BASE, version: '1.0.0' }]);
  });

  it('a pinned reference does not become a dependency of the package it is written in', async () => {
    const PB = 'http://example.org/fhir/StructureDefinition/shared-base';
    const A = 'http://example.org/fhir/StructureDefinition/a';
    const C = 'http://example.org/fhir/StructureDefinition/c';
    const { source } = sourceOver((url, version) => {
      if (url === A) return { sd: onBase(A, PB), pkg: { name: 'ac', version: '1' } };
      if (url === C) return { sd: onBase(C, `${PB}|2`), pkg: { name: 'ac', version: '1' } };
      if (url === PB) {
        const v = version ?? '1';
        return { sd: onBase(PB, CORE_PATIENT, v), pkg: { name: 'b', version: v } };
      }
      return undefined;
    });
    for (const order of [
      [A, C],
      [C, A],
    ]) {
      const learned = emptyLearned();
      await askMisses(
        source,
        memorySchemaCache(),
        learned,
        order.map((ref) => ({ ref })),
      );
      const a = learned.registry.resolve(A) as FHIRSchema;
      expect(learned.registry.resolve(PB, a)?.version).toBe('1');
      expect(learned.registry.resolve(`${PB}|2`)?.version).toBe('2');
    }
  });

  it('a miss, a throw and an answer that is no definition: not found', async () => {
    const { source } = sourceOver((url) =>
      url === PROFILE ? { sd: { resourceType: 'Patient' } as never, pkg: MY } : undefined,
    );
    const learned = emptyLearned();
    expect(
      await askMisses(source, memorySchemaCache(), learned, [{ ref: PROFILE }, { ref: BASE }]),
    ).toBe(0);
    expect(learned.registry.resolve(PROFILE)).toBeUndefined();
  });

  it('the cache answers before the source; the key carries the converter version', async () => {
    const cache = memorySchemaCache();
    const first = plain();
    await askMisses(first.source, cache, emptyLearned(), [{ ref: PROFILE }]);
    const second = plain();
    const learned = emptyLearned();
    await askMisses(second.source, cache, learned, [{ ref: PROFILE }]);
    expect(asked(second.calls, PROFILE)).toHaveLength(0);
    expect(asked(second.calls, BASE)).toHaveLength(0);
    expect(learned.registry.resolve(PROFILE)?.url).toBe(PROFILE);
    expect(cacheKey(PROFILE)).toBe(`${PROFILE} - v${CONVERTER_VERSION}`);
    expect(cacheKey(BASE, MY)).toBe(`${BASE} my.ig#2.0.0 v${CONVERTER_VERSION}`);
  });

  it('fileSchemaCache: one file per key, read back by a new cache over the same folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-cache-'));
    try {
      const first = plain();
      await askMisses(first.source, fileSchemaCache(dir), emptyLearned(), [{ ref: PROFILE }]);
      expect(readdirSync(dir)).toHaveLength(3);
      const second = plain();
      await askMisses(second.source, fileSchemaCache(dir), emptyLearned(), [{ ref: PROFILE }]);
      expect(asked(second.calls, PROFILE)).toHaveLength(0);
      expect(await fileSchemaCache(dir).get(`${PROFILE} - v0`)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const R4 = 'hl7.fhir.r4.core';

describe('validations at once on one context', () => {
  // Each walk keeps its own misses: one validation does not report or ask what another one
  // missed, however they interleave.
  const slow: DefinitionSource = {
    resolve: async () => {
      await Bun.sleep(1);
      return undefined;
    },
  };
  const run = (c: { source: DefinitionSource; settings?: { maxRounds: number } }, t: string) =>
    validate(
      c,
      [],
      { resourceType: t, meta: { profile: [`http://ex/${t}`] } },
      { strict: true, fhirpath: false },
    );
  const keys = (r: { notChecked?: { rule: string; key?: string }[] }) =>
    (r.notChecked ?? [])
      .filter((n) => n.rule === 'profile')
      .map((n) => n.key)
      .sort();

  it('with maxRounds 0, each reports only what it missed itself', async () => {
    const c = { source: slow, settings: { maxRounds: 0 } };
    const [p, o] = await Promise.all([run(c, 'Patient'), run(c, 'Observation')]);
    expect(keys(p)).toEqual(['Patient', 'http://ex/Patient']);
    expect(keys(o)).toEqual(['Observation', 'http://ex/Observation']);
  });
});

describe.skipIf(!packageFixturesAvailable(R4))('validate in rounds, on the R4 core', () => {
  const core = new Map<string, FHIRSchema>();
  if (packageFixturesAvailable(R4)) for (const s of loadPackageFixtures(R4)) core.set(s.url, s);
  const R4PKG = { name: R4, version: '4.0.1' };
  const held: Record<string, Held> = {
    [PROFILE]: { sd: profileSd, pkg: MY },
    [BASE]: { sd: baseSd, pkg: BASE_PKG },
    [EXT]: { sd: extSd, pkg: MY },
  };
  const over = (extra: Record<string, Held> = held) =>
    sourceOver((url) => {
      const c = core.get(url);
      return c ? { sd: c, pkg: R4PKG } : extra[url];
    });
  const patient = { resourceType: 'Patient', meta: { profile: [PROFILE] } };
  const codes = (r: { issues: Array<{ code: string }> }) => r.issues.map((i) => i.code);

  it('the profile is asked, found and applied: gender required by its base', async () => {
    const { source, calls } = over();
    const r = await validate({ source }, [], patient, { strict: true });
    expect(codes(r)).not.toContain('fs701');
    expect(r.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender')).toBe(true);
    expect(asked(calls, PROFILE)).toHaveLength(1);
    // a type missed where a schema of a package refers to it is asked in that package
    expect(asked(calls, CORE_PATIENT).some((c) => c.within !== undefined)).toBe(true);
  });

  it('a type the walk misses inside a schema of a package is asked in that package', async () => {
    const { source, calls } = over();
    await validate({ source }, [], { ...patient, name: [{ family: 'x' }] });
    const humanName = asked(calls, 'http://hl7.org/fhir/StructureDefinition/HumanName');
    expect(humanName.length).toBeGreaterThan(0);
    expect(humanName.every((c) => c.within === R4)).toBe(true);
  });

  it('what is not found is fs701, asked once per validation; the next one asks again', async () => {
    const { source, calls } = over({});
    const ctx = { source };
    expect(codes(await validate(ctx, [], patient, { strict: true }))).toContain('fs701');
    expect(asked(calls, PROFILE)).toHaveLength(1);
    expect(codes(await validate(ctx, [], patient, { strict: true }))).toContain('fs701');
    expect(asked(calls, PROFILE)).toHaveLength(2);
  });

  it('a miss is not kept: when the source has the profile later, the same context finds it', async () => {
    let ready = false;
    const { source } = sourceOver((url) => {
      const c = core.get(url);
      if (c) return { sd: c, pkg: R4PKG };
      return ready ? held[url] : undefined;
    });
    const ctx = { source };
    expect(codes(await validate(ctx, [], patient, { strict: true }))).toContain('fs701');
    ready = true;
    const r = await validate(ctx, [], patient, { strict: true });
    expect(codes(r)).not.toContain('fs701');
    expect(r.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender')).toBe(true);
  });

  it('a second validation with the same context asks nothing that was found', async () => {
    const { source, calls } = over();
    const ctx = { source };
    await validate(ctx, [], patient);
    const before = calls.length;
    await validate(ctx, [], { ...patient, gender: 'male' });
    for (const url of [PROFILE, BASE, EXT, CORE_PATIENT])
      expect(asked(calls.slice(before), url)).toHaveLength(0);
  });

  it('validations at once on one context wait for the same answer', async () => {
    const calls: string[] = [];
    const slow: DefinitionSource = {
      async resolve(url, options) {
        calls.push(url);
        await Bun.sleep(1);
        const c = core.get(url);
        const h = c ? { sd: c, pkg: R4PKG } : held[url];
        if (!h) throw new Error(`Cannot resolve canonical URL: ${url}`);
        void options;
        return { ...h.sd, package_name: h.pkg.name, package_version: h.pkg.version };
      },
    };
    const ctx = { source: slow };
    const all = await Promise.all(
      [1, 2, 3].map(() => validate(ctx, [], patient, { strict: true })),
    );
    for (const r of all) {
      expect(codes(r)).not.toContain('fs701');
      expect(r.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender')).toBe(true);
    }
    expect(calls.filter((u) => u === PROFILE)).toHaveLength(1);
  });

  it('an answer is kept for its exact question: P|2 does not answer P', async () => {
    // The source answers P with version 1 (gender required), P|2 with version 2 (birthDate).
    const P = 'http://example.org/fhir/StructureDefinition/p';
    const p1 = sd({
      url: P,
      version: '1',
      baseDefinition: CORE_PATIENT,
      differential: {
        element: [
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.gender', path: 'Patient.gender', min: 1 },
        ],
      },
    });
    const p2 = sd({
      url: P,
      version: '2',
      baseDefinition: CORE_PATIENT,
      differential: {
        element: [
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.birthDate', path: 'Patient.birthDate', min: 1 },
        ],
      },
    });
    const make = () =>
      sourceOver((url, version) => {
        const c = core.get(url);
        if (c) return { sd: c, pkg: R4PKG };
        if (url !== P) return undefined;
        return version === '2'
          ? { sd: p2, pkg: { name: 'p', version: '2' } }
          : { sd: p1, pkg: { name: 'p', version: '1' } };
      });
    const missing = (r: { issues: Array<{ code: string; path: string[] }> }) =>
      r.issues.filter((i) => i.code === 'fs301').map((i) => i.path.join('.'));
    const ctx = { source: make().source };
    const pinned = { resourceType: 'Patient', meta: { profile: [`${P}|2`] } };
    const plainP = { resourceType: 'Patient', meta: { profile: [P] } };
    expect(missing(await validate(ctx, [], pinned))).toEqual(['birthDate']);
    expect(missing(await validate(ctx, [], plainP))).toEqual(['gender']);
    expect(missing(await validate({ source: make().source }, [], plainP))).toEqual(['gender']);
    // The same over a registry whose root guide depends on p#1, with p#2 loaded too.
    const registry = createRegistry({
      packages: [
        { name: 'app', version: '1', schemas: [], dependencies: { p: '1', [R4]: '4.0.1' } },
        { name: 'p', version: '1', schemas: [translate(p1)] },
        { name: 'p', version: '2', schemas: [translate(p2)] },
        { name: R4, version: '4.0.1', schemas: [...core.values()] },
      ],
      root: ['app#1'],
    });
    // A source that has only P|2: P without a version is not found, not answered by the
    // version another question loaded.
    const onlyPinned = {
      source: sourceOver((url, version) => {
        const c = core.get(url);
        if (c) return { sd: c, pkg: R4PKG };
        return url === P && version === '2'
          ? { sd: p2, pkg: { name: 'p', version: '2' } }
          : undefined;
      }).source,
    };
    expect(missing(await validate(onlyPinned, [], pinned))).toEqual(['birthDate']);
    const unpinned = await validate(onlyPinned, [], plainP, { strict: true });
    expect(missing(unpinned)).toEqual([]);
    expect(unpinned.issues.some((i) => i.code === 'fs701')).toBe(true);
    const shared = { source: sourceOf(registry) };
    expect(missing(await validate(shared, [], pinned))).toEqual(['birthDate']);
    expect(missing(await validate(shared, [], plainP))).toEqual(['gender']);
  });

  it('a new context over the same cache asks the source nothing', async () => {
    const cache = memorySchemaCache();
    await validate({ source: over().source, cache }, [], patient);
    const second = over();
    const r = await validate({ source: second.source, cache }, [], patient, { strict: true });
    // what the first found comes from the cache; what it did not find is asked again
    for (const url of [PROFILE, BASE, EXT, CORE_PATIENT])
      expect(asked(second.calls, url)).toHaveLength(0);
    expect(r.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender')).toBe(true);
  });

  it('the addresses of the settings are checked against what is loaded, never asked of the source', async () => {
    // DEFAULT_CONFIG.replace names invariants of US Core 3.0.0 … 6.1.0 and of core types in
    // other FHIR versions (Period|5.0.0 …): asked, they would make a package manager
    // install a package for each of them.
    const { source, calls } = over();
    await validate({ source }, [], patient);
    expect(calls.filter((c) => c.url.includes('/us/core/'))).toEqual([]);
    expect(calls.filter((c) => c.version !== undefined)).toEqual([]);
  });

  it('maxRounds: what was still missing is notChecked, not silently passed', async () => {
    const { source } = over();
    const r = await validate({ source, settings: { maxRounds: 0 } }, [], patient);
    expect(r.notChecked?.some((n) => n.rule === 'profile' && n.key === 'Patient')).toBe(true);
  });
});
