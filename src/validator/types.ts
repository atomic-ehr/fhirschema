// The types of the public surface: options, engines, issues, the result.

import type { FHIRPathCall } from '@atomic-ehr/core/runtime';
import type { NotChecked, Replaced, RuleAddress, ValidatorConfig } from './config.js';
import type { CodeRequest, Deferred } from './deferred.js';
import type { FSCode } from './errors.js';
import type { SchemaPath } from './schema-path.js';

// ─── public surface ────────────────────────────────────────────────────────

export type SchemaRef = string;

// `skip` and `severity` (which rules run, and how loud they are) come from
// ValidatorConfig — see config.ts and docs/validator-config.md.
export interface ValidateSettings extends ValidatorConfig {
  /**
   * Modifier-extension URLs this system understands. With
   * `errorOnUnknownModifierExtension` on, a `modifierExtension` whose `url`
   * is not listed emits fs1102 — the consumer cannot safely interpret the
   * resource. (Per review: resolving a URL ≠ understanding the modifier.)
   */
  understoodModifierExtensions?: string[];
  errorOnUnknownModifierExtension?: boolean;
  /**
   * An extension whose definition is not found is fs1101: a warning by default. `true`
   * makes it an error, as the Java validator does — except for the addresses it lets
   * through (`allowedExtensionDomains`, the example hosts, nema.org, the tools
   * extensions of HL7). DESIGN.md §5.18.
   */
  errorOnUnknownExtension?: boolean;
  /**
   * Prefixes of extension urls whose definitions need not be loaded: an unknown
   * extension under one of them stays a warning with `errorOnUnknownExtension`.
   * `'any'` lets every url through.
   */
  allowedExtensionDomains?: string[];
  /**
   * `true`: an extension on example.org or acme.com is let through by
   * `errorOnUnknownExtension`, as with `-allow-example-urls` of the Java validator.
   * Default `false`, as in its command line.
   */
  allowExampleExtensions?: boolean;
  /**
   * `false`: profiles the data claims in `meta.profile` are not applied. This
   * is a choice of input schemas, not a rule, so it is not part of `skip`.
   */
  metaProfiles?: boolean;
}

export interface ValidateOptions {
  /**
   * Profiles the resource is checked against besides what it says itself (`resourceType`,
   * `meta.profile`): canonical urls, `url|version` allowed. Each is asked of `ctx.fcm`; one
   * that is not found is fs701.
   */
  profiles?: string[];
  /**
   * If true, unresolved `data.resourceType` and `data.meta.profile[]`
   * entries emit `fs701` profile-not-found. Default `false` — matches
   * reference validators' permissive default; unknown profiles silently
   * fall back to validating against whatever else is in the SchemaSet.
   */
  strict?: boolean;
  /**
   * The moment the validation is made at; the default is the clock. A limit a profile
   * counts from now (`minValueDuration: 100 a` on a date — "not more than 100 years
   * ago") is counted from it. Give it to get the same result on another day.
   */
  now?: Date;
}

/** What `resolve()` could not find by itself. */
export interface ResolveReferenceRequest {
  /** `Reference.reference`, or the uri / canonical / url itself. */
  reference?: string;
  /** `Reference.identifier`, when the value is a Reference that has one. */
  identifier?: unknown;
  /** The value `resolve()` was called on: the Reference, or the string. */
  item: unknown;
  /**
   * `%resource` and `%rootResource` of the invariant: the resource the value is in, and
   * the resource that contains that one — the same resource unless it is in `contained`.
   * A Bundle around them is neither.
   */
  resource: unknown;
  rootResource: unknown;
}

/** Answers with the target resource; `undefined` / `null` — not found. May be async. */
export type ResolveReference = (request: ResolveReferenceRequest) => unknown | Promise<unknown>;

export type ReferenceVerdict = 'resolved' | 'unresolved' | 'unknown';

/**
 * What a resolver says about a reference: the bare verdict, or the verdict with the
 * profiles the target CLAIMS (`meta.profile`). With `profiles` the target is also held
 * to the profiles the element requires of it (`fs1007`); without, that is not checked.
 */
export type ReferenceAnswer = ReferenceVerdict | { verdict: ReferenceVerdict; profiles?: string[] };

export interface ReferenceResolver {
  resolve(
    reference: string,
    ctx: { from: (string | number)[] },
  ): ReferenceAnswer | Promise<ReferenceAnswer>;
  /**
   * Optional: every distinct reference at once — one query instead of one per
   * reference. Answers in the order of the references. Used instead of `resolve`.
   */
  resolveMany?(references: string[]): ReferenceAnswer[] | Promise<ReferenceAnswer[]>;
}

/**
 * Verdict from a terminology check.
 * - `'in'` — code/coding is in the value set, no issue
 * - `'not-in'` — not in the set, emit fs50x by strength
 * - `'unknown'` — engine can't decide (e.g. value set not loaded); silent
 */
export type TerminologyVerdict = 'in' | 'not-in' | 'unknown';

