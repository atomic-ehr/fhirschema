import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  toOperationOutcome,
  toStructureDefinition,
  translate,
  type ValidateSettings,
  fromSchemas,
  validate,
} from '../../src/index';
import { ruleOfCode } from '../../src/validator/config';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// What a definition may ask of a primitive element that has no value (DESIGN.md §7):
// `mustHaveValue` — extensions are not enough (fs404); `valueAlternatives` — one of the
// listed extensions has to be there (fs405). Fields of an R5 ElementDefinition; before R5
// the cross-version extensions `…/5.0/StructureDefinition/extension-ElementDefinition.…`.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const X = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.';
const MUST = `${X}mustHaveValue`;
const ALTERNATIVES = `${X}valueAlternatives`;
const DAR = `${H}data-absent-reason`;
const NULL_FLAVOR = `${H}iso21090-nullFlavor`;

type Row = Record<string, unknown>;
const must = (value: unknown = true, field = 'valueBoolean') => ({
  extension: [{ url: MUST, [field]: value }],
});
const alternatives = (...urls: string[]) => ({
  extension: urls.map((valueCanonical) => ({ url: ALTERNATIVES, valueCanonical })),
});

let serial = 0;
const profileSd = (rows: Row[], fhirVersion?: string): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: `http://example.org/StructureDefinition/demand${++serial}`,
    name: 'Demand',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: `${H}Patient`,
    derivation: 'constraint',
    ...(fhirVersion ? { fhirVersion } : {}),
    differential: {
      element: rows.map((r) => ({ ...r, id: `Patient.${r.path}`, path: `Patient.${r.path}` })),
    },
  }) as unknown as StructureDefinition;
const profile = (rows: Row[], fhirVersion?: string): FHIRSchema =>
  translate(profileSd(rows, fhirVersion));
const rowOf = (sd: StructureDefinition, path = 'Patient.active') =>
  sd.differential?.element?.find((e) => e.path === path) as Row | undefined;

describe('translate: mustHaveValue and valueAlternatives', () => {
  it('R4: the cross-version extension mustHaveValue becomes the field', () => {
    const schema = profile([{ path: 'active', ...must() }], '4.0.1');
    expect(schema.elements?.active?.mustHaveValue).toBe(true);
  });

  it('`false` is kept: it is what the row says', () => {
    const schema = profile([{ path: 'active', ...must(false) }], '4.0.1');
    expect(schema.elements?.active?.mustHaveValue).toBe(false);
  });

  it('a value that is not a boolean is not a statement', () => {
    const schema = profile([{ path: 'active', ...must('true', 'valueString') }], '4.0.1');
    expect(schema.elements?.active).not.toHaveProperty('mustHaveValue');
  });

  it('a string in valueBoolean is not a boolean', () => {
    const schema = profile([{ path: 'active', ...must('true') }], '4.0.1');
    expect(schema.elements?.active).not.toHaveProperty('mustHaveValue');
  });

  it('R4: every valueAlternatives extension is one entry of the list, in order', () => {
    const schema = profile([{ path: 'active', ...alternatives(DAR, NULL_FLAVOR) }], '4.0.1');
    expect(schema.elements?.active?.valueAlternatives).toEqual([DAR, NULL_FLAVOR]);
  });

  it('an alternative without a canonical is left out; none left — no field', () => {
    const schema = profile(
      [{ path: 'active', extension: [{ url: ALTERNATIVES, valueBoolean: true }] }],
      '4.0.1',
    );
    expect(schema.elements?.active).not.toHaveProperty('valueAlternatives');
  });

  it('a definition that does not state its version is read the R4 way', () => {
    const schema = profile([{ path: 'active', ...must(), min: 1 }]);
    expect(schema.elements?.active?.mustHaveValue).toBe(true);
  });

  it('STU3 and R4B are before R5 too', () => {
    for (const version of ['3.0.2', '4.3.0']) {
      const schema = profile([{ path: 'active', ...alternatives(DAR) }], version);
      expect(schema.elements?.active?.valueAlternatives).toEqual([DAR]);
    }
  });

  it('R5: the native fields are the fields of the schema', () => {
    const schema = profile(
      [{ path: 'active', mustHaveValue: true, valueAlternatives: [DAR] }],
      '5.0.0',
    );
    expect(schema.elements?.active).toMatchObject({
      mustHaveValue: true,
      valueAlternatives: [DAR],
    });
  });

  it('R5: the extensions are not read — there the fields are the way to say it', () => {
    const schema = profile(
      [{ path: 'active', extension: [...must().extension, ...alternatives(DAR).extension] }],
      '5.0.0',
    );
    expect(schema.elements?.active).not.toHaveProperty('mustHaveValue');
    expect(schema.elements?.active).not.toHaveProperty('valueAlternatives');
  });

  it('a canonical in another extension of the row is not an alternative', () => {
    const schema = profile(
      [
        {
          path: 'active',
          extension: [
            { url: 'http://example.org/other', valueCanonical: 'http://example.org/x' },
            ...alternatives(DAR).extension,
          ],
        },
      ],
      '4.0.1',
    );
    expect(schema.elements?.active?.valueAlternatives).toEqual([DAR]);
  });

  it('another extension of the row changes nothing', () => {
    const schema = profile(
      [{ path: 'active', extension: [{ url: 'http://example.org/other', valueBoolean: true }] }],
      '4.0.1',
    );
    expect(schema.elements?.active).not.toHaveProperty('mustHaveValue');
    expect(schema.elements?.active).not.toHaveProperty('valueAlternatives');
  });
});

