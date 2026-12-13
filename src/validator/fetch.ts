// Fetching definitions the registry does not have (DESIGN.md §11.2 "Fetching what is
// missing"). `validate()` never goes to the network; `fetchMissing` is one step a caller
// runs BEFORE it, off unless called. It finds the canonicals a resource needs — its
// `meta.profile`, the url of its extensions, and what the fetched definitions refer to —
// that `resolve` cannot answer, and looks for each in the package catalog, at the url
// itself, or in a function of the caller. What it finds comes back as packages for
// `registry.with(...)`; the registry it was given is not changed.

import { translate } from '../converter/index.js';
import type { FHIRSchema, StructureDefinition } from '../converter/types.js';
import { compareVersions, type RegistryPackage } from './registry.js';

export type FetchSource =
  | 'packages'
  | 'direct'
  | ((url: string) => Promise<StructureDefinition[] | undefined>);

export interface FetcherOptions {
  /** The FHIR version of the data (`4.0.1`): a package for another version is not taken. */
  fhirVersion: string;
  /**
   * Where to look, in order. Default `['packages']`. `'direct'` — a GET of the canonical
   * itself — needs `allow`: a server should not fetch whatever url its input names.
   */
  sources?: FetchSource[];
  /** Url prefixes `'direct'` may fetch (and be redirected to). Required with `'direct'`. */
  allow?: string[];
  /** The package registry. Default `https://packages2.fhir.org/packages`. */
  catalog?: string;
  /** A folder to keep downloaded `.tgz` files in; `false` (default) — in memory only. */
  cache?: string | false;
  /**
   * Requests one `fetchMissing` may make, at most: every question to the catalog, every
   * package downloaded, every url fetched, every call of the caller's function — a miss
   * counts as well as a hit. What a fetcher or its cache folder already has costs nothing.
   * Default 50.
   */
  maxRequests?: number;
  /** The unpacked size of one package, at most. Default 256 MB. */
  maxPackageBytes?: number;
  /** Per request. Default 30 000. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface Fetcher {
  readonly options: Required<Omit<FetcherOptions, 'fetch'>> & { fetch: typeof globalThis.fetch };
  /** Packages downloaded so far (`name#version`), shared by every `fetchMissing` call. */
  readonly packages: Map<string, LoadedPackage>;
  /** What the catalog answered, by canonical: asked once per fetcher. */
  readonly catalogs: Map<string, CatalogEntry[]>;
}

export interface FetchResult {
  /** What was found, to give to `registry.with(packages)`. */
  packages: RegistryPackage[];
  /** Canonicals no source found: they stay `fs701` in `validate()`. */
  notFound: string[];
  /** Canonicals the resource needs that were found, and where (`name#version` or the url). */
  found: Array<{ canonical: string; from: string }>;
}

interface LoadedPackage {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  /** `fhirVersions` of its package.json, when it says. */
  fhirVersions?: string[];
  definitions: StructureDefinition[];
}

interface CatalogEntry {
  name: string;
  version: string;
  fhirVersion?: string;
}

// One definition that was found, translated: what a reference resolves to.
interface Entry {
  sd: StructureDefinition;
  schema: FHIRSchema;
  from: string;
  packageName: string;
  packageVersion: string;
  /** The dependencies of its package: which version a reference written in it means. */
  dependencies: Record<string, string>;
}

export const DEFAULT_PACKAGE_CATALOG = 'https://packages2.fhir.org/packages';

const CORE_PACKAGE = /^hl7\.fhir\.r\d+b?\.(core|expansions|elements)$/i;

const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;

const MAX_REDIRECTS = 5;

const packageKey = (e: Entry) => `${e.packageName}#${e.packageVersion}`;

