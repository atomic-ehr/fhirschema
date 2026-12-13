// fetchMissing (DESIGN.md §11.2 "Fetching what is missing"): no network — every request
// goes to a fetch of the test, which serves a package catalog, `.tgz` packages built here
// and plain StructureDefinitions.

import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { StructureDefinition } from '../../src/converter/types';
import {
  createFetcher,
  createRegistry,
  fetchMissing,
  readPackage,
  refsOfData,
  refsOfSchema,
  translate,
  untar,
  validate,
} from '../../src/index';
import { loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

const CATALOG = 'https://catalog.test/packages';

// --- a tar writer, enough for the reader -------------------------------------------------

function tarOf(
  files: Record<string, string>,
  opts: { longName?: boolean; prefixed?: boolean } = {},
): Uint8Array {
  const enc = new TextEncoder();
  const blocks: Uint8Array[] = [];
  const header = (full: string, size: number, type: string) => {
    const h = new Uint8Array(512);
    // ustar: the directory may go to the prefix field (345), the name keeps the rest.
    const cut = opts.prefixed ? full.lastIndexOf('/') : -1;
    const name = cut > 0 ? full.slice(cut + 1) : full;
    if (cut > 0) h.set(enc.encode(full.slice(0, cut)), 345);
    h.set(enc.encode(name.slice(0, 100)), 0);
    h.set(enc.encode('0000644\0'), 100);
    h.set(enc.encode(`${size.toString(8).padStart(11, '0')}\0`), 124);
    h.set(enc.encode('        '), 148);
    h[156] = type.charCodeAt(0);
    h.set(enc.encode('ustar\0'), 257);
    let sum = 0;
    for (const b of h) sum += b;
    h.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
    return h;
  };
  const pad = (data: Uint8Array) => {
    const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
    out.set(data);
    return out;
  };
  for (const [name, text] of Object.entries(files)) {
    const data = enc.encode(text);
    if (opts.longName && name.length > 0) {
      const n = enc.encode(name);
      blocks.push(header('././@LongLink', n.length, 'L'), pad(n));
      blocks.push(header('ignored', data.length, '0'), pad(data));
    } else {
      blocks.push(header(name, data.length, '0'), pad(data));
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

const tgzOf = (files: Record<string, string>, opts?: { longName?: boolean }) =>
  new Uint8Array(gzipSync(tarOf(files, opts)));

// --- definitions -------------------------------------------------------------------------

const BASE = 'http://example.org/fhir/StructureDefinition/base-patient';
const PROFILE = 'http://example.org/fhir/StructureDefinition/my-patient';
const EXT = 'http://example.org/fhir/StructureDefinition/my-ext';

const sd = (over: Partial<StructureDefinition> & { url: string }): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    name: over.url.split('/').pop(),
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    derivation: 'constraint',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    fhirVersion: '4.0.1',
    differential: { element: [{ id: 'Patient', path: 'Patient' }] },
    ...over,
  }) as StructureDefinition;

const baseSd = sd({
  url: BASE,
  version: '1.0.0',
  differential: {
    element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.gender', path: 'Patient.gender', min: 1 },
    ],
  },
});
const profileSd = sd({
  url: PROFILE,
  version: '2.0.0',
  baseDefinition: BASE,
  differential: {
    element: [
      { id: 'Patient', path: 'Patient' },
      {
        id: 'Patient.extension',
        path: 'Patient.extension',
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      },
      {
        id: 'Patient.extension:mine',
        path: 'Patient.extension',
        sliceName: 'mine',
        type: [{ code: 'Extension', profile: [EXT] }],
      },
    ],
  },
});
const extSd = sd({
  url: EXT,
  version: '1.0.0',
  kind: 'complex-type',
  type: 'Extension',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
  context: [{ type: 'element', expression: 'Patient' }],
  differential: {
    element: [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.url', path: 'Extension.url', fixedUri: EXT },
    ],
  },
} as Partial<StructureDefinition> & { url: string });

const pkgFiles = (
  name: string,
  version: string,
  deps: Record<string, string>,
  sds: StructureDefinition[],
) => ({
  'package/package.json': JSON.stringify({ name, version, dependencies: deps }),
  ...Object.fromEntries(
    sds.map((d) => [`package/StructureDefinition-${d.name}.json`, JSON.stringify(d)]),
  ),
  'package/other/ignored.json': JSON.stringify(baseSd),
  'package/ValueSet-x.json': JSON.stringify({
    resourceType: 'ValueSet',
    url: 'http://example.org/vs',
  }),
});

// One "server": catalog + packages + plain urls. Counts every request.
function server(opts: {
  catalog?: Record<string, Array<{ name: string; version: string; fhirVersion?: string }>>;
  packages?: Record<string, Uint8Array>;
  urls?: Record<string, unknown>;
  redirects?: Record<string, string>;
  bytes?: Record<string, Uint8Array>;
}) {
  const requests: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push(url);
    if (url.startsWith(`${CATALOG}/catalog?canonical=`)) {
      const canonical = decodeURIComponent(url.slice(`${CATALOG}/catalog?canonical=`.length));
      return Response.json(opts.catalog?.[canonical] ?? []);
    }
    if (url.startsWith(`${CATALOG}/`)) {
      const key = url.slice(CATALOG.length + 1).replace('/', '#');
      const bytes = opts.packages?.[key] ?? opts.bytes?.[key];
      return bytes ? new Response(bytes) : new Response('no', { status: 404 });
    }
    const to = opts.redirects?.[url];
    if (to) return new Response(null, { status: 301, headers: { location: to } });
    if (url in (opts.urls ?? {})) return Response.json(opts.urls?.[url]);
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

// The core is loaded: a definition of the core (a type) is known, nothing else is.
const CORE_TYPE = /^http:\/\/hl7\.org\/fhir\/StructureDefinition\/[A-Z]/;
const nothingKnown = (ref: string) =>
  CORE_TYPE.test(ref) ? ({ url: ref } as unknown as ReturnType<typeof translate>) : undefined;

// --- the tar reader ----------------------------------------------------------------------

describe('untar / readPackage', () => {
  it('reads the files of a tar archive', () => {
    const files = untar(tarOf({ 'package/a.json': '{"a":1}', 'package/b.json': 'xy' }));
    expect(files.map((f) => f.name)).toEqual(['package/a.json', 'package/b.json']);
    expect(new TextDecoder().decode(files[1]?.data)).toBe('xy');
  });

  it('a GNU long name is the name of the next file', () => {
    const long = `package/${'x'.repeat(120)}.json`;
    const files = untar(tarOf({ [long]: '{}' }, { longName: true }));
    expect(files.map((f) => f.name)).toEqual([long]);
  });

  it('a ustar prefix is the directory of the name', () => {
    const files = untar(tarOf({ 'package/a.json': '{}' }, { prefixed: true }));
    expect(files.map((f) => f.name)).toEqual(['package/a.json']);
  });

  it('takes the dependencies and only the StructureDefinitions at the top of package/', async () => {
    const pkg = await readPackage(
      tgzOf(pkgFiles('p', '1.0.0', { q: '2.0.0' }, [profileSd])),
      'p',
      '1.0.0',
    );
    expect(pkg?.dependencies).toEqual({ q: '2.0.0' });
    expect(pkg?.definitions.map((d) => d.url)).toEqual([PROFILE]);
  });

  it('a file that is not gzip is no package', async () => {
    expect(await readPackage(new Uint8Array([1, 2, 3]), 'p', '1')).toBeUndefined();
  });
});

// --- what is asked -----------------------------------------------------------------------

describe('what fetchMissing looks for', () => {
  it('meta.profile and extension urls of the resource and of every resource in it', () => {
    const refs = refsOfData({
      resourceType: 'Bundle',
      meta: { profile: ['http://a/p1'] },
      extension: [{ url: 'http://a/e1' }, { url: 'relative' }],
      entry: [
        {
          resource: {
            resourceType: 'Patient',
            meta: { profile: ['http://a/p2'] },
            name: [{ extension: [{ url: 'http://a/e2' }] }],
          },
        },
      ],
    });
    expect(refs).toEqual(['http://a/p1', 'http://a/e1', 'http://a/p2', 'http://a/e2']);
  });

  it('base, profiles, elementReference.profile and the url of extension slices', () => {
    const refs = refsOfSchema(translate(profileSd));
    expect(refs).toEqual([BASE, EXT]);
  });

  it('a profile of a type and the profile of an element reference are asked too', () => {
    const refs = refsOfSchema({
      url: 'http://a/s',
      elements: {
        a: { profiles: [{ schema: 'http://a/type-profile', path: 'x' }] },
        b: { elementReference: { profile: { schema: 'http://a/element-profile', path: 'y' } } },
      },
    } as unknown as ReturnType<typeof translate>);
    expect(refs).toEqual(['http://a/type-profile', 'http://a/element-profile']);
  });
});

// --- sources -----------------------------------------------------------------------------

describe('fetchMissing: the package catalog', () => {
  const packages = {
    'my.ig#2.0.0': tgzOf(pkgFiles('my.ig', '2.0.0', { 'base.ig': '1.0.0' }, [profileSd, extSd])),
    'base.ig#1.0.0': tgzOf(pkgFiles('base.ig', '1.0.0', {}, [baseSd])),
  };
  const catalog = {
    [PROFILE]: [{ name: 'my.ig', version: '2.0.0', fhirVersion: '4.0.1' }],
    [BASE]: [
      { name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' },
      { name: 'base.ig', version: '9.0.0', fhirVersion: '4.0.1' },
    ],
  };

  it('finds the profile, then its base in the version the package depends on', async () => {
    const s = server({ catalog, packages });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r.packages.map((p) => `${p.name}#${p.version}`)).toEqual([
      'my.ig#2.0.0',
      'base.ig#1.0.0',
    ]);
    expect(r.found).toEqual([
      { canonical: PROFILE, from: 'my.ig#2.0.0' },
      { canonical: BASE, from: 'base.ig#1.0.0' },
    ]);
    // The extension came with the profile's package: not asked of the catalog.
    expect(s.requests.filter((u) => u.includes(encodeURIComponent(EXT)))).toEqual([]);
    expect(r.packages[0]?.dependencies).toEqual({ 'base.ig': '1.0.0' });
  });

  it('what resolve already knows is not asked', async () => {
    const s = server({ catalog, packages });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const known = translate(profileSd);
    const r = await fetchMissing({
      resolve: (ref) => (ref === PROFILE ? known : undefined),
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r.found).toEqual([]);
    expect(s.requests).toEqual([]);
  });

  it('url|version takes the package with that version', async () => {
    const v9 = sd({ ...baseSd, version: '9.0.0' });
    const s = server({
      catalog,
      packages: { ...packages, 'base.ig#9.0.0': tgzOf(pkgFiles('base.ig', '9.0.0', {}, [v9])) },
    });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [`${BASE}|9.0.0`] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: `${BASE}|9.0.0`, from: 'base.ig#9.0.0' }]);
  });

  it('url|version does not download a package of another version first', async () => {
    const v9 = sd({ ...baseSd, version: '9.0.0' });
    const s = server({
      catalog,
      packages: { ...packages, 'base.ig#9.0.0': tgzOf(pkgFiles('base.ig', '9.0.0', {}, [v9])) },
    });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [`${BASE}|1.0.0`] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: `${BASE}|1.0.0`, from: 'base.ig#1.0.0' }]);
    expect(s.requests).not.toContain(`${CATALOG}/base.ig/9.0.0`);
  });

  it('no version and no package that depends on it: the latest', async () => {
    const v9 = sd({ ...baseSd, version: '9.0.0' });
    const s = server({
      catalog,
      packages: { ...packages, 'base.ig#9.0.0': tgzOf(pkgFiles('base.ig', '9.0.0', {}, [v9])) },
    });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: BASE, from: 'base.ig#9.0.0' }]);
  });

  it('a package for another FHIR version and a core package are not taken', async () => {
    const s = server({
      catalog: {
        [PROFILE]: [
          { name: 'my.ig', version: '2.0.0', fhirVersion: '5.0.0' },
          { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersion: '4.0.1' },
        ],
      },
      packages,
    });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      sources: ['packages'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r.notFound).toEqual([PROFILE]);
    expect(s.requests.filter((u) => !u.includes('catalog?'))).toEqual([]);
  });

  it('a package whose package.json is for another FHIR version is not taken', async () => {
    // The catalog says 4.0.1; the package itself says 5.0.0.
    const r5 = {
      'package/package.json': JSON.stringify({
        name: 'my.ig',
        version: '2.0.0',
        fhirVersions: ['5.0.0'],
        dependencies: {},
      }),
      'package/StructureDefinition-p.json': JSON.stringify(profileSd),
    };
    const s = server({
      catalog: { [PROFILE]: [{ name: 'my.ig', version: '2.0.0', fhirVersion: '4.0.1' }] },
      packages: { 'my.ig#2.0.0': tgzOf(r5) },
    });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r.packages).toEqual([]);
    expect(r.notFound).toEqual([PROFILE]);
  });

  it('without a cache folder a fetcher still keeps what it downloaded', async () => {
    const s = server({ catalog, packages });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      cache: false,
    });
    const resource = { resourceType: 'Patient', meta: { profile: [PROFILE] } };
    await fetchMissing({ resolve: nothingKnown, resource, fetcher });
    await fetchMissing({ resolve: nothingKnown, resource, fetcher });
    expect(s.requests.filter((u) => u === `${CATALOG}/my.ig/2.0.0`)).toHaveLength(1);
  });

  it('a package is downloaded once per fetcher; the cache folder keeps it between fetchers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fetch-missing-'));
    try {
      const resource = { resourceType: 'Patient', meta: { profile: [PROFILE] } };
      const s1 = server({ catalog, packages });
      const f1 = createFetcher({
        fhirVersion: '4.0.1',
        catalog: CATALOG,
        fetch: s1.fetch,
        cache: dir,
      });
      await fetchMissing({ resolve: nothingKnown, resource, fetcher: f1 });
      await fetchMissing({ resolve: nothingKnown, resource, fetcher: f1 });
      expect(s1.requests.filter((u) => u.endsWith('/my.ig/2.0.0'))).toHaveLength(1);
      expect(readdirSync(dir).sort()).toEqual(['base.ig#1.0.0.tgz', 'my.ig#2.0.0.tgz']);

      const s2 = server({ catalog, packages: {} });
      const f2 = createFetcher({
        fhirVersion: '4.0.1',
        catalog: CATALOG,
        fetch: s2.fetch,
        cache: dir,
      });
      const r = await fetchMissing({ resolve: nothingKnown, resource, fetcher: f2 });
      expect(r.found.map((x) => x.from)).toEqual(['my.ig#2.0.0', 'base.ig#1.0.0']);
      expect(s2.requests.filter((u) => !u.includes('catalog?'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fetchMissing: other sources, limits, cycles', () => {
  it('direct: the definition is fetched from its url', async () => {
    const s = server({ urls: { [BASE]: baseSd } });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      sources: ['packages', 'direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: BASE, from: BASE }]);
    expect(r.packages[0]?.schemas.map((x) => x.url)).toEqual([BASE]);
  });

  it('direct: what comes back must be that StructureDefinition', async () => {
    const s = server({
      urls: {
        [BASE]: { ...baseSd, url: 'http://other' },
        [PROFILE]: { resourceType: 'ValueSet', url: PROFILE },
      },
    });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE, PROFILE] } },
      fetcher,
    });
    expect(r.notFound).toEqual([BASE, PROFILE]);
  });

  it('direct: url|version needs that version', async () => {
    const s = server({ urls: { [BASE]: baseSd } });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [`${BASE}|2.0.0`] } },
      fetcher,
    });
    expect(r.found).toEqual([]);
    expect(r.notFound).toEqual([`${BASE}|2.0.0`]);
  });

  it('a function of the caller', async () => {
    const asked: string[] = [];
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      sources: [
        async (url) => {
          asked.push(url);
          return url === BASE ? [baseSd] : undefined;
        },
      ],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE, PROFILE] } },
      fetcher,
    });
    expect(asked).toEqual([BASE, PROFILE]);
    expect(r.found).toEqual([{ canonical: BASE, from: 'caller' }]);
    expect(r.notFound).toEqual([PROFILE]);
  });

  it('a source that throws is passed over', async () => {
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      sources: [
        async () => {
          throw new Error('down');
        },
        async () => [baseSd],
      ],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: BASE, from: 'caller' }]);
  });

  it('maxRequests stops the fetching; the rest is notFound', async () => {
    const urls: Record<string, unknown> = {};
    const chain: string[] = [];
    for (let i = 0; i < 5; i++) {
      const url = `http://example.org/p${i}`;
      chain.push(url);
      urls[url] = sd({
        url,
        baseDefinition:
          i < 4
            ? `http://example.org/p${i + 1}`
            : 'http://hl7.org/fhir/StructureDefinition/Patient',
      });
    }
    const s = server({ urls });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
      maxRequests: 3,
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [chain[0]] } },
      fetcher,
    });
    expect(r.found.map((x) => x.canonical)).toEqual(chain.slice(0, 3));
    expect(r.notFound).toEqual([chain[3]]);
  });

  it('a cycle ends: a url already asked is not asked again', async () => {
    const a = sd({ url: 'http://example.org/a', baseDefinition: 'http://example.org/b' });
    const b = sd({ url: 'http://example.org/b', baseDefinition: 'http://example.org/a' });
    const s = server({ urls: { [a.url]: a, [b.url]: b } });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [a.url] } },
      fetcher,
    });
    expect(r.found.map((x) => x.canonical)).toEqual([a.url, b.url]);
    expect(s.requests).toEqual([a.url, b.url]);
  });

  it('a url two found definitions point to is asked once and reported once', async () => {
    const MISSING = 'http://example.org/fhir/StructureDefinition/missing';
    const p1 = sd({
      url: 'http://example.org/fhir/StructureDefinition/p1',
      baseDefinition: MISSING,
    });
    const p2 = sd({
      url: 'http://example.org/fhir/StructureDefinition/p2',
      baseDefinition: MISSING,
    });
    // Two packages: each found definition puts the same missing url in the queue.
    const s = server({
      catalog: {
        [p1.url]: [{ name: 'one.ig', version: '1.0.0', fhirVersion: '4.0.1' }],
        [p2.url]: [{ name: 'two.ig', version: '1.0.0', fhirVersion: '4.0.1' }],
      },
      packages: {
        'one.ig#1.0.0': tgzOf(pkgFiles('one.ig', '1.0.0', {}, [p1])),
        'two.ig#1.0.0': tgzOf(pkgFiles('two.ig', '1.0.0', {}, [p2])),
      },
    });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      sources: ['packages'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [p1.url, p2.url] } },
      fetcher,
    });
    expect(r.found.map((f) => f.canonical)).toEqual([p1.url, p2.url]);
    expect(r.notFound).toEqual([MISSING]);
    expect(s.requests.filter((u) => u.includes(encodeURIComponent(MISSING)))).toHaveLength(1);
  });

  it('nothing found anywhere: notFound', async () => {
    const s = server({});
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r).toEqual({ packages: [], notFound: [PROFILE], found: [] });
  });
});

