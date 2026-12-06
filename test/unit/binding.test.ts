import { describe, expect, it } from 'bun:test';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';
import { mergeFHIRSchema, toStructureDefinition, translate } from '../../src/index';

// The whole ElementDefinition.binding is in the schema, in both modes, in the R6 shape:
// native fields as they are, `bindingName` / `isCommonBinding` as fields, every further
// value set as an entry of `additional`, any other extension under `extension`.
// Inheritance: a binding a profile states replaces the name and the description of its
// base (as in published snapshots); a missing value set is taken from the base; the
// additional bindings of the base continue to apply.

const E = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-';
const ADDITIONAL = 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding';

const sd = (binding: unknown, more: Partial<StructureDefinition> = {}): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://test/T',
    name: 'T',
    status: 'active',
    kind: 'resource',
    type: 'T',
    derivation: 'specialization',
    differential: {
      element: [
        { path: 'T', min: 0, max: '*' },
        { path: 'T.code', min: 0, max: '1', type: [{ code: 'code' }], binding },
      ] as StructureDefinitionElement[],
    },
    ...more,
  }) as StructureDefinition;

const full = {
  strength: 'preferred',
  valueSet: 'http://test/vs/languages',
  description: 'A human language.',
  extension: [
    { url: `${E}maxValueSet`, valueCanonical: 'http://test/vs/all-languages' },
    { url: `${E}bindingName`, valueString: 'Language' },
    { url: `${E}isCommonBinding`, valueBoolean: true },
  ],
};

const bindingOf = (definition: StructureDefinition, mode?: 'minimal' | 'all') =>
  translate(definition, mode ? { mode } : undefined).elements?.code?.binding;
const back = (definition: StructureDefinition) =>
  toStructureDefinition(translate(definition)).differential?.element.find(
    (e) => e.path === 'T.code',
  )?.binding;

describe('binding: everything the element states is in the schema', () => {
  it('known extensions are fields, the description is kept', () => {
    expect(bindingOf(sd(full))).toEqual({
      strength: 'preferred',
      valueSet: 'http://test/vs/languages',
      description: 'A human language.',
      additional: [{ purpose: 'maximum', valueSet: 'http://test/vs/all-languages' }],
      bindingName: 'Language',
      isCommonBinding: true,
    });
  });

  it('the same in both modes', () => {
    expect(bindingOf(sd(full), 'all')).toEqual(bindingOf(sd(full), 'minimal'));
  });

  it('a known extension written another way is not turned into a field', () => {
    const odd = { url: `${E}bindingName`, valueString: 'X', id: 'n1' };
    const binding = { strength: 'required', valueSet: 'http://test/vs/a', extension: [odd] };
    expect(bindingOf(sd(binding))).toEqual({
      strength: 'required',
      valueSet: 'http://test/vs/a',
      extension: [odd],
    });
    expect(back(sd(binding))).toEqual(binding);
  });

  it('an extension the schema has no place for stays under `extension`', () => {
    const other = { url: 'http://test/ext/note', valueString: 'n' };
    const binding = { strength: 'required', valueSet: 'http://test/vs/a', extension: [other] };
    expect(bindingOf(sd(binding))?.extension).toEqual([other]);
    expect(back(sd(binding))).toEqual(binding);
  });
});