export function createFetcher(options: FetcherOptions): Fetcher {
  const sources = options.sources ?? ['packages'];
  const allow = options.allow ?? [];
  if (sources.includes('direct') && allow.length === 0) {
    throw new Error("fhirschema fetchMissing: the source 'direct' needs `allow` (url prefixes)");
  }
  for (const prefix of allow) {
    if (!allowPrefix(prefix)) {
      throw new Error(
        `fhirschema fetchMissing: \`allow\` takes absolute http(s) urls, not ${JSON.stringify(prefix)}`,
      );
    }
  }
  return {
    options: {
      fhirVersion: options.fhirVersion,
      sources,
      allow,
      catalog: (options.catalog ?? DEFAULT_PACKAGE_CATALOG).replace(/\/+$/, ''),
      cache: options.cache ?? false,
      maxRequests: options.maxRequests ?? 50,
      maxPackageBytes: options.maxPackageBytes ?? MAX_PACKAGE_BYTES,
      timeoutMs: options.timeoutMs ?? 30_000,
      fetch: options.fetch ?? globalThis.fetch,
    },
    packages: new Map(),
    catalogs: new Map(),
  };
}

type Spend = () => boolean;

export async function fetchMissing(opts: {
  resolve: (ref: string, from?: FHIRSchema) => FHIRSchema | undefined;
  /**
   * The package a schema `resolve` answers with comes from — `registry.packageOf`. Without
   * it the schema's own `package_name` / `package_version` are read; a schema made by
   * `translate()` has none, so a dependency on another version of its package would not be
   * seen.
   */
  packageOf?: (schema: FHIRSchema) => { name: string; version: string } | undefined;
  resource: unknown;
  fetcher: Fetcher;
}): Promise<FetchResult> {
  const { resolve, resource, fetcher } = opts;
  const ownerOf =
    opts.packageOf ??
    ((schema: FHIRSchema) =>
      schema.package_name && schema.package_version
        ? { name: schema.package_name, version: schema.package_version }
        : undefined);
  const o = fetcher.options;
  let left = o.maxRequests;
  // Charged before every request; what is already at hand costs nothing.
  const spend: Spend = () => {
    if (left <= 0) return false;
    left--;
    return true;
  };
  // Everything found in this call, by url — "loaded"; `walked` — what it refers to is queued.
  const index = new Map<string, Entry[]>();
  const walked = new Set<Entry>();
  const added = new Map<string, RegistryPackage>();
  const asked = new Set<string>();
  const notFound: string[] = [];
  const found: FetchResult['found'] = [];
  const reported = new Set<string>();

  // A reference, the package it is written in (none for the data) and that package's
  // dependencies.
  type Ask = { ref: string; deps: Record<string, string>; within?: string };
  const queue: Ask[] = refsOfData(resource).map((ref) => ({ ref, deps: {} }));
  // The latest version of an url, as the sources answered a reference with no version and
  // no dependency naming it — not whichever version happened to be loaded first.
  const latest = new Map<string, Entry>();

  const take = (pkg: LoadedPackage, from: string): void => {
    const key = `${pkg.name}#${pkg.version}`;
    if (added.has(key)) return;
    const schemas: FHIRSchema[] = [];
    for (const sd of pkg.definitions) {
      let schema: FHIRSchema;
      try {
        schema = translate(sd);
      } catch {
        // Left out, as when loading a package: what the registry will not have is not found.
        continue;
      }
      schema.package_name ??= pkg.name;
      schema.package_version ??= pkg.version;
      schemas.push(schema);
      const entry: Entry = {
        sd,
        schema,
        from,
        packageName: pkg.name,
        packageVersion: pkg.version,
        dependencies: pkg.dependencies,
      };
      index.set(sd.url, [...(index.get(sd.url) ?? []), entry]);
    }
    added.set(key, {
      name: pkg.name,
      version: pkg.version,
      dependencies: pkg.dependencies,
      schemas,
    });
  };

  // A definition already found that answers this reference, written in a package with
  // these dependencies: a package it depends on answers only in that version.
  const inIndex = (
    url: string,
    version: string | undefined,
    deps: Record<string, string>,
    within: string | undefined,
  ): Entry | undefined => {
    const fits = (index.get(url) ?? []).filter((e) => !version || e.sd.version === version);
    if (fits.length === 0) return undefined;
    // A definition of the package the reference is written in answers it.
    const own = within && fits.find((e) => packageKey(e) === within);
    if (own) return own;
    const pinned = lowerKeys(deps);
    const ofDependency = fits.filter((e) => pinned.has(e.packageName.toLowerCase()));
    if (ofDependency.length > 0) {
      return ofDependency.find((e) => pinned.get(e.packageName.toLowerCase()) === e.packageVersion);
    }
    if (version) {
      return [...fits].sort((a, b) => compareVersions(b.packageVersion, a.packageVersion))[0];
    }
    return latest.get(url);
  };

  const fromSources = async (
    url: string,
    version: string | undefined,
    deps: Record<string, string>,
  ): Promise<Entry | undefined> => {
    // The entry of the package just taken: a definition the converter could not read is
    // not found there.
    const pick = (pkg: LoadedPackage) =>
      (index.get(url) ?? []).find(
        (e) =>
          e.packageName === pkg.name &&
          e.packageVersion === pkg.version &&
          (!version || e.sd.version === version),
      );
    for (const source of o.sources) {
      if (source === 'packages') {
        const pkg = await fromPackages(fetcher, url, version, deps, spend);
        if (pkg) {
          take(pkg, `${pkg.name}#${pkg.version}`);
          const e = pick(pkg);
          if (e) return e;
        }
      } else if (source === 'direct') {
        const sd = await fromUrl(fetcher, url, version, spend);
        if (sd) {
          const pkg: LoadedPackage = {
            name: `fetched:${url}`,
            version: sd.version ?? '0',
            dependencies: {},
            definitions: [sd],
          };
          take(pkg, url);
          const e = pick(pkg);
          if (e) return e;
        }
      } else {
        if (!spend()) continue;
        let sds: StructureDefinition[] | undefined;
        try {
          sds = await source(url);
        } catch {
          sds = undefined;
        }
        const defs = (sds ?? []).filter(
          (d) => d?.resourceType === 'StructureDefinition' && typeof d.url === 'string',
        );
        const sd = defs.find((d) => d.url === url && (!version || d.version === version));
        if (sd) {
          const pkg: LoadedPackage = {
            name: `caller:${url}`,
            version: sd.version ?? '0',
            dependencies: {},
            definitions: defs,
          };
          take(pkg, 'caller');
          const e = pick(pkg);
          if (e) return e;
        }
      }
    }
    return undefined;
  };

  while (queue.length > 0) {
    const { ref, deps, within } = queue.shift() as Ask;
    const key = `${ref}\u0000${within ?? ''}\u0000${JSON.stringify(Object.entries(deps).sort())}`;
    if (asked.has(key)) continue;
    asked.add(key);
    const [url, version] = splitCanonical(ref);
    let entry = inIndex(url, version, deps, within);
    let fetched = false;
    if (!entry) {
      // Known to the caller — unless the package of the reference depends on another
      // version of the package that answered.
      let known = false;
      try {
        const schema = resolve(ref);
        const owner = schema ? ownerOf(schema) : undefined;
        const pin = owner ? lowerKeys(deps).get(owner.name.toLowerCase()) : undefined;
        known = schema !== undefined && (!pin || pin === owner?.version);
      } catch {
        known = false;
      }
      if (known) continue;
      entry = await fromSources(url, version, deps);
      fetched = entry !== undefined;
      if (entry && !version && !lowerKeys(deps).has(entry.packageName.toLowerCase())) {
        latest.set(url, entry);
      }
    }
    if (!entry) {
      if (!notFound.includes(ref)) notFound.push(ref);
      continue;
    }
    // Reported is what a source was asked for; what came along in a package is not.
    const said = `${ref}\u0000${entry.from}`;
    if (fetched && !reported.has(said)) {
      reported.add(said);
      found.push({ canonical: ref, from: entry.from });
    }
    // What it refers to — the closure the validator will walk — even when the definition
    // came in the package of another one.
    if (!walked.has(entry)) {
      walked.add(entry);
      for (const next of refsOfSchema(entry.schema)) {
        queue.push({ ref: next, deps: entry.dependencies, within: packageKey(entry) });
      }
    }
  }

  return { packages: [...added.values()], notFound, found };
}

