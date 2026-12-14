import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import {
  createRegistry,
  type ValidateContext,
  fromSchemas,
  validate,
  versionsFromParameters,
} from '../../src/index';
import { validateWith } from '../test-helpers';

// `settings.versions` is the version manifest: `url|version` for references that state
// no version. Such a reference then behaves as if it were written with that version.
// docs/canonical-versions.md.

const U = 'http://example.org/StructureDefinition/';
const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const schema = (name: string, more: Record<string, unknown> = {}) =>
  ({
    url: `${U}${name}`,
    name,
    type: name,
    kind: 'resource',
    class: 'resource',
    ...more,
  }) as unknown as FHIRSchema;
const profile = (name: string, version: string, more: Record<string, unknown> = {}) =>
  schema(name, { type: 'Thing', class: 'profile', derivation: 'constraint', version, ...more });

const Thing = schema('Thing', {
  elements: {
    resourceType: { type: 'code' },
    meta: { elements: { profile: { type: 'canonical', array: true } } },
    code: { type: 'code' },
    note: { type: 'string' },
    part: { type: 'Part' },
    extension: { type: 'Extension', array: true },
  },
});
const Extension = schema('Extension', {
  kind: 'complex-type',
  class: 'type',
  elements: { url: { type: 'uri' }, valueString: { type: 'string' } },
});
const part = (version: string, required: string[]) =>
  schema('Part', {
    url: `${CORE}Part`,
    version,
    kind: 'complex-type',
    class: 'type',
    elements: { a: { type: 'string' }, b: { type: 'string' } },
    required,
  });
const P1 = profile('P', '1.0.0', { required: ['note'] });
const P2 = profile('P', '2.0.0', { required: ['code'] });
const P = `${U}P`;

// A registry that keeps every version; without a version it answers with the last given.
function byVersion(...schemas: FHIRSchema[]): (ref: string) => FHIRSchema | undefined {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s);
    if (s.derivation !== 'constraint') map.set(s.name, s);
    if (s.version) map.set(`${s.url}|${s.version}`, s);
  }
  return (ref) => map.get(ref);
}
// A registry keyed by url alone.
function byUrl(...schemas: FHIRSchema[]): (ref: string) => FHIRSchema | undefined {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s);
    if (s.derivation !== 'constraint') map.set(s.name, s);
  }
  return (ref) => map.get(ref);
}

const run = async (
  resolve: Parameters<typeof fromSchemas>[0],
  versions: string[] | undefined,
  data: unknown,
  strict = false,
) => {
  const ctx: ValidateContext = {
    resolve: fromSchemas(resolve),
    ...(versions ? { settings: { versions } } : {}),
  };
  const result = await validate(ctx, [], data, { fhirpath: false, strict });
  return result.issues.map(
    (i) =>
      `${i.code} ${i.severity} ${i.path.join('.') || '(root)'} ${String(i.expected)}` +
      (i.got === undefined ? '' : ` got ${String(i.got)}`),
  );
};
const thing = (profiles: string[], rest: Record<string, unknown> = {}) => ({
  resourceType: 'Thing',
  meta: { profile: profiles },
  ...rest,
});

describe('settings.versions: a reference without a version', () => {
  const all = byVersion(Thing, Extension, P1, P2);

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
    const one = byUrl(Thing, Extension, P2);
    expect(await run(one, [`${P}|2.0.0`], thing([P]))).toEqual(['fs301 error code code']);
  });

  it('the pinned version is not loaded: the same error as for a version in the reference', async () => {
    const one = byUrl(Thing, Extension, P2);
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
    const one = byUrl(Thing, Extension, P2);
    const ctx: ValidateContext = {
      resolve: fromSchemas(one),
      settings: { versions: [`${P}|1.0.0`], skip: [{ rule: 'profile', key: P }] },
    };
    expect((await validate(ctx, [], thing([P]), { fhirpath: false })).issues).toEqual([]);
  });
});

