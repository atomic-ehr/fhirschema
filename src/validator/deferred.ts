// Checks the validator does not make itself, because they need something outside the
// schemas and the resource: a terminology service (is this code in that value set?) and
// a store of resources (does the referenced resource exist?). The walk only COLLECTS
// them — `ValidationResult.deferred` — and `settle` answers a list of them with the
// engines it is given: each distinct question once, in one call when the engine takes a
// batch (and a second one for the codings that waited for a binding). DESIGN.md §12,
// docs/deferred-checks.md.

import { basesOf, MAX_BASES } from '../converter/bases.js';
import { versionOfDefinition } from '../converter/core-url.js';
import { defined } from '../converter/defined.js';
import type { FHIRSchema } from '../converter/types.js';
import type { RuleAddress } from './config.js';
import { FS } from './errors.js';
import type {
  IssueSeverity,
  ReferenceAnswer,
  ReferenceResolver,
  TerminologyEvaluator,
  TerminologyResult,
  ValidationIssue,
} from './index.js';
import type { SchemaPath } from './schema-path.js';
import { type DefinitionResolver, packageRefOf, refOfQuestion } from './source.js';
import { terminologyKey } from './terminology.js';

/** A coded value against the value set an element binds it to. */
export interface DeferredBinding {
  type: 'terminology';
  path: (string | number)[];
  /** The value as it is in the resource: a code, a Coding, a CodeableConcept, … */
  value: unknown;
  /** The FHIR type of the value: `code`, `Coding`, `CodeableConcept`, … */
  valueType?: string;
  /** The bound value set, with the version `settings.versions` gives it. */
  valueSet: string;
  strength: 'required' | 'extensible' | 'preferred';
  /** The schema the binding came from, as on an issue. */
  schema?: string;
  /** The address of the rule: what `settings.skip` / `settings.severity` select it by. */
  rule: RuleAddress;
  /** The level `settings.severity` gives the rule; absent — the default of the finding. */
  severity?: IssueSeverity;
  /** Why the rule applied here, as on an issue: written when the check is collected. */
  schemaPaths?: SchemaPath[];
  schemaPathsOmitted?: number;
}

/**
 * A code against its own code system: does the system have the code, with that display?
 * Asked of every Coding and Quantity no binding judges — no binding, or an example one —
 * and of the codings of a concept its binding did not find in the value set, as the Java
 * validator does. DESIGN.md §5.21.
 */
export interface DeferredCode {
  type: 'code';
  /** The path of the Coding. */
  path: (string | number)[];
  /** The Coding: `system` and `code`, `version` and `display` when given. */
  value: { system: string; code: string; version?: string; display?: string };
  /**
   * The path of the CodeableConcept this Coding is in, when a binding judges that concept:
   * the Coding is asked about only when no binding there answers that the concept is in
   * its value set.
   */
  within?: (string | number)[];
  rule: RuleAddress;
  severity?: IssueSeverity;
  /** Why the rule applied here, as on an issue: written when the check is collected. */
  schemaPaths?: SchemaPath[];
  schemaPathsOmitted?: number;
}

/** A reference to another resource: does the target exist, and with the right profile? */
export interface DeferredReference {
  type: 'reference';
  /** The path of the `reference` string. */
  path: (string | number)[];
  reference: string;
  /**
   * The profiles required of the target: one list per rule that allows its type only
   * through profiles (`us-core-patient`, not `Patient`), and the target has to have one
   * profile of EVERY list. Absent — any resource of the type will do.
   */
  targetProfiles?: string[][];
  rule: RuleAddress;
  severity?: IssueSeverity;
  /** Why the rule applied here, as on an issue: written when the check is collected. */
  schemaPaths?: SchemaPath[];
  schemaPathsOmitted?: number;
}

export type Deferred = DeferredBinding | DeferredCode | DeferredReference;

export interface DeferredEngines {
  terminology?: TerminologyEvaluator;
  references?: ReferenceResolver;
  /**
   * Where definitions come from, to follow `base`: a target that claims a profile DERIVED
   * from a required one has it. Without it a claimed profile that is not a required one
   * cannot be told to be based on none, and the check is left unanswered. The same function
   * validate was given (`ctx.resolve`): one resolve for all.
   */
  resolve?: DefinitionResolver;
}

/** One question to a terminology engine. */
export interface CodeRequest {
  /** Absent — the question is about the code system of the value (`CodeSystem/$validate-code`). */
  valueSet?: string;
  value: unknown;
  type?: string;
  strength: string;
}

export interface Settled {
  /** Each answered check with the issues its answer makes (none — it passed). */
  found: Array<{ item: Deferred; issues: ValidationIssue[] }>;
  /** The checks no engine was given for. */
  left: Deferred[];
  /** The checks an engine was asked and could not tell, with its reason. */
  unanswered: Array<{ item: Deferred; reason: string }>;
}

