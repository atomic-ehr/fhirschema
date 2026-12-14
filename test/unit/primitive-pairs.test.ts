import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateContext, validate, fromSchemas } from '../../src/index';
import {
  buildResolverMap,
  loadPackageFixtures,
  packageFixturesAvailable,
  validateWith,
} from '../test-helpers';

// An element of a primitive type is a pair: the value in `field`, its id and extensions
// in `_field`. A repeating element is two arrays, and element i is `field[i]` +
// `_field[i]`. The walk sees the pair as one element. DESIGN.md §7.

const U = 'http://example.org/StructureDefinition/';
const schema = (name: string, more: Record<string, unknown> = {}) =>
  ({
    url: `${U}${name}`,
    name,
    type: name,
    kind: 'resource',
    class: 'resource',
    ...more,
  }) as unknown as FHIRSchema;

const VS = 'http://example.org/ValueSet/colors';
const Thing = schema('Thing', {
  elements: {
    resourceType: { type: 'code' },
    label: { type: 'string' },
    tags: { type: 'string', array: true },
    born: { type: 'date' },
    colors: { type: 'code', array: true, binding: { strength: 'required', valueSet: VS } },
    part: { type: 'Part' },
    parts: { type: 'Part', array: true },
  },
});
const Part = schema('Part', {
  kind: 'complex-type',
  class: 'type',
  elements: { a: { type: 'string' } },
});
const profile = (elements: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  schema('P', {
    type: 'Thing',
    class: 'profile',
    derivation: 'constraint',
    base: `${U}Thing`,
    elements,
    ...more,
  });

function resolver(...schemas: FHIRSchema[]): (ref: string) => FHIRSchema | undefined {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s);
    if (s.derivation !== 'constraint') map.set(s.name, s);
  }
  return (ref) => map.get(ref);
}
const ext = { id: 'x' };
const run = async (
  data: Record<string, unknown>,
  profiles: FHIRSchema[] = [],
  settings?: ValidateContext['settings'],
  terminology?: { validateCode: (valueSet: string, value: unknown) => 'in' | 'not-in' },
) => {
  const ctx: ValidateContext = {
    resolve: fromSchemas(resolver(Thing, Part, ...profiles)),
    settings,
  };
  const result = await validateWith(
    ctx,
    profiles,
    { resourceType: 'Thing', ...data },
    {
      fhirpath: false,
      ...(terminology ? { terminology } : {}),
    },
  );
  return result.issues.map((i) => `${i.code} ${i.path.join('.')}`);
};

describe('a repeating primitive: element i is `field[i]` + `_field[i]`', () => {
  it('null fills the half an element does not have', async () => {
    expect(await run({ tags: ['a', null], _tags: [null, ext] })).toEqual([]);
    expect(await run({ tags: [null, null], _tags: [ext, ext] })).toEqual([]);
    expect(await run({ _tags: [ext, ext] })).toEqual([]);
    expect(await run({ tags: ['a', 'b'] })).toEqual([]);
  });

  it('an element with neither half is fs402, at the position in `field`', async () => {
    // the Java validator: "The JSON array is invalid at index 1 - must have at least
    // one valid value" (fhir-test-cases, patient-hs-1)
    expect(await run({ tags: ['a'], _tags: [ext, null] })).toEqual(['fs402 tags.1']);
    expect(await run({ tags: ['a', null], _tags: [ext, null] })).toEqual(['fs402 tags.1']);
    expect(await run({ tags: ['a', null] })).toEqual(['fs402 tags.1']);
    expect(await run({ tags: [null] })).toEqual(['fs402 tags.0']);
    expect(await run({ tags: [null], _tags: [null, null] })).toEqual([
      'fs402 tags.0',
      'fs402 tags.1',
    ]);
    expect(await run({ tags: ['a'], _tags: [ext, null, ext] })).toEqual(['fs402 tags.1']);
  });

  it('arrays of different length are fine while no element is empty', async () => {
    expect(await run({ tags: ['a', 'b'], _tags: [ext] })).toEqual([]);
    expect(await run({ tags: ['a'], _tags: [null, ext] })).toEqual([]);
    // …and a trailing null in the shorter array's place is not needed
    expect(await run({ tags: ['a'], _tags: [null] })).toEqual([]);
  });

  it('the value of each element is still checked, at `field.i`', async () => {
    expect(await run({ tags: ['a', 5], _tags: [null, ext] })).toEqual(['fs101 tags.1']);
    expect(await run({ tags: ['a', { x: 1 }] })).toEqual(['fs204 tags.1']);
  });

  it('the `_field` half is still checked, at `_field.i`', async () => {
    expect(await run({ tags: ['a', 'b'], _tags: [null, 'oops'] })).toEqual(['fs401 _tags.1']);
    expect(await run({ tags: ['a'], _tags: ext })).toEqual(['fs401 _tags']);
    expect(await run({ label: 'a', _label: [ext] })).toEqual(['fs401 _label']);
    expect(await run({ part: { a: 'x' }, _part: ext })).toEqual(['fs401 _part']);
  });

  it('an empty array is reported once, at the property that is empty', async () => {
    expect(await run({ tags: [] })).toEqual(['fs209 tags']);
    expect(await run({ _tags: [] })).toEqual(['fs209 _tags']);
    expect(await run({ tags: ['a'], _tags: [] })).toEqual(['fs209 _tags']);
    expect(await run({ tags: [], _tags: [] })).toEqual(['fs209 tags']);
  });
});