// --- what the review of a26dd52 found ------------------------------------------------------

describe('fetchMissing: limits are per request', () => {
  it('maxRequests counts every package tried, a miss as well', async () => {
    // Three versions in the catalog, every .tgz missing: one request for the catalog and
    // one for the first package, then the budget is spent.
    const s = server({
      catalog: {
        [PROFILE]: ['1.0.0', '2.0.0', '3.0.0'].map((version) => ({
          name: 'my.ig',
          version,
          fhirVersion: '4.0.1',
        })),
      },
    });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      maxRequests: 2,
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(s.requests).toHaveLength(2);
    expect(r.notFound).toEqual([PROFILE]);
  });

  it("a call of the caller's function counts too", async () => {
    const asked: string[] = [];
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      sources: [
        async (url) => {
          asked.push(url);
          return undefined;
        },
      ],
      maxRequests: 1,
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE, PROFILE] } },
      fetcher,
    });
    expect(asked).toEqual([BASE]);
    expect(r.notFound).toEqual([BASE, PROFILE]);
  });

  it('a direct miss counts too', async () => {
    const urls = ['a', 'b', 'c'].map((x) => `http://example.org/${x}`);
    const s = server({});
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
      maxRequests: 2,
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: urls } },
      fetcher,
    });
    expect(s.requests).toEqual(urls.slice(0, 2));
    expect(r.notFound).toEqual(urls);
  });

  it('what the cache folder has costs nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fetch-budget-'));
    try {
      const packages = { 'base.ig#1.0.0': tgzOf(pkgFiles('base.ig', '1.0.0', {}, [baseSd])) };
      const catalog = { [BASE]: [{ name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' }] };
      const first = server({ catalog, packages });
      await fetchMissing({
        resolve: nothingKnown,
        resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
        fetcher: createFetcher({
          fhirVersion: '4.0.1',
          catalog: CATALOG,
          fetch: first.fetch,
          cache: dir,
        }),
      });
      // A new fetcher, one request: the catalog. The package comes from the folder.
      const second = server({ catalog, packages });
      const r = await fetchMissing({
        resolve: nothingKnown,
        resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
        fetcher: createFetcher({
          fhirVersion: '4.0.1',
          catalog: CATALOG,
          fetch: second.fetch,
          cache: dir,
          maxRequests: 1,
        }),
      });
      expect(second.requests).toHaveLength(1);
      expect(r.found).toEqual([{ canonical: BASE, from: 'base.ig#1.0.0' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fetchMissing: what a found package holds', () => {
  const A = 'http://example.org/fhir/StructureDefinition/a';
  const B = 'http://example.org/fhir/StructureDefinition/b';
  const C = 'http://example.org/fhir/StructureDefinition/c';

  it('a definition that came in the package of another is walked as well', async () => {
    const a = sd({ url: A, baseDefinition: B });
    const b = sd({ url: B, baseDefinition: C });
    const c = sd({ url: C });
    const s = server({ urls: { [C]: c } });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: [async (url) => (url === A ? [a, b] : undefined), 'direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [A] } },
      fetcher,
    });
    // A was asked for; B came with it; C, which B is based on, is fetched.
    expect(r.found).toEqual([
      { canonical: A, from: 'caller' },
      { canonical: C, from: C },
    ]);
    expect(r.notFound).toEqual([]);
    expect(s.requests).toEqual([C]);
  });

  it('a definition the converter cannot read is not found', async () => {
    const a = sd({ url: A, baseDefinition: B });
    const broken = sd({
      url: B,
      differential: {
        element: [
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.link', path: 'Patient.link', contentReference: 'nowhere' },
        ],
      },
    });
    expect(() => translate(broken)).toThrow();
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      sources: [async (url) => (url === A ? [a, broken] : undefined)],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [A] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: A, from: 'caller' }]);
    expect(r.notFound).toEqual([B]);
    expect(r.packages[0]?.schemas.map((x) => x.url)).toEqual([A]);
  });
});

describe('fetchMissing: the version a reference means is that of the package it is in', () => {
  const A = 'http://example.org/fhir/StructureDefinition/a';
  const B = 'http://example.org/fhir/StructureDefinition/b';
  const a = sd({ url: A, baseDefinition: B });
  const b1 = sd({ url: B, version: '1.0.0' });
  const b2 = sd({ url: B, version: '2.0.0' });
  const catalog = {
    [A]: [{ name: 'a.ig', version: '1.0.0', fhirVersion: '4.0.1' }],
    [B]: [
      { name: 'b.ig', version: '1.0.0', fhirVersion: '4.0.1' },
      { name: 'b.ig', version: '2.0.0', fhirVersion: '4.0.1' },
    ],
  };
  const packages = {
    'a.ig#1.0.0': tgzOf(pkgFiles('a.ig', '1.0.0', { 'b.ig': '1.0.0' }, [a])),
    'b.ig#1.0.0': tgzOf(pkgFiles('b.ig', '1.0.0', {}, [b1])),
    'b.ig#2.0.0': tgzOf(pkgFiles('b.ig', '2.0.0', {}, [b2])),
  };
  const run = async (profile: string[], c = catalog) => {
    const s = server({ catalog: c, packages });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile } },
      fetcher,
    });
    return { r, s, keys: r.packages.map((p) => `${p.name}#${p.version}`).sort() };
  };

  it('B in the data is the latest; B under A is the version A depends on — in any order', async () => {
    for (const order of [
      [A, B],
      [B, A],
    ]) {
      const { keys } = await run(order);
      expect(keys).toEqual(['a.ig#1.0.0', 'b.ig#1.0.0', 'b.ig#2.0.0']);
    }
  });

  it('B|2.0.0 is not looked for in the version a package depends on', async () => {
    const { r, s } = await run([A, `${B}|2.0.0`]);
    expect(r.found).toContainEqual({ canonical: `${B}|2.0.0`, from: 'b.ig#2.0.0' });
    // b.ig 1.0.0 is downloaded for A's base only, after B|2.0.0 was found.
    const downloads = s.requests.filter((u) => u.startsWith(`${CATALOG}/b.ig/`));
    expect(downloads).toEqual([`${CATALOG}/b.ig/2.0.0`, `${CATALOG}/b.ig/1.0.0`]);
  });

  it('a version a package depends on is not taken for another FHIR version', async () => {
    const { r, s } = await run([A], {
      ...catalog,
      [B]: [
        { name: 'b.ig', version: '1.0.0', fhirVersion: '4.3.0' },
        { name: 'b.ig', version: '2.0.0', fhirVersion: '4.0.1' },
      ],
    });
    expect(s.requests).not.toContain(`${CATALOG}/b.ig/1.0.0`);
    expect(r.found).toContainEqual({ canonical: B, from: 'b.ig#2.0.0' });
  });
});

