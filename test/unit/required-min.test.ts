import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import { validate } from '../../src/index';
import { sd as def, testContext } from '../support/sd';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// Any min > 0 puts the element into its parent's required[] — not only min === 1.
// An array with min >= 2 additionally keeps `min` on the element as the array bound,
// and the reverse converter restores exactly the source min (no loss, no doubling).

function profile(elements: Partial<StructureDefinitionElement>[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/p',
    name: 'p',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
    derivation: 'constraint',
    differential: {
      element: [{ path: 'Observation' }, ...elements] as StructureDefinitionElement[],
    },
  } as StructureDefinition;
}

function row(sd: StructureDefinition, path: string): StructureDefinitionElement | undefined {
  return sd.differential?.element.find((e) => e.path === path && !e.sliceName);
}

describe('translate: required at any min > 0', () => {
  it('min=2 without max: array, min 2, and required in the parent', () => {
    const schema = translate(profile([{ path: 'Observation.component', min: 2 }]));
    expect(schema.elements?.component).toMatchObject({ array: true, min: 2 });
    expect(schema.required).toEqual(['component']);
  });

  it('min=3 max=5: bounds stay on the element, name goes to required', () => {
    const schema = translate(profile([{ path: 'Observation.category', min: 3, max: '5' }]));
    expect(schema.elements?.category).toMatchObject({ array: true, min: 3, max: 5 });
    expect(schema.required).toEqual(['category']);
  });

  it('required is hoisted to the containing scope for a nested min=2', () => {
    const schema = translate(profile([{ path: 'Observation.code.coding', min: 2 }]));
    expect(schema.required).toBeUndefined();
    expect(schema.elements?.code.required).toEqual(['coding']);
    expect(schema.elements?.code.elements?.coding).toMatchObject({ array: true, min: 2 });
  });

  it('min=0 and absent min are not required', () => {
    const schema = translate(
      profile([
        { path: 'Observation.category', min: 0, max: '*' },
        { path: 'Observation.note', max: '*' },
      ]),
    );
    expect(schema.required).toBeUndefined();
  });

  it('an Extension-typed element with a profile and min > 0 is required too', () => {
    const schema = translate(
      profile([
        {
          path: 'Observation.extension',
          min: 2,
          max: '*',
          type: [{ code: 'Extension', profile: ['http://example.org/StructureDefinition/e'] }],
        },
      ]),
    );
    expect(schema.elements?.extension).toMatchObject({
      array: true,
      min: 2,
      url: 'http://example.org/StructureDefinition/e',
    });
    expect(schema.required).toEqual(['extension']);
  });

  it('element row min=2 with slices: the array is required, the slice keeps its own min', () => {
    const schema = translate(
      profile([
        {
          path: 'Observation.component',
          min: 2,
          slicing: { discriminator: [{ type: 'pattern', path: 'code' }], rules: 'open' },
        },
        { path: 'Observation.component', sliceName: 'a', min: 2, max: '3' },
      ]),
    );
    expect(schema.required).toEqual(['component']);
    expect(schema.elements?.component).toMatchObject({ array: true, min: 2 });
    expect(schema.elements?.component.slicing?.slices?.a).toMatchObject({ min: 2, max: 3 });
  });

  // The rule is about element rows. A slice's min is the slice's own bound and does
  // not, by this rule, make the sliced array required.
  it('a slice row min=2 under an element row without min does not make the array required', () => {
    const schema = translate(
      profile([
        {
          path: 'Observation.category',
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
        },
        { path: 'Observation.category', sliceName: 'lab', min: 2, max: '*' },
      ]),
    );
    expect(schema.required).toBeUndefined();
    expect(schema.elements?.category.min).toBeUndefined();
    expect(schema.elements?.category.slicing?.slices?.lab).toMatchObject({ min: 2 });
  });
});