// The schema has the R6 shape whatever the version of the source: every further value
// set is an entry of `additional`. R4 writes the same thing as extensions.
describe('binding: additional bindings are in the R6 shape', () => {
  const r4 = (extension: unknown[]) => ({
    strength: 'extensible',
    valueSet: 'http://test/vs/a',
    extension,
  });
  const toolsExtension = {
    url: ADDITIONAL,
    extension: [
      { url: 'key', valueId: 'k1' },
      { url: 'purpose', valueCode: 'current' },
      { url: 'valueSet', valueCanonical: 'http://test/vs/current' },
      { url: 'documentation', valueMarkdown: 'Use this one.' },
      { url: 'usage', valueUsageContext: { code: { code: 'a' } } },
      { url: 'usage', valueUsageContext: { code: { code: 'b' } } },
      { url: 'any', valueBoolean: true },
    ],
  };

  it('R4 maxValueSet is `maximum`, minValueSet is `minimum`', () => {
    const binding = r4([
      { url: `${E}maxValueSet`, valueCanonical: 'http://test/vs/max' },
      { url: `${E}minValueSet`, valueCanonical: 'http://test/vs/min' },
    ]);
    expect(bindingOf(sd(binding))).toEqual({
      strength: 'extensible',
      valueSet: 'http://test/vs/a',
      additional: [
        { purpose: 'maximum', valueSet: 'http://test/vs/max' },
        { purpose: 'minimum', valueSet: 'http://test/vs/min' },
      ],
    });
  });

  it('the R4 additional-binding extension is an entry with the same fields', () => {
    expect(bindingOf(sd(r4([toolsExtension])))?.additional).toEqual([
      {
        key: 'k1',
        purpose: 'current',
        valueSet: 'http://test/vs/current',
        documentation: 'Use this one.',
        usage: [{ code: { code: 'a' } }, { code: { code: 'b' } }],
        any: true,
      },
    ]);
  });

  it('R5 / R6 `additional` is taken as written', () => {
    const additional = [
      { purpose: 'maximum', valueSet: 'http://test/vs/max' },
      { key: 's1', purpose: 'starter', valueSet: 'http://test/vs/s', documentation: 'A start.' },
    ];
    const binding = { strength: 'extensible', valueSet: 'http://test/vs/a', additional };
    expect(bindingOf(sd(binding, { fhirVersion: '6.0.0-ballot4' }))?.additional).toEqual(
      additional,
    );
  });

  it('R4 and R6 sources that say the same give the same schema binding', () => {
    const fromR4 = r4([{ url: `${E}maxValueSet`, valueCanonical: 'http://test/vs/max' }]);
    const fromR6 = {
      strength: 'extensible',
      valueSet: 'http://test/vs/a',
      additional: [{ purpose: 'maximum', valueSet: 'http://test/vs/max' }],
    };
    expect(bindingOf(sd(fromR4))).toEqual(bindingOf(sd(fromR6)));
  });

  it('an additional-binding extension with a part the entry cannot hold stays an extension', () => {
    const odd = {
      url: ADDITIONAL,
      extension: [
        { url: 'purpose', valueCode: 'current' },
        { url: 'valueSet', valueCanonical: 'http://test/vs/c' },
        { url: 'somethingElse', valueString: 'x' },
      ],
    };
    const binding = r4([odd]);
    expect(bindingOf(sd(binding))?.additional).toBeUndefined();
    expect(bindingOf(sd(binding))?.extension).toEqual([odd]);
    expect(back(sd(binding))).toEqual(binding);
  });
});

// The schema is one for every FHIR version; an ElementDefinition is not. The version to
// write is an option of toStructureDefinition (and comes from the definition itself in
// generateSnapshot).
describe('binding: written back for a FHIR version', () => {
  const schemaBinding = {
    strength: 'extensible',
    valueSet: 'http://test/vs/a',
    additional: [
      { purpose: 'maximum', valueSet: 'http://test/vs/max' },
      { purpose: 'minimum', valueSet: 'http://test/vs/min' },
      { key: 'k1', purpose: 'current', valueSet: 'http://test/vs/c', documentation: 'Doc.' },
    ],
  };
  const schema = { ...translate(sd(undefined)), elements: { code: { binding: schemaBinding } } };
  const written = (fhirVersion?: string) =>
    toStructureDefinition(schema, { fhirVersion }).differential?.element.find(
      (e) => e.path === 'T.code',
    )?.binding;
  const asExtensions = {
    strength: 'extensible',
    valueSet: 'http://test/vs/a',
    extension: [
      { url: `${E}maxValueSet`, valueCanonical: 'http://test/vs/max' },
      { url: `${E}minValueSet`, valueCanonical: 'http://test/vs/min' },
      {
        url: ADDITIONAL,
        extension: [
          { url: 'key', valueId: 'k1' },
          { url: 'purpose', valueCode: 'current' },
          { url: 'valueSet', valueCanonical: 'http://test/vs/c' },
          { url: 'documentation', valueMarkdown: 'Doc.' },
        ],
      },
    ],
  };

  it('R4 and R4B: extensions', () => {
    expect(written('4.0.1')).toEqual(asExtensions);
    expect(written('4.3.0')).toEqual(asExtensions);
  });

  it('R5 and R6: the native `additional`', () => {
    expect(written('5.0.0')).toEqual(schemaBinding);
    expect(written('6.0.0-ballot4')).toEqual(schemaBinding);
  });

  it('R4: a maximum that says more than its value set is not the bare maxValueSet', () => {
    const withKey = {
      ...schema,
      elements: {
        code: {
          binding: {
            strength: 'extensible',
            additional: [{ key: 'm1', purpose: 'maximum', valueSet: 'http://test/vs/max' }],
          },
        },
      },
    };
    const binding = toStructureDefinition(withKey, { fhirVersion: '4.0.1' }).differential
      ?.element[1]?.binding;
    expect(binding?.extension).toEqual([
      {
        url: ADDITIONAL,
        extension: [
          { url: 'key', valueId: 'm1' },
          { url: 'purpose', valueCode: 'maximum' },
          { url: 'valueSet', valueCanonical: 'http://test/vs/max' },
        ],
      },
    ]);
  });

  it('no version given: the R4 way, which every version accepts', () => {
    expect(written()).toEqual(asExtensions);
  });

  it('mode `all` remembers the version of the source', () => {
    const r6 = sd(schemaBinding, { fhirVersion: '6.0.0-ballot4' });
    const row = toStructureDefinition(translate(r6, { mode: 'all' })).differential?.element.find(
      (e) => e.path === 'T.code',
    );
    expect(row?.binding).toEqual(schemaBinding);
  });
});

