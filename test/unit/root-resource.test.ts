import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateContext, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// %rootResource of an invariant is the resource that CONTAINS %resource: the same
// resource, unless that one is in `contained`. A Bundle (or Parameters) that carries a
// resource is not its root. And `resolve()` still finds the other entries of the Bundles
// around the resource. DESIGN.md §5.13.
//
// The answers were compared with the Java validator (7.0.10) run on the same shapes.

const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const rule = (expression: string) => ({ expression, human: expression, severity: 'error' });
const def = (name: string, more: Record<string, unknown>) =>
  ({ url: `${CORE}${name}`, name, type: name, ...more }) as unknown as FHIRSchema;
const resource = (name: string, more: Record<string, unknown>) =>
  def(name, {
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: `${CORE}DomainResource`,
    ...more,
  });

// `#id` has to be the id of a resource contained in the root — the shape of ref-1.
const LOCAL =
  "reference.startsWith('#').not() or (reference.substring(1) in %rootResource.contained.id)";
const MODEL: FHIRSchema[] = [
  def('Resource', {
    kind: 'resource',
    class: 'resource',
    elements: { resourceType: { type: 'code' }, id: { type: 'string' } },
  }),
  def('DomainResource', {
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: `${CORE}Resource`,
    elements: { contained: { type: 'Resource', array: true } },
  }),
  def('Reference', {
    kind: 'complex-type',
    class: 'type',
    elements: { reference: { type: 'string' } },
    constraint: { 'local-1': rule(LOCAL) },
  }),
  def('Bundle', {
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: `${CORE}Resource`,
    elements: {
      entry: {
        array: true,
        elements: { fullUrl: { type: 'uri' }, resource: { type: 'Resource' } },
      },
    },
    constraint: {
      'all-1': rule("entry.resource.where(resourceType = 'Note').all(about.resolve().exists())"),
    },
  }),
  def('Parameters', {
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: `${CORE}Resource`,
    elements: {
      parameter: {
        array: true,
        elements: { name: { type: 'string' }, resource: { type: 'Resource' } },
      },
    },
  }),
  resource('Patient', {
    elements: { doctor: { type: 'Reference' } },
    constraint: {
      root: rule("%rootResource.resourceType = 'Patient'"),
      self: rule("%resource.resourceType = 'Patient'"),
    },
  }),
  resource('Doctor', {
    elements: { name: { type: 'string' } },
    constraint: {
      'c-root': rule("%rootResource.resourceType = 'Patient'"),
      'c-self': rule("%resource.resourceType = 'Doctor'"),
    },
  }),
  resource('Note', {
    elements: { about: { type: 'Reference' } },
    constraint: {
      'about-1': rule('about.empty() or about.resolve().exists()'),
      'about-2': rule("about.empty() or about.resolve().resourceType = 'Person'"),
    },
  }),
  resource('Person', { elements: { name: { type: 'string' } } }),
];
const map = buildResolverMap(MODEL);
const ctx: ValidateContext = { resolve: fromSchemas((ref) => map.get(ref)) };
type Options = NonNullable<Parameters<typeof validate>[3]>;
// The invariants that failed. (Nothing else is looked at here.)
const errors = async (data: unknown, options?: Options) =>
  (await validate(ctx, [], data, options)).issues
    .filter((i) => i.severity === 'error' && i.rule?.rule === 'constraint')
    .map((i) => `${i.path.join('.') || '(root)'} ${i.rule?.key}`);

const doctor = { resourceType: 'Doctor', id: 'd1' };
const patient = (more: Record<string, unknown> = {}) => ({
  resourceType: 'Patient',
  id: 'p1',
  contained: [doctor],
  doctor: { reference: '#d1' },
  ...more,
});
const bundle = (...entries: Array<[string | undefined, unknown]>) => ({
  resourceType: 'Bundle',
  entry: entries.map(([fullUrl, r]) => ({ ...(fullUrl ? { fullUrl } : {}), resource: r })),
});
const E = 'http://e.org/fhir/';

