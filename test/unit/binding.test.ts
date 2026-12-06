import { describe, expect, it } from 'bun:test';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';
import { mergeFHIRSchema, toStructureDefinition, translate } from '../../src/index';

// The whole ElementDefinition.binding is in the schema, in both modes: native fields as
// they are, the known extensions as fields, any other extension under `extension`.
// Inheritance is as in published snapshots: a binding a profile states replaces the
// binding of its base; only a missing value set is taken from the base.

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
      maxValueSet: 'http://test/vs/all-languages',
      bindingName: 'Language',
      isCommonBinding: true,
    });
  });

  it('the same in both modes', () => {
    expect(bindingOf(sd(full), 'all')).toEqual(bindingOf(sd(full), 'minimal'));
  });

  it('minValueSet', () => {
    const binding = {
      strength: 'required',
      valueSet: 'http://test/vs/a',
      extension: [{ url: `${E}minValueSet`, valueCanonical: 'http://test/vs/min' }],
    };
    expect(bindingOf(sd(binding))?.minValueSet).toBe('http://test/vs/min');
  });

  it('R5 additional bindings are kept as written', () => {
    const additional = [
      { purpose: 'maximum', valueSet: 'http://test/vs/max' },
      { purpose: 'starter', valueSet: 'http://test/vs/s', documentation: 'A start.' },
    ];
    const binding = { strength: 'extensible', valueSet: 'http://test/vs/a', additional };
    expect(bindingOf(sd(binding))?.additional).toEqual(additional);
    expect(back(sd(binding))).toEqual(binding);
  });

  it('an extension without a field of its own stays under `extension` (R4 additional-binding)', () => {
    const additional = {
      url: ADDITIONAL,
      extension: [
        { url: 'purpose', valueCode: 'current' },
        { url: 'valueSet', valueCanonical: 'http://test/vs/current' },
      ],
    };
    const binding = {
      strength: 'preferred',
      valueSet: 'http://test/vs/a',
      extension: [additional],
    };
    expect(bindingOf(sd(binding))?.extension).toEqual([additional]);
    expect(back(sd(binding))).toEqual(binding);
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

describe('binding: inheritance is as in published snapshots', () => {
  const base = { binding: bindingOf(sd(full)) };

  it('a binding the profile states replaces the binding of the base', () => {
    const profile = { binding: { strength: 'extensible', valueSet: 'http://test/vs/simple' } };
    const merged = mergeFHIRSchema({ elements: { code: base } }, { elements: { code: profile } });
    expect(merged?.elements?.code?.binding).toEqual({
      strength: 'extensible',
      valueSet: 'http://test/vs/simple',
    });
  });

  it('only a missing value set is taken from the base', () => {
    const profile = { binding: { strength: 'required' } };
    const merged = mergeFHIRSchema({ elements: { code: base } }, { elements: { code: profile } });
    expect(merged?.elements?.code?.binding).toEqual({
      strength: 'required',
      valueSet: 'http://test/vs/languages',
    });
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
