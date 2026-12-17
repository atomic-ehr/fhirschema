import { describe, expect, it } from 'bun:test';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';
import { toStructureDefinition, translate, validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// FHIRPath system types (`http://hl7.org/fhirpath/System.String`): a bare value, with no
// `id` and no `extension` of its own. The schema keeps the system type as the type and
// the FHIR type next to it, only when it is not the obvious one. docs/system-types.md.

const SYSTEM = 'http://hl7.org/fhirpath/';
const FHIR_TYPE = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-fhir-type';
const REGEX = 'http://hl7.org/fhir/StructureDefinition/regex';

const systemType = (name: string, fhirType?: string, regex?: string) => [
  {
    extension: [
      ...(fhirType ? [{ url: FHIR_TYPE, valueUrl: fhirType }] : []),
      ...(regex ? [{ url: REGEX, valueString: regex }] : []),
    ],
    code: `${SYSTEM}System.${name}`,
  },
];

const definition = (
  rows: StructureDefinitionElement[],
  more: Partial<StructureDefinition> = {},
): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://test/T',
    name: 'T',
    status: 'active',
    kind: 'resource',
    type: 'T',
    derivation: 'specialization',
    differential: { element: [{ path: 'T', min: 0, max: '*' }, ...rows] },
    ...more,
  }) as StructureDefinition;

const row = (name: string, type: unknown): StructureDefinitionElement =>
  ({ path: `T.${name}`, min: 0, max: '1', type }) as StructureDefinitionElement;

const elementOf = (type: unknown) => {
  const { type: t, fhirType, regex } = translate(definition([row('a', type)])).elements?.a ?? {};
  return { type: t, fhirType, regex };
};
const typeBack = (type: unknown) =>
  toStructureDefinition(translate(definition([row('a', type)]))).differential?.element[1]?.type;

describe('system types: SD -> schema', () => {
  it('the system type is the type; the obvious FHIR type is not written', () => {
    expect(elementOf(systemType('String', 'string'))).toEqual({ type: 'System.String' });
    expect(elementOf(systemType('Boolean', 'boolean'))).toEqual({ type: 'System.Boolean' });
    expect(elementOf(systemType('Integer', 'integer'))).toEqual({ type: 'System.Integer' });
    expect(elementOf(systemType('Long', 'integer64'))).toEqual({ type: 'System.Long' });
    expect(elementOf(systemType('Decimal', 'decimal'))).toEqual({ type: 'System.Decimal' });
    expect(elementOf(systemType('Date', 'date'))).toEqual({ type: 'System.Date' });
    expect(elementOf(systemType('DateTime', 'dateTime'))).toEqual({ type: 'System.DateTime' });
    expect(elementOf(systemType('Time', 'time'))).toEqual({ type: 'System.Time' });
  });

  it('a FHIR type that is not the obvious one is kept: Extension.url, Resource.id', () => {
    expect(elementOf(systemType('String', 'uri'))).toEqual({
      type: 'System.String',
      fhirType: 'uri',
    });
    expect(elementOf(systemType('String', 'id'))).toEqual({
      type: 'System.String',
      fhirType: 'id',
    });
  });

  it('no fhir-type extension at all: fhirType is null', () => {
    expect(elementOf([{ code: `${SYSTEM}System.String` }])).toEqual({
      type: 'System.String',
      fhirType: null,
    });
  });

  it('the regex of the type entry is kept', () => {
    expect(elementOf(systemType('String', 'string', '[a-z]+'))).toEqual({
      type: 'System.String',
      regex: '[a-z]+',
    });
  });

  it('an ordinary type is untouched', () => {
    expect(elementOf([{ code: 'string' }])).toEqual({ type: 'string' });
  });

  it('a type code that is not a string does not break the translator', () => {
    expect(() => translate(definition([row('a', [{ code: { value: 'string' } }])]))).not.toThrow();
  });
});

describe('system types: schema -> SD writes the entry as FHIR does', () => {
  for (const [label, type] of [
    ['the obvious FHIR type', systemType('String', 'string')],
    ['another FHIR type', systemType('String', 'uri')],
    ['with a regex', systemType('Date', 'date', '[0-9]{4}')],
    ['a FHIR type and a regex', systemType('String', 'id', '[A-Za-z0-9]+')],
    ['no extension at all', [{ code: `${SYSTEM}System.String` }]],
  ] as const) {
    it(`${label} comes back as written`, () => {
      expect(typeBack(type)).toEqual(type as never);
    });
  }
});

