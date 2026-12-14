import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { validateWith } from '../test-helpers';

// The targets of a reference (`refers`) in the validator: every list is a rule of its
// own, and a target allows the resource type its schema describes. DESIGN.md §5.10.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const UC = 'http://hl7.org/fhir/us/core/StructureDefinition/';
const THING = 'http://test/Thing';
const PROFILE = 'http://test/ThingProfile';
const CHILD = 'http://test/ThingChild';

const targets = (...canonicals: string[]) => canonicals.map((profile) => ({ profile }));
const resource = (type: string, more: Partial<FHIRSchema> = {}): FHIRSchema =>
  ({
    url: `${H}${type}`,
    name: type,
    type,
    kind: 'resource',
    class: 'resource',
    ...more,
  }) as FHIRSchema;

const schemas: FHIRSchema[] = [
  ...['Patient', 'Group', 'Device', 'Location', 'Medication', 'Resource'].map((t) => resource(t)),
  resource('us-core-patient', {
    url: `${UC}us-core-patient`,
    type: 'Patient',
    class: 'profile',
    derivation: 'constraint',
    base: `${H}Patient`,
  }),
  // A profile on Resource: as a target it allows any resource.
  resource('any-resource', {
    url: 'http://test/any-resource',
    type: 'Resource',
    class: 'profile',
    derivation: 'constraint',
    base: `${H}Resource`,
  }),
  {
    url: `${H}Reference`,
    name: 'Reference',
    type: 'Reference',
    kind: 'complex-type',
    class: 'type',
    elements: { reference: { type: 'string' } },
  } as FHIRSchema,
  {
    url: THING,
    name: 'Thing',
    type: 'Thing',
    kind: 'resource',
    class: 'resource',
    elements: {
      resourceType: { type: 'code' },
      meta: { elements: { profile: { type: 'canonical', array: true } } },
      // the base allows four types
      subject: {
        type: 'Reference',
        refers: targets(`${H}Patient`, `${H}Group`, `${H}Device`, `${H}Location`),
      },
      // the base allows any resource
      about: { type: 'Reference', refers: targets(`${H}Resource`) },
      // a target that is a profile
      owner: { type: 'Reference', refers: targets(`${UC}us-core-patient`) },
      // a target that names a version of the profile
      pinned: { type: 'Reference', refers: targets(`${UC}us-core-patient|7.0.0`) },
      // a profile on Resource
      loose: { type: 'Reference', refers: targets('http://test/any-resource') },
      // one target is not in the registry
      partial: { type: 'Reference', refers: targets(`${H}Group`, 'http://test/not-loaded') },
      // … and it comes first in the list
      partialFirst: { type: 'Reference', refers: targets('http://test/not-loaded', `${H}Group`) },
      // resources inside the resource (as in a Bundle entry)
      inner: { type: 'Resource', array: true },
      many: {
        type: 'Reference',
        array: true,
        refers: targets(`${H}Group`, 'http://test/not-loaded'),
      },
      // no target is in the registry
      unknown: {
        type: 'Reference',
        refers: targets('http://test/not-loaded', 'http://test/missing'),
      },
      free: { type: 'Reference' },
      parts: {
        type: 'Reference',
        array: true,
        refers: targets(`${H}Patient`, `${H}Group`, `${H}Device`),
        slicing: {
          slices: {
            dev: {
              match: { type: 'dev' },
              schema: { refers: targets(`${H}Device`) },
            },
          },
        },
      },
    },
  } as unknown as FHIRSchema,
  {
    url: PROFILE,
    name: 'ThingProfile',
    type: 'Thing',
    kind: 'resource',
    class: 'profile',
    derivation: 'constraint',
    base: THING,
    elements: {
      subject: { type: 'Reference', refers: targets(`${UC}us-core-patient`, `${H}Device`) },
      about: { type: 'Reference', refers: targets(`${UC}us-core-patient`) },
    },
  } as unknown as FHIRSchema,
  {
    url: CHILD,
    name: 'ThingChild',
    type: 'Thing',
    kind: 'resource',
    class: 'profile',
    derivation: 'constraint',
    base: PROFILE,
    elements: { subject: { type: 'Reference', refers: targets(`${H}Device`) } },
  } as unknown as FHIRSchema,
];
const byKey = new Map<string, FHIRSchema>();
for (const s of schemas) {
  byKey.set(s.url as string, s);
  if (s.derivation !== 'constraint') byKey.set(s.name as string, s);
}
const resolve = (ref: string) => byKey.get(ref);

