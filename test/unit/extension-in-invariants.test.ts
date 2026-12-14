import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { DEFAULT_CONFIG, type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// Invariants that look at `extension`. Until engine 0.2.1 the name `extension` on a
// complex value answered nothing (only the extensions of a primitive were found), so
// such an invariant failed — or could not fail — whatever the data said.
//
// `ext-1` itself (`extension.exists() != value.exists()`) is evaluated by default since
// engine 0.2.2, which sees a value given only as `_value[x]` (docs/validator-config.md).

const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const DAR = { url: `${CORE}data-absent-reason`, valueCode: 'unknown' };
const mg = (value: number) => ({
  value,
  unit: 'mg',
  system: 'http://unitsofmeasure.org',
  code: 'mg',
});

const byKey = async (
  schemas: FHIRSchema[],
  data: unknown,
  key: string,
  settings?: ValidateSettings,
) => {
  const map = buildResolverMap(schemas);
  const ctx = {
    resolve: fromSchemas((ref: string) => map.get(ref)),
    ...(settings ? { settings } : {}),
  };
  const result = await validate(ctx, [], data);
  return result.issues
    .filter((i) => i.rule?.rule === 'constraint' && i.rule.key === key)
    .map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);
};

const R4 = packageFixturesAvailable('hl7.fhir.r4.core');

describe.skipIf(!R4)('rat-1 (R4): a Ratio that holds only an extension', () => {
  const core = R4 ? loadPackageFixtures('hl7.fhir.r4.core') : [];
  const observation = (valueRatio: unknown) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'x' },
    valueRatio,
  });
  const rat = (valueRatio: unknown) => byKey(core, observation(valueRatio), 'rat-1');

  // (numerator.exists() and denominator.exists()) or
  // (numerator.empty() and denominator.empty() and extension.exists())
  it('passes with an extension alone, and with both parts', async () => {
    expect(await rat({ extension: [DAR] })).toEqual([]);
    expect(await rat({ numerator: mg(1), denominator: mg(2) })).toEqual([]);
  });

  it('one part is an error, with or without an extension', async () => {
    expect(await rat({ numerator: mg(1) })).toEqual(['fs601 error valueRatio']);
    expect(await rat({ numerator: mg(1), extension: [DAR] })).toEqual(['fs601 error valueRatio']);
  });
});

const US_CORE_8 = R4 && packageFixturesAvailable('hl7.fhir.us.core@8.0.0');

