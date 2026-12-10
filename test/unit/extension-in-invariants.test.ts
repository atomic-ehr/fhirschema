import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { DEFAULT_CONFIG, type ValidateSettings, validate } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// Invariants that look at `extension`. Until engine 0.2.1 the name `extension` on a
// complex value answered nothing (only the extensions of a primitive were found), so
// such an invariant failed — or could not fail — whatever the data said.
//
// `ext-1` itself (`extension.exists() != value.exists()`) stays off by default
// (docs/validator-config.md); the last block turns it on to show what it does.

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
  const ctx = { resolve: (ref: string) => map.get(ref), ...(settings ? { settings } : {}) };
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

describe.skipIf(!R4)('ext-1, when it is turned on', () => {
  const core = R4 ? loadPackageFixtures('hl7.fhir.r4.core') : [];
  // The default skip list without `ext-1`.
  const WITH_EXT_1: ValidateSettings = {
    skip: DEFAULT_CONFIG.skip.map((entry) =>
      Array.isArray(entry.key) ? { ...entry, key: entry.key.filter((k) => k !== 'ext-1') } : entry,
    ),
  };
  const X = 'http://example.org/x';
  const part = { url: 'part', valueString: 'x' };
  const ext1 = (extension: unknown) =>
    byKey(core, { resourceType: 'Patient', extension: [extension] }, 'ext-1', WITH_EXT_1);
  const ERROR = ['fs601 error extension.0'];

  it('is off by default: an extension with nothing in it passes', async () => {
    expect(DEFAULT_CONFIG.skip[0]?.key).toContain('ext-1');
    // (Not through `ext1`: an `undefined` argument would take its default settings.)
    const data = { resourceType: 'Patient', extension: [{ url: X }] };
    expect(await byKey(core, data, 'ext-1')).toEqual([]);
  });

  // The same answers as the Java validator (run): no value and no parts, or both.
  it('an extension needs a value or parts, not both', async () => {
    expect(await ext1({ url: X, valueString: 'a' })).toEqual([]);
    expect(await ext1({ url: X, valueBoolean: false })).toEqual([]);
    expect(await ext1({ url: X, valueCoding: { code: 'a' } })).toEqual([]);
    expect(await ext1({ url: X, extension: [part] })).toEqual([]);
    expect(await ext1({ url: X })).toEqual(ERROR);
    expect(await ext1({ url: X, valueString: 'a', extension: [part] })).toEqual(ERROR);
  });

  it('a part of a complex extension is checked too', async () => {
    expect(await ext1({ url: X, extension: [{ url: 'part' }] })).toEqual([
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
        WITH_EXT_1,
      );
    expect(await onBirthDate(DAR)).toEqual([]);
    expect(await onBirthDate({ url: X })).toEqual(['fs601 error _birthDate.extension.0']);
  });

  // Why it is not on by default. A value that is only an extension of its own
  // (`_valueString`, no `valueString`) is a value; the Java validator accepts it. The
  // engine answers `value.exists()` with false there (`valueString.exists()` is true), so
  // ext-1 fails. When the engine sees it, this turns into `[]` and ext-1 can go on.
  it('cannot be on by default yet: a value given only as `_value[x]` fails it', async () => {
    expect(await ext1({ url: X, _valueString: { extension: [DAR] } })).toEqual(ERROR);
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
      { resolve: (ref) => map.get(ref) },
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