describe('system types: the value of a primitive type', () => {
  const primitive = (name: string, value: Partial<StructureDefinitionElement>) =>
    definition([], {
      url: `http://hl7.org/fhir/StructureDefinition/${name}`,
      name,
      type: name,
      kind: 'primitive-type',
      differential: {
        element: [
          { path: name, min: 0, max: '*' },
          { path: `${name}.value`, min: 0, max: '1', representation: ['xmlAttr'], ...value },
        ] as StructureDefinitionElement[],
      },
    });

  it('is kept at the top of the schema, with its system type and regex', () => {
    const schema = translate(
      primitive('date', { type: systemType('Date', 'date', '[0-9]{4}') as never }),
    );
    expect(schema.value).toEqual({
      representation: ['xmlAttr'],
      type: 'System.Date',
      regex: '[0-9]{4}',
    } as never);
    expect(schema.elements).toBeUndefined();
  });

  it('the obvious FHIR type of a value is the primitive itself', () => {
    const own = translate(
      primitive('positiveInt', { type: systemType('String', 'positiveInt') as never }),
    );
    expect(own.value?.fhirType).toBeUndefined();
    // xhtml.value states `string`, not `xhtml` — in every FHIR version.
    const other = translate(primitive('xhtml', { type: systemType('String', 'string') as never }));
    expect(other.value?.fhirType).toBe('string');
  });

  it('SD -> schema -> SD gives the value row back, limits included', () => {
    for (const value of [
      { type: systemType('String', 'string', '[ \\r\\n\\t\\S]+'), maxLength: 1048576 },
      { type: systemType('String', 'positiveInt', '[1-9][0-9]*') },
      { type: systemType('String', 'string'), min: 1, representation: ['xhtml'] },
    ]) {
      const name = value.representation ? 'xhtml' : value.maxLength ? 'string' : 'positiveInt';
      const source = primitive(name, value as never);
      const back = toStructureDefinition(translate(source)).differential?.element;
      expect(back).toEqual(source.differential?.element as never);
    }
  });
});

// ─── validator ────────────────────────────────────────────────────────────────

// Thing with `plain: string` and the elements of the test, each given by its type list.
type Types = Record<string, unknown[]>;

async function run(
  elements: Types,
  data: Record<string, unknown>,
  settings?: Record<string, unknown>,
) {
  const rows: SdRows = { 'Thing.plain': { min: 0, max: '1', type: [{ code: 'string' }] } };
  for (const [name, type] of Object.entries(elements)) {
    rows[`Thing.${name}`] = { min: 0, max: '1', type } as SdRows[string];
  }
  const thing = sd({ type: 'Thing', url: 'http://test/Thing', derivation: 'specialization' }, rows);
  const ctx = await testContext([thing], {
    fhirpath: false,
    ...(settings ? { settings: settings as never } : {}),
  });
  const result = await validate(ctx, { resourceType: 'Thing', ...data }, { profiles: [thing.url] });
  return {
    issues: result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    notChecked: (result.notChecked ?? [])
      .filter((n) => n.rule === 'system-value')
      .map((n) => `${n.path} x${n.count}`),
  };
}

describe('validator: a value of a system type is checked as its FHIR type', () => {
  it('the stated FHIR type decides the format', async () => {
    const asId = { a: systemType('String', 'id') };
    expect((await run(asId, { a: 'ok-1' })).issues).toEqual([]);
    expect((await run(asId, { a: 'bad id!' })).issues).toEqual(['fs110/error a']);
    const asUri = { a: systemType('String', 'uri') };
    expect((await run(asUri, { a: 'http://x' })).issues).toEqual([]);
    // The validator's own check of a `uri` is "not empty" — the same as for `type: 'uri'`.
    expect((await run(asUri, { a: '' })).issues).toEqual(['fs120/error a']);
    expect((await run({ a: [{ code: 'uri' }] }, { a: '' })).issues).toEqual(['fs120/error a']);
  });

  it('with none stated it is the obvious one: System.String is a string', async () => {
    const plain = { a: systemType('String', 'string') };
    expect((await run(plain, { a: 'any text, with spaces' })).issues).toEqual([]);
    expect((await run(plain, { a: 5 })).issues).toEqual(['fs101/error a']);
    expect((await run({ a: [{ code: `${SYSTEM}System.String` }] }, { a: 5 })).issues).toEqual([
      'fs101/error a',
    ]);
  });

  it('the other system types', async () => {
    expect((await run({ a: systemType('Boolean', 'boolean') }, { a: 'true' })).issues).toEqual([
      'fs103/error a',
    ]);
    expect((await run({ a: systemType('Integer', 'integer') }, { a: 1.5 })).issues).toEqual([
      'fs112/error a',
    ]);
    expect((await run({ a: systemType('Date', 'date') }, { a: '2024-13-01' })).issues).toEqual([
      'fs107/error a',
    ]);
    expect((await run({ a: systemType('Date', 'date') }, { a: '2024-12-01' })).issues).toEqual([]);
  });

  it('an object where the value is expected', async () => {
    expect((await run({ a: systemType('String', 'string') }, { a: { b: 1 } })).issues).toEqual([
      'fs204/error a',
    ]);
  });
});

describe('validator: `_field` on a value of a system type (fs403)', () => {
  const elements = { a: systemType('String', 'id') };
  const data = { a: 'x', _a: { id: 'e1' } };

  it('is not checked by default, and the result says so', async () => {
    expect(await run(elements, data)).toEqual({ issues: [], notChecked: ['a x1'] });
  });

  it('with the rule on: a warning', async () => {
    expect(await run(elements, data, { skip: [] })).toEqual({
      issues: ['fs403/warning _a'],
      notChecked: [],
    });
  });

  it('its level can be raised', async () => {
    const settings = { skip: [], severity: [{ rule: 'system-value', level: 'error' }] };
    expect((await run(elements, data, settings)).issues).toEqual(['fs403/error _a']);
  });

  it('an ordinary primitive may have `_field`', async () => {
    const result = await run({}, { plain: 'x', _plain: { id: 'e1' } }, { skip: [] });
    expect(result).toEqual({ issues: [], notChecked: [] });
  });
});
