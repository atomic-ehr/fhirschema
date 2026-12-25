import { describe, expect, it } from 'bun:test';
import { resolveDeferred, validate, type ValidateSettings } from '../../src/index';
import type { StructureDefinition } from '../../src/converter/types';
import { CORE, sd, testContext, type SdRows } from '../support/sd';

// The targets of a reference (`refers`) in the validator: every list is a rule of its
// own, and a target allows the resource type its schema describes. DESIGN.md §5.10.

const H = CORE;
const UC = 'http://hl7.org/fhir/us/core/StructureDefinition/';
const THING = `${CORE}Thing`;
const PROFILE = 'http://test/ThingProfile';
const CHILD = 'http://test/ThingChild';

const ref = (...targetProfile: string[]) => ({
  type: [{ code: 'Reference', ...(targetProfile.length ? { targetProfile } : {}) }],
});

const definitions: StructureDefinition[] = [
  ...['Patient', 'Group', 'Device', 'Location', 'Medication'].map((type) =>
    sd({ type, base: 'Resource' }),
  ),
  sd({ type: 'Resource', abstract: true }),
  sd({ type: 'DomainResource', abstract: true, base: 'Resource' }),
  // based on DomainResource, and so on Resource; the five above are based on Resource alone
  sd({ type: 'Narrated', base: 'DomainResource' }),
  // bases that cannot be walked to the end: one is not found, one is its own base
  sd({ type: 'Odd', base: 'Missing' }),
  sd({ type: 'Loop', base: 'Loop' }),
  // a profile of a type that has no definition: whether the type is abstract is not known
  sd({ type: 'Gone', url: 'http://test/gone-profile', base: 'Gone' }),
  // an interface (`settings.interfaces`): abstract, and the base of nothing
  sd({ type: 'CanonicalResource', abstract: true, base: 'DomainResource' }),
  sd({ type: 'Patient', url: `${UC}us-core-patient`, version: '7.0.0', base: 'Patient' }),
  // A profile on Resource: as a target it allows any resource.
  sd({ type: 'Resource', url: 'http://test/any-resource', base: 'Resource' }),
  sd({ type: 'Reference', kind: 'complex-type' }, {
    'Reference.reference': { min: 0, max: '1', type: [{ code: 'string' }] },
    'Reference.type': { min: 0, max: '1', type: [{ code: 'uri' }] },
  } as SdRows),
  sd({ type: 'Thing', base: 'Resource' }, {
    'Thing.meta': { min: 0, max: '1' },
    'Thing.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
    // the base allows four types
    'Thing.subject': {
      min: 0,
      max: '1',
      ...ref(`${H}Patient`, `${H}Group`, `${H}Device`, `${H}Location`),
    },
    // the base allows any resource
    'Thing.about': { min: 0, max: '1', ...ref(`${H}Resource`) },
    // an abstract type that is not the base of every resource, beside a type of its own
    'Thing.narrated': { min: 0, max: '1', ...ref(`${H}DomainResource`, `${H}Device`) },
    'Thing.canon': { min: 0, max: '1', ...ref(`${H}CanonicalResource`) },
    'Thing.gone': { min: 0, max: '1', ...ref('http://test/gone-profile') },
    // a target that is a profile
    'Thing.owner': { min: 0, max: '1', ...ref(`${UC}us-core-patient`) },
    // a target that names a version of the profile
    'Thing.pinned': { min: 0, max: '1', ...ref(`${UC}us-core-patient|7.0.0`) },
    // a profile on Resource
    'Thing.loose': { min: 0, max: '1', ...ref('http://test/any-resource') },
    // one target is not in the registry
    'Thing.partial': { min: 0, max: '1', ...ref(`${H}Group`, 'http://test/not-loaded') },
    // … and it comes first in the list
    'Thing.partialFirst': { min: 0, max: '1', ...ref('http://test/not-loaded', `${H}Group`) },
    // resources inside the resource (as in a Bundle entry)
    'Thing.inner': { min: 0, max: '*', type: [{ code: 'Resource' }] },
    'Thing.many': { min: 0, max: '*', ...ref(`${H}Group`, 'http://test/not-loaded') },
    // no target is in the registry
    'Thing.unknown': { min: 0, max: '1', ...ref('http://test/not-loaded', 'http://test/missing') },
    'Thing.free': { min: 0, max: '1', ...ref() },
    'Thing.parts': {
      min: 0,
      max: '*',
      ...ref(`${H}Patient`, `${H}Group`, `${H}Device`),
      slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
    },
    'Thing.parts:dev': {
      path: 'Thing.parts',
      sliceName: 'dev',
      min: 0,
      max: '*',
      ...ref(`${H}Device`),
    },
    'Thing.parts:dev.type': { path: 'Thing.parts.type', fixedUri: 'dev' },
  } as SdRows),
  sd({ type: 'Thing', url: PROFILE, base: THING }, {
    'Thing.subject': ref(`${UC}us-core-patient`, `${H}Device`),
    'Thing.about': ref(`${UC}us-core-patient`),
  } as SdRows),
  sd({ type: 'Thing', url: CHILD, base: PROFILE }, {
    'Thing.subject': ref(`${H}Device`),
  } as SdRows),
];
const context = (opts: Parameters<typeof testContext>[1] = {}) => testContext(definitions, opts);

