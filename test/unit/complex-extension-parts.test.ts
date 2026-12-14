import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A complex extension names its parts as slices of `Extension.extension`, and says of each
// part what it holds: `value[x]` of one type, required, and no extensions of its own.
//
// The shape is that of `patient-sexParameterForClinicalUse` (hl7.fhir.uv.extensions.r4).
// The published `Patient-example` of US Core 8.0.0-ballot breaks it: its `supportingInfo`
// part carries the R5 type CodeableReference the cross-version way — as nested extensions
// `_datatype` / `concept` / `reference` — where the definition wants a value and forbids
// extensions. That is the one resource with an error left among the 583 published examples
// the validator is measured on, and the Java validator reports the same two errors.

const URL = 'http://example.org/StructureDefinition/sex-parameter';
const part = (name: string, type: unknown[], more: Record<string, unknown> = {}) => [
  {
    id: `Extension.extension:${name}`,
    path: 'Extension.extension',
    sliceName: name,
    type: [{ code: 'Extension' }],
    ...more,
  },
  { id: `Extension.extension:${name}.extension`, path: 'Extension.extension.extension', max: '0' },
  {
    id: `Extension.extension:${name}.url`,
    path: 'Extension.extension.url',
    type: [{ code: 'uri' }],
    fixedUri: name,
  },
  {
    id: `Extension.extension:${name}.value[x]`,
    path: 'Extension.extension.value[x]',
    min: 1,
    type,
  },
];
const definition = (): FHIRSchema =>
  translate({
    resourceType: 'StructureDefinition',
    url: URL,
    name: 'SexParameter',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Extension',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Extension', path: 'Extension' },
        ...part('value', [{ code: 'CodeableConcept' }], { min: 1, max: '1' }),
        ...part('comment', [{ code: 'string' }], { min: 0, max: '1' }),
        ...part('supportingInfo', [{ code: 'CodeableConcept' }, { code: 'Reference' }], { min: 0 }),
        { id: 'Extension.url', path: 'Extension.url', fixedUri: URL },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', max: '0' },
      ],
    },
  } as unknown as StructureDefinition);

const R4 = 'hl7.fhir.r4.core';
const available = packageFixturesAvailable(R4);

describe.skipIf(!available)('parts of a complex extension', () => {
  const map = available ? buildResolverMap([...loadPackageFixtures(R4), definition()]) : new Map();
  const value = { url: 'value', valueCodeableConcept: { text: 'Unknown' } };
  const errors = async (...parts: unknown[]) => {
    const data = { resourceType: 'Patient', extension: [{ url: URL, extension: parts }] };
    const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [], data);
    return result.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}`);
  };

  it('a part with the value it is defined to hold passes', async () => {
    expect(await errors(value)).toEqual([]);
    expect(
      await errors(
        value,
        { url: 'supportingInfo', valueReference: { display: 'a document' } },
        { url: 'comment', valueString: 'so' },
      ),
    ).toEqual([]);
    expect(
      await errors(value, { url: 'supportingInfo', valueCodeableConcept: { text: 'a document' } }),
    ).toEqual([]);
  });

  it('a part that carries nested extensions instead of a value: both rules are reported', async () => {
    // As published in Patient-example of US Core 8.0.0-ballot.
    const crossVersion = {
      url: 'supportingInfo',
      extension: [
        { url: '_datatype', valueString: 'CodeableReference' },
        { url: 'concept', valueCodeableConcept: { text: 'Some Document' } },
        { url: 'reference', valueReference: { display: 'some DocumentReference' } },
      ],
    };
    expect(await errors(value, crossVersion)).toEqual([
      'fs301 extension.0.extension.1.value',
      'fs207 extension.0.extension.1.extension',
    ]);
  });

  it('a part with a value of a type it does not allow', async () => {
    expect(await errors(value, { url: 'supportingInfo', valueString: 'a document' })).toEqual([
      'fs801 extension.0.extension.1.valueString',
    ]);
    expect(await errors(value, { url: 'comment', valueBoolean: true })).toEqual([
      'fs801 extension.0.extension.1.valueBoolean',
    ]);
  });

  it('the required part is missing; a part that may come once comes twice', async () => {
    expect(await errors({ url: 'comment', valueString: 'so' })).toEqual([
      'fs902 extension.0.extension',
    ]);
    expect(
      await errors(
        value,
        { url: 'comment', valueString: 'a' },
        { url: 'comment', valueString: 'b' },
      ),
    ).toEqual(['fs902 extension.0.extension']);
  });

  it('a value on the extension itself, which holds parts only', async () => {
    const data = {
      resourceType: 'Patient',
      extension: [{ url: URL, extension: [value], valueString: 'x' }],
    };
    const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [], data);
    expect(
      result.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code} ${i.path.join('.')}`),
    ).toEqual(['fs601 extension.0', 'fs801 extension.0.valueString']); // ext-1 and the type
  });
});
