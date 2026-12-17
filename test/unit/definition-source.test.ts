// Where definitions come from (DESIGN.md §11.2): validate() asks the package manager of its
// context (`ctx.fcm`) where the walk needs a definition, in one walk; `ctx.fhirschema`
// translates and keeps what it answers. The wrappers that build `ctx.fhirschema` are tested
// directly. No network: the managers here are functions over Maps, and every question is
// counted.

import { describe, expect, it } from 'bun:test';
import { FcmError } from '@atomic-ehr/fhir-canonical-manager';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONVERTER_VERSION } from '../../src/converter';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { createContext, type PackageManager, translate, validate } from '../../src/index';
import {
  type DefinitionResolver,
  DefinitionError,
  definitionKey,
  firstOf,
  fromFcm,
  fromSchemas,
  withFileCache,
  withMemoryCache,
} from '../../src/validator/source';
import { createRegistry } from '../../src/validator/registry';
import { packageAvailable, packageDefinitions, sd as typeSd } from '../support/sd';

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
    const resolve = fromSchemas(registry);
    const answer = await resolve('http://x/p');
    expect([answer?.package_name, answer?.package_version]).toEqual(['x', '2']);
    // the walk asks the base in the package of the answer
    const base = await resolve(X_BASE, {
      sourceContext: { package: { name: 'x', version: '2' } },
    });
    expect(base?.version).toBe('1');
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

  it('fromFcm: the package from resolveEntry, the definition translated; not found (by its code) is undefined, other errors thrown', async () => {
    const manager = (fail?: Error): PackageManager => ({
      async resolveEntry(url) {
        if (fail) throw fail;
        if (!held[url]) throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
        return { id: url, resourceType: 'StructureDefinition', package: held[url].pkg };
      },
      async read(entry) {
        return entry.id === BASE ? { resourceType: 'Patient' } : held[entry.id]?.sd;
      },
    });
    const schema = await fromFcm(manager())(PROFILE);
    expect([schema?.url, schema?.package_name, schema?.package_version]).toEqual([
      PROFILE,
      'my.ig',
      '2.0.0',
    ]);
    expect(await fromFcm(manager())(CORE_PATIENT)).toBeUndefined();
    // Found but not a StructureDefinition: not a miss — an error that says where it is from.
    const notSd = await fromFcm(manager())(BASE).catch((e) => e);
    expect(notSd).toBeInstanceOf(DefinitionError);
    expect([notSd.code, notSd.canonical]).toEqual(['NOT_A_STRUCTURE_DEFINITION', BASE]);
    await expect(
      fromFcm(manager(new FcmError('NO_MATCH', 'No matching resource found for x')))(PROFILE),
    ).resolves.toBe(undefined);
    await expect(fromFcm(manager(new Error('disk full')))(PROFILE)).rejects.toThrow('disk full');
    // The text of a message is not read: the same words without the code are an error.
    await expect(
      fromFcm(manager(new Error('Cannot resolve canonical URL: x')))(PROFILE),
    ).rejects.toThrow('Cannot resolve canonical URL');
    await expect(
      fromFcm(manager(new FcmError('NOT_INITIALIZED', 'not initialized')))(PROFILE),
    ).rejects.toThrow('not initialized');
    // The entry was found: an error reading it is an error, whatever its code — one lookup,
    // so "not found" can only come from resolveEntry.
    const lost = (error: Error): PackageManager => ({
      resolveEntry: async () => ({
        id: 'x',
        resourceType: 'StructureDefinition',
        package: { name: 'my.ig', version: '2.0.0' },
      }),
      read: async () => {
        throw error;
      },
    });
    await expect(fromFcm(lost(new FcmError('NOT_FOUND', 'gone')))(PROFILE)).rejects.toThrow('gone');
    await expect(
      fromFcm(lost(new FcmError('READ_FAILED', 'read failed')))(PROFILE),
    ).rejects.toThrow('read failed');
    // An entry with no resource behind it is an error, not a miss.
    const empty: PackageManager = {
      resolveEntry: async () => ({ id: 'x', resourceType: 'StructureDefinition' }),
      read: async () => undefined,
    };
    await expect(fromFcm(empty)(PROFILE)).rejects.toMatchObject({
      code: 'NOT_A_STRUCTURE_DEFINITION',
    });
  });

  it('fromFcm: a definition that does not translate is an error with its package and cause, and is not kept', async () => {
    let broken = true;
    const manager: PackageManager = {
      resolveEntry: async () => ({
        id: PROFILE,
        resourceType: 'StructureDefinition',
        package: { name: 'my.ig', version: '2.0.0' },
      }),
      read: async () =>
        broken
          ? { resourceType: 'StructureDefinition', url: PROFILE, differential: { element: 7 } }
          : held[PROFILE]?.sd,
    };
    const resolve = fromFcm(manager);
    const error = await resolve(PROFILE).catch((e) => e);
    expect(error).toBeInstanceOf(DefinitionError);
    expect([error.code, error.canonical, error.package]).toEqual([
      'TRANSLATE_FAILED',
      PROFILE,
      { name: 'my.ig', version: '2.0.0' },
    ]);
    expect(error.cause).toBeDefined();
    // A failure is not remembered: once the package holds a good definition, it is answered.
    broken = false;
    expect((await resolve(PROFILE))?.url).toBe(PROFILE);
  });
});