describe('the number of elements is the number of pairs', () => {
  const two = profile({ tags: { min: 2, max: 2, array: true } }, { required: ['tags'] });

  it('min and max count positions, whichever array is longer', async () => {
    expect(await run({ tags: ['a'], _tags: [null, ext] }, [two])).toEqual([]);
    expect(await run({ _tags: [ext, ext] }, [two])).toEqual([]);
    expect(await run({ _tags: [ext] }, [two])).toEqual(['fs303 tags']);
    expect(await run({ _tags: [ext, ext, ext] }, [two])).toEqual(['fs302 tags']);
    expect(await run({ tags: ['a', 'b'], _tags: [null, null, ext] }, [two])).toEqual([
      'fs302 tags',
    ]);
    expect(await run({ tags: ['a'] }, [two])).toEqual(['fs303 tags']);
  });

  it('a required element is there when either property is', async () => {
    expect(await run({}, [two])).toEqual(['fs301 tags']);
  });
});

describe('the value half that is not there is not checked', () => {
  it('the terminology engine is not asked about null', async () => {
    const asked: unknown[] = [];
    const terminology = {
      validateCode: (_valueSet: string, value: unknown) => {
        asked.push(value);
        return 'in' as const;
      },
    };
    await run({ colors: ['red', 'blue'], _colors: [null, ext] }, [], undefined, terminology);
    expect(asked).toEqual(['red', 'blue']);
  });

  it('a required binding: an element with extensions only is fs501, at the element', async () => {
    expect(await run({ colors: ['red', null], _colors: [null, ext] })).toEqual(['fs501 colors.1']);
    expect(await run({ _colors: [ext] })).toEqual(['fs501 colors.0']);
  });

  // The Java validator: "Though a code is required, no code has been provided; instead,
  // an alternative code … is provided in the cross-version extension" — a warning. Run on
  // 13 resources: any extension whose url is `http://hl7.org/fhir/<N.N>/StructureDefinition/
  // extension-…` turns the error into the warning, whatever its value; another url does not.
  describe('a required binding and a cross-version extension', () => {
    const X = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-';
    const levels = async (extension: unknown[]) => {
      const ctx: ValidateContext = { resolve: fromSchemas(resolver(Thing, Part)) };
      const data = { resourceType: 'Thing', _colors: [{ extension }] };
      const result = await validate(ctx, [], data, { fhirpath: false });
      return result.issues
        .filter((i) => i.code === 'fs501')
        .map((i) => `${i.severity ?? 'error'} ${i.path.join('.')} ${String(i.got)}`);
    };

    it('the code is in the extension: a warning, not an error', async () => {
      const url = `${X}ValueSet.compose.include.filter.op`;
      expect(await levels([{ url, valueCode: 'child-of' }])).toEqual([
        `warning colors.0 cross-version extension ${url}`,
      ]);
    });

    it('only the url is looked at: any FHIR version, any value, any place in the list', async () => {
      const other = { url: 'http://example.org/other', valueString: 'x' };
      for (const url of [
        `${X}Thing.colors`,
        'http://hl7.org/fhir/3.0/StructureDefinition/extension-Thing.colors',
        'http://hl7.org/fhir/4.3/StructureDefinition/extension-Thing.colors',
      ]) {
        const expected = [`warning colors.0 cross-version extension ${url}`];
        expect(await levels([{ url, valueCode: 'red' }])).toEqual(expected);
        expect(await levels([{ url, valueString: 'red' }])).toEqual(expected);
        expect(await levels([{ url }])).toEqual(expected);
        expect(await levels([other, { url, valueCode: 'red' }])).toEqual(expected);
      }
    });

    it('any other extension leaves the error', async () => {
      const error = ['error colors.0 extension-only'];
      for (const url of [
        'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
        // no FHIR version in it
        'http://hl7.org/fhir/StructureDefinition/extension-Thing.colors',
        // not an `extension-` definition
        'http://hl7.org/fhir/5.0/StructureDefinition/Thing',
        // nothing after `extension-`
        X,
        'http://example.org/fhir/5.0/StructureDefinition/extension-Thing.colors',
        'http://hl7.org/fhir/50/StructureDefinition/extension-Thing.colors',
      ]) {
        expect(await levels([{ url, valueCode: 'red' }])).toEqual(error);
      }
      expect(await levels([])).toEqual(error);
    });

    it('`severity` in the settings still decides the level', async () => {
      const ctx: ValidateContext = {
        resolve: fromSchemas(resolver(Thing, Part)),
        settings: { severity: [{ rule: 'binding', level: 'information' }] },
      };
      const data = {
        resourceType: 'Thing',
        _colors: [{ extension: [{ url: `${X}Thing.colors`, valueCode: 'red' }] }],
      };
      const result = await validate(ctx, [], data, { fhirpath: false });
      expect(result.issues.map((i) => `${i.code} ${i.severity}`)).toEqual(['fs501 information']);
    });
  });

  it('a pattern on the element is not applied to a missing value', async () => {
    const fixed = profile({ label: { pattern: { string: 'x' } } });
    expect(await run({ _label: ext }, [fixed])).toEqual([]);
    expect(await run({ label: 'y', _label: ext }, [fixed])).toEqual(['fs205 label']);
  });
});

