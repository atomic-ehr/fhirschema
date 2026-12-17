// The dependency packages of an FSH project, read from an unpacked package directory
// (`~/.fhir/packages/<name>#<version>/package`, as SUSHI keeps them) and offered as a package
// manager (`PackageManager` of the validator): the StructureDefinitions as they are, found by
// url. Translation to schemas is the validator's (`createContext` → `fromFcm`), not ours.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { coreUrl } from '../converter/core-url.js';
import type {
  PackageEntry as ManagerEntry,
  PackageManager,
  PackageRef,
  ResolveOptions,
} from '../validator/source.js';

type Json = Record<string, unknown>;

/** One unpacked package: what its `package.json` says and where its definitions are. */
export interface FshPackage {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  /** `<dir>/<name>#<version>/package` */
  root: string;
  /** Its StructureDefinitions, as the package index names them. */
  entries: PackageEntry[];
}

export interface PackageEntry {
  filename: string;
  url: string;
  id?: string;
  version?: string;
  type?: string;
  derivation?: string;
}

/**
 * The packages `roots` name (`name#version`) and, transitively, what they depend on, read
 * from `dir`. The core package (`core`, a package name) is given by the FHIR version: the
 * other packages name it under several versions, and those are not followed. A package that
 * is not in `dir` is an error: a profile whose parent silently went missing would make every
 * Instance look wrong.
 */
export function loadPackages(roots: string[], core: string, dir: string): FshPackage[] {
  const loaded = new Map<string, FshPackage>();
  const queue = [...roots];
  const missing: string[] = [];
  while (queue.length) {
    const id = queue.shift() as string;
    if (loaded.has(id)) continue;
    const root = join(dir, id, 'package');
    if (!existsSync(join(root, 'package.json'))) {
      if (!missing.includes(id)) missing.push(id);
      continue;
    }
    const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Json;
    const pkg: FshPackage = {
      name: String(meta.name),
      version: String(meta.version),
      dependencies: (meta.dependencies ?? {}) as Record<string, string>,
      root,
      entries: structureDefinitionEntries(root),
    };
    loaded.set(id, pkg);
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      if (name !== core) queue.push(`${name}#${version}`);
    }
  }
  if (missing.length) {
    throw new Error(`FSH dependencies are not in ${dir}: ${missing.join(', ')}`);
  }
  return [...loaded.values()];
}

/** A miss, as fcm says it: the validator reads the `code`, never the message. */
class NotFound extends Error {
  code = 'NOT_FOUND';
}

/** An entry this manager did not give out, as fcm says it. */
class InvalidReference extends Error {
  code = 'INVALID_REFERENCE';
}

/**
 * The packages as a package manager. A url is answered from the package the question is
 * asked in when that package has it, else from the first package that has it (in the
 * order given: the core first). A definition is read from its file on first use and kept.
 */
export function packageManager(packages: FshPackage[]): PackageManager & {
  /** The packages, `name#version`. */
  ids: string[];
} {
  const byUrl = new Map<string, Array<{ pkg: FshPackage; entry: PackageEntry }>>();
  for (const pkg of packages) {
    for (const entry of pkg.entries) {
      const list = byUrl.get(entry.url) ?? [];
      list.push({ pkg, entry });
      byUrl.set(entry.url, list);
    }
  }
  const read = new Map<string, unknown>();
  const byId = new Map<string, { pkg: FshPackage; entry: PackageEntry }>();
  const pick = (url: string, options?: ResolveOptions) => {
    const all = byUrl.get(url);
    if (!all) throw new NotFound(`${url} is not in the FSH dependencies`);
    const versioned = options?.version
      ? all.filter((x) => x.entry.version === options.version)
      : all;
    if (!versioned.length) throw new NotFound(`${url}|${options?.version} is not there`);
    const from = options?.sourceContext?.package;
    return (
      (from && versioned.find((x) => x.pkg.name === from.name && x.pkg.version === from.version)) ||
      (versioned[0] as { pkg: FshPackage; entry: PackageEntry })
    );
  };
  return {
    ids: packages.map((p) => `${p.name}#${p.version}`),
    async resolveEntry(url, options) {
      const found = pick(url, options);
      const id = `${found.pkg.name}#${found.pkg.version}/${found.entry.filename}`;
      byId.set(id, found);
      return {
        id,
        resourceType: 'StructureDefinition',
        package: { name: found.pkg.name, version: found.pkg.version } satisfies PackageRef,
      };
    },
    async read(reference) {
      const found = byId.get(reference.id);
      if (!found) throw new InvalidReference(`${reference.id} was not given by these packages`);
      const file = join(found.pkg.root, found.entry.filename);
      if (!read.has(file)) read.set(file, JSON.parse(readFileSync(file, 'utf8')));
      return read.get(file);
    },
  };
}

/**
 * FSH names a parent or a type by url, by id or by name. The url of a bare name: a type of
 * the core (`Patient`) first, then a definition of a dependency by its name or id
 * (`USCorePatientProfile`, `us-core-patient`). The names are read from the definitions once.
 */
