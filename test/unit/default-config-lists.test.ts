// The defaults the validator assumes are entries of DEFAULT_CONFIG (DESIGN.md §14 rule 17):
// the packages it is meant to run with, the extension urls that stay warnings, the example
// hosts, the values a binding does not ask about. Each is replaced by a caller's settings.

import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_CONFIG,
  defaultPackagesFor,
  matchesUrl,
  validate,
  fromSchemas,
} from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

describe('defaultPackagesFor', () => {
  it('names the core, the HL7 extensions and the HL7 terminology package of a FHIR version, as the Java CLI', () => {
    expect(defaultPackagesFor('4.0.1')).toEqual([
      'hl7.fhir.r4.core#4.0.1',
      'hl7.fhir.uv.extensions.r4#5.2.0',
      'hl7.terminology.r4#6.2.0',
    ]);
    expect(defaultPackagesFor('4.3.0')).toEqual([
      'hl7.fhir.r4b.core#4.3.0',
      'hl7.fhir.uv.extensions.r4#5.2.0',
      'hl7.terminology.r4#6.2.0',
    ]);
    expect(defaultPackagesFor('5.0.0').slice(1)).toEqual([
      'hl7.fhir.uv.extensions.r5#5.2.0',
      'hl7.terminology.r5#6.2.0',
    ]);
    expect(defaultPackagesFor('3.0.2').slice(1)).toEqual([
      'hl7.fhir.uv.extensions.r3#5.2.0',
      'hl7.terminology.r3#6.2.0',
    ]);
  });

  it('a version with no entry names nothing', () => {
    expect(defaultPackagesFor('6.0.0')).toEqual([]);
  });

  it("a caller's map replaces the default one whole", () => {
    const settings = { defaultPackages: { '4.0': ['my.core#1.0.0'] } };
    expect(defaultPackagesFor('4.0.1', settings)).toEqual(['my.core#1.0.0']);
    expect(defaultPackagesFor('5.0.0', settings)).toEqual([]);
  });

  it('the list it returns is a copy', () => {
    defaultPackagesFor('4.0.1').push('x#1');
    expect(DEFAULT_CONFIG.defaultPackages['4.0']).toHaveLength(3);
  });

  it('an entry that is not name#version is refused', () => {
    expect(() =>
      defaultPackagesFor('4.0.1', { defaultPackages: { '4.0': ['no-version'] } }),
    ).toThrow();
  });
});

describe('matchesUrl', () => {
  it('url is the whole url, prefix its start, contains a part of it', () => {
    expect(matchesUrl([{ url: 'http://a.org/x' }], 'http://a.org/x')).toBe(true);
    expect(matchesUrl([{ url: 'http://a.org/x' }], 'http://a.org/xy')).toBe(false);
    expect(matchesUrl([{ prefix: 'http://a.org/' }], 'http://a.org/x')).toBe(true);
    expect(matchesUrl([{ prefix: 'http://a.org/' }], 'http://b.org/a.org/')).toBe(false);
    // a prefix names what comes after it: the prefix alone is not matched
    expect(matchesUrl([{ prefix: 'http://a.org/' }], 'http://a.org/')).toBe(false);
    expect(matchesUrl([{ contains: 'a.org' }], 'http://b.org/a.org/x')).toBe(true);
    expect(matchesUrl([], 'http://a.org/x')).toBe(false);
  });
});

describe('the lists are checked when settings are read', () => {
  const run = (settings: Record<string, unknown>) =>
    validate({ resolve: fromSchemas(() => undefined), settings }, [], { resourceType: 'Basic' });

  it('a url entry with two fields, or none, is refused', async () => {
    await expect(
      run({ extensionsWithoutDefinition: [{ url: 'a', prefix: 'b' }] }),
    ).rejects.toThrow();
    await expect(run({ exampleExtensionUrls: [{}] })).rejects.toThrow();
  });

  it('a binding exception without its fields is refused', async () => {
    await expect(run({ bindingExceptions: [{ valueSet: 'x' }] })).rejects.toThrow();
  });

  it('the defaults themselves are accepted', async () => {
    const r = await run({
      defaultPackages: DEFAULT_CONFIG.defaultPackages,
      extensionsWithoutDefinition: DEFAULT_CONFIG.extensionsWithoutDefinition,
      crossVersionExtensions: DEFAULT_CONFIG.crossVersionExtensions,
      exampleExtensionUrls: DEFAULT_CONFIG.exampleExtensionUrls,
      bindingExceptions: DEFAULT_CONFIG.bindingExceptions,
    });
    expect(r).toBeDefined();
  });
});