/** Every check of one call belongs to one result, unless the caller says which. */
const ONE_RESULT: readonly number[] = [0];

/**
 * Answers deferred checks with the engines given. The same question is asked once: a
 * code in a value set however many elements hold it, a reference however many times it
 * is written. A type of check with no engine is returned in `left`, untouched.
 *
 * `resultsOf` tells which results a check belongs to, when the checks of several results
 * are answered at once: a binding speaks for the codings of its own result only — two
 * resources have the same paths.
 */
export async function settle(
  items: Deferred[],
  engines: DeferredEngines,
  resultsOf: (item: Deferred) => readonly number[] = () => ONE_RESULT,
): Promise<Settled> {
  const found: Settled['found'] = [];
  const left: Deferred[] = [];
  const unanswered: Settled['unanswered'] = [];
  const coded: Array<DeferredBinding | DeferredCode> = [];
  const pointing: DeferredReference[] = [];
  for (const item of items) {
    if ((item.type === 'terminology' || item.type === 'code') && engines.terminology) {
      coded.push(item);
    } else if (item.type === 'reference' && engines.references) pointing.push(item);
    else left.push(item);
  }
  if (engines.terminology && coded.length > 0) {
    // The codings of a concept a binding judges are asked after the bindings: where one
    // answered that the concept is in its value set, the code and its display are judged.
    const waits = (item: DeferredBinding | DeferredCode) =>
      item.type === 'code' && item.within !== undefined;
    const first = coded.filter((item) => !waits(item));
    const answers = await askTerminology(engines.terminology, first);
    const place = (result: number, path: (string | number)[]) =>
      `${result} ${JSON.stringify(path)}`;
    const judged = new Set<string>();
    for (const item of first) {
      if (item.type !== 'terminology') continue;
      const answer = answers.get(codedKey(item));
      const verdict = typeof answer === 'string' ? answer : answer?.verdict;
      if (verdict !== 'in') continue;
      for (const result of resultsOf(item)) judged.add(place(result, item.path));
    }
    // A check is in several results only when one result was given twice, and then the
    // binding of its concept is in the same ones: any of them tells.
    const covered = (item: DeferredBinding | DeferredCode) => {
      if (item.type !== 'code' || item.within === undefined) return false;
      const within = item.within;
      return resultsOf(item).some((result) => judged.has(place(result, within)));
    };
    // One question is asked once: a coding that waited and asks what was already
    // answered — the same code written where no binding is — takes that answer.
    const second = coded.filter(
      (item) => waits(item) && !covered(item) && !answers.has(codedKey(item)),
    );
    if (second.length > 0) {
      for (const [key, answer] of await askTerminology(engines.terminology, second)) {
        answers.set(key, answer);
      }
    }
    for (const item of coded) {
      if (covered(item)) continue;
      const answer = answers.get(codedKey(item));
      const verdict = typeof answer === 'string' ? { verdict: answer } : answer;
      if (verdict === undefined || verdict.verdict === 'unknown') {
        const reason = verdict && 'reason' in verdict ? verdict.reason : undefined;
        unanswered.push({ item, reason: reason ?? 'the terminology engine cannot tell' });
        continue;
      }
      found.push({
        item,
        issues: item.type === 'code' ? codeIssues(item, answer) : bindingIssues(item, answer),
      });
    }
  }
  if (engines.references && pointing.length > 0) {
    const answers = await askReferences(engines.references, pointing);
    for (const item of pointing) {
      const answer = answers.get(item.reference);
      const verdict = typeof answer === 'string' ? answer : answer?.verdict;
      if (verdict === undefined || verdict === 'unknown') {
        unanswered.push({ item, reason: 'the reference resolver cannot tell' });
        continue;
      }
      const { issues, unknown } = await referenceIssues(item, answer, engines.resolve);
      found.push({ item, issues });
      for (const reason of unknown) unanswered.push({ item, reason });
    }
  }
  return { found, left, unanswered };
}

// One question about a code has one key, here and in the engine that keeps answers
// (`terminologyKey`): the value set, the type of the value and the value. The strength of
// a binding is not a part of it — it says how an answer is read (which finding, at which
// level), not what is asked: the same code in the same value set under a required and a
// preferred binding is one question.
const codedKey = (item: DeferredBinding | DeferredCode): string =>
  item.type === 'code'
    ? terminologyKey(undefined, 'Coding', item.value)
    : terminologyKey(item.valueSet, item.valueType, item.value);