describe('fetchMissing: a broken package', () => {
  const header = (name: string, size: string) => {
    const t = tarOf({ [name]: 'x' });
    t.set(new TextEncoder().encode(size.padEnd(12, '\0')), 124);
    return t;
  };

  it('untar throws on a size that runs past the end or is not a number', () => {
    expect(() => untar(header('package/a.json', '77777777777'))).toThrow();
    expect(() => untar(header('package/a.json', 'zz'))).toThrow();
  });

  it('readPackage: a broken archive or one too large unpacked is no package', async () => {
    const broken = new Uint8Array(gzipSync(header('package/a.json', '77777777777')));
    expect(await readPackage(broken, 'x', '1')).toBeUndefined();
    const big = tgzOf({
      'package/package.json': '{"name":"x","version":"1"}',
      'package/a.json': 'x'.repeat(10_000),
    });
    expect(await readPackage(big, 'x', '1', 1000)).toBeUndefined();
    expect(await readPackage(big, 'x', '1')).toBeDefined();
  });

  it('a package that does not read is not kept in the cache folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fetch-broken-'));
    try {
      const s = server({
        catalog: { [BASE]: [{ name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' }] },
        bytes: { 'base.ig#1.0.0': new TextEncoder().encode('<html>not a package</html>') },
      });
      const r = await fetchMissing({
        resolve: nothingKnown,
        resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
        fetcher: createFetcher({
          fhirVersion: '4.0.1',
          catalog: CATALOG,
          fetch: s.fetch,
          cache: dir,
        }),
      });
      expect(r.notFound).toEqual([BASE]);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fetchMissing: 'direct' is asked for and fenced", () => {
  it('off by default: the canonical itself is not fetched', async () => {
    const s = server({ urls: { [BASE]: baseSd } });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
      fetcher,
    });
    expect(r.notFound).toEqual([BASE]);
    expect(s.requests).not.toContain(BASE);
  });

  it("'direct' without allow is refused when the fetcher is made", () => {
    expect(() => createFetcher({ fhirVersion: '4.0.1', sources: ['direct'] })).toThrow(/allow/);
  });

  it('a url outside allow is not fetched; a redirect is followed only inside allow', async () => {
    const OTHER = 'http://elsewhere.test/p';
    const MOVED = 'http://example.org/moved';
    const s = server({
      urls: { [OTHER]: sd({ url: OTHER }), [MOVED]: sd({ url: 'http://example.org/old' }) },
      redirects: {
        'http://example.org/old': MOVED,
        'http://example.org/away': 'http://elsewhere.test/away',
      },
    });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: {
        resourceType: 'Patient',
        meta: { profile: [OTHER, 'http://example.org/old', 'http://example.org/away'] },
      },
      fetcher,
    });
    expect(r.found).toEqual([
      { canonical: 'http://example.org/old', from: 'http://example.org/old' },
    ]);
    expect(r.notFound).toEqual([OTHER, 'http://example.org/away']);
    expect(s.requests).toEqual(['http://example.org/old', MOVED, 'http://example.org/away']);
  });
});