// --- what a resource and a schema refer to ---------------------------------------------

/** `meta.profile` and the url of every extension, in the resource and every resource in it. */
export function refsOfData(resource: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (ref: unknown) => {
    if (typeof ref === 'string' && isAbsolute(ref) && !seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const meta = obj.meta as { profile?: unknown } | undefined;
    if (typeof obj.resourceType === 'string' && Array.isArray(meta?.profile)) {
      for (const p of meta.profile) add(p);
    }
    for (const [key, value] of Object.entries(obj)) {
      if ((key === 'extension' || key === 'modifierExtension') && Array.isArray(value)) {
        for (const ext of value) add((ext as { url?: unknown } | null)?.url);
      }
      walk(value);
    }
  };
  walk(resource);
  return out;
}

/** `base`, `profiles`, `elementReference.profile` and the url of extension slices. */
export function refsOfSchema(schema: FHIRSchema): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (ref: unknown) => {
    if (typeof ref === 'string' && isAbsolute(ref) && !seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  };
  add(schema.base);
  const walk = (node: unknown, key: string | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, undefined);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.profiles)) {
      for (const p of obj.profiles) add((p as { schema?: unknown } | null)?.schema);
    }
    const er = obj.elementReference as { profile?: { schema?: unknown } } | undefined;
    if (er?.profile) add(er.profile.schema);
    if ((key === 'extension' || key === 'modifierExtension') && obj.slices) {
      for (const slice of Object.values(obj.slices as Record<string, unknown>)) {
        add((slice as { url?: unknown } | null)?.url);
      }
    }
    for (const [k, v] of Object.entries(obj)) walk(v, k);
  };
  walk(schema.elements, undefined);
  return out;
}

