import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// References between the entries of a Bundle. The reference validator (Java 7.0.10) was
// run on every shape below; its answers are in the comments. DESIGN.md §5.14.
//
//  - A reference resolves by the rules of Bundle: an absolute one is the fullUrl of an
//    entry; a relative one is taken from the base of the fullUrl of the entry it is
//    written in; `/_history/v` picks the entry whose `meta.versionId` is `v`.
//  - Resolved to SEVERAL entries: fs1004, an error.
//  - A RELATIVE reference resolved to none, while entries of that type and id are there:
//    fs1005, a warning.
//  - The same type and id under different fullUrls is not a finding by itself.

const R4 = 'hl7.fhir.r4.core';
const available = packageFixturesAvailable(R4);
const schemas: FHIRSchema[] = available ? loadPackageFixtures(R4) : [];
const map = buildResolverMap(schemas);
const resolve = (ref: string) => map.get(ref);

const A = 'http://a.example.org/fhir/';
const B = 'http://b.example.org/fhir/';
const C = 'http://c.example.org/fhir/';

type Entry = { fullUrl?: string; resource: Record<string, unknown> };
const bundle = (...entry: Entry[]) => ({ resourceType: 'Bundle', type: 'collection', entry });
const patient = (fullUrl: string | undefined, versionId?: string): Entry => ({
  ...(fullUrl === undefined ? {} : { fullUrl }),
  resource: { resourceType: 'Patient', id: '1', ...(versionId ? { meta: { versionId } } : {}) },
});
const observation = (fullUrl: string, reference: string): Entry => ({
  fullUrl,
  resource: {
    resourceType: 'Observation',
    id: 'o1',
    status: 'final',
    code: { text: 'x' },
    subject: { reference },
  },
});
const SUBJECT = 'entry.0.resource.subject.reference';

const check = async (data: unknown, settings?: ValidateSettings) =>
  validate({ resolve: fromSchemas(resolve), settings }, [], data, { fhirpath: false });
const run = async (data: unknown, settings?: ValidateSettings) =>
  (await check(data, settings)).issues.map((i) => `${i.severity} ${i.code} ${i.path.join('.')}`);
// The references left for the caller to answer (bindings are deferred too: not ours here).
const deferredReferences = async (data: unknown) =>
  ((await check(data)).deferred ?? []).flatMap((d) =>
    d.type === 'reference' ? [d.reference] : [],
  );

describe.skipIf(!available)('a Bundle: the same type and id in two entries', () => {
  it('under different fullUrls is not a finding (Java: nothing)', async () => {
    expect(await run(bundle(patient(`${A}Patient/1`), patient(`${B}Patient/1`)))).toEqual([]);
    expect(await run(bundle(patient('urn:uuid:p-a'), patient('urn:uuid:p-b')))).toEqual([]);
  });

  it('a relative reference from the base of one of them resolves to that one', async () => {
    // Java: nothing — `Patient/1` written under base A is `A/Patient/1`.
    const data = bundle(
      observation(`${A}Observation/o1`, 'Patient/1'),
      patient(`${A}Patient/1`),
      patient(`${B}Patient/1`),
    );
    expect(await run(data)).toEqual([]);
    expect(await deferredReferences(data)).toEqual([]);
  });
});

describe.skipIf(!available)('entries whose fullUrl is itself relative', () => {
  // `fullUrl: "Patient/1"` is not valid (fs1003; Java: "fullUrl must be an absolute URL")
  // and is published all the same. The base of such an entry is empty, so `Patient/1`
  // written in it is the fullUrl of the other entry. Java: no warning about the reference.
  const data = bundle(observation('Observation/o1', 'Patient/1'), patient('Patient/1'));

  it('a relative reference is the fullUrl of the other entry: resolved', async () => {
    expect(await run(data)).toEqual([
      'error fs1003 entry.0.fullUrl',
      'error fs1003 entry.1.fullUrl',
    ]);
    expect(await deferredReferences(data)).toEqual([]);
  });

  it('…and not under a real base', async () => {
    const mixed = bundle(observation(`${A}Observation/o1`, 'Patient/1'), patient('Patient/1'));
    expect(await run(mixed)).toEqual([`warning fs1005 ${SUBJECT}`, 'error fs1003 entry.1.fullUrl']);
  });
});

