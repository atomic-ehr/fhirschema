import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { mergeFHIRSchema } from '../../src/converter/merge';
import { toStructureDefinition, translate, validate, type ValidateSettings } from '../../src/index';
import { packageAvailable, packageContext, testContext } from '../support/sd';

// The slices of `extension` in the form of their own (DESIGN.md §3.8): what the validator
// says about a slice that names no extension (fs1106, off by default) and about a nested
// extension whose relative url the extension around it does not define (fs1107).

const H = 'http://hl7.org/fhir/StructureDefinition/';
const EXT = 'http://example.org/StructureDefinition/pair';

const structure = (url: string, type: string, base: string, element: unknown[], more = {}) =>
  ({
    resourceType: 'StructureDefinition',
    url,
    name: url.split('/').pop(),
    status: 'active',
    kind: type === 'Extension' ? 'complex-type' : 'resource',
    abstract: false,
    type,
    baseDefinition: base,
    derivation: 'constraint',
    differential: { element },
    ...more,
  }) as unknown as StructureDefinition;
const sd = (url: string, type: string, base: string, element: unknown[], more = {}) =>
  translate(structure(url, type, base, element, more));

// A complex extension with two parts, `a` and `b`; `rules` of its slicing as given.
const pair = (rules: 'open' | 'closed', url = EXT) =>
  structure(url, 'Extension', `${H}Extension`, [
    { id: 'Extension', path: 'Extension' },
    {
      id: 'Extension.extension',
      path: 'Extension.extension',
      slicing: { discriminator: [{ type: 'value', path: 'url' }], rules },
    },
    ...['a', 'b'].flatMap((name) => [
      {
        id: `Extension.extension:${name}`,
        path: 'Extension.extension',
        sliceName: name,
        max: '1',
      },
      {
        id: `Extension.extension:${name}.url`,
        path: 'Extension.extension.url',
        fixedUri: name,
      },
      {
        id: `Extension.extension:${name}.value[x]`,
        path: 'Extension.extension.value[x]',
        type: [{ code: 'string' }],
      },
    ]),
    { id: 'Extension.url', path: 'Extension.url', fixedUri: url },
    { id: 'Extension.value[x]', path: 'Extension.value[x]', max: '0' },
  ]);

// A profile of Patient that restates a slice of `extension` by its name only: no profile
// in the chain says which extension it is.
const NAMELESS = 'http://example.org/StructureDefinition/nameless';
const nameless = () =>
  structure(NAMELESS, 'Patient', `${H}Patient`, [
    { id: 'Patient', path: 'Patient' },
    {
      id: 'Patient.extension',
      path: 'Patient.extension',
      slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
    },
    { id: 'Patient.extension:mystery', path: 'Patient.extension', sliceName: 'mystery', max: '1' },
  ]);

const R4 = 'hl7.fhir.r4.core';
const available = packageAvailable(R4);

const run = async (
  extra: StructureDefinition[],
  data: unknown,
  profiles: string[] = [],
  settings: Record<string, unknown> = {},
) => {
  const ctx = await packageContext([R4], extra, { settings: settings as ValidateSettings });
  const result = await validate(ctx, data, { profiles });
  // dom-6 (a resource should have a narrative) is a warning on every bare resource here.
  result.issues = result.issues.filter((i) => i.expected !== 'dom-6');
  return {
    issues: result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    rules: result.issues.map((i) => i.rule),
    raw: result.issues,
    notChecked: result.notChecked ?? [],
  };
};

const patient = (...extension: unknown[]) => ({ resourceType: 'Patient', extension });