describe('binding: SD -> schema -> SD gives the binding back', () => {
  it('with its description and its extensions in the order they were written', () => {
    expect(back(sd(full))).toEqual(full);
    expect(back(sd(full))?.extension?.map((e) => e.url.slice(E.length))).toEqual([
      'maxValueSet',
      'bindingName',
      'isCommonBinding',
    ]);
  });

  it('a binding on value[x] comes back whole on the value[x] row', () => {
    const definition = sd(undefined);
    definition.differential?.element.push({
      path: 'T.value[x]',
      min: 0,
      max: '1',
      type: [{ code: 'code' }, { code: 'Coding' }],
      binding: full,
    } as StructureDefinitionElement);
    const row = toStructureDefinition(translate(definition)).differential?.element.find(
      (e) => e.path === 'T.value[x]',
    );
    expect(row?.binding).toEqual(full);
  });
});

describe('binding: inheritance', () => {
  const base = { binding: bindingOf(sd(full)) };
  const merge = (baseBinding: unknown, profileBinding: unknown) =>
    mergeFHIRSchema(
      { elements: { code: { binding: baseBinding } } } as never,
      { elements: { code: { binding: profileBinding } } } as never,
    )?.elements?.code?.binding;
  const maximum = { purpose: 'maximum', valueSet: 'http://test/vs/all-languages' };

  it('a binding the profile states replaces the name and the description of the base', () => {
    const profile = { binding: { strength: 'extensible', valueSet: 'http://test/vs/simple' } };
    const merged = mergeFHIRSchema({ elements: { code: base } }, { elements: { code: profile } });
    expect(merged?.elements?.code?.binding).toEqual({
      strength: 'extensible',
      valueSet: 'http://test/vs/simple',
      additional: [maximum],
    });
  });

  it('a missing value set is taken from the base', () => {
    const profile = { binding: { strength: 'required' } };
    const merged = mergeFHIRSchema({ elements: { code: base } }, { elements: { code: profile } });
    expect(merged?.elements?.code?.binding).toEqual({
      strength: 'required',
      valueSet: 'http://test/vs/languages',
      additional: [maximum],
    });
  });

  // Additional bindings continue to apply: a profile cannot withdraw one.
  const inherited = [
    { key: 'k1', purpose: 'current', valueSet: 'http://test/vs/current' },
    { purpose: 'starter', valueSet: 'http://test/vs/starter' },
  ];
  const baseBinding = {
    strength: 'preferred',
    valueSet: 'http://test/vs/a',
    additional: inherited,
  };
  const restated = { strength: 'required', valueSet: 'http://test/vs/b' };

  it('a profile that states none keeps the additional bindings of the base', () => {
    expect(merge(baseBinding, restated)).toEqual({ ...restated, additional: inherited });
  });

  it('an entry with the key of an inherited one overrides it, in its place', () => {
    const override = { key: 'k1', purpose: 'current', valueSet: 'http://test/vs/narrower' };
    expect(merge(baseBinding, { ...restated, additional: [override] })?.additional).toEqual([
      override,
      inherited[1],
    ]);
  });

  it('an entry with another key, or with no key, is added', () => {
    const other = { key: 'k2', purpose: 'current', valueSet: 'http://test/vs/current' };
    const keyless = { purpose: 'ui', valueSet: 'http://test/vs/ui' };
    expect(merge(baseBinding, { ...restated, additional: [other, keyless] })?.additional).toEqual([
      ...inherited,
      other,
      keyless,
    ]);
  });

  it('a keyless entry restated with the same purpose and value set is not listed twice', () => {
    const again = { purpose: 'starter', valueSet: 'http://test/vs/starter', documentation: 'D.' };
    expect(merge(baseBinding, { ...restated, additional: [again] })?.additional).toEqual([
      inherited[0],
      again,
    ]);
  });

  it('a keyless entry with the same purpose and another value set is added', () => {
    const second = { purpose: 'starter', valueSet: 'http://test/vs/starter-2' };
    expect(merge(baseBinding, { ...restated, additional: [second] })?.additional).toEqual([
      ...inherited,
      second,
    ]);
  });

  it('a keyless entry does not override a keyed one that says the same', () => {
    const keyless = { purpose: 'current', valueSet: 'http://test/vs/current' };
    expect(merge(baseBinding, { ...restated, additional: [keyless] })?.additional).toEqual([
      ...inherited,
      keyless,
    ]);
  });

  it('a base without additional bindings: the profile has its own', () => {
    const own = [{ purpose: 'ui', valueSet: 'http://test/vs/ui' }];
    const plain = { strength: 'preferred', valueSet: 'http://test/vs/a' };
    expect(merge(plain, { ...restated, additional: own })?.additional).toEqual(own);
    expect(merge(plain, restated)).toEqual(restated);
  });
});