describe.skipIf(!available)('a relative reference that resolves to no entry: fs1005', () => {
  it('entries of that type and id under another base: a warning (Java: warnings)', async () => {
    const one = bundle(observation(`${C}Observation/o1`, 'Patient/1'), patient(`${A}Patient/1`));
    expect(await run(one)).toEqual([`warning fs1005 ${SUBJECT}`]);
    const two = bundle(
      observation(`${C}Observation/o1`, 'Patient/1'),
      patient(`${A}Patient/1`),
      patient(`${B}Patient/1`),
    );
    // One finding for the reference, however many entries are alike.
    expect(await run(two)).toEqual([`warning fs1005 ${SUBJECT}`]);
  });

  it('says where the reference points and which entries are alike', async () => {
    const result = await check(
      bundle(
        observation(`${C}Observation/o1`, 'Patient/1'),
        patient(`${A}Patient/1`),
        patient(`${B}Patient/1`),
      ),
    );
    const issue = result.issues[0];
    expect({ expected: issue?.expected, got: issue?.got }).toEqual({
      expected: `${C}Patient/1`,
      got: 'Patient/1',
    });
    expect(issue?.message).toContain('1, 2');
    // The warning does not make the Bundle invalid.
    expect(result.valid).toBe(true);
  });

  it('the holder has no REST base (a urn): the reference names no entry', async () => {
    const data = bundle(observation('urn:uuid:o1', 'Patient/1'), patient(`${A}Patient/1`));
    expect(await run(data)).toEqual([`warning fs1005 ${SUBJECT}`]);
  });

  it('the version asked for is not there', async () => {
    // Java: warnings. Version 3 of Patient/1 is not in the Bundle; 1 and 2 are.
    const data = bundle(
      observation(`${A}Observation/o1`, 'Patient/1/_history/3'),
      patient(`${A}Patient/1`, '1'),
      patient(`${A}Patient/1`, '2'),
    );
    expect(await run(data)).toEqual([`warning fs1005 ${SUBJECT}`]);
  });

  it('a reference inside a contained resource takes the base of the entry', async () => {
    const data = bundle(
      {
        fullUrl: `${C}Observation/o1`,
        resource: {
          resourceType: 'Observation',
          id: 'o1',
          status: 'final',
          code: { text: 'x' },
          contained: [{ resourceType: 'Specimen', id: 's1', subject: { reference: 'Patient/1' } }],
          specimen: { reference: '#s1' },
        },
      },
      patient(`${A}Patient/1`),
    );
    expect(await run(data)).toEqual([
      'warning fs1005 entry.0.resource.contained.0.subject.reference',
    ]);
  });

  it('no entry of that type and id: nothing — the target is simply elsewhere', async () => {
    const data = bundle(observation(`${C}Observation/o1`, 'Patient/2'), patient(`${A}Patient/1`));
    expect(await run(data)).toEqual([]);
  });

  it('an absolute reference that matches no fullUrl: nothing (Java: nothing)', async () => {
    const data = bundle(
      observation(`${A}Observation/o1`, `${C}Patient/1`),
      patient(`${A}Patient/1`),
      patient(`${B}Patient/1`),
    );
    expect(await run(data)).toEqual([]);
  });

  it('a fullUrl that itself names a version is found as it is written', async () => {
    // bdl-8 forbids such a fullUrl, and it does not end with the type and id (fs1008,
    // Java says both); the reference to it is not the thing to report.
    const data = bundle(observation(`${A}Observation/o1`, 'Patient/1/_history/2'), {
      fullUrl: `${A}Patient/1/_history/2`,
      resource: { resourceType: 'Patient', id: '1', meta: { versionId: '2' } },
    });
    expect(await run(data)).toEqual(['error fs1008 entry.1.fullUrl']);
    expect(await deferredReferences(data)).toEqual([]);
  });

  it('a fragment is not a reference to an entry', async () => {
    const data = bundle(observation(`${C}Observation/o1`, '#1'), patient(`${A}Patient/1`));
    expect((await run(data)).filter((line) => line.includes('fs100'))).toEqual([]);
  });
});