describe('crossVersionExtensions: the default list and its form', () => {
  it('the defaults name the versions of FHIR, as prefixes', () => {
    expect(DEFAULT_CONFIG.crossVersionExtensions).toContainEqual({
      prefix: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-',
    });
  });

  it('a mistyped entry is refused', async () => {
    await expect(
      validate(
        { resolve: () => undefined, settings: { crossVersionExtensions: [{ prefix: 1 }] } },
        [],
        {
          resourceType: 'Basic',
        },
      ),
    ).rejects.toThrow();
  });
});

// An extension is looked up only where the walk has a schema for its host: on the R4 core.
const R4 = packageFixturesAvailable('hl7.fhir.r4.core');
const r4Map = R4 ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
const r4 = (ref: string) => r4Map.get(ref);

describe.skipIf(!R4)(
  'crossVersionExtensions: an element of another FHIR version is not judged',
  () => {
    const XVER = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.contact.role';
    const data = {
      resourceType: 'Basic',
      extension: [
        { url: XVER, valueString: 'a' },
        { url: 'http://unknown.org/fhir/StructureDefinition/x', valueString: 'a' },
      ],
    };
    const run = (settings: Record<string, unknown>) =>
      validate({ resolve: fromSchemas(r4), settings }, [], data);
    const codes = (r: Awaited<ReturnType<typeof run>>) =>
      r.issues
        .filter((i) => i.code.startsWith('fs11'))
        .map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`);

    it('by default it is notChecked, not fs1101, with errorOnUnknownExtension too', async () => {
      const r = await run({ errorOnUnknownExtension: true });
      expect(codes(r)).toEqual(['fs1101 error extension.1']);
      expect(r.notChecked?.some((n) => n.rule === 'extension' && n.key === XVER)).toBe(true);
    });

    it("a caller's empty list makes it an unknown extension again", async () => {
      const r = await run({ errorOnUnknownExtension: true, crossVersionExtensions: [] });
      expect(codes(r)).toEqual(['fs1101 error extension.0', 'fs1101 error extension.1']);
    });

    it("a caller's list replaces the default one: another prefix is not judged", async () => {
      const r = await run({
        errorOnUnknownExtension: true,
        crossVersionExtensions: [{ prefix: 'http://unknown.org/' }],
      });
      expect(codes(r)).toEqual(['fs1101 error extension.0']);
    });
  },
);

describe.skipIf(!R4)(
  'extensionsWithoutDefinition: the definitions the Java validator builds itself',
  () => {
    it('instance-name and instance-description stay warnings with errorOnUnknownExtension', async () => {
      const r = await validate(
        { resolve: fromSchemas(r4), settings: { errorOnUnknownExtension: true } },
        [],
        {
          resourceType: 'Basic',
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/instance-name', valueString: 'a' },
            {
              url: 'http://hl7.org/fhir/StructureDefinition/instance-description',
              valueString: 'a',
            },
          ],
        },
      );
      expect(
        r.issues.filter((i) => i.code.startsWith('fs11')).map((i) => `${i.code} ${i.severity}`),
      ).toEqual(['fs1101 warning', 'fs1101 warning']);
    });
  },
);

describe('a list setting is a list; null is a mistake, not the default', () => {
  const run = (settings: Record<string, unknown>) =>
    validate({ resolve: fromSchemas(() => undefined), settings }, [], { resourceType: 'Basic' });
  const exception = DEFAULT_CONFIG.bindingExceptions[0] as Record<string, unknown>;

  it('values given as a string are refused, not spread into letters', async () => {
    await expect(run({ bindingExceptions: [{ ...exception, values: 'json' }] })).rejects.toThrow(
      'must be a list',
    );
  });

  it('a package list given as a string is refused', () => {
    expect(() =>
      defaultPackagesFor('4.0', { defaultPackages: { '4.0': 'abc#1' } } as never),
    ).toThrow('must be a list');
  });

  it('beforeFhirVersion must be a string', async () => {
    await expect(
      run({ bindingExceptions: [{ ...exception, beforeFhirVersion: 6 }] }),
    ).rejects.toThrow('beforeFhirVersion');
  });

  it('null in place of a list is refused, for every list', async () => {
    for (const key of [
      'extensionsWithoutDefinition',
      'crossVersionExtensions',
      'exampleExtensionUrls',
      'bindingExceptions',
      'skip',
      'severity',
      'replace',
    ]) {
      await expect(run({ [key]: null })).rejects.toThrow();
    }
    expect(() => defaultPackagesFor('4.0', { defaultPackages: null } as never)).toThrow();
  });
});
