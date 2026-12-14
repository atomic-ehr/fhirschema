import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateContext, validate, fromSchemas } from '../../src/validator/index';

// A canonical may pin a version (`url|version`). Every lookup of a schema understands
// that, whatever the registry is keyed by. A pinned version that is not loaded is an
// error everywhere; a schema of another version is never used in its place.

const U = 'http://example.org/StructureDefinition/';
const schema = (s: Record<string, unknown>) =>
  ({ kind: 'resource', class: 'resource', ...s }) as unknown as FHIRSchema;

const Thing = schema({
  url: `${U}Thing`,
  name: 'Thing',
  type: 'Thing',
  version: '1.0.0',
  elements: {
    resourceType: { type: 'code' },
    meta: { type: 'Meta' },
    code: { type: 'code' },
    note: { type: 'string' },
    amount: { type: 'Money', profiles: [{ schema: `${U}SmallMoney|2.0.0` }] },
    extension: { type: 'Extension', array: true },
  },
});
const Meta = schema({
  url: `${U}Meta`,
  name: 'Meta',
  type: 'Meta',
  kind: 'complex-type',
  class: 'type',
  elements: { profile: { type: 'canonical', array: true } },
});
const Money = schema({
  url: `${U}Money`,
  name: 'Money',
  type: 'Money',
  kind: 'complex-type',
  class: 'type',
  elements: { value: { type: 'decimal' }, currency: { type: 'code' } },
});
const Extension = schema({
  url: `${U}Extension`,
  name: 'Extension',
  type: 'Extension',
  kind: 'complex-type',
  class: 'type',
  elements: { url: { type: 'uri' }, valueString: { type: 'string' } },
});
const profile = (version: string | undefined, required: string[], extra = {}) =>
  schema({
    url: `${U}ThingProfile`,
    name: 'ThingProfile',
    type: 'Thing',
    class: 'profile',
    derivation: 'constraint',
    base: `${U}Thing`,
    ...(version ? { version } : {}),
    required,
    ...extra,
  });
const V1 = profile('1.0.0', ['note']);
const V2 = profile('2.0.0', ['code']);
const smallMoney = (version: string) =>
  schema({
    url: `${U}SmallMoney`,
    name: 'SmallMoney',
    type: 'Money',
    kind: 'complex-type',
    class: 'profile',
    derivation: 'constraint',
    base: `${U}Money`,
    version,
    required: ['currency'],
  });
const Marked = schema({
  url: `${U}marked`,
  name: 'marked',
  type: 'Extension',
  kind: 'complex-type',
  class: 'extension',
  derivation: 'constraint',
  base: `${U}Extension`,
  version: '1.0.0',
  required: ['valueString'],
});

const CORE = [Thing, Meta, Money, Extension, Marked];

// The registry most callers have: one schema per url (README: `schemaCache[canonical]`).
function byUrl(...schemas: FHIRSchema[]) {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s);
    map.set(s.name, s);
  }
  const asked: string[] = [];
  const ctx: ValidateContext = {
    resolve: fromSchemas((ref) => {
      asked.push(ref);
      return map.get(ref);
    }),
  };
  return { ctx, asked };
}

// A registry that keeps several versions and answers `url|version` itself.
function byVersion(...schemas: FHIRSchema[]): ValidateContext {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s); // the last one given is the default
    map.set(s.name, s);
    if (s.version) map.set(`${s.url}|${s.version}`, s);
  }
  return { resolve: fromSchemas((ref) => map.get(ref)) };
}

const thing = (profiles: string[], rest: Record<string, unknown> = {}) => ({
  resourceType: 'Thing',
  meta: { profile: profiles },
  ...rest,
});
const brief = (r: {
  issues: Array<{
    code: string;
    severity?: string;
    path: (string | number)[];
    expected?: unknown;
    got?: unknown;
  }>;
}) =>
  r.issues.map(
    (i) =>
      `${i.code} ${i.severity} ${i.path.join('.') || '(root)'} ${String(i.expected)}` +
      (i.got === undefined ? '' : ` got ${String(i.got)}`),
  );
const P = `${U}ThingProfile`;