describe('null anywhere else is fs213', () => {
  it('a primitive that does not repeat', async () => {
    // the Java validator: "This property must be a simple value, not a Null"
    expect(await run({ label: null })).toEqual(['fs213 label']);
    expect(await run({ born: null, _born: ext })).toEqual(['fs213 born']);
    expect(await run({ _born: ext })).toEqual([]);
  });

  it('a complex element, and an item of an array of them', async () => {
    // the Java validator: "The property meta must be an Object, not a Null"
    expect(await run({ part: null })).toEqual(['fs213 part']);
    expect(await run({ parts: [{ a: 'x' }, null] })).toEqual(['fs213 parts.1']);
  });

  it('an array property that is null is still "expected an array"', async () => {
    expect(await run({ parts: null })).toEqual(['fs203 parts']);
    expect(await run({ tags: null })).toEqual(['fs203 tags']);
  });
});

describe('the rules can be switched off', () => {
  it('fs402 is the `primitive-extension` rule of the element', async () => {
    const off = { skip: [{ rule: 'primitive-extension' as const }] };
    expect(await run({ tags: ['a', null] }, [], off)).toEqual([]);
    const here = {
      skip: [{ rule: 'primitive-extension' as const, schema: `${U}Thing`, path: 'tags' }],
    };
    expect(await run({ tags: ['a', null] }, [], here)).toEqual([]);
  });

  it('fs213 is the `empty` rule', async () => {
    const off = { skip: [{ rule: 'empty' as const }] };
    expect(await run({ label: null, part: null }, [], off)).toEqual([]);
    const here = { skip: [{ rule: 'empty' as const, schema: `${U}Thing`, path: 'label' }] };
    expect(await run({ label: null, part: null }, [], here)).toEqual(['fs213 part']);
  });
});

describe.skipIf(!packageFixturesAvailable('hl7.fhir.r4.core'))('on R4', () => {
  // (bun runs the body of a skipped describe too: no fixtures, nothing to load)
  const map = buildResolverMap(
    packageFixturesAvailable('hl7.fhir.r4.core') ? loadPackageFixtures('hl7.fhir.r4.core') : [],
  );
  const resolve: (ref: string) => FHIRSchema | undefined = (ref) => map.get(ref);
  const issues = async (data: unknown) => {
    const result = await validate({ resolve: fromSchemas(resolve) }, [], data, { fhirpath: false });
    return result.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}`);
  };
  const patient = (name: Record<string, unknown>) => ({ resourceType: 'Patient', name: [name] });

  it('the spec example: null on either side lines the two arrays up', async () => {
    const data = {
      resourceType: 'Patient',
      communication: [{ language: { coding: [{ system: 'urn:ietf:bcp:47', code: 'en' }] } }],
      name: [
        {
          given: ['au', 'nz'],
          _given: [
            null,
            { extension: [{ url: 'http://example.org/display', valueString: 'Kiwiland' }] },
          ],
        },
      ],
    };
    expect(await issues(data)).toEqual([]);
  });

  it('the extensions of an element are walked at `_field.i`', async () => {
    const bad = { extension: [{ valueString: 'no url' }] };
    expect(await issues(patient({ given: ['a', null], _given: [null, bad] }))).toEqual([
      'fs301 name.0._given.1.extension.0.url',
    ]);
    expect(await issues(patient({ given: ['a'], _given: [{}] }))).toEqual([
      'fs208 name.0._given.0',
    ]);
  });

  it('fhir-test-cases: patient-hs-1, med-dispense (null), bundle-sig-2 (meta: null)', async () => {
    expect(await issues(patient({ given: ['a'], _given: [{ id: 'test' }, null] }))).toEqual([
      'fs402 name.0.given.1',
    ]);
    expect(await issues({ resourceType: 'Patient', birthDate: null })).toEqual(['fs213 birthDate']);
    expect(await issues({ resourceType: 'Patient', meta: null })).toEqual(['fs213 meta']);
  });
});
