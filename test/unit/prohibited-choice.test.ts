import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import type {
  FHIRSchema,
  StructureDefinition,
  StructureDefinitionElement,
} from '../../src/converter/types';
import { fromSchemas, validate } from '../../src/validator/index';

// A complex extension prohibits its own value: `Extension.value[x]` with max=0 and no
// type list. translate() used to drop the row, so the schema allowed any value[x].
// It is now a choice declaration that allows no variant: `value: { choices: [] }`.

function extension(elements: Partial<StructureDefinitionElement>[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/complex',
    name: 'complex',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Extension',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
    derivation: 'constraint',
    differential: { element: [{ path: 'Extension' }, ...elements] as StructureDefinitionElement[] },
  } as StructureDefinition;
}

const source = extension([
  { path: 'Extension.url', fixedUri: 'http://example.org/StructureDefinition/complex' },
  { path: 'Extension.value[x]', min: 0, max: '0' },
]);

describe('translate: prohibited value[x] without a type list', () => {
  it('becomes a choice declaration with no allowed variant', () => {
    const schema = translate(source);
    expect(schema.elements?.value.choices).toEqual([]);
    expect(Object.keys(schema.elements?.value ?? {}).sort()).toEqual(['choices', 'index']);
    expect(schema.excluded).toBeUndefined();
  });

  it('comes back as a value[x] row with max 0', () => {
    const rows = toStructureDefinition(translate(source)).differential?.element ?? [];
    const row = rows.find((e) => e.path === 'Extension.value[x]');
    expect(row?.max).toBe('0');
    expect(rows.some((e) => e.path === 'Extension.value')).toBe(false);
    expect(translate(toStructureDefinition(translate(source))).elements?.value.choices).toEqual([]);
  });
});

describe('translate -> validate: a value where the profile prohibits value[x]', () => {
  const base: FHIRSchema = {
    url: 'http://hl7.org/fhir/StructureDefinition/Extension',
    name: 'Extension',
    type: 'Extension',
    kind: 'complex-type',
    class: 'complex-type',
    elements: {
      url: { type: 'uri' },
      value: { choices: ['valueString', 'valueCode'] },
      valueString: { type: 'string', choiceOf: 'value' },
      valueCode: { type: 'code', choiceOf: 'value' },
    },
  };
  const ctx = {
    resolve: fromSchemas((ref: string) =>
      ref === base.url || ref === base.name ? base : undefined,
    ),
  };
  const codes = async (data: unknown): Promise<string[]> => {
    const result = await validate(ctx, [translate(source)], data, { fhirpath: false });
    return result.issues.map((issue) => `${issue.code}@${issue.path.join('.')}`);
  };
  const url = 'http://example.org/StructureDefinition/complex';

  it('no value is valid', async () => {
    expect(await codes({ url })).toEqual([]);
  });

  it('a value is reported', async () => {
    expect(await codes({ url, valueString: 'x' })).toEqual(['fs801@valueString']);
  });
});
