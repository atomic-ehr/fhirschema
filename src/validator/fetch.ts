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
  /** Where to look, in order. Default `['packages', 'direct']`. */
  sources?: FetchSource[];
  /** The package registry. Default `https://packages2.fhir.org/packages`. */
  catalog?: string;
  /** A folder to keep downloaded `.tgz` files in; `false` (default) — in memory only. */
  cache?: string | false;
  /** Packages and definitions downloaded by one `fetchMissing`, at most. Default 20. */
  maxDownloads?: number;
  /** Per request. Default 30 000. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface Fetcher {
  readonly options: Required<Omit<FetcherOptions, 'fetch'>> & { fetch: typeof globalThis.fetch };
  /** Packages downloaded so far (`name#version`), shared by every `fetchMissing` call. */
  readonly packages: Map<string, LoadedPackage>;
}

export interface FetchResult {
  /** What was found, to give to `registry.with(packages)`. */
  packages: RegistryPackage[];
  /** Canonicals no source found: they stay `fs701` in `validate()`. */
  notFound: string[];
  /** Canonicals that were found, and where (`name#version` or the url fetched). */
  found: Array<{ canonical: string; from: string }>;
}

interface LoadedPackage {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  definitions: StructureDefinition[];
}

interface CatalogEntry {
  name: string;
  version: string;
  fhirVersion?: string;
}

export const DEFAULT_PACKAGE_CATALOG = 'https://packages2.fhir.org/packages';

const CORE_PACKAGE = /^hl7\.fhir\.r\d+b?\.(core|expansions|elements)$/i;

export function createFetcher(options: FetcherOptions): Fetcher {
  return {
    options: {
      fhirVersion: options.fhirVersion,
      sources: options.sources ?? ['packages', 'direct'],
      catalog: (options.catalog ?? DEFAULT_PACKAGE_CATALOG).replace(/\/+$/, ''),
      cache: options.cache ?? false,
      maxDownloads: options.maxDownloads ?? 20,
      timeoutMs: options.timeoutMs ?? 30_000,
      fetch: options.fetch ?? globalThis.fetch,
    },
    packages: new Map(),
  };
}

export async function fetchMissing(opts: {
  resolve: (ref: string, from?: FHIRSchema) => FHIRSchema | undefined;
  resource: unknown;
  fetcher: Fetcher;
}): Promise<FetchResult> {
  const { resolve, resource, fetcher } = opts;
  const o = fetcher.options;
  let downloads = 0;
  const asked = new Set<string>();
  const notFound: string[] = [];
  const found: FetchResult['found'] = [];
  // Everything found in this call, by url: what a later reference resolves to first.
  const index = new Map<string, StructureDefinition[]>();
  const added = new Map<string, RegistryPackage>();
  // name → version, from the package.json of every package taken: which version a
  // reference without one, written in that package, means.
  const hints = new Map<string, string>();

  const queue: string[] = refsOfData(resource);

  const known = (ref: string): boolean => {
    const [url, version] = splitCanonical(ref);
    const here = index.get(url);
    if (here?.some((sd) => !version || sd.version === version)) return true;
    try {
      return resolve(ref) !== undefined;
    } catch {
      return false;
    }
  };

  const take = (pkg: LoadedPackage, from: string): void => {
    const key = `${pkg.name}#${pkg.version}`;
    if (added.has(key)) return;
    const schemas: FHIRSchema[] = [];
    for (const sd of pkg.definitions) {
      try {
        const schema = translate(sd);
        schema.package_name ??= pkg.name;
        schema.package_version ??= pkg.version;
        schemas.push(schema);
      } catch {
        // A definition the converter cannot read is left out, as when loading a package.
      }
      const list = index.get(sd.url) ?? [];
      list.push(sd);
      index.set(sd.url, list);
    }
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      if (!hints.has(name.toLowerCase())) hints.set(name.toLowerCase(), version);
    }
    added.set(key, {
      name: pkg.name,
      version: pkg.version,
      dependencies: pkg.dependencies,
      schemas,
    });
    void from;
  };

  while (queue.length > 0) {
    const ref = queue.shift() as string;
    if (asked.has(ref)) continue;
    asked.add(ref);
    if (known(ref)) continue;
    const [url, version] = splitCanonical(ref);
    let hit: { sd: StructureDefinition; from: string } | undefined;
    for (const source of o.sources) {
      if (downloads >= o.maxDownloads) break;
      if (source === 'packages') {
        const r = await fromPackages(fetcher, url, version, hints, () => downloads++);
        if (r) {
          take(r.pkg, r.from);
          hit = { sd: r.sd, from: r.from };
        }
      } else if (source === 'direct') {
        const sd = await fromUrl(fetcher, url, version);
        if (sd) {
          downloads++;
          take(
            {
              name: `fetched:${url}`,
              version: sd.version ?? '0',
              dependencies: {},
              definitions: [sd],
            },
            url,
          );
          hit = { sd, from: url };
        }
      } else {
        let sds: StructureDefinition[] | undefined;
        try {
          sds = await source(url);
        } catch {
          sds = undefined;
        }
        const sd = sds?.find((d) => d?.url === url && (!version || d.version === version));
        if (sd && sds) {
          downloads++;
          const defs = sds.filter((d) => d?.resourceType === 'StructureDefinition');
          take(
            {
              name: `caller:${url}`,
              version: sd.version ?? '0',
              dependencies: {},
              definitions: defs,
            },
            'caller',
          );
          hit = { sd, from: 'caller' };
        }
      }
      if (hit) break;
    }
    if (!hit) {
      notFound.push(ref);
      continue;
    }
    found.push({ canonical: ref, from: hit.from });
    // What the fetched definition refers to: the closure the validator will walk.
    let schema: FHIRSchema | undefined;
    try {
      schema = translate(hit.sd);
    } catch {
      schema = undefined;
    }
    if (schema) for (const next of refsOfSchema(schema)) if (!asked.has(next)) queue.push(next);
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
  hints: Map<string, string>,
  count: () => void,
): Promise<{ pkg: LoadedPackage; sd: StructureDefinition; from: string } | undefined> {
  const o = fetcher.options;
  const listed = await getJson(
    fetcher,
    `${o.catalog}/catalog?canonical=${encodeURIComponent(url)}`,
  );
  if (!Array.isArray(listed)) return undefined;
  const fhir = majorMinor(o.fhirVersion);
  const candidates = (listed as CatalogEntry[])
    .filter((c) => typeof c?.name === 'string' && typeof c.version === 'string')
    .filter((c) => !CORE_PACKAGE.test(c.name))
    .filter((c) => !c.fhirVersion || majorMinor(c.fhirVersion) === fhir);
  // Which package, in order: one a package already taken depends on (that version);
  // for `url|version` — the package of that version first; then the latest.
  const order: CatalogEntry[] = [];
  const push = (c: CatalogEntry) => {
    if (!order.some((x) => x.name === c.name && x.version === c.version)) order.push(c);
  };
  for (const c of candidates) {
    const hinted = hints.get(c.name.toLowerCase());
    if (hinted) push({ name: c.name, version: hinted });
  }
  if (version) for (const c of candidates) if (c.version === version) push(c);
  for (const c of [...candidates].sort((a, b) => compareVersions(b.version, a.version))) push(c);

  for (const c of order) {
    const pkg = await loadPackage(fetcher, c.name, c.version, count);
    const sd = pkg?.definitions.find((d) => d.url === url && (!version || d.version === version));
    if (pkg && sd) return { pkg, sd, from: `${pkg.name}#${pkg.version}` };
  }
  return undefined;
}