describe('toStructureDefinition: mustHaveValue and valueAlternatives', () => {
  const schema = profile(
    [
      {
        path: 'active',
        extension: [...must().extension, ...alternatives(DAR, NULL_FLAVOR).extension],
      },
    ],
    '4.0.1',
  );
  const asExtensions = [
    { url: MUST, valueBoolean: true },
    { url: ALTERNATIVES, valueCanonical: DAR },
    { url: ALTERNATIVES, valueCanonical: NULL_FLAVOR },
  ];

  it('without a version they go back as the extensions, valid in every version', () => {
    const row = rowOf(toStructureDefinition(schema));
    expect(row?.extension).toEqual(asExtensions);
    expect(row).not.toHaveProperty('mustHaveValue');
    expect(row).not.toHaveProperty('valueAlternatives');
  });

  it('for R4 — the extensions', () => {
    expect(rowOf(toStructureDefinition(schema, { fhirVersion: '4.0.1' }))?.extension).toEqual(
      asExtensions,
    );
  });

  it('for R5 and later — the fields, and no extension', () => {
    for (const fhirVersion of ['5.0.0', '6.0.0-ballot4']) {
      const row = rowOf(toStructureDefinition(schema, { fhirVersion }));
      expect(row).toMatchObject({ mustHaveValue: true, valueAlternatives: [DAR, NULL_FLAVOR] });
      expect(row).not.toHaveProperty('extension');
    }
  });

  it('`false` goes back too', () => {
    const off = profile([{ path: 'active', ...must(false) }], '4.0.1');
    expect(rowOf(toStructureDefinition(off))?.extension).toEqual([
      { url: MUST, valueBoolean: false },
    ]);
    expect(rowOf(toStructureDefinition(off, { fhirVersion: '5.0.0' }))?.mustHaveValue).toBe(false);
  });

  it('a row that states nothing else is still written', () => {
    const only = profile([{ path: 'active', ...must() }], '4.0.1');
    expect(toStructureDefinition(only).differential?.element?.map((e) => e.path)).toContain(
      'Patient.active',
    );
  });

  it('… also when all it states is the alternatives', () => {
    const only = profile([{ path: 'active', ...alternatives(DAR) }], '4.0.1');
    expect(toStructureDefinition(only).differential?.element?.map((e) => e.path)).toContain(
      'Patient.active',
    );
  });

  it('an R5 definition comes back with its fields (mode `all` keeps the version)', () => {
    const sd = profileSd(
      [{ path: 'active', mustHaveValue: true, valueAlternatives: [DAR] }],
      '5.0.0',
    );
    const row = rowOf(toStructureDefinition(translate(sd, { mode: 'all' })));
    expect(row).toMatchObject({ mustHaveValue: true, valueAlternatives: [DAR] });
    expect(row).not.toHaveProperty('extension');
  });

  it('mode `all` on R4: the extensions are there once', () => {
    const sd = profileSd(
      [{ path: 'active', extension: [...must().extension, ...alternatives(DAR).extension] }],
      '4.0.1',
    );
    const row = rowOf(toStructureDefinition(translate(sd, { mode: 'all' })));
    expect(row?.extension).toEqual([
      { url: MUST, valueBoolean: true },
      { url: ALTERNATIVES, valueCanonical: DAR },
    ]);
  });

  it('the list handed back is a copy', () => {
    const row = rowOf(toStructureDefinition(schema, { fhirVersion: '5.0.0' }));
    (row?.valueAlternatives as string[]).push('http://example.org/x');
    expect(schema.elements?.active?.valueAlternatives).toEqual([DAR, NULL_FLAVOR]);
  });
});

