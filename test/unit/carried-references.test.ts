import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { type ReferenceVerdict, resolveDeferred, validate } from '../../src/index';
import { type SdRows, sd, testContext } from '../support/sd';

// A reference `Type/id` written in a resource that another resource carries — a parameter
// of a `Parameters` — finds the resource carried beside it: that target is at hand, so it
// is not asked of the reference engine and it is validated against the profiles required
// of it. FHIR, Parameters: "references … may be resolved between parameters". A Bundle
// finds its entries by `fullUrl`, as before. DESIGN.md §5.10.

const typed = (code: string, max = '1') => ({ min: 0, max, type: [{ code }] });
const refTo = (...profiles: string[]) => ({
  min: 0,
  max: '1',
  type: [{ code: 'Reference', targetProfile: profiles }],
});
const resource = (name: string, rows: SdRows) => sd({ type: name, base: 'DomainResource' }, rows);
const complex = (name: string, rows: SdRows, base = 'Element') =>
  sd({ type: name, kind: 'complex-type', base }, rows);

const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const NAMED_PATIENT = 'http://test/StructureDefinition/named-patient';
const NAMED_DOCTOR = 'http://test/StructureDefinition/named-doctor';

// The test's own small model, at the core urls of its types.
const MODEL: StructureDefinition[] = [
  sd({ type: 'Resource', abstract: true }, { 'Resource.id': typed('string') }),
  sd(
    { type: 'DomainResource', abstract: true, base: 'Resource' },
    { 'DomainResource.contained': typed('Resource', '*') },
  ),
  sd({ type: 'Element', kind: 'complex-type' }, { 'Element.id': typed('string') }),
  complex('BackboneElement', {}),
  ...['string', 'uri'].map((name) => sd({ type: name, kind: 'primitive-type', base: 'Element' })),
  complex('Reference', { 'Reference.reference': typed('string') }),
  resource('Patient', {
    'Patient.name': typed('string', '*'),
    'Patient.doctor': refTo(NAMED_DOCTOR),
  }),
  resource('Doctor', { 'Doctor.name': typed('string', '*') }),
  resource('Coverage', {
    'Coverage.beneficiary': refTo(`${CORE}Patient`),
    'Coverage.holder': refTo(NAMED_PATIENT),
  }),
  // Profiles that require a name: a target at hand is walked against them.
  sd(
    { type: 'Patient', url: NAMED_PATIENT, base: `${CORE}Patient` },
    { 'Patient.name': { min: 1, max: '*' } },
  ),
  sd(
    { type: 'Doctor', url: NAMED_DOCTOR, base: `${CORE}Doctor` },
    { 'Doctor.name': { min: 1, max: '*' } },
  ),
  // A resource that carries resources, as Parameters does: directly and in a part.
  sd(
    { type: 'Envelope', base: 'Resource' },
    {
      'Envelope.item': typed('BackboneElement', '*'),
      'Envelope.item.resource': typed('Resource'),
      'Envelope.item.part': typed('BackboneElement', '*'),
      'Envelope.item.part.resource': typed('Resource'),
    },
  ),
  // One that carries and contains.
  resource('Folder', { 'Folder.item': typed('Resource', '*') }),
  sd(
    { type: 'Bundle', base: 'Resource' },
    {
      'Bundle.type': typed('string'),
      'Bundle.entry': typed('BackboneElement', '*'),
      'Bundle.entry.fullUrl': typed('uri'),
      'Bundle.entry.resource': typed('Resource'),
    },
  ),
];

type Said = { issues: string[]; asked: string[] };

// What the validator says, and what it asked of the reference engine.
async function run(data: unknown, verdict: ReferenceVerdict = 'resolved'): Promise<Said> {
  const asked: string[] = [];
  const ctx = await testContext(MODEL, {
    references: {
      resolve: (reference) => {
        asked.push(reference);
        return verdict;
      },
    },
  });
  const result = await resolveDeferred(ctx, await validate(ctx, data as Record<string, unknown>));
  expect(result.notChecked ?? []).toEqual([]);
  return { issues: result.issues.map((i) => `${i.code} ${i.path.join('.')}`), asked };
}