// --- sources ---------------------------------------------------------------------------

async function fromPackages(
  fetcher: Fetcher,
  url: string,
  version: string | undefined,
  deps: Record<string, string>,
  spend: Spend,
): Promise<LoadedPackage | undefined> {
  const o = fetcher.options;
  let listed = fetcher.catalogs.get(url);
  if (!listed) {
    const body = await getJson(
      fetcher,
      `${o.catalog}/catalog?canonical=${encodeURIComponent(url)}`,
      spend,
    );
    if (!Array.isArray(body)) return undefined;
    listed = (body as CatalogEntry[]).filter(
      (c) => typeof c?.name === 'string' && typeof c.version === 'string',
    );
    fetcher.catalogs.set(url, listed);
  }
  const fhir = majorMinor(o.fhirVersion);
  const candidates = listed
    .filter((c) => !CORE_PACKAGE.test(c.name))
    .filter((c) => !c.fhirVersion || majorMinor(c.fhirVersion) === fhir);
  const names = [...new Set(candidates.map((c) => c.name))];
  // Which package, in order: for `url|version` — that version of a package that has the
  // url; else the version the package the reference is written in depends on; then the
  // latest the catalog lists. Only names the catalog lists for this FHIR version.
  const order: CatalogEntry[] = [];
  const push = (c: CatalogEntry) => {
    if (!order.some((x) => x.name === c.name && x.version === c.version)) order.push(c);
  };
  // The catalog lists only some versions of a package; one it does not list is tried.
  // One it lists for another FHIR version is not.
  const otherFhir = (name: string, v: string) =>
    listed.some(
      (c) =>
        c.name === name && c.version === v && !!c.fhirVersion && majorMinor(c.fhirVersion) !== fhir,
    );
  const pinned = lowerKeys(deps);
  if (version) {
    for (const name of names) if (!otherFhir(name, version)) push({ name, version });
  } else {
    for (const name of names) {
      const hinted = pinned.get(name.toLowerCase());
      if (hinted && !otherFhir(name, hinted)) push({ name, version: hinted });
    }
  }
  for (const c of [...candidates].sort((a, b) => compareVersions(b.version, a.version))) push(c);

  for (const c of order) {
    const pkg = await loadPackage(fetcher, c.name, c.version, spend);
    if (!pkg) continue;
    if (pkg.fhirVersions && !pkg.fhirVersions.some((v) => majorMinor(v) === fhir)) continue;
    if (pkg.definitions.some((d) => d.url === url && (!version || d.version === version))) {
      return pkg;
    }
  }
  return undefined;
}

const isHttp = (url: string) => /^https?:\/\//i.test(url);

// An `allow` entry: an absolute http(s) url with no user, query or fragment.
function allowPrefix(prefix: string): URL | undefined {
  if (typeof prefix !== 'string' || !isHttp(prefix)) return undefined;
  try {
    const u = new URL(prefix);
    return u.username || u.password || u.search || u.hash ? undefined : u;
  } catch {
    return undefined;
  }
}

