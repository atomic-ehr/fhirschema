import { describe, expect, it } from 'bun:test';
import { caseFcm, xverFor, xverReport, xverWarnings } from '../../scripts/official-suite';
import { crossVersionFixture } from '../../scripts/prepare-fixtures';
import { crossVersionPackageOf, DEFAULT_CONFIG } from '../../src/index';
import { packageAvailable } from '../support/sd';

// The official-suite runner and the cross-version tables (FHIR-83, review chba-8/9, cgnq-6):
// the resolver is the case's ctx.fcm, not a side door; the package is the one the case's
// settings name; a missing table is said out loud; the fixture builder takes the package
// from crossVersionPackageOf — DEFAULT_CONFIG is the one place it is written.

const URL = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-MedicationRequest.doNotPerform';
const TABLES =
  packageAvailable('hl7.fhir.r4.core') && packageAvailable('hl7.fhir.xver-extensions@0.1.0');

describe('prepare-fixtures: the package of the tables', () => {
  it('is crossVersionPackageOf(settings), not a copy of it', () => {
    const pkg = crossVersionFixture();
    expect(`${pkg.id}#${pkg.version}`).toBe(crossVersionPackageOf());
    expect(`${pkg.id}#${pkg.version}`).toBe(DEFAULT_CONFIG.crossVersionPackage);
    expect(pkg.keep).toEqual(['other']);
    const mine = crossVersionFixture({ crossVersionPackage: 'my.xver#1.2.3' });
    expect([mine.id, mine.version, mine.url]).toEqual([
      'my.xver',
      '1.2.3',
      'https://packages.simplifier.net/my.xver/1.2.3',
    ]);
  });
});

describe.skipIf(!TABLES)('official-suite: cross-version extensions through ctx.fcm', () => {
  it('the case manager answers a cross-version url (the resolver is in ctx.fcm)', async () => {
    const fcm = await caseFcm('4.0', {});
    const entry = await fcm.resolveEntry(URL);
    expect(entry.url).toBe(URL);
    expect(((await fcm.read(entry)) as { type?: string }).type).toBe('Extension');
  });

  it("the tables are those of the case's crossVersionPackage; missing ones are a warning", async () => {
    const before = xverWarnings.length;
    expect(xverFor('4.0', { crossVersionPackage: 'no.such.xver#9.9.9' })).toBeUndefined();
    expect(xverWarnings.slice(before)).toEqual([
      expect.stringContaining('no tables of no.such.xver#9.9.9'),
    ]);
    // Asked again: one warning per package and version.
    xverFor('4.0', { crossVersionPackage: 'no.such.xver#9.9.9' });
    expect(xverWarnings.length).toBe(before + 1);
    // A case without tables has a manager that knows nothing — not the default package.
    const fcm = await caseFcm('4.0', { crossVersionPackage: 'no.such.xver#9.9.9' });
    await expect(fcm.resolveEntry(URL)).rejects.toThrow();
  });

  it("the resolvers' report is collected for printing", async () => {
    await caseFcm('4.0', {});
    expect(Array.isArray(xverReport())).toBe(true);
  });
});

describe('crossVersionExtensions: the urls fcm builds definitions for', () => {
  it('every default prefix is a url form of fcm DEFAULT_XVER_URL', async () => {
    const { DEFAULT_XVER_URL } = await import('@atomic-ehr/fhir-canonical-manager');
    for (const m of DEFAULT_CONFIG.crossVersionExtensions) {
      expect('prefix' in m).toBe(true);
      expect(DEFAULT_XVER_URL.test(`${(m as { prefix: string }).prefix}Patient.gender`)).toBe(true);
    }
  });
});
