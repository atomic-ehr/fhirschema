import { describe, expect, it } from 'bun:test';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import {
  createCache,
  createContext,
  type Deferred,
  resolveDeferred,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { CORE, sd, testContext } from '../support/sd';

// What one validation finds out about the data lives in that validation, not in the module:
// the same resource validated again — with other settings, or changed in between — is read
// again. What is computed from schema nodes is kept by the context (`ctx.cache`). FHIR-112.

const U = CORE;
const THING = `${U}Thing`;
const t = (code: string, max = '1') => ({ min: 0, max, type: [{ code }] });
const resource = (type: string, rows: Record<string, unknown> = {}) =>
  sd({ type, url: `${U}${type}`, base: `${U}Resource` }, rows as never);
const complex = (type: string, rows: Record<string, unknown>) =>
  sd({ type, url: `${U}${type}`, kind: 'complex-type' }, rows as never);

const DEFINITIONS = [
  sd({ type: 'Resource', url: `${U}Resource` }, { 'Resource.id': t('id') }),
  resource('Thing', {
    'Thing.id': t('id'),
    'Thing.code': { ...t('code'), binding: { strength: 'required', valueSet: 'urn:vs:letters' } },
    'Thing.coded': {
      ...t('Coding'),
      binding: { strength: 'required', valueSet: 'urn:vs:codings' },
    },
    'Thing.owner': { min: 0, max: '1', type: [{ code: 'Reference', targetProfile: [THING] }] },
  }),
  complex('Coding', {
    'Coding.system': t('uri'),
    'Coding.code': t('code'),
    'Coding.display': t('string'),
  }),
  complex('Reference', { 'Reference.reference': t('string') }),
  resource('Bundle', {
    'Bundle.id': t('id'),
    'Bundle.entry': { min: 0, max: '*' },
    'Bundle.entry.fullUrl': t('uri'),
    'Bundle.entry.resource': t('Resource'),
  }),
];
const context = (settings?: ValidateSettings, more: Record<string, unknown> = {}) =>
  testContext(DEFINITIONS, { fhirpath: false, ...(settings ? { settings } : {}), ...more });
const asked = (deferred: Deferred[] | undefined) =>
  (deferred ?? []).map((d) => `${d.type} ${d.path.join('.')}`);

describe('the state of a validation is its own', () => {
  it('a value a binding judged in one validation is not "judged" in the next', async () => {
    // One object, validated twice. With the binding on, the binding asks about the Coding.
    // With the binding skipped nobody does — the Coding is asked of its own code system.
    const data = { resourceType: 'Thing', coded: { system: 'urn:s', code: 'k' } };
    const bound = await validate(await context(), data);
    expect(asked(bound.deferred)).toEqual(['terminology coded']);
    const skipped = await validate(
      await context({ skip: [{ rule: 'binding', schema: THING, path: 'coded' }] }),
      data,
    );
    expect(asked(skipped.deferred)).toEqual(['code coded']);
  });

  it('a Bundle changed between two validations is indexed again', async () => {
    const ctx = await context();
    const bundle = {
      resourceType: 'Bundle',
      entry: [
        {
          fullUrl: 'http://example.org/Thing/1',
          resource: { resourceType: 'Thing', id: '1', owner: { reference: 'Thing/2' } },
        },
      ] as Record<string, unknown>[],
    };
    // Thing/2 is not in the Bundle: whether it exists is asked of the store of resources.
    expect(asked((await validate(ctx, bundle)).deferred)).toEqual([
      'reference entry.0.resource.owner.reference',
    ]);
    bundle.entry.push({
      fullUrl: 'http://example.org/Thing/2',
      resource: { resourceType: 'Thing', id: '2' },
    });
    // Now it is: nothing to ask.
    expect(asked((await validate(ctx, bundle)).deferred)).toEqual([]);
  });
});

describe('a deferred check carries why its rule applied', () => {
  const PATHS = [
    [
      { step: 'root', schema: THING, via: 'resourceType' },
      { step: 'element', name: 'code' },
    ],
  ];
  const terminology = { validateCode: () => 'not-in' as const };

  it('the schema paths are on the check, and on the finding it becomes', async () => {
    const collected = await validate(await context(), { resourceType: 'Thing', code: 'x' });
    expect(collected.deferred?.[0]?.schemaPaths).toEqual(PATHS as never);
    const answered = await resolveDeferred(await context(undefined, { terminology }), collected);
    expect(answered.issues.map((i) => [i.code, i.schemaPaths])).toEqual([
      ['fs501', PATHS as never],
    ]);
    // The finding has its own copy: changing it does not change the check.
    answered.issues[0]?.schemaPaths?.[0]?.pop();
    expect(collected.deferred?.[0]?.schemaPaths).toEqual(PATHS as never);
  });

  it('a result stored as JSON and answered by another context keeps them', async () => {
    const collected = await validate(await context(), { resourceType: 'Thing', code: 'x' });
    const stored = JSON.parse(JSON.stringify(collected));
    const answered = await resolveDeferred(await context(undefined, { terminology }), stored);
    expect(answered.issues.map((i) => [i.code, i.schemaPaths])).toEqual([
      ['fs501', PATHS as never],
    ]);
  });
});

describe('the settings and the default FHIRPath engine are built for each validation', () => {
  const INVARIANT = [
    { key: 'thing-1', severity: 'error', human: 'no owner', expression: 'owner.empty()' },
  ];
  const withInvariant = [
    ...DEFINITIONS.filter((d) => d.url !== THING),
    resource('Thing', {
      Thing: { constraint: INVARIANT },
      'Thing.id': t('id'),
      'Thing.owner': { min: 0, max: '1', type: [{ code: 'Reference', targetProfile: [THING] }] },
    }),
  ];

  it('a failure of the source inside the engine is the failure of that validation only', async () => {
    // Thing and Resource are asked by the walk; what else is asked, the engine asks while it
    // evaluates the invariant.
    const ctx = await testContext(withInvariant);
    const real = ctx.fhirschema.resolve;
    let down = true;
    const flaky = {
      ...ctx,
      fhirschema: {
        resolve: (async (url, options) => {
          if (down && url !== THING && url !== `${U}Resource`) throw new Error('offline');
          return real(url, options);
        }) as typeof real,
      },
    };
    const data = { resourceType: 'Thing', id: 'a' };
    await expect(validate(flaky, data)).rejects.toThrow('offline');
    down = false;
    expect((await validate(flaky, data)).issues).toEqual([]);
  });

  it('a wrong entry of the settings is an error of every validation, not of the first', async () => {
    const settings = {
      replace: [{ rule: 'constraint', schema: THING, key: 'no-such', expression: 'true' }],
    } as ValidateSettings;
    const ctx = await testContext(withInvariant, { settings });
    const data = { resourceType: 'Thing', id: 'a' };
    await expect(validate(ctx, data)).rejects.toThrow('no-such');
    await expect(validate(ctx, data)).rejects.toThrow('no-such');
  });

  it('nothing of it is kept by the module', async () => {
    for (const file of ['index.ts', 'config.ts']) {
      const source = await Bun.file(`${import.meta.dir}/../../src/validator/${file}`).text();
      expect(
        source.match(/^(export )?(const|let) \w+[^=\n]*= new Weak(Map|Set)\b.*$/gm),
      ).toBeNull();
    }
  });

  it('no module of the validator or the converter keeps a map or a set that grows', async () => {
    // A constant table is written with its values (`new Set([...])`); what starts empty at
    // the top of a module is state of the module.
    const src = `${import.meta.dir}/../../src`;
    const kept: string[] = [];
    for await (const file of new Bun.Glob('**/*.ts').scan(src)) {
      const source = await Bun.file(`${src}/${file}`).text();
      const found = source.match(
        /^(export )?(const|let) \w+[^=\n]*= new (Weak)?(Map|Set)\b(<[^\n]*>)?\(\)/gm,
      );
      for (const line of found ?? []) kept.push(`${file}: ${line}`);
    }
    expect(kept).toEqual([]);
  });
});

describe('what is computed from schema nodes is kept by the context', () => {
  it('in ctx.cache, one per cache; cleared, it is built again', async () => {
    const ctx = await context();
    const data = { resourceType: 'Thing', code: 'x' };
    const derived = () => ctx.cache.stats().find((s) => s.name === 'fhirschema.derived');
    expect(derived()).toBeUndefined();
    const first = await validate(ctx, data);
    expect(derived()?.size).toBe(1);
    await validate(ctx, data);
    expect(derived()?.size).toBe(1);
    await ctx.cache.clear();
    expect(derived()?.size).toBe(0);
    expect(await validate(ctx, data)).toEqual(first);
    // Another context has a cache of its own.
    const other = await context();
    expect(other.cache).not.toBe(ctx.cache);
    expect(other.cache.stats().map((s) => s.size)).toEqual([0, 0]);
    expect(
      other.cache
        .stats()
        .map((s) => s.name)
        .sort(),
    ).toEqual(['fhirschema.schemas', 'fhirschema.translations']);
  });
});

describe('a trial walk leaves nothing behind', () => {
  // Thing.box is a Box by one of two profiles. WithBinding binds Box.coded and requires
  // Box.flag — the value has no flag, so it does not fit; Plain fits. The walk goes on with
  // Plain, where nothing binds the Coding: its code is asked of its own code system.
  const BOX = `${U}Box`;
  const WITH_BINDING = 'http://example.org/StructureDefinition/BoxWithBinding';
  const PLAIN = 'http://example.org/StructureDefinition/BoxPlain';
  const definitions = [
    ...DEFINITIONS.filter((d) => d.url !== THING),
    resource('Thing', {
      'Thing.id': t('id'),
      'Thing.box': { min: 0, max: '1', type: [{ code: 'Box', profile: [WITH_BINDING, PLAIN] }] },
    }),
    complex('Box', { 'Box.coded': t('Coding'), 'Box.flag': t('boolean') }),
    sd({ type: 'boolean', url: `${U}boolean`, kind: 'primitive-type' }),
    sd({ type: 'Box', url: WITH_BINDING, base: BOX }, {
      'Box.coded': { binding: { strength: 'required', valueSet: 'urn:vs:codings' } },
      'Box.flag': { min: 1 },
    } as never),
    sd({ type: 'Box', url: PLAIN, base: BOX }),
  ];

  it('a value a binding of a candidate judged is not "judged" for the walk', async () => {
    const ctx = await testContext(definitions, { fhirpath: false });
    const result = await validate(ctx, {
      resourceType: 'Thing',
      box: { coded: { system: 'urn:s', code: 'k' } },
    });
    expect(result.issues.map((i) => i.code)).toEqual([]);
    expect(asked(result.deferred)).toEqual(['code box.coded']);
  });
});

describe('one definition is one object for the whole validation', () => {
  const THING_C = sd(
    { type: 'Thing' },
    {
      Thing: {
        constraint: [{ key: 'a', severity: 'error', human: 'bad', expression: 'false' }],
      } as never,
    },
  );
  const PROFILE = sd({ type: 'Thing', url: 'http://x/P', base: 'Thing' });

  it('a source that answers two questions with two copies: the base is still met once', async () => {
    const fcm = createMemoryManager([THING_C, PROFILE] as unknown as Record<string, unknown>[]);
    await fcm.init();
    const inner = createContext({ fcm });
    // A context made by hand: every answer is a copy, as after an eviction between two
    // questions for one definition.
    const ctx = {
      fcm,
      cache: createCache(),
      fhirschema: {
        resolve: async (...args: Parameters<typeof inner.fhirschema.resolve>) => {
          const schema = await inner.fhirschema.resolve(...args);
          return schema && structuredClone(schema);
        },
      },
    };
    const result = await validate(ctx, { resourceType: 'Thing' }, { profiles: ['http://x/P'] });
    expect(result.issues.map((i) => `${i.code} ${(i.schemaPaths ?? []).length}`)).toEqual([
      'fs601 2',
    ]);
  });
});
