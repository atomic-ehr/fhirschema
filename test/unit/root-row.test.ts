import { describe, expect, it } from 'bun:test';
import { generateSnapshot } from '../../src/converter/snapshot';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';
import { mergeFHIRSchemaChain, toStructureDefinition, translate } from '../../src/index';

// The root row of a definition (`Patient`, `Extension`) describes the type itself. Its
// cardinality bounds every use of the type, so the schema stores it by that meaning:
// `repeats` (max) and `mandatory` (min), and only when the row states it.
// docs/converter-status.md §18.

const EXTENSION = 'http://hl7.org/fhir/StructureDefinition/Extension';

const definition = (
  rootRow: Partial<StructureDefinitionElement>,
  more: Partial<StructureDefinition> = {},
): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://test/ext/tag',
    name: 'Tag',
    status: 'active',
    kind: 'complex-type',
    type: 'Extension',
    derivation: 'constraint',
    baseDefinition: EXTENSION,
    differential: {
      element: [
        { path: 'Extension', ...rootRow },
        { path: 'Extension.url', fixedUri: 'http://test/ext/tag' },
      ],
    },
    ...more,
  }) as StructureDefinition;

const top = (rootRow: Partial<StructureDefinitionElement>) => {
  const { repeats, mandatory } = translate(definition(rootRow));
  return { repeats, mandatory };
};
const rootBack = (rootRow: Partial<StructureDefinitionElement>, more = {}) => {
  const { path: _path, ...fields } = toStructureDefinition(translate(definition(rootRow, more)))
    .differential?.element[0] as StructureDefinitionElement;
  return fields;
};

describe('root row: the cardinality is stored by its meaning', () => {
  it('max 1 — the type may be used once: repeats false', () => {
    expect(top({ min: 0, max: '1' })).toEqual({ repeats: false, mandatory: false });
  });

  it('max * — it may repeat: repeats true', () => {
    expect(top({ min: 0, max: '*' })).toEqual({ repeats: true, mandatory: false });
  });

  it('min 1 — where it is used it must be present: mandatory true', () => {
    expect(top({ min: 1, max: '1' })).toEqual({ repeats: false, mandatory: true });
    expect(top({ min: 1, max: '*' })).toEqual({ repeats: true, mandatory: true });
  });

  it('a bound the row does not state is not in the schema', () => {
    expect(top({})).toEqual({ repeats: undefined, mandatory: undefined });
    expect(top({ min: 0 })).toEqual({ repeats: undefined, mandatory: false });
    expect(top({ max: '1' })).toEqual({ repeats: false, mandatory: undefined });
  });

  it('no root row at all: nothing', () => {
    const noRoot = definition({});
    noRoot.differential?.element.shift();
    const { repeats, mandatory } = translate(noRoot);
    expect({ repeats, mandatory }).toEqual({ repeats: undefined, mandatory: undefined });
  });
});

describe('root row: the other fields are at the top of the schema', () => {
  it('isModifier with its reason, mustSupport', () => {
    const schema = translate(
      definition({ isModifier: true, isModifierReason: 'It negates.', mustSupport: false }),
    );
    expect(schema).toMatchObject({
      isModifier: true,
      isModifierReason: 'It negates.',
      mustSupport: false,
    });
  });

  it('a binding (Age binds its units on the root row)', () => {
    const binding = { strength: 'extensible', valueSet: 'http://test/vs/age-units' };
    expect(translate(definition({ binding })).binding).toEqual(binding);
    expect(rootBack({ binding }).binding).toEqual(binding);
  });
});

describe('root row: SD -> schema -> SD', () => {
  for (const row of [
    { min: 0, max: '1' },
    { min: 0, max: '*' },
    { min: 1, max: '1' },
    { min: 1, max: '*' },
    { min: 0 },
    { max: '1' },
    {},
    { min: 0, max: '*', isModifier: false, mustSupport: false },
    { min: 0, max: '1', isModifier: true, isModifierReason: 'It negates.' },
  ]) {
    it(`a profile gets back what it stated: ${JSON.stringify(row)}`, () => {
      expect(rootBack(row)).toEqual(row);
    });
  }

  it('a base definition states both bounds: what was not said is 0..*', () => {
    expect(rootBack({}, { derivation: 'specialization' })).toEqual({ min: 0, max: '*' });
    expect(rootBack({ max: '1' }, { derivation: 'specialization' })).toEqual({ min: 0, max: '1' });
  });
});

describe('root row: inheritance along the base chain', () => {
  const base = translate(
    definition(
      { min: 0, max: '*' },
      { url: EXTENSION, name: 'Extension', derivation: 'specialization' },
    ),
  );

  it('what a profile does not state it takes from its base', () => {
    const merged = mergeFHIRSchemaChain([base, translate(definition({}))]);
    expect(merged).toMatchObject({ repeats: true, mandatory: false });
  });

  it('what it states wins', () => {
    const merged = mergeFHIRSchemaChain([base, translate(definition({ min: 1, max: '1' }))]);
    expect(merged).toMatchObject({ repeats: false, mandatory: true });
  });

  it('the generated snapshot has the inherited cardinality on its root row', async () => {
    const baseDefinition = definition(
      { min: 0, max: '*' },
      {
        url: EXTENSION,
        name: 'Extension',
        derivation: 'specialization',
        baseDefinition: undefined,
      },
    );
    const rootOf = async (row: Partial<StructureDefinitionElement>) => {
      const generated = await generateSnapshot(definition(row), {
        resolver: { [EXTENSION]: baseDefinition },
      });
      const first = generated.snapshot?.element[0];
      return `${first?.min}..${first?.max}`;
    };
    expect(await rootOf({})).toBe('0..*');
    expect(await rootOf({ max: '1' })).toBe('0..1');
    expect(await rootOf({ min: 1, max: '1' })).toBe('1..1');
  });

  it('mode all: the root row of a snapshot states isModifier, false unless said', async () => {
    const baseDefinition = definition(
      { min: 0, max: '*' },
      {
        url: EXTENSION,
        name: 'Extension',
        derivation: 'specialization',
        baseDefinition: undefined,
      },
    );
    const rootOf = async (row: Partial<StructureDefinitionElement>, mode: 'minimal' | 'all') =>
      (await generateSnapshot(definition(row), { resolver: { [EXTENSION]: baseDefinition }, mode }))
        .snapshot?.element[0]?.isModifier;
    expect(await rootOf({}, 'all')).toBe(false);
    expect(await rootOf({ isModifier: true }, 'all')).toBe(true);
    expect(await rootOf({}, 'minimal')).toBeUndefined();
  });
});
