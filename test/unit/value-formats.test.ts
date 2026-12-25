import { describe, expect, it } from 'bun:test';
import { type ValidateSettings, validate } from '../../src/index';
import { TYPE_AND_ID } from '../../src/validator/primitives';
import { packageAvailable, packageContext, type SdRows, sd, testContext } from '../support/sd';

// Formats of values the validator used to let through: base64 that is not whole groups of
// four, whitespace in a uri, and the id of a resource in R4 (DESIGN.md §15).

const one = { min: 0, max: '1' };
const t = (code: string) => [{ code }];
const thing = (type: string) =>
  sd({ type: 'Thing' }, { 'Thing.v': { ...one, type: t(type) } } as SdRows);

const check = async (type: string, v: unknown, settings?: ValidateSettings) => {
  const ctx = await testContext([thing(type)], {
    fhirpath: false,
    ...(settings ? { settings } : {}),
  });
  const r = await validate(ctx, { resourceType: 'Thing', v });
  return r.issues.map((i) => `${i.code} ${i.path.join('.')} ${String(i.expected)}`);
};

describe('base64Binary', () => {
  const ok = async (v: string) => expect(await check('base64Binary', v)).toEqual([]);
  const bad = async (v: string) =>
    expect(await check('base64Binary', v)).toEqual(['fs104 v base64']);

  it('whole groups of four, with one or two `=` at the end', async () => {
    await ok('TWFu');
    await ok('TWE=');
    await ok('TQ==');
    await ok('SGVsbG8gV29ybGQ=');
    await ok('0TUjD0LsI0HVJR71SRAloD71d+o=');
  });

  it('whitespace inside the value is passed over', async () => {
    await ok('SGVs\r\nbG8g\r\nV29y\r\nbGQ=');
    await ok('SGVs bG8g V29y bGQ=');
    // …and a group may be split by it
    await ok('SGVsbG\n8gV29ybGQ=');
  });

  it('not a whole number of groups', async () => {
    await bad('TWFuT');
    await bad('TWE');
    await bad('T');
  });

  it('`=` anywhere but the end, or more than two', async () => {
    await bad('TQ==TWFu');
    await bad('TQ==\r\nTWFu');
    await bad('T===');
    await bad('=TWF');
    await bad('====');
  });

  it('a character outside the alphabet; only whitespace', async () => {
    await bad('%%%2@()()');
    await bad('TW.u');
    await bad('   ');
  });

  it('with the `format` rule off only the JSON type is checked', async () => {
    const skip = [{ rule: 'format' as const }];
    expect(await check('base64Binary', 'TWFuT', { skip })).toEqual([]);
    expect(await check('base64Binary', 5, { skip })).toEqual(['fs101 v base64Binary']);
  });
});

describe('uri, url, canonical: no whitespace', () => {
  const cases: Array<[string, string]> = [
    ['uri', 'fs120'],
    ['url', 'fs121'],
    ['canonical', 'fs105'],
  ];

  for (const [type, code] of cases) {
    it(type, async () => {
      expect(await check(type, 'http://example.org/a b')).toEqual([`${code} v no whitespace`]);
      expect(await check(type, ' http://example.org/a')).toEqual([`${code} v no whitespace`]);
      expect(await check(type, 'http://example.org/a\n')).toEqual([`${code} v no whitespace`]);
      expect(await check(type, 'http://example.org/a%20b')).toEqual([]);
      expect(await check(type, 'urn:oid:1.2.3')).toEqual([]);
      expect(await check(type, 'relative/path#fragment')).toEqual([]);
    });
  }

  it('no value is let through by being an example: a sentence is not a uri', async () => {
    // The example of `Identifier.system` in the R4 core — once let through by value.
    const example =
      'http://www.acme.com/identifiers/patient or urn:ietf:rfc:3986 if the Identifier.value itself is a full uri';
    expect(await check('uri', example)).toEqual(['fs120 v no whitespace']);
  });

  it('a canonical may end in `|`: the type does not forbid it', async () => {
    expect(await check('canonical', 'http://example.org/ValueSet/a|')).toEqual([]);
    expect(await check('canonical', 'http://example.org/ValueSet/a|1.0.0#part')).toEqual([]);
  });
});

