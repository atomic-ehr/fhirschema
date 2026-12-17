import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { resolveDeferred, type ValidateSettings, validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// A slot that holds a resource (`Bundle.entry.resource`), sliced by `type` or by `profile`:
//   - a slice may name several types — an item belongs to it when it is one of them;
//   - by `profile`, an item belongs to the slice when it conforms to the profile the
//     slice names: a validation of its own, whose findings are not reported.
// DESIGN.md §10.1.

const _H = 'http://hl7.org/fhir/StructureDefinition/';
const T = 'http://test/';
const P = `${T}P`;

const TYPES = ['Patient', 'Practitioner', 'PractitionerRole', 'Observation'];
const BOX = `${T}Box`;
const box = sd(
  { type: 'Box', url: BOX, derivation: 'specialization' },
  {
    'Box.meta': { min: 0, max: '1' },
    'Box.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
    'Box.entry': { min: 0, max: '*' },
    'Box.entry.resource': { min: 0, max: '1', type: [{ code: 'Resource' }] },
  },
);
const CORE_SDS: StructureDefinition[] = [
  sd(
    { type: 'Resource', abstract: true },
    { 'Resource.id': { min: 0, max: '1', type: [{ code: 'string' }] } },
  ),
  ...TYPES.map((type) =>
    sd(
      { type, base: 'Resource' },
      {
        [`${type}.active`]: { min: 0, max: '1', type: [{ code: 'boolean' }] },
        [`${type}.note`]: { min: 0, max: '1', type: [{ code: 'string' }] },
      },
    ),
  ),
  // `Active<Type>`: the resource has to state `active`.
  ...TYPES.map((type) =>
    sd({ type, url: `${T}Active${type}`, base: type }, { [`${type}.active`]: { min: 1 } }),
  ),
  sd({ type: 'Patient', url: `${T}NotedPatient`, base: 'Patient' }, { 'Patient.note': { min: 1 } }),
];

async function run(
  rows: SdRows,
  entry: unknown[],
  settings?: ValidateSettings,
  more: StructureDefinition[] = [],
) {
  const profile = sd({ type: 'Box', url: P, base: BOX }, rows);
  const ctx = await testContext([box, ...CORE_SDS, ...more, profile], {
    fhirpath: false,
    ...(settings ? { settings } : {}),
  });
  const result = await validate(ctx, { resourceType: 'Box', meta: { profile: [P] }, entry });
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

type Slice = (name: string) => SdRows;
const sliced = (
  by: 'type' | 'profile',
  slices: Record<string, Slice>,
  rules: 'open' | 'closed' = 'open',
  path = 'resource',
): SdRows => {
  const rows: SdRows = {
    'Box.entry': { slicing: { discriminator: [{ type: by, path }], rules } } as SdRows[string],
  };
  for (const [name, slice] of Object.entries(slices)) Object.assign(rows, slice(name));
  return rows;
};
// A slice whose `resource` is of the given types — a type, or a type with its profiles.
const of =
  (types: Array<string | [string, ...string[]]>, more: SdRows[string] = {}): Slice =>
  (name) => ({
    [`Box.entry:${name}`]: { path: 'Box.entry', sliceName: name, ...more },
    [`Box.entry:${name}.resource`]: {
      path: 'Box.entry.resource',
      type: types.map((t) =>
        typeof t === 'string' ? { code: t } : { code: t[0], profile: t.slice(1) },
      ),
    },
  });
const res = (resourceType: string, more: Record<string, unknown> = {}) => ({
  resource: { resourceType, id: '1', ...more },
});

describe('sliced by type: a slice that names several types', () => {
  const profile = sliced('type', {
    patient: of(['Patient'], { min: 1, max: '1' }),
    carers: of(['Practitioner', 'PractitionerRole'], { min: 1, max: '1' }),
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
      patient: of(['Patient'], { max: '1' }),
      anything: of(['Resource'], { max: '1' }),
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
    patient: of([['Patient', `${T}ActivePatient`]], { min: 1, max: '1' }),
    carers: of(
      [
        ['Practitioner', `${T}ActivePractitioner`],
        ['PractitionerRole', `${T}ActivePractitionerRole`],
      ],
      { max: '1' },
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
      active: of([['Patient', `${T}ActivePatient`]], { min: 1, max: '1' }),
      noted: of([['Patient', `${T}NotedPatient`]], { min: 1, max: '1' }),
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
      special: of([['Patient', `${T}ActivePatient`, `${T}NotedPatient`]], { min: 2, max: '2' }),
    });
    const r = await run(either, [res('Patient', active), res('Patient', { note: 'n' })]);
    expect(r.issues).toEqual([]);
    expect((await run(either, [res('Patient', active), res('Patient')])).issues).toEqual([
      'fs902 entry special got 1',
    ]);
  });

  it('a profile of the abstract `Resource` type: the type of the profile decides', async () => {
    const any = sliced('profile', {
      special: of([['Resource', `${T}ActivePatient`, `${T}ActivePractitioner`]], { max: '1' }),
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
      patient: of([['Patient', `${T}ActivePatient`]], { max: '0' }),
      observations: of(['Observation'], { max: '1' }),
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
    const coded = sd(
      { type: 'Patient', url: `${T}CodedPatient`, base: 'Patient' },
      { 'Patient.note': { binding: { strength: 'required', valueSet: 'urn:vs:notes' } } },
    );
    const byProfile = sliced('profile', {
      patient: of([['Patient', `${T}CodedPatient`]], { min: 1 }),
    });
    const ctx = await testContext(
      [box, ...CORE_SDS, coded, sd({ type: 'Box', url: P, base: BOX }, byProfile)],
      {
        fhirpath: false,
        terminology: { validateCode: () => 'not-in' },
      },
    );
    const result = await validate(ctx, {
      resourceType: 'Box',
      meta: { profile: [P] },
      entry: [res('Patient', { note: 'zz' })],
    });
    expect(result.issues).toEqual([]);
    expect(result.deferred).toMatchObject([
      { type: 'terminology', path: ['entry', 0, 'resource', 'note'], valueSet: 'urn:vs:notes' },
    ]);
    const done = await resolveDeferred(ctx, result);
    expect(done.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual([
      'fs501 entry.0.resource.note',
    ]);
  });

  it('`profile` through resolve() is still not recognised', async () => {
    const viaResolve = sliced(
      'profile',
      { patient: of([['Patient', `${T}ActivePatient`]], { min: 1 }) },
      'open',
      'resource.resolve()',
    );
    const r = await run(viaResolve, [res('Observation')]);
    expect(r).toEqual({ issues: [], notChecked: ['entry patient'] });
  });
});