describe('settings.versions: the other places a schema is looked up', () => {
  it('`base`', async () => {
    const leaf = profile('Leaf', '1.0.0', { base: P });
    const all = byVersion(Thing, Extension, P1, P2, leaf);
    const data = thing([`${U}Leaf`]);
    expect(await run(all, undefined, data)).toEqual(['fs301 error code code']);
    expect(await run(all, [`${P}|1.0.0`], data)).toEqual(['fs301 error note note']);
    expect(await run(byUrl(Thing, Extension, P2, leaf), [`${P}|1.0.0`], data)).toEqual([
      `fs701 error (root) ${P}|1.0.0 got ${P}|2.0.0`,
    ]);
  });

  it('a type name is pinned through its core url', async () => {
    const all = byVersion(Thing, Extension, part('4.0.1', ['a']), part('5.0.0', ['b']));
    const data = { resourceType: 'Thing', part: { a: 'x' } };
    expect(await run(all, undefined, data)).toEqual(['fs301 error part.b b']);
    expect(await run(all, [`${CORE}Part|4.0.1`], data)).toEqual([]);
    // A registry that knows the type by name only: the loaded one has to be that version.
    const byName: (ref: string) => FHIRSchema | undefined = (ref) =>
      ref === 'Part' ? part('5.0.0', ['b']) : byUrl(Thing, Extension)(ref);
    expect(await run(byName, [`${CORE}Part|5.0.0`], data)).toEqual(['fs301 error part.b b']);
    // (The type is then not applied, so its elements are reported as unknown too.)
    const missing = await run(byName, [`${CORE}Part|4.0.1`], data);
    expect(missing.filter((line) => line.startsWith('fs701'))).toEqual([
      `fs701 error part ${CORE}Part|4.0.1 got ${CORE}Part|5.0.0`,
    ]);
  });

  it('an extension url', async () => {
    const ext = (version: string, required: string[]) =>
      schema('marked', {
        type: 'Extension',
        kind: 'complex-type',
        class: 'extension',
        derivation: 'constraint',
        base: `${U}Extension`,
        version,
        required,
      });
    const data = { resourceType: 'Thing', extension: [{ url: `${U}marked` }] };
    const all = byVersion(Thing, Extension, ext('1.0.0', ['valueString']), ext('2.0.0', []));
    expect(await run(all, undefined, data)).toEqual([]);
    expect(await run(all, [`${U}marked|1.0.0`], data)).toEqual([
      'fs301 error extension.0.valueString valueString',
    ]);
    expect(
      await run(byUrl(Thing, Extension, ext('2.0.0', [])), [`${U}marked|1.0.0`], data),
    ).toEqual([`fs701 error extension.0 ${U}marked|1.0.0 got ${U}marked|2.0.0`]);
  });

  it('the manifest is asked before the packages of a registry', async () => {
    const leaf = profile('Leaf', '1.0.0', { base: P });
    const registry = createRegistry({
      packages: [
        { name: 'core', version: '1.0.0', schemas: [Thing, Extension] },
        { name: 'p', version: '1.0.0', schemas: [P1] },
        { name: 'p', version: '2.0.0', schemas: [P2] },
        { name: 'leaf', version: '1.0.0', dependencies: { p: '1.0.0' }, schemas: [leaf] },
      ],
    });
    const data = thing([`${U}Leaf`]);
    expect(await run(registry, undefined, data)).toEqual(['fs301 error note note']);
    expect(await run(registry, [`${P}|2.0.0`], data)).toEqual(['fs301 error code code']);
  });
});

describe('settings.versions: binding.valueSet', () => {
  const VS = 'http://example.org/ValueSet/colors';
  const Bound = schema('Bound', {
    elements: {
      resourceType: { type: 'code' },
      color: { type: 'code', binding: { strength: 'required', valueSet: VS } },
      shade: { type: 'code', binding: { strength: 'required', valueSet: `${VS}|0.9` } },
    },
  });
  const check = async (versions: string[] | undefined) => {
    const asked: string[] = [];
    const terminology = {
      validateCode: (valueSet: string) => {
        asked.push(valueSet);
        return 'not-in' as const;
      },
    };
    const result = await validateWith(
      { resolve: fromSchemas(byUrl(Bound)), ...(versions ? { settings: { versions } } : {}) },
      [],
      { resourceType: 'Bound', color: 'red', shade: 'dark' },
      { fhirpath: false, terminology },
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
    const result = await validateWith(
      {
        resolve: fromSchemas(byUrl(Bound)),
        settings: {
          versions: [`${VS}|1.0.0`],
          skip: [{ rule: 'binding', schema: `${U}Bound`, path: 'color' }],
        },
      },
      [],
      { resourceType: 'Bound', color: 'red' },
      {
        fhirpath: false,
        terminology: {
          validateCode: (valueSet: string) => {
            asked.push(valueSet);
            return 'not-in' as const;
          },
        },
      },
    );
    expect({ asked, issues: result.issues.length }).toEqual({ asked: [], issues: 0 });
  });
});

describe('settings.versions: errors in the configuration', () => {
  const resolve = byUrl(Thing, Extension);
  const error = async (versions: unknown) => {
    try {
      await validate(
        { resolve: fromSchemas(resolve), settings: { versions } as never },
        [],
        thing([]),
      );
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
    expect(await run(byVersion(Thing, Extension, P1, P2), versions, thing([P]))).toEqual([
      'fs301 error note note',
    ]);
  });
});
