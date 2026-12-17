import { describe, expect, it } from 'bun:test';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import type { StructureDefinition } from '../../src/converter/types';
import {
  type Context,
  type CreateContextOptions,
  createContext,
  resolveDeferred,
  validate,
  versionsFromParameters,
} from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// `settings.versions` is the version manifest: `url|version` for references that state
// no version. Such a reference then behaves as if it were written with that version.
// docs/canonical-versions.md.

const U = 'http://example.org/StructureDefinition/';
const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const versioned = (definition: StructureDefinition, version?: string) =>
  (version ? { ...definition, version } : definition) as StructureDefinition;
const profile = (name: string, version: string, rows: SdRows = {}, base = `${CORE}Thing`) =>
  versioned(sd({ type: 'Thing', url: `${U}${name}`, base }, rows), version);

// Thing is a core type here, so `resourceType: 'Thing'` finds it by name.
const Thing = sd(
  { type: 'Thing', url: `${CORE}Thing`, derivation: 'specialization' },
  {
    'Thing.meta': {},
    'Thing.meta.profile': { max: '*', type: [{ code: 'canonical' }] },
    'Thing.code': { type: [{ code: 'code' }] },
    'Thing.note': { type: [{ code: 'string' }] },
    'Thing.part': { type: [{ code: 'Part' }] },
    'Thing.extension': { max: '*', type: [{ code: 'Extension' }] },
  },
);
const Extension = sd(
  {
    type: 'Extension',
    url: `${CORE}Extension`,
    kind: 'complex-type',
    derivation: 'specialization',
  },
  {
    'Extension.url': { type: [{ code: 'uri' }] },
    'Extension.valueString': { type: [{ code: 'string' }] },
  },
);
const part = (version: string, required: string[]) =>
  versioned(
    sd(
      { type: 'Part', url: `${CORE}Part`, kind: 'complex-type', derivation: 'specialization' },
      Object.fromEntries(
        ['a', 'b'].map((name) => [
          `Part.${name}`,
          { type: [{ code: 'string' }], ...(required.includes(name) ? { min: 1 } : {}) },
        ]),
      ),
    ),
    version,
  );
const P1 = profile('P', '1.0.0', { 'Thing.note': { min: 1 } });
const P2 = profile('P', '2.0.0', { 'Thing.code': { min: 1 } });
const P = `${U}P`;

// The package manager keeps every version given; without a version it answers with the
// first given, so the list (newest last) goes in reversed: the last given answers.
// A test that needs "a registry keyed by url" gives it one version only.
const context = (
  definitions: StructureDefinition[],
  versions: string[] | undefined,
  options: Omit<CreateContextOptions, 'fcm' | 'settings'> = {},
) =>
  testContext([...definitions].reverse(), {
    fhirpath: false,
    ...options,
    ...(versions ? { settings: { versions } } : {}),
  });

const lines = (issues: Awaited<ReturnType<typeof validate>>['issues']) =>
  issues.map(
    (i) =>
      `${i.code} ${i.severity} ${i.path.join('.') || '(root)'} ${String(i.expected)}` +
      (i.got === undefined ? '' : ` got ${String(i.got)}`),
  );
const run = async (
  definitions: StructureDefinition[] | Context,
  versions: string[] | undefined,
  data: unknown,
  strict = false,
) => {
  const ctx = Array.isArray(definitions) ? await context(definitions, versions) : definitions;
  return lines((await validate(ctx, data, { strict })).issues);
};
const thing = (profiles: string[], rest: Record<string, unknown> = {}) => ({
  resourceType: 'Thing',
  meta: { profile: profiles },
  ...rest,
});

describe('settings.versions: a reference without a version', () => {
  const all = [Thing, Extension, P1, P2];

  it('gets the version the manifest names', async () => {
    expect(await run(all, undefined, thing([P]))).toEqual(['fs301 error code code']);
    expect(await run(all, [`${P}|1.0.0`], thing([P]))).toEqual(['fs301 error note note']);
    expect(await run(all, [`${P}|2.0.0`], thing([P]))).toEqual(['fs301 error code code']);
  });

  it('a reference that states its own version keeps it', async () => {
    expect(await run(all, [`${P}|1.0.0`], thing([`${P}|2.0.0`]))).toEqual([
      'fs301 error code code',
    ]);
  });

  it('works with a registry keyed by url: the loaded version has to be the pinned one', async () => {
    const one = [Thing, Extension, P2];
    expect(await run(one, [`${P}|2.0.0`], thing([P]))).toEqual(['fs301 error code code']);
  });

  it('the pinned version is not loaded: the same error as for a version in the reference', async () => {
    const one = [Thing, Extension, P2];
    const expected = [`fs701 error meta.profile ${P}|1.0.0 got ${P}|2.0.0`];
    expect(await run(one, [`${P}|1.0.0`], thing([P]))).toEqual(expected);
    expect(await run(one, [`${P}|1.0.0`], thing([P]), true)).toEqual(expected);
    expect(await run(all, [`${P}|3.0.0`], thing([P]))).toEqual([
      `fs701 error meta.profile ${P}|3.0.0 got ${P}|2.0.0`,
    ]);
  });

  it('a url the registry does not have at all is not an error', async () => {
    // A manifest of an IG lists value sets and code systems too.
    const versions = ['http://example.org/ValueSet/colors|1.0.0', `${U}Nope|1.0.0`];
    expect(await run(all, versions, thing([P]))).toEqual(['fs301 error code code']);
    expect(await run(all, versions, thing([`${U}Nope`]))).toEqual([]);
    expect(await run(all, versions, thing([`${U}Nope`]), true)).toEqual([
      `fs701 error meta.profile ${U}Nope|1.0.0`,
    ]);
  });

  it('the rule keeps the address as written, so it can be switched off', async () => {
    const ctx = await testContext([Thing, Extension, P2], {
      fhirpath: false,
      settings: { versions: [`${P}|1.0.0`], skip: [{ rule: 'profile', key: P }] },
    });
    expect((await validate(ctx, thing([P]))).issues).toEqual([]);
  });
});