describe.skipIf(!available)(
  'fs1107: a nested extension the extension around does not define',
  () => {
    for (const rules of ['open', 'closed'] as const) {
      it(`a relative url no slice names is fs1107 — slicing ${rules}`, async () => {
        const r = await run(
          [pair(rules)],
          patient({
            url: EXT,
            extension: [
              { url: 'a', valueString: 'x' },
              { url: 'c', valueString: 'y' },
            ],
          }),
        );
        expect(r.issues).toEqual(['fs1107/error extension.0.extension.1']);
        expect(r.rules[0]).toEqual({ rule: 'extension', key: EXT });
        expect(r.raw[0]?.expected).toEqual(['a', 'b']);
        expect(r.raw[0]?.got).toBe('c');
        expect(r.raw[0]?.message).toBe(
          `Sub-extension url 'c' is not defined by the extension ${EXT}`,
        );
      });
    }

    it('the parts the extension defines pass', async () => {
      const r = await run(
        [pair('closed')],
        patient({
          url: EXT,
          extension: [
            { url: 'a', valueString: 'x' },
            { url: 'b', valueString: 'y' },
          ],
        }),
      );
      expect(r.issues).toEqual([]);
    });

    it('a nested extension with an absolute url is judged by its own definition, not fs1107', async () => {
      const r = await run(
        [pair('open')],
        patient({
          url: EXT,
          extension: [
            { url: 'a', valueString: 'x' },
            { url: `${H}data-absent-reason`, valueCode: 'unknown' },
          ],
        }),
      );
      expect(r.issues.filter((i) => i.startsWith('fs1107'))).toEqual([]);
    });

    it('the rule is the extension rule: skipping it by key keeps fs1107 out', async () => {
      const r = await run(
        [pair('open')],
        patient({ url: EXT, extension: [{ url: 'c', valueString: 'y' }] }),
        [],
        { skip: [{ rule: 'extension', key: EXT }] },
      );
      expect(r.issues.filter((i) => i.startsWith('fs1107'))).toEqual([]);
    });

    // An absolute url is any scheme, not only `…://…` (FHIR-108): `urn:uuid:` and `urn:oid:`
    // name an extension as `http://` does.
    // The scheme is case-insensitive (RFC 3986 §3.1): `HTTPS://` and `URN:uuid:` too.
    for (const url of [
      'urn:uuid:5b2a1d3e-9c4f-4e7a-8b1d-2f6c3a9e0d41',
      'urn:oid:2.16.840.1.113883.3.1937.99',
      'URN:uuid:5b2a1d3e-9c4f-4e7a-8b1d-2f6c3a9e0d42',
      'HTTPS://example.org/ext',
    ]) {
      it(`${url} is absolute: its definition is applied`, async () => {
        const r = await run(
          [pair('closed', url)],
          patient({ url, extension: [{ url: 'a', valueBoolean: true }] }),
        );
        expect(r.issues.some((i) => i.includes('extension.0.extension.0'))).toBe(true);
      });

      it(`${url} is absolute: a relative part it does not define is fs1107`, async () => {
        const r = await run(
          [pair('open', url)],
          patient({ url, extension: [{ url: 'c', valueString: 'y' }] }),
        );
        expect(r.issues).toContain('fs1107/error extension.0.extension.0');
        expect(r.rules.find((x) => x?.rule === 'extension')).toEqual({
          rule: 'extension',
          key: url,
        });
      });
    }

    it('the item is still walked against the base element', async () => {
      const r = await run(
        [pair('open')],
        patient({ url: EXT, extension: [{ url: 'c', valueString: 1 }] }),
      );
      expect(r.issues).toContain('fs1107/error extension.0.extension.0');
      expect(r.issues.some((i) => i.includes('extension.0.extension.0.valueString'))).toBe(true);
    });
  },
);