async function fromUrl(
  fetcher: Fetcher,
  url: string,
  version: string | undefined,
): Promise<StructureDefinition | undefined> {
  if (!/^https?:\/\//i.test(url)) return undefined;
  const body = await getJson(fetcher, url);
  const sd = body as StructureDefinition | undefined;
  if (sd?.resourceType !== 'StructureDefinition' || sd.url !== url) return undefined;
  if (version && sd.version !== version) return undefined;
  return sd;
}

async function loadPackage(
  fetcher: Fetcher,
  name: string,
  version: string,
  count: () => void,
): Promise<LoadedPackage | undefined> {
  const key = `${name}#${version}`;
  const kept = fetcher.packages.get(key);
  if (kept) return kept;
  const o = fetcher.options;
  let bytes = await readCache(o.cache, key);
  if (!bytes) {
    count();
    bytes = await getBytes(fetcher, `${o.catalog}/${name}/${version}`);
    if (!bytes) return undefined;
    await writeCache(o.cache, key, bytes);
  }
  const pkg = await readPackage(bytes, name, version);
  if (pkg) fetcher.packages.set(key, pkg);
  return pkg;
}

/** A `.tgz` package: its `package.json` dependencies and its StructureDefinitions. */
export async function readPackage(
  tgz: Uint8Array,
  name: string,
  version: string,
): Promise<LoadedPackage | undefined> {
  let tar: Uint8Array;
  try {
    const zlib = await import('node:zlib');
    tar = new Uint8Array(zlib.gunzipSync(tgz));
  } catch {
    return undefined;
  }
  const pkg: LoadedPackage = { name, version, dependencies: {}, definitions: [] };
  const decoder = new TextDecoder();
  for (const file of untar(tar)) {
    if (!/^package\/[^/]+\.json$/.test(file.name)) continue;
    let json: unknown;
    try {
      json = JSON.parse(decoder.decode(file.data).replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    if (file.name === 'package/package.json') {
      const deps = (json as { dependencies?: Record<string, string> }).dependencies;
      if (deps && typeof deps === 'object') pkg.dependencies = { ...deps };
      continue;
    }
    const sd = json as StructureDefinition;
    if (sd?.resourceType === 'StructureDefinition' && typeof sd.url === 'string') {
      pkg.definitions.push(sd);
    }
  }
  return pkg;
}

/** The files of a tar archive (ustar, GNU long names, pax headers skipped). */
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
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(tar[offset + 156] ?? 0);
    const prefix = text(offset + 257, 6).startsWith('ustar') ? text(offset + 345, 155) : '';
    const plain = text(offset, 100);
    const dataStart = offset + 512;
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

async function getJson(fetcher: Fetcher, url: string): Promise<unknown> {
  const o = fetcher.options;
  try {
    const res = await o.fetch(url, {
      headers: { accept: 'application/fhir+json, application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

async function getBytes(fetcher: Fetcher, url: string): Promise<Uint8Array | undefined> {
  const o = fetcher.options;
  try {
    const res = await o.fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    if (!res.ok) return undefined;
    return new Uint8Array(await res.arrayBuffer());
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
