import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { resolveDeferred, type ValidateSettings, validate, fromSchemas } from '../../src/index';

// A slot that holds a resource (`Bundle.entry.resource`), sliced by `type` or by `profile`:
//   - a slice may name several types — an item belongs to it when it is one of them;
//   - by `profile`, an item belongs to the slice when it conforms to the profile the
//     slice names: a validation of its own, whose findings are not reported.
// DESIGN.md §10.1.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const T = 'http://test/';
const P = `${T}P`;

const TYPES = ['Patient', 'Practitioner', 'PractitionerRole', 'Observation'];
const registry = (entry: unknown, more: unknown[] = []): Record<string, FHIRSchema> => {
  const list = [
    {
      url: `${T}Box`,
      name: 'Box',
      type: 'Box',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        meta: { elements: { profile: { type: 'canonical', array: true } } },
        entry: { array: true, elements: { resource: { type: 'Resource' } } },
      },
    },
    { url: P, name: 'P', type: 'Box', kind: 'resource', base: `${T}Box`, ...(entry as object) },
    { url: `${H}Resource`, name: 'Resource', type: 'Resource', kind: 'resource', abstract: true },
    ...TYPES.map((name) => ({
      url: `${H}${name}`,
      name,
      type: name,
      kind: 'resource',
      base: `${H}Resource`,
      derivation: 'specialization',
      elements: {
        resourceType: { type: 'code' },
        id: { type: 'string' },
        active: { type: 'boolean' },
        note: { type: 'string' },
      },
    })),
    // `Active<Type>`: the resource has to state `active`.
    ...TYPES.map((name) => ({
      url: `${T}Active${name}`,
      name: `Active${name}`,
      type: name,
      kind: 'resource',
      base: `${H}${name}`,
      derivation: 'constraint',
      required: ['active'],
    })),
    {
      url: `${T}NotedPatient`,
      name: 'NotedPatient',
      type: 'Patient',
      kind: 'resource',
      base: `${H}Patient`,
      derivation: 'constraint',
      required: ['note'],
    },
    ...['code', 'string', 'canonical', 'boolean'].map((name) => ({
      url: `${H}${name}`,
      name,
      type: name,
      kind: 'primitive-type',
    })),
    ...more,
  ] as unknown as FHIRSchema[];
  const out: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    out[schema.url as string] = schema;
    if (schema.derivation !== 'constraint') out[schema.name as string] = schema;
  }
  return out;
};

async function run(
  profile: unknown,
  entry: unknown[],
  settings?: ValidateSettings,
  more: unknown[] = [],
) {
  const schemas = registry(profile, more);
  const result = await validate(
    { resolve: fromSchemas((ref) => schemas[ref]), ...(settings ? { settings } : {}) },
    [],
    { resourceType: 'Box', meta: { profile: [P] }, entry },
    { fhirpath: false },
  );
  return {
    issues: result.issues.map((i) =>
      `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''} ${i.got === undefined ? '' : `got ${JSON.stringify(i.got)}`}`
        .replace(/\s+/g, ' ')
        .trim(),
    ),
    notChecked: (result.notChecked ?? [])
      .filter((n) => n.rule === 'slicing')
      .map((n) => `${n.path ?? ''} ${n.key ?? ''}`),
  };
}

const sliced = (by: 'type' | 'profile', slices: Record<string, unknown>, rules = 'open') => ({
  elements: {
    entry: { slicing: { discriminator: [{ type: by, path: 'resource' }], rules, slices } },
  },
});
// A slice whose `resource` is of one type, or — as the converter writes several types —
// a choice with one variant per type.
const of = (types: Array<string | [string, ...string[]]>, more: Record<string, unknown> = {}) => {
  const el = (t: string | [string, ...string[]]) =>
    typeof t === 'string'
      ? { type: t }
      : { type: t[0], profiles: t.slice(1).map((schema) => ({ schema })) };
  const typeOf = (t: string | [string, ...string[]]) => (typeof t === 'string' ? t : t[0]);
  if (types.length === 1) {
    return { match: {}, schema: { elements: { resource: el(types[0] as string) } }, ...more };
  }
  const elements: Record<string, unknown> = {
    resource: { choices: types.map((t) => `resource${typeOf(t)}`) },
  };
  for (const t of types) elements[`resource${typeOf(t)}`] = { ...el(t), choiceOf: 'resource' };
  return { match: {}, schema: { elements }, ...more };
};
const res = (resourceType: string, more: Record<string, unknown> = {}) => ({
  resource: { resourceType, id: '1', ...more },
});

