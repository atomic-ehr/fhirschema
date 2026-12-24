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

/** What a bare name answers: the definition taken, and the others the name could have meant. */
export interface NamedDefinition {
  url: string;
  /** `name#version` of the package the definition is in; none for a url or a type of the core. */
  package?: string;
  /** Other definitions of the same name, as near as the one taken: the name does not choose. */
  others: { url: string; package: string }[];
}

/**
 * FSH names a parent or a type by url, by id or by name. The url of a bare name: a type of
 * the core (`Patient`) first, then a definition of a dependency by its name, its id or the
 * tail of its url (`USCorePatientProfile`, `us-core-patient`).
 *
 * A type of the core is a definition of the core packages only (`core`: the core itself and
 * what stands in for it — the R5 definitions SUSHI gives an R4 project): a dependency that
 * defines `…/StructureDefinition/Thing` under the address of the core does not make `Thing` a
 * type of the core, it is one more definition named `Thing`.
 *
 * A name may be defined more than once. The nearest wins: what the FSH depends on directly
 * (`dependencies` — a package loaded by default too, when the FSH names it itself), then what
 * those depend on, level by level, and the packages loaded by default (`defaults`) last —
 * `Variant` of genomics-reporting, not the core extension. Among definitions equally near the
 * first in the order the FSH names its dependencies is taken (then the order their own
 * dependencies are reached in), as SUSHI takes one by its order of loading, and the rest are
 * told (`others`): nothing is chosen without a word.
 */
export function packageNames(
  packages: FshPackage[],
  core: string | string[],
  defaults: string[] = [],
  dependencies: string[] = [],
): (ref: string) => NamedDefinition | undefined {
  const [coreName, ...coreLike] = [core].flat();
  const coreUrls = new Set(
    packages
      .filter((p) => p.name === coreName || coreLike.includes(p.name))
      .flatMap((p) => p.resources.map((sd) => String(sd.url))),
  );
  const idOf = (p: FshPackage) => `${p.name}#${p.version}`;
  type Candidate = { url: string; package: string; rank: number; order: number };
  let names: Map<string, Candidate[]> | undefined;
  const index = () => {
    // How far a package is from the FSH: 0 — named by it, 1 — a dependency of those, …
    const depth = new Map<string, number>(dependencies.map((id) => [id, 0]));
    const byId = new Map(packages.map((p) => [idOf(p), p]));
    const queue = [...dependencies];
    while (queue.length) {
      const id = queue.shift() as string;
      for (const [name, version] of Object.entries(byId.get(id)?.dependencies ?? {})) {
        const next = `${name}#${version}`;
        if (depth.has(next)) continue;
        depth.set(next, (depth.get(id) as number) + 1);
        queue.push(next);
      }
    }
    // Without the list of what the FSH names, every package that is not a default is as near.
    const unreached = dependencies.length ? Number.MAX_SAFE_INTEGER - 1 : 0;
    // What the FSH names itself is the nearest, a default package too; a default package it
    // only reaches through another is still the farthest.
    const rankOf = (p: FshPackage) => {
      if (dependencies.includes(idOf(p))) return 0;
      return defaults.includes(idOf(p))
        ? Number.MAX_SAFE_INTEGER
        : (depth.get(idOf(p)) ?? unreached);
    };
    // The order among packages equally near is the order the FSH names them in, then the
    // order they are reached in — not the order they happen to be loaded in (the default
    // packages are loaded first, also one the FSH names after another).
    const reached = [...depth.keys()];
    const orderOf = (p: FshPackage, loaded: number) => {
      const at = reached.indexOf(idOf(p));
      return at >= 0 ? at : reached.length + loaded;
    };
    const map = new Map<string, Candidate[]>();
    for (const [loaded, pkg] of packages.entries()) {
      if (pkg.name === coreName) continue;
      const rank = rankOf(pkg);
      const order = orderOf(pkg, loaded);
      for (const sd of pkg.resources) {
        const url = String(sd.url);
        for (const key of new Set([sd.name, sd.id, url.split('/').pop()])) {
          if (typeof key !== 'string' || !key) continue;
          const held = map.get(key) ?? [];
          if (!map.has(key)) map.set(key, held);
          held.push({ url, package: idOf(pkg), rank, order });
        }
      }
    }
    return map;
  };
  return (ref) => {
    if (isAbsoluteUri(ref)) return { url: ref, others: [] };
    if (coreUrls.has(coreUrl(ref))) return { url: coreUrl(ref), others: [] };
    names ??= index();
    const candidates = names.get(ref);
    if (!candidates) return undefined;
    // The nearest first, and only then one for each url: a url that a farther package holds
    // too is still the url of the nearest one.
    const nearest = Math.min(...candidates.map((c) => c.rank));
    const [taken, ...others] = candidates
      .filter((c) => c.rank === nearest)
      .sort((a, b) => a.order - b.order)
      .filter((c, i, all) => all.findIndex((o) => o.url === c.url) === i);
    if (!taken) return undefined;
    return {
      url: taken.url,
      package: taken.package,
      others: others.map((c) => ({ url: c.url, package: c.package })),
    };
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
