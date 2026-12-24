import { describe, expect, it } from 'bun:test';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import type { StructureDefinition } from '../../src/converter/types';
import { type CreateContextOptions, createContext, validate } from '../../src/index';
import type { PackageManager, ResolveOptions } from '../../src/validator/source';
import { sd } from '../support/sd';

// A canonical may pin a version (`url|version`). Every lookup of a definition understands
// that: the package manager is asked with the version, and a definition of another version
// is never used in its place. A pinned version that is not loaded is an error everywhere.

const U = 'http://example.org/StructureDefinition/';
const P = `${U}ThingProfile`;

// The types of a tiny model, each at the core url of its name (how a type is asked for).
const Thing = sd({ type: 'Thing', version: '1.0.0' }, {
  'Thing.meta': { max: '1', type: [{ code: 'Meta' }] },
  'Thing.code': { max: '1', type: [{ code: 'code' }] },
  'Thing.note': { max: '1', type: [{ code: 'string' }] },
  'Thing.amount': { max: '1', type: [{ code: 'Money', profile: [`${U}SmallMoney|2.0.0`] }] },
  'Thing.extension': { max: '*', type: [{ code: 'Extension' }] },
} as never);
const Meta = sd({ type: 'Meta', kind: 'complex-type' }, {
  'Meta.profile': { max: '*', type: [{ code: 'canonical' }] },
} as never);
const Money = sd({ type: 'Money', kind: 'complex-type' }, {
  'Money.value': { max: '1', type: [{ code: 'decimal' }] },
  'Money.currency': { max: '1', type: [{ code: 'code' }] },
} as never);
const Extension = sd({ type: 'Extension', kind: 'complex-type' }, {
  'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
  'Extension.valueString': { max: '1', type: [{ code: 'string' }] },
} as never);
const profile = (version: string | undefined, required: string) =>
  sd(
    { type: 'Thing', url: P, name: 'ThingProfile', base: 'Thing', ...(version ? { version } : {}) },
    { [`Thing.${required}`]: { min: 1 } } as never,
  );
const V1 = profile('1.0.0', 'note');
const V2 = profile('2.0.0', 'code');
const smallMoney = (version: string) =>
  sd({ type: 'Money', kind: 'complex-type', url: `${U}SmallMoney`, base: 'Money', version }, {
    'Money.currency': { min: 1 },
  } as never);
const Marked = sd(
  {
    type: 'Extension',
    kind: 'complex-type',
    url: `${U}marked`,
    base: 'Extension',
    version: '1.0.0',
  },
  { 'Extension.valueString': { min: 1 } } as never,
);

const MODEL = [Thing, Meta, Money, Extension, Marked];

type Asked = { url: string; version?: string };

// A package manager in memory over the definitions, counting what it is asked; `answer`
// may change the question before it is answered (a manager that ignores versions).
async function manager(
  definitions: StructureDefinition[],
  answer: (url: string, options?: ResolveOptions) => ResolveOptions | undefined = (_, o) => o,
) {
  const memory = createMemoryManager(definitions as unknown as Record<string, unknown>[]);
  await memory.init();
  const asked: Asked[] = [];
  const fcm: PackageManager = {
    resolveEntry: (url, options) => {
      asked.push({ url, ...(options?.version ? { version: options.version } : {}) });
      return memory.resolveEntry(url, answer(url, options) as never) as never;
    },
    read: (entry) => memory.read(entry as never),
  };
  return { fcm, asked };
}