type Opts = { profile?: string; settings?: ValidateSettings; resolver?: 'unresolved' };
async function check(field: string, reference: string | object, opts: Opts = {}) {
  const asked: string[] = [];
  const result = await validateWith(
    { resolve: fromSchemas(resolve), settings: opts.settings },
    [],
    {
      resourceType: 'Thing',
      ...(opts.profile ? { meta: { profile: [opts.profile] } } : {}),
      [field]: typeof reference === 'string' ? { reference } : reference,
    },
    opts.resolver
      ? {
          referenceResolver: {
            resolve(ref) {
              asked.push(ref);
              return 'unresolved';
            },
          },
        }
      : undefined,
  );
  return {
    /** "<code> <severity> <data path> <- <schema of the rule> | expected" */
    issues: result.issues.map(
      (i) =>
        `${i.code} ${i.severity} ${i.path.join('.')} <- ${String(i.rule?.schema).split('/').pop()} ${i.rule?.path} | ${JSON.stringify(i.expected)}`,
    ),
    rules: result.issues.map((i) => i.rule),
    notChecked: result.notChecked,
    asked,
  };
}

describe('a target allows the resource type of its schema', () => {
  it('a base definition: the type it defines', async () => {
    expect((await check('subject', 'Patient/1')).issues).toEqual([]);
    expect((await check('subject', 'Medication/1')).issues).toEqual([
      'fs1001 error subject.reference <- Thing subject | ["Patient","Group","Device","Location"]',
    ]);
  });

  it('a profile: the type it constrains, not the last segment of its canonical', async () => {
    expect((await check('owner', 'Patient/1')).issues).toEqual([]);
    expect((await check('owner', 'Location/1')).issues).toEqual([
      'fs1001 error owner.reference <- Thing owner | ["Patient"]',
    ]);
  });

  it('a target that names a version of the profile', async () => {
    expect((await check('pinned', 'Patient/1')).issues).toEqual([]);
    expect((await check('pinned', 'Group/1')).issues).toEqual([
      'fs1001 error pinned.reference <- Thing pinned | ["Patient"]',
    ]);
  });

  it('Resource, and a profile on Resource: any resource', async () => {
    expect((await check('about', 'Medication/1')).issues).toEqual([]);
    expect((await check('loose', 'Medication/1')).issues).toEqual([]);
  });

  it('what is not checked: no targets, a fragment, a urn, a reference without `reference`', async () => {
    expect((await check('free', 'Medication/1')).issues).toEqual([]);
    expect((await check('subject', '#m1')).issues).toEqual([]);
    expect(
      (await check('subject', 'urn:uuid:11111111-1111-1111-1111-111111111111')).issues,
    ).toEqual([]);
    expect((await check('subject', { type: 'Medication', display: 'x' })).issues).toEqual(
      // `type` / `display` are not elements of the tiny Reference of this test
      expect.not.arrayContaining([expect.stringMatching(/^fs100/)]),
    );
  });
});