describe('decimal: only what a parsed JSON number still shows', () => {
  it('a number is accepted whatever its length was in the text', async () => {
    // 19 digits in the source text; JSON.parse keeps no trace of that.
    expect(await check('decimal', 1000000000000000000)).toEqual([]);
    expect(await check('decimal', 1e-24)).toEqual([]);
    expect(await check('decimal', '1.0')).toEqual(['fs102 v decimal']);
  });
});

const R4 = 'hl7.fhir.r4.core';
const R5 = 'hl7.fhir.r5.core';
// `ElementDefinition.id` is the path of the element (`Extension.value[x]`,
// `Patient.name:official`), never an id by format — whatever the type says. R4B alone
// types `Element.id` as an id. The Java validator skips the format there too.
describe('an id, and the id of a relative reference: one pattern', () => {
  const ids = ['a', 'ok-1', 'a.b', '0', 'a'.repeat(64)];
  const notIds = ['', 'a b', 'a_b', 'a/b', 'é', 'a'.repeat(65)];

  it('the primitive `id`', async () => {
    for (const v of ids) expect(await check('id', v)).toEqual([]);
    for (const v of notIds.filter((v) => v !== '')) {
      expect(await check('id', v)).toEqual(['fs110 v id']);
    }
  });

  it('`Type/id` holds the same ids, after a type that starts with a capital', () => {
    for (const v of ids) expect(TYPE_AND_ID.test(`Patient/${v}`)).toBe(true);
    for (const v of notIds) expect(TYPE_AND_ID.test(`Patient/${v}`)).toBe(false);
    for (const v of ['patient/1', 'Pat1ent/1', '/1', 'Patient', 'http://x/Patient/1']) {
      expect(TYPE_AND_ID.test(v)).toBe(false);
    }
    expect(TYPE_AND_ID.test('Patient/1/_history/2')).toBe(false);
  });
});

describe('the id of an ElementDefinition is not held to the format of an id', () => {
  // Types are asked for by the core url of their code: the model lives there.
  const type = (name: string, base: string | undefined, rows: SdRows = {}) =>
    sd({ type: name, kind: 'complex-type', ...(base ? { base } : {}) }, rows);
  const model = [
    type('Element', undefined, { 'Element.id': { ...one, type: t('id') } } as SdRows),
    type('BackboneElement', 'Element'),
    type('ElementDefinition', 'BackboneElement', {
      'ElementDefinition.path': { ...one, type: t('string') },
    } as SdRows),
    type('HumanName', 'Element', { 'HumanName.family': { ...one, type: t('string') } } as SdRows),
    sd({ type: 'Definition' }, {
      'Definition.element': { min: 0, max: '*', type: t('ElementDefinition') },
      'Definition.name': { ...one, type: t('HumanName') },
    } as SdRows),
  ];
  const context = testContext(model, { fhirpath: false });
  const run = async (data: unknown) => {
    const r = await validate(await context, data);
    return r.issues.map((i) => `${i.code} ${i.path.join('.')}`);
  };

  it('a path with brackets, a colon, more than 64 characters: no error', async () => {
    const element = [
      { id: 'Extension.value[x]', path: 'Extension.value[x]' },
      { id: 'Patient.name:official.given', path: 'Patient.name.given' },
      { id: `Patient.${'a'.repeat(70)}`, path: 'Patient.a' },
    ];
    expect(await run({ resourceType: 'Definition', element })).toEqual([]);
  });

  it('the id of any other element is still an id', async () => {
    expect(await run({ resourceType: 'Definition', name: { id: 'a b', family: 'Shaw' } })).toEqual([
      'fs110 name.id',
    ]);
    expect(await run({ resourceType: 'Definition', name: { id: 'ok-1', family: 'Shaw' } })).toEqual(
      [],
    );
  });

  it('a value that is not a string is still a type error', async () => {
    expect(await run({ resourceType: 'Definition', element: [{ id: 5, path: 'x' }] })).toEqual([
      'fs101 element.0.id',
    ]);
  });
});

