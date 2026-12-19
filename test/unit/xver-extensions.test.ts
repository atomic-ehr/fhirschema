import { describe, expect, it } from 'bun:test';
import {
  chainManagers,
  createMemoryManager,
  createXverResolver,
  xverTargetTypesOf,
} from '@atomic-ehr/fhir-canonical-manager';
import {
  createContext,
  crossVersionPackageOf,
  DEFAULT_CONFIG,
  type ValidateSettings,
  validate,
} from '../../src/index';
import { packageAvailable, packageDefinitions } from '../support/sd';

// Cross-version extensions (FHIR-83, DESIGN.md §5.18): their definitions come from a resolver
// in the chain of fcm (`createXverResolver` over the tables of `crossVersionPackage`), not
// from the validator. A url the tables do not know is an unknown extension (fs1101); an
// extension whose definition says modifier stands in `modifierExtension` and any other in
// `extension` (fs1108, as Java EXTENSION_EXT_MODIFIER_Y / _N).

describe('crossVersionPackage: the package of the tables', () => {
  it('the default is the package Java 7.0.10 loads', () => {
    expect(DEFAULT_CONFIG.crossVersionPackage).toBe('hl7.fhir.xver-extensions#0.1.0');
    expect(crossVersionPackageOf()).toBe('hl7.fhir.xver-extensions#0.1.0');
  });

  it("a caller's package replaces it; one not `name#version` is refused", () => {
    expect(crossVersionPackageOf({ crossVersionPackage: 'my.xver#1.0.0' })).toBe('my.xver#1.0.0');
    expect(() => crossVersionPackageOf({ crossVersionPackage: 'my.xver' })).toThrow();
  });
});

const R4 = packageAvailable('hl7.fhir.r4.core');
const X = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-';
// A few rows of xver-paths-5.0.json, as the package has them.
const TABLE = {
  'Patient.gender': { types: ['!code'] },
  'MedicationRequest.doNotPerform': { modifier: true, types: ['!boolean'] },
  'Patient.name': {},
};

let core: ReturnType<typeof createMemoryManager> | undefined;
async function run(data: Record<string, unknown>, settings: ValidateSettings = {}) {
  if (!core) {
    core = createMemoryManager({
      packages: [
        {
          name: 'hl7.fhir.r4.core',
          version: '4.0.1',
          resources: packageDefinitions('hl7.fhir.r4.core'),
        },
      ],
    });
    await core.init();
  }
  const base = core;
  const xver = createXverResolver({
    tables: { '5.0': TABLE },
    fhirVersion: '4.0.1',
    targetTypes: xverTargetTypesOf(base),
  });
  const fcm = chainManagers(base, xver);
  await fcm.init();
  const ctx = createContext({ fcm, settings: { errorOnUnknownExtension: true, ...settings } });
  const r = await validate(ctx, data);
  return {
    codes: r.issues
      .filter((i) => i.code.startsWith('fs1'))
      .map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`),
    errors: r.issues.filter((i) => i.severity === 'error').map((i) => i.code),
    notChecked: r.notChecked ?? [],
  };
}

describe.skipIf(!R4)('cross-version extensions through the fcm resolver', () => {
  it('an extension the tables know is checked by the definition built from them', async () => {
    const ok = await run({
      resourceType: 'Patient',
      extension: [{ url: `${X}Patient.gender`, valueCode: 'other' }],
    });
    expect(ok.errors).toEqual([]);
    const wrongType = await run({
      resourceType: 'Patient',
      extension: [{ url: `${X}Patient.gender`, valueString: 'other' }],
    });
    expect(wrongType.errors).toEqual(['fs801']);
  });

  it('a path the tables do not know, or with no change, is an unknown extension', async () => {
    const r = await run({
      resourceType: 'Patient',
      extension: [
        { url: `${X}Patient.nosuch`, valueString: 'a' },
        { url: `${X}Patient.name`, valueString: 'a' },
      ],
    });
    expect(r.codes).toEqual(['fs1101 error extension.0', 'fs1101 error extension.1']);
    expect(r.notChecked.some((n) => n.rule === 'extension')).toBe(false);
  });

  it('at a place its context does not allow it is a warning', async () => {
    const r = await run({
      resourceType: 'Basic',
      code: { text: 'x' },
      extension: [{ url: `${X}Patient.gender`, valueCode: 'other' }],
    });
    expect(r.codes).toEqual(['fs1103 warning extension.0']);
  });

  it('a modifier element stands in modifierExtension: in extension it is fs1108', async () => {
    const inExtension = await run({
      resourceType: 'MedicationRequest',
      status: 'active',
      intent: 'order',
      medicationCodeableConcept: { text: 'x' },
      subject: { reference: 'Patient/1' },
      extension: [{ url: `${X}MedicationRequest.doNotPerform`, valueBoolean: true }],
    });
    expect(inExtension.codes).toEqual(['fs1108 error extension.0']);
    const inModifier = await run({
      resourceType: 'MedicationRequest',
      status: 'active',
      intent: 'order',
      medicationCodeableConcept: { text: 'x' },
      subject: { reference: 'Patient/1' },
      modifierExtension: [{ url: `${X}MedicationRequest.doNotPerform`, valueBoolean: true }],
    });
    expect(inModifier.codes).toEqual([]);
  });

  it('an element that is not a modifier, in modifierExtension, is fs1108', async () => {
    const r = await run({
      resourceType: 'Patient',
      modifierExtension: [{ url: `${X}Patient.gender`, valueCode: 'other' }],
    });
    expect(r.codes).toEqual(['fs1108 error modifierExtension.0']);
  });
});