describe('every list of targets is a rule of its own', () => {
  it('a profile narrows the list of its base', async () => {
    const opts = { profile: PROFILE };
    expect((await check('subject', 'Patient/1', opts)).issues).toEqual([]);
    expect((await check('subject', 'Device/1', opts)).issues).toEqual([]);
    // allowed by the base, not by the profile
    expect((await check('subject', 'Group/1', opts)).issues).toEqual([
      'fs1001 error subject.reference <- ThingProfile subject | ["Patient","Device"]',
    ]);
    expect((await check('subject', 'Location/1', opts)).issues).toHaveLength(1);
    // without the profile the base alone decides
    expect((await check('subject', 'Group/1')).issues).toEqual([]);
  });

  it('a reference neither list allows breaks both rules: two issues, each with its own list', async () => {
    const { issues, rules } = await check('subject', 'Medication/1', { profile: PROFILE });
    expect([...issues].sort()).toEqual([
      'fs1001 error subject.reference <- Thing subject | ["Patient","Group","Device","Location"]',
      'fs1001 error subject.reference <- ThingProfile subject | ["Patient","Device"]',
    ]);
    expect(rules).toEqual(
      expect.arrayContaining([
        { rule: 'reference', schema: THING, path: 'subject' },
        { rule: 'reference', schema: PROFILE, path: 'subject' },
      ]),
    );
  });

  it('the base allows any resource, the profile a list: the list is checked', async () => {
    expect((await check('about', 'Device/1')).issues).toEqual([]);
    expect((await check('about', 'Patient/1', { profile: PROFILE })).issues).toEqual([]);
    expect((await check('about', 'Device/1', { profile: PROFILE })).issues).toEqual([
      'fs1001 error about.reference <- ThingProfile about | ["Patient"]',
    ]);
  });

  it('three layers: the reference must pass each', async () => {
    const opts = { profile: CHILD };
    expect((await check('subject', 'Device/1', opts)).issues).toEqual([]);
    // the base and the first profile allow Patient, the child does not
    expect((await check('subject', 'Patient/1', opts)).issues).toEqual([
      'fs1001 error subject.reference <- ThingChild subject | ["Device"]',
    ]);
    // only the base allows Group
    expect((await check('subject', 'Group/1', opts)).issues).toHaveLength(2);
    expect((await check('subject', 'Medication/1', opts)).issues).toHaveLength(3);
  });

  it('a slice with a list of its own', async () => {
    const part = (type: string | undefined, reference: string) => ({
      ...(type ? { type } : {}),
      reference,
    });
    const run = async (item: object) =>
      (
        await validate({ resolve: fromSchemas(resolve) }, [], {
          resourceType: 'Thing',
          parts: [item],
        })
      ).issues
        .filter((i) => i.code.startsWith('fs100'))
        .map((i) => `${i.code} ${String(i.rule?.path)} ${JSON.stringify(i.expected)}`);
    expect(await run(part(undefined, 'Group/1'))).toEqual([]);
    expect(await run(part('dev', 'Device/1'))).toEqual([]);
    expect(await run(part('dev', 'Group/1'))).toEqual(['fs1001 parts:dev ["Device"]']);
  });

  it('skip one of the two rules: the other still runs', async () => {
    const offProfile = { skip: [{ rule: 'reference' as const, schema: PROFILE, path: 'subject' }] };
    const a = await check('subject', 'Group/1', { profile: PROFILE, settings: offProfile });
    expect(a.issues).toEqual([]);
    expect(a.notChecked).toEqual([
      { rule: 'reference', schema: PROFILE, path: 'subject', count: 1 },
    ]);
    const b = await check('subject', 'Medication/1', { profile: PROFILE, settings: offProfile });
    expect(b.issues).toEqual([
      'fs1001 error subject.reference <- Thing subject | ["Patient","Group","Device","Location"]',
    ]);

    const offBase = { skip: [{ rule: 'reference' as const, schema: THING, path: 'subject' }] };
    const c = await check('subject', 'Medication/1', { profile: PROFILE, settings: offBase });
    expect(c.issues).toEqual([
      'fs1001 error subject.reference <- ThingProfile subject | ["Patient","Device"]',
    ]);
  });
});