// The same origin, and the path of the url is the prefix's path or below it — compared
// after the url is normalized (`..`, `%2e`, default ports), not as raw text.
function allowed(fetcher: Fetcher, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!isHttp(u.href) || u.username || u.password) return false;
  return fetcher.options.allow.some((prefix) => {
    const p = allowPrefix(prefix);
    if (!p || p.origin !== u.origin) return false;
    const base = p.pathname.endsWith('/') ? p.pathname : `${p.pathname}/`;
    return u.pathname === p.pathname || u.pathname.startsWith(base);
  });
}

async function fromUrl(
  fetcher: Fetcher,
  url: string,
  version: string | undefined,
  spend: Spend,
): Promise<StructureDefinition | undefined> {
  const res = await request(fetcher, url, spend, 'application/fhir+json, application/json', (at) =>
    allowed(fetcher, at),
  );
  if (!res) return undefined;
  let sd: StructureDefinition | undefined;
  try {
    sd = (await res.json()) as StructureDefinition;
  } catch {
    return undefined;
  }
  if (sd?.resourceType !== 'StructureDefinition' || sd.url !== url) return undefined;
  if (version && sd.version !== version) return undefined;
  return sd;
}

async function loadPackage(
  fetcher: Fetcher,
  name: string,
  version: string,
  spend: Spend,
): Promise<LoadedPackage | undefined> {
  const key = `${name}#${version}`;
  const kept = fetcher.packages.get(key);
  if (kept) return kept;
  const o = fetcher.options;
  const cached = await readCache(o.cache, key);
  let pkg = cached ? await readPackage(cached, name, version, o.maxPackageBytes) : undefined;
  if (!pkg) {
    const bytes = await getBytes(fetcher, `${o.catalog}/${name}/${version}`, spend);
    if (!bytes) return undefined;
    pkg = await readPackage(bytes, name, version, o.maxPackageBytes);
    // Only a package that reads is kept: a broken answer is asked again next time.
    if (!pkg) return undefined;
    await writeCache(o.cache, key, bytes);
  }
  fetcher.packages.set(key, pkg);
  return pkg;
}