type Opts = { profile?: string; settings?: ValidateSettings; resolver?: 'unresolved' };
async function check(field: string, reference: string | object, opts: Opts = {}) {
  const asked: string[] = [];
  const ctx = await context({
    settings: opts.settings,
    ...(opts.resolver
      ? {
          referenceResolver: {
            resolve(ref: string) {
              asked.push(ref);
              return 'unresolved' as const;
            },
          },
        }
      : {}),
  });
  const result = await resolveDeferred(
    ctx,
    await validate(ctx, {
      resourceType: 'Thing',
      ...(opts.profile ? { meta: { profile: [opts.profile] } } : {}),
      [field]: typeof reference === 'string' ? { reference } : reference,
    }),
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

  it('an abstract type: the resources based on it, and no other', async () => {
    expect((await check('narrated', 'Narrated/1')).issues).toEqual([]);
    expect((await check('narrated', 'Device/1')).issues).toEqual([]);
    // Patient is based on Resource here, not on DomainResource
    expect((await check('narrated', 'Patient/1')).issues).toEqual([
      'fs1001 error narrated.reference <- Thing narrated | ["DomainResource","Device"]',
    ]);
    // nothing is based on a type that is not abstract
    expect((await check('owner', 'Narrated/1')).issues).toEqual([
      'fs1001 error owner.reference <- Thing owner | ["Patient"]',
    ]);
  });

  it('what cannot be told is not judged: a type without a definition, bases not walked to the end, an interface', async () => {
    expect((await check('about', 'Unheard/1')).issues).toEqual([]);
    expect((await check('narrated', 'Unheard/1')).issues).toEqual([]);
    // against a type that is not abstract its name is enough
    expect((await check('owner', 'Unheard/1')).issues).toEqual([
      'fs1001 error owner.reference <- Thing owner | ["Patient"]',
    ]);
    // a base that is not found, bases in a circle: the walk did not reach the end
    for (const reference of ['Odd/1', 'Loop/1']) {
      expect((await check('about', reference)).issues).toEqual([]);
      expect((await check('narrated', reference)).issues).toEqual([]);
      expect((await check('gone', reference)).issues).toEqual([]);
      expect((await check('owner', reference)).issues).toEqual([
        'fs1001 error owner.reference <- Thing owner | ["Patient"]',
      ]);
    }
    // a profile of a type without a definition: bases walked to the end still tell
    expect((await check('gone', 'Patient/1')).issues).toEqual([
      'fs1001 error gone.reference <- Thing gone | ["Gone"]',
    ]);
    // no resource names an interface as its base
    expect((await check('canon', 'Narrated/1')).issues).toEqual([]);
    const settings = { interfaces: [] };
    expect((await check('canon', 'Narrated/1', { settings })).issues).toEqual([
      'fs1001 error canon.reference <- Thing canon | ["CanonicalResource"]',
    ]);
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
        await validate(await context(), {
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
    const result = await validate(await context(), {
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
    const result = await validate(await context({ settings }), {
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
      const result = await validate(await context({ settings }), {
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