describe('fs1006: the schema of a target is not found', () => {
  it('the type matches no target that is known: fs1006 names what was not found, no fs1001', async () => {
    const { issues, rules } = await check('partial', 'Patient/1');
    expect(issues).toEqual([
      'fs1006 error partial.reference <- Thing partial | ["http://test/not-loaded"]',
    ]);
    expect(rules).toEqual([{ rule: 'reference-target', schema: THING, path: 'partial' }]);
  });

  it('the type matches a target that is known: nothing to report, wherever it is in the list', async () => {
    expect((await check('partial', 'Group/1')).issues).toEqual([]);
    expect((await check('partialFirst', 'Group/1')).issues).toEqual([]);
    expect((await check('partialFirst', 'Patient/1')).issues).toHaveLength(1);
  });

  it('no target is known', async () => {
    expect((await check('unknown', 'Patient/1')).issues).toEqual([
      'fs1006 error unknown.reference <- Thing unknown | ["http://test/not-loaded","http://test/missing"]',
    ]);
  });

  it('it is said with the type the data has (`got`)', async () => {
    const result = await validate({ resolve: fromSchemas(resolve) }, [], {
      resourceType: 'Thing',
      partial: { reference: 'Patient/1' },
    });
    expect(result.valid).toBe(false);
    expect(result.issues[0]).toMatchObject({ code: 'fs1006', got: 'Patient' });
  });

  it('can be switched off: the list is not judged and the result says so', async () => {
    const settings = { skip: [{ rule: 'reference-target' as const }] };
    const { issues, notChecked } = await check('partial', 'Patient/1', { settings });
    expect(issues).toEqual([]);
    expect(notChecked).toEqual([
      { rule: 'reference-target', schema: THING, path: 'partial', count: 1 },
    ]);
    // … for one element only
    const one = { skip: [{ rule: 'reference-target' as const, schema: THING, path: 'partial' }] };
    expect((await check('partial', 'Patient/1', { settings: one })).issues).toEqual([]);
    expect((await check('unknown', 'Patient/1', { settings: one })).issues).toHaveLength(1);
  });

  it('or reported at another level', async () => {
    const settings = {
      severity: [{ rule: 'reference-target' as const, level: 'warning' as const }],
    };
    const result = await validate({ resolve: fromSchemas(resolve), settings }, [], {
      resourceType: 'Thing',
      partial: { reference: 'Patient/1' },
    });
    expect(result.valid).toBe(true);
    expect(result.issues.map((i) => `${i.code} ${i.severity}`)).toEqual(['fs1006 warning']);
  });

  it('switching `reference` off does not leave fs1006 behind, and the other way round', async () => {
    const offReference = { skip: [{ rule: 'reference' as const }] };
    expect((await check('partial', 'Patient/1', { settings: offReference })).issues).toEqual([]);
    const offTarget = { skip: [{ rule: 'reference-target' as const }] };
    expect((await check('subject', 'Medication/1', { settings: offTarget })).issues).toHaveLength(
      1,
    );
  });

  it('is reported once per target and validation, at the first reference it left unjudged', async () => {
    const run = async (data: Record<string, unknown>, settings?: ValidateSettings) => {
      const result = await validate({ resolve: fromSchemas(resolve), settings }, [], {
        resourceType: 'Thing',
        ...data,
      });
      return {
        issues: result.issues.map(
          (i) => `${i.code} ${i.path.join('.')} ${JSON.stringify(i.expected)}`,
        ),
        notChecked: result.notChecked,
      };
    };
    const ref = { reference: 'Patient/1' };
    // two elements whose lists name the same missing target
    expect((await run({ partial: ref, partialFirst: ref })).issues).toEqual([
      'fs1006 partial.reference ["http://test/not-loaded"]',
    ]);
    // a second target that is missing is one more report, with that target alone
    expect((await run({ partial: ref, unknown: ref })).issues).toEqual([
      'fs1006 partial.reference ["http://test/not-loaded"]',
      'fs1006 unknown.reference ["http://test/missing"]',
    ]);
    // every item of an array
    expect((await run({ many: [ref, ref, { reference: 'Group/1' }, ref] })).issues).toEqual([
      'fs1006 many.0.reference ["http://test/not-loaded"]',
    ]);
    // resources inside the resource are the same validation
    const inner = { resourceType: 'Thing', partial: ref };
    expect((await run({ partial: ref, inner: [inner, inner] })).issues).toEqual([
      'fs1006 partial.reference ["http://test/not-loaded"]',
    ]);
    expect((await run({ inner: [inner, inner] })).issues).toEqual([
      'fs1006 inner.0.partial.reference ["http://test/not-loaded"]',
    ]);
    // the next validation starts anew
    expect((await run({ partialFirst: ref })).issues).toHaveLength(1);
    // a skipped rule does not use up the report: the other element still says it
    const skipped = await run(
      { partial: ref, partialFirst: ref },
      { skip: [{ rule: 'reference-target', schema: THING, path: 'partial' }] },
    );
    expect(skipped.issues).toEqual(['fs1006 partialFirst.reference ["http://test/not-loaded"]']);
    expect(skipped.notChecked).toEqual([
      { rule: 'reference-target', schema: THING, path: 'partial', count: 1 },
    ]);
  });

  it('the resolver is still asked', async () => {
    const { issues, asked } = await check('partial', 'Patient/1', { resolver: 'unresolved' });
    expect(asked).toEqual(['Patient/1']);
    expect(issues.map((i) => i.split(' ').slice(0, 2).join(' '))).toEqual([
      'fs1006 error',
      'fs1002 warning',
    ]);
  });
});