describe('sliced by type: a slice that names several types', () => {
  const profile = sliced('type', {
    patient: of(['Patient'], { min: 1, max: 1 }),
    carers: of(['Practitioner', 'PractitionerRole'], { min: 1, max: 1 }),
  });

  it('an item of either type belongs to the slice', async () => {
    const r = await run(profile, [res('Patient'), res('PractitionerRole')]);
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('its maximum counts the items of all its types together', async () => {
    const r = await run(profile, [res('Patient'), res('Practitioner'), res('PractitionerRole')]);
    expect(r.issues).toEqual(['fs902 entry carers got 2']);
  });

  it('its minimum is missed when no item has one of its types', async () => {
    const r = await run(profile, [res('Patient'), res('Observation')]);
    expect(r.issues).toEqual(['fs902 entry carers got 0']);
  });

  it('closed slicing rejects a resource of a type no slice names', async () => {
    const closed = sliced('type', { carers: of(['Practitioner', 'PractitionerRole']) }, 'closed');
    const r = await run(closed, [res('PractitionerRole'), res('Observation')]);
    expect(r.issues).toEqual(['fs901 entry.1']);
  });

  it('a slice that names the abstract `Resource` tells nothing apart: it is not checked', async () => {
    const anything = sliced('type', {
      patient: of(['Patient'], { max: 1 }),
      anything: of(['Resource'], { max: 1 }),
    });
    const r = await run(anything, [res('Patient'), res('Observation'), res('Practitioner')]);
    expect(r).toEqual({ issues: [], notChecked: ['entry anything'] });
  });

  it('a type named by two slices tells neither apart: both are left unchecked', async () => {
    const overlap = sliced('type', {
      patient: of(['Patient'], { min: 1 }),
      carers: of(['Practitioner', 'PractitionerRole'], { min: 1 }),
      roles: of(['PractitionerRole'], { min: 1 }),
    });
    const r = await run(overlap, [res('Observation')]);
    expect(r.issues).toEqual(['fs902 entry patient got 0']);
    expect(r.notChecked).toEqual(['entry carers', 'entry roles']);
  });
});

describe('sliced by profile', () => {
  const profile = sliced('profile', {
    patient: of([['Patient', `${T}ActivePatient`]], { min: 1, max: 1 }),
    carers: of(
      [
        ['Practitioner', `${T}ActivePractitioner`],
        ['PractitionerRole', `${T}ActivePractitionerRole`],
      ],
      { max: 1 },
    ),
  });
  const active = { active: true };

  it('an item belongs to the slice when it conforms to the profile', async () => {
    const r = await run(profile, [res('Patient', active), res('Practitioner', active)]);
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('an item of the right type that does not conform is not in the slice', async () => {
    // Nothing of the trial validation is reported: only that the slice has no item.
    const r = await run(profile, [res('Patient')]);
    expect(r.issues).toEqual(['fs902 entry patient got 0']);
  });

  it('the maximum counts only the items that conform', async () => {
    const two = [res('Patient', active), res('Practitioner', active), res('PractitionerRole')];
    expect((await run(profile, two)).issues).toEqual([]);
    const three = [
      res('Patient', active),
      res('Practitioner', active),
      res('PractitionerRole', active),
    ];
    expect((await run(profile, three)).issues).toEqual(['fs902 entry carers got 2']);
  });

  it('closed slicing rejects an item that conforms to no slice', async () => {
    const closed = sliced('profile', { patient: of([['Patient', `${T}ActivePatient`]]) }, 'closed');
    const r = await run(closed, [res('Patient', active), res('Patient'), res('Observation')]);
    expect(r.issues).toEqual(['fs901 entry.1', 'fs901 entry.2']);
  });

  it('two slices of one type are told apart by their profiles', async () => {
    const twins = sliced('profile', {
      active: of([['Patient', `${T}ActivePatient`]], { min: 1, max: 1 }),
      noted: of([['Patient', `${T}NotedPatient`]], { min: 1, max: 1 }),
    });
    const ok = [res('Patient', active), res('Patient', { note: 'n' })];
    expect(await run(twins, ok)).toEqual({ issues: [], notChecked: [] });
    expect((await run(twins, [res('Patient', active)])).issues).toEqual([
      'fs902 entry noted got 0',
    ]);
  });

  it('an item that conforms to the profiles of two slices is in neither', async () => {
    const twins = sliced('profile', {
      active: of([['Patient', `${T}ActivePatient`]]),
      noted: of([['Patient', `${T}NotedPatient`]]),
    });
    const r = await run(twins, [res('Patient', { active: true, note: 'n' })]);
    expect(r.issues).toEqual(['fs901 entry.0 got ["active","noted"]']);
  });

  it('several profiles of one type: conforming to one of them is enough', async () => {
    const either = sliced('profile', {
      special: of([['Patient', `${T}ActivePatient`, `${T}NotedPatient`]], { min: 2, max: 2 }),
    });
    const r = await run(either, [res('Patient', active), res('Patient', { note: 'n' })]);
    expect(r.issues).toEqual([]);
    expect((await run(either, [res('Patient', active), res('Patient')])).issues).toEqual([
      'fs902 entry special got 1',
    ]);
  });

  it('a profile of the abstract `Resource` type: the type of the profile decides', async () => {
    const any = sliced('profile', {
      special: of([['Resource', `${T}ActivePatient`, `${T}ActivePractitioner`]], { max: 1 }),
    });
    const r = await run(any, [
      res('Patient', active),
      res('Practitioner', active),
      res('Observation', active),
    ]);
    expect(r.issues).toEqual(['fs902 entry special got 2']);
  });

  it('a profile that is not loaded: the slice cannot be recognised and is not checked', async () => {
    const missing = sliced('profile', {
      known: of([['Patient', `${T}ActivePatient`]], { min: 1 }),
      unknown: of([['Patient', `${T}NotLoaded`]], { min: 1 }),
    });
    const r = await run(missing, [res('Observation')]);
    expect(r.issues).toEqual(['fs902 entry known got 0']);
    expect(r.notChecked).toEqual(['entry unknown']);
  });

  it('a slice that names a type but no profile is recognised by the type', async () => {
    const mixed = sliced('profile', {
      patient: of([['Patient', `${T}ActivePatient`]], { max: 0 }),
      observations: of(['Observation'], { max: 1 }),
    });
    const r = await run(mixed, [res('Patient'), res('Observation'), res('Observation')]);
    expect(r.issues).toEqual(['fs902 entry observations got 2']);
  });

  it('an item in the slice is validated against the profile: its warnings are reported once', async () => {
    const settings: ValidateSettings = {
      severity: [{ rule: 'required', schema: `${T}ActivePatient`, level: 'warning' }],
    };
    // With `required` lowered to a warning the item conforms (no error) and is in the
    // slice; the warning comes from the walk of the item, not from the trial.
    const r = await run(profile, [res('Patient')], settings);
    expect(r.issues).toEqual(['fs301 entry.0.resource.active']);
  });

  it('a rule that is skipped does not keep a resource out of the slice', async () => {
    const settings: ValidateSettings = {
      skip: [{ rule: 'required', schema: `${T}ActivePatient` }],
    };
    expect((await run(profile, [res('Patient')], settings)).issues).toEqual([]);
  });

  it('a binding inside the profile is not part of the trial: the item is in the slice, the binding is deferred', async () => {
    // `validate` asks no terminology engine, and where the item belongs has to be known
    // during the walk. The binding is checked like any other: collected, answered later.
    const coded = {
      url: `${T}CodedPatient`,
      name: 'CodedPatient',
      type: 'Patient',
      kind: 'resource',
      base: `${H}Patient`,
      derivation: 'constraint',
      elements: { note: { binding: { strength: 'required', valueSet: 'urn:vs:notes' } } },
    };
    const byProfile = sliced('profile', {
      patient: of([['Patient', `${T}CodedPatient`]], { min: 1 }),
    });
    const schemas = registry(byProfile, [coded]);
    const result = await validate(
      { resolve: fromSchemas((ref) => schemas[ref]) },
      [],
      { resourceType: 'Box', meta: { profile: [P] }, entry: [res('Patient', { note: 'zz' })] },
      { fhirpath: false },
    );
    expect(result.issues).toEqual([]);
    expect(result.deferred).toMatchObject([
      { type: 'terminology', path: ['entry', 0, 'resource', 'note'], valueSet: 'urn:vs:notes' },
    ]);
    const done = await resolveDeferred(result, { terminology: { validateCode: () => 'not-in' } });
    expect(done.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual([
      'fs501 entry.0.resource.note',
    ]);
  });

  it('`profile` through resolve() is still not recognised', async () => {
    const viaResolve = {
      elements: {
        entry: {
          slicing: {
            discriminator: [{ type: 'profile', path: 'resource.resolve()' }],
            rules: 'open',
            slices: { patient: of([['Patient', `${T}ActivePatient`]], { min: 1 }) },
          },
        },
      },
    };
    const r = await run(viaResolve, [res('Observation')]);
    expect(r).toEqual({ issues: [], notChecked: ['entry patient'] });
  });
});