async function loaded(
  definitions: StructureDefinition[],
  options: Omit<CreateContextOptions, 'fcm'> = {},
) {
  const { fcm, asked } = await manager(definitions);
  return { ctx: createContext({ fcm, ...options }), asked };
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

describe('meta.profile with a version, one version loaded', () => {
  it('the version that is loaded: the profile is applied', async () => {
    const { ctx } = await loaded([...MODEL, V2]);
    expect(brief(await validate(ctx, thing([`${P}|2.0.0`])))).toEqual(['fs301 error code code']);
    expect(brief(await validate(ctx, thing([P])))).toEqual(['fs301 error code code']);
  });

  it('the package manager is asked with the version', async () => {
    const { ctx, asked } = await loaded([...MODEL, V2]);
    await validate(ctx, thing([`${P}|2.0.0`]));
    expect(asked.filter((a) => a.url === P)).toContainEqual({ url: P, version: '2.0.0' });
    expect(asked.some((a) => a.url.includes('|'))).toBe(false);
  });

  it('an empty version pins nothing', async () => {
    const { ctx } = await loaded([...MODEL, V2]);
    expect(brief(await validate(ctx, thing([`${P}|`])))).toEqual(['fs301 error code code']);
  });

  it('a definition that states no version is of the version of its package, not of any version', async () => {
    // The package in memory is `#memory@0`: the profile is `…|0` and nothing else.
    const { ctx, asked } = await loaded([...MODEL, profile(undefined, 'code')]);
    expect(brief(await validate(ctx, thing([`${P}|7.7.7`])))).toEqual([
      `fs701 error meta.profile ${P}|7.7.7 got ${P}|0`,
    ]);
    expect(brief(await validate(ctx, thing([`${P}|0`])))).toEqual(['fs301 error code code']);
    expect(brief(await validate(ctx, thing([P])))).toEqual(['fs301 error code code']);
    // Asked as written; the url alone is asked once more only to say what is there.
    expect(asked.filter((a) => a.url === P && a.version === '7.7.7').length).toBeGreaterThan(0);
  });

  it('another version is loaded: an error with and without `strict`', async () => {
    const { ctx } = await loaded([...MODEL, V2]);
    // fs701 names what was asked for and the version that is loaded. The loaded
    // version is not applied in its place: no fs301 for `code`.
    const expected = [`fs701 error meta.profile ${P}|1.0.0 got ${P}|2.0.0`];
    const lax = await validate(ctx, thing([`${P}|1.0.0`]));
    expect(brief(lax)).toEqual(expected);
    expect(lax.valid).toBe(false);
    expect(lax.issues[0]?.rule).toEqual({ rule: 'profile', key: `${P}|1.0.0` });
    expect(brief(await validate(ctx, thing([`${P}|1.0.0`]), { strict: true }))).toEqual(expected);
  });

  it('a package manager that answers a pinned reference with another version is not believed', async () => {
    // Asked for `…|1.0.0`, it hands out the only version it has.
    const { fcm } = await manager([...MODEL, V2], (url, options) => {
      if (url !== P || !options) return options;
      const { version: _ignored, ...rest } = options;
      return rest;
    });
    const sloppy = createContext({ fcm });
    expect(brief(await validate(sloppy, thing([`${P}|1.0.0`])))).toEqual([
      `fs701 error meta.profile ${P}|1.0.0 got ${P}|2.0.0`,
    ]);
    expect(brief(await validate(sloppy, thing([`${P}|2.0.0`])))).toEqual(['fs301 error code code']);
  });

  it('nor one that answers a pinned reference with a definition that states no version', async () => {
    // The manager ignores the version and hands out the profile that states none: it is
    // of the version of its package (`0`), not of the version asked for, and is not applied.
    const { fcm } = await manager([...MODEL, profile(undefined, 'code')], (url, options) => {
      if (url !== P || !options) return options;
      const { version: _ignored, ...rest } = options;
      return rest;
    });
    const sloppy = createContext({ fcm });
    expect(brief(await validate(sloppy, thing([`${P}|7.7.7`])))).toEqual([
      `fs701 error meta.profile ${P}|7.7.7 got ${P}|0`,
    ]);
  });

  it('a profile that is not loaded in any version: as without a version', async () => {
    const { ctx } = await loaded(MODEL);
    expect((await validate(ctx, thing([`${P}|1.0.0`]))).issues).toEqual([]);
    const strict = await validate(ctx, thing([`${P}|1.0.0`]), { strict: true });
    expect(brief(strict)).toEqual([`fs701 error meta.profile ${P}|1.0.0`]);
  });

  it('the rule can be switched off by its address, like any other', async () => {
    const { ctx } = await loaded([...MODEL, V2], {
      settings: { skip: [{ rule: 'profile', key: `${P}|1.0.0` }] },
    });
    expect((await validate(ctx, thing([`${P}|1.0.0`]))).issues).toEqual([]);
  });
});

describe('several versions loaded', () => {
  // Without a version the package manager decides: the one given first.
  const context = async () => (await loaded([...MODEL, V2, V1])).ctx;

  it('each version brings its own rules', async () => {
    const ctx = await context();
    expect(brief(await validate(ctx, thing([`${P}|1.0.0`])))).toEqual(['fs301 error note note']);
    expect(brief(await validate(ctx, thing([`${P}|2.0.0`])))).toEqual(['fs301 error code code']);
  });

  it('without a version the package manager decides', async () => {
    const ctx = await context();
    expect(brief(await validate(ctx, thing([P])))).toEqual(['fs301 error code code']);
  });

  it('a version it does not have is not replaced by its default one', async () => {
    const ctx = await context();
    expect(brief(await validate(ctx, thing([`${P}|3.0.0`])))).toEqual([
      `fs701 error meta.profile ${P}|3.0.0 got ${P}|2.0.0`,
    ]);
  });
});

describe('the other places a definition is looked up', () => {
  it('`base` with a version', async () => {
    const child = (base: string) =>
      sd({ type: 'Thing', url: `${U}Child`, name: 'Child', base, derivation: 'constraint' });
    const ok = (await loaded([...MODEL, V2, child(`${P}|2.0.0`)])).ctx;
    expect(brief(await validate(ok, thing([`${U}Child`])))).toEqual(['fs301 error code code']);

    // An unresolved base is an error with or without `strict`.
    const other = (await loaded([...MODEL, V2, child(`${P}|1.0.0`)])).ctx;
    expect(brief(await validate(other, thing([`${U}Child`])))).toEqual([
      `fs701 error (root) ${P}|1.0.0 got ${P}|2.0.0`,
    ]);
  });

  it('a profile of an element type (`type.profile`) with a version', async () => {
    const data = { resourceType: 'Thing', amount: { value: 1 } };
    const ok = (await loaded([...MODEL, smallMoney('2.0.0')])).ctx;
    expect(brief(await validate(ok, data))).toEqual(['fs301 error amount.currency currency']);

    // Another version is loaded: an error, not the warning of a profile that is
    // simply not there.
    const other = (await loaded([...MODEL, smallMoney('3.0.0')])).ctx;
    expect(brief(await validate(other, data))).toEqual([
      `fs701 error amount ${U}SmallMoney|2.0.0 got ${U}SmallMoney|3.0.0`,
    ]);
    const none = (await loaded(MODEL)).ctx;
    expect(brief(await validate(none, data))).toEqual([
      `fs701 warning amount ${U}SmallMoney|2.0.0`,
    ]);
  });

  it('a profile given to validate with a version', async () => {
    const { ctx } = await loaded([...MODEL, V2]);
    expect(
      brief(await validate(ctx, { resourceType: 'Thing' }, { profiles: [`${P}|2.0.0`] })),
    ).toEqual(['fs301 error code code']);
  });

  it('a resource inside a resource', async () => {
    const Box = sd({ type: 'Box' }, {
      'Box.item': { max: '1', type: [{ code: 'Thing' }] },
    } as never);
    const { ctx } = await loaded([...MODEL, V2, Box]);
    const data = { resourceType: 'Box', item: thing([`${P}|2.0.0`]) };
    expect(brief(await validate(ctx, data))).toEqual(['fs301 error item.code code']);
  });

  it('a reference target pinned to a version that is not loaded is a target that is not found', async () => {
    const Reference = sd({ type: 'Reference', kind: 'complex-type' }, {
      'Reference.reference': { max: '1', type: [{ code: 'string' }] },
    } as never);
    const Other = sd({ type: 'Other' });
    const Holder = sd({ type: 'Holder' }, {
      'Holder.about': { max: '1', type: [{ code: 'Reference', targetProfile: [`${P}|1.0.0`] }] },
    } as never);
    const holder = (reference: string) => ({ resourceType: 'Holder', about: { reference } });
    const codes = async (definitions: StructureDefinition[], reference: string) =>
      (await validate((await loaded(definitions)).ctx, holder(reference))).issues.map(
        (i) => `${i.code} ${i.severity}`,
      );

    // The pinned version is loaded: the list is judged.
    const withV1 = [...MODEL, V1, Reference, Other, Holder];
    expect(await codes(withV1, 'Thing/1')).toEqual([]);
    expect(await codes(withV1, 'Other/1')).toEqual(['fs1001 error']);

    // Another version is loaded: the list cannot be judged (fs1006), it is not guessed
    // from the version that happens to be there.
    const withV2 = [...MODEL, V2, Reference, Other, Holder];
    expect(await codes(withV2, 'Thing/1')).toEqual(['fs1006 error']);
    expect(await codes(withV2, 'Other/1')).toEqual(['fs1006 error']);
  });

  it('a base that is another version of the same url is a base: its rules apply too', async () => {
    const over = sd(
      { type: 'Thing', url: P, name: 'ThingProfile', base: `${P}|1.0.0`, version: '2.0.0' },
      { 'Thing.code': { min: 1 } } as never,
    );
    const { ctx } = await loaded([...MODEL, V1, over]);
    expect(brief(await validate(ctx, thing([`${P}|2.0.0`]))).sort()).toEqual([
      'fs301 error code code',
      'fs301 error note note',
    ]);
  });

  // The data names the extension by its url; the slice it is in may pin the version.
  describe('an extension in a slice that pins a version', () => {
    const MarkedV2 = sd({
      type: 'Extension',
      kind: 'complex-type',
      url: `${U}marked`,
      base: 'Extension',
      version: '2.0.0',
    });
    const sliced = (version: string) =>
      sd({ type: 'Thing', url: `${U}Sliced`, base: 'Thing' }, {
        'Thing.extension:p': {
          path: 'Thing.extension',
          sliceName: 'p',
          type: [{ code: 'Extension', profile: [`${U}marked|${version}`] }],
        },
      } as never);
    const data = {
      resourceType: 'Thing',
      meta: { profile: [`${U}Sliced`] },
      extension: [{ url: `${U}marked` }],
    };

    it('the pinned version is the one applied, not the one the url alone answers', async () => {
      // Both are loaded; the url alone answers 2.0.0, which requires nothing.
      const { ctx, asked } = await loaded([...MODEL, MarkedV2, sliced('1.0.0')]);
      expect(brief(await validate(ctx, data))).toEqual([
        'fs301 error extension.0.valueString valueString',
      ]);
      expect(asked.filter((a) => a.url === `${U}marked`)).toEqual([
        { url: `${U}marked`, version: '1.0.0' },
      ]);
    });

    it('a pinned version that is not loaded is an error, not the version that is', async () => {
      const { ctx } = await loaded([...MODEL, sliced('2.0.0')]);
      expect(brief(await validate(ctx, data))).toEqual([
        `fs701 error extension.0 ${U}marked|2.0.0 got ${U}marked|1.0.0`,
      ]);
    });

    // Two profiles that do not derive from one another, each with its own pin.
    const pinning = (name: string, version: string) =>
      sd({ type: 'Thing', url: `${U}${name}`, base: 'Thing' }, {
        'Thing.extension:p': {
          path: 'Thing.extension',
          sliceName: 'p',
          type: [{ code: 'Extension', profile: [`${U}marked|${version}`] }],
        },
      } as never);
    const under = (profiles: string[], extension: Record<string, unknown>) => ({
      resourceType: 'Thing',
      meta: { profile: profiles.map((name) => `${U}${name}`) },
      extension: [{ url: `${U}marked`, ...extension }],
    });

    it('every version the profiles pin is asked for: one that is not loaded is an error in any order', async () => {
      const { ctx } = await loaded([...MODEL, pinning('One', '1.0.0'), pinning('Two', '2.0.0')]);
      const missing = [`fs701 error extension.0 ${U}marked|2.0.0 got ${U}marked|1.0.0`];
      const item = { valueString: 'v' };
      expect(brief(await validate(ctx, under(['One', 'Two'], item)))).toEqual(missing);
      expect(brief(await validate(ctx, under(['Two', 'One'], item)))).toEqual(missing);
    });

    it('… and every one that is loaded is applied', async () => {
      const { ctx, asked } = await loaded([
        ...MODEL,
        MarkedV2,
        pinning('One', '1.0.0'),
        pinning('Two', '2.0.0'),
      ]);
      // 1.0.0 requires valueString, 2.0.0 nothing: the item answers to both.
      const required = ['fs301 error extension.0.valueString valueString'];
      expect(brief(await validate(ctx, under(['One', 'Two'], {})))).toEqual(required);
      expect(brief(await validate(ctx, under(['Two', 'One'], {})))).toEqual(required);
      expect(
        asked
          .filter((a) => a.url === `${U}marked`)
          .map((a) => a.version)
          .sort(),
      ).toEqual(['1.0.0', '2.0.0']);
    });
  });

  describe('two pinned versions of one extension that say the same of a place', () => {
    const marked = (version: string, expression: string) =>
      sd({
        type: 'Extension',
        kind: 'complex-type',
        url: `${U}marked`,
        base: 'Extension',
        version,
        extra: { context: [{ type: 'extension', expression }] },
      });
    const pinning = (name: string, version: string) =>
      sd({ type: 'Thing', url: `${U}${name}`, base: 'Thing' }, {
        'Thing.extension:p': {
          path: 'Thing.extension',
          sliceName: 'p',
          type: [{ code: 'Extension', profile: [`${U}marked|${version}`] }],
        },
      } as never);
    const data = {
      resourceType: 'Thing',
      meta: { profile: [`${U}One`, `${U}Two`] },
      extension: [{ url: `${U}marked` }],
    };
    const base = [Thing, Meta, Money, Extension, pinning('One', '1.0.0'), pinning('Two', '2.0.0')];
    const places = async (first: string, second: string) => {
      const { ctx } = await loaded([...base, marked('1.0.0', first), marked('2.0.0', second)]);
      return (await validate(ctx, data)).issues
        .filter((i) => i.code === 'fs1103')
        .map((i) => JSON.stringify(i.expected));
    };

    it('the same finding of both is said once', async () => {
      expect(await places('http://a', 'http://a')).toEqual(['["extension http://a"]']);
    });

    it('findings that differ are both said', async () => {
      expect(await places('http://a', 'http://b')).toEqual([
        '["extension http://a"]',
        '["extension http://b"]',
      ]);
    });
  });

  // `Extension.url` is a uri: FHIR does not let it carry a version.
  // The version in the url is the version asked for (`settings.versions` does not rewrite
  // it): a version that is not loaded is not answered by another one.
  it('an extension url is looked up as written', async () => {
    const { ctx } = await loaded(MODEL);
    const withExtension = (url: string) => ({ resourceType: 'Thing', extension: [{ url }] });
    expect(brief(await validate(ctx, withExtension(`${U}marked`)))).toEqual([
      'fs301 error extension.0.valueString valueString',
    ]);
    expect(
      (await validate(ctx, withExtension(`${U}marked|2.0.0`))).issues.map(
        (i) => `${i.code} ${i.severity}`,
      ),
    ).toEqual(['fs1101 warning']);
  });

  it('… and what a package manager answers for it is checked like any other answer', async () => {
    // A manager that ignores the version answers `marked|2.0.0` with 1.0.0.
    const { fcm } = await manager(MODEL, (_, o) => ({ ...o, version: undefined }));
    const ctx = createContext({ fcm });
    const data = { resourceType: 'Thing', extension: [{ url: `${U}marked|2.0.0` }] };
    expect((await validate(ctx, data)).issues.map((i) => `${i.code} ${i.severity}`)).toEqual([
      'fs1101 warning',
    ]);
  });
});
