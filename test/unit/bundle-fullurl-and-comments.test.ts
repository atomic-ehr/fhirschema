import { describe, expect, it } from 'bun:test';
import { type ValidateSettings, validate } from '../../src/index';
import { packageAvailable, packageContext } from '../support/sd';

// Two places where the reference validator is the measure (run, not read):
//  - `Bundle.entry.fullUrl` is absolute when it is `scheme:rest` — `uin:uuid:…` too;
//  - `fhir_comments` is a property FHIR JSON does not have: an unknown element.
// DESIGN.md §15.

const R4 = 'hl7.fhir.r4.core';
const available = packageAvailable(R4);

const run = async (data: unknown, settings?: ValidateSettings) => {
  const ctx = await packageContext([R4], [], {
    fhirpath: false,
    ...(settings ? { settings } : {}),
  });
  const result = await validate(ctx, data);
  return result.issues.map((i) => `${i.code} ${i.path.join('.')}`);
};

describe.skipIf(!available)('Bundle.entry.fullUrl is an absolute URI', () => {
  const bundle = (...fullUrls: unknown[]) => ({
    resourceType: 'Bundle',
    type: 'collection',
    entry: fullUrls.map((fullUrl, i) => ({
      ...(fullUrl === undefined ? {} : { fullUrl }),
      resource: { resourceType: 'Basic', id: `b${i}`, code: { text: 'x' } },
    })),
  });

  it('any scheme followed by something is absolute', async () => {
    expect(
      await run(
        bundle(
          'http://example.org/fhir/Basic/b0',
          'https://example.org/fhir/Basic/b1',
          'urn:uuid:0c3151bd-1cbf-4d64-b04d-cd9187a4c6e0',
          'urn:oid:1.2.3.4',
          'uin:uuid:0c3151bd-1cbf-4d64-b04d-cd9187a4c6e1',
          'mailto:someone@example.org',
        ),
      ),
    ).toEqual([]);
  });

  it('a relative reference, a bare id, a scheme with nothing after it: fs1003', async () => {
    expect(await run(bundle('Basic/b0', 'b1', 'urn:', '/fhir/Basic/b3'))).toEqual([
      'fs1003 entry.0.fullUrl',
      'fs1003 entry.1.fullUrl',
      'fs1003 entry.2.fullUrl',
      'fs1003 entry.3.fullUrl',
    ]);
  });

  // RFC 3986 §3.1: the scheme is case-insensitive (FHIR-108) — one test of an absolute
  // URI for the validator and the converter (`isAbsoluteUri`).
  it('the scheme is case-insensitive', async () => {
    expect(
      await run(
        bundle(
          'HTTP://example.org/fhir/Basic/b0',
          'HTTPS://example.org/fhir/Basic/b1',
          'URN:uuid:0c3151bd-1cbf-4d64-b04d-cd9187a4c6e0',
        ),
      ),
    ).toEqual([]);
  });

  it('an empty fullUrl is a wrong uri, reported once', async () => {
    expect(await run(bundle(''))).toEqual(['fs120 entry.0.fullUrl']);
  });

  it('no fullUrl at all is not this rule', async () => {
    expect(await run(bundle(undefined))).toEqual([]);
  });

  it('the rule can be switched off', async () => {
    expect(await run(bundle('Basic/b0'), { skip: [{ rule: 'bundle' }] })).toEqual([]);
  });
});

describe.skipIf(!available)('fhir_comments is an unknown element', () => {
  const patient = (more: Record<string, unknown>) => ({ resourceType: 'Patient', ...more });

  it('at the root of a resource', async () => {
    expect(await run(patient({ fhir_comments: ['a comment'] }))).toEqual(['fs201 fhir_comments']);
  });

  it('inside an element and next to a primitive', async () => {
    expect(
      await run(
        patient({
          name: [{ family: 'Shaw', fhir_comments: ['about the name'] }],
          birthDate: '1970-01-01',
          _birthDate: { fhir_comments: ['about the date'] },
        }),
      ),
    ).toEqual(['fs201 name.0.fhir_comments', 'fs201 _birthDate.fhir_comments']);
  });

  it('whatever it holds', async () => {
    for (const value of ['text', ['text'], [true], {}, null]) {
      expect(await run(patient({ fhir_comments: value }))).toEqual(['fs201 fhir_comments']);
    }
  });

  it('goes with the other unknown elements when they are switched off', async () => {
    const data = patient({ fhir_comments: ['a comment'], nope: 1 });
    expect(await run(data)).toEqual(['fs201 fhir_comments', 'fs201 nope']);
    expect(await run(data, { skip: [{ rule: 'unknown-element' }] })).toEqual([]);
  });
});
