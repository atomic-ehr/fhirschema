// A terminology engine that knows only the value sets and code systems it is handed —
// the ones a test case brings with it — and answers only when it is certain:
//
//  - a value set whose `compose` is `include` by system alone (`{ system }`) or by a list
//    of concepts (`{ system, concept: [...] }`), with no `exclude`, `filter` or import;
//  - a whole system is its concepts when the CodeSystem is given with content `complete`;
//    without one its codes are not known here — a coding of it is `unknown`, with the system
//    named as the reason, and the next engine of the chain is asked. A system the engine has
//    no list of (LOINC, SNOMED CT) accepts no code on its word alone. A code the value set
//    lists itself is in it all the same;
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
// A question about a code system — no value set: a Coding no binding judges — is answered
// from the CodeSystem given under the url of `Coding.system`:
//
//  - none given, or several versions and none named: `unknown`, the next engine is asked;
//  - it is a supplement (content `supplement`, or it has `supplements`): the url of a
//    supplement is never the system of a Coding — `not-in`, with `supplementAsSystem`;
//  - content `complete`: a code that is not one of its concepts is `not-in`; one that is, is
//    `in` — unless the Coding has a display: displays are not looked at here, so whether
//    this one is right is left to the next engine (`unknown`, and why);
//  - any other content: `unknown`.
//
// Displays are not looked at. Used by scripts/official-suite.ts and the FSH validator through
// `resolveDeferred`.
import type { TerminologyEvaluator, TerminologyResult, TerminologyVerdict } from './index.js';

type Json = Record<string, unknown>;
/**
 * The codes of one system in a value set, and the version of the system they are of.
 * `whole`: the value set takes the whole system and its CodeSystem was not given complete —
 * a code that is not in `codes` may still be a code of it. `ofSystem`: the list is the
 * concepts of the CodeSystem given, not a list the value set writes itself.
 */
type Codes = {
  codes: Set<string>;
  whole: boolean;
  fold: boolean;
  version: string | undefined;
  ofSystem: boolean;
  /** The value set takes only active codes and which codes of the system are is not known. */
  unsure: boolean;
  /**
   * The codes whose being active was read from the CodeSystem given: in or out, they are
   * judged by that CodeSystem, not by the list of the value set alone.
   */
  sifted: Set<string>;
};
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

/**
 * What makes a concept inactive: the standard property (http://hl7.org/fhir/concept-properties)
 * and the values of it that say so. `deprecated` is not here — a deprecated code is not an
 * inactive one (ValueSet.compose.inactive).
 */
const CONCEPT_PROPERTIES = 'http://hl7.org/fhir/concept-properties#';
const INACTIVE: Record<string, string[]> = { inactive: ['true'], status: ['inactive', 'retired'] };

// A property of a concept is the standard one of that name when the CodeSystem declares its
// code with that uri — or declares no uri for the code, and the code is the name.
function standardProperty(codeSystem: Json, code: unknown, name: string): boolean {
  const declared = Array.isArray(codeSystem.property) ? (codeSystem.property as Json[]) : [];
  const uri = declared.find((p) => p.code === code)?.uri;
  return typeof uri === 'string' ? uri === CONCEPT_PROPERTIES + name : code === name;
}

function isInactive(codeSystem: Json, concept: Json): boolean {
  const properties = Array.isArray(concept.property) ? (concept.property as Json[]) : [];
  return properties.some((property) =>
    Object.entries(INACTIVE).some(
      ([name, values]) =>
        standardProperty(codeSystem, property.code, name) &&
        values.includes(String(property.valueBoolean ?? property.valueCode)),
    ),
  );
}