const envelope = (...resources: unknown[]) => ({
  resourceType: 'Envelope',
  item: resources.map((r) => ({ resource: r })),
});
const patient = (id: string, name?: string) => ({
  resourceType: 'Patient',
  id,
  ...(name ? { name: [name] } : {}),
});
const coverage = (field: 'beneficiary' | 'holder', reference: string, more: object = {}) => ({
  resourceType: 'Coverage',
  id: 'c',
  [field]: { reference },
  ...more,
});

const CLEAN: Said = { issues: [], asked: [] };
const HOLDER_0 = 'item.0.resource.holder';

describe('a reference to a resource carried beside the one it is written in', () => {
  it('finds it: the reference engine is not asked', async () => {
    expect(await run(envelope(coverage('beneficiary', 'Patient/1'), patient('1')))).toEqual(CLEAN);
    // The order they are carried in does not matter.
    expect(await run(envelope(patient('1'), coverage('beneficiary', 'Patient/1')))).toEqual(CLEAN);
  });

  it('one that is not carried is asked of the reference engine, as before', async () => {
    const data = envelope(coverage('beneficiary', 'Patient/2'), patient('1'));
    expect(await run(data)).toEqual({ issues: [], asked: ['Patient/2'] });
    expect(await run(data, 'unresolved')).toEqual({
      issues: ['fs1002 item.0.resource.beneficiary.reference'],
      asked: ['Patient/2'],
    });
  });

  it('is validated against the profile the reference requires of its target', async () => {
    expect(await run(envelope(coverage('holder', 'Patient/1'), patient('1', 'Ann')))).toEqual(
      CLEAN,
    );
    expect(await run(envelope(coverage('holder', 'Patient/1'), patient('1')))).toEqual({
      issues: [`fs1007 ${HOLDER_0}.reference`],
      asked: [],
    });
  });

  it('is found in a part too', async () => {
    const data = {
      resourceType: 'Envelope',
      item: [{ resource: coverage('holder', 'Patient/1') }, { part: [{ resource: patient('1') }] }],
    };
    expect(await run(data)).toEqual({ issues: [`fs1007 ${HOLDER_0}.reference`], asked: [] });
  });

  it('is found from a resource contained in a carried one', async () => {
    const inner = { ...coverage('holder', 'Patient/1'), id: 'in' };
    const data = envelope({ resourceType: 'Coverage', id: 'c', contained: [inner] }, patient('1'));
    expect(await run(data)).toEqual({
      issues: ['fs1007 item.0.resource.contained.0.holder.reference'],
      asked: [],
    });
  });

  it('its own references find what is carried beside it, while it is walked as a target', async () => {
    // Patient/1 has a name; its doctor, carried too, has none — so Patient/1 is not the
    // named patient the holder has to be.
    const one = { ...patient('1', 'Ann'), doctor: { reference: 'Doctor/d' } };
    const doctor = (name?: string) => ({
      resourceType: 'Doctor',
      id: 'd',
      ...(name && { name: [name] }),
    });
    const data = (d: unknown) => envelope(coverage('holder', 'Patient/1'), one, d);
    expect((await run(data(doctor('Bob')))).issues).toEqual([]);
    expect((await run(data(doctor()))).issues).toContain(`fs1007 ${HOLDER_0}.reference`);
  });
});

describe('a contained target has the carrier of its container', () => {
  it('its references find what is carried beside the container', async () => {
    // The holder is contained in the coverage; its doctor is carried beside the coverage.
    const holder = { ...patient('p', 'Ann'), doctor: { reference: 'Doctor/d' } };
    const data = (doctor: object) =>
      envelope({ ...coverage('holder', '#p'), contained: [holder] }, doctor);
    expect((await run(data({ resourceType: 'Doctor', id: 'd', name: ['Bob'] }))).issues).toEqual(
      [],
    );
    expect((await run(data({ resourceType: 'Doctor', id: 'd' }))).issues).toContain(
      `fs1007 ${HOLDER_0}.reference`,
    );
  });
});

