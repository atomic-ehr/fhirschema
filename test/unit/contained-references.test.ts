import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { validate, type ValidateSettings } from '../../src/index';
import {
  CORE,
  packageAvailable,
  packageContext,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';

// dom-3: a contained resource is referred to from elsewhere in the resource that contains
// it, or itself refers to that resource. Checked in code once the resource is walked, and
// reported on the contained resource. DESIGN.md §5.12.
//
// The answers of the Java validator (7.0.10, run on the same resources against R4) are
// noted where they differ.

const DOM_3 = {
  key: 'dom-3',
  expression: 'contained.where(false).empty()', // never evaluated: the check is in code
  human: 'a contained resource is referred to, or refers to its container',
  severity: 'error' as const,
};
const typed = (code: string, max = '1', more: Record<string, unknown> = {}) => ({
  min: 0,
  max,
  type: [{ code, ...more }],
});
const resource = (name: string, rows: SdRows) => sd({ type: name, base: 'DomainResource' }, rows);
const complex = (name: string, rows: SdRows) =>
  sd({ type: name, kind: 'complex-type', base: 'Element' }, rows);

// The test's own small model, at the core urls of its types (the validator asks a type by
// the core url of its code).
const model = (dom3: Record<string, unknown> = DOM_3): StructureDefinition[] => [
  sd({ type: 'Resource', abstract: true }, { 'Resource.id': typed('string') }),
  sd(
    { type: 'DomainResource', abstract: true, base: 'Resource' },
    {
      DomainResource: { constraint: [dom3] } as SdRows[string],
      'DomainResource.text': typed('Narrative'),
      'DomainResource.contained': typed('Resource', '*'),
      'DomainResource.extension': typed('Extension', '*'),
    },
  ),
  sd(
    { type: 'Element', kind: 'complex-type' },
    { 'Element.id': typed('string'), 'Element.extension': typed('Extension', '*') },
  ),
  complex('Narrative', { 'Narrative.div': typed('xhtml') }),
  complex('Reference', {
    'Reference.reference': typed('string'),
    'Reference.display': typed('string'),
  }),
  complex('Extension', {
    'Extension.url': { min: 1, max: '1', type: [{ code: 'uri' }] },
    'Extension.value[x]': {
      min: 0,
      max: '1',
      type: ['uri', 'url', 'canonical', 'oid', 'uuid', 'string', 'Reference'].map((code) => ({
        code,
      })),
    },
  }),
  ...['string', 'uri', 'url', 'canonical', 'oid', 'uuid', 'xhtml', 'code'].map((name) =>
    sd({ type: name, kind: 'primitive-type', base: 'Element' }),
  ),
  resource('Patient', {
    'Patient.name': typed('string'),
    'Patient.doctor': typed('Reference', '*'),
    'Patient.link': typed('canonical'),
  }),
  resource('Doctor', { 'Doctor.name': typed('string'), 'Doctor.worksAt': typed('Reference') }),
  resource('Clinic', { 'Clinic.name': typed('string'), 'Clinic.partOf': typed('Reference') }),
  resource('Note', { 'Note.about': typed('Reference'), 'Note.form': typed('canonical') }),
  resource('Folder', { 'Folder.item': typed('Resource', '*') }),
];
const MODEL = model();

const brief = (
  issues: Array<{ code: string; path: (string | number)[]; rule?: { key?: unknown } }>,
) => issues.map((i) => `${i.code} ${String(i.rule?.key ?? '')} @${i.path.join('.')}`);

const run = async (data: unknown, settings?: ValidateSettings, options?: { fhirpath?: false }) => {
  const ctx = await testContext(MODEL, {
    ...(settings ? { settings } : {}),
    ...(options?.fhirpath === false ? { fhirpath: false as const } : {}),
  });
  return validate(ctx, data);
};
const dom3 = async (data: unknown) =>
  brief((await run(data)).issues).filter((line) => line.includes('dom-3'));

const doctor = (id: string | undefined, more: Record<string, unknown> = {}) => ({
  resourceType: 'Doctor',
  ...(id === undefined ? {} : { id }),
  ...more,
});
const clinic = (id: string, partOf?: string) => ({
  resourceType: 'Clinic',
  id,
  ...(partOf ? { partOf: { reference: partOf } } : {}),
});
const patient = (contained: unknown[], more: Record<string, unknown> = {}) => ({
  resourceType: 'Patient',
  contained,
  ...more,
});
const ext = (field: string, value: unknown) => ({
  extension: [{ url: 'http://example.org/x', [field]: value }],
});
const ORPHAN = ['fs601 dom-3 @contained.0'];

describe('dom-3: a contained resource nobody refers to', () => {
  it('is an error on that resource', async () => {
    const result = await run(patient([doctor('d1')]));
    expect(result.issues.map(({ schemaPaths, ...issue }) => issue)).toEqual([
      {
        code: 'fs601',
        severity: 'error',
        path: ['contained', 0],
        // The rule is the invariant of DomainResource, reached from the type of the
        // container: its address can be skipped, lowered or replaced like any other.
        schema: `${CORE}Patient`,
        rule: { rule: 'constraint', schema: `${CORE}DomainResource`, key: 'dom-3' },
        expected: 'dom-3',
        message: DOM_3.human,
      },
    ]);
  });

  it('only the one that is not referred to', async () => {
    const data = patient([doctor('d1'), doctor('d2')], { doctor: [{ reference: '#d1' }] });
    expect(await dom3(data)).toEqual(['fs601 dom-3 @contained.1']);
  });

  it('a resource without an id cannot be referred to', async () => {
    expect(await dom3(patient([doctor(undefined)]))).toEqual(ORPHAN);
  });

  it('no contained resources, or the rule not written for the type: nothing', async () => {
    expect(await dom3({ resourceType: 'Patient', doctor: [{ reference: '#nope' }] })).toEqual([]);
    expect(await dom3(patient([]))).toEqual([]);
  });
});

describe('dom-3: what counts as a reference', () => {
  const one = [doctor('d1')];
  const clean = async (more: Record<string, unknown>) => dom3(patient(one, more));

  it('Reference.reference', async () => {
    expect(await clean({ doctor: [{ reference: '#d1' }] })).toEqual([]);
    expect(await clean(ext('valueReference', { reference: '#d1' }))).toEqual([]);
    expect(await clean({ doctor: [{ reference: '#other' }] })).toEqual(ORPHAN);
    expect(await clean({ doctor: [{ reference: 'Doctor/d1' }] })).toEqual(ORPHAN);
  });

  it('a value of type uri, url, canonical, oid or uuid', async () => {
    for (const field of ['valueUri', 'valueUrl', 'valueCanonical', 'valueOid', 'valueUuid']) {
      expect([field, await clean(ext(field, '#d1'))]).toEqual([field, []]);
    }
    expect(await clean({ link: '#d1' })).toEqual([]);
  });

  it('a string is not a reference, whatever it holds', async () => {
    expect(await clean(ext('valueString', '#d1'))).toEqual(ORPHAN);
    expect(await clean({ name: '#d1' })).toEqual(ORPHAN);
    // `display` of a Reference is a string too.
    expect(await clean({ doctor: [{ display: '#d1' }] })).toEqual(ORPHAN);
  });

  it('a link or an image in the narrative', async () => {
    const text = (html: string) => ({
      text: { div: `<div xmlns="http://www.w3.org/1999/xhtml">${html}</div>` },
    });
    expect(await clean(text('<a href="#d1">the doctor</a>'))).toEqual([]);
    expect(await clean(text("<img alt='x' src='#d1'/>"))).toEqual([]);
    expect(await clean(text('<a name="d1">#d1</a>'))).toEqual(ORPHAN);
    expect(await clean(text('<a href="#other">x</a>'))).toEqual(ORPHAN);
  });
});

describe('dom-3: references among the contained resources', () => {
  it('the contained resource refers to its container (`#`)', async () => {
    const note = { resourceType: 'Note', id: 'n1', about: { reference: '#' } };
    expect(await dom3(patient([note]))).toEqual([]);
    const byCanonical = { resourceType: 'Note', id: 'n1', form: '#' };
    expect(await dom3(patient([byCanonical]))).toEqual([]);
  });

  it('referred to from another contained resource', async () => {
    const chain = [clinic('c1'), doctor('d1', { worksAt: { reference: '#c1' } })];
    expect(await dom3(patient(chain, { doctor: [{ reference: '#d1' }] }))).toEqual([]);
    // Nothing refers to d1: it is the orphan. c1 is referred to from elsewhere in the
    // resource, as the invariant words it. (The Java validator reports c1 as well.)
    expect(await dom3(patient(chain))).toEqual(['fs601 dom-3 @contained.1']);
  });

  it('a reference to itself does not count', async () => {
    expect(await dom3(patient([clinic('c1', '#c1')]))).toEqual(ORPHAN);
  });

  it('two that refer to each other are both referred to', async () => {
    expect(await dom3(patient([clinic('c1', '#c2'), clinic('c2', '#c1')]))).toEqual([]);
  });

  it('a contained resource inside a contained resource is judged in its own container', async () => {
    const inner = doctor('d1', { contained: [clinic('c1')], worksAt: { reference: '#c1' } });
    expect(await dom3(patient([inner], { doctor: [{ reference: '#d1' }] }))).toEqual([]);
    // The reference of the outer resource does not reach into the inner container.
    const orphanInside = doctor('d1', { contained: [clinic('c1')] });
    expect(
      await dom3(patient([orphanInside], { doctor: [{ reference: '#d1' }, { reference: '#c1' }] })),
    ).toEqual(['fs601 dom-3 @contained.0.contained.0']);
  });

  it('a resource in a slot that is not `contained` is a container of its own', async () => {
    const folder = {
      resourceType: 'Folder',
      item: [patient([doctor('d1')]), patient([doctor('d1')], { doctor: [{ reference: '#d1' }] })],
    };
    expect(await dom3(folder)).toEqual(['fs601 dom-3 @item.0.contained.0']);
  });
});

describe('dom-3: the rule', () => {
  const orphan = patient([doctor('d1')]);

  it('skip: not checked, and listed as not checked', async () => {
    const result = await run(orphan, { skip: [{ rule: 'constraint', key: 'dom-3' }] });
    expect(result.issues).toEqual([]);
    expect(result.notChecked).toEqual([
      { rule: 'constraint', schema: `${CORE}DomainResource`, key: 'dom-3', count: 2 },
    ]);
  });

  it('severity: reported at the level asked for', async () => {
    const result = await run(orphan, {
      severity: [{ rule: 'constraint', key: 'dom-3', level: 'warning' }],
    });
    expect(result.issues.map((i) => `${i.code} ${i.severity} @${i.path.join('.')}`)).toEqual([
      'fs601 warning @contained.0',
    ]);
    expect(result.valid).toBe(true);
  });

  it('replace: the expression given is evaluated instead, on the resource', async () => {
    const replace = (expression: string): ValidateSettings => ({
      replace: [{ rule: 'constraint', schema: `${CORE}DomainResource`, key: 'dom-3', expression }],
    });
    // The orphan is no longer looked for: what is asked is what the expression says.
    const holds = await run(orphan, replace('contained.count() <= 1'));
    expect(brief(holds.issues)).toEqual([]);
    const fails = await run(orphan, replace('contained.empty()'));
    // On the Patient, at its root; the contained Doctor contains nothing.
    expect(brief(fails.issues)).toEqual(['fs601 dom-3 @']);
  });

  it('codeChecks: [] — the check in code is off, the expression is evaluated as written', async () => {
    // The named check is an entry of the configuration (DEFAULT_CONFIG.codeChecks), not a
    // key the validator knows: without it dom-3 is an invariant like any other.
    const result = await run(orphan, { codeChecks: [] });
    expect(brief(result.issues).every((line) => !line.endsWith('@contained.0'))).toBe(true);
    expect(result.notChecked ?? []).toEqual([]);
  });

  it('codeChecks names the invariant: another key of another schema can be given the check', async () => {
    const named = sd(
      { type: 'Patient', url: `${CORE}keyed-patient`, name: 'KeyedPatient', base: 'Patient' },
      {
        Patient: {
          constraint: [
            {
              key: 'my-1',
              expression: 'true',
              human: 'contained is referred to',
              severity: 'error',
            },
          ],
        } as SdRows[string],
      },
    );
    const ctx = await testContext([...MODEL, named], {
      settings: {
        codeChecks: [
          { schema: `${CORE}keyed-patient`, key: 'my-1', check: 'contained-referenced' },
        ],
      },
    });
    const result = await validate(ctx, orphan, { profiles: [`${CORE}keyed-patient`] });
    expect(brief(result.issues)).toEqual(['fs601 my-1 @contained.0']);
  });

  it('every invariant given to the check is reported on its own, at its own level', async () => {
    const named = sd(
      { type: 'Patient', url: `${CORE}keyed-patient`, name: 'KeyedPatient', base: 'Patient' },
      {
        Patient: {
          constraint: [
            {
              key: 'my-1',
              expression: 'true',
              human: 'contained is referred to',
              severity: 'warning',
            },
          ],
        } as SdRows[string],
      },
    );
    const ctx = await testContext([...MODEL, named], {
      settings: {
        codeChecks: [
          { schema: `${CORE}DomainResource`, key: 'dom-3', check: 'contained-referenced' },
          { schema: `${CORE}keyed-patient`, key: 'my-1', check: 'contained-referenced' },
        ],
      },
    });
    const result = await validate(ctx, orphan, { profiles: [`${CORE}keyed-patient`] });
    expect(
      result.issues.map((i) => `${i.code} ${i.expected} ${i.severity} @${i.path.join('.')}`).sort(),
    ).toEqual(['fs601 dom-3 error @contained.0', 'fs601 my-1 warning @contained.0']);
    expect(result.valid).toBe(false);
  });

  it('`fhirpath: false` switches invariants off, this one too', async () => {
    expect((await run(orphan, undefined, { fhirpath: false })).issues).toEqual([]);
  });

  it('one value where a list is expected is reported and not walked: nothing is said', async () => {
    // What it refers to is not known. (The Java validator reads the value as a list of
    // one and goes on.)
    const result = await run(patient([doctor('d1')], { doctor: { reference: '#d1' } }));
    expect(brief(result.issues)).toEqual(['fs203  @doctor']);
    const orphanToo = await run(patient([doctor('d1')], { doctor: { reference: '#other' } }));
    expect(brief(orphanToo.issues)).toEqual(['fs203  @doctor']);
  });

  it('a contained resource of a type the registry does not have: not judged', async () => {
    const data = patient([doctor('d1'), { resourceType: 'Unknown', id: 'u1' }]);
    expect(await dom3(data)).toEqual([]);
  });

  it('the level is the one the invariant is written with', async () => {
    const asWarning = model({ ...DOM_3, severity: 'warning' });
    const result = await validate(await testContext(asWarning), orphan);
    expect(result.issues.map((i) => `${i.code} ${i.severity} @${i.path.join('.')}`)).toEqual([
      'fs601 warning @contained.0',
    ]);
  });

  it('an invariant a profile happens to call dom-3 is an invariant like any other', async () => {
    // Only dom-3 of DomainResource is the check in code; this one is evaluated.
    const named = sd(
      { type: 'Patient', url: `${CORE}named-patient`, name: 'NamedPatient', base: 'Patient' },
      {
        Patient: {
          constraint: [
            { key: 'dom-3', expression: 'name.exists()', human: 'has a name', severity: 'error' },
          ],
        } as SdRows[string],
      },
    );
    const ctx = await testContext([...MODEL, named]);
    const check = async (data: unknown) =>
      brief((await validate(ctx, data, { profiles: [named.url] })).issues);
    expect(await check({ resourceType: 'Patient' })).toEqual(['fs601 dom-3 @']);
    expect(await check({ resourceType: 'Patient', name: 'A' })).toEqual([]);
    // …and the check in code still runs next to it.
    expect(await check(patient([doctor('d1')], { name: 'A' }))).toEqual(ORPHAN);
  });

  it('a resource that is only tried against a profile keeps its references to itself', async () => {
    // The Note refers to a Doctor in another entry, through a profile: the Doctor is
    // walked on trial while the Note is. `#c1` written in that Doctor is the Doctor's
    // business — the Clinic contained in the Note is still referred to by nobody.
    const namedDoctor = sd(
      { type: 'Doctor', url: `${CORE}named-doctor`, name: 'NamedDoctor', base: 'Doctor' },
      { 'Doctor.name': { min: 1 } },
    );
    const definitions = [
      ...MODEL.filter((s) => s.type !== 'Note'),
      resource('Note', {
        'Note.about': typed('Reference'),
        'Note.author': typed('Reference', '1', { targetProfile: [`${CORE}named-doctor`] }),
      }),
      resource('Bundle', {
        'Bundle.entry': { min: 0, max: '*' },
        'Bundle.entry.fullUrl': typed('uri'),
        'Bundle.entry.resource': typed('Resource'),
      }),
      namedDoctor,
    ];
    const ctx = await testContext(definitions);
    const bundle = (doctorRefersTo: string) => ({
      resourceType: 'Bundle',
      entry: [
        {
          fullUrl: 'http://e.org/Note/n',
          resource: {
            resourceType: 'Note',
            id: 'n',
            contained: [clinic('c1')],
            author: { reference: 'Doctor/d' },
          },
        },
        {
          fullUrl: 'http://e.org/Doctor/d',
          resource: doctor('d', { name: 'A', worksAt: { reference: doctorRefersTo } }),
        },
      ],
    });
    const check = async (data: unknown) => brief((await validate(ctx, data)).issues);
    expect(await check(bundle('#c1'))).toEqual(['fs601 dom-3 @entry.0.resource.contained.0']);
    expect(await check(bundle('#other'))).toEqual(['fs601 dom-3 @entry.0.resource.contained.0']);
  });
});

// ─── real definitions ─────────────────────────────────────────────────────────

const R4 = packageAvailable('hl7.fhir.r4.core');
const R5 = packageAvailable('hl7.fhir.r5.core');

describe.skipIf(!R4)('dom-3 on R4 core', () => {
  const errors = async (data: unknown) => {
    const result = await validate(await packageContext(['hl7.fhir.r4.core']), data);
    return brief(result.issues.filter((i) => i.severity === 'error'));
  };
  const practitioner = (id: string) => ({ resourceType: 'Practitioner', id });
  const organization = (id: string, partOf?: string) => ({
    resourceType: 'Organization',
    id,
    name: id,
    ...(partOf ? { partOf: { reference: partOf } } : {}),
  });
  const role = (id: string, organizationRef: string) => ({
    resourceType: 'PractitionerRole',
    id,
    organization: { reference: organizationRef },
  });
  const pat = (contained: unknown[], more: Record<string, unknown> = {}) => ({
    resourceType: 'Patient',
    contained,
    ...more,
  });
  const narrative = (html: string) => ({
    text: { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml">${html}</div>` },
  });

  it('the same verdict as the Java validator', async () => {
    const provenance = {
      resourceType: 'Provenance',
      id: 'pv',
      target: [{ reference: '#' }],
      recorded: '2020-01-01T00:00:00Z',
      agent: [{ who: { display: 'x' } }],
    };
    const binary = { resourceType: 'Binary', id: 'b1', contentType: 'image/png', data: 'AAAA' };
    const cases: Array<[string, unknown, string[]]> = [
      ['an orphan', pat([practitioner('p1')]), ORPHAN],
      [
        'referred to',
        pat([practitioner('p1')], { generalPractitioner: [{ reference: '#p1' }] }),
        [],
      ],
      ['refers to its container', pat([provenance]), []],
      [
        'one of two',
        pat([practitioner('p1'), practitioner('p2')], {
          generalPractitioner: [{ reference: '#p1' }],
        }),
        ['fs601 dom-3 @contained.1'],
      ],
      ['a link in the narrative', pat([practitioner('p1')], narrative('<a href="#p1">x</a>')), []],
      ['an image in the narrative', pat([binary], narrative('<img src="#b1" alt="x"/>')), []],
      [
        'two that refer to each other',
        pat([organization('o1', '#o2'), organization('o2', '#o1')]),
        [],
      ],
      ['a reference to itself', pat([organization('o1', '#o1')]), ORPHAN],
      [
        'a role nobody refers to, over two organizations that refer to each other',
        pat([role('r1', '#o1'), organization('o1', '#o2'), organization('o2', '#o1')]),
        ORPHAN,
      ],
      [
        'in an entry of a Bundle',
        {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [
            {
              fullUrl: 'http://e.org/Patient/1',
              resource: { ...pat([practitioner('p1')]), id: '1' },
            },
          ],
        },
        ['fs601 dom-3 @entry.0.resource.contained.0'],
      ],
    ];
    for (const [name, data, expected] of cases) {
      expect([name, await errors(data)]).toEqual([name, expected]);
    }
  });

  it('where the two differ: a resource only an orphan refers to', async () => {
    // Java reports r1 AND o1 ("not referenced from the base"); the invariant says
    // "referred to from elsewhere in the resource", and o1 is.
    const data = pat([role('r1', '#o1'), organization('o1', '#o2'), organization('o2')]);
    expect(await errors(data)).toEqual(ORPHAN);
  });

  it('a canonical of a contained resource, and one in the extension of a primitive', async () => {
    // What the published expression missed (fhir-test-cases qr-internal-refs,
    // vs-canonical-good): the reference is not in the container's own elements.
    const valueSet = (id: string) => ({ resourceType: 'ValueSet', id, status: 'active' });
    const questionnaire = {
      resourceType: 'Questionnaire',
      id: 'q1',
      status: 'active',
      item: [{ linkId: '1', type: 'choice', answerValueSet: '#vs1' }],
    };
    const response = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      questionnaire: '#q1',
      contained: [questionnaire, valueSet('vs1')],
    };
    expect(await errors(response)).toEqual([]);
    const byExtension = {
      resourceType: 'ValueSet',
      status: 'active',
      contained: [{ resourceType: 'CodeSystem', id: 'c1', status: 'active', content: 'complete' }],
      compose: {
        include: [
          {
            _system: {
              extension: [
                {
                  url: 'http://hl7.org/fhir/StructureDefinition/valueset-system',
                  valueCanonical: '#c1',
                },
              ],
            },
          },
        ],
      },
    };
    expect((await errors(byExtension)).filter((line) => line.includes('dom-3'))).toEqual([]);
  });
});

describe.skipIf(!R5)('dom-3 on R5 core', () => {
  it('the same check', async () => {
    const errors = async (data: unknown) => {
      const result = await validate(await packageContext(['hl7.fhir.r5.core']), data);
      return brief(result.issues.filter((i) => i.severity === 'error'));
    };
    const contained = [{ resourceType: 'Practitioner', id: 'p1' }];
    expect(await errors({ resourceType: 'Patient', contained })).toEqual(ORPHAN);
    expect(
      await errors({
        resourceType: 'Patient',
        contained,
        generalPractitioner: [{ reference: '#p1' }],
      }),
    ).toEqual([]);
  });
});
