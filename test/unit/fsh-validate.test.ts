import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createFshValidator, type FshValidator } from '../../src/fsh/index';
import { defaultPackagesFor } from '../../src/validator/config';

// The default packages of R4 (DEFAULT_CONFIG) are read from ~/.fhir/packages; a machine
// without them skips.
const offline = defaultPackagesFor('4.0.1').every((p) =>
  existsSync(join(homedir(), '.fhir', 'packages', p)),
);

const FSH = `
CodeSystem: MyColorCS
Id: my-color-cs
* #red "Red"
* #green "Green"

ValueSet: MyColorVS
Id: my-color-vs
* include codes from system MyColorCS

Extension: FavoriteColor
Id: favorite-color
* value[x] only code
* valueCode from MyColorVS (required)

Profile: MyPatient
Parent: Patient
Id: my-patient
* name 1..* MS
* name.family 1..1
* birthDate 1..1
* extension contains FavoriteColor named favColor 0..1

Profile: MyObs
Parent: Observation
Id: my-obs
* subject 1..1
* subject only Reference(MyPatient)

Instance: GoodPatient
InstanceOf: MyPatient
* name.family = "Smith"
* birthDate = "1980-01-01"
* extension[favColor].valueCode = #red

Instance: BadPatient
InstanceOf: MyPatient
Usage: #example
* name.given = "John"
* birthDate = "1990-02-30"
* extension[favColor].valueCode = #purple

Instance: GoodObs
InstanceOf: MyObs
* status = #final
* code = http://loinc.org#8302-2
* subject = Reference(GoodPatient)

Instance: ObsOfPlainPatient
InstanceOf: MyObs
Usage: #example
* status = #final
* code = http://loinc.org#8302-2
* subject = Reference(PlainPatient)

Instance: PlainPatient
InstanceOf: Patient
Usage: #example
* gender = #male
`;

const errors = (v: {
  result: { issues: { severity?: string; code: string; path: unknown[] }[] };
}) =>
  v.result.issues
    .filter((i) => (i.severity ?? 'error') === 'error')
    .map((i) => `${i.code} ${(i.path as (string | number)[]).join('.')}`)
    .sort();