describe.skipIf(!US_CORE_8)('us-core-6 (US Core 8.0.0): a name or a data-absent-reason', () => {
  const all = US_CORE_8
    ? [...loadPackageFixtures('hl7.fhir.r4.core'), ...loadPackageFixtures('hl7.fhir.us.core@8.0.0')]
    : [];
  const patient = (name: unknown) => ({
    resourceType: 'Patient',
    meta: { profile: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient'] },
    identifier: [{ system: 'http://example.org/mrn', value: '1' }],
    name: [name],
  });
  const usCore6 = (name: unknown) => byKey(all, patient(name), 'us-core-6');

  // On Patient.name: (family.exists() or given.exists()) xor
  // extension.where(url = '…/data-absent-reason').exists()
  it('a name with only a data-absent-reason passes', async () => {
    expect(await usCore6({ extension: [DAR] })).toEqual([]);
    expect(await usCore6({ family: 'Shaw' })).toEqual([]);
  });

  it('neither, or both, is an error', async () => {
    expect(await usCore6({ text: 'Shaw' })).toEqual(['fs601 error name.0']);
    expect(await usCore6({ family: 'Shaw', extension: [DAR] })).toEqual(['fs601 error name.0']);
  });
});

// Every answer below is the answer of the Java validator too (run on the same sixteen
// resources, validator_cli 7.0.10, -version 4.0).
describe.skipIf(!R4)('ext-1: on by default', () => {
  const core = R4 ? loadPackageFixtures('hl7.fhir.r4.core') : [];
  const X = 'http://example.org/x';
  const part = { url: 'part', valueString: 'x' };
  const patient = (data: Record<string, unknown>, settings?: ValidateSettings) =>
    byKey(core, { resourceType: 'Patient', ...data }, 'ext-1', settings);
  const ext1 = (extension: unknown) => patient({ extension: [extension] });
  const ERROR = ['fs601 error extension.0'];

  it('is not in the default skip list', () => {
    expect(DEFAULT_CONFIG.skip.flatMap((entry) => entry.key ?? [])).not.toContain('ext-1');
  });

  it('an extension needs a value or parts, not both', async () => {
    expect(await ext1({ url: X, valueString: 'a' })).toEqual([]);
    expect(await ext1({ url: X, valueBoolean: false })).toEqual([]);
    expect(await ext1({ url: X, valueInteger: 0 })).toEqual([]);
    expect(await ext1({ url: X, valueCoding: { code: 'a' } })).toEqual([]);
    expect(await ext1({ url: X, extension: [part] })).toEqual([]);
    expect(await ext1({ url: X })).toEqual(ERROR);
    expect(await ext1({ url: X, valueString: 'a', extension: [part] })).toEqual(ERROR);
  });

  it('a value given only as `_value[x]` is a value', async () => {
    expect(await ext1({ url: X, _valueString: { extension: [DAR] } })).toEqual([]);
    expect(await ext1({ url: X, _valueString: { id: 'a1' } })).toEqual([]);
    expect(await ext1({ url: X, valueString: 'a', _valueString: { extension: [DAR] } })).toEqual(
      [],
    );
    // …so with parts next to it, it is "both".
    expect(await ext1({ url: X, _valueString: { extension: [DAR] }, extension: [part] })).toEqual(
      ERROR,
    );
  });

  it('wherever an extension is: a modifier, a datatype, a contained resource', async () => {
    expect(await patient({ modifierExtension: [{ url: X }] })).toEqual([
      'fs601 error modifierExtension.0',
    ]);
    expect(await patient({ name: [{ family: 'A', extension: [{ url: X }] }] })).toEqual([
      'fs601 error name.0.extension.0',
    ]);
    const contained = {
      resourceType: 'Organization',
      id: 'o1',
      name: 'N',
      extension: [{ url: X }],
    };
    expect(
      await patient({ contained: [contained], managingOrganization: { reference: '#o1' } }),
    ).toEqual(['fs601 error contained.0.extension.0']);
  });

  it('can be switched off like any rule', async () => {
    const settings = { skip: [...DEFAULT_CONFIG.skip, { rule: 'constraint', key: 'ext-1' }] };
    expect(await patient({ extension: [{ url: X }] }, settings as ValidateSettings)).toEqual([]);
  });

  it('a part of a complex extension is checked too', async () => {
    expect(await ext1({ url: X, extension: [{ url: 'part' }] })).toEqual([
      'fs601 error extension.0.extension.0',
    ]);
    const both = { url: 'part', valueString: 'a', extension: [part] };
    expect(await ext1({ url: X, extension: [both] })).toEqual([
      'fs601 error extension.0.extension.0',
    ]);
  });

  it('an extension of a primitive element', async () => {
    const onBirthDate = (extension: unknown) =>
      byKey(
        core,
        {
          resourceType: 'Patient',
          birthDate: '2020-01-01',
          _birthDate: { extension: [extension] },
        },
        'ext-1',
      );
    expect(await onBirthDate(DAR)).toEqual([]);
    expect(await onBirthDate({ url: X })).toEqual(['fs601 error _birthDate.extension.0']);
  });
});

describe.skipIf(!R4)('test helper: a type name is the type', () => {
  // R4 has an extension NAMED `FamilyMemberHistory` (DiagnosticReport-geneticsFamilyMemberHistory).
  // The resolver map of the tests answered the type name with it, and every
  // FamilyMemberHistory was validated as an Extension.
  it('`FamilyMemberHistory` is the resource, not the extension of that name', async () => {
    const core = loadPackageFixtures('hl7.fhir.r4.core');
    const map = buildResolverMap(core);
    expect(map.get('FamilyMemberHistory')?.url).toBe(`${CORE}FamilyMemberHistory`);
    expect(core.filter((s) => s.name === 'FamilyMemberHistory').length).toBe(2);
    const result = await validate(
      { resolve: fromSchemas((ref) => map.get(ref)) },
      [],
      {
        resourceType: 'FamilyMemberHistory',
        status: 'completed',
        patient: { reference: 'Patient/1' },
        relationship: { text: 'father' },
      },
      { fhirpath: false },
    );
    expect(result.issues).toEqual([]);
  });
});