describe('what is not a resource carried beside', () => {
  const other = (reference: string) => [
    envelope(coverage('holder', reference), patient('1')),
    envelope(coverage('holder', reference)),
  ];

  it('a reference that is not `Type/id` as written: a fragment, a version, an address', async () => {
    for (const reference of ['#1', 'Patient/1/_history/2', 'http://there/Patient/1']) {
      const [beside, alone] = other(reference);
      expect(await run(beside)).toEqual(await run(alone));
    }
    // The address and the version are asked of the reference engine.
    expect((await run(other('http://there/Patient/1')[0])).asked).toEqual([
      'http://there/Patient/1',
    ]);
  });

  it('several resources of that type and id: none of them is the target, and none is asked', async () => {
    // Neither the first nor the last of them: one has the name the holder needs, one not.
    const holder = coverage('holder', 'Patient/1');
    expect(await run(envelope(holder, patient('1'), patient('1', 'Ann')))).toEqual(CLEAN);
    expect(await run(envelope(holder, patient('1', 'Ann'), patient('1')))).toEqual(CLEAN);
  });

  it('one object carried twice is one resource', async () => {
    const one = patient('1');
    const data = envelope(coverage('holder', 'Patient/1'), one, one);
    expect(await run(data)).toEqual({ issues: [`fs1007 ${HOLDER_0}.reference`], asked: [] });
  });

  it('a resource without an id has no `Type/id`', async () => {
    const data = envelope(coverage('holder', 'Patient/1'), { resourceType: 'Patient' });
    expect((await run(data)).asked).toEqual(['Patient/1']);
    const odd = envelope(coverage('holder', 'Patient/undefined'), { resourceType: 'Patient' });
    expect((await run(odd)).asked).toEqual(['Patient/undefined']);
  });

  it('what the carrier contains', async () => {
    const data = {
      resourceType: 'Folder',
      contained: [patient('1')],
      item: [coverage('holder', 'Patient/1')],
    };
    expect((await run(data)).asked).toEqual(['Patient/1']);
    // What it carries, it carries.
    const carried = {
      resourceType: 'Folder',
      item: [coverage('holder', 'Patient/1'), patient('1')],
    };
    expect(await run(carried)).toEqual({ issues: ['fs1007 item.0.holder.reference'], asked: [] });
  });

  it('what a carried resource carries is its own', async () => {
    const data = envelope(coverage('holder', 'Patient/1'), envelope(patient('1')));
    expect((await run(data)).asked).toEqual(['Patient/1']);
    // And inside it, the same rule.
    const inner = envelope(envelope(coverage('holder', 'Patient/1'), patient('1')));
    expect(await run(inner)).toEqual({
      issues: ['fs1007 item.0.resource.item.0.resource.holder.reference'],
      asked: [],
    });
  });

  it('a resource that nothing carries has nothing beside it', async () => {
    expect((await run(coverage('holder', 'Patient/1'))).asked).toEqual(['Patient/1']);
  });
});

describe('a Bundle finds its entries by fullUrl, not by what it carries', () => {
  const bundle = (...entry: object[]) => ({ resourceType: 'Bundle', type: 'collection', entry });

  it('an entry without a fullUrl is not found by its type and id', async () => {
    const data = bundle({ resource: coverage('holder', 'Patient/1') }, { resource: patient('1') });
    expect((await run(data)).issues).not.toContain('fs1007 entry.0.resource.holder.reference');
  });

  it('an entry found by fullUrl does not get the resources carried beside the reference', async () => {
    // The envelope in the first entry carries a coverage and a doctor without a name. The
    // holder is an entry of the Bundle; its doctor `Doctor/d` is not that carried doctor.
    const holder = { ...patient('1', 'Ann'), doctor: { reference: 'Doctor/d' } };
    const data = bundle(
      {
        fullUrl: 'http://here/Envelope/e',
        resource: {
          ...envelope(coverage('holder', 'http://here/Patient/1'), {
            resourceType: 'Doctor',
            id: 'd',
          }),
          id: 'e',
        },
      },
      { fullUrl: 'http://here/Patient/1', resource: holder },
    );
    expect((await run(data)).issues).not.toContain(
      'fs1007 entry.0.resource.item.0.resource.holder.reference',
    );
  });
});