describe('%rootResource: the resource that contains %resource', () => {
  it('a resource on its own is its own root; a contained one is rooted in its container', async () => {
    expect(await errors(patient())).toEqual([]);
    // A Doctor on its own: its root is the Doctor.
    expect(await errors(doctor)).toEqual(['(root) c-root']);
  });

  it('an entry of a Bundle is its own root — the Bundle is not', async () => {
    expect(await errors(bundle([`${E}Patient/p1`, patient()]))).toEqual([]);
    expect(await errors(bundle([`${E}Doctor/d1`, doctor]))).toEqual(['entry.0.resource c-root']);
  });

  it('so is a resource carried by Parameters', async () => {
    const parameters = (r: unknown) => ({
      resourceType: 'Parameters',
      parameter: [{ name: 'x', resource: r }],
    });
    expect(await errors(parameters(patient()))).toEqual([]);
    expect(await errors(parameters(doctor))).toEqual(['parameter.0.resource c-root']);
  });

  it('a Bundle inside a Bundle: still the resource itself', async () => {
    const inner = bundle([`${E}Patient/p1`, patient()]);
    expect(await errors(bundle(['urn:uuid:1', inner]))).toEqual([]);
  });

  it('contained in a contained resource: rooted in the one it is directly in', async () => {
    // (dom-2 forbids the shape; the Java validator roots it the same way.)
    const nested = patient({ contained: [{ ...doctor, contained: [{ ...doctor, id: 'd2' }] }] });
    expect(await errors(nested)).toEqual(['contained.0.contained.0 c-root']);
  });

  it('`#id` in an entry is looked up in the entry, not in the Bundle', async () => {
    // Before: %rootResource was the Bundle, it has no `contained`, and the reference
    // failed the invariant — a false ref-1 on every such entry.
    expect(await errors(bundle([`${E}Patient/p1`, patient()]))).toEqual([]);
    const dangling = patient({ doctor: { reference: '#nope' } });
    // (dom-3 is not in this model: only the invariant on the Reference is looked at.)
    expect(await errors(bundle([`${E}Patient/p1`, dangling]))).toEqual([
      'entry.0.resource.doctor local-1',
    ]);
  });

  it('a contained resource refers to its sibling through the container', async () => {
    const note = { resourceType: 'Note', id: 'n1', about: { reference: '#d1' } };
    const data = patient({ contained: [doctor, note] });
    // about-2 fails (the target is a Doctor), which shows the sibling was found.
    expect(await errors(data)).toEqual(['contained.1 about-2']);
    expect(await errors(bundle([`${E}Patient/p1`, data]))).toEqual([
      'entry.0.resource.contained.1 about-2',
    ]);
  });
});

