import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeCanonicals,
  createMemoryManager,
  provideCanonicals,
} from '@atomic-ehr/fhir-canonical-manager';
import type { StructureDefinition } from '../../src/converter/types';
import {
  createCache,
  createContext,
  type PackageManager,
  provideFhirpath,
  provideSchemas,
  provideTerminology,
  provideValidator,
  type ResolveReference,
  type SchemasPort,
  system,
  type ValidateSettings,
} from '../../src/index';
import { CORE, type SdRows, sd } from '../support/sd';

// One context for several libraries (DESIGN.md §5.1): an application builds it with
// `system()` of @atomic-ehr/core/runtime — a cache, a package manager — and fhirschema adds
// its ports in three steps: the schemas, the FHIRPath engine, the validator.

const THING = `${CORE}Thing`;
const RESOURCE = `${CORE}Resource`;
const one = { min: 0, max: '1' };
const t = (code: string) => [{ code }];
const rule = (key: string, expression: string) => ({
  key,
  expression,
  human: expression,
  severity: 'error',
});

const DEFINITIONS: StructureDefinition[] = [
  sd({ type: 'Resource' }, { 'Resource.id': { ...one, type: t('id') } } as SdRows),
  sd({ type: 'Reference', kind: 'complex-type' }, {
    'Reference.reference': { ...one, type: t('string') },
  } as SdRows),
  sd({ type: 'Thing', base: 'Resource', version: '1.0.0' }, {
    'Thing.name': {
      ...one,
      type: t('string'),
      constraint: [rule('name-1', 'length() <= 3')],
    },
    'Thing.when': { ...one, type: t('dateTime') },
    'Thing.code': {
      ...one,
      type: t('code'),
      binding: { strength: 'required', valueSet: 'urn:vs:letters' },
    },
    'Thing.owner': {
      ...one,
      type: t('Reference'),
      // "Owned by a practitioner": decided by what the reference points to.
      constraint: [rule('own-1', "resolve().empty() or resolve().resourceType = 'Practitioner'")],
    },
  } as SdRows),
];

const memory = async (definitions = DEFINITIONS) => {
  const fcm = createMemoryManager(definitions as unknown as Record<string, unknown>[]);
  await fcm.init();
  return fcm;
};
const terminology = {
  validateCode: (_valueSet: string | undefined, value: unknown) =>
    ['a', 'b'].includes(String(value)) ? ('in' as const) : ('not-in' as const),
};
const brief = (r: {
  issues: Array<{ code: string; severity?: string; path: (string | number)[] }>;
}) => r.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.') || '(root)'}`);

// The whole chain over definitions in memory.
const whole = async (
  options: {
    fcm?: PackageManager;
    settings?: ValidateSettings;
    engine?: ResolveReference;
    validator?: ResolveReference;
  } = {},
) => {
  const fcm = options.fcm ?? (await memory());
  return system()
    .use(() => ({ cache: createCache() }))
    .use(() => ({ fcm }))
    .use(() => ({ terminology }))
    .use(provideSchemas())
    .use(provideFhirpath(options.engine ? { resolveReference: options.engine } : {}))
    .use(
      provideValidator({
        ...(options.settings ? { settings: options.settings } : {}),
        ...(options.validator ? { resolveReference: options.validator } : {}),
      }),
    )
    .start();
};

describe('provideTerminology: the terminology engine of the context', () => {
  const VS = 'http://example.org/ValueSet/letters';
  const answering = () => {
    const asked: unknown[] = [];
    const own = {
      validateCode: (_valueSet: string | undefined, value: unknown) => {
        asked.push(value);
        return ['a', 'b'].includes(String(value)) ? ('in' as const) : ('not-in' as const);
      },
    };
    return { asked, own };
  };

  it('keeps its answers in the cache of the context, and the validator reads it', async () => {
    const { asked, own } = answering();
    const fcm = await memory();
    const { ctx } = await system()
      .use(() => ({ cache: createCache() }))
      .use(() => ({ fcm }))
      .use(provideSchemas())
      .use(provideTerminology({ servers: [own] }))
      .use(provideValidator())
      .start();
    const ask = () => ctx.terminology.validateCode(VS, 'a', { type: 'code', strength: 'required' });
    expect(await ask()).toEqual({ verdict: 'in' });
    expect(await ask()).toEqual({ verdict: 'in' });
    expect(asked).toEqual(['a']);
    expect(ctx.cache.stats().find((n) => n.name === 'fhirschema.terminology')?.size).toBe(1);
    // The binding of Thing.code is answered by it: the result is final, nothing deferred.
    const result = await ctx.validator.validate({ resourceType: 'Thing', name: 'abcd', code: 'z' });
    expect(result.deferred).toBeUndefined();
    expect(brief(result)).toContain('fs501 error code');
  });

  it('takes no cache of its own: the option would be dropped without a word', () => {
    const { own } = answering();
    expect(() => provideTerminology({ servers: [own], cache: createCache() } as never)).toThrow(
      'the cache of the context',
    );
  });
});