// A small model: a resource with primitive elements, and an optional profile of it.
const primitive = (name: string) =>
  ({ url: `${H}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;
const T = 'http://test/T';
const P = 'http://test/P';
const ext = (url: string, valueCode = 'unknown') => ({ extension: [{ url, valueCode }] });

async function check(
  elements: Row,
  data: Row,
  options: { settings?: ValidateSettings; profile?: Row } = {},
) {
  const list = [
    {
      url: T,
      name: 'T',
      type: 'T',
      kind: 'resource',
      elements: { resourceType: { type: 'code' }, ...elements },
    },
    ...(options.profile
      ? [
          {
            url: P,
            name: 'P',
            type: 'T',
            kind: 'resource',
            derivation: 'constraint',
            base: T,
            elements: options.profile,
          },
        ]
      : []),
    {
      url: `${H}Extension`,
      name: 'Extension',
      type: 'Extension',
      kind: 'complex-type',
      elements: { url: { type: 'uri' }, valueCode: { type: 'code' } },
    },
    ...['code', 'string', 'boolean', 'uri'].map(primitive),
  ] as unknown as FHIRSchema[];
  const schemas: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    schemas[schema.url as string] = schema;
    schemas[schema.name as string] = schema;
  }
  const result = await validate(
    {
      resolve: fromSchemas((ref) => schemas[ref as string]),
      ...(options.settings ? { settings: options.settings } : {}),
    },
    options.profile ? [schemas[P] as FHIRSchema] : [],
    { resourceType: 'T', ...data },
    { fhirpath: false },
  );
  const mine = result.issues.filter((i) => i.code === 'fs404' || i.code === 'fs405');
  return {
    valid: result.valid,
    issues: mine.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    all: result.issues.map((i) => i.code),
    list: mine,
    notChecked: result.notChecked ?? [],
    outcome: toOperationOutcome(result).issue?.map((i) => `${i.severity} ${i.code}`),
  };
}

describe('validate: mustHaveValue', () => {
  const flag = { flag: { type: 'boolean', mustHaveValue: true } };

  it('an element with extensions only is fs404', async () => {
    const r = await check(flag, { _flag: ext(DAR) });
    expect(r.issues).toEqual(['fs404/error flag']);
    expect(r.valid).toBe(false);
    expect(r.list[0]).toMatchObject({
      rule: { rule: 'primitive-extension', schema: T, path: 'flag' },
      expected: 'a value',
      got: 'extension-only',
    });
  });

  it('a value is fine, with or without extensions', async () => {
    expect((await check(flag, { flag: true })).issues).toEqual([]);
    expect((await check(flag, { flag: false, _flag: ext(DAR) })).issues).toEqual([]);
  });

  it('an absent element is not a missing value: that is `required`', async () => {
    const r = await check(flag, {});
    expect(r.all).toEqual([]);
  });

  it('an element with an id only has no value either', async () => {
    expect((await check(flag, { _flag: { id: 'a1' } })).issues).toEqual(['fs404/error flag']);
  });

  it('`false` and no statement ask for nothing', async () => {
    const off = { flag: { type: 'boolean', mustHaveValue: false } };
    expect((await check(off, { _flag: ext(DAR) })).issues).toEqual([]);
    expect((await check({ flag: { type: 'boolean' } }, { _flag: ext(DAR) })).issues).toEqual([]);
  });

  it('every item of a list is judged by itself, at its own path', async () => {
    const given = { given: { type: 'string', array: true, mustHaveValue: true } };
    const r = await check(given, { given: ['A', null, 'C'], _given: [null, ext(DAR), null] });
    expect(r.issues).toEqual(['fs404/error given.1']);
  });

  it('a list written with extensions only', async () => {
    const given = { given: { type: 'string', array: true, mustHaveValue: true } };
    const r = await check(given, { _given: [ext(DAR), ext(DAR)] });
    expect(r.issues).toEqual(['fs404/error given.0', 'fs404/error given.1']);
  });

  it('stated by a profile: the issue is addressed to the profile', async () => {
    const r = await check(
      { flag: { type: 'boolean' } },
      { _flag: ext(DAR) },
      { profile: { flag: { mustHaveValue: true } } },
    );
    expect(r.issues).toEqual(['fs404/error flag']);
    expect(r.list[0]?.rule).toEqual({ rule: 'primitive-extension', schema: P, path: 'flag' });
  });

  it('stated by the type and by the profile: reported once', async () => {
    const r = await check(
      flag,
      { _flag: ext(DAR) },
      { profile: { flag: { mustHaveValue: true } } },
    );
    expect(r.issues).toEqual(['fs404/error flag']);
  });

  it('`skip` by address turns it off and says so', async () => {
    const r = await check(
      flag,
      { _flag: ext(DAR) },
      { settings: { skip: [{ rule: 'primitive-extension', schema: T, path: 'flag' }] } },
    );
    expect(r.issues).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.notChecked).toContainEqual({
      rule: 'primitive-extension',
      schema: T,
      path: 'flag',
      count: 1,
    });
  });

  it('skipped in one schema it is still reported for the other', async () => {
    const r = await check(
      flag,
      { _flag: ext(DAR) },
      {
        profile: { flag: { mustHaveValue: true } },
        settings: { skip: [{ rule: 'primitive-extension', schema: T, path: 'flag' }] },
      },
    );
    expect(r.issues).toEqual(['fs404/error flag']);
    expect(r.list[0]?.rule?.schema).toBe(P);
  });

  it('`severity` lowers it', async () => {
    const r = await check(
      flag,
      { _flag: ext(DAR) },
      { settings: { severity: [{ rule: 'primitive-extension', level: 'warning' }] } },
    );
    expect(r.issues).toEqual(['fs404/warning flag']);
    expect(r.valid).toBe(true);
  });

  it('fs404 and fs405 belong to the rule `primitive-extension`', () => {
    expect(ruleOfCode('fs404')).toBe('primitive-extension');
    expect(ruleOfCode('fs405')).toBe('primitive-extension');
  });

  it('in an OperationOutcome', async () => {
    const r = await check(flag, { _flag: ext(DAR) });
    expect(r.outcome?.filter((line) => line.startsWith('error'))).toEqual(['error structure']);
  });
});

describe('validate: valueAlternatives', () => {
  const flag = { flag: { type: 'boolean', valueAlternatives: [DAR] } };
  const either = { flag: { type: 'boolean', valueAlternatives: [DAR, NULL_FLAVOR] } };

  it('no value and the listed extension: fine', async () => {
    expect((await check(flag, { _flag: ext(DAR) })).issues).toEqual([]);
  });

  it('no value and another extension: fs405, naming what was asked and what is there', async () => {
    const r = await check(flag, { _flag: ext(NULL_FLAVOR, 'MSK') });
    expect(r.issues).toEqual(['fs405/error flag']);
    expect(r.valid).toBe(false);
    expect(r.list[0]).toMatchObject({
      rule: { rule: 'primitive-extension', schema: T, path: 'flag' },
      expected: [DAR],
      got: [NULL_FLAVOR],
    });
  });

  it('one of several listed extensions is enough', async () => {
    expect((await check(either, { _flag: ext(NULL_FLAVOR, 'MSK') })).issues).toEqual([]);
    expect((await check(either, { _flag: ext(DAR) })).issues).toEqual([]);
  });

  it('the listed extension among others is found', async () => {
    const r = await check(flag, {
      _flag: { extension: [...ext(NULL_FLAVOR, 'MSK').extension, ...ext(DAR).extension] },
    });
    expect(r.issues).toEqual([]);
  });

  it('an element with an id only has none of them', async () => {
    const r = await check(either, { _flag: { id: 'a1' } });
    expect(r.issues).toEqual(['fs405/error flag']);
    expect(r.list[0]?.got).toEqual([]);
  });

  it('a value needs no alternative', async () => {
    expect((await check(flag, { flag: true })).issues).toEqual([]);
    expect((await check(flag, { flag: true, _flag: ext(NULL_FLAVOR, 'MSK') })).issues).toEqual([]);
  });

  it('an absent element needs none', async () => {
    expect((await check(flag, {})).all).toEqual([]);
  });

  it('an empty list asks for nothing', async () => {
    const none = { flag: { type: 'boolean', valueAlternatives: [] } };
    expect((await check(none, { _flag: ext(NULL_FLAVOR, 'MSK') })).issues).toEqual([]);
  });

  it('items of a list, each at its path', async () => {
    const given = { given: { type: 'string', array: true, valueAlternatives: [DAR] } };
    const r = await check(given, {
      given: ['A', null, null],
      _given: [null, ext(DAR), ext(NULL_FLAVOR, 'MSK')],
    });
    expect(r.issues).toEqual(['fs405/error given.2']);
  });

  it('two schemas with different lists: each list has to be met', async () => {
    const r = await check(
      flag,
      { _flag: ext('http://example.org/other') },
      { profile: { flag: { valueAlternatives: [NULL_FLAVOR] } } },
    );
    expect(r.issues).toEqual(['fs405/error flag', 'fs405/error flag']);
    expect(r.list.map((i) => i.rule?.schema).sort()).toEqual([P, T]);
    const met = await check(
      flag,
      { _flag: ext(DAR) },
      { profile: { flag: { valueAlternatives: [NULL_FLAVOR] } } },
    );
    expect(met.issues).toEqual(['fs405/error flag']);
    expect(met.list[0]?.rule?.schema).toBe(P);
  });

  it('with mustHaveValue: both are reported — an alternative does not replace the value', async () => {
    const both = { flag: { type: 'boolean', mustHaveValue: true, valueAlternatives: [DAR] } };
    expect((await check(both, { _flag: ext(DAR) })).issues).toEqual(['fs404/error flag']);
    expect((await check(both, { _flag: ext(NULL_FLAVOR, 'MSK') })).issues).toEqual([
      'fs404/error flag',
      'fs405/error flag',
    ]);
  });

  it('`skip` by address', async () => {
    const r = await check(
      flag,
      { _flag: ext(NULL_FLAVOR, 'MSK') },
      { settings: { skip: [{ rule: 'primitive-extension', schema: T, path: 'flag' }] } },
    );
    expect(r.issues).toEqual([]);
    expect(r.valid).toBe(true);
  });

  it('`severity`', async () => {
    const r = await check(
      flag,
      { _flag: ext(NULL_FLAVOR, 'MSK') },
      { settings: { severity: [{ rule: 'primitive-extension', level: 'information' }] } },
    );
    expect(r.issues).toEqual(['fs405/information flag']);
  });

  it('in an OperationOutcome', async () => {
    const r = await check(flag, { _flag: ext(NULL_FLAVOR, 'MSK') });
    expect(r.outcome?.filter((line) => line.startsWith('error'))).toEqual(['error structure']);
  });
});

const READY = packageFixturesAvailable('hl7.fhir.r4.core');
describe.skipIf(!READY)(
  'validate: profiles of Patient (R4) — as the Java validator was run',
  () => {
    const r4 = READY ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
    const run = async (schema: FHIRSchema, data: Row) => {
      const all = new Map(r4);
      all.set(schema.url, schema);
      const result = await validate({ resolve: fromSchemas((ref) => all.get(ref)) }, [schema], {
        resourceType: 'Patient',
        id: 'x',
        ...data,
      });
      return result.issues
        .filter((i) => i.severity !== 'warning')
        .map((i) => `${i.code} ${i.path.join('.')}`);
    };
    const R4 = '4.0.1';
    const value = { active: true };
    const dar = { _active: ext(DAR) };
    const nullFlavor = { _active: ext(NULL_FLAVOR, 'MSK') };

    it('mustHaveValue on Patient.active', async () => {
      const p = profile([{ path: 'active', ...must() }], R4);
      expect(await run(p, value)).toEqual([]);
      expect(await run(p, { active: true, ...dar })).toEqual([]);
      expect(await run(p, {})).toEqual([]);
      expect(await run(p, dar)).toEqual(['fs404 active']);
      expect(await run(p, nullFlavor)).toEqual(['fs404 active']);
    });

    it('mustHaveValue = false asks for nothing', async () => {
      const p = profile([{ path: 'active', ...must(false) }], R4);
      expect(await run(p, dar)).toEqual([]);
    });

    it('valueAlternatives on Patient.active', async () => {
      const p = profile([{ path: 'active', ...alternatives(DAR) }], R4);
      expect(await run(p, value)).toEqual([]);
      expect(await run(p, dar)).toEqual([]);
      expect(await run(p, nullFlavor)).toEqual(['fs405 active']);
    });

    it('two alternatives: either is enough', async () => {
      const p = profile([{ path: 'active', ...alternatives(DAR, NULL_FLAVOR) }], R4);
      expect(await run(p, dar)).toEqual([]);
      expect(await run(p, nullFlavor)).toEqual([]);
    });

    it('both on one row', async () => {
      const p = profile(
        [{ path: 'active', extension: [...must().extension, ...alternatives(DAR).extension] }],
        R4,
      );
      expect(await run(p, dar)).toEqual(['fs404 active']);
      expect(await run(p, nullFlavor)).toEqual(['fs404 active', 'fs405 active']);
    });

    it('on an element inside a datatype, in a list: Patient.name.given', async () => {
      const mustGiven = profile([{ path: 'name.given', ...must() }], R4);
      const altGiven = profile([{ path: 'name.given', ...alternatives(DAR) }], R4);
      const some = { name: [{ given: ['A', null], _given: [null, ext(DAR)] }] };
      const other = { name: [{ given: ['A', null], _given: [null, ext(NULL_FLAVOR, 'MSK')] }] };
      expect(await run(mustGiven, { name: [{ given: ['A', 'B'] }] })).toEqual([]);
      expect(await run(mustGiven, some)).toEqual(['fs404 name.0.given.1']);
      expect(await run(mustGiven, { name: [{ _given: [ext(DAR)] }] })).toEqual([
        'fs404 name.0.given.0',
      ]);
      expect(await run(altGiven, some)).toEqual([]);
      expect(await run(altGiven, other)).toEqual(['fs405 name.0.given.1']);
    });

    it('on a date: Patient.birthDate', async () => {
      const p = profile([{ path: 'birthDate', ...must() }], R4);
      expect(await run(p, { birthDate: '2000-01-01' })).toEqual([]);
      expect(await run(p, { _birthDate: ext(DAR) })).toEqual(['fs404 birthDate']);
    });

    it('an R5 profile states the same with fields', async () => {
      const p = profile([{ path: 'active', mustHaveValue: true }], '5.0.0');
      expect(await run(p, dar)).toEqual(['fs404 active']);
      const q = profile([{ path: 'active', valueAlternatives: [DAR] }], '5.0.0');
      expect(await run(q, nullFlavor)).toEqual(['fs405 active']);
    });

    it('an R5 profile that uses the extension asks for nothing', async () => {
      const p = profile([{ path: 'active', ...must() }], '5.0.0');
      expect(await run(p, dar)).toEqual([]);
    });
  },
);