describe('roundtrip: the source min comes back unchanged', () => {
  const cases: Array<[string, Partial<StructureDefinitionElement>, number, string]> = [
    ['min=2, no max', { path: 'Observation.component', min: 2 }, 2, '*'],
    ['min=2, max=*', { path: 'Observation.component', min: 2, max: '*' }, 2, '*'],
    ['min=2, max=5', { path: 'Observation.component', min: 2, max: '5' }, 2, '5'],
    ['min=1, max=*', { path: 'Observation.category', min: 1, max: '*' }, 1, '*'],
    ['min=7, max=7', { path: 'Observation.category', min: 7, max: '7' }, 7, '7'],
  ];

  for (const [name, element, min, max] of cases) {
    it(name, () => {
      const schema = translate(profile([element]));
      const back = toStructureDefinition(schema);
      const out = row(back, element.path as string);
      expect(out?.min).toBe(min);
      expect(out?.max).toBe(max);

      // Second pass is stable: same required[], same bounds.
      const again = translate(back);
      expect(again.required).toEqual(schema.required);
      const name2 = (element.path as string).split('.').pop() as string;
      expect(again.elements?.[name2].min).toBe(schema.elements?.[name2].min);
      expect(again.elements?.[name2].max).toBe(schema.elements?.[name2].max);
    });
  }

  it('a schema written before this rule (min 2, not in required) still reverses to min=2', () => {
    const schema = translate(profile([{ path: 'Observation.component', min: 2 }]));
    const legacy = { ...schema, required: undefined };
    expect(row(toStructureDefinition(legacy), 'Observation.component')?.min).toBe(2);
  });

  it('extension slot with slices: Extension.extension min=2 comes back as 2..*', () => {
    const sd = profile([]);
    sd.type = 'Extension';
    sd.kind = 'complex-type';
    sd.baseDefinition = 'http://hl7.org/fhir/StructureDefinition/Extension';
    sd.differential = {
      element: [
        { path: 'Extension' },
        { path: 'Extension.extension', min: 2 },
        { path: 'Extension.extension', sliceName: 'a', min: 1, max: '1' },
        { path: 'Extension.extension', sliceName: 'b', min: 1, max: '1' },
      ] as StructureDefinitionElement[],
    };
    const schema = translate(sd);
    expect(schema.required).toEqual(['extension']);
    const back = toStructureDefinition(schema);
    expect(row(back, 'Extension.extension')).toMatchObject({ min: 2, max: '*' });
    expect(translate(back).required).toEqual(['extension']);
  });

  it('extension slot: a required slice without a base row keeps the slot at 0..*', () => {
    const sd = profile([]);
    sd.type = 'Extension';
    sd.differential = {
      element: [
        { path: 'Extension' },
        { path: 'Extension.extension', sliceName: 'a', min: 1, max: '*' },
      ] as StructureDefinitionElement[],
    };
    const back = toStructureDefinition(translate(sd));
    // The profile states no slot row: the row written for its slicing states no
    // cardinality either — the slot stays what the base says, 0..* (not min 1).
    const slot = row(back, 'Extension.extension');
    expect(slot?.min ?? 0).toBe(0);
    expect(slot?.max ?? '*').toBe('*');
  });

  it('nested: Observation.code.coding min=2 comes back as 2..*', () => {
    const back = toStructureDefinition(
      translate(profile([{ path: 'Observation.code.coding', min: 2 }])),
    );
    expect(row(back, 'Observation.code.coding')).toMatchObject({ min: 2, max: '*' });
  });
});

// The reason for the rule: the validator walks the keys present in the data, so an
// absent array is only reported through required[].
describe('translate -> validate: an absent array with min 2 is reported', () => {
  const base = def(
    { type: 'Observation' },
    {
      'Observation.status': { min: 0, max: '1', type: [{ code: 'code' }] },
      'Observation.note': { min: 0, max: '*', type: [{ code: 'string' }] },
    },
  );
  const source = profile([{ path: 'Observation.note', min: 2 }]);
  const codes = async (data: unknown): Promise<string[]> => {
    const ctx = await testContext([base, source], { fhirpath: false });
    const result = await validate(ctx, data, { profiles: [source.url] });
    return result.issues.map((issue) => `${issue.code}@${issue.path.join('.')}`);
  };

  it('absent -> fs301', async () => {
    expect(await codes({ resourceType: 'Observation', status: 'final' })).toEqual(['fs301@note']);
  });

  it('one item -> fs303 (too few), not fs301', async () => {
    expect(await codes({ resourceType: 'Observation', status: 'final', note: ['a'] })).toEqual([
      'fs303@note',
    ]);
  });

  it('two items -> valid', async () => {
    expect(await codes({ resourceType: 'Observation', status: 'final', note: ['a', 'b'] })).toEqual(
      [],
    );
  });
});