describe('settings.versions: the other places a schema is looked up', () => {
  it('`base`', async () => {
    const leaf = profile('Leaf', '1.0.0', {}, P);
    const all = [Thing, Extension, P1, P2, leaf];
    const data = thing([`${U}Leaf`]);
    expect(await run(all, undefined, data)).toEqual(['fs301 error code code']);
    expect(await run(all, [`${P}|1.0.0`], data)).toEqual(['fs301 error note note']);
    expect(await run([Thing, Extension, P2, leaf], [`${P}|1.0.0`], data)).toEqual([
      `fs701 error (root) ${P}|1.0.0 got ${P}|2.0.0`,
    ]);
  });

  it('a type name is pinned through its core url', async () => {
    const all = [Thing, Extension, part('4.0.1', ['a']), part('5.0.0', ['b'])];
    const data = { resourceType: 'Thing', part: { a: 'x' } };
    expect(await run(all, undefined, data)).toEqual(['fs301 error part.b b']);
    expect(await run(all, [`${CORE}Part|4.0.1`], data)).toEqual([]);
    // A registry with one version of the type: the loaded one has to be that version.
    const byName = [Thing, Extension, part('5.0.0', ['b'])];
    expect(await run(byName, [`${CORE}Part|5.0.0`], data)).toEqual(['fs301 error part.b b']);
    // (The type is then not applied, so its elements are reported as unknown too.)
    const missing = await run(byName, [`${CORE}Part|4.0.1`], data);
    expect(missing.filter((line) => line.startsWith('fs701'))).toEqual([
      `fs701 error part ${CORE}Part|4.0.1 got ${CORE}Part|5.0.0`,
    ]);
  });

  it('an extension url', async () => {
    const ext = (version: string, required: string[]) =>
      versioned(
        sd(
          { type: 'Extension', url: `${U}marked`, kind: 'complex-type', base: 'Extension' },
          required.includes('valueString') ? { 'Extension.valueString': { min: 1 } } : {},
        ),
        version,
      );
    const data = { resourceType: 'Thing', extension: [{ url: `${U}marked` }] };
    const all = [Thing, Extension, ext('1.0.0', ['valueString']), ext('2.0.0', [])];
    expect(await run(all, undefined, data)).toEqual([]);
    expect(await run(all, [`${U}marked|1.0.0`], data)).toEqual([
      'fs301 error extension.0.valueString valueString',
    ]);
    expect(await run([Thing, Extension, ext('2.0.0', [])], [`${U}marked|1.0.0`], data)).toEqual([
      `fs701 error extension.0 ${U}marked|1.0.0 got ${U}marked|2.0.0`,
    ]);
  });

  it('the manifest is asked before the packages of a registry', async () => {
    const leaf = profile('Leaf', '1.0.0', {}, P);
    const registry = async (versions?: string[]) => {
      const fcm = createMemoryManager({
        packages: [
          { name: 'leaf', version: '1.0.0', dependencies: { p: '1.0.0' }, resources: [leaf] },
          { name: 'core', version: '1.0.0', resources: [Thing, Extension] },
          { name: 'p', version: '1.0.0', resources: [P1] },
          { name: 'p', version: '2.0.0', resources: [P2] },
        ] as never,
      });
      await fcm.init();
      return createContext({
        fcm,
        fhirpath: false,
        ...(versions ? { settings: { versions } } : {}),
      });
    };
    const data = thing([`${U}Leaf`]);
    expect(await run(await registry(), undefined, data)).toEqual(['fs301 error note note']);
    expect(await run(await registry([`${P}|2.0.0`]), [`${P}|2.0.0`], data)).toEqual([
      'fs301 error code code',
    ]);
  });
});