async function askTerminology(
  engine: TerminologyEvaluator,
  items: Array<DeferredBinding | DeferredCode>,
): Promise<Map<string, TerminologyResult>> {
  const requests = new Map<string, CodeRequest>();
  for (const item of items) {
    // The same question lands on the same key and is asked as it was first met: the
    // strength an engine is told is that of the first binding that asks.
    const key = codedKey(item);
    if (requests.has(key)) continue;
    requests.set(
      key,
      item.type === 'code'
        ? { value: item.value, type: 'Coding', strength: 'code' }
        : {
            valueSet: item.valueSet,
            value: item.value,
            type: item.valueType,
            strength: item.strength,
          },
    );
  }
  const keys = [...requests.keys()];
  const list = [...requests.values()];
  let answers: TerminologyResult[];
  if (engine.validateCodes) {
    answers = await engine.validateCodes(list);
    if (!Array.isArray(answers) || answers.length !== list.length) {
      throw new Error(
        `fhirschema validator: terminology.validateCodes answered ${
          Array.isArray(answers) ? answers.length : 'not a list'
        } for ${list.length} requests`,
      );
    }
  } else {
    answers = [];
    // One at a time, in the order of the resource: an engine need not be re-entrant.
    for (const r of list) {
      answers.push(
        await engine.validateCode(r.valueSet, r.value, { type: r.type, strength: r.strength }),
      );
    }
  }
  return new Map(keys.map((key, i) => [key, answers[i] as TerminologyResult]));
}

async function askReferences(
  resolver: ReferenceResolver,
  items: DeferredReference[],
): Promise<Map<string, ReferenceAnswer>> {
  const first = new Map<string, DeferredReference>();
  for (const item of items) if (!first.has(item.reference)) first.set(item.reference, item);
  const references = [...first.keys()];
  let verdicts: ReferenceAnswer[];
  if (resolver.resolveMany) {
    verdicts = await resolver.resolveMany(references);
    if (!Array.isArray(verdicts) || verdicts.length !== references.length) {
      throw new Error(
        `fhirschema validator: references.resolveMany answered ${
          Array.isArray(verdicts) ? verdicts.length : 'not a list'
        } for ${references.length} references`,
      );
    }
  } else {
    verdicts = [];
    for (const item of first.values()) {
      verdicts.push(await resolver.resolve(item.reference, { from: item.path }));
    }
  }
  return new Map(references.map((reference, i) => [reference, verdicts[i] as ReferenceAnswer]));
}

// What a finding is by default, by the strength of the binding.
const BY_STRENGTH = {
  required: { code: FS.INVALID_CODE_FOR_BINDING, severity: 'error' },
  extensible: { code: FS.CODE_NOT_IN_EXTENSIBLE, severity: 'warning' },
  preferred: { code: FS.CODE_NOT_IN_PREFERRED, severity: 'information' },
} as const;

function bindingIssues(
  item: DeferredBinding,
  answer: TerminologyResult | undefined,
): ValidationIssue[] {
  if (answer === undefined) return [];
  const result = typeof answer === 'string' ? { verdict: answer } : answer;
  const base = { path: item.path, schema: item.schema, rule: item.rule };
  // The code IS in the value set, but the display given with it is not one the code
  // system has for it. An error whatever the strength, as the Java validator has it.
  if (result.verdict === 'in' && 'displayMismatch' in result && result.displayMismatch) {
    return [
      {
        ...base,
        code: FS.INVALID_DISPLAY,
        severity: item.severity ?? 'error',
        expected: result.displayMismatch.canonical,
        got: result.displayMismatch.provided,
      },
    ];
  }
  // 'in' passes; 'unknown' — the engine cannot tell — says nothing.
  if (result.verdict !== 'not-in') return [];
  const finding = BY_STRENGTH[item.strength];
  return [
    {
      ...base,
      code: finding.code,
      severity: item.severity ?? finding.severity,
      expected: item.valueSet,
      got: item.value,
    },
  ];
}

// A code against its code system: a display the system does not have for it (fs504), a
// code the system does not have (fs505). A system the engine does not know says nothing.
function codeIssues(item: DeferredCode, answer: TerminologyResult | undefined): ValidationIssue[] {
  if (answer === undefined) return [];
  const result = typeof answer === 'string' ? { verdict: answer } : answer;
  const base = { path: item.path, rule: item.rule };
  if (result.verdict === 'in' && 'displayMismatch' in result && result.displayMismatch) {
    return [
      {
        ...base,
        code: FS.INVALID_DISPLAY,
        severity: item.severity ?? 'error',
        expected: result.displayMismatch.canonical,
        got: result.displayMismatch.provided,
      },
    ];
  }
  if (result.verdict !== 'not-in') return [];
  // The system is the url of a value set: the code was asked of no code system at all.
  if ('valueSetAsSystem' in result && result.valueSetAsSystem) {
    return [
      {
        ...base,
        path: [...item.path, 'system'],
        code: FS.SYSTEM_IS_VALUE_SET,
        severity: item.severity ?? 'error',
        expected: 'the url of a code system',
        got: result.valueSetAsSystem,
      },
    ];
  }
  // The system is the url of a supplement: a supplement is never the system of a code.
  if ('supplementAsSystem' in result && result.supplementAsSystem) {
    return [
      {
        ...base,
        path: [...item.path, 'system'],
        code: FS.SYSTEM_IS_SUPPLEMENT,
        severity: item.severity ?? 'error',
        expected: 'the url of a code system',
        got: result.supplementAsSystem,
      },
    ];
  }
  return [
    {
      ...base,
      code: FS.UNKNOWN_CODE,
      severity: item.severity ?? 'error',
      expected: item.value.system,
      got: item.value.code,
    },
  ];
}