describe('meta.profile with a version, a registry keyed by url', () => {
  it('the version that is loaded: the profile is applied', async () => {
    const { ctx } = byUrl(...CORE, V2);
    expect(brief(await validate(ctx, [], thing([`${P}|2.0.0`])))).toEqual([
      'fs301 error code code',
    ]);
    expect(brief(await validate(ctx, [], thing([P])))).toEqual(['fs301 error code code']);
  });

  it('the registry is asked for the reference as written first, then for the url', async () => {
    const { ctx, asked } = byUrl(...CORE, V2);
    await validate(ctx, [], thing([`${P}|2.0.0`]));
    // fromSchemas asks `url|version`, then `url` (a schema of that version kept by url);
    // the walk then asks `url` itself, to say which version is loaded.
    expect([...new Set(asked.filter((a) => a.startsWith(P)))]).toEqual([`${P}|2.0.0`, P]);
  });

  it('an empty version pins nothing', async () => {
    const { ctx } = byUrl(...CORE, V2);
    expect(brief(await validate(ctx, [], thing([`${P}|`])))).toEqual(['fs301 error code code']);
  });

  it('a schema that states no version answers for any version', async () => {
    const { ctx } = byUrl(...CORE, profile(undefined, ['code']));
    expect(brief(await validate(ctx, [], thing([`${P}|7.7.7`])))).toEqual([
      'fs301 error code code',
    ]);
  });

  it('another version is loaded: an error with and without `strict`', async () => {
    const { ctx } = byUrl(...CORE, V2);
    // fs701 names what was asked for and the version that is loaded. The loaded
    // version is not applied in its place: no fs301 for `code`.
    const expected = [`fs701 error meta.profile ${P}|1.0.0 got ${P}|2.0.0`];
    const lax = await validate(ctx, [], thing([`${P}|1.0.0`]));
    expect(brief(lax)).toEqual(expected);
    expect(lax.valid).toBe(false);
    expect(lax.issues[0]?.rule).toEqual({ rule: 'profile', key: `${P}|1.0.0` });
    expect(brief(await validate(ctx, [], thing([`${P}|1.0.0`]), { strict: true }))).toEqual(
      expected,
    );
  });

  it('a registry that answers a pinned reference with another version is not believed', async () => {
    // Asked for `…|1.0.0`, it hands out the only version it has.
    const sloppy: ValidateContext = {
      resolve: fromSchemas((ref) =>
        ref.startsWith(P) ? V2 : CORE.find((c) => c.url === ref || c.name === ref),
      ),
    };
    expect(brief(await validate(sloppy, [], thing([`${P}|1.0.0`])))).toEqual([
      `fs701 error meta.profile ${P}|1.0.0 got ${P}|2.0.0`,
    ]);
    expect(brief(await validate(sloppy, [], thing([`${P}|2.0.0`])))).toEqual([
      'fs301 error code code',
    ]);
  });

  it('a profile that is not loaded in any version: as without a version', async () => {
    const { ctx } = byUrl(...CORE);
    expect((await validate(ctx, [], thing([`${P}|1.0.0`]))).issues).toEqual([]);
    const strict = await validate(ctx, [], thing([`${P}|1.0.0`]), { strict: true });
    expect(brief(strict)).toEqual([`fs701 error meta.profile ${P}|1.0.0`]);
  });

  it('the rule can be switched off by its address, like any other', async () => {
    const { ctx } = byUrl(...CORE, V2);
    const off: ValidateContext = {
      ...ctx,
      settings: { skip: [{ rule: 'profile', key: `${P}|1.0.0` }] },
    };
    expect((await validate(off, [], thing([`${P}|1.0.0`]))).issues).toEqual([]);
  });
});

describe('a registry that keeps several versions', () => {
  const ctx = byVersion(...CORE, V1, V2);

  it('each version brings its own rules', async () => {
    expect(brief(await validate(ctx, [], thing([`${P}|1.0.0`])))).toEqual([
      'fs301 error note note',
    ]);
    expect(brief(await validate(ctx, [], thing([`${P}|2.0.0`])))).toEqual([
      'fs301 error code code',
    ]);
  });

  it('without a version the registry decides', async () => {
    expect(brief(await validate(ctx, [], thing([P])))).toEqual(['fs301 error code code']);
  });

  it('a version it does not have is not replaced by its default one', async () => {
    expect(brief(await validate(ctx, [], thing([`${P}|3.0.0`])))).toEqual([
      `fs701 error meta.profile ${P}|3.0.0 got ${P}|2.0.0`,
    ]);
  });
});