describe('system(): fhirschema adds its ports to the context of an application', () => {
  it('one chain builds the context, and its validator answers finally', async () => {
    const { ctx, destroy } = await whole();
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.keys(ctx).sort()).toEqual([
      'cache',
      'fcm',
      'fhirpath',
      'fhirschema',
      'terminology',
      'validator',
    ]);

    const good = await ctx.validator.validate({ resourceType: 'Thing', name: 'abc', code: 'a' });
    expect(good.valid).toBe(true);
    expect(good.issues).toEqual([]);

    // An invariant (the engine of the context) and a binding (the terminology of the
    // context): both are answered — nothing is left deferred.
    const bad = await ctx.validator.validate({ resourceType: 'Thing', name: 'abcd', code: 'x' });
    expect(bad.valid).toBe(false);
    expect(brief(bad).sort()).toEqual(['fs501 error code', 'fs601 error name']);
    expect(bad.deferred).toBeUndefined();
    await destroy();
  });

  it('the options of a validation are the options of validate', async () => {
    const { ctx } = await whole();
    const result = await ctx.validator.validate(
      { resourceType: 'Thing', name: 'abc' },
      { profiles: ['http://example.org/fhir/StructureDefinition/none'] },
    );
    expect(result.issues.map((i) => i.code)).not.toEqual([]);
  });

  it('ctx.fhirschema answers a reference as a schema writes it: a url, url|version, a type name', async () => {
    const { ctx } = await whole();
    const { resolve } = ctx.fhirschema;
    expect((await resolve(THING))?.url).toBe(THING);
    expect((await resolve('Thing'))?.url).toBe(THING);
    expect((await resolve(`${THING}|1.0.0`))?.version).toBe('1.0.0');
    // A type name with a version is the type, in that version.
    expect((await resolve('Thing|1.0.0'))?.url).toBe(THING);
    expect(await resolve('Thing|9.9.9')).toBeUndefined();
    expect((await resolve(THING, { version: '1.0.0' }))?.version).toBe('1.0.0');
    expect(await resolve(`${THING}|9.9.9`)).toBeUndefined();
    expect(await resolve('NoSuchType')).toBeUndefined();
    // One definition, one object — whichever way it was asked.
    expect(await resolve('Thing')).toBe(await resolve(`${THING}|1.0.0`));
    // Two versions in one question are not chosen between.
    await expect(resolve(`${THING}|1.0.0`, { version: '2.0.0' })).rejects.toThrow(
      'another version',
    );
  });

  it('what fhirschema keeps is in the cache of the context', async () => {
    const cache = createCache();
    const fcm = await memory();
    const { ctx } = await system()
      .use(() => ({ cache, fcm }))
      .use(provideSchemas())
      .use(provideValidator({ fhirpath: false }))
      .start();
    expect(ctx.cache).toBe(cache);
    const kept = () => Object.fromEntries(cache.stats().map((s) => [s.name, s.size]));
    expect(kept()).toEqual({ 'fhirschema.schemas': 0, 'fhirschema.translations': 0 });
    await ctx.validator.validate({ resourceType: 'Thing', name: 'abc' });
    expect(kept()['fhirschema.schemas']).toBeGreaterThan(0);
    expect(kept()['fhirschema.translations']).toBeGreaterThan(0);
  });
});

