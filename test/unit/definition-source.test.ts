// Where definitions come from (DESIGN.md §11.2): validate() asks one function, `resolve`,
// in rounds; caches, a package manager and an order are wrappers around it. No network:
// the resolvers here are functions over Maps, and every question is counted.

import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONVERTER_VERSION } from '../../src/converter';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  type DefinitionResolver,
  definitionKey,
  firstOf,
  fromFcm,
  fromSchemas,
  type PackageManager,
  refsOfData,
  refsOfSchema,
  translate,
  validate,
  withFileCache,
  withMemoryCache,
} from '../../src/index';
import { createRegistry } from '../../src/validator/registry';
import { askMisses, emptyLearned } from '../../src/validator/source';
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

// What a package holds, as a resolver answers it: a schema with its package.
const asSchema = (h: Held): FHIRSchema => {
  const pkg = { package_name: h.pkg.name, package_version: h.pkg.version };
  return (h.sd as StructureDefinition).resourceType === 'StructureDefinition'
    ? translate({ ...h.sd, ...pkg } as StructureDefinition)
    : ({ ...(h.sd as FHIRSchema), ...pkg } as FHIRSchema);
};

// A resolver over a function: (url, version, the package asking) → what it holds; a miss
// is undefined. Every question is recorded.
function sourceOver(answer: (url: string, version?: string, within?: string) => Held | undefined) {
  const calls: Call[] = [];
  const resolve: DefinitionResolver = async (url, options) => {
    const within = options?.sourceContext?.package?.name;
    calls.push({
      url,
      ...(options?.version ? { version: options.version } : {}),
      ...(within ? { within } : {}),
    });
    const h = answer(url, options?.version, within);
    return h ? asSchema(h) : undefined;
  };
  return { resolve, calls };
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

describe('askMisses: one validation asks its misses and their closure', () => {
  const held: Record<string, Held> = {
    [PROFILE]: { sd: profileSd, pkg: MY },
    [BASE]: { sd: baseSd, pkg: BASE_PKG },
    [EXT]: { sd: extSd, pkg: MY },
  };
  const plain = () =>
    sourceOver((url) => (url.startsWith('http://example.org/') ? held[url] : undefined));

  it('the profile, its base and its extension, each in its package; core misses are not found', async () => {
    const { resolve, calls } = plain();
    const learned = emptyLearned();
    expect(await askMisses(resolve, learned, [{ ref: PROFILE }])).toBe(3);
    expect(learned.registry.resolve(PROFILE)?.url).toBe(PROFILE);
    expect(learned.registry.packageOf(learned.registry.resolve(BASE) as FHIRSchema)).toEqual(
      BASE_PKG,
    );
    expect(asked(calls, CORE_PATIENT)).toHaveLength(1);
  });

  it('the questions of one wave are asked at once; the answers are taken in the order asked', async () => {
    const { resolve: inner } = plain();
    let running = 0;
    let most = 0;
    const order: string[] = [];
    // The first question answers last: taken in the order asked all the same.
    const resolve: DefinitionResolver = async (url, options) => {
      running++;
      most = Math.max(most, running);
      await Bun.sleep(url === PROFILE ? 20 : 1);
      running--;
      order.push(url);
      return inner(url, options);
    };
    const learned = emptyLearned();
    // PROFILE, EXT as written; then BASE and EXT from inside the profile, in my.ig.
    expect(await askMisses(resolve, learned, [{ ref: PROFILE }, { ref: EXT }])).toBe(4);
    // Wave 1 is PROFILE and EXT; wave 2 is what the profile refers to. One at a time, it is 1.
    expect(most).toBeGreaterThanOrEqual(2);
    expect(order.slice(0, 2)).toEqual([EXT, PROFILE]);
    expect([...learned.answers.values()].map((s) => s.url).slice(0, 2)).toEqual([PROFILE, EXT]);
  });

  it('an error of one question of a wave is thrown', async () => {
    const { resolve: inner } = plain();
    const resolve: DefinitionResolver = async (url, options) => {
      if (url === EXT) throw new Error('down');
      return inner(url, options);
    };
    await expect(
      askMisses(resolve, emptyLearned(), [{ ref: PROFILE }, { ref: EXT }]),
    ).rejects.toThrow('down');
  });

  it('a resolve that throws at once: the error is thrown, the other questions are not left unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const resolve = ((url: string) => {
        if (url === EXT) throw new Error('at once');
        return Bun.sleep(5).then(() => {
          throw new Error('later');
        });
      }) as DefinitionResolver;
      await expect(
        askMisses(resolve, emptyLearned(), [{ ref: PROFILE }, { ref: EXT }]),
      ).rejects.toThrow();
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a reference written in a package is asked in its context; the answer becomes its dependency', async () => {
    const { resolve, calls } = plain();
    const learned = emptyLearned();
    await askMisses(resolve, learned, [{ ref: PROFILE }]);
    expect(asked(calls, BASE)).toEqual([{ url: BASE, within: 'my.ig' }]);
    const profile = learned.registry.resolve(PROFILE) as FHIRSchema;
    expect(learned.registry.resolve(BASE, profile)?.version).toBe('1.0.0');
  });

  it('a reference is asked once per package it is written in, in one validation', async () => {
    const { resolve, calls } = plain();
    const learned = emptyLearned();
    await askMisses(resolve, learned, [{ ref: PROFILE }, { ref: PROFILE }]);
    await askMisses(resolve, learned, [{ ref: PROFILE }]);
    expect(asked(calls, PROFILE)).toHaveLength(1);
    await askMisses(resolve, learned, [{ ref: PROFILE, within: { name: 'other', version: '1' } }]);
    expect(asked(calls, PROFILE)).toHaveLength(2);
    // another validation asks again: nothing outlives one
    await askMisses(resolve, emptyLearned(), [{ ref: PROFILE }]);
    expect(asked(calls, PROFILE)).toHaveLength(3);
  });

  it('url|version is asked with the version; a type name as the core url', async () => {
    const { resolve, calls } = plain();
    await askMisses(resolve, emptyLearned(), [{ ref: `${BASE}|1.0.0` }, { ref: 'Patient' }]);
    expect(asked(calls, BASE)).toEqual([{ url: BASE, version: '1.0.0' }]);
    // `Patient` as written, then the base of BASE in its package
    expect(asked(calls, CORE_PATIENT)[0]).toEqual({ url: CORE_PATIENT });
  });

  it('a pinned reference does not become a dependency of the package it is written in', async () => {
    const PB = 'http://example.org/fhir/StructureDefinition/shared-base';
    const A = 'http://example.org/fhir/StructureDefinition/a';
    const C = 'http://example.org/fhir/StructureDefinition/c';
    const { resolve } = sourceOver((url, version) => {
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
        resolve,
        learned,
        order.map((ref) => ({ ref })),
      );
      const a = learned.registry.resolve(A) as FHIRSchema;
      expect(learned.registry.resolve(PB, a)?.version).toBe('1');
      expect(learned.registry.resolve(`${PB}|2`)?.version).toBe('2');
    }
  });

  it('a miss is not found; an error of resolve is thrown, not taken for a miss', async () => {
    const learned = emptyLearned();
    expect(await askMisses(async () => undefined, learned, [{ ref: PROFILE }])).toBe(0);
    const failing: DefinitionResolver = async () => {
      throw new Error('the package registry is down');
    };
    await expect(askMisses(failing, emptyLearned(), [{ ref: PROFILE }])).rejects.toThrow(
      'the package registry is down',
    );
  });
});