// An invariant a profile writes ON the place of a resource (`Patient.contained`,
// `Bundle.entry.resource`) is an invariant of the resource around: its %resource and
// %rootResource are the outer ones, %context is the resource in the place. What the
// profile writes UNDER the place is inside the carried resource. (Java: the same.)
describe('an invariant written on the place of a resource', () => {
  const P = 'http://example.org/StructureDefinition/';
  const profile = (name: string, of: string, elements: Record<string, unknown>) =>
    ({
      url: `${P}${name}`,
      name,
      type: of,
      kind: 'resource',
      class: 'profile',
      derivation: 'constraint',
      base: `${CORE}${of}`,
      elements,
    }) as unknown as FHIRSchema;
  const is = (variable: string, type: string) => rule(`%${variable}.resourceType = '${type}'`);
  const withSlots = buildResolverMap([
    ...MODEL,
    profile('patient-slot', 'Patient', {
      contained: {
        constraint: {
          'slot-context': is('context', 'Doctor'),
          'slot-resource': is('resource', 'Patient'),
          'slot-root': is('rootResource', 'Patient'),
          // What it would be if the place belonged to the resource it holds.
          'slot-resource-inner': is('resource', 'Doctor'),
        },
        elements: {
          name: {
            constraint: {
              'under-resource': is('resource', 'Doctor'),
              'under-root': is('rootResource', 'Patient'),
            },
          },
        },
      },
    }),
    profile('bundle-slot', 'Bundle', {
      entry: {
        elements: {
          resource: {
            constraint: {
              'entry-context': is('context', 'Patient'),
              'entry-resource': is('resource', 'Bundle'),
              'entry-root': is('rootResource', 'Bundle'),
              'entry-resource-inner': is('resource', 'Patient'),
            },
            elements: {
              doctor: {
                constraint: {
                  'under-entry-resource': is('resource', 'Patient'),
                  'under-entry-root': is('rootResource', 'Patient'),
                },
              },
            },
          },
        },
      },
    }),
  ]);
  const failed = async (profileName: string, data: unknown) => {
    const applied = withSlots.get(`${P}${profileName}`) as FHIRSchema;
    const result = await validate(
      { resolve: fromSchemas((ref) => withSlots.get(ref)) },
      [applied],
      data,
    );
    return result.issues
      .filter((i) => i.severity === 'error' && i.rule?.rule === 'constraint')
      .map((i) => `${i.path.join('.')} ${i.rule?.key}`);
  };

  it('on `contained`: %resource and %rootResource are the container', async () => {
    const data = patient({ contained: [{ ...doctor, name: 'Who' }] });
    expect(await failed('patient-slot', data)).toEqual(['contained.0 slot-resource-inner']);
  });

  it('on `Bundle.entry.resource`: both are the Bundle', async () => {
    const data = bundle([`${E}Patient/p1`, patient()]);
    expect(await failed('bundle-slot', data)).toEqual(['entry.0.resource entry-resource-inner']);
  });

  it('the invariants of the carried resource itself keep their own', async () => {
    // `Doctor` says its root is a Patient (c-root): true in `contained`, false in an entry —
    // with or without a profile that writes on the place.
    const lone = bundle([`${E}Doctor/d1`, doctor]);
    expect(await failed('bundle-slot', lone)).toEqual([
      'entry.0.resource entry-context',
      'entry.0.resource entry-resource-inner',
      'entry.0.resource c-root',
    ]);
  });
});