describe.skipIf(!offline)('FSH validation', () => {
  let validator: FshValidator;
  beforeAll(async () => {
    validator = await createFshValidator({ cacheDir: join('.cache', 'fsh-test') });
  }, 120_000);

  test('valid instances of the profiles of the same FSH pass', async () => {
    const r = await validator.validate(FSH);
    const byId = Object.fromEntries(r.instances.map((i) => [i.id, i]));
    expect(byId['Patient/GoodPatient']?.result.valid).toBe(true);
    expect(byId['Observation/GoodObs']?.result.valid).toBe(true);
    expect(byId['Patient/PlainPatient']?.result.valid).toBe(true);
  });

  test('cardinality, format and a binding to a value set of the FSH', async () => {
    const r = await validator.validate(FSH);
    const bad = r.instances.find((i) => i.id === 'Patient/BadPatient');
    expect(bad && errors(bad)).toEqual([
      'fs107 birthDate',
      'fs301 name.0.family',
      'fs501 extension.0.valueCode',
    ]);
    expect(bad?.instanceOf).toBe('http://example.org/StructureDefinition/my-patient');
    expect(bad?.line).toBeGreaterThan(0);
    expect(r.valid).toBe(false);
  });

  test('a reference to another Instance is checked against the required profile', async () => {
    const r = await validator.validate(FSH);
    const obs = r.instances.find((i) => i.id === 'Observation/ObsOfPlainPatient');
    expect(obs && errors(obs)).toEqual(['fs1007 subject.reference']);
  });

  test('an error of the FSH itself is returned with the line', async () => {
    const r = await validator.validate('Profile: Orphan\nParent: NoSuchThing\n* status 1..1\n');
    expect(r.errors).toEqual([
      { message: 'Orphan: Parent NoSuchThing is not found', file: 'input.fsh', line: 1 },
    ]);
    expect(r.valid).toBe(false);
  });

  test('an Instance of an unknown type is not valid', async () => {
    const r = await validator.validate('Instance: Ghost\nInstanceOf: NoSuchType\n* name = "x"\n');
    expect(r.errors).toEqual([
      { message: 'InstanceOf NoSuchType is not found', file: 'input.fsh', line: 1 },
    ]);
    const ghost = r.instances.find((i) => i.name === 'Ghost');
    expect(ghost?.result.valid).toBe(false);
    expect(ghost && errors(ghost)).toEqual(['fs701 ']);
  });

  test('a dependency that is not there is an error, not a silent gap', async () => {
    await expect(
      createFshValidator({ dependencies: ['no.such.package#1.0.0'], cacheDir: false }),
    ).rejects.toThrow('no.such.package#1.0.0');
  });

  test('the next run sees only the new FSH', async () => {
    const r = await validator.validate([
      { path: 'a.fsh', content: 'Instance: Lonely\nInstanceOf: Patient\n* gender = #female\n' },
    ]);
    expect(r.valid).toBe(true);
    expect(r.instances.map((i) => i.id)).toEqual(['Patient/Lonely']);
    expect(r.structureDefinitions).toEqual([]);
  });

  test('the next run validates only what the change touches', async () => {
    const fresh = await createFshValidator({ cacheDir: join('.cache', 'fsh-test') });
    expect((await fresh.validate(FSH)).revalidated).toBe(5);
    expect((await fresh.validate(FSH)).revalidated).toBe(0);

    // One Instance changed: only it.
    const oneInstance = FSH.replace('* gender = #male', '* gender = #female');
    expect((await fresh.validate(oneInstance)).revalidated).toBe(1);

    // A profile changed: its two Observations, not the Patients.
    await fresh.validate(FSH);
    const profile = FSH.replace('Profile: MyObs\n', 'Profile: MyObs\n* issued 1..1\n');
    const r = await fresh.validate(profile);
    expect(r.revalidated).toBe(2);
    const once = await (
      await createFshValidator({ cacheDir: join('.cache', 'fsh-test') })
    ).validate(profile);
    expect(r.instances.map((i) => i.result)).toEqual(once.instances.map((i) => i.result));
  });

  // A profile only narrows its parent; what does not fit is an error of the FSH itself.
  test.each([
    ['* bogus 0..0', 'Patient', 'The element or path you referenced does not exist: bogus'],
    [
      '* active 0..*',
      'Patient',
      'Cannot constrain cardinality to 0..*, as it does not fit within the original 0..1 cardinality.',
    ],
    ['* name 2..1', 'Patient', 'The min must be <= max, but min 2 is > max 1.'],
    [
      '* status 0..0',
      'Observation',
      'Cannot constrain cardinality to 0..0, as it does not fit within the original 1..1 cardinality.',
    ],
    [
      '* name 1..1\n* name 0..*',
      'Patient',
      'Cannot constrain cardinality to 0..*, as it does not fit within the original 1..1 cardinality.',
    ],
    [
      '* active only UnknownType',
      'Patient',
      'No definition for the type "UnknownType" could be found.',
    ],
    [
      '* active only string',
      'Patient',
      'The type "string" does not match any of the allowed types: boolean',
    ],
    [
      '* subject only Reference(NoSuchProfile)',
      'Observation',
      'No definition for the type "NoSuchProfile" could be found.',
    ],
  ])('profile rule %s on %s is an error', async (rules, parent, message) => {
    const r = await validator.validate(`Profile: P\nParent: ${parent}\n${rules}\n`);
    expect(r.errors.map((e) => e.message)).toEqual([message]);
    expect(r.valid).toBe(false);
  });

  test('a reference target the parent does not allow is an error', async () => {
    const r = await validator.validate(
      'Profile: P\nParent: Observation\n* subject only Reference(Medication)\n',
    );
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringContaining('The type "Reference(Medication)" does not match'),
    ]);
  });

  // A second `only` fits what the first one left, not what the parent allowed.
  test.each([
    [
      '* value[x] only string\n* value[x] only boolean',
      [
        'The type "boolean" does not match any of the allowed types: string',
        // value[x] is left string only: the Instance cannot set valueBoolean (as SUSHI).
        'The element or path you referenced does not exist: valueBoolean',
      ],
    ],
    [
      '* subject only Reference(Patient)\n* subject only Reference(Device)',
      [
        'The type "Reference(Device)" does not match any of the allowed types: Reference (http://hl7.org/fhir/StructureDefinition/Patient)',
      ],
    ],
  ])('%s is an error', async (rules, messages) => {
    const r = await validator.validate(
      `Profile: P\nParent: Observation\n${rules}\n\nInstance: I\nInstanceOf: P\n* status = #final\n* code.text = "abc"\n* valueBoolean = true\n`,
    );
    expect(r.errors.map((e) => e.message)).toEqual(messages);
    expect(r.valid).toBe(false);
  });

  // Reference(Any) takes resources only: a data type is not a Resource.
  test.each(['HumanName', 'string'])('focus only Reference(%s) is an error', async (t) => {
    const r = await validator.validate(
      `Profile: P\nParent: Observation\n* focus only Reference(${t})\n`,
    );
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringContaining(`The type "Reference(${t})" does not match`),
    ]);
  });

  // On a choice the targets live on the variant: `medication[x]` is `medicationReference`.
  test.each([
    [
      'Profile: P\nParent: MedicationRequest\n* medication[x] only Reference(Patient)\n',
      'Reference(Patient)',
    ],
    [
      'Profile: P\nParent: MedicationRequest\n* medication[x] only Reference(HumanName)\n',
      'Reference(HumanName)',
    ],
    [
      'Extension: E\n* value[x] only Reference(Patient)\n* value[x] only Reference(Device)\n',
      'Reference(Device)',
    ],
    [
      'Profile: P\nParent: Questionnaire\n* item.answerValueSet only Canonical(ValueSet)\n' +
        '* item.answerValueSet only Canonical(CodeSystem)\n',
      'canonical(CodeSystem)',
    ],
    [
      'Extension: E\n* value[x] only Canonical(ValueSet)\n* value[x] only Canonical(CodeSystem)\n',
      'canonical(CodeSystem)',
    ],
  ])('a target outside a choice variant: %s', async (fsh, type) => {
    const r = await validator.validate(fsh);
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringContaining(`The type "${type}" does not match`),
    ]);
  });

  test('narrowing the targets of a choice variant is not an error', async () => {
    const r = await validator.validate(
      'Profile: P\nParent: MedicationRequest\n* medication[x] only Reference(Medication)\n\n' +
        'Extension: E\n* value[x] only Reference(Patient or Device)\n* value[x] only Reference(Patient)\n',
    );
    expect(r.errors).toEqual([]);
    const ext = r.structureDefinitions.find((s) => s.name === 'E') as unknown as {
      differential: { element: { id: string; type?: unknown }[] };
    };
    const value = ext.differential.element.find((e) => e.id === 'Extension.value[x]');
    expect(value?.type).toEqual([
      { code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'] },
    ]);
  });

  test('rules that narrow are not errors', async () => {
    const r = await validator.validate(
      'Profile: P\nParent: Observation\n* status 1..1\n* category 0..0\n* subject 1..1\n' +
        '* subject only Reference(Patient or Group)\n* subject only Reference(Patient)\n' +
        '* value[x] only Quantity or string\n* value[x] only string\n' +
        '* focus only Reference(Patient or Device)\n',
    );
    expect(r.errors).toEqual([]);
  });
});
