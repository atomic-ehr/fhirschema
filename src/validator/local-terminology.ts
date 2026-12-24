// A terminology engine that knows only the value sets and code systems it is handed —
// the ones a test case brings with it — and answers only when it is certain:
//
//  - a value set whose `compose` is `include` by system alone (`{ system }`) or by a list
//    of concepts (`{ system, concept: [...] }`), with no `exclude`, `filter` or import;
//  - a whole system is its concepts when the CodeSystem is given with content `complete`,
//    otherwise "any code of that system";
//  - a coding of a system that is not included is NOT in the value set; a code missing
//    from a list is not in it; everything else is `unknown`, never a guess.
//
// Versions are part of the question, and the order the resources are given in is not:
//
//  - `url|version` is that version of the value set or `unknown`; a bare `url` is the value
//    set when one version of it was given, and `unknown` when several were — which one is
//    meant is not this engine's to pick;
//  - `include.version` is that version of the code system; without it a code system given in
//    several versions makes the value set undecided;
//  - a coding that names a version other than the one the include is of is `unknown`; so is
//    one that names a version when the codes are the concepts of a CodeSystem that states
//    none (a list the value set writes itself is its own, whatever the version);
//  - an empty version names nothing: `url|` is `url`.
//
// The same url in the same version given twice is one resource: the first given. A caller
// that lays its own resources over those of packages gives its own first.
//
// Displays are not looked at. Used by scripts/official-suite.ts and the FSH validator through
// `resolveDeferred`.
import type { TerminologyEvaluator, TerminologyVerdict } from './index.js';

type Json = Record<string, unknown>;
/**
 * The codes of one system in a value set, and the version of the system they are of.
 * `ofSystem`: the list is the concepts of the CodeSystem given, not a list the value set
 * writes itself.
 */
type Codes = { codes: 'any' | Set<string>; fold: boolean; version?: string; ofSystem?: boolean };
/** Every resource given under one url, in the order given. */
type Held = Map<string, Json[]>;

// A version that is named: an empty one names nothing (`url|` is `url`).
const named = (version: unknown): string | undefined =>
  typeof version === 'string' && version !== '' ? version : undefined;

const versionOf = (resource: Json): string | undefined => named(resource.version);

// The resource a reference names: that version when one is named; else the only version
// given. `several` — more than one version and none named.
function held(all: Held, url: string, version: string | undefined): Json | 'none' | 'several' {
  const given = all.get(url) ?? [];
  if (version !== undefined) return given.find((r) => versionOf(r) === version) ?? 'none';
  const versions = new Set(given.map((r) => versionOf(r) ?? ''));
  if (versions.size > 1) return 'several';
  return given[0] ?? 'none';
}

const fold = (code: string, on: boolean): string => (on ? code.toLowerCase() : code);

function conceptsOf(codeSystem: Json): string[] {
  const out: string[] = [];
  const walk = (concepts: unknown) => {
    for (const concept of Array.isArray(concepts) ? (concepts as Json[]) : []) {
      if (typeof concept.code === 'string') out.push(concept.code);
      walk(concept.concept);
    }
  };
  walk(codeSystem.concept);
  return out;
}

// system → its codes in this value set; `undefined` when the value set is not one this
// engine can decide.
function compile(valueSet: Json, codeSystems: Held): Map<string, Codes> | undefined {
  const compose = valueSet.compose as Json | undefined;
  if (!compose) return undefined;
  if (Array.isArray(compose.exclude) && compose.exclude.length > 0) return undefined;
  const systems = new Map<string, Codes>();
  for (const include of Array.isArray(compose.include) ? (compose.include as Json[]) : []) {
    if (include.valueSet !== undefined || include.filter !== undefined) return undefined;
    if (typeof include.system !== 'string') return undefined;
    const pinned = named(include.version);
    const found = held(codeSystems, include.system, pinned);
    // Several versions of the system and none named: which codes are meant is not known.
    if (found === 'several') return undefined;
    const codeSystem = found === 'none' ? undefined : found;
    const version = pinned ?? (codeSystem ? versionOf(codeSystem) : undefined);
    const folded = codeSystem?.caseSensitive === false;
    let codes: Codes['codes'] = 'any';
    let ofSystem = false;
    if (Array.isArray(include.concept)) {
      codes = new Set((include.concept as Json[]).map((c) => fold(String(c.code), folded)));
    } else if (codeSystem?.content === 'complete') {
      codes = new Set(conceptsOf(codeSystem).map((c) => fold(c, folded)));
      ofSystem = true;
    }
    const had = systems.get(include.system);
    if (had === undefined) {
      systems.set(include.system, {
        codes,
        fold: folded,
        ...(version ? { version } : {}),
        ...(ofSystem ? { ofSystem } : {}),
      });
      continue;
    }
    // Two includes of one system add up — when they are of one version of it.
    if (had.version !== version) return undefined;
    if (ofSystem) had.ofSystem = true;
    if (had.codes === 'any' || codes === 'any') had.codes = 'any';
    else for (const code of codes) had.codes.add(code);
  }
  return systems.size > 0 ? systems : undefined;
}