function conceptsOf(codeSystem: Json, only: (concept: Json) => boolean = () => true): string[] {
  const out: string[] = [];
  const walk = (concepts: unknown) => {
    for (const concept of Array.isArray(concepts) ? (concepts as Json[]) : []) {
      if (typeof concept.code === 'string' && only(concept)) out.push(concept.code);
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
  // `inactive: false`: the value set takes only the codes its systems hold active. Absent
  // or true, an inactive code is in as any other.
  const activeOnly = compose.inactive === false;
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
    let codes = new Set<string>();
    let whole = false;
    let ofSystem = false;
    const complete = codeSystem?.content === 'complete' ? codeSystem : undefined;
    if (Array.isArray(include.concept)) {
      codes = new Set((include.concept as Json[]).map((c) => fold(String(c.code), folded)));
    } else if (complete) {
      codes = new Set(conceptsOf(complete).map((c) => fold(c, folded)));
      ofSystem = true;
    } else whole = true;
    // Which codes are inactive only the CodeSystem says: given complete, they are taken out;
    // not given so, a code of the list may be one of them.
    const sifted = new Set<string>();
    if (activeOnly && complete) {
      for (const c of codes) sifted.add(c);
      for (const c of conceptsOf(complete, (concept) => isInactive(complete, concept)))
        codes.delete(fold(c, folded));
    }
    // The same for every include of one system and version: they are of one CodeSystem.
    const unsure = activeOnly && !complete;
    const had = systems.get(include.system);
    if (had === undefined) {
      systems.set(include.system, {
        codes,
        whole,
        fold: folded,
        version,
        ofSystem,
        unsure,
        sifted,
      });
      continue;
    }
    // Two includes of one system add up — when they are of one version of it.
    if (had.version !== version) return undefined;
    if (ofSystem) had.ofSystem = true;
    if (whole) had.whole = true;
    for (const code of codes) had.codes.add(code);
    for (const code of sifted) had.sifted.add(code);
  }
  return systems.size > 0 ? systems : undefined;
}

const notKnown = (system: string): TerminologyResult => ({
  verdict: 'unknown',
  reason: `the codes of ${system} are not known here: no CodeSystem of it with content complete was given`,
});

const activeNotKnown = (system: string): TerminologyResult => ({
  verdict: 'unknown',
  reason: `whether the code is active in ${system} is not known here: the value set takes only active codes, and no CodeSystem of it with content complete was given`,
});

const activeInVersionNotKnown = (system: string, version: string): TerminologyResult => ({
  verdict: 'unknown',
  reason: `whether the code is active in version ${version} of ${system} is not known here: the value set takes only active codes, and the CodeSystem given states no version`,
});

const verdictOf = (result: TerminologyResult): TerminologyVerdict =>
  typeof result === 'string' ? result : result.verdict;

function coding(systems: Map<string, Codes>, value: Json): TerminologyResult {
  if (typeof value.system !== 'string' || typeof value.code !== 'string') return 'unknown';
  const included = systems.get(value.system);
  if (included === undefined) return 'not-in';
  // A coding of another version of the system than the include is of is not judged by it.
  // Nor is one that names a version judged by the concepts of a CodeSystem that states
  // none: whether that list is the list of the version named is not known. A list the value
  // set writes itself is its own, whatever the version — but which of its codes are active
  // was read from that CodeSystem, so a listed code is not judged either; one not listed is
  // out all the same.
  const asked = named(value.version);
  if (asked !== undefined) {
    if (included.version !== undefined && asked !== included.version) return 'unknown';
    if (included.version === undefined && included.ofSystem) return 'unknown';
    if (included.version === undefined && included.sifted.has(fold(value.code, included.fold)))
      return activeInVersionNotKnown(value.system, asked);
  }
  if (included.codes.has(fold(value.code, included.fold)))
    return included.unsure ? activeNotKnown(value.system) : 'in';
  return included.whole ? notKnown(value.system) : 'not-in';
}

// A bare code names no system: it is in when a list has it, out when every system is a
// list and none has it.
function code(systems: Map<string, Codes>, value: string): TerminologyResult {
  let open: TerminologyResult | undefined;
  for (const [system, included] of systems) {
    if (included.codes.has(fold(value, included.fold))) {
      if (!included.unsure) return 'in';
      open ??= activeNotKnown(system);
    } else if (included.whole) open ??= notKnown(system);
  }
  return open ?? 'not-in';
}

function verdict(systems: Map<string, Codes>, value: unknown): TerminologyResult {
  if (typeof value === 'string') return code(systems, value);
  if (value === null || typeof value !== 'object') return 'unknown';
  const object = value as Json;
  if (!Array.isArray(object.coding)) return coding(systems, object);
  // A CodeableConcept is in when one of its codings is, out when every one is out; a coding
  // that cannot be judged leaves the whole undecided, for the reason it gives.
  const each = (object.coding as Json[]).map((c) => coding(systems, c));
  if (each.some((r) => verdictOf(r) === 'in')) return 'in';
  if (each.length > 0 && each.every((r) => verdictOf(r) === 'not-in')) return 'not-in';
  return each.find((r) => typeof r !== 'string' && r.reason !== undefined) ?? 'unknown';
}

// FHIR, "Code System Supplements": "The CodeSystem.url for a supplement SHALL never appear
// in a Coding.system". A supplement is told as the Java validator tells it: by its content,
// or by naming what it supplements.
const isSupplement = (codeSystem: Json): boolean =>
  codeSystem.content === 'supplement' || typeof codeSystem.supplements === 'string';

// A Coding against the CodeSystem given under its system.
function inSystem(codeSystems: Held, value: unknown): TerminologyResult {
  if (!value || typeof value !== 'object') return 'unknown';
  const { system, code, version, display } = value as Json;
  if (typeof system !== 'string' || typeof code !== 'string') return 'unknown';
  const codeSystem = held(codeSystems, system, named(version));
  if (codeSystem === 'none' || codeSystem === 'several') return 'unknown';
  if (isSupplement(codeSystem)) return { verdict: 'not-in', supplementAsSystem: system };
  if (codeSystem.content !== 'complete') return 'unknown';
  const folded = codeSystem.caseSensitive === false;
  const asked = fold(code, folded);
  if (!conceptsOf(codeSystem).some((c) => fold(c, folded) === asked)) return 'not-in';
  if (typeof display !== 'string') return 'in';
  return {
    verdict: 'unknown',
    reason: `the code is in ${system}; whether its display is one of the system is not judged here`,
  };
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
      if (valueSet === undefined) return inSystem(codeSystems, value);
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