describe.skipIf(!available)('fs1106: a slice of extension that names no extension', () => {
  const data = patient({ url: 'http://example.org/other', valueString: 'x' });

  it('is off by default: nothing is reported, the result lists the rule as not checked', async () => {
    const r = await run([nameless()], data, [NAMELESS]);
    expect(r.issues.filter((i) => i.startsWith('fs1106'))).toEqual([]);
    expect(r.notChecked).toContainEqual(
      expect.objectContaining({ rule: 'extension-slice', schema: NAMELESS, key: 'mystery' }),
    );
  });

  it('turned on, it is an error at the array, addressed by the slice', async () => {
    const r = await run([nameless()], data, [NAMELESS], { skip: [] });
    expect(r.issues).toContain('fs1106/error extension');
    const at = r.issues.indexOf('fs1106/error extension');
    expect(r.rules[at]).toEqual({
      rule: 'extension-slice',
      schema: NAMELESS,
      path: 'extension',
      key: 'mystery',
    });
    expect(r.raw[at]?.got).toBe('mystery');
  });

  it('reported once however many items the array has', async () => {
    const r = await run(
      [nameless()],
      patient(
        { url: 'http://example.org/one', valueString: 'x' },
        { url: 'http://example.org/two', valueString: 'y' },
      ),
      [NAMELESS],
      { skip: [] },
    );
    expect(r.issues.filter((i) => i.startsWith('fs1106'))).toEqual(['fs1106/error extension']);
  });

  it('its level is set like any rule', async () => {
    const r = await run([nameless()], data, [NAMELESS], {
      skip: [],
      severity: [{ rule: 'extension-slice', level: 'warning' }],
    });
    expect(r.issues).toContain('fs1106/warning extension');
  });

  it('a slice whose url a profile below names is not fs1106', async () => {
    const BASE = 'http://example.org/StructureDefinition/named';
    const named = structure(BASE, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      {
        id: 'Patient.extension:mystery',
        path: 'Patient.extension',
        sliceName: 'mystery',
        max: '1',
        type: [{ code: 'Extension', profile: [`${H}patient-birthPlace`] }],
      },
    ]);
    const over = structure(NAMELESS, 'Patient', BASE, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension:mystery',
        path: 'Patient.extension',
        sliceName: 'mystery',
        mustSupport: true,
      },
    ]);
    const r = await run([named, over], data, [NAMELESS], { skip: [] });
    expect(r.issues.filter((i) => i.startsWith('fs1106'))).toEqual([]);
  });
});

// What the form keeps of a slice and what the reverse writes from it.
describe('extension slices: the form and the reverse', () => {
  const PROFILE = 'http://example.org/StructureDefinition/many';
  const profile = (rows: unknown[]) =>
    sd(PROFILE, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      ...rows,
    ]);
  const slice = (name: string, more: Record<string, unknown>) => ({
    id: `Patient.extension:${name}`,
    path: 'Patient.extension',
    sliceName: name,
    type: [{ code: 'Extension', profile: [`http://example.org/ext/${name}`] }],
    ...more,
  });
  const slices = (s: FHIRSchema) =>
    (s.elements?.extension as { slices?: Record<string, Record<string, unknown>> }).slices ?? {};

  it('min 2 or more is written on the slice; min 1 is `required`', () => {
    const s = profile([slice('two', { min: 2, max: '*' }), slice('one', { min: 1, max: '1' })]);
    expect(slices(s).two?.min).toBe(2);
    expect(slices(s).one?.min).toBeUndefined();
    expect([...((s.elements?.extension as { required?: string[] }).required ?? [])].sort()).toEqual(
      ['one', 'two'],
    );
  });

  it('max 1 is a single value: no `array`', () => {
    const s = profile([slice('single', { min: 0, max: '1' })]);
    expect(slices(s).single?.array).toBeUndefined();
    expect(slices(s).single?.max).toBe(1);
  });

  it('an excluded slice comes back as a row with max 0', () => {
    const s = profile([slice('gone', { max: '0' })]);
    expect((s.elements?.extension as { excluded?: string[] }).excluded).toEqual(['gone']);
    const rows = toStructureDefinition(s).differential?.element ?? [];
    expect(rows.find((e) => e.sliceName === 'gone')?.max).toBe('0');
  });
});