describe.skipIf(!available)('a reference that resolves to several entries: fs1004', () => {
  const versions = [patient(`${A}Patient/1`, '1'), patient(`${A}Patient/1`, '2')];

  it('one fullUrl, two versions, the reference names none: an error (Java: an error)', async () => {
    const relative = bundle(observation(`${A}Observation/o1`, 'Patient/1'), ...versions);
    expect(await run(relative)).toEqual([`error fs1004 ${SUBJECT}`]);
    const absolute = bundle(observation(`${B}Observation/o1`, `${A}Patient/1`), ...versions);
    expect(await run(absolute)).toEqual([`error fs1004 ${SUBJECT}`]);
  });

  it('one of the two states no version: still several', async () => {
    const data = bundle(
      observation(`${A}Observation/o1`, 'Patient/1'),
      patient(`${A}Patient/1`, '1'),
      patient(`${A}Patient/1`),
    );
    expect(await run(data)).toEqual([`error fs1004 ${SUBJECT}`]);
  });

  it('says which fullUrl and which entries', async () => {
    const result = await check(bundle(observation(`${A}Observation/o1`, 'Patient/1'), ...versions));
    const issue = result.issues[0];
    expect({ expected: issue?.expected, got: issue?.got }).toEqual({
      expected: `${A}Patient/1`,
      got: 'Patient/1',
    });
    expect(issue?.message).toContain('1, 2');
    expect(result.valid).toBe(false);
  });

  it('`/_history/v` picks the entry of that version (Java: nothing)', async () => {
    const relative = bundle(observation(`${A}Observation/o1`, 'Patient/1/_history/2'), ...versions);
    expect(await run(relative)).toEqual([]);
    const absolute = bundle(
      observation(`${B}Observation/o1`, `${A}Patient/1/_history/1`),
      ...versions,
    );
    expect(await run(absolute)).toEqual([]);
  });

  it('the target at hand is the entry of that version: its type is checked', async () => {
    // Version 2 under that fullUrl is an Organization: not a subject of an Observation.
    const data = bundle(
      observation(`${A}Observation/o1`, 'Patient/1/_history/2'),
      patient(`${A}Patient/1`, '1'),
      {
        fullUrl: `${A}Patient/1`,
        resource: { resourceType: 'Organization', id: '1', meta: { versionId: '2' } },
      },
    );
    expect((await run(data)).filter((line) => line.includes('fs1001'))).toEqual([
      `error fs1001 ${SUBJECT}`,
    ]);
    const first = bundle(
      observation(`${A}Observation/o1`, 'Patient/1/_history/1'),
      patient(`${A}Patient/1`, '1'),
      {
        fullUrl: `${A}Patient/1`,
        resource: { resourceType: 'Organization', id: '1', meta: { versionId: '2' } },
      },
    );
    expect((await run(first)).filter((line) => line.includes('fs1001'))).toEqual([]);
  });

  it('several entries: none of them is the target at hand — its type is not judged', async () => {
    // The first entry under that fullUrl is an Organization. Which of the two is meant is
    // not known: fs1004 says so, and nothing is said about the type of either. That the
    // Organization sits under the address of a Patient is its own finding (fs1008).
    const data = bundle(
      observation(`${A}Observation/o1`, 'Patient/1'),
      {
        fullUrl: `${A}Patient/1`,
        resource: { resourceType: 'Organization', id: '1', meta: { versionId: '1' } },
      },
      patient(`${A}Patient/1`, '2'),
    );
    expect(await run(data)).toEqual([`error fs1004 ${SUBJECT}`, 'error fs1008 entry.1.fullUrl']);
  });

  it('several entries: the reference is in the Bundle — it is not deferred', async () => {
    const data = bundle(observation(`${A}Observation/o1`, 'Patient/1'), ...versions);
    expect(await deferredReferences(data)).toEqual([]);
    // A reference that names no entry is the caller's to answer.
    const outside = bundle(observation(`${A}Observation/o1`, 'Patient/2'), ...versions);
    expect(await deferredReferences(outside)).toEqual(['Patient/2']);
  });
});

describe.skipIf(!available)('the Bundle rule', () => {
  const alike = bundle(observation(`${C}Observation/o1`, 'Patient/1'), patient(`${A}Patient/1`));
  const several = bundle(
    observation(`${A}Observation/o1`, 'Patient/1'),
    patient(`${A}Patient/1`, '1'),
    patient(`${A}Patient/1`, '2'),
  );

  it('`skip` of the rule `bundle` switches both findings off', async () => {
    const skip = { skip: [{ rule: 'bundle' as const }] };
    expect(await run(alike, skip)).toEqual([]);
    expect(await run(several, skip)).toEqual([]);
  });

  it('`severity` applies to both', async () => {
    const information = { severity: [{ rule: 'bundle' as const, level: 'information' as const }] };
    expect(await run(alike, information)).toEqual([`information fs1005 ${SUBJECT}`]);
    expect(await run(several, information)).toEqual([`information fs1004 ${SUBJECT}`]);
  });

  it('a reference written inside a nested Bundle is not matched against the outer entries', async () => {
    // Java: nothing — the nested Bundle is a resource of its own, and has no Patient/1.
    const inner = bundle(observation(`${C}Observation/o1`, 'Patient/1'));
    const nested = bundle(
      { fullUrl: `${C}Bundle/b1`, resource: { id: 'b1', ...inner } },
      patient(`${A}Patient/1`),
    );
    expect(await run(nested)).toEqual([]);
  });

  it('a nested Bundle is checked among its own entries, once', async () => {
    const nested = bundle(
      { fullUrl: `${C}Bundle/b1`, resource: { id: 'b1', ...alike } },
      patient(`${A}Patient/1`),
    );
    expect(await run(nested)).toEqual([
      'warning fs1005 entry.0.resource.entry.0.resource.subject.reference',
    ]);
  });
});
