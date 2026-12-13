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
// Displays and versions of code systems are not looked at. Used by
// scripts/official-suite.ts through `resolveDeferred`.
import type { TerminologyEvaluator, TerminologyVerdict } from '../../src/validator/index';

type Json = Record<string, unknown>;
type Codes = 'any' | { codes: Set<string>; fold: boolean };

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
function compile(valueSet: Json, codeSystems: Map<string, Json>): Map<string, Codes> | undefined {
  const compose = valueSet.compose as Json | undefined;
  if (!compose) return undefined;
  if (Array.isArray(compose.exclude) && compose.exclude.length > 0) return undefined;
  const systems = new Map<string, Codes>();
  for (const include of Array.isArray(compose.include) ? (compose.include as Json[]) : []) {
    if (include.valueSet !== undefined || include.filter !== undefined) return undefined;
    if (typeof include.system !== 'string') return undefined;
    const codeSystem = codeSystems.get(include.system);
    const folded = codeSystem?.caseSensitive === false;
    let codes: Codes = 'any';
    if (Array.isArray(include.concept)) {
      const listed = (include.concept as Json[]).map((c) => fold(String(c.code), folded));
      codes = { codes: new Set(listed), fold: folded };
    } else if (codeSystem?.content === 'complete') {
      codes = { codes: new Set(conceptsOf(codeSystem).map((c) => fold(c, folded))), fold: folded };
    }
    const had = systems.get(include.system);
    if (had === undefined) systems.set(include.system, codes);
    else if (had === 'any' || codes === 'any') systems.set(include.system, 'any');
    else for (const code of codes.codes) had.codes.add(code);
  }
  return systems.size > 0 ? systems : undefined;
}

function coding(systems: Map<string, Codes>, value: Json): TerminologyVerdict {
  if (typeof value.system !== 'string' || typeof value.code !== 'string') return 'unknown';
  const codes = systems.get(value.system);
  if (codes === undefined) return 'not-in';
  if (codes === 'any') return 'in';
  return codes.codes.has(fold(value.code, codes.fold)) ? 'in' : 'not-in';
}

// A bare code names no system: it is in when a list has it, out when every system is a
// list and none has it.
function code(systems: Map<string, Codes>, value: string): TerminologyVerdict {
  let open = false;
  for (const codes of systems.values()) {
    if (codes === 'any') open = true;
    else if (codes.codes.has(fold(value, codes.fold))) return 'in';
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

/** `resources`: ValueSets and CodeSystems, the ones that win first. Others are ignored. */
export function localTerminology(resources: Json[]): TerminologyEvaluator {
  const codeSystems = new Map<string, Json>();
  const valueSets = new Map<string, Json>();
  for (const resource of resources) {
    if (typeof resource.url !== 'string') continue;
    const into =
      resource.resourceType === 'ValueSet'
        ? valueSets
        : resource.resourceType === 'CodeSystem'
          ? codeSystems
          : undefined;
    if (!into) continue;
    if (!into.has(resource.url)) into.set(resource.url, resource);
    const versioned = `${resource.url}|${String(resource.version ?? '')}`;
    if (resource.version !== undefined && !into.has(versioned)) into.set(versioned, resource);
  }
  const compiled = new Map<Json, Map<string, Codes> | undefined>();
  return {
    validateCode(valueSet, value) {
      // A question about a code system (no value set) is left to the next engine.
      if (valueSet === undefined) return 'unknown';
      // A pinned version is that version or nothing.
      const found = valueSets.get(valueSet);
      if (!found) return 'unknown';
      if (!compiled.has(found)) compiled.set(found, compile(found, codeSystems));
      const systems = compiled.get(found);
      return systems ? verdict(systems, value) : 'unknown';
    },
  };
}