/** A `.tgz` package: its `package.json` dependencies and its StructureDefinitions. */
export async function readPackage(
  tgz: Uint8Array,
  name: string,
  version: string,
  maxBytes: number = MAX_PACKAGE_BYTES,
): Promise<LoadedPackage | undefined> {
  let files: Array<{ name: string; data: Uint8Array }>;
  try {
    const zlib = await import('node:zlib');
    // A bomb or a broken archive is no package.
    files = untar(new Uint8Array(zlib.gunzipSync(tgz, { maxOutputLength: maxBytes })));
  } catch {
    return undefined;
  }
  const pkg: LoadedPackage = { name, version, dependencies: {}, definitions: [] };
  // No `package/package.json` — not a FHIR package (a tar of something else, an error
  // page that gunzips): not read, and so not cached.
  let manifested = false;
  const decoder = new TextDecoder();
  for (const file of files) {
    if (!/^package\/[^/]+\.json$/.test(file.name)) continue;
    let json: unknown;
    try {
      json = JSON.parse(decoder.decode(file.data).replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    if (file.name === 'package/package.json') {
      if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined;
      manifested = true;
      const manifest = json as { dependencies?: unknown; fhirVersions?: unknown };
      const deps = manifest.dependencies;
      if (deps && typeof deps === 'object') {
        pkg.dependencies = { ...(deps as Record<string, string>) };
      }
      if (Array.isArray(manifest.fhirVersions)) {
        pkg.fhirVersions = manifest.fhirVersions.filter((v): v is string => typeof v === 'string');
      }
      continue;
    }
    const sd = json as StructureDefinition;
    if (sd?.resourceType === 'StructureDefinition' && typeof sd.url === 'string') {
      pkg.definitions.push(sd);
    }
  }
  return manifested ? pkg : undefined;
}

/**
 * The files of a tar archive (ustar, GNU long names, pax headers skipped). A header whose
 * size is not a whole number or runs past the end is a broken archive: it throws.
 */
export function untar(tar: Uint8Array): Array<{ name: string; data: Uint8Array }> {
  const files: Array<{ name: string; data: Uint8Array }> = [];
  const decoder = new TextDecoder();
  const text = (from: number, length: number) => {
    const slice = tar.subarray(from, from + length);
    const end = slice.indexOf(0);
    return decoder.decode(end < 0 ? slice : slice.subarray(0, end));
  };
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    if (tar.subarray(offset, offset + 512).every((b) => b === 0)) break;
    const sizeText = text(offset + 124, 12).trim();
    if (!/^[0-7]*$/.test(sizeText)) throw new Error('tar: the size of an entry is not a number');
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8);
    const dataStart = offset + 512;
    if (!Number.isSafeInteger(size) || size < 0 || dataStart + size > tar.length) {
      throw new Error('tar: an entry runs past the end of the archive');
    }
    const type = String.fromCharCode(tar[offset + 156] ?? 0);
    const prefix = text(offset + 257, 6).startsWith('ustar') ? text(offset + 345, 155) : '';
    const plain = text(offset, 100);
    const data = tar.subarray(dataStart, dataStart + size);
    if (type === 'L') {
      longName = text(dataStart, size);
    } else if (type === '0' || type === '\0') {
      const name = longName ?? (prefix ? `${prefix}/${plain}` : plain);
      files.push({ name: name.replace(/^\.\//, ''), data });
      longName = undefined;
    } else {
      longName = undefined;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

// --- plumbing --------------------------------------------------------------------------

// One request, redirects followed by hand: every hop costs one from the budget and must
// be a place `may` lets it go (http(s) by default).
async function request(
  fetcher: Fetcher,
  url: string,
  spend: Spend,
  accept?: string,
  may: (url: string) => boolean = isHttp,
): Promise<Response | undefined> {
  const o = fetcher.options;
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!may(at) || !spend()) return undefined;
    let res: Response;
    try {
      res = await o.fetch(at, {
        ...(accept && { headers: { accept } }),
        redirect: 'manual',
        signal: AbortSignal.timeout(o.timeoutMs),
      });
    } catch {
      return undefined;
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return undefined;
      try {
        at = new URL(location, at).toString();
      } catch {
        return undefined;
      }
      continue;
    }
    return res.ok ? res : undefined;
  }
  return undefined;
}

async function getJson(fetcher: Fetcher, url: string, spend: Spend): Promise<unknown> {
  const res = await request(fetcher, url, spend, 'application/fhir+json, application/json');
  try {
    return res ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

async function getBytes(
  fetcher: Fetcher,
  url: string,
  spend: Spend,
): Promise<Uint8Array | undefined> {
  const res = await request(fetcher, url, spend);
  try {
    return res ? new Uint8Array(await res.arrayBuffer()) : undefined;
  } catch {
    return undefined;
  }
}

const cacheFile = (dir: string, key: string) =>
  `${dir.replace(/\/+$/, '')}/${key.replace(/[^A-Za-z0-9.#_-]/g, '_')}.tgz`;

async function readCache(dir: string | false, key: string): Promise<Uint8Array | undefined> {
  if (!dir) return undefined;
  try {
    const fs = await import('node:fs/promises');
    return new Uint8Array(await fs.readFile(cacheFile(dir, key)));
  } catch {
    return undefined;
  }
}

async function writeCache(dir: string | false, key: string, bytes: Uint8Array): Promise<void> {
  if (!dir) return;
  try {
    const fs = await import('node:fs/promises');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(cacheFile(dir, key), bytes);
  } catch {
    // A cache that cannot be written only costs a download next time.
  }
}

function splitCanonical(ref: string): [string, string | undefined] {
  const bar = ref.indexOf('|');
  return bar < 0 ? [ref, undefined] : [ref.slice(0, bar), ref.slice(bar + 1) || undefined];
}

const isAbsolute = (url: string) => /^(https?|urn):/i.test(url);

const majorMinor = (v: string) => v.split('.').slice(0, 2).join('.');

const lowerKeys = (deps: Record<string, string>) =>
  new Map(Object.entries(deps).map(([name, version]) => [name.toLowerCase(), version]));
