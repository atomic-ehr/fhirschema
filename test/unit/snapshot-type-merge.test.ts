import { describe, expect, it } from 'bun:test';
import { generateSnapshot } from '../../src/converter/snapshot';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// A profile that reaches into an element of a complex type says only what it changes
// (`Patient.name.given: mustSupport`). What it does not say comes from the type: the
// type is one more base of that element, merged like the base chain is
// (docs/snapshoting.md, step 3a).

const H = 'http://hl7.org/fhir/StructureDefinition/';

function sd(
  type: string,
  elements: StructureDefinitionElement[],
  more: Partial<StructureDefinition> = {},
): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: `${H}${type}`,
    name: type,
    status: 'active',
    kind: 'complex-type',
    type,
    derivation: 'specialization',
    differential: { element: [{ path: type }, ...elements] },
    ...more,
  } as StructureDefinition;
}

// A type entry that a schema cannot carry in full: it keeps `code` only.
const TYPE_WITH_EXTENSION = {
  code: 'code',
  extension: [{ url: 'http://test/fhir-type', valueUrl: 'code' }],
};

const element = sd('Element', [
  { path: 'Element.id', min: 0, max: '1', type: [{ code: 'string' }] },
  { path: 'Element.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
]);
const name = sd(
  'Name',
  [
    {
      path: 'Name.use',
      min: 0,
      max: '1',
      type: [{ code: 'code' }],
      isModifier: true,
      binding: { strength: 'required', valueSet: 'http://test/vs/name-use' },
    },
    { path: 'Name.text', min: 0, max: '1', type: [{ code: 'string' }], definition: 'whole name' },
    { path: 'Name.given', min: 0, max: '*', type: [{ code: 'string' }] },
    {
      path: 'Name.family',
      min: 1,
      max: '1',
      type: [{ code: 'string' }],
      constraint: [{ key: 'nm-1', severity: 'error', human: 'not empty', expression: 'true' }],
    },
    { path: 'Name.period', min: 0, max: '1', type: [{ code: 'Period' }] },
    { path: 'Name.code', min: 0, max: '1', type: [TYPE_WITH_EXTENSION] },
    { path: 'Name.part', min: 0, max: '*', type: [{ code: 'Element' }] },
    { path: 'Name.part.kind', min: 1, max: '1', type: [{ code: 'code' }] },
    { path: 'Name.part.text', min: 0, max: '*', type: [{ code: 'string' }] },
  ],
  { baseDefinition: element.url },
);
const period = sd(
  'Period',
  [
    { path: 'Period.start', min: 1, max: '1', type: [{ code: 'string' }] },
    { path: 'Period.end', min: 0, max: '1', type: [{ code: 'string' }] },
  ],
  { baseDefinition: element.url },
);
const person = sd(
  'Person',
  [
    { path: 'Person.name', min: 0, max: '*', type: [{ code: 'Name' }] },
    { path: 'Person.alias', min: 0, max: '*', type: [{ code: 'Name' }] },
    { path: 'Person.value[x]', min: 0, max: '1', type: [{ code: 'Name' }, { code: 'string' }] },
  ],
  { kind: 'resource' },
);
const primitives = ['string', 'code', 'Extension'].map((type) =>
  sd(type, [], { kind: 'primitive-type', baseDefinition: element.url }),
);
const registry: Record<string, StructureDefinition> = {};
for (const definition of [element, name, period, person, ...primitives]) {
  registry[definition.url] = definition;
}

async function rows(differential: StructureDefinitionElement[]) {
  const profile = sd('Person', differential, {
    url: 'http://test/PersonProfile',
    name: 'PersonProfile',
    kind: 'resource',
    baseDefinition: person.url,
    derivation: 'constraint',
  });
  const generated = await generateSnapshot(profile, { resolver: registry });
  const out: Record<string, StructureDefinitionElement> = {};
  for (const row of generated.snapshot?.element ?? []) {
    out[row.sliceName ? `${row.path}:${row.sliceName}` : (row.id ?? row.path)] = row;
  }
  return out;
}

const cardinality = (row?: StructureDefinitionElement) => row && `${row.min}..${row.max}`;

describe('snapshot: a child the profile names keeps what its type says', () => {
  it('cardinality: an array stays an array, a required child stays required', async () => {
    const r = await rows([
      { path: 'Person.name.given', mustSupport: true },
      { path: 'Person.name.family', mustSupport: true },
    ]);
    expect(cardinality(r['Person.name.given'])).toBe('0..*');
    expect(r['Person.name.given']?.mustSupport).toBe(true);
    expect(cardinality(r['Person.name.family'])).toBe('1..1');
  });

  it('binding and isModifier', async () => {
    const r = await rows([{ path: 'Person.name.use', short: 'kind of name' }]);
    expect(r['Person.name.use']?.binding).toEqual({
      strength: 'required',
      valueSet: 'http://test/vs/name-use',
    });
    expect(r['Person.name.use']?.isModifier).toBe(true);
    expect(r['Person.name.use']?.type).toEqual([{ code: 'code' }]);
  });

  it('invariants', async () => {
    const r = await rows([{ path: 'Person.name.family', mustSupport: true }]);
    expect(r['Person.name.family']?.constraint?.map((c) => c.key)).toEqual(['nm-1']);
  });

  it('what the profile states wins over the type', async () => {
    const r = await rows([
      { path: 'Person.name.given', min: 1, max: '2' },
      {
        path: 'Person.name.use',
        binding: { strength: 'required', valueSet: 'http://test/vs/narrower' },
      },
    ]);
    expect(cardinality(r['Person.name.given'])).toBe('1..2');
    expect(r['Person.name.use']?.binding?.valueSet).toBe('http://test/vs/narrower');
    expect(r['Person.name.use']?.isModifier).toBe(true);
  });

  it('a backbone inside the type: its named children too', async () => {
    const r = await rows([{ path: 'Person.name.part.text', mustSupport: true }]);
    expect(cardinality(r['Person.name.part'])).toBe('0..*');
    expect(cardinality(r['Person.name.part.text'])).toBe('0..*');
    expect(cardinality(r['Person.name.part.kind'])).toBe('1..1');
  });

  it('a child of a child: the type of the child comes from the type above it', async () => {
    // `Person.name.period` is typed by Name, not by the profile or its base.
    const r = await rows([{ path: 'Person.name.period.start', mustSupport: true }]);
    expect(cardinality(r['Person.name.period.start'])).toBe('1..1');
    expect(r['Person.name.period.start']?.mustSupport).toBe(true);
    expect(r['Person.name.period']?.type).toEqual([{ code: 'Period' }]);
  });

  it('the type entry of an untyped child is the one written in the type, in full', async () => {
    const r = await rows([{ path: 'Person.name.code', mustSupport: true }]);
    expect(r['Person.name.code']?.type).toEqual([TYPE_WITH_EXTENSION]);
  });

  it('inside a slice of the element', async () => {
    const r = await rows([
      {
        path: 'Person.name',
        slicing: { discriminator: [{ type: 'value', path: 'use' }], rules: 'open' },
      },
      { path: 'Person.name', sliceName: 'official', min: 1, max: '1' },
      { path: 'Person.name.use', fixedCode: 'official' },
      { path: 'Person.name.given', mustSupport: true },
    ]);
    const given = Object.entries(r).find(
      ([, row]) => row.id === 'Person.name:official.given' || row.path === 'Person.name.given',
    )?.[1];
    expect(cardinality(given)).toBe('0..*');
    expect(given?.mustSupport).toBe(true);
  });
});

describe('snapshot: what the type merge leaves alone', () => {
  it('a child the profile does not name is the row of the type, with its documentation', async () => {
    const r = await rows([{ path: 'Person.name.given', mustSupport: true }]);
    expect(r['Person.name.text']).toEqual({
      path: 'Person.name.text',
      min: 0,
      max: '1',
      type: [{ code: 'string' }],
      definition: 'whole name',
    });
  });

  it('an element the profile does not reach into is not expanded', async () => {
    const r = await rows([{ path: 'Person.name.given', mustSupport: true }]);
    expect(Object.keys(r).filter((id) => id.startsWith('Person.alias'))).toEqual(['Person.alias']);
  });

  it('a choice with several types is not expanded', async () => {
    const r = await rows([{ path: 'Person.value[x]', mustSupport: true }]);
    expect(Object.keys(r).filter((id) => id.startsWith('Person.value'))).toEqual([
      'Person.value[x]',
    ]);
  });
});