const R4 = 'hl7.fhir.r4.core';

// A package manager over a function: (url, version, the package asking) → what it holds;
// a miss is fcm's NOT_FOUND. Every question (resolveEntry) is recorded.
function managerOver(
  answer: (url: string, version?: string, within?: string) => Held | undefined,
  delay = 0,
) {
  const calls: Call[] = [];
  const read = new Map<string, Held>();
  const find = (url: string, options?: { version?: string; sourceContext?: { package?: Pkg } }) =>
    answer(url, options?.version, options?.sourceContext?.package?.name);
  const fcm: PackageManager = {
    async resolveEntry(url, options) {
      const within = options?.sourceContext?.package?.name;
      calls.push({
        url,
        ...(options?.version ? { version: options.version } : {}),
        ...(within ? { within } : {}),
      });
      if (delay > 0) await Bun.sleep(delay);
      const h = find(url, options);
      if (!h) throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
      read.set(url + JSON.stringify(options ?? {}), h);
      return {
        id: url + JSON.stringify(options ?? {}),
        resourceType: 'StructureDefinition',
        package: h.pkg,
      };
    },
    async read(entry) {
      const h = read.get(entry.id);
      if (!h) throw new FcmError('INVALID_REFERENCE', `Unknown reference: ${entry.id}`);
      return h.sd;
    },
  };
  return { fcm, calls };
}

describe('validations at once on one context', () => {
  // Each validation keeps its own misses: one does not report or ask what another one
  // missed, however they interleave.
  const run = (c: ReturnType<typeof createContext>, t: string) =>
    validate(c, { resourceType: t, meta: { profile: [`http://ex/${t}`] } }, { strict: true });
  const missed = (r: { issues: { code: string; expected?: unknown }[] }) =>
    r.issues
      .filter((i) => i.code === 'fs701')
      .map((i) => String(i.expected))
      .sort();

  it('each reports only what it missed itself', async () => {
    const c = createContext({ fcm: managerOver(() => undefined, 1).fcm, fhirpath: false });
    const [p, o] = await Promise.all([run(c, 'Patient'), run(c, 'Observation')]);
    expect(missed(p)).toEqual(['Patient', 'http://ex/Patient']);
    expect(missed(o)).toEqual(['Observation', 'http://ex/Observation']);
  });
});