describe('extension slices: layers', () => {
  it('a layer cannot open what its base closed', () => {
    const base = {
      elements: { extension: { rules: 'closed', slices: {} } },
    } as unknown as FHIRSchema;
    const overlay = {
      elements: { extension: { rules: 'open', slices: {} } },
    } as unknown as FHIRSchema;
    const merged = mergeFHIRSchema(base, overlay) as FHIRSchema;
    expect((merged.elements?.extension as { rules?: string }).rules).toBe('closed');
  });
});

describe.skipIf(!available)('extension slices: matching', () => {
  // A part whose slice name is not its url: `first` is the part with url `a`.
  const RENAMED = 'http://example.org/StructureDefinition/renamed';
  const renamed = () =>
    structure(RENAMED, 'Extension', `${H}Extension`, [
      { id: 'Extension', path: 'Extension' },
      {
        id: 'Extension.extension',
        path: 'Extension.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'closed' },
      },
      {
        id: 'Extension.extension:first',
        path: 'Extension.extension',
        sliceName: 'first',
        max: '1',
      },
      { id: 'Extension.extension:first.url', path: 'Extension.extension.url', fixedUri: 'a' },
      {
        id: 'Extension.extension:first.value[x]',
        path: 'Extension.extension.value[x]',
        type: [{ code: 'string' }],
      },
      { id: 'Extension.url', path: 'Extension.url', fixedUri: RENAMED },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', max: '0' },
    ]);

  it('a nested part is found by its url, not by the slice name', async () => {
    const r = await run(
      [renamed()],
      patient({ url: RENAMED, extension: [{ url: 'a', valueString: 'x' }] }),
    );
    expect(r.issues).toEqual([]);
  });

  it('inside a part of a complex extension a relative url is not judged: fs1107 is only under a definition', async () => {
    const DEEP = 'http://example.org/StructureDefinition/deep';
    const deep = structure(DEEP, 'Extension', `${H}Extension`, [
      { id: 'Extension', path: 'Extension' },
      {
        id: 'Extension.extension',
        path: 'Extension.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'closed' },
      },
      { id: 'Extension.extension:a', path: 'Extension.extension', sliceName: 'a', max: '1' },
      {
        id: 'Extension.extension:a.extension',
        path: 'Extension.extension.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      {
        id: 'Extension.extension:a.extension:x',
        path: 'Extension.extension.extension',
        sliceName: 'x',
        max: '1',
      },
      {
        id: 'Extension.extension:a.extension:x.url',
        path: 'Extension.extension.extension.url',
        fixedUri: 'x',
      },
      { id: 'Extension.extension:a.url', path: 'Extension.extension.url', fixedUri: 'a' },
      { id: 'Extension.extension:a.value[x]', path: 'Extension.extension.value[x]', max: '0' },
      { id: 'Extension.url', path: 'Extension.url', fixedUri: DEEP },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', max: '0' },
    ]);
    const r = await run(
      [deep],
      patient({
        url: DEEP,
        extension: [{ url: 'a', extension: [{ url: 'z', valueString: '1' }] }],
      }),
    );
    expect(r.issues.filter((i) => i.startsWith('fs1107'))).toEqual([]);
  });

  it('a relative url outside any complex extension is not fs1107', async () => {
    const r = await run([], patient({ url: 'c', valueString: 'x' }));
    expect(r.issues.filter((i) => i.startsWith('fs1107'))).toEqual([]);
  });
});

describe.skipIf(!available)('fs1106 is reported once per slice in a validation', () => {
  const NAMES = 'http://example.org/StructureDefinition/names';
  const names = () =>
    structure(NAMES, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.name.extension',
        path: 'Patient.name.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      {
        id: 'Patient.name.extension:mystery',
        path: 'Patient.name.extension',
        sliceName: 'mystery',
        max: '1',
      },
    ]);

  it('two names, each with an extension: one fs1106', async () => {
    const ext = { url: 'http://example.org/x', valueString: 'v' };
    const r = await run(
      [names()],
      {
        resourceType: 'Patient',
        name: [
          { family: 'A', extension: [ext] },
          { family: 'B', extension: [ext] },
        ],
      },
      [NAMES],
      { skip: [] },
    );
    expect(r.issues.filter((i) => i.startsWith('fs1106'))).toEqual([
      'fs1106/error name.0.extension',
    ]);
  });
});