describe('the wrappers', () => {
  const held: Record<string, Held> = {
    [PROFILE]: { sd: profileSd, pkg: MY },
    [BASE]: { sd: baseSd, pkg: BASE_PKG },
  };
  const plain = () => sourceOver((url) => held[url]);

  it('withMemoryCache: an answer is kept by the exact question; a miss and an error are not', async () => {
    const { resolve, calls } = plain();
    const cached = withMemoryCache(resolve);
    expect((await cached(PROFILE))?.url).toBe(PROFILE);
    expect((await cached(PROFILE))?.url).toBe(PROFILE);
    expect(asked(calls, PROFILE)).toHaveLength(1);
    await cached(PROFILE, { sourceContext: { package: MY } });
    await cached(PROFILE, { version: '2.0.0' });
    expect(asked(calls, PROFILE)).toHaveLength(3);
    expect(await cached(CORE_PATIENT)).toBeUndefined();
    expect(await cached(CORE_PATIENT)).toBeUndefined();
    expect(asked(calls, CORE_PATIENT)).toHaveLength(2);
    let fail = true;
    const flaky = withMemoryCache(async (url) => {
      if (fail) throw new Error('down');
      return held[url] && asSchema(held[url]);
    });
    await expect(flaky(PROFILE)).rejects.toThrow('down');
    fail = false;
    expect((await flaky(PROFILE))?.url).toBe(PROFILE);
  });

  it('withMemoryCache: a question being asked is shared', async () => {
    let n = 0;
    const cached = withMemoryCache(async (url) => {
      n++;
      await Bun.sleep(1);
      return held[url] && asSchema(held[url]);
    });
    const all = await Promise.all([cached(PROFILE), cached(PROFILE), cached(PROFILE)]);
    expect(n).toBe(1);
    expect(all.every((s) => s?.url === PROFILE)).toBe(true);
    // the question is done: a miss after it is asked again
    await Promise.all([cached(CORE_PATIENT), cached(CORE_PATIENT)]);
    await cached(CORE_PATIENT);
    expect(n).toBe(3);
  });

  it('withFileCache: one file per question, read back over the same folder and namespace', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fhirschema-cache-'));
    try {
      const first = plain();
      const a = withFileCache(first.resolve, { dir, namespace: 'r4' });
      await a(PROFILE);
      await a(CORE_PATIENT);
      expect(readdirSync(dir)).toHaveLength(1);
      const second = plain();
      const b = withFileCache(second.resolve, { dir, namespace: 'r4' });
      expect((await b(PROFILE))?.url).toBe(PROFILE);
      expect(asked(second.calls, PROFILE)).toHaveLength(0);
      const other = plain();
      await withFileCache(other.resolve, { dir, namespace: 'r5' })(PROFILE);
      expect(asked(other.calls, PROFILE)).toHaveLength(1);
      await withFileCache(other.resolve, { dir, namespace: 'r4' })(PROFILE, { version: '2.0.0' });
      expect(asked(other.calls, PROFILE)).toHaveLength(2);
      // A file whose key is another question is not an answer to this one.
      const key = definitionKey(PROFILE, undefined, 'r6');
      const name = createHash('sha256').update(key).digest('hex');
      writeFileSync(
        join(dir, `${name}.json`),
        JSON.stringify({ key: 'another', schema: { url: 'X' } }),
      );
      const third = plain();
      expect((await withFileCache(third.resolve, { dir, namespace: 'r6' })(PROFILE))?.url).toBe(
        PROFILE,
      );
      expect(asked(third.calls, PROFILE)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the key of a question: url, version, package, converter version', () => {
    const key = JSON.parse(
      definitionKey(PROFILE, { version: '2', sourceContext: { package: MY } }, 'r4'),
    );
    expect(key).toEqual(['r4', PROFILE, '2', 'my.ig', '2.0.0', CONVERTER_VERSION]);
    expect(definitionKey(PROFILE)).not.toBe(definitionKey(PROFILE, { version: '2' }));
  });

  it('firstOf: the next only when the one before has no answer; an error stops it', async () => {
    const one = sourceOver((url) => (url === PROFILE ? held[url] : undefined));
    const two = plain();
    const both = firstOf(one.resolve, two.resolve);
    expect((await both(PROFILE))?.url).toBe(PROFILE);
    expect(asked(two.calls, PROFILE)).toHaveLength(0);
    expect((await both(BASE))?.url).toBe(BASE);
    expect(asked(two.calls, BASE)).toHaveLength(1);
    const failing: DefinitionResolver = async () => {
      throw new Error('down');
    };
    const after = plain();
    await expect(firstOf(failing, after.resolve)(PROFILE)).rejects.toThrow('down');
    expect(after.calls).toEqual([]);
  });

  it('fromSchemas over a registry: in the package asking, the version honoured, the package said, the schema not changed', async () => {
    const v1 = { ...translate(onBase(BASE, CORE_PATIENT, '1')) };
    const v2 = { ...translate(onBase(BASE, CORE_PATIENT, '2')) };
    const registry = createRegistry({
      packages: [
        { name: 'app', version: '1', schemas: [], dependencies: { b: '1' } },
        { name: 'b', version: '1', schemas: [v1] },
        { name: 'b', version: '2', schemas: [v2] },
      ],
    });
    const resolve = fromSchemas(registry);
    const inApp = await resolve(BASE, {
      sourceContext: { package: { name: 'app', version: '1' } },
    });
    expect(inApp?.version).toBe('1');
    expect([inApp?.package_name, inApp?.package_version]).toEqual(['b', '1']);
    expect((await resolve(BASE, { version: '2' }))?.version).toBe('2');
    expect(v1.package_name).toBeUndefined();
  });

  it('fromSchemas over a registry: the package of the answer is where the registry holds it, so its base is asked there', async () => {
    const X_BASE = 'http://x/base';
    const profile = { url: 'http://x/p', base: X_BASE, package_name: 'x' } as FHIRSchema;
    const registry = createRegistry({
      packages: [
        { name: 'x', version: '2', schemas: [profile], dependencies: { b: '1' } },
        { name: 'b', version: '1', schemas: [{ url: X_BASE, version: '1' } as FHIRSchema] },
        { name: 'b', version: '2', schemas: [{ url: X_BASE, version: '2' } as FHIRSchema] },
      ],
    });
    expect(registry.resolve(X_BASE, profile)?.version).toBe('1');
    const learned = emptyLearned();
    await askMisses(fromSchemas(registry), learned, [{ ref: 'http://x/p' }]);
    const bases = [...learned.answers.values()].filter((a) => a.url === X_BASE);
    expect(bases.map((a) => a.version)).toEqual(['1']);
    const answer = [...learned.answers.values()].find((a) => a.url === 'http://x/p');
    expect([answer?.package_name, answer?.package_version]).toEqual(['x', '2']);
    expect(profile.package_version).toBeUndefined();
  });

  it('fromSchemas: a version asked of a Map keyed by url is the schema of that version, never another', async () => {
    const url = 'http://x/vs';
    const schema = { url, version: '1' } as FHIRSchema;
    const resolve = fromSchemas(new Map([[url, schema]]));
    expect(await resolve(url, { version: '1' })).toBe(schema);
    expect(await resolve(url, { version: '2' })).toBeUndefined();
    expect(await resolve(url)).toBe(schema);
  });

  it('fromSchemas: a core url is found by the name of a type, never of a profile', async () => {
    const patient = { url: CORE_PATIENT, name: 'Patient', type: 'Patient' } as FHIRSchema;
    const byName = new Map<string, FHIRSchema>([['Patient', patient]]);
    expect(await fromSchemas(byName)(CORE_PATIENT)).toBe(patient);
    const profile = { ...patient, derivation: 'constraint' } as FHIRSchema;
    expect(await fromSchemas(new Map([['Patient', profile]]))(CORE_PATIENT)).toBeUndefined();
  });

  it('fromFcm: the package from resolveEntry, the definition translated; not found is undefined, other errors thrown', async () => {
    const manager = (fail?: string): PackageManager => ({
      async resolveEntry(url) {
        if (fail) throw new Error(fail);
        if (!held[url]) throw new Error(`Cannot resolve canonical URL: ${url}`);
        return { package: held[url].pkg };
      },
      async resolve(url) {
        return url === BASE ? { resourceType: 'Patient' } : held[url]?.sd;
      },
    });
    const schema = await fromFcm(manager())(PROFILE);
    expect([schema?.url, schema?.package_name, schema?.package_version]).toEqual([
      PROFILE,
      'my.ig',
      '2.0.0',
    ]);
    expect(await fromFcm(manager())(CORE_PATIENT)).toBeUndefined();
    expect(await fromFcm(manager())(BASE)).toBeUndefined();
    await expect(fromFcm(manager('No matching resource found for x'))(PROFILE)).resolves.toBe(
      undefined,
    );
    await expect(fromFcm(manager('disk full'))(PROFILE)).rejects.toThrow('disk full');
    // fcm's resolve asks its index again: "not found" from there is a miss too.
    const lost = (message: string): PackageManager => ({
      resolveEntry: async () => ({ package: { name: 'my.ig', version: '2.0.0' } }),
      resolve: async (url) => {
        throw new Error(`${message} ${url}`);
      },
    });
    expect(await fromFcm(lost('Cannot resolve canonical URL:'))(PROFILE)).toBeUndefined();
    await expect(fromFcm(lost('read failed:'))(PROFILE)).rejects.toThrow('read failed');
  });
});

const R4 = 'hl7.fhir.r4.core';

describe('validations at once on one context', () => {
  // Each validation keeps its own misses: one does not report or ask what another one
  // missed, however they interleave.
  const slow: DefinitionResolver = async () => {
    await Bun.sleep(1);
    return undefined;
  };
  const run = (c: { resolve: DefinitionResolver; settings?: { maxRounds: number } }, t: string) =>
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
    const c = { resolve: slow, settings: { maxRounds: 0 } };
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
  const genderMissing = (r: { issues: Array<{ code: string; path: unknown[] }> }) =>
    r.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender');

  it('the profile is asked, found and applied: gender required by its base', async () => {
    const { resolve, calls } = over();
    const r = await validate({ resolve }, [], patient, { strict: true });
    expect(codes(r)).not.toContain('fs701');
    expect(genderMissing(r)).toBe(true);
    expect(asked(calls, PROFILE)).toHaveLength(1);
    // a type missed where a schema of a package refers to it is asked in that package
    expect(asked(calls, CORE_PATIENT).some((c) => c.within !== undefined)).toBe(true);
  });

  it('a type the walk misses inside a schema of a package is asked in that package', async () => {
    const { resolve, calls } = over();
    await validate({ resolve }, [], { ...patient, name: [{ family: 'x' }] });
    const humanName = asked(calls, 'http://hl7.org/fhir/StructureDefinition/HumanName');
    expect(humanName.length).toBeGreaterThan(0);
    expect(humanName.every((c) => c.within === R4)).toBe(true);
  });

  it('what is not found is fs701, asked once per validation; the next one asks again', async () => {
    const { resolve, calls } = over({});
    const ctx = { resolve: withMemoryCache(resolve) };
    expect(codes(await validate(ctx, [], patient, { strict: true }))).toContain('fs701');
    expect(asked(calls, PROFILE)).toHaveLength(1);
    expect(codes(await validate(ctx, [], patient, { strict: true }))).toContain('fs701');
    expect(asked(calls, PROFILE)).toHaveLength(2);
  });

  it('a miss is not kept: when the resolver has the profile later, the same context finds it', async () => {
    let ready = false;
    const { resolve } = sourceOver((url) => {
      const c = core.get(url);
      if (c) return { sd: c, pkg: R4PKG };
      return ready ? held[url] : undefined;
    });
    const ctx = { resolve: withMemoryCache(resolve) };
    expect(codes(await validate(ctx, [], patient, { strict: true }))).toContain('fs701');
    ready = true;
    const r = await validate(ctx, [], patient, { strict: true });
    expect(codes(r)).not.toContain('fs701');
    expect(genderMissing(r)).toBe(true);
  });

  it('validate keeps nothing between calls; a cache around resolve does', async () => {
    const bare = over();
    await validate({ resolve: bare.resolve }, [], patient);
    const before = bare.calls.length;
    await validate({ resolve: bare.resolve }, [], { ...patient, gender: 'male' });
    expect(asked(bare.calls.slice(before), PROFILE)).toHaveLength(1);
    const cachedOver = over();
    const ctx = { resolve: withMemoryCache(cachedOver.resolve) };
    await validate(ctx, [], patient);
    const after = cachedOver.calls.length;
    await validate(ctx, [], { ...patient, gender: 'male' });
    for (const url of [PROFILE, BASE, EXT, CORE_PATIENT])
      expect(asked(cachedOver.calls.slice(after), url)).toHaveLength(0);
  });

  it('validations at once over a cache wait for the same answer', async () => {
    const calls: string[] = [];
    const slow: DefinitionResolver = async (url) => {
      calls.push(url);
      await Bun.sleep(1);
      const c = core.get(url);
      const h = c ? { sd: c, pkg: R4PKG } : held[url];
      return h ? asSchema(h) : undefined;
    };
    const ctx = { resolve: withMemoryCache(slow) };
    const all = await Promise.all(
      [1, 2, 3].map(() => validate(ctx, [], patient, { strict: true })),
    );
    for (const r of all) {
      expect(codes(r)).not.toContain('fs701');
      expect(genderMissing(r)).toBe(true);
    }
    expect(calls.filter((u) => u === PROFILE)).toHaveLength(1);
  });

  it('a cold and a warm cache give the same result, also with few rounds', async () => {
    const { resolve } = over();
    const ctx = { resolve: withMemoryCache(resolve), settings: { maxRounds: 1 } };
    const cold = await validate(ctx, [], patient, { strict: true });
    const warm = await validate(ctx, [], patient, { strict: true });
    expect(warm.notChecked).toEqual(cold.notChecked);
    expect(codes(warm)).toEqual(codes(cold));
  });

  it('an error of resolve is not hidden: validate throws it', async () => {
    const failing: DefinitionResolver = async () => {
      throw new Error('the package registry is down');
    };
    await expect(validate({ resolve: failing }, [], patient)).rejects.toThrow(
      'the package registry is down',
    );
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
    const ctx = { resolve: withMemoryCache(make().resolve) };
    const pinned = { resourceType: 'Patient', meta: { profile: [`${P}|2`] } };
    const plainP = { resourceType: 'Patient', meta: { profile: [P] } };
    expect(missing(await validate(ctx, [], pinned))).toEqual(['birthDate']);
    expect(missing(await validate(ctx, [], plainP))).toEqual(['gender']);
    expect(missing(await validate({ resolve: make().resolve }, [], plainP))).toEqual(['gender']);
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
      resolve: sourceOver((url, version) => {
        const c = core.get(url);
        if (c) return { sd: c, pkg: R4PKG };
        return url === P && version === '2'
          ? { sd: p2, pkg: { name: 'p', version: '2' } }
          : undefined;
      }).resolve,
    };
    expect(missing(await validate(onlyPinned, [], pinned))).toEqual(['birthDate']);
    const unpinned = await validate(onlyPinned, [], plainP, { strict: true });
    expect(missing(unpinned)).toEqual([]);
    expect(unpinned.issues.some((i) => i.code === 'fs701')).toBe(true);
    const shared = { resolve: withMemoryCache(fromSchemas(registry)) };
    expect(missing(await validate(shared, [], pinned))).toEqual(['birthDate']);
    expect(missing(await validate(shared, [], plainP))).toEqual(['gender']);
  });

  it('the addresses of the settings are checked against what is loaded, never asked', async () => {
    // DEFAULT_CONFIG.replace names invariants of US Core 3.0.0 … 6.1.0 and of core types in
    // other FHIR versions (Period|5.0.0 …): asked, they would make a package manager
    // install a package for each of them.
    const { resolve, calls } = over();
    await validate({ resolve }, [], patient);
    expect(calls.filter((c) => c.url.includes('/us/core/'))).toEqual([]);
    expect(calls.filter((c) => c.version !== undefined)).toEqual([]);
  });

  it('maxRounds: what was still missing is notChecked, not silently passed', async () => {
    const { resolve } = over();
    const r = await validate({ resolve, settings: { maxRounds: 0 } }, [], patient);
    expect(r.notChecked?.some((n) => n.rule === 'profile' && n.key === 'Patient')).toBe(true);
  });
});