// --- registry.with + validate, on the R4 core --------------------------------------------

const R4 = 'hl7.fhir.r4.core';
const available = packageFixturesAvailable(R4);

describe.skipIf(!available)('registry.with and validate, on the R4 core', () => {
  const core = available ? loadPackageFixtures(R4) : [];
  const registry = createRegistry({ packages: [{ name: R4, version: '4.0.1', schemas: core }] });
  const resource = { resourceType: 'Patient', meta: { profile: [PROFILE] } };

  it('a profile not loaded is fs701; fetched and added, its rules apply', async () => {
    // strict: a meta.profile that is not loaded is fs701 (DESIGN.md §11.2).
    const before = await validate({ resolve: registry.resolve }, [], resource, { strict: true });
    expect(before.issues.map((i) => i.code)).toContain('fs701');

    const s = server({ urls: { [PROFILE]: profileSd, [BASE]: baseSd, [EXT]: extSd } });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/'],
    });
    const r = await fetchMissing({ resolve: registry.resolve, resource, fetcher });
    expect(r.found.map((x) => x.canonical)).toEqual([PROFILE, BASE, EXT]);

    const more = registry.with(r.packages);
    const after = await validate({ resolve: more.resolve }, [], resource, { strict: true });
    expect(after.issues.map((i) => i.code)).not.toContain('fs701');
    expect(after.issues.filter((i) => i.code === 'fs301').map((i) => i.path)).toEqual([['gender']]);
  });

  it('with() leaves the registry it was called on unchanged and adds a package once', () => {
    const pkg = { name: 'x', version: '1', schemas: [translate(baseSd)] };
    const more = registry.with([pkg]);
    expect(registry.resolve(BASE)).toBeUndefined();
    expect(more.resolve(BASE)?.url).toBe(BASE);
    expect(more.with([pkg]).versions(BASE)).toHaveLength(1);
  });
});