describe('an error of the package manager is the error of the validation', () => {
  // A Thing with an invariant: the FHIRPath engine asks for the type of `name` (HumanName)
  // while it evaluates the expression — the error must not become fs602 and valid: true.
  const thing = typeSd({ type: 'Thing' }, {
    Thing: {
      constraint: [
        { key: 'test', severity: 'error', human: 'no name', expression: 'name.empty()' },
      ],
    },
    'Thing.name': { min: 0, max: '1', type: [{ code: 'HumanName' }] },
  } as never);
  const humanName = typeSd(
    { type: 'HumanName', kind: 'complex-type' },
    { 'HumanName.family': { min: 0, max: '1', type: [{ code: 'string' }] } },
  );
  const X = { name: 'x', version: '1' };
  const managerWith = (onHumanName: () => StructureDefinition): PackageManager => {
    const find = (url: string): StructureDefinition | undefined => {
      if (url === thing.url) return thing;
      if (url === humanName.url) return onHumanName();
      return undefined;
    };
    return {
      async resolveEntry(url) {
        const found = find(url);
        if (!found) throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
        return { id: url, resourceType: 'StructureDefinition', package: X };
      },
      async read(entry) {
        const found = find(entry.id);
        if (!found) throw new FcmError('INVALID_REFERENCE', `Unknown reference: ${entry.id}`);
        return found;
      },
    };
  };

  it('a throw of the manager inside the FHIRPath engine is thrown by validate', async () => {
    const fcm = managerWith(() => {
      throw new Error('offline');
    });
    await expect(validate(createContext({ fcm }), { resourceType: 'Thing' })).rejects.toThrow(
      'offline',
    );
  });

  it('a wrong replace entry met on an answer inside the FHIRPath engine is thrown by validate', async () => {
    const settings = {
      replace: [{ rule: 'constraint', schema: humanName.url, key: 'bad', expression: 'true' }],
    };
    const ctx = createContext({ fcm: managerWith(() => humanName), settings: settings as never });
    await expect(validate(ctx, { resourceType: 'Thing' })).rejects.toThrow('bad');
  });

  it('a replace entry whose path crosses into a type asks nothing for it: the address error, not the error of the manager', async () => {
    const fcm = managerWith(() => {
      throw new Error('offline');
    });
    const settings = {
      replace: [
        { rule: 'constraint', schema: thing.url, path: 'name.foo', key: 'x', expression: 'true' },
      ],
    };
    const ctx = createContext({ fcm, settings: settings as never, fhirpath: false });
    await expect(validate(ctx, { resourceType: 'Thing' })).rejects.toThrow(
      'has no element "name.foo"',
    );
  });

  it('a replace entry naming the schema of the resource is checked when it is answered', async () => {
    const settings = {
      replace: [{ rule: 'constraint', schema: thing.url, key: 'bad', expression: 'true' }],
    };
    const ctx = createContext({ fcm: managerWith(() => humanName), settings: settings as never });
    await expect(validate(ctx, { resourceType: 'Thing' })).rejects.toThrow('bad');
  });

  it('without an error, the invariant is evaluated', async () => {
    const ctx = createContext({ fcm: managerWith(() => humanName) });
    const result = await validate(ctx, { resourceType: 'Thing' });
    expect(result.issues.map((i) => i.code)).not.toContain('fs602');
  });
});

