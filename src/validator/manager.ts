// Definitions a resource refers to, from a package manager (DESIGN.md §11.2).
//
// fhirschema does not go to the network and does not install packages. A package manager —
// @atomic-ehr/fhir-canonical-manager — does: it holds the packages a project names, and with
// its `resolveMissing` option, turned on explicitly, installs the package a missing canonical
// is in. This file only asks it, by the shape below, for what a resource and the definitions
// found for it refer to, and turns each StructureDefinition into a schema of its package.

import { translate } from '../converter/index.js';
import type { FHIRSchema, StructureDefinition } from '../converter/types.js';
import type { RegistryPackage } from './registry.js';

type PackageRef = { name: string; version: string };
type ResolveOptions = { version?: string; sourceContext?: { package?: PackageRef; url?: string } };

/**
 * What is asked of a package manager — the methods of `CanonicalManager` of
 * @atomic-ehr/fhir-canonical-manager this uses. A miss throws, as there.
 */
export interface CanonicalSource {
  resolveEntry(
    url: string,
    options?: ResolveOptions,
  ): Promise<{ url?: string; version?: string; package?: PackageRef }>;
  resolve(url: string, options?: ResolveOptions): Promise<unknown>;
}

export interface ReferencedResult {
  /** The definitions found, by the package each is in — for `registry.with(packages)`. */
  packages: RegistryPackage[];
  /** Canonicals the manager does not have — not a StructureDefinition, or nowhere. */
  notFound: string[];
}

/**
 * Every StructureDefinition the resource refers to (`meta.profile`, extension urls) and
 * that those refer to in turn (`base`, profiles of types, `elementReference.profile`,
 * extension slices), from `manager`.
 *
 * A reference is asked in the package it is written in (`sourceContext`): the same url
 * may mean one version from one package and another from the next, so a url is asked
 * once per package, not once overall, and the order of the data does not choose. What
 * the manager answers for a reference of a package becomes a dependency of that package
 * (`dependencies`), so the registry finds the same version again. A definition the
 * manager returns twice (same package, url and version) is kept and walked once.
 * `have(url, within)` — what the caller already holds — is not asked for.
 */
export async function loadReferenced(opts: {
  manager: CanonicalSource;
  resource: unknown;
  have?: (url: string, within?: PackageRef) => boolean;
}): Promise<ReferencedResult> {
  const { manager, resource, have = () => false } = opts;
  const byPackage = new Map<string, RegistryPackage>();
  const notFound: string[] = [];
  const asked = new Set<string>();
  const kept = new Set<string>();
  const queue: Array<{ ref: string; within?: PackageRef }> = refsOfData(resource).map((ref) => ({
    ref,
  }));
  const packageOf = (ref: PackageRef): RegistryPackage => {
    const key = `${ref.name}#${ref.version}`;
    let pkg = byPackage.get(key);
    if (!pkg) {
      pkg = { name: ref.name, version: ref.version, schemas: [] };
      byPackage.set(key, pkg);
    }
    return pkg;
  };
  while (queue.length > 0) {
    const { ref, within } = queue.shift() as { ref: string; within?: PackageRef };
    const askKey = `${ref}\u0000${within ? `${within.name}#${within.version}` : ''}`;
    if (asked.has(askKey)) continue;
    asked.add(askKey);
    if (have(ref, within)) continue;
    const [url, version] = splitCanonical(ref);
    const options: ResolveOptions = {
      ...(version ? { version } : {}),
      ...(within ? { sourceContext: { package: within } } : {}),
    };
    let entry: { package?: PackageRef } | undefined;
    let sd: StructureDefinition | undefined;
    try {
      entry = await manager.resolveEntry(url, options);
      const found = (await manager.resolve(url, options)) as StructureDefinition | undefined;
      if (found?.resourceType === 'StructureDefinition') sd = found;
    } catch {
      sd = undefined;
    }
    if (!sd || !entry?.package) {
      if (!notFound.includes(ref)) notFound.push(ref);
      continue;
    }
    const home = entry.package;
    // The answer for a reference of a package is a dependency of that package — when the
    // reference names no version: then the manager chose it by the package's own
    // dependencies. \`url|2\` names its version itself; it says nothing about which version
    // the package's other references to the url mean (the registry finds a pinned version
    // wherever it is loaded).
    if (within && within.name !== home.name && !version) {
      const from = packageOf(within);
      from.dependencies = { ...from.dependencies, [home.name]: home.version };
    }
    const keptKey = `${home.name}#${home.version}\u0000${sd.url ?? url}|${sd.version ?? ''}`;
    if (kept.has(keptKey)) continue;
    let schema: FHIRSchema;
    try {
      schema = translate(sd);
    } catch {
      // What the converter cannot read is not in the registry either.
      if (!notFound.includes(ref)) notFound.push(ref);
      continue;
    }
    kept.add(keptKey);
    packageOf(home).schemas.push(schema);
    for (const next of refsOfSchema(schema)) {
      queue.push({ ref: next, within: home });
    }
  }
  // A package created only to carry a dependency, with no definition of its own, is
  // still returned: the registry merges it with the package the caller already holds.
  return { packages: [...byPackage.values()], notFound };
}

function splitCanonical(ref: string): [string, string | undefined] {
  const at = ref.indexOf('|');
  return at < 0 ? [ref, undefined] : [ref.slice(0, at), ref.slice(at + 1) || undefined];
}

const isAbsolute = (url: string) => /^(https?|urn):/i.test(url);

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
