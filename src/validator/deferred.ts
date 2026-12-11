// Checks the validator does not make itself, because they need something outside the
// schemas and the resource: a terminology service (is this code in that value set?) and
// a store of resources (does the referenced resource exist?). The walk only COLLECTS
// them — `ValidationResult.deferred` — and `settle` answers a list of them with the
// engines it is given: each distinct question once, in one call when the engine takes a
// batch. DESIGN.md §12, docs/deferred-checks.md.

import type { RuleAddress } from './config.js';
import { FS } from './errors.js';
import type {
  IssueSeverity,
  ReferenceResolver,
  ReferenceVerdict,
  TerminologyEvaluator,
  TerminologyResult,
  ValidationIssue,
} from './index.js';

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
}

/** A reference to another resource: does the target exist? */
export interface DeferredReference {
  type: 'reference';
  /** The path of the `reference` string. */
  path: (string | number)[];
  reference: string;
  /**
   * The targets the element allows (`refers`), one list per schema that states one: a
   * profile narrows the list of its base, and the target has to fit every list. Not
   * checked by `settle` — for a caller that reads the target and checks its profiles.
   */
  targetProfiles?: string[][];
  rule: RuleAddress;
  severity?: IssueSeverity;
}

export type Deferred = DeferredBinding | DeferredReference;

export interface DeferredEngines {
  terminology?: TerminologyEvaluator;
  referenceResolver?: ReferenceResolver;
}

/** One question to a terminology engine. */
export interface CodeRequest {
  valueSet: string;
  value: unknown;
  type?: string;
  strength: string;
}

export interface Settled {
  /** Each answered check with the issues its answer makes (none — it passed). */
  found: Array<{ item: Deferred; issues: ValidationIssue[] }>;
  /** The checks no engine was given for. */
  left: Deferred[];
}

/**
 * Answers deferred checks with the engines given. The same question is asked once: a
 * code in a value set however many elements hold it, a reference however many times it
 * is written. A type of check with no engine is returned in `left`, untouched.
 */
export async function settle(items: Deferred[], engines: DeferredEngines): Promise<Settled> {
  const found: Settled['found'] = [];
  const left: Deferred[] = [];
  const bindings: DeferredBinding[] = [];
  const references: DeferredReference[] = [];
  for (const item of items) {
    if (item.type === 'terminology' && engines.terminology) bindings.push(item);
    else if (item.type === 'reference' && engines.referenceResolver) references.push(item);
    else left.push(item);
  }
  if (engines.terminology && bindings.length > 0) {
    const answers = await askTerminology(engines.terminology, bindings);
    for (const item of bindings) {
      found.push({ item, issues: bindingIssues(item, answers.get(bindingKey(item))) });
    }
  }
  if (engines.referenceResolver && references.length > 0) {
    const answers = await askReferences(engines.referenceResolver, references);
    for (const item of references) {
      found.push({ item, issues: referenceIssues(item, answers.get(item.reference)) });
    }
  }
  return { found, left };
}

const bindingKey = (item: DeferredBinding): string =>
  `${item.valueSet}\u0000${item.valueType ?? ''}\u0000${item.strength}\u0000${JSON.stringify(item.value)}`;

async function askTerminology(
  engine: TerminologyEvaluator,
  items: DeferredBinding[],
): Promise<Map<string, TerminologyResult>> {
  const requests = new Map<string, CodeRequest>();
  for (const item of items) {
    // A Map: the same question lands on the same key.
    requests.set(bindingKey(item), {
      valueSet: item.valueSet,
      value: item.value,
      type: item.valueType,
      strength: item.strength,
    });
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
): Promise<Map<string, ReferenceVerdict>> {
  const first = new Map<string, DeferredReference>();
  for (const item of items) if (!first.has(item.reference)) first.set(item.reference, item);
  const references = [...first.keys()];
  let verdicts: ReferenceVerdict[];
  if (resolver.resolveMany) {
    verdicts = await resolver.resolveMany(references);
    if (!Array.isArray(verdicts) || verdicts.length !== references.length) {
      throw new Error(
        `fhirschema validator: referenceResolver.resolveMany answered ${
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
  return new Map(references.map((reference, i) => [reference, verdicts[i] as ReferenceVerdict]));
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

function referenceIssues(
  item: DeferredReference,
  verdict: ReferenceVerdict | undefined,
): ValidationIssue[] {
  if (verdict !== 'unresolved') return [];
  return [
    {
      code: FS.UNRESOLVED_REFERENCE,
      severity: item.severity ?? 'warning',
      path: item.path,
      rule: item.rule,
      got: item.reference,
    },
  ];
}