// What the answer about a reference makes: the issues, and — `unknown` — what of it could not
// be told, with the reason.
async function referenceIssues(
  item: DeferredReference,
  answer: ReferenceAnswer | undefined,
  resolve: DeferredEngines['resolve'],
): Promise<{ issues: ValidationIssue[]; unknown: string[] }> {
  const issues: ValidationIssue[] = [];
  const unknown: string[] = [];
  if (answer === undefined) return { issues, unknown };
  const { verdict, profiles } = typeof answer === 'string' ? { verdict: answer } : answer;
  const base = { path: item.path, rule: item.rule, got: item.reference };
  if (verdict === 'unresolved') {
    issues.push({ ...base, code: FS.UNRESOLVED_REFERENCE, severity: item.severity ?? 'warning' });
    return { issues, unknown };
  }
  // The profiles the target claims, against the profiles required of it. A resolver that
  // does not say what the target claims leaves this unchecked.
  if (verdict !== 'resolved' || !Array.isArray(profiles)) return { issues, unknown };
  for (const required of item.targetProfiles ?? []) {
    let has = false;
    // Why a claimed profile could not be compared: then the target is not said to lack one.
    let why: string | undefined;
    for (const target of required) {
      for (const p of profiles) {
        if (has) break;
        const derives = await derivesFrom(p, target, resolve);
        if (derives === true) has = true;
        else if (derives !== false) why ??= derives;
      }
    }
    if (has) continue;
    if (why !== undefined) {
      unknown.push(`whether the target has a required profile is not known: ${why}`);
      continue;
    }
    issues.push({
      ...base,
      code: FS.REFERENCE_TARGET_PROFILE,
      severity: item.severity ?? 'error',
      expected: required,
    });
  }
  return { issues, unknown };
}

// Is `profile` the required one, or based on it? `url|version` on both sides means that
// version; a side without a version means any. `false` only when it is told: the bases of the
// profile were walked to the one that has no base (src/converter/bases.ts) and the required
// one is not among them. A string — the reason — when it cannot be told: the profile has no
// definition here, a base of it is not found, or its bases do not end.
async function derivesFrom(
  profile: string,
  required: string,
  resolve: DeferredEngines['resolve'],
): Promise<boolean | string> {
  // The required url in another version is not the required one itself — and may still be
  // based on it (`P|2` with the base `P|1`): its bases are walked like any other's.
  if (sameCanonical(profile, required)) return true;
  if (!resolve) return `no definitions were given to follow the bases of the profile ${profile}`;
  // A base is asked in the package of the definition that names it, as the walk asks a
  // reference in the package it is written in. An answer of another version, or of none, is
  // not the definition that was asked for (the rule of the walk).
  const ask = async (ref: string, from?: FHIRSchema): Promise<FHIRSchema | undefined> => {
    const question = refOfQuestion(ref);
    const within = packageRefOf(from);
    const answer = await resolve(
      question.url,
      defined({ version: question.version, sourceContext: within && { package: within } }),
    );
    return answer && question.version && versionOfDefinition(answer) !== question.version
      ? undefined
      : answer;
  };
  const claimed = await ask(profile);
  if (!claimed) return `the profile ${profile} is not found`;
  let derived = false;
  const { end, missing } = await basesOf(claimed, {
    baseOf: (s) => s.base,
    // The required one ends the walk: its own bases are not asked for.
    resolve: (base, from) => {
      derived = sameCanonical(base, required);
      return derived ? undefined : ask(base, from);
    },
  });
  if (derived) return true;
  if (end === 'root') return false;
  if (end === 'missing') return `the base ${missing} of the profile ${profile} is not found`;
  if (end === 'loop') return `the bases of the profile ${profile} go in a circle`;
  return `the profile ${profile} has more than ${MAX_BASES} bases`;
}

// Both sides are read the way a question is: a type name (`Patient`) is the url of its
// definition, so a base written by name is the profile required by url.
function sameCanonical(a: string, b: string): boolean {
  const x = refOfQuestion(a);
  const y = refOfQuestion(b);
  return x.url === y.url && (!x.version || !y.version || x.version === y.version);
}