describe('the other places a schema is looked up', () => {
  it('`base` with a version', async () => {
    const child = (base: string) =>
      schema({
        url: `${U}Child`,
        name: 'Child',
        type: 'Thing',
        class: 'profile',
        derivation: 'constraint',
        base,
      });
    const ok = byUrl(...CORE, V2, child(`${P}|2.0.0`)).ctx;
    expect(brief(await validate(ok, [], thing([`${U}Child`])))).toEqual(['fs301 error code code']);

    // An unresolved base is an error with or without `strict`.
    const other = byUrl(...CORE, V2, child(`${P}|1.0.0`)).ctx;
    expect(brief(await validate(other, [], thing([`${U}Child`])))).toEqual([
      `fs701 error (root) ${P}|1.0.0 got ${P}|2.0.0`,
    ]);
  });

  it('a profile of an element type (`profiles`) with a version', async () => {
    const data = { resourceType: 'Thing', amount: { value: 1 } };
    const ok = byUrl(...CORE, smallMoney('2.0.0')).ctx;
    expect(brief(await validate(ok, [], data))).toEqual(['fs301 error amount.currency currency']);

    // Another version is loaded: an error, not the warning of a profile that is
    // simply not there.
    const other = byUrl(...CORE, smallMoney('3.0.0')).ctx;
    expect(brief(await validate(other, [], data))).toEqual([
      `fs701 error amount ${U}SmallMoney|2.0.0 got ${U}SmallMoney|3.0.0`,
    ]);
    const none = byUrl(...CORE).ctx;
    expect(brief(await validate(none, [], data))).toEqual([
      `fs701 warning amount ${U}SmallMoney|2.0.0`,
    ]);
  });

  it('`additionalProfiles` with a version', async () => {
    const { ctx } = byUrl(...CORE, V2);
    const input = { ...Thing, additionalProfiles: [`${P}|2.0.0`] };
    expect(brief(await validate(ctx, [input], { resourceType: 'Thing' }))).toEqual([
      'fs301 error code code',
    ]);
  });

  it('a resource inside a resource', async () => {
    const Box = schema({
      url: `${U}Box`,
      name: 'Box',
      type: 'Box',
      elements: { resourceType: { type: 'code' }, item: { type: 'Thing' } },
    });
    const { ctx } = byUrl(...CORE, V2, Box);
    const data = { resourceType: 'Box', item: thing([`${P}|2.0.0`]) };
    expect(brief(await validate(ctx, [], data))).toEqual(['fs301 error item.code code']);
  });

  it('a reference target pinned to a version that is not loaded is a target that is not found', async () => {
    const Reference = schema({
      url: `${U}Reference`,
      name: 'Reference',
      type: 'Reference',
      kind: 'complex-type',
      class: 'type',
      elements: { reference: { type: 'string' } },
    });
    const Other = schema({
      url: `${U}Other`,
      name: 'Other',
      type: 'Other',
      elements: { resourceType: { type: 'code' } },
    });
    const Holder = schema({
      url: `${U}Holder`,
      name: 'Holder',
      type: 'Holder',
      elements: {
        resourceType: { type: 'code' },
        about: { type: 'Reference', refers: [{ profile: `${P}|1.0.0` }] },
      },
    });
    const holder = (reference: string) => ({ resourceType: 'Holder', about: { reference } });
    const codes = async (ctx: ValidateContext, reference: string) =>
      (await validate(ctx, [], holder(reference))).issues.map((i) => `${i.code} ${i.severity}`);

    // The pinned version is loaded: the list is judged.
    const loaded = byUrl(...CORE, V1, Reference, Other, Holder).ctx;
    expect(await codes(loaded, 'Thing/1')).toEqual([]);
    expect(await codes(loaded, 'Other/1')).toEqual(['fs1001 error']);

    // Another version is loaded: the list cannot be judged (fs1006), it is not guessed
    // from the version that happens to be there.
    const other = byUrl(...CORE, V2, Reference, Other, Holder).ctx;
    expect(await codes(other, 'Thing/1')).toEqual(['fs1006 error']);
    expect(await codes(other, 'Other/1')).toEqual(['fs1006 error']);
  });

  // `Extension.url` is a uri: FHIR does not let it carry a version.
  // The version in the url is the version asked for (`settings.versions` does not rewrite
  // it): a version that is not loaded is not answered by another one.
  it('an extension url is looked up as written', async () => {
    const { ctx } = byUrl(...CORE);
    const withExtension = (url: string) => ({ resourceType: 'Thing', extension: [{ url }] });
    expect(brief(await validate(ctx, [], withExtension(`${U}marked`)))).toEqual([
      'fs301 error extension.0.valueString valueString',
    ]);
    expect(
      (await validate(ctx, [], withExtension(`${U}marked|2.0.0`))).issues.map(
        (i) => `${i.code} ${i.severity}`,
      ),
    ).toEqual(['fs1101 warning']);
  });
});