// What the review of this form found (Astra 6.3): each case broke before it was fixed.
describe('extension slices: found in review', () => {
  it('a base in the slicing form and a layer in the slices form merge without losing either', () => {
    const P = 'http://example.org/StructureDefinition/';
    const base = sd(`${P}b`, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: {
          discriminator: [{ type: 'value', path: 'url' }],
          ordered: true,
          rules: 'closed',
        },
      },
      {
        id: 'Patient.extension:a',
        path: 'Patient.extension',
        sliceName: 'a',
        max: '*',
        type: [{ code: 'Extension', profile: ['http://example.org/ext/a'] }],
      },
    ]);
    const layer = sd(`${P}d`, 'Patient', `${P}b`, [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.extension:a', path: 'Patient.extension', sliceName: 'a', min: 1, max: '1' },
    ]);
    const rows = (toStructureDefinition(mergeFHIRSchema(base, layer) as FHIRSchema).differential
      ?.element ?? []) as Array<Record<string, unknown>>;
    const slot = rows.find((e) => e.path === 'Patient.extension' && !e.sliceName);
    const a = rows.find((e) => e.sliceName === 'a');
    expect(slot?.slicing).toMatchObject({ ordered: true, rules: 'closed' });
    expect(a).toMatchObject({
      min: 1,
      max: '1',
      type: [{ code: 'Extension', profile: ['http://example.org/ext/a'] }],
    });
  });

  it('a base in the slices form and a layer in the slicing form merge without losing either', () => {
    const P = 'http://example.org/StructureDefinition/';
    const base = sd(`${P}sb`, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension:a',
        path: 'Patient.extension',
        sliceName: 'a',
        max: '*',
        type: [{ code: 'Extension', profile: ['http://example.org/ext/a'] }],
      },
    ]);
    const layer = sd(`${P}sl`, 'Patient', `${P}sb`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: {
          discriminator: [{ type: 'value', path: 'url' }],
          ordered: true,
          rules: 'closed',
        },
      },
      { id: 'Patient.extension:a', path: 'Patient.extension', sliceName: 'a', min: 1 },
    ]);
    const rows = (toStructureDefinition(mergeFHIRSchema(base, layer) as FHIRSchema).differential
      ?.element ?? []) as Array<Record<string, unknown>>;
    const slot = rows.find((e) => e.path === 'Patient.extension' && !e.sliceName);
    const a = rows.find((e) => e.sliceName === 'a');
    expect(slot?.slicing).toMatchObject({ ordered: true, rules: 'closed' });
    expect(a).toMatchObject({
      min: 1,
      type: [{ code: 'Extension', profile: ['http://example.org/ext/a'] }],
    });
  });

  it('two layers in the slices form: max 1 of the layer takes away array of the base', () => {
    const P = 'http://example.org/StructureDefinition/';
    const base = sd(`${P}mb`, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension:a',
        path: 'Patient.extension',
        sliceName: 'a',
        max: '*',
        type: [{ code: 'Extension', profile: ['http://example.org/ext/a'] }],
      },
    ]);
    const layer = sd(`${P}ml`, 'Patient', `${P}mb`, [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.extension:a', path: 'Patient.extension', sliceName: 'a', max: '1' },
    ]);
    const a = (
      (mergeFHIRSchema(base, layer) as FHIRSchema).elements?.extension as {
        slices: Record<string, Record<string, unknown>>;
      }
    ).slices.a;
    expect(a).toMatchObject({ url: 'http://example.org/ext/a', max: 1 });
    expect(a?.array).toBeUndefined();
  });

  const nestedUrl = (fixedUri: string, more: Record<string, unknown> = {}) =>
    sd('http://example.org/StructureDefinition/nested', 'Extension', `${H}Extension`, [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.extension:a', path: 'Extension.extension', sliceName: 'a', max: '1' },
      { id: 'Extension.extension:a.url', path: 'Extension.extension.url', fixedUri, ...more },
    ]);
  const partA = (s: FHIRSchema) =>
    (s.elements?.extension as { slices: Record<string, Record<string, unknown>> }).slices.a;

  it('a nested url row keeps what it states beside fixedUri, and gives it back', () => {
    const s = nestedUrl('a', { mustSupport: true });
    expect(partA(s)).toMatchObject({ url: 'a', elements: { url: { mustSupport: true } } });
    const row = (toStructureDefinition(s).differential?.element ?? []).find(
      (e) => e.path === 'Extension.extension.url',
    ) as Record<string, unknown> | undefined;
    expect(row).toMatchObject({ fixedUri: 'a', mustSupport: true });
  });

  it('an absolute fixedUri on a url row without a profile stays the row, not the url', () => {
    const s = nestedUrl('http://example.org/abs');
    expect(partA(s)?.url).toBeUndefined();
    expect(partA(s)?.elements).toMatchObject({
      url: { fixed: { type: 'uri', value: 'http://example.org/abs' } },
    }); // Back: the row stays a row; the slice is not written as a profile of its type.
    const rows = (toStructureDefinition(s).differential?.element ?? []) as Array<
      Record<string, unknown>
    >;
    expect(rows.find((e) => e.path === 'Extension.extension.url')).toMatchObject({
      fixedUri: 'http://example.org/abs',
    });
    const slice = rows.find((e) => e.sliceName === 'a') as
      | { type?: Array<{ profile?: unknown }> }
      | undefined;
    expect(slice?.type?.[0]?.profile).toBeUndefined();
  });

  for (const withProfile of [false, true]) {
    it(`an absolute fixedUri with the discriminator stated: ${withProfile ? 'the profile stays' : 'no profile is made up'}`, () => {
      const ABC = 'http://abc.org/a';
      const s = sd('http://example.org/StructureDefinition/stated', 'Patient', `${H}Patient`, [
        { id: 'Patient', path: 'Patient' },
        {
          id: 'Patient.extension',
          path: 'Patient.extension',
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'closed' },
        },
        {
          id: 'Patient.extension:a',
          path: 'Patient.extension',
          sliceName: 'a',
          ...(withProfile && { type: [{ code: 'Extension', profile: [ABC] }] }),
        },
        { id: 'Patient.extension:a.url', path: 'Patient.extension.url', fixedUri: ABC },
      ]);
      const a = (s.elements?.extension as { slices: Record<string, Record<string, unknown>> })
        .slices.a;
      expect(a?.url).toBe(withProfile ? ABC : undefined);
      const rows = (toStructureDefinition(s).differential?.element ?? []) as Array<
        Record<string, unknown>
      >;
      const slice = rows.find((e) => e.sliceName === 'a') as
        | { type?: Array<{ profile?: unknown }> }
        | undefined;
      expect(slice?.type?.[0]?.profile).toEqual(withProfile ? [ABC] : undefined);
      expect(rows.find((e) => e.path === 'Patient.extension.url')).toMatchObject({ fixedUri: ABC });
      expect(rows.filter((e) => 'patternUri' in e)).toEqual([]);
    });
  }

  it('rules of a slicing only close, also when the base is in the slicing form', () => {
    const P = 'http://example.org/StructureDefinition/';
    const base = sd(`${P}rb`, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: {
          discriminator: [{ type: 'value', path: 'url' }],
          ordered: true,
          rules: 'closed',
        },
      },
      {
        id: 'Patient.extension:a',
        path: 'Patient.extension',
        sliceName: 'a',
        type: [{ code: 'Extension', profile: ['http://example.org/ext/a'] }],
      },
    ]);
    const layer = sd(`${P}rl`, 'Patient', `${P}rb`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
    ]);
    const rows = (toStructureDefinition(mergeFHIRSchema(base, layer) as FHIRSchema).differential
      ?.element ?? []) as Array<Record<string, unknown>>;
    const slot = rows.find((e) => e.path === 'Patient.extension' && !e.sliceName);
    expect(slot?.slicing).toMatchObject({ rules: 'closed' });
  });

  it('a slice with a profile and the same url fixed on its url row gives both back', () => {
    const X = 'http://example.org/ext/both';
    const s = sd('http://example.org/StructureDefinition/both', 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension:b',
        path: 'Patient.extension',
        sliceName: 'b',
        type: [{ code: 'Extension', profile: [X] }],
      },
      { id: 'Patient.extension:b.url', path: 'Patient.extension.url', fixedUri: X },
    ]);
    const rows = (toStructureDefinition(s).differential?.element ?? []) as Array<
      Record<string, unknown>
    >;
    expect(rows.find((e) => e.sliceName === 'b')).toMatchObject({
      type: [{ code: 'Extension', profile: [X] }],
    });
    expect(rows.find((e) => e.path === 'Patient.extension.url')).toMatchObject({ fixedUri: X });
  });

  it('no row of extension gets a patternUri the source did not state', () => {
    const P = 'http://example.org/StructureDefinition/';
    const base = sd(`${P}pb`, 'Extension', `${H}Extension`, [
      { id: 'Extension', path: 'Extension' },
      {
        id: 'Extension.extension',
        path: 'Extension.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], ordered: true, rules: 'open' },
      },
      { id: 'Extension.extension:a', path: 'Extension.extension', sliceName: 'a' },
      { id: 'Extension.extension:a.url', path: 'Extension.extension.url', fixedUri: 'a' },
    ]);
    const layer = sd(`${P}pl`, 'Extension', `${P}pb`, [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.extension:a', path: 'Extension.extension', sliceName: 'a', min: 1 },
    ]);
    for (const s of [layer, mergeFHIRSchema(base, layer) as FHIRSchema]) {
      const rows = (toStructureDefinition(s).differential?.element ?? []) as Array<
        Record<string, unknown>
      >;
      expect(rows.filter((e) => 'patternUri' in e)).toEqual([]);
    }
  });

  it('an address of settings with no path finds a rule inside a slice of extension', async () => {
    const K = 'http://example.org/StructureDefinition/keyed';
    const keyed = structure(K, 'Extension', `${H}Extension`, [
      { id: 'Extension', path: 'Extension' },
      {
        id: 'Extension.extension:a',
        path: 'Extension.extension',
        sliceName: 'a',
        max: '1',
        constraint: [{ key: 'k-1', severity: 'error', human: 'k', expression: 'true' }],
      },
      { id: 'Extension.extension:a.url', path: 'Extension.extension.url', fixedUri: 'a' },
      { id: 'Extension.url', path: 'Extension.url', fixedUri: K },
    ]);
    const ctx = await testContext([keyed], {
      settings: { skip: [{ rule: 'constraint', schema: K, key: 'k-1' }] },
    });
    await validate(ctx, { resourceType: 'Basic' });
  });
});