describe('resolve() in an entry still finds the other entries', () => {
  const note = (reference: string, more: Record<string, unknown> = {}) => ({
    resourceType: 'Note',
    id: 'n1',
    about: { reference },
    ...more,
  });
  const target = { resourceType: 'Person', id: 'p1' };
  const NOT_FOUND = ['(root) all-1', 'entry.0.resource about-1', 'entry.0.resource about-2'];

  it('by fullUrl, by type and id whatever the base, by urn', async () => {
    const cases: Array<[string, string, string]> = [
      [`${E}Note/n1`, `${E}Person/p1`, 'Person/p1'],
      [`${E}Note/n1`, 'http://other.org/fhir/Person/p1', 'Person/p1'],
      [`${E}Note/n1`, `${E}Person/p1`, `${E}Person/p1`],
      ['urn:uuid:1', 'urn:uuid:2', 'urn:uuid:2'],
      ['urn:uuid:1', 'urn:uuid:2', 'Person/p1'],
    ];
    for (const [noteUrl, targetUrl, reference] of cases) {
      expect(await errors(bundle([noteUrl, note(reference)], [targetUrl, target]))).toEqual([]);
    }
  });

  it('nothing to find: the invariant of the entry and of the Bundle both fail', async () => {
    expect(await errors(bundle([`${E}Note/n1`, note('Person/p1')]))).toEqual(NOT_FOUND);
  });

  it('two entries of that type and id: the reference means neither', async () => {
    const data = bundle(
      [`${E}Note/n1`, note('Person/p1')],
      ['http://a.org/Person/p1', target],
      ['http://b.org/Person/p1', { ...target }],
    );
    expect(await errors(data)).toEqual(NOT_FOUND);
    // …while a fullUrl still names one of them.
    const exact = bundle(
      [`${E}Note/n1`, note('http://b.org/Person/p1')],
      ['http://a.org/Person/p1', target],
      ['http://b.org/Person/p1', { ...target }],
    );
    expect(await errors(exact)).toEqual([]);
  });

  it('the target is what the entry holds: its type decides the invariant', async () => {
    const data = bundle([`${E}Note/n1`, note('Doctor/d1')], [`${E}Doctor/d1`, doctor]);
    expect(await errors(data)).toEqual(['entry.0.resource about-2', 'entry.1.resource c-root']);
  });

  it('a contained resource of the entry is found in the entry', async () => {
    const data = bundle([`${E}Note/n1`, note('#p1', { contained: [target] })]);
    // The Bundle's own invariant reaches the same reference from outside the entry and
    // finds it too: the engine looks for `#id` in the resource the reference is written in
    // (@atomic-ehr/fhirpath 0.2.3), as the Java validator does.
    expect(await errors(data)).toEqual([]);
  });

  it('a Bundle inside a Bundle: the nearest one first, then the outer one', async () => {
    const near = { resourceType: 'Doctor', id: 'x' };
    const far = { resourceType: 'Person', id: 'x' };
    const noteX = (type: string) => note(`${type}/x`);
    // Only the outer Bundle has Person/x.
    const inner = bundle([`${E}Note/n1`, noteX('Person')]);
    const outer = bundle(['urn:uuid:1', inner], [`${E}Person/x`, far]);
    expect((await errors(outer)).filter((e) => e.includes('about'))).toEqual([]);
    // Both have an entry at that address: the inner Bundle answers first, and there it
    // is a Doctor (about-2 wants a Person — which is what the outer one holds).
    const at = `${E}Thing/x`;
    const both = bundle(['urn:uuid:1', bundle([`${E}Note/n1`, note(at)], [at, near])], [at, far]);
    expect((await errors(both)).filter((e) => e.includes('about'))).toEqual([
      'entry.0.resource.entry.0.resource about-2',
    ]);
  });

  it('the Bundle is asked before `resolveReference`; that one gets the entry as both resources', async () => {
    const asked: unknown[] = [];
    const resolveReference: Options['resolveReference'] = (request) => {
      asked.push(request);
      return target;
    };
    const found = bundle([`${E}Note/n1`, note('Person/p1')], [`${E}Person/p1`, target]);
    expect(await errors(found, { resolveReference })).toEqual([]);
    // The entry's own invariants never get to the caller; the Bundle's does not either.
    expect(asked).toEqual([]);

    const entry = note('Person/p1');
    const missing = bundle([`${E}Note/n1`, entry]);
    expect(await errors(missing, { resolveReference })).toEqual([]);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked).toContainEqual({
      reference: 'Person/p1',
      item: entry.about,
      resource: entry,
      rootResource: entry,
    });
  });

  it('one validation does not see the Bundle of another', async () => {
    const data = bundle([`${E}Note/n1`, note('Person/p1')], [`${E}Person/p1`, target]);
    expect(await errors(data)).toEqual([]);
    expect(await errors(note('Person/p1'))).toEqual(['(root) about-1', '(root) about-2']);
  });
});

const R4 = packageFixturesAvailable('hl7.fhir.r4.core');
describe.skipIf(!R4)('%rootResource on R4 core: ref-1', () => {
  const r4 = R4 ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
  const real: ValidateContext = { resolve: fromSchemas((ref) => r4.get(ref)) };
  const found = async (data: unknown) =>
    (await validate(real, [], data)).issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} ${i.rule?.key ?? ''}`.trim());
  const coverage = (payor: string) => ({
    resourceType: 'Coverage',
    id: 'c1',
    status: 'active',
    beneficiary: { display: 'somebody' },
    contained: [{ resourceType: 'Organization', id: 'payer', name: 'Payer' }],
    payor: [{ reference: payor }],
  });

  // fhir-test-cases `parameters-reference` and `bundle-resolve-deep`: clean for Java.
  it('`#id` to a resource contained in a parameter or an entry passes ref-1', async () => {
    expect(await found(coverage('#payer'))).toEqual([]);
    expect(
      await found({
        resourceType: 'Parameters',
        parameter: [{ name: 'c', resource: coverage('#payer') }],
      }),
    ).toEqual([]);
    expect(
      await found({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ fullUrl: 'http://e.org/fhir/Coverage/c1', resource: coverage('#payer') }],
      }),
    ).toEqual([]);
  });

  it('`#id` that is not there fails it, on the reference', async () => {
    const data = {
      resourceType: 'Parameters',
      parameter: [{ name: 'c', resource: coverage('#nope') }],
    };
    const issues = await found(data);
    expect(issues).toContain('fs601 parameter.0.resource.payor.0 ref-1');
  });
});