describe('the package manager as a step too (fcm 0.1.2: provideCanonicals)', () => {
  it('every library is a step of one chain, over one cache; closing the system closes the manager', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fs-system-'));
    try {
      // The definitions as a package in a folder: what fcm reads from a disk.
      const folder = join(root, 'my.defs');
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, 'package.json'),
        JSON.stringify({ name: 'my.defs', version: '1.0.0' }),
      );
      // A folder is indexed by the id of each resource: the definitions of the tests have none.
      DEFINITIONS.forEach((definition, i) => {
        writeFileSync(
          join(folder, `StructureDefinition-${i}.json`),
          JSON.stringify({ ...definition, id: `definition-${i}` }),
        );
      });

      const cache = createCache();
      const { ctx, destroy } = await system()
        .use(() => ({ cache }))
        .use(
          provideCanonicals({
            packages: [],
            workingDir: join(root, 'work'),
            skipLocalDependencyInstall: true,
          }),
          closeCanonicals,
        )
        .use(() => ({ terminology }))
        .use(provideSchemas())
        .use(provideFhirpath())
        .use(provideValidator())
        .start();
      // A package added after the system has started is seen by every step: the revision of
      // the manager moves, and the schemas and the engine of the system answer by the new one.
      const when = { resourceType: 'Thing', when: '2024-01-01' };
      const typed = () => ctx.fhirpath.evaluate('when is dateTime', when, {}, { type: 'Thing' });
      const before = ctx.fcm.revision();
      expect(await ctx.fhirschema.resolve(THING)).toBeUndefined();
      expect(await typed()).toEqual([false]);

      await ctx.fcm.addLocalPackage({ name: 'my.defs', version: '1.0.0', path: folder });

      expect(ctx.fcm.revision()).toBeGreaterThan(before);
      expect((await ctx.fhirschema.resolve(THING))?.url).toBe(THING);
      expect(await typed()).toEqual([true]);
      expect(
        brief(await ctx.validator.validate({ resourceType: 'Thing', name: 'abcd', code: 'z' })),
      ).toEqual(['fs601 error name', 'fs501 error code']);
      expect(
        (await ctx.validator.validate({ resourceType: 'Thing', name: 'abc', code: 'a' })).valid,
      ).toBe(true);

      // One cache: what fcm computes and what fhirschema keeps, each under its own names.
      await ctx.fcm.getSearchParametersForResource('Thing');
      const kept = () => Object.fromEntries(cache.stats().map((s) => [s.name, s.size]));
      expect(kept()['fcm.searchParameters']).toBe(1);
      expect(kept()['fhirschema.schemas']).toBeGreaterThan(0);

      // The manager is closed with the system: it answers no more, and what it kept is gone.
      await destroy();
      expect(kept()['fcm.searchParameters']).toBe(0);
      await expect(ctx.fcm.resolveEntry(THING)).rejects.toMatchObject({ code: 'NOT_INITIALIZED' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('provideValidator', () => {
  it('without an engine in the context the default one is built for each validation', async () => {
    const { ctx } = await system()
      .use(async () => ({ cache: createCache(), fcm: await memory() }))
      .use(provideSchemas())
      .use(provideValidator())
      .start();
    expect('fhirpath' in ctx).toBe(false);
    expect(brief(await ctx.validator.validate({ resourceType: 'Thing', name: 'abcd' }))).toEqual([
      'fs601 error name',
    ]);
  });

  it('fhirpath: false — invariants are not evaluated, whatever engine the context has', async () => {
    const { ctx } = await system()
      .use(async () => ({ cache: createCache(), fcm: await memory() }))
      .use(provideSchemas())
      .use(provideFhirpath())
      .use(provideValidator({ fhirpath: false }))
      .start();
    expect('fhirpath' in ctx).toBe(true);
    const result = await ctx.validator.validate({ resourceType: 'Thing', name: 'abcd' });
    expect(result.issues).toEqual([]);
  });

  it('without a terminology in the context a binding stays deferred', async () => {
    const { ctx } = await system()
      .use(async () => ({ cache: createCache(), fcm: await memory() }))
      .use(provideSchemas())
      .use(provideValidator({ fhirpath: false }))
      .start();
    const result = await ctx.validator.validate({ resourceType: 'Thing', code: 'x' });
    expect(result.issues).toEqual([]);
    expect((result.deferred ?? []).map((d) => d.type)).toEqual(['terminology']);
  });

  it('onTrace with an engine in the context is an error: the sink belongs to who builds the engine', async () => {
    const fcm = await memory();
    const built = system()
      .use(() => ({ cache: createCache(), fcm }))
      .use(provideSchemas())
      .use(provideFhirpath())
      .use(provideValidator({ onTrace: () => {} }))
      .start();
    await expect(built).rejects.toThrow('provideFhirpath({ onTrace })');
    // Without an engine in the context the validator builds its own, with this sink.
    const got: unknown[] = [];
    const traced = [
      DEFINITIONS[0] as StructureDefinition,
      sd({ type: 'Thing', base: 'Resource' }, {
        'Thing.name': {
          ...one,
          type: t('string'),
          constraint: [rule('t-1', "trace('n').exists()")],
        },
      } as SdRows),
    ];
    const tracing = await system()
      .use(async () => ({ cache: createCache(), fcm: await memory(traced) }))
      .use(provideSchemas())
      .use(provideValidator({ onTrace: (event) => got.push(event.values) }))
      .start();
    await tracing.ctx.validator.validate({ resourceType: 'Thing', name: 'abc' });
    expect(got).toEqual([['abc']]);
  });

  it('settings are the settings of the validator', async () => {
    const settings = {
      skip: [{ rule: 'constraint', schema: THING, key: 'name-1' }],
    } as ValidateSettings;
    const { ctx } = await whole({ settings });
    expect(brief(await ctx.validator.validate({ resourceType: 'Thing', name: 'abcd' }))).toEqual(
      [],
    );
  });
});

describe('the ports are called as methods', () => {
  // An application may give its own `fhirschema`: an object that reads `this`.
  const NAMED = 'http://example.org/StructureDefinition/named-thing';
  const DERIVED = 'http://example.org/StructureDefinition/derived-thing';
  const OTHER = 'http://example.org/StructureDefinition/other-thing';
  const LINKED: StructureDefinition[] = [
    DEFINITIONS[0] as StructureDefinition,
    DEFINITIONS[1] as StructureDefinition,
    // The owner is allowed only through a profile: what the target claims is checked later.
    sd({ type: 'Thing', base: 'Resource' }, {
      'Thing.owner': { ...one, type: [{ code: 'Reference', targetProfile: [NAMED] }] },
    } as SdRows),
    sd({ type: 'Thing', url: NAMED, base: 'Thing' }, {} as SdRows),
    sd({ type: 'Thing', url: DERIVED, base: NAMED }, {} as SdRows),
    sd({ type: 'Thing', url: OTHER, base: 'Thing' }, {} as SdRows),
  ];
  const linked = async (profiles: string[]) => {
    const fcm = await memory(LINKED);
    return system()
      .use(() => ({ cache: createCache(), fcm }))
      .use((ctx) => ({
        fhirschema: {
          source: createContext({ fcm: ctx.fcm, cache: ctx.cache }).fhirschema as SchemasPort,
          resolve(ref: string, options?: Parameters<SchemasPort['resolve']>[1]) {
            return this.source.resolve(ref, options);
          },
        },
      }))
      .use(
        provideValidator({
          fhirpath: false,
          referenceResolver: { resolve: () => ({ verdict: 'resolved', profiles }) },
        }),
      )
      .start();
  };
  const data = { resourceType: 'Thing', owner: { reference: 'Thing/1' } };

  it('a schemas port that reads this answers the walk and the deferred checks', async () => {
    // The walk asks for Thing; the deferred check of the reference asks for the base of the
    // profile its target claims (is the derived profile the named one?).
    const { ctx } = await linked([DERIVED]);
    expect(brief(await ctx.validator.validate(data))).toEqual([]);
    // A profile whose bases are all here and are not the named one: told, a finding.
    const other = await linked([OTHER]);
    expect(brief(await other.ctx.validator.validate(data))).toEqual([
      'fs1007 error owner.reference',
    ]);
    // A profile the port has no definition of: not known, so not a finding.
    const unknown = await (await linked(['urn:other'])).ctx.validator.validate(data);
    expect([brief(unknown), unknown.notChecked?.map((n) => n.reason)]).toEqual([
      [],
      [
        'whether the target has a required profile is not known: the profile urn:other is not found',
      ],
    ]);
  });
});

describe('provideFhirpath: one engine for the system', () => {
  const owned = { resourceType: 'Thing', owner: { reference: 'Organization/1' } };

  it('resolve() asks the validator first, then the engine', async () => {
    const organization = () => ({ resourceType: 'Organization' });
    const practitioner = () => ({ resourceType: 'Practitioner' });
    const check = async (options: Parameters<typeof whole>[0]) =>
      brief(await (await whole(options)).ctx.validator.validate(owned));
    expect(await check({})).toEqual([]);
    expect(await check({ engine: organization })).toEqual(['fs601 error owner']);
    expect(await check({ validator: organization })).toEqual(['fs601 error owner']);
    expect(await check({ validator: practitioner, engine: organization })).toEqual([]);
    expect(await check({ validator: () => undefined, engine: organization })).toEqual([
      'fs601 error owner',
    ]);
  });

  it('a host that throws has not found the target: the other one is still asked', async () => {
    const organization = () => ({ resourceType: 'Organization' });
    const offline = () => {
      throw new Error('offline');
    };
    const rejecting = () => Promise.reject(new Error('offline'));
    const check = async (options: Parameters<typeof whole>[0]) =>
      brief(await (await whole(options)).ctx.validator.validate(owned));
    let asked = 0;
    const counted = () => {
      asked++;
      return organization();
    };
    expect(await check({ validator: offline, engine: counted })).toEqual(['fs601 error owner']);
    expect(asked).toBeGreaterThan(0);
    expect(await check({ validator: rejecting, engine: organization })).toEqual([
      'fs601 error owner',
    ]);
    // Neither finds it: "not found", as one host that throws is (DESIGN.md, `resolve()`).
    expect(await check({ validator: offline, engine: () => undefined })).toEqual([]);
    expect(await check({ validator: offline, engine: offline })).toEqual([]);
  });

  it('a failure of the definitions inside the engine is the failure of that validation only', async () => {
    // Thing and Resource are asked by the walk; what else is asked, the engine asks while
    // it evaluates the invariant.
    const real = await memory();
    let down = true;
    const fcm: PackageManager = {
      resolveEntry: async (url, options) => {
        if (down && url !== THING && url !== RESOURCE) throw new Error('offline');
        return real.resolveEntry(url, options);
      },
      read: (entry) => real.read(entry as never),
      revision: () => real.revision(),
    };
    const { ctx } = await whole({ fcm });
    await expect(ctx.validator.validate(owned)).rejects.toThrow('offline');
    down = false;
    expect((await ctx.validator.validate(owned)).issues).toEqual([]);
  });

  it('a type only the engine asks for is asked through the lookup of the validation', async () => {
    // `ofType(Quantity)` on a string: the walk never asks for Quantity, the engine does. The
    // validator gives the engine the schemas of its run with each call, so a failure there
    // is the failure of this validation — not an invariant that "could not be evaluated".
    const typed = [
      sd({ type: 'Thing' }, {
        'Thing.name': {
          ...one,
          type: t('string'),
          constraint: [rule('name-2', 'ofType(Quantity).empty()')],
        },
      } as SdRows),
    ];
    const real = await memory(typed);
    const asked: string[] = [];
    let down = true;
    const fcm: PackageManager = {
      resolveEntry: async (url, options) => {
        asked.push(url.replace(CORE, ''));
        if (down && url === `${CORE}Quantity`) throw new Error('offline');
        return real.resolveEntry(url, options);
      },
      read: (entry) => real.read(entry as never),
      revision: () => real.revision(),
    };
    const { ctx } = await whole({ fcm });
    const data = { resourceType: 'Thing', name: 'abc' };
    await expect(ctx.validator.validate(data)).rejects.toThrow('offline');
    expect([...new Set(asked)]).toEqual(['Thing', 'Quantity']);
    down = false;
    expect((await ctx.validator.validate(data)).issues).toEqual([]);
  });

  it('called by itself it types the value by the schemas of the context, of their revision', async () => {
    let revision = 0;
    const held: Record<string, StructureDefinition> = {
      [THING]: DEFINITIONS[2] as StructureDefinition,
    };
    const fcm: PackageManager = {
      resolveEntry: async (url) => {
        if (!held[url]) {
          const { FcmError } = await import('@atomic-ehr/fhir-canonical-manager');
          throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
        }
        return { id: url, resourceType: 'StructureDefinition' };
      },
      read: async (entry) => held[entry.id],
      revision: () => revision,
    };
    const { ctx } = await system()
      .use(() => ({ cache: createCache(), fcm }))
      .use(provideSchemas())
      .use(provideFhirpath())
      .start();
    const data = { resourceType: 'Thing', when: '2024-01-01' };
    const typed = () => ctx.fhirpath.evaluate('when is dateTime', data, {}, { type: 'Thing' });
    expect(await typed()).toEqual([true]);

    // The definition changes: while the revision stands, the engine answers as it learned.
    held[THING] = sd({ type: 'Thing' }, { 'Thing.when': { ...one, type: t('string') } } as SdRows);
    expect(await typed()).toEqual([true]);
    revision = 1;
    expect(await typed()).toEqual([false]);
  });
});