describe.skipIf(!packageAvailable(R4))('validate in one walk, on the R4 core', () => {
  const core = new Map<string, StructureDefinition>();
  if (packageAvailable(R4)) {
    for (const s of packageDefinitions(R4))
      core.set(String(s.url), s as unknown as StructureDefinition);
  }
  const R4PKG = { name: R4, version: '4.0.1' };
  const held: Record<string, Held> = {
    [PROFILE]: { sd: profileSd, pkg: MY },
    [BASE]: { sd: baseSd, pkg: BASE_PKG },
    [EXT]: { sd: extSd, pkg: MY },
  };
  const fromCore = (url: string): Held | undefined => {
    const c = core.get(url);
    return c ? { sd: c, pkg: R4PKG } : undefined;
  };
  const over = (extra: Record<string, Held> = held, delay = 0) =>
    managerOver((url) => fromCore(url) ?? extra[url], delay);
  const patient = { resourceType: 'Patient', meta: { profile: [PROFILE] } };
  const codes = (r: { issues: Array<{ code: string }> }) => r.issues.map((i) => i.code);
  const genderMissing = (r: { issues: Array<{ code: string; path: unknown[] }> }) =>
    r.issues.some((i) => i.code === 'fs301' && i.path.join('.') === 'gender');

  it('the profile is asked, found and applied: gender required by its base', async () => {
    const { fcm, calls } = over();
    const r = await validate(createContext({ fcm }), patient, { strict: true });
    expect(codes(r)).not.toContain('fs701');
    expect(genderMissing(r)).toBe(true);
    expect(asked(calls, PROFILE)).toHaveLength(1);
    // a type missed where a schema of a package refers to it is asked in that package
    expect(asked(calls, CORE_PATIENT).some((c) => c.within !== undefined)).toBe(true);
  });

  it('a type the walk misses inside a schema of a package is asked in that package', async () => {
    const { fcm, calls } = over();
    await validate(createContext({ fcm }), { ...patient, name: [{ family: 'x' }] });
    const humanName = asked(calls, 'http://hl7.org/fhir/StructureDefinition/HumanName');
    expect(humanName.length).toBeGreaterThan(0);
    expect(humanName.every((c) => c.within === R4)).toBe(true);
  });

  it('what is not found is fs701, asked once per validation; the next one asks again', async () => {
    const { fcm, calls } = over({});
    const ctx = createContext({ fcm });
    expect(codes(await validate(ctx, patient, { strict: true }))).toContain('fs701');
    expect(asked(calls, PROFILE)).toHaveLength(1);
    expect(codes(await validate(ctx, patient, { strict: true }))).toContain('fs701');
    expect(asked(calls, PROFILE)).toHaveLength(2);
  });

  it('a miss is not kept: when the manager has the profile later, the same context finds it', async () => {
    let ready = false;
    const { fcm } = managerOver((url) => fromCore(url) ?? (ready ? held[url] : undefined));
    const ctx = createContext({ fcm });
    expect(codes(await validate(ctx, patient, { strict: true }))).toContain('fs701');
    ready = true;
    const r = await validate(ctx, patient, { strict: true });
    expect(codes(r)).not.toContain('fs701');
    expect(genderMissing(r)).toBe(true);
  });

  it('a context keeps what was found: the second validation asks nothing, a new context asks again', async () => {
    const { fcm, calls } = over();
    const ctx = createContext({ fcm });
    await validate(ctx, patient);
    const after = calls.length;
    await validate(ctx, { ...patient, gender: 'male' });
    for (const url of [PROFILE, BASE, EXT, CORE_PATIENT])
      expect(asked(calls.slice(after), url)).toHaveLength(0);
    await validate(createContext({ fcm }), { ...patient, gender: 'male' });
    expect(asked(calls.slice(after), PROFILE)).toHaveLength(1);
  });

  it('validations at once on one context wait for the same answer', async () => {
    const { fcm, calls } = over(held, 1);
    const ctx = createContext({ fcm });
    const all = await Promise.all([1, 2, 3].map(() => validate(ctx, patient, { strict: true })));
    for (const r of all) {
      expect(codes(r)).not.toContain('fs701');
      expect(genderMissing(r)).toBe(true);
    }
    expect(asked(calls, PROFILE)).toHaveLength(1);
  });

  it('a cold and a warm context give the same result', async () => {
    const ctx = createContext({ fcm: over().fcm });
    const cold = await validate(ctx, patient, { strict: true });
    const warm = await validate(ctx, patient, { strict: true });
    expect(warm.notChecked).toEqual(cold.notChecked);
    expect(codes(warm)).toEqual(codes(cold));
  });

  it('an error of the manager is not hidden: validate throws it', async () => {
    const fcm: PackageManager = {
      resolveEntry: async () => {
        throw new Error('the package registry is down');
      },
      read: async () => undefined,
    };
    await expect(validate(createContext({ fcm }), patient)).rejects.toThrow(
      'the package registry is down',
    );
  });

  it('an answer is kept for its exact question: P|2 does not answer P', async () => {
    // The manager answers P with version 1 (gender required), P|2 with version 2 (birthDate).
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
      managerOver((url, version) => {
        const c = fromCore(url);
        if (c) return c;
        if (url !== P) return undefined;
        return version === '2'
          ? { sd: p2, pkg: { name: 'p', version: '2' } }
          : { sd: p1, pkg: { name: 'p', version: '1' } };
      });
    const missing = (r: { issues: Array<{ code: string; path: string[] }> }) =>
      r.issues.filter((i) => i.code === 'fs301').map((i) => i.path.join('.'));
    const ctx = createContext({ fcm: make().fcm });
    const pinned = { resourceType: 'Patient', meta: { profile: [`${P}|2`] } };
    const plainP = { resourceType: 'Patient', meta: { profile: [P] } };
    expect(missing(await validate(ctx, pinned))).toEqual(['birthDate']);
    expect(missing(await validate(ctx, plainP))).toEqual(['gender']);
    expect(missing(await validate(createContext({ fcm: make().fcm }), plainP))).toEqual(['gender']);
    // A manager that has only P|2: P without a version is not found, not answered by the
    // version another question loaded.
    const onlyPinned = createContext({
      fcm: managerOver((url, version) => {
        const c = fromCore(url);
        if (c) return c;
        return url === P && version === '2'
          ? { sd: p2, pkg: { name: 'p', version: '2' } }
          : undefined;
      }).fcm,
    });
    expect(missing(await validate(onlyPinned, pinned))).toEqual(['birthDate']);
    const unpinned = await validate(onlyPinned, plainP, { strict: true });
    expect(missing(unpinned)).toEqual([]);
    expect(unpinned.issues.some((i) => i.code === 'fs701')).toBe(true);
  });

  it('the addresses of the settings are checked against what is loaded, never asked', async () => {
    // DEFAULT_CONFIG.replace names invariants of US Core 3.0.0 … 6.1.0 and of core types in
    // other FHIR versions (Period|5.0.0 …): asked, they would make a package manager
    // install a package for each of them.
    const { fcm, calls } = over();
    await validate(createContext({ fcm }), patient);
    expect(calls.filter((c) => c.url.includes('/us/core/'))).toEqual([]);
    expect(calls.filter((c) => c.version !== undefined)).toEqual([]);
  });

  it('one walk: each definition is asked where the walk needs it, once per validation and package', async () => {
    const { fcm, calls } = over();
    const withExt = { ...patient, extension: [{ url: EXT, valueString: 'x' }] };
    await validate(createContext({ fcm }), withExt, { strict: true });
    expect(asked(calls, PROFILE)).toEqual([{ url: PROFILE }]);
    // the base of the profile is asked in the package the profile is from
    expect(asked(calls, BASE)).toEqual([{ url: BASE, within: 'my.ig' }]);
    expect(asked(calls, EXT).length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      const same = calls.filter((d) => JSON.stringify(d) === JSON.stringify(c));
      expect(same).toHaveLength(1);
    }
  });

  it('url|version is asked with the version', async () => {
    const { fcm, calls } = over();
    await validate(createContext({ fcm }), {
      resourceType: 'Patient',
      meta: { profile: [`${BASE}|1.0.0`] },
    });
    expect(asked(calls, BASE)).toEqual([{ url: BASE, version: '1.0.0' }]);
  });

  it('a manager that throws at once is an error of validate', async () => {
    const { fcm: inner } = over();
    const fcm: PackageManager = {
      resolveEntry: ((url: string, options?: never) => {
        if (url === PROFILE) throw new Error('at once');
        return inner.resolveEntry(url, options);
      }) as PackageManager['resolveEntry'],
      read: inner.read,
    };
    await expect(validate(createContext({ fcm }), patient)).rejects.toThrow('at once');
  });
});