export function packageNames(
  packages: FshPackage[],
  core: string,
  defaults: string[] = [],
): (ref: string) => string | undefined {
  const urls = new Set(packages.flatMap((p) => p.entries.map((e) => e.url)));
  let names: Map<string, string> | undefined;
  const index = () => {
    const map = new Map<string, string>();
    // A name the FSH's own dependencies define wins over the same name in a package that
    // is loaded by default: `Variant` of genomics-reporting, not the core extension.
    const isDefault = (p: FshPackage) => defaults.includes(`${p.name}#${p.version}`);
    const ordered = [...packages.filter((p) => !isDefault(p)), ...packages.filter(isDefault)];
    for (const pkg of ordered) {
      if (pkg.name === core) continue;
      for (const entry of pkg.entries) {
        const sd = JSON.parse(readFileSync(join(pkg.root, entry.filename), 'utf8')) as Json;
        for (const key of [sd.name, entry.id, entry.url.split('/').pop()]) {
          if (typeof key === 'string' && key && !map.has(key)) map.set(key, entry.url);
        }
      }
    }
    return map;
  };
  return (ref) => {
    if (ref.includes('/')) return ref;
    if (urls.has(coreUrl(ref))) return coreUrl(ref);
    names ??= index();
    return names.get(ref);
  };
}

// `.index.json` names the type of every file, so 4000 value sets of a terminology package
// are not opened to find its 30 profiles.
function structureDefinitionEntries(root: string): PackageEntry[] {
  const index = join(root, '.index.json');
  if (existsSync(index)) {
    const files = (JSON.parse(readFileSync(index, 'utf8')) as { files?: Json[] }).files ?? [];
    return files
      .filter((f) => f.resourceType === 'StructureDefinition' && typeof f.url === 'string')
      .map((f) => ({
        filename: String(f.filename),
        url: String(f.url),
        id: f.id as string | undefined,
        version: f.version as string | undefined,
        type: f.type as string | undefined,
        derivation: f.derivation as string | undefined,
      }));
  }
  const entries: PackageEntry[] = [];
  for (const filename of readdirSync(root)) {
    if (!filename.endsWith('.json') || filename === 'package.json') continue;
    const r = JSON.parse(readFileSync(join(root, filename), 'utf8')) as Json;
    if (r.resourceType !== 'StructureDefinition' || typeof r.url !== 'string') continue;
    entries.push({
      filename,
      url: r.url,
      id: r.id as string | undefined,
      version: r.version as string | undefined,
      type: r.type as string | undefined,
      derivation: r.derivation as string | undefined,
    });
  }
  return entries;
}

/**
 * A key of the packages and their files, for the file cache of translations: a package
 * edited in place (`#current`, a local build) or another directory with the same
 * `name#version` gets a cache of its own.
 */
export function packagesKey(packages: FshPackage[]): string {
  const hash = createHash('sha256');
  for (const pkg of packages) {
    hash.update(`${pkg.name}#${pkg.version}\u0000${pkg.root}\n`);
    for (const entry of pkg.entries) {
      const stat = statSync(join(pkg.root, entry.filename));
      hash.update(`${entry.filename}:${stat.size}:${stat.mtimeMs}\n`);
    }
  }
  return `fsh-${hash.digest('hex').slice(0, 16)}`;
}

const OWN: PackageRef = { name: 'fsh', version: '0.0.0' };

/** StructureDefinitions in memory (what the FSH compiled to) as a package of their own. */
export function definitionsPackage(structureDefinitions: Json[]): PackageManager {
  const byUrl = new Map<string, Json>();
  for (const sd of structureDefinitions) byUrl.set(String(sd.url), sd);
  // The ids this package gave out — and only those — are read back: an id from another
  // package, or from another FSH package, is not ours even when it looks alike.
  const given = new Map<string, Json>();
  const tag = `fsh-${++definitionPackages}`;
  return {
    async resolveEntry(url): Promise<ManagerEntry> {
      const sd = byUrl.get(url);
      if (!sd) throw new NotFound(`${url} is not defined by the FSH`);
      const id = `${tag}:${url}`;
      given.set(id, sd);
      return { id, resourceType: 'StructureDefinition', package: OWN };
    },
    async read(reference) {
      const sd = given.get(reference.id);
      if (!sd) throw new InvalidReference(`${reference.id} was not given by this FSH package`);
      return sd;
    },
  };
}
let definitionPackages = 0;

/**
 * The StructureDefinitions first, then the packages. Each entry is read by the layer that
 * gave it out: the id is wrapped with the layer, so the two layers' ids never mix.
 */
export function withDefinitions(
  structureDefinitions: Json[],
  packages: PackageManager,
): PackageManager {
  const own = definitionsPackage(structureDefinitions);
  const urls = new Set(structureDefinitions.map((sd) => String(sd.url)));
  const layers = { own, packages } as const;
  type Layer = keyof typeof layers;
  const wrap = (layer: Layer, entry: ManagerEntry): ManagerEntry => ({
    ...entry,
    id: JSON.stringify([layer, entry.id]),
  });
  return {
    resolveEntry: async (url, o) =>
      urls.has(url)
        ? wrap('own', await own.resolveEntry(url, o))
        : wrap('packages', await packages.resolveEntry(url, o)),
    // Asynchronous like every read: a wrong id is a rejected promise, not a throw.
    read: async (entry) => {
      let layer: unknown;
      let id: unknown;
      try {
        [layer, id] = JSON.parse(entry.id) as [unknown, unknown];
      } catch {
        throw new InvalidReference(`${entry.id} was not given by this manager`);
      }
      if ((layer !== 'own' && layer !== 'packages') || typeof id !== 'string') {
        throw new InvalidReference(`${entry.id} was not given by this manager`);
      }
      return layers[layer].read({ ...entry, id });
    },
  };
}