/**
 * Rich terminology check result. The engine may also return a bare
 * `TerminologyVerdict` string for simple yes/no/unknown answers — both
 * shapes are accepted by `validateCode`.
 *
 * `displayMismatch` is set when the code IS in the value set but the
 * provided `Coding.display` doesn't match any canonical display
 * recorded in the CodeSystem. The validator emits `fs504` for this.
 */
export type TerminologyResult =
  | TerminologyVerdict
  | {
      verdict: TerminologyVerdict;
      displayMismatch?: { provided: string; canonical: string };
      /** The system of a coding is the url of a value set, not of a code system. */
      valueSetAsSystem?: string;
      /** The system of a coding is the url of a code system supplement, not of a code system. */
      supplementAsSystem?: string;
      /** Why the answer is `unknown`: the status of a server, the error of an engine. */
      reason?: string;
    };

export interface TerminologyEvaluator {
  /**
   * @param valueSet  canonical URL of the bound value set; absent — the question is about
   *                  the code system of a Coding no binding judges (DESIGN.md §5.21)
   * @param value     the FHIR primitive value or composite (Coding / CodeableConcept)
   * @param ctx       binding context: type ('code', 'Coding', 'CodeableConcept') and strength
   */
  validateCode(
    valueSet: string | undefined,
    value: unknown,
    ctx: { type?: string; strength: string },
  ): TerminologyResult | Promise<TerminologyResult>;
  /**
   * Optional: every distinct question at once — one call to the terminology server
   * instead of one per code. Answers in the order of the requests. Used instead of
   * `validateCode`. Called a second time for the codings of concepts no binding
   * answered for (DESIGN.md §5.21).
   */
  validateCodes?(requests: CodeRequest[]): TerminologyResult[] | Promise<TerminologyResult[]>;
}

/**
 * Minimal interface for a pluggable FHIRPath engine. `evaluate` returns the
 * FHIRPath result collection (an array), directly or as a Promise. Constraint
 * satisfaction is judged truthy when the array is non-empty AND its first
 * element is not `false`.
 */
export interface FHIRPathEvaluator {
  evaluate(
    expression: string,
    root: unknown,
    context?: Record<string, unknown>,
    /** What `root` is. Without it an engine cannot tell a date from a string. */
    node?: FHIRPathNode,
    /**
     * What belongs to this call, not to the engine (`FHIRPathCall` of
     * `@atomic-ehr/core/runtime`): where `resolve()` looks, and the schemas of the run.
     * `validate` gives both to an engine of the context; an engine may ignore them.
     */
    call?: FHIRPathCall,
  ): unknown[] | Promise<unknown[]>;
}

/**
 * Where the `trace()` calls of an invariant go (`createContext({ onTrace })`): the name
 * given to `trace()`, its input collection and, when it has a projection, the projection
 * of each item. Without a sink the calls are dropped — the validator prints nothing.
 */
export type FHIRPathTrace = (event: {
  name?: string;
  values: unknown[];
  projection?: unknown[];
}) => void;

/**
 * The type of the value an invariant is evaluated on: a type name (`Period`,
 * `Patient`) and, for a nested element that has no type name of its own, the
 * path to it inside that type (`Bundle` + `entry.request`).
 */
export interface FHIRPathNode {
  type: string;
  path?: string;
}

export type IssueSeverity = 'error' | 'warning' | 'information';

export interface ValidationIssue {
  code: FSCode;
  /** Default 'error' when emitted without explicit severity. */
  severity?: IssueSeverity;
  path: (string | number)[];
  schema?: string;
  /**
   * The rule that was broken: its type and where it is written. The same
   * address goes into `settings.skip` / `settings.severity`. Always set on
   * the issues `validate` returns.
   */
  rule?: RuleAddress;
  /**
   * Why that rule applied here: every chain of schemas that leads from a schema
   * the validation started with to the node the rule is written on. Absent for
   * rules with no place in a schema. See docs/validator-schema-paths.md.
   */
  schemaPaths?: SchemaPath[];
  /** How many more paths there are than `schemaPaths` lists. */
  schemaPathsOmitted?: number;
  message?: string;
  expected?: unknown;
  got?: unknown;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /**
   * The rules `settings.skip` kept from running, by address, with a count.
   * Absent when nothing was skipped for this resource. `valid` does not account
   * for it: it speaks only for the rules that ran.
   */
  notChecked?: NotChecked[];
  /**
   * The invariants evaluated with the expression `settings.replace` gives them instead
   * of the one in their schema, by address, with a count. Absent when there were none.
   */
  replaced?: Replaced[];
  /**
   * The checks that were not made because they need something outside the schemas and
   * the resource, and no engine was given for them: a coded value against its value set
   * (no `terminology`), a reference whose target may not exist (no `references`).
   * `resolveDeferred` answers them later. `valid` does not account for them. Absent when
   * there are none.
   */
  deferred?: Deferred[];
}