describe('settings.versions: binding.valueSet', () => {
  const VS = 'http://example.org/ValueSet/colors';
  const Bound = sd(
    { type: 'Bound', url: `${U}Bound`, derivation: 'specialization' },
    {
      'Bound.color': { type: [{ code: 'code' }], binding: { strength: 'required', valueSet: VS } },
      'Bound.shade': {
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet: `${VS}|0.9` },
      },
    },
  );
  const check = async (versions: string[] | undefined) => {
    const asked: string[] = [];
    const terminology = {
      validateCode: (valueSet: string) => {
        asked.push(valueSet);
        return 'not-in' as const;
      },
    };
    const ctx = await context([Bound], versions, { terminology });
    const result = await resolveDeferred(
      ctx,
      await validate(
        ctx,
        { resourceType: 'Bound', color: 'red', shade: 'dark' },
        { profiles: [`${U}Bound`] },
      ),
    );
    return {
      asked,
      expected: result.issues.map((i) => `${i.path.join('.')} ${String(i.expected)}`),
    };
  };

  it('the terminology engine is asked for the version the manifest names', async () => {
    expect(await check(undefined)).toEqual({
      asked: [VS, `${VS}|0.9`],
      expected: [`color ${VS}`, `shade ${VS}|0.9`],
    });
    // The binding that states its own version keeps it.
    expect(await check([`${VS}|1.0.0`])).toEqual({
      asked: [`${VS}|1.0.0`, `${VS}|0.9`],
      expected: [`color ${VS}|1.0.0`, `shade ${VS}|0.9`],
    });
  });

  it('the address of the rule does not change: the binding is skipped as before', async () => {
    const asked: string[] = [];
    const ctx = await testContext([Bound], {
      fhirpath: false,
      settings: {
        versions: [`${VS}|1.0.0`],
        skip: [{ rule: 'binding', schema: `${U}Bound`, path: 'color' }],
      },
      terminology: {
        validateCode: (valueSet: string) => {
          asked.push(valueSet);
          return 'not-in' as const;
        },
      },
    });
    const result = await resolveDeferred(
      ctx,
      await validate(ctx, { resourceType: 'Bound', color: 'red' }, { profiles: [`${U}Bound`] }),
    );
    expect({ asked, issues: result.issues.length }).toEqual({ asked: [], issues: 0 });
  });
});

describe('settings.versions: errors in the configuration', () => {
  const error = async (versions: unknown) => {
    try {
      const ctx = await testContext([Thing, Extension], { settings: { versions } as never });
      await validate(ctx, thing([]));
    } catch (e) {
      return (e as Error).message;
    }
    return 'no error';
  };

  it('a wrong shape throws', async () => {
    expect(await error('x|1')).toBe(
      'fhirschema validator config: versions must be a list of "url|version"',
    );
    for (const entry of [P, `${P}|`, '|1.0.0', 42]) {
      expect(await error([entry])).toBe(
        `fhirschema validator config: versions[0] must be "url|version", got ${JSON.stringify(entry)}`,
      );
    }
  });

  it('one url pinned to two versions throws; the same pin twice does not', async () => {
    expect(await error([`${P}|1.0.0`, `${P}|2.0.0`])).toBe(
      `fhirschema validator config: versions pins ${P} to both 1.0.0 and 2.0.0`,
    );
    expect(await error([`${P}|1.0.0`, `${P}|1.0.0`])).toBe('no error');
    expect(await error([])).toBe('no error');
  });
});

describe('versionsFromParameters', () => {
  it('reads the canonical and value set pins of a FHIR manifest', () => {
    const manifest = {
      resourceType: 'Parameters',
      parameter: [
        { name: 'default-canonical-version', valueCanonical: `${P}|1.0.0` },
        { name: 'default-valueset-version', valueCanonical: 'http://example.org/ValueSet/v|2' },
        { name: 'default-canonical-version', valueUri: `${U}Q|3.0.0` },
        // the terminology engine's, and things that pin nothing
        { name: 'system-version', valueCanonical: 'http://loinc.org|2.56' },
        { name: 'force-canonical-version', valueCanonical: `${U}F|1.0.0` },
        { name: 'default-canonical-version', valueCanonical: `${U}NoVersion` },
        { name: 'displayLanguage', valueCode: 'en' },
      ],
    };
    expect(versionsFromParameters(manifest)).toEqual([
      `${P}|1.0.0`,
      'http://example.org/ValueSet/v|2',
      `${U}Q|3.0.0`,
    ]);
    expect(versionsFromParameters({ resourceType: 'Parameters' })).toEqual([]);
  });

  it('anything but a Parameters resource throws', () => {
    expect(() => versionsFromParameters({ resourceType: 'Library' })).toThrow(
      'fhirschema validator config: versionsFromParameters: a Parameters resource is expected',
    );
  });

  it('its result goes straight into settings.versions', async () => {
    const versions = versionsFromParameters({
      resourceType: 'Parameters',
      parameter: [{ name: 'default-canonical-version', valueCanonical: `${P}|1.0.0` }],
    });
    expect(await run([Thing, Extension, P1, P2], versions, thing([P]))).toEqual([
      'fs301 error note note',
    ]);
  });
});