// --- the second review (FHIR-79) ---------------------------------------------------------

describe('fetchMissing: the order of the data does not choose the version', () => {
  const v9 = sd({ ...baseSd, version: '9.0.0' });
  const packages = {
    'base.ig#1.0.0': tgzOf(pkgFiles('base.ig', '1.0.0', {}, [baseSd])),
    'base.ig#9.0.0': tgzOf(pkgFiles('base.ig', '9.0.0', {}, [v9])),
  };
  const catalog = {
    [BASE]: [
      { name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' },
      { name: 'base.ig', version: '9.0.0', fhirVersion: '4.0.1' },
    ],
  };
  const run = async (profile: string[]) => {
    const s = server({ catalog, packages });
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile } },
      fetcher,
    });
    return r.packages.map((p) => `${p.name}#${p.version}`).sort();
  };

  it('url|1.0.0 first, then url: both versions — the latest for the url without one', async () => {
    expect(await run([`${BASE}|1.0.0`, BASE])).toEqual(['base.ig#1.0.0', 'base.ig#9.0.0']);
  });

  it('the other order gives the same', async () => {
    expect(await run([BASE, `${BASE}|1.0.0`])).toEqual(['base.ig#1.0.0', 'base.ig#9.0.0']);
  });
});

describe('fetchMissing: what resolve knows in another version than a dependency names', () => {
  it('my.ig depends on base.ig 1.0.0, resolve knows base.ig 9.0.0: 1.0.0 is fetched', async () => {
    const s = server({
      catalog: {
        [PROFILE]: [{ name: 'my.ig', version: '2.0.0', fhirVersion: '4.0.1' }],
        [BASE]: [{ name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' }],
      },
      packages: {
        'my.ig#2.0.0': tgzOf(
          pkgFiles('my.ig', '2.0.0', { 'base.ig': '1.0.0' }, [profileSd, extSd]),
        ),
        'base.ig#1.0.0': tgzOf(pkgFiles('base.ig', '1.0.0', {}, [baseSd])),
      },
    });
    const known9 = {
      ...translate(sd({ ...baseSd, version: '9.0.0' })),
      package_name: 'base.ig',
      package_version: '9.0.0',
    };
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: (ref) => (ref === BASE ? known9 : nothingKnown(ref)),
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r.packages.map((p) => `${p.name}#${p.version}`)).toEqual([
      'my.ig#2.0.0',
      'base.ig#1.0.0',
    ]);
  });

  it('resolve knows the version the dependency names: nothing is fetched for it', async () => {
    const s = server({
      catalog: { [PROFILE]: [{ name: 'my.ig', version: '2.0.0', fhirVersion: '4.0.1' }] },
      packages: {
        'my.ig#2.0.0': tgzOf(
          pkgFiles('my.ig', '2.0.0', { 'base.ig': '1.0.0' }, [profileSd, extSd]),
        ),
      },
    });
    const known1 = { ...translate(baseSd), package_name: 'base.ig', package_version: '1.0.0' };
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    const r = await fetchMissing({
      resolve: (ref) => (ref === BASE ? known1 : nothingKnown(ref)),
      resource: { resourceType: 'Patient', meta: { profile: [PROFILE] } },
      fetcher,
    });
    expect(r.packages.map((p) => `${p.name}#${p.version}`)).toEqual(['my.ig#2.0.0']);
    expect(r.notFound).toEqual([]);
  });
});

describe('readPackage: only a FHIR package is a package', () => {
  it('not a tar, a tar with no package.json, a package.json that is null: none', async () => {
    expect(await readPackage(new Uint8Array(gzipSync('not a tar')), 'x', '1')).toBeUndefined();
    expect(await readPackage(tgzOf({ 'package/a.json': '{}' }), 'x', '1')).toBeUndefined();
    expect(await readPackage(tgzOf({ 'package/package.json': 'null' }), 'x', '1')).toBeUndefined();
    expect(await readPackage(tgzOf({ 'package/package.json': '[]' }), 'x', '1')).toBeUndefined();
  });

  it('a package with no package.json is not kept in the cache folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fetch-nomanifest-'));
    try {
      const s = server({
        catalog: { [BASE]: [{ name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' }] },
        packages: {
          'base.ig#1.0.0': tgzOf({
            ['package/StructureDefinition-b.json']: JSON.stringify(baseSd),
          }),
        },
      });
      const fetcher = createFetcher({
        fhirVersion: '4.0.1',
        catalog: CATALOG,
        fetch: s.fetch,
        cache: dir,
      });
      const r = await fetchMissing({
        resolve: nothingKnown,
        resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
        fetcher,
      });
      expect(r.notFound).toEqual([BASE]);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fetchMissing: redirects cost requests; allow is by origin and path', () => {
  // The catalog answers through a redirect: two requests for one question.
  const redirectingCatalog = () => {
    const requests: string[] = [];
    const tgz = tgzOf(pkgFiles('base.ig', '1.0.0', {}, [baseSd]));
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push(url);
      if (url.startsWith(`${CATALOG}/catalog?`)) {
        return new Response(null, {
          status: 302,
          headers: { location: url.replace('/catalog?', '/catalog2?') },
        });
      }
      if (url.startsWith(`${CATALOG}/catalog2?`)) {
        return Response.json([{ name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' }]);
      }
      if (url === `${CATALOG}/base.ig/1.0.0`) return new Response(tgz);
      return new Response('no', { status: 404 });
    }) as typeof globalThis.fetch;
    return { fetch, requests };
  };
  const ask = async (maxRequests: number) => {
    const s = redirectingCatalog();
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      catalog: CATALOG,
      fetch: s.fetch,
      maxRequests,
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [BASE] } },
      fetcher,
    });
    return { r, requests: s.requests };
  };

  it('the catalog is followed through its redirect, each hop a request', async () => {
    const enough = await ask(3);
    expect(enough.r.found).toEqual([{ canonical: BASE, from: 'base.ig#1.0.0' }]);
    expect(enough.requests).toHaveLength(3);
    const short = await ask(2);
    expect(short.r.notFound).toEqual([BASE]);
    expect(short.requests).toHaveLength(2);
  });

  it('allow takes absolute http(s) urls only: an empty one is refused', () => {
    for (const allow of [
      [''],
      ['ftp://example.org/'],
      ['example.org'],
      ['http://u:p@example.org/'],
    ]) {
      expect(() => createFetcher({ fhirVersion: '4.0.1', sources: ['direct'], allow })).toThrow(
        /allow/,
      );
    }
  });

  it('the same origin and a path at or below the prefix, after the url is normalized', async () => {
    const IN = 'http://example.org/fhir/p';
    const SIBLING = 'http://example.org/fhirX/p';
    const UP = 'http://example.org/fhir/../other/p';
    const HOST = 'http://example.org.evil.test/fhir/p';
    const s = server({
      urls: {
        [IN]: sd({ url: IN }),
        [SIBLING]: sd({ url: SIBLING }),
        'http://example.org/other/p': sd({ url: UP }),
        [HOST]: sd({ url: HOST }),
      },
    });
    const fetcher = createFetcher({
      fhirVersion: '4.0.1',
      fetch: s.fetch,
      sources: ['direct'],
      allow: ['http://example.org/fhir'],
    });
    const r = await fetchMissing({
      resolve: nothingKnown,
      resource: { resourceType: 'Patient', meta: { profile: [IN, SIBLING, UP, HOST] } },
      fetcher,
    });
    expect(r.found).toEqual([{ canonical: IN, from: IN }]);
    expect(s.requests).toEqual([IN]);
    expect(r.notFound).toEqual([SIBLING, UP, HOST]);
  });
});

describe('fetchMissing: resolve of a real registry — the package is kept on the side', () => {
  const setup = () => {
    const s = server({
      catalog: {
        [PROFILE]: [{ name: 'my.ig', version: '2.0.0', fhirVersion: '4.0.1' }],
        [BASE]: [{ name: 'base.ig', version: '1.0.0', fhirVersion: '4.0.1' }],
      },
      packages: {
        'my.ig#2.0.0': tgzOf(
          pkgFiles('my.ig', '2.0.0', { 'base.ig': '1.0.0' }, [profileSd, extSd]),
        ),
        'base.ig#1.0.0': tgzOf(pkgFiles('base.ig', '1.0.0', {}, [baseSd])),
      },
    });
    // A schema straight from translate(): no package_name / package_version on it.
    const base9 = translate(sd({ ...baseSd, version: '9.0.0' }));
    const registry = createRegistry({
      packages: [{ name: 'base.ig', version: '9.0.0', schemas: [base9] }],
    });
    const resolve = (ref: string) => registry.resolve(ref) ?? nothingKnown(ref);
    const fetcher = createFetcher({ fhirVersion: '4.0.1', catalog: CATALOG, fetch: s.fetch });
    return { base9, registry, resolve, fetcher };
  };
  const resource = { resourceType: 'Patient', meta: { profile: [PROFILE] } };

  it('packageOf names the package without touching the schema', () => {
    const { base9, registry } = setup();
    expect(registry.packageOf(base9)).toEqual({ name: 'base.ig', version: '9.0.0' });
    expect(base9.package_name).toBeUndefined();
    expect(registry.packageOf(translate(baseSd))).toBeUndefined();
  });

  it('with packageOf: my.ig depends on base.ig 1.0.0, the registry has 9.0.0 — 1.0.0 is fetched', async () => {
    const { registry, resolve, fetcher } = setup();
    const r = await fetchMissing({ resolve, packageOf: registry.packageOf, resource, fetcher });
    expect(r.packages.map((p) => `${p.name}#${p.version}`)).toEqual([
      'my.ig#2.0.0',
      'base.ig#1.0.0',
    ]);
    expect(registry.with(r.packages).missing).toEqual([]);
  });
});