describe.skipIf(!available)('extension slices: found in review, on the R4 core', () => {
  it('a url with a version in the data is the slice of that url', async () => {
    const V = 'http://example.org/StructureDefinition/versioned';
    const profile = structure(V, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension:p',
        path: 'Patient.extension',
        sliceName: 'p',
        min: 1,
        max: '1',
        type: [{ code: 'Extension', profile: [EXT] }],
      },
    ]);
    const r = await run(
      [profile, pair('open')],
      patient({ url: `${EXT}|1.0`, extension: [{ url: 'a', valueString: 'x' }] }),
      [V],
    );
    expect(r.issues.filter((i) => i.startsWith('fs902'))).toEqual([]);
  });

  it('a slice whose url row fixes an absolute url without a profile is matched by that url', async () => {
    const ABS = 'http://example.org/ext/abs';
    const ROW = 'http://example.org/StructureDefinition/by-row';
    const profile = structure(ROW, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.extension:x', path: 'Patient.extension', sliceName: 'x', min: 1, max: '1' },
      { id: 'Patient.extension:x.url', path: 'Patient.extension.url', fixedUri: ABS },
    ]);
    const ok = await run([profile], patient({ url: ABS, valueString: 'v' }), [ROW], { skip: [] });
    expect(ok.issues.filter((i) => /^fs(902|1106)/.test(i))).toEqual([]);
    const other = await run([profile], patient({ url: 'http://example.org/ext/other' }), [ROW], {
      skip: [],
    });
    expect(other.issues.filter((i) => i.startsWith('fs902'))).toEqual(['fs902/error extension']);
  });

  it('fs1106 is reported also when the array is not in the data', async () => {
    const MISSING = 'http://example.org/StructureDefinition/missing';
    const profile = structure(MISSING, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension:mystery',
        path: 'Patient.extension',
        sliceName: 'mystery',
        min: 1,
        max: '1',
      },
    ]);
    const r = await run([profile], { resourceType: 'Patient' }, [MISSING], { skip: [] });
    expect(r.issues.filter((i) => i.startsWith('fs1106'))).toEqual(['fs1106/error extension']);
  });
});