const R4B = 'hl7.fhir.r4b.core@4.3.0';
describe.skipIf(!packageAvailable(R4B))('ids on the real R4B core (4.3.0)', () => {
  const run = async (data: unknown) => {
    const r = await validate(await packageContext([R4B], [], { fhirpath: false }), data);
    return r.issues.map((i) => `${i.code} ${i.path.join('.')}`);
  };

  it('a StructureDefinition whose elements have paths for ids is valid', async () => {
    const definition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/x',
      name: 'X',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'Extension', path: 'Extension' },
          { id: 'Extension.value[x]', path: 'Extension.value[x]' },
        ],
      },
    };
    expect(await run(definition)).toEqual([]);
  });

  it('R4B types Element.id as an id: `a b` on a name is an error, as for the Java validator', async () => {
    const patient = (id: string) => ({ resourceType: 'Patient', name: [{ id, family: 'Shaw' }] });
    expect(await run(patient('a b'))).toEqual(['fs110 name.0.id']);
    expect(await run(patient('n1'))).toEqual([]);
  });
});

describe.skipIf(!packageAvailable(R4) || !packageAvailable(R5))(
  'the id of a resource (real R4 and R5 core)',
  () => {
    const run = async (pkg: string, data: unknown, settings?: ValidateSettings) => {
      const ctx = await packageContext([pkg], [], {
        fhirpath: false,
        ...(settings ? { settings } : {}),
      });
      const r = await validate(ctx, data);
      return r.issues.map((i) => `${i.code} ${i.path.join('.')}`);
    };
    const long = 'x'.repeat(65);

    it('R4 writes Resource.id as a string; it is checked as an id all the same', async () => {
      expect(await run(R4, { resourceType: 'Patient', id: 'bad-id_1' })).toEqual(['fs110 id']);
      expect(await run(R4, { resourceType: 'Patient', id: long })).toEqual(['fs110 id']);
      expect(await run(R4, { resourceType: 'Patient', id: 'a/b' })).toEqual(['fs110 id']);
      expect(await run(R4, { resourceType: 'Patient', id: '' })).toEqual(['fs110 id']);
      expect(await run(R4, { resourceType: 'Patient', id: 'ok-1.A' })).toEqual([]);
      expect(await run(R4, { resourceType: 'Patient', id: 'x'.repeat(64) })).toEqual([]);
    });

    it('R5 says id itself: the same answers', async () => {
      expect(await run(R5, { resourceType: 'Patient', id: 'bad-id_1' })).toEqual(['fs110 id']);
      expect(await run(R5, { resourceType: 'Patient', id: long })).toEqual(['fs110 id']);
      expect(await run(R5, { resourceType: 'Patient', id: 'ok-1.A' })).toEqual([]);
    });

    it('a contained resource and a resource in a Bundle', async () => {
      const contained = {
        resourceType: 'Location',
        id: 'loc',
        contained: [{ resourceType: 'Organization', id: 'org_1', name: 'Test' }],
      };
      expect(await run(R4, contained)).toEqual(['fs110 contained.0.id']);
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ resource: { resourceType: 'Patient', id: 'p_1' } }],
      };
      expect(await run(R4, bundle)).toEqual(['fs110 entry.0.resource.id']);
    });

    it('only Resource.id: the id of an element stays a string in R4', async () => {
      const data = { resourceType: 'Patient', id: 'p1', name: [{ id: 'name_1', family: 'Shaw' }] };
      expect(await run(R4, data)).toEqual([]);
    });

    it('a JSON number is still a type error, and the rule is `format`', async () => {
      expect(await run(R4, { resourceType: 'Patient', id: 5 })).toEqual(['fs101 id']);
      const skip = [{ rule: 'format' as const }];
      expect(await run(R4, { resourceType: 'Patient', id: 'bad-id_1' }, { skip })).toEqual([]);
      const one = [
        {
          rule: 'format' as const,
          schema: 'http://hl7.org/fhir/StructureDefinition/Resource',
          path: 'id',
        },
      ];
      expect(await run(R4, { resourceType: 'Patient', id: 'bad-id_1' }, { skip: one })).toEqual([]);
    });
  },
);