describe('the description of a type', () => {
  const described = { short: 'A string', definition: 'Characters.', comment: 'Max 1MB.' };
  const base = { url: 'http://test/string', name: 'string', ...described };

  it('a new type (specialization) does not take it from the type it is derived from', () => {
    const merged = mergeFHIRSchema(base, { name: 'code', derivation: 'specialization' });
    expect(merged).toEqual({ name: 'code', derivation: 'specialization' });
  });

  it('a profile (constraint) inherits it', () => {
    const merged = mergeFHIRSchema(base, { name: 'short-string', derivation: 'constraint' });
    expect(merged).toEqual({ name: 'short-string', derivation: 'constraint', ...described });
  });
});

describe('modes: minimal and all', () => {
  const documented = sd(undefined);
  documented.differential = {
    element: [
      { path: 'T', min: 0, max: '*', short: 'A thing', definition: 'A thing.', comment: 'Hm.' },
      {
        path: 'T.a',
        min: 0,
        max: '1',
        type: [{ code: 'string' }],
        short: 'An a',
        definition: 'The a.',
        comment: 'Careful.',
      },
    ] as StructureDefinitionElement[],
  };
  const rows = (mode?: 'minimal' | 'all') =>
    toStructureDefinition(translate(documented, mode ? { mode } : undefined)).differential?.element;

  it('minimal (the default) keeps short and no other documentation', () => {
    const schema = translate(documented);
    expect(schema.short).toBe('A thing');
    expect(schema.definition).toBeUndefined();
    expect(schema.comment).toBeUndefined();
    expect(schema.elements?.a).toMatchObject({ short: 'An a' });
    expect(schema.elements?.a?.definition).toBeUndefined();
    expect(schema.elements?.a?.comment).toBeUndefined();
    expect(translate(documented, { mode: 'minimal' })).toEqual(schema);
  });

  it('all keeps definition and comment as fields, on the root and on an element', () => {
    const schema = translate(documented, { mode: 'all' });
    expect(schema).toMatchObject({ short: 'A thing', definition: 'A thing.', comment: 'Hm.' });
    expect(schema.elements?.a).toMatchObject({
      short: 'An a',
      definition: 'The a.',
      comment: 'Careful.',
    });
  });

  it('the root row gets its short back in both modes, definition and comment in all', () => {
    expect(rows()?.[0]).toEqual({ path: 'T', min: 0, max: '*', short: 'A thing' });
    expect(rows('all')?.[0]).toEqual({
      path: 'T',
      min: 0,
      max: '*',
      short: 'A thing',
      definition: 'A thing.',
      comment: 'Hm.',
    });
    expect(rows('all')?.[1]).toMatchObject({ definition: 'The a.', comment: 'Careful.' });
  });

  it('all: a row that states nothing but its documentation is still a row', () => {
    const profile = sd(undefined, { derivation: 'constraint', baseDefinition: 'http://test/B' });
    profile.differential = {
      element: [{ path: 'T' }, { path: 'T.a', definition: 'The a, here.' }],
    } as StructureDefinition['differential'];
    const back = (mode: 'minimal' | 'all') =>
      toStructureDefinition(translate(profile, { mode })).differential?.element.map((e) => e.path);
    expect(back('all')).toEqual(['T', 'T.a']);
  });

  it('a primitive type keeps what its root row says too', () => {
    const primitive = sd(undefined, { kind: 'primitive-type', type: 'code', name: 'code' });
    primitive.differential = {
      element: [{ path: 'code', short: 'Primitive Type code', definition: 'A code.' }],
    } as StructureDefinition['differential'];
    expect(translate(primitive).short).toBe('Primitive Type code');
    expect(translate(primitive).definition).toBeUndefined();
    expect(translate(primitive, { mode: 'all' }).definition).toBe('A code.');
  });
});
