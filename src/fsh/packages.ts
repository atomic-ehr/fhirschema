// The dependency packages of an FSH project, read from an unpacked package directory
// (`~/.fhir/packages/<name>#<version>/package`, as SUSHI keeps them): their
// StructureDefinitions as they are, with what `package.json` says. A package here is what
// fcm takes in memory (`createMemoryManager({ packages })`): fcm finds a definition by url
// and picks its version by the dependencies; the validator translates it (`createContext`).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { coreUrl, isAbsoluteUri } from '../converter/core-url.js';
import { loadSushi, type SushiLoader, sushiName } from './parse.js';

type Json = Record<string, unknown>;

/** One package: what its `package.json` says and its StructureDefinitions. */
export interface FshPackage {
  name: string;
  version: string;
  dependencies: Record<string, string>;
  /** `<dir>/<name>#<version>/package`; `virtual:<name>` for a package that has no files. */
  root: string;
  /** The files the StructureDefinitions were read from, in `root`. */
  files: string[];
  /** The StructureDefinitions, as the files have them. */
  resources: Json[];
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
    const files = structureDefinitionFiles(root);
    const pkg: FshPackage = {
      name: String(meta.name),
      version: String(meta.version),
      dependencies: (meta.dependencies ?? {}) as Record<string, string>,
      root,
      files,
      resources: files.map((file) => JSON.parse(readFileSync(join(root, file), 'utf8')) as Json),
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

/**
 * The R5 definitions SUSHI gives an R4 / R4B project (`Base`, the parent of a Logical, and
 * the types R4 may use from R5), as SUSHI gives them: a package of their own,
 * `sushi-r5forR4#1.0.0`, put after every other package. Taken from SUSHI itself
 * (`fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4`), for the FHIR versions SUSHI gives them to.
 */
export async function sushiR5ForR4(
  fhirVersion: string,
  load?: SushiLoader,
): Promise<FshPackage | undefined> {
  // One way to SUSHI (`loadSushi`): "not installed" is told as that, any other failure as
  // itself.
  const [sushi] = await loadSushi(load);
  const name = sushi.utils.getFHIRVersionInfo(fhirVersion)?.name;
  if (name !== 'R4' && name !== 'R4B') return undefined;
  // Asked for only when it is needed, and never taken for granted: a SUSHI that names these
  // definitions otherwise, or has none, would leave an R4 project without `Base`.
  const given = sushiName(sushi, 'fsh-sushi', 'fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4');
  if (!Array.isArray(given) || given.length === 0) {
    throw new Error(
      'Reading FSH: fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4 of SUSHI is not a list of definitions — fhirschema cannot read FSH with this version of SUSHI',
    );
  }
  const resources = (given as Json[]).map((sd) => {
    const { _timeTraveler: _, ...definition } = sd;
    return definition;
  });
  return {
    name: 'sushi-r5forR4',
    version: '1.0.0',
    dependencies: {},
    root: 'virtual:sushi-r5forR4',
    files: [],
    resources,
  };
}

/**
 * FSH names a parent or a type by url, by id or by name. The url of a bare name: a type of
 * the core (`Patient`) first, then a definition of a dependency by its name or id
 * (`USCorePatientProfile`, `us-core-patient`).
 */
export function packageNames(
  packages: FshPackage[],
  core: string,
  defaults: string[] = [],
): (ref: string) => string | undefined {
  const urls = new Set(packages.flatMap((p) => p.resources.map((sd) => String(sd.url))));
  let names: Map<string, string> | undefined;
  const index = () => {
    const map = new Map<string, string>();
    // A name the FSH's own dependencies define wins over the same name in a package that
    // is loaded by default: `Variant` of genomics-reporting, not the core extension.
    const isDefault = (p: FshPackage) => defaults.includes(`${p.name}#${p.version}`);
    const ordered = [...packages.filter((p) => !isDefault(p)), ...packages.filter(isDefault)];
    for (const pkg of ordered) {
      if (pkg.name === core) continue;
      for (const sd of pkg.resources) {
        const url = String(sd.url);
        for (const key of [sd.name, sd.id, url.split('/').pop()]) {
          if (typeof key === 'string' && key && !map.has(key)) map.set(key, url);
        }
      }
    }
    return map;
  };
  return (ref) => {
    if (isAbsoluteUri(ref)) return ref;
    if (urls.has(coreUrl(ref))) return coreUrl(ref);
    names ??= index();
    return names.get(ref);
  };
}

// `.index.json` names the type of every file, so 4000 value sets of a terminology package
// are not opened to find its 30 profiles.
function structureDefinitionFiles(root: string): string[] {
  const index = join(root, '.index.json');
  if (existsSync(index)) {
    const files = (JSON.parse(readFileSync(index, 'utf8')) as { files?: Json[] }).files ?? [];
    return files
      .filter((f) => f.resourceType === 'StructureDefinition' && typeof f.url === 'string')
      .map((f) => String(f.filename));
  }
  const files: string[] = [];
  for (const filename of readdirSync(root)) {
    if (!filename.endsWith('.json') || filename === 'package.json') continue;
    const r = JSON.parse(readFileSync(join(root, filename), 'utf8')) as Json;
    if (r.resourceType === 'StructureDefinition' && typeof r.url === 'string') files.push(filename);
  }
  return files;
}

/**
 * A key of the packages and their files, for the file cache of translations: a package
 * edited in place (`#current`, a local build) or another directory with the same
 * `name#version` gets a cache of its own. A package without files is keyed by its content.
 * The dependencies of every package and the FSH's own (`own`, the roots) are in the key, in
 * their order: they pick the version of a url without `|version`, so the same packages with
 * another dependency answer otherwise.
 */
export function packagesKey(packages: FshPackage[], own: Record<string, string> = {}): string {
  const key = packages.map((pkg) => ({
    id: `${pkg.name}#${pkg.version}`,
    root: pkg.root,
    dependencies: Object.entries(pkg.dependencies),
    files: pkg.files.map((file) => {
      const stat = statSync(join(pkg.root, file));
      return [file, stat.size, stat.mtimeMs];
    }),
    ...(pkg.files.length ? {} : { resources: pkg.resources }),
  }));
  const hash = createHash('sha256').update(
    JSON.stringify({ own: Object.entries(own), packages: key }),
  );
  return `fsh-${hash.digest('hex').slice(0, 16)}`;
}