// cgnq, third review: a `patternUri` on the url row of a slice is a row as well — the
// converter makes up neither a profile nor a `fixedUri` for it, and the validator matches
// the slice by it.
describe('a url row with patternUri', () => {
  for (const value of ['http://abc.org/a', 'a']) {
    it(`patternUri ${value}: kept as the row, no profile, no fixedUri`, () => {
      const s = sd('http://example.org/StructureDefinition/pattern', 'Patient', `${H}Patient`, [
        { id: 'Patient', path: 'Patient' },
        {
          id: 'Patient.extension',
          path: 'Patient.extension',
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'closed' },
        },
        { id: 'Patient.extension:a', path: 'Patient.extension', sliceName: 'a' },
        { id: 'Patient.extension:a.url', path: 'Patient.extension.url', patternUri: value },
      ]);
      const a = (s.elements?.extension as { slices: Record<string, Record<string, unknown>> })
        .slices.a;
      expect(a?.url).toBeUndefined();
      expect(a?.elements).toMatchObject({ url: { pattern: { type: 'uri', value } } });
      const rows = (toStructureDefinition(s).differential?.element ?? []) as Array<
        Record<string, unknown>
      >;
      const slice = rows.find((e) => e.sliceName === 'a') as
        | { type?: Array<{ profile?: unknown }> }
        | undefined;
      expect(slice?.type?.[0]?.profile).toBeUndefined();
      const urlRow = rows.find((e) => e.path === 'Patient.extension.url');
      expect(urlRow).toMatchObject({ patternUri: value });
      expect(urlRow && 'fixedUri' in urlRow).toBe(false);
    });
  }
});

// Needs the R4 core: CI runs without fixtures.
describe.skipIf(!available)('a url row with patternUri, on the R4 core', () => {
  it('the validator matches the slice by patternUri', async () => {
    const ABS = 'http://example.org/ext/by-pattern';
    const ROW = 'http://example.org/StructureDefinition/by-pattern';
    const profile = structure(ROW, 'Patient', `${H}Patient`, [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.extension:x', path: 'Patient.extension', sliceName: 'x', min: 1, max: '1' },
      { id: 'Patient.extension:x.url', path: 'Patient.extension.url', patternUri: ABS },
    ]);
    const ok = await run([profile], patient({ url: ABS, valueString: 'v' }), [ROW], { skip: [] });
    expect(ok.issues.filter((i) => /^fs(902|1106)/.test(i))).toEqual([]);
    const other = await run([profile], patient({ url: 'http://example.org/ext/other' }), [ROW], {
      skip: [],
    });
    expect(other.issues.filter((i) => i.startsWith('fs902'))).toEqual(['fs902/error extension']);
  });
});