function coding(systems: Map<string, Codes>, value: Json): TerminologyVerdict {
  if (typeof value.system !== 'string' || typeof value.code !== 'string') return 'unknown';
  const included = systems.get(value.system);
  if (included === undefined) return 'not-in';
  // A coding of another version of the system than the include is of is not judged by it.
  // Nor is one that names a version judged by the concepts of a CodeSystem that states
  // none: whether that list is the list of the version named is not known. A list the value
  // set writes itself is its own, whatever the version.
  const asked = named(value.version);
  if (asked !== undefined) {
    if (included.version !== undefined && asked !== included.version) return 'unknown';
    if (included.version === undefined && included.ofSystem) return 'unknown';
  }
  if (included.codes === 'any') return 'in';
  return included.codes.has(fold(value.code, included.fold)) ? 'in' : 'not-in';
}

// A bare code names no system: it is in when a list has it, out when every system is a
// list and none has it.
function code(systems: Map<string, Codes>, value: string): TerminologyVerdict {
  let open = false;
  for (const included of systems.values()) {
    if (included.codes === 'any') open = true;
    else if (included.codes.has(fold(value, included.fold))) return 'in';
  }
  return open ? 'unknown' : 'not-in';
}

function verdict(systems: Map<string, Codes>, value: unknown): TerminologyVerdict {
  if (typeof value === 'string') return code(systems, value);
  if (value === null || typeof value !== 'object') return 'unknown';
  const object = value as Json;
  if (!Array.isArray(object.coding)) return coding(systems, object);
  // A CodeableConcept is in when one of its codings is.
  const each = (object.coding as Json[]).map((c) => coding(systems, c));
  if (each.includes('in')) return 'in';
  return each.length > 0 && each.every((v) => v === 'not-in') ? 'not-in' : 'unknown';
}

/**
 * `resources`: ValueSets and CodeSystems; others are ignored. Their order decides nothing but
 * which of two resources of one url and one version is kept — the first.
 */
export function localTerminology(resources: Json[]): TerminologyEvaluator {
  const codeSystems: Held = new Map();
  const valueSets: Held = new Map();
  for (const resource of resources) {
    if (typeof resource.url !== 'string') continue;
    const into =
      resource.resourceType === 'ValueSet'
        ? valueSets
        : resource.resourceType === 'CodeSystem'
          ? codeSystems
          : undefined;
    if (!into) continue;
    const given = into.get(resource.url) ?? [];
    into.set(resource.url, given);
    if (!given.some((r) => versionOf(r) === versionOf(resource))) given.push(resource);
  }
  const compiled = new Map<Json, Map<string, Codes> | undefined>();
  return {
    validateCode(valueSet, value) {
      // A question about a code system (no value set) is left to the next engine.
      if (valueSet === undefined) return 'unknown';
      const bar = valueSet.indexOf('|');
      const url = bar < 0 ? valueSet : valueSet.slice(0, bar);
      const version = bar < 0 ? undefined : named(valueSet.slice(bar + 1));
      // A named version is that version or nothing; no version named and several given —
      // not this engine's to pick.
      const found = held(valueSets, url, version);
      if (found === 'none' || found === 'several') return 'unknown';
      if (!compiled.has(found)) compiled.set(found, compile(found, codeSystems));
      const systems = compiled.get(found);
      return systems ? verdict(systems, value) : 'unknown';
    },
  };
}
