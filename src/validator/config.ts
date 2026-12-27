// Validator configuration: which rules are skipped and which are re-graded.
//
// Every check the validator makes is a *rule* with a type and an address — the
// schema it is written in and the place inside that schema. The configuration
// is two lists of such addresses (`skip`, `severity`), compiled into lookup
// tables for each validation. Reference: docs/validator-config.md.

import { CORE_STRUCTURE_DEFINITION } from '../converter/core-url.js';
import type { FHIRSchema } from '../converter/types.js';
import { FS } from './errors.js';
import { limitKey } from './limits.js';
import { isPrimitiveType } from './primitives.js';
import type { SchemaLookup } from './source.js';

export const RULE_TYPES = [
  'type',
  'format',
  'unknown-element',
  'pattern',
  'fixed',
  'excluded',
  'empty',
  'value-limit',
  'required',
  'cardinality',
  'primitive-extension',
  'system-value',
  'binding',
  'constraint',
  'profile',
  'choice',
  'slicing',
  'reference',
  'reference-target',
  'bundle',
  'attachment',
  'narrative',
  'unique-id',
  'extension',
  'extension-slice',
  'code',
] as const;

export type RuleType = (typeof RULE_TYPES)[number];

/** Where a rule is written. Reported on every issue and in `notChecked`. */
export interface RuleAddress {
  rule: RuleType;
  /** Canonical URL of the schema the rule is written in. */
  schema?: string;
  /** Place inside that schema: `address.state`, `component:FlowRate.code`. */
  path?: string;
  /** Name inside the rule: invariant key, slice name, profile or extension url. */
  key?: string;
}

/**
 * Selects rules by address. An omitted field means "any"; a list means "any of
 * these". `path` matches exactly — `address` does not cover `address.state`.
 * An entry that names a `schema` is checked against it when the configuration
 * is compiled; one without a schema cannot be.
 */
export interface RuleSelector {
  rule: RuleType;
  schema?: string | string[];
  path?: string | string[];
  key?: string | string[];
}

export type SeverityLevel = 'error' | 'warning' | 'information';

export interface SeverityOverride extends RuleSelector {
  level: SeverityLevel;
}

export interface ValidatorConfig {
  /** Rules that are not run. A set: order does not matter. */
  skip?: RuleSelector[];
  /** Rules that run but report at another level. `skip` wins over `severity`. */
  severity?: SeverityOverride[];
  /**
   * The version manifest: `url|version` for references that state no version
   * (`'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|6.1.0'`). Such a
   * reference then behaves as if it were written with that version. A reference that
   * states its own version keeps it. docs/canonical-versions.md.
   */
  versions?: string[];
  /**
   * Invariants evaluated with another expression than the one their schema states.
   * Each entry names one invariant: the schema it is written in and its key.
   */
  replace?: ConstraintReplacement[];
  /**
   * The packages a registry for a FHIR version is built from (`major.minor` → `name#version`
   * list). The validator loads nothing itself; `defaultPackagesFor` names the list and
   * the package manager installs it. Replaces the default map whole.
   */
  defaultPackages?: Record<string, string[]>;
  /** Urls of extensions that stay `fs1101` warnings with `errorOnUnknownExtension`. */
  extensionsWithoutDefinition?: UrlMatch[];
  /**
   * Urls of extensions that carry an element of another FHIR version. Their findings on
   * context (fs1103–fs1105) and on a required binding are warnings, as in Java. Their
   * definitions are not here: a resolver builds them (fcm `createXverResolver` over the
   * tables of `crossVersionPackage`); without one such an extension is `fs1101`.
   */
  crossVersionExtensions?: UrlMatch[];
  /**
   * The package (`name#version`) whose `other/xver-paths-<X.Y>.json` tables a caller hands
   * to fcm `createXverResolver`, as Java loads it. The validator loads nothing itself.
   */
  crossVersionPackage?: string;
  /** Urls of extensions `allowExampleExtensions` lets through. */
  exampleExtensionUrls?: UrlMatch[];
  /** Values a binding does not ask about. */
  bindingExceptions?: BindingException[];
  /** Places an extension is used beyond the contexts its definition states. */
  extensionContexts?: ExtensionContextAddition[];
  /**
   * Places where any extension may stand, whatever its contexts: the value there is data of
   * another place. Written as a context writes a place, without `[x]`.
   */
  freeExtensionPlaces?: string[];
  /**
   * Types a resource "is" by a list the definitions do not carry (interfaces). A context
   * that names one is not judged.
   */
  interfaces?: string[];
  /**
   * Places whose content has ids of its own: an `id` under one is unique among those under
   * it, not within the whole resource. Written as a context writes a place, without `[x]`.
   */
  idScopes?: string[];
  /** Elements whose value is checked by another format than the type they state. */
  formatOverrides?: FormatOverride[];
  /** Invariants checked by a named check of the validator instead of their expression. */
  codeChecks?: CodeCheck[];
}

/**
 * One url, by the whole of it, its start, or its host. Exactly one field.
 *
 * `host` is the name of the server the url is at: `example.org` is `http://example.org/x`
 * and `https://fhir.example.org/x` — the name itself or a name under it — and is not
 * `http://notexample.org/x`, `http://example.org.other.com/x` or
 * `http://other.com/example.org`. A url that has no host (`urn:oid:1.2`) is of no host.
 */
export type UrlMatch = { url: string } | { prefix: string } | { host: string };

/**
 * Contexts added to those an extension definition states — for definitions of the core that
 * are used in more places than they list (the HL7 Java validator reads them the same way).
 * The stated contexts stay in force; these are added. `beforeFhirVersion` ("4.6"): only in
 * data of an earlier FHIR version; with the version unknown the addition does not hold.
 */
export interface ExtensionContextAddition {
  url: string;
  contexts: { type: string; expression: string }[];
  beforeFhirVersion?: string;
}

/**
 * An element whose value is checked by `format` while its definition states `declared`:
 * the element at `path` of the definition `type` — declared there, or inherited by it (the
 * `id` that `Element` declares, as `ElementDefinition` has it). Only when the stated type
 * is `declared`: a version that states the right type needs nothing.
 */
export interface FormatOverride {
  type: string;
  path: string;
  declared: string;
  format: string;
}

/**
 * An invariant checked by a named check of the validator instead of its expression: the
 * invariant `key` of the definition `schema`. The one check there is —
 * `contained-referenced` — is what dom-3 says: a contained resource is referred to from
 * elsewhere in the resource, or refers to it. An invariant with no entry is evaluated by
 * the FHIRPath engine as written; `settings.replace` for it wins over the entry.
 */
export interface CodeCheck {
  schema: string;
  key: string;
  check: 'contained-referenced';
}

/**
 * Values that are not asked of a value set under one element: the set it is bound to, the
 * type that owns the element and its path there. `beforeFhirVersion` (a major number):
 * only in data of an earlier FHIR version; with the version unknown the exception holds.
 */
export interface BindingException {
  valueSet: string;
  type: string;
  path: string;
  values: string[];
  beforeFhirVersion?: string;
}

/**
 * Another expression for one invariant. The invariant is named by where it is written:
 * `schema` (the canonical; `url|version` for one version of the schema — the text of an
 * invariant differs between FHIR versions) and `key`. An entry whose schema is not
 * loaded does nothing.
 */
export interface ConstraintReplacement {
  rule: 'constraint';
  schema: string | string[];
  /** Place inside the schema, for an invariant written on a nested element (`entry`). */
  path?: string;
  key: string;
  /**
   * The text the invariant is published with (several texts: any of them). With it the
   * entry replaces the invariant only where its expression is that text, character for
   * character: a version that states another text — a corrected one — keeps its own, and a
   * version published later with the same text is replaced without being listed. Such an
   * entry is not checked against the schema: a schema without the invariant, or with
   * another text of it, is not the place the entry names. What was replaced is in
   * `result.replaced`.
   */
  published?: string | string[];
  expression: string;
}

/**
 * In effect when the caller gives no `skip` / `severity` of their own. A
 * caller's list REPLACES the default one — spread it to keep the defaults:
 * `skip: [...DEFAULT_CONFIG.skip, ...mine]`.
 *
 * `ele-1` restates a JSON-shape requirement the walk enforces in code, and FHIR
 * inherits it into every element, so evaluating it costs a FHIRPath call per node.
 * (`ext-1` — a value or nested extensions, not both — IS evaluated: nothing else
 * checks an extension that has no definition loaded.)
 *
 * `txt-1` and `txt-2` (on `Narrative.div`) call `htmlChecks()`, a function the
 * default FHIRPath engine does not have: evaluated, each would be an `fs602`
 * warning on every resource that has a narrative. The XHTML is checked in code
 * instead: the rule `narrative` (DESIGN.md §5.19).
 *
 * `system-value` (fs403: `_id` / `_url` on a value of a FHIRPath system type) follows
 * from the type but is not what implementations do: extensions on `Resource.id` are
 * widely accepted (docs/system-types.md). Off unless asked for.
 *
 * `replace`: invariants whose published expression is empty — neither true nor false —
 * on valid data, which reads as a violation. Each is replaced where it has that text: an
 * entry for a released version names the version, an entry for a text that prereleases and
 * later versions repeat names the text (`published`) and no version
 * (docs/validator-config.md, "Default configuration"):
 * - `ref-1` (R4, R4B): a Reference with no `reference`. The text R5 has.
 * - `bdl-8` (R4): a Bundle entry with no `fullUrl`. The text R4B has.
 * - `per-1`: a Period with no `start` or no `end` — `hasValue()` of nothing is empty.
 *   In R5 / R6 also a date against a date-time of the same day: the boundaries are of
 *   different precision, `<=` is empty — unknown, not a violation (`allTrue()`).
 * - `pd-1` (US Core PractitionerRole, where it reads `telecom or endpoint` — every version
 *   before 7.0.0). The text US Core 7.0.0 has.
 *
 * - `exp-2` (R5, R6): an Expression with no `name` — `hasValue()` of nothing again. With
 *   a name the engine refused the text: its regular expression escapes `_`.
 * - `ratrng-2` (R5, R6): a RatioRange with one numerator — `hasValue()` of a Quantity is
 *   empty. The comparison of the boundaries is kept as published; numerators that cannot
 *   be compared (mg against mL) are unknown, not a violation (`allTrue()`).
 * - `mdd-1` (R6 from 6.0.0-ballot3, where it is written with `hasValue()`): a
 *   MedicationDispense without both dates. The text R5 has.
 *
 * One whose published text does not say what its own description says:
 * - `que-12` (R4): "if there are more than one enableWhen, enableBehavior must be
 *   specified" is written `enableWhen.count() > 2`. The text R4B has (`> 1`).
 *
 * STU3 (the core definitions state no version — addressed `url|`), the texts the Java
 * validator substitutes:
 * - `ref-1`, `bdl-8`: as in R4 — empty without `reference` / `fullUrl`.
 * - `opd-2`: `searchType implies type = 'string'` is empty for a parameter of another
 *   type that has no `searchType`.
 * - `con-4`: `(abatement as boolean).not()` is empty for an abatement that is not a
 *   boolean, so a dated abatement of an active condition was an error.
 *
 * And those the engine refuses to evaluate at all:
 * - `sdf-24`, `sdf-25` (R4B): `$this.length()` where `$this` is an ElementDefinition, not
 *   a string. The text R5 has (`$this.path.length()`).
 * - `eld-16`, `eld-19`, `eld-20` (every version): regular expressions with escapes that
 *   mean nothing (`\/`, `\:`, `\@`, a `.` escaped inside a class) — an error for a regular
 *   expression in Unicode mode, which is how the engine compiles one. The same
 *   expressions without those escapes; `eld-19` / `eld-20` of R4, published without
 *   `^…$`, get the anchors of the later versions.
 */
const CORE = CORE_STRUCTURE_DEFINITION;
const US_CORE_PRACTITIONER_ROLE =
  'http://hl7.org/fhir/us/core/StructureDefinition/us-core-practitionerrole';
const REF_1 =
  "reference.startsWith('#').not() or (reference.substring(1).trace('url') in %rootResource.contained.id.trace('ids'))";
const NO_START_OR_END = 'start.where(hasValue()).empty() or end.where(hasValue()).empty()';
// The texts as published, for the entries that name a text and no version. Which versions
// have which text: docs/validator-config.md, "What the default replacements were checked
// against".
const PUBLISHED = {
  // R5 and every R6 prerelease.
  per1: 'start.hasValue().not() or end.hasValue().not() or (start.lowBoundary() <= end.highBoundary())',
  exp2: String.raw`name.hasValue() implies name.matches('[A-Za-z][A-Za-z0-9\\_]{0,63}')`,
  // Two spaces before the second `or`, as published.
  ratrng2:
    'lowNumerator.hasValue().not() or highNumerator.hasValue().not()  or (lowNumerator.lowBoundary() <= highNumerator.highBoundary())',
  // R6 from 6.0.0-ballot3.
  mdd1: '(whenHandedOver.hasValue() and whenPrepared.hasValue()) implies whenHandedOver >= whenPrepared',
  // R4 … R6.
  eld16: String.raw`sliceName.empty() or sliceName.matches('^[a-zA-Z0-9\\/\\-_\\[\\]\\@]+$')`,
  // R4, and R4B … R6 (with `^…$`).
  eld19: [
    String.raw`path.matches('[^\\s\\.,:;\\\'"\\/|?!@#$%&*()\\[\\]{}]{1,64}(\\.[^\\s\\.,:;\\\'"\\/|?!@#$%&*()\\[\\]{}]{1,64}(\\[x\\])?(\\:[^\\s\\.]+)?)*')`,
    String.raw`path.matches('^[^\\s\\.,:;\\\'"\\/|?!@#$%&*()\\[\\]{}]{1,64}(\\.[^\\s\\.,:;\\\'"\\/|?!@#$%&*()\\[\\]{}]{1,64}(\\[x\\])?(\\:[^\\s\\.]+)?)*$')`,
  ],
  // R4 and R4B: any length.
  eld20AnyLength: [
    String.raw`path.matches('[A-Za-z][A-Za-z0-9]*(\\.[a-z][A-Za-z0-9]*(\\[x])?)*')`,
    String.raw`path.matches('^[A-Za-z][A-Za-z0-9]*(\\.[a-z][A-Za-z0-9]*(\\[x])?)*$')`,
  ],
  // R5 and every R6 prerelease.
  eld20: String.raw`path.matches('^[A-Za-z][A-Za-z0-9]{0,63}(\\.[a-z][A-Za-z0-9]{0,63}(\\[x])?)*$')`,
  // US Core PractitionerRole before 7.0.0.
  pd1: 'telecom or endpoint',
};
// The core definitions of STU3 state no version: `url|` is the schema without one.
const stu3 = (name: string) => `${CORE}${name}|`;
// One step of an element path: anything but white space and punctuation, 1 to 64 long.
const STEP = String.raw`[^\\s.,:;\'"/|?!@#$%&*()\\[\\]{}]{1,64}`;
const ELD_19 = String.raw`path.matches('^${STEP}(\\.${STEP}(\\[x\\])?(:[^\\s.]+)?)*$')`;
const eld20 = (length: string) =>
  String.raw`path.matches('^[A-Za-z][A-Za-z0-9]${length}(\\.[a-z][A-Za-z0-9]${length}(\\[x\\])?)*$')`;
const ELD_16 = String.raw`sliceName.empty() or sliceName.matches('^[a-zA-Z0-9/\\-_\\[\\]@]+$')`;
// `<kind>` of element under a CodeableReference: the texts of R5 sdf-24 / sdf-25.
const underCodeableReference = (type: string, child: string, also: string) =>
  `element.where(type.where(code='${type}').exists() and path.endsWith('.${child}') and ${also} and ` +
  `(path.substring(0,$this.path.length()-${child.length + 1}) in ` +
  "%context.element.where(type.where(code='CodeableReference').exists()).path)).exists().not()";

export const DEFAULT_CONFIG: {
  skip: RuleSelector[];
  severity: SeverityOverride[];
  replace: ConstraintReplacement[];
  defaultPackages: Record<string, string[]>;
  extensionsWithoutDefinition: UrlMatch[];
  crossVersionExtensions: UrlMatch[];
  crossVersionPackage: string;
  exampleExtensionUrls: UrlMatch[];
  bindingExceptions: BindingException[];
  extensionContexts: ExtensionContextAddition[];
  freeExtensionPlaces: string[];
  interfaces: string[];
  idScopes: string[];
  formatOverrides: FormatOverride[];
  codeChecks: CodeCheck[];
} = {
  // As the Java validator 7.0.10 loads them (ValidationService): the core, the HL7
  // extensions package (5.2.0) and the HL7 terminology package, THO (6.2.0). Value sets and
  // code systems are still answered by a terminology server (deferred).
  defaultPackages: {
    '3.0': [
      'hl7.fhir.r3.core#3.0.2',
      'hl7.fhir.uv.extensions.r3#5.2.0',
      'hl7.terminology.r3#6.2.0',
    ],
    '4.0': [
      'hl7.fhir.r4.core#4.0.1',
      'hl7.fhir.uv.extensions.r4#5.2.0',
      'hl7.terminology.r4#6.2.0',
    ],
    '4.3': [
      'hl7.fhir.r4b.core#4.3.0',
      'hl7.fhir.uv.extensions.r4#5.2.0',
      'hl7.terminology.r4#6.2.0',
    ],
    '5.0': [
      'hl7.fhir.r5.core#5.0.0',
      'hl7.fhir.uv.extensions.r5#5.2.0',
      'hl7.terminology.r5#6.2.0',
    ],
  },
  // What the Java validator lets through without a definition
  // (InstanceValidator.allowUnknownExtension); structuredefinition-expression is used
  // before the version that defines it.
  extensionsWithoutDefinition: [
    { prefix: 'http://hl7.org/fhir/tools/StructureDefinition/' },
    { host: 'nema.org' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-expression' },
    // Definitions the Java validator builds itself (SpecialExtensions.KNOWN_EXTENSIONS).
    { url: 'http://hl7.org/fhir/build/StructureDefinition/binding-definition' },
    { url: 'http://hl7.org/fhir/build/StructureDefinition/definition' },
    { url: 'http://hl7.org/fhir/StructureDefinition/codesystem-properties-mode' },
    { url: 'http://hl7.org/fhir/StructureDefinition/definition' },
    { url: 'http://hl7.org/fhir/StructureDefinition/elementdefinition-type-must-support' },
    { url: 'http://hl7.org/fhir/StructureDefinition/instance-description' },
    { url: 'http://hl7.org/fhir/StructureDefinition/instance-name' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-conformance-derivedFrom' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-fmm-support' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-rdf-type' },
  ],
  // `http://hl7.org/fhir/<N.N>/StructureDefinition/extension-<element>`: an element of
  // another FHIR version. Java builds their definitions itself (XVerExtensionManager);
  // here a resolver does (crossVersionPackage). The list only makes findings warnings.
  // The same urls as fcm DEFAULT_XVER_URL (test/unit/official-suite-xver.test.ts checks
  // it); written out as prefixes because a UrlMatch is a prefix, not a pattern.
  crossVersionExtensions: [
    { prefix: 'http://hl7.org/fhir/1.0/StructureDefinition/extension-' },
    { prefix: 'http://hl7.org/fhir/1.4/StructureDefinition/extension-' },
    { prefix: 'http://hl7.org/fhir/3.0/StructureDefinition/extension-' },
    { prefix: 'http://hl7.org/fhir/4.0/StructureDefinition/extension-' },
    { prefix: 'http://hl7.org/fhir/4.3/StructureDefinition/extension-' },
    { prefix: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-' },
    { prefix: 'http://hl7.org/fhir/6.0/StructureDefinition/extension-' },
  ],
  // The tables the Java validator 7.0.10 builds cross-version extensions from (it loads
  // this package by default).
  crossVersionPackage: 'hl7.fhir.xver-extensions#0.1.0',
  exampleExtensionUrls: [{ host: 'example.org' }, { host: 'acme.com' }],
  // Up to R5 CapabilityStatement.format is xml | json | ttl or a mime type, yet it is bound
  // to mimetypes, which holds none of the three (Java: isFormatShortcut).
  bindingExceptions: [
    {
      valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes',
      type: 'CapabilityStatement',
      path: 'format',
      values: ['xml', 'json', 'ttl'],
      beforeFhirVersion: '6',
    },
  ],
  // Definitions of the core used in more places than they state (Java 7.0.10 reads them the
  // same way; FHIR-13328 for `regex`).
  extensionContexts: [
    {
      url: `${CORE}structuredefinition-fhir-type`,
      contexts: [{ type: 'element', expression: 'ElementDefinition.type' }],
    },
    { url: `${CORE}regex`, contexts: [{ type: 'element', expression: 'ElementDefinition.type' }] },
    {
      url: `${CORE}structuredefinition-normative-version`,
      contexts: [{ type: 'element', expression: 'Element' }],
    },
    {
      url: `${CORE}capabilitystatement-expectation`,
      contexts: [{ type: 'element', expression: 'Element' }],
      beforeFhirVersion: '4.6',
    },
    {
      url: `${CORE}capabilitystatement-prohibited`,
      contexts: [{ type: 'element', expression: 'Element' }],
      beforeFhirVersion: '4.6',
    },
  ],
  // On these values of an ElementDefinition any extension may stand: they are data of some
  // other place, written down as an example or as a fixed value (Java 7.0.10 reads them the
  // same way).
  freeExtensionPlaces: [
    'ElementDefinition.example.value',
    'ElementDefinition.pattern',
    'ElementDefinition.fixed',
  ],
  // The interfaces of R5: which resources are one is said by an extension of their
  // definitions the schemas do not keep, so a context that names an interface is not judged.
  interfaces: ['CanonicalResource', 'MetadataResource'],
  // The snapshot of a StructureDefinition repeats the ids of its differential: the id of an
  // element definition is its path, said once in each (the Java validator 7.0.10 starts
  // the ids anew there too — "a known issue in the spec").
  idScopes: ['StructureDefinition.snapshot'],
  // `Resource.id` is an id in every FHIR version; R4 alone states it as a string (its text
  // still gives the rule of an id). `ElementDefinition.id` is the path of the element with
  // its slice names (`Patient.name:official.given`), never an id by format; R4B alone states
  // `Element.id` as an id there. The Java validator 7.0.10 reads both the same way.
  formatOverrides: [
    { type: `${CORE}Resource`, path: 'id', declared: 'string', format: 'id' },
    { type: `${CORE}ElementDefinition`, path: 'id', declared: 'id', format: 'string' },
  ],
  // dom-3 as an expression walks every descendant for every contained resource and cannot
  // see a link in the narrative, a canonical of a nested resource or a value in the
  // extension of a primitive. The Java validator 7.0.10 does not evaluate it either
  // ("it takes too long (and is wrong)") and checks it in code (DESIGN.md §5.12).
  codeChecks: [{ schema: `${CORE}DomainResource`, key: 'dom-3', check: 'contained-referenced' }],
  skip: [
    { rule: 'constraint', key: ['ele-1', 'txt-1', 'txt-2'] },
    { rule: 'system-value' },
    { rule: 'extension-slice' },
  ],
  severity: [],
  replace: [
    {
      rule: 'constraint',
      schema: stu3('Reference'),
      key: 'ref-1',
      expression: `reference.exists() implies (reference = '#' or (${REF_1}))`,
    },
    {
      rule: 'constraint',
      schema: stu3('Bundle'),
      path: 'entry',
      key: 'bdl-8',
      expression: "fullUrl.exists() implies fullUrl.contains('/_history/').not()",
    },
    {
      rule: 'constraint',
      schema: stu3('OperationDefinition'),
      path: 'parameter',
      key: 'opd-2',
      expression: "searchType.exists() implies type = 'string'",
    },
    {
      rule: 'constraint',
      schema: stu3('Condition'),
      key: 'con-4',
      expression:
        'abatement.empty() or (abatement is boolean).not() or (abatement as boolean).not() or ' +
        "(clinicalStatus = 'resolved') or (clinicalStatus = 'remission') or (clinicalStatus = 'inactive')",
    },
    {
      rule: 'constraint',
      schema: [`${CORE}Reference|4.0.1`, `${CORE}Reference|4.3.0`],
      key: 'ref-1',
      expression: `reference.exists() implies (${REF_1} or (reference='#' and %rootResource!=%resource))`,
    },
    {
      rule: 'constraint',
      schema: `${CORE}Bundle|4.0.1`,
      path: 'entry',
      key: 'bdl-8',
      expression: "fullUrl.exists() implies fullUrl.contains('/_history/').not()",
    },
    {
      rule: 'constraint',
      schema: [`${CORE}Period|4.0.1`, `${CORE}Period|4.3.0`],
      key: 'per-1',
      expression: `${NO_START_OR_END} or (start <= end)`,
    },
    {
      rule: 'constraint',
      schema: `${CORE}Questionnaire|4.0.1`,
      path: 'item',
      key: 'que-12',
      expression: 'enableWhen.count() > 1 implies enableBehavior.exists()',
    },
    {
      rule: 'constraint',
      schema: `${CORE}Period`,
      key: 'per-1',
      published: PUBLISHED.per1,
      expression: `${NO_START_OR_END} or (start.lowBoundary() <= end.highBoundary()).allTrue()`,
    },
    {
      rule: 'constraint',
      schema: `${CORE}Expression`,
      key: 'exp-2',
      published: PUBLISHED.exp2,
      expression: "name.where(hasValue()).empty() or name.matches('[A-Za-z][A-Za-z0-9_]{0,63}')",
    },
    {
      rule: 'constraint',
      schema: `${CORE}RatioRange`,
      key: 'ratrng-2',
      published: PUBLISHED.ratrng2,
      expression:
        'lowNumerator.empty() or highNumerator.empty() or ' +
        '(lowNumerator.lowBoundary() <= highNumerator.highBoundary()).allTrue()',
    },
    {
      rule: 'constraint',
      schema: `${CORE}MedicationDispense`,
      key: 'mdd-1',
      published: PUBLISHED.mdd1,
      expression:
        'whenHandedOver.empty() or whenPrepared.empty() or whenHandedOver >= whenPrepared',
    },
    {
      rule: 'constraint',
      schema: `${CORE}ElementDefinition`,
      key: 'eld-16',
      published: PUBLISHED.eld16,
      expression: ELD_16,
    },
    {
      rule: 'constraint',
      schema: `${CORE}ElementDefinition`,
      key: 'eld-19',
      published: PUBLISHED.eld19,
      expression: ELD_19,
    },
    {
      rule: 'constraint',
      schema: `${CORE}ElementDefinition`,
      key: 'eld-20',
      published: PUBLISHED.eld20AnyLength,
      expression: eld20('*'),
    },
    {
      rule: 'constraint',
      schema: `${CORE}ElementDefinition`,
      key: 'eld-20',
      published: PUBLISHED.eld20,
      expression: eld20('{0,63}'),
    },
    {
      rule: 'constraint',
      schema: `${CORE}StructureDefinition|4.3.0`,
      path: 'snapshot',
      key: 'sdf-24',
      expression: underCodeableReference('Reference', 'reference', 'type.targetProfile.exists()'),
    },
    {
      rule: 'constraint',
      schema: `${CORE}StructureDefinition|4.3.0`,
      path: 'snapshot',
      key: 'sdf-25',
      expression: underCodeableReference('CodeableConcept', 'concept', 'binding.exists()'),
    },
    {
      rule: 'constraint',
      schema: US_CORE_PRACTITIONER_ROLE,
      key: 'pd-1',
      published: PUBLISHED.pd1,
      expression: 'telecom.exists() or endpoint.exists()',
    },
  ],
};

/** An invariant evaluated with the expression of `settings.replace`, with how many times. */
export interface Replaced extends RuleAddress {
  count: number;
}

/** A rule the configuration kept from running, with how many times. */
export interface NotChecked extends RuleAddress {
  count: number;
  /**
   * Why it was not checked, when the reason is not the rule being off: an engine that
   * could not tell (the terminology server's answer, a resolver that does not know).
   */
  reason?: string;
}

// ─── issue code → rule type ────────────────────────────────────────────────

const TYPE_CODES = new Set<string>([
  FS.EXPECTED_STRING,
  FS.EXPECTED_NUMBER,
  FS.EXPECTED_BOOLEAN,
  FS.EXPECTED_OBJECT,
  FS.EXPECTED_ARRAY,
  FS.EXPECTED_PRIMITIVE,
]);

const RULE_OF_CODE: Record<string, RuleType> = {
  [FS.UNKNOWN_ELEMENT]: 'unknown-element',
  [FS.PATTERN_MISMATCH]: 'pattern',
  [FS.FIXED_MISMATCH]: 'fixed',
  [FS.EXCLUDED_ELEMENT]: 'excluded',
  [FS.UNEXPECTED_EMPTY_OBJECT]: 'empty',
  [FS.UNEXPECTED_EMPTY_ARRAY]: 'empty',
  [FS.UNEXPECTED_NULL]: 'empty',
  [FS.STRING_TOO_LONG]: 'value-limit',
  [FS.VALUE_TOO_SHORT]: 'value-limit',
  [FS.VALUE_BELOW_MINIMUM]: 'value-limit',
  [FS.VALUE_ABOVE_MAXIMUM]: 'value-limit',
  [FS.REQUIRED]: 'required',
  [FS.TOO_MANY]: 'cardinality',
  [FS.TOO_FEW]: 'cardinality',
  [FS.INVALID_PRIMITIVE_EXTENSION]: 'primitive-extension',
  [FS.EMPTY_PRIMITIVE_ELEMENT]: 'primitive-extension',
  [FS.VALUE_REQUIRED]: 'primitive-extension',
  [FS.VALUE_ALTERNATIVE_MISSING]: 'primitive-extension',
  [FS.EXTENSION_ON_SYSTEM_VALUE]: 'system-value',
  [FS.INVALID_CODE_FOR_BINDING]: 'binding',
  [FS.CODE_NOT_IN_PREFERRED]: 'binding',
  [FS.CODE_NOT_IN_EXTENSIBLE]: 'binding',
  [FS.INVALID_DISPLAY]: 'binding',
  [FS.UNKNOWN_CODE]: 'code',
  [FS.RELATIVE_CODE_SYSTEM]: 'code',
  [FS.SYSTEM_IS_VALUE_SET]: 'code',
  [FS.SYSTEM_IS_SUPPLEMENT]: 'code',
  [FS.INVARIANT_VIOLATED]: 'constraint',
  [FS.INVARIANT_NOT_EVALUATED]: 'constraint',
  [FS.PROFILE_NOT_FOUND]: 'profile',
  [FS.ELEMENT_PROFILE_NOT_RESOLVED]: 'profile',
  [FS.NO_PROFILE_MATCHED]: 'profile',
  [FS.INVALID_CHOICE_TYPE]: 'choice',
  [FS.MULTIPLE_CHOICE_VALUES]: 'choice',
  [FS.SLICE_NOT_MATCHED]: 'slicing',
  [FS.SLICE_CARDINALITY]: 'slicing',
  [FS.SLICE_OUT_OF_ORDER]: 'slicing',
  [FS.UNMATCHED_NOT_AT_END]: 'slicing',
  [FS.INVALID_REFERENCE_TYPE]: 'reference',
  [FS.UNRESOLVED_REFERENCE]: 'reference',
  [FS.REFERENCE_TARGET_PROFILE]: 'reference',
  [FS.REFERENCE_TARGET_NOT_RESOLVED]: 'reference-target',
  [FS.FULLURL_NOT_ABSOLUTE]: 'bundle',
  [FS.FULLURL_NOT_OF_RESOURCE]: 'bundle',
  [FS.BUNDLE_REFERENCE_AMBIGUOUS]: 'bundle',
  [FS.BUNDLE_REFERENCE_FULLURL_MISMATCH]: 'bundle',
  [FS.BUNDLE_DUPLICATE_ID]: 'bundle',
  [FS.BUNDLE_TYPE_STRUCTURE]: 'bundle',
  [FS.ATTACHMENT_SIZE_MISMATCH]: 'attachment',
  [FS.ATTACHMENT_HASH_MISMATCH]: 'attachment',
  [FS.INVALID_XHTML]: 'narrative',
  [FS.NARRATIVE_CONTENT]: 'narrative',
  [FS.NARRATIVE_URL]: 'narrative',
  [FS.NARRATIVE_LINK]: 'narrative',
  [FS.NARRATIVE_EMPTY]: 'narrative',
  [FS.DUPLICATE_ID]: 'unique-id',
  [FS.UNKNOWN_EXTENSION]: 'extension',
  [FS.MODIFIER_EXTENSION_NOT_UNDERSTOOD]: 'extension',
  [FS.EXTENSION_NOT_ALLOWED_HERE]: 'extension',
  [FS.EXTENSION_CONTEXT_INVARIANT]: 'extension',
  [FS.EXTENSION_FHIR_VERSION]: 'extension',
  [FS.EXTENSION_SLICE_WITHOUT_URL]: 'extension-slice',
  [FS.SUB_EXTENSION_NOT_DEFINED]: 'extension',
  [FS.EXTENSION_MODIFIER_MISMATCH]: 'extension',
};

/** The rule type an issue code belongs to. Every `fs…` code has exactly one. */
export function ruleOfCode(code: string): RuleType {
  // Whatever is left of fs1xx after the JSON-type codes is a lexical-form check.
  return RULE_OF_CODE[code] ?? (TYPE_CODES.has(code) ? 'type' : 'format');
}

// ─── compiled form ─────────────────────────────────────────────────────────

interface CompiledSelector {
  paths?: Set<string>;
  keys?: Set<string>;
  level?: SeverityLevel;
  /** How many address fields the selector fills — the more, the stronger. */
  specificity: number;
}

interface SelectorTable {
  /** Selectors that name no schema. */
  any: CompiledSelector[];
  bySchema: Map<string, CompiledSelector[]>;
}

export interface CompiledConfig {
  skip: Map<RuleType, SelectorTable>;
  severity: Map<RuleType, SelectorTable>;
  /** `settings.versions`: url → the version a reference without one means. */
  versions: Map<string, string>;
  /** `settings.replace`: invariant key → the entries for it. */
  replace: Map<string, CompiledReplacement[]>;
  /**
   * The addresses of `settings.replace` by the url of the schema they name: checked when
   * that schema is met (`checkReplacementsFor`), never asked for.
   */
  replaceAddresses: Map<string, ReplacementAddress[]>;
  extensionsWithoutDefinition: UrlMatch[];
  crossVersionExtensions: UrlMatch[];
  exampleExtensionUrls: UrlMatch[];
  bindingExceptions: BindingException[];
  extensionContexts: ExtensionContextAddition[];
  freeExtensionPlaces: Set<string>;
  interfaces: Set<string>;
  idScopes: Set<string>;
  formatOverrides: FormatOverride[];
  codeChecks: CodeCheck[];
}

interface CompiledReplacement {
  url: string;
  version?: string;
  path?: string;
  published?: string;
  expression: string;
}

interface ReplacementAddress {
  where: string;
  ref: string;
  version?: string;
  path?: string;
  key: string;
}

// Which address fields a rule type has. A selector may use only these.
const ADDRESS_FIELDS: Record<RuleType, readonly ('schema' | 'path' | 'key')[]> = {
  type: ['schema', 'path'],
  format: ['schema', 'path'],
  'unknown-element': [],
  pattern: ['schema', 'path'],
  fixed: ['schema', 'path'],
  excluded: ['schema', 'path'],
  empty: ['schema', 'path'],
  'value-limit': ['schema', 'path'],
  required: ['schema', 'path'],
  cardinality: ['schema', 'path'],
  'primitive-extension': ['schema', 'path'],
  'system-value': ['schema', 'path'],
  binding: ['schema', 'path'],
  constraint: ['schema', 'path', 'key'],
  // fs704 is written on the element that lists the profiles; the rest names a canonical.
  profile: ['schema', 'path', 'key'],
  choice: ['schema', 'path'],
  slicing: ['schema', 'path', 'key'],
  reference: ['schema', 'path'],
  'reference-target': ['schema', 'path'],
  bundle: [],
  attachment: [],
  // syntax | content | url | link | empty
  narrative: ['key'],
  'unique-id': [],
  extension: ['key'],
  'extension-slice': ['schema', 'path', 'key'],
  code: [],
};

const SELECTOR_KEYS = new Set<string>(['rule', 'schema', 'path', 'key']);
// Everything `ValidateContext.settings` may hold; the rest is a typo.
const SETTINGS_KEYS = new Set<string>([
  'skip',
  'severity',
  'versions',
  'replace',
  'metaProfiles',
  'understoodModifierExtensions',
  'errorOnUnknownModifierExtension',
  'errorOnUnknownExtension',
  'allowedExtensionDomains',
  'allowExampleExtensions',
  'defaultPackages',
  'extensionsWithoutDefinition',
  'crossVersionExtensions',
  'crossVersionPackage',
  'exampleExtensionUrls',
  'bindingExceptions',
  'extensionContexts',
  'freeExtensionPlaces',
  'interfaces',
  'idScopes',
  'formatOverrides',
  'codeChecks',
]);
const LEVELS = new Set<string>(['error', 'warning', 'information']);

// A mistyped entry must not pass silently: it would read as "nothing to skip".
function bad(message: string): never {
  throw new Error(`fhirschema validator config: ${message}`);
}

// A setting that is a list is a list: a string is not spread into its letters, and `null`
// is a mistake, not "use the default" — only an absent key falls back to DEFAULT_CONFIG.
function strictList(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) bad(`${where} must be a list of strings`);
  return list(value, where);
}

function given<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function list(value: unknown, where: string): string[] {
  const items = Array.isArray(value) ? value : [value];
  if (items.length === 0) bad(`${where} must not be an empty list`);
  for (const item of items) {
    if (typeof item !== 'string' || item.length === 0) {
      bad(`${where} must be a non-empty string or a list of them`);
    }
  }
  return items as string[];
}

/**
 * Compile the settings. Done for each validation and kept nowhere: it costs about 15 µs, a
 * validation about 1.5 ms — and what is not kept cannot be stale, nor keep a failure.
 *
 * Throws on an unknown rule type, field or level, and on an address that names nothing:
 * an entry of `skip` / `severity` with `schema` is checked against that schema (does the
 * schema resolve, does the path exist, is such a rule written there). An entry of `replace`
 * is checked when the schema it names is met (`checkReplacementsFor`).
 */
export async function compileConfig(
  settings: ValidatorConfig | undefined,
  resolve: SchemaLookup,
): Promise<CompiledConfig> {
  for (const field of Object.keys(settings ?? {})) {
    if (!SETTINGS_KEYS.has(field)) bad(`unknown setting "${field}"`);
  }
  return build(settings, resolve);
}

async function build(
  settings: ValidatorConfig | undefined,
  resolve: SchemaLookup,
): Promise<CompiledConfig> {
  const s = settings ?? {};
  if (s.defaultPackages !== undefined) compileDefaultPackages(s.defaultPackages);
  if (s.crossVersionPackage !== undefined) crossVersionPackageOf(s);
  const replaceAddresses = new Map<string, ReplacementAddress[]>();
  const config: CompiledConfig = {
    skip: new Map(),
    severity: new Map(),
    versions: compileVersions(s.versions),
    replace: compileReplacements(given(s.replace, DEFAULT_CONFIG.replace), replaceAddresses),
    replaceAddresses,
    extensionsWithoutDefinition: compileUrlMatches(
      given(s.extensionsWithoutDefinition, DEFAULT_CONFIG.extensionsWithoutDefinition),
      'extensionsWithoutDefinition',
    ),
    crossVersionExtensions: compileUrlMatches(
      given(s.crossVersionExtensions, DEFAULT_CONFIG.crossVersionExtensions),
      'crossVersionExtensions',
    ),
    exampleExtensionUrls: compileUrlMatches(
      given(s.exampleExtensionUrls, DEFAULT_CONFIG.exampleExtensionUrls),
      'exampleExtensionUrls',
    ),
    bindingExceptions: compileBindingExceptions(
      given(s.bindingExceptions, DEFAULT_CONFIG.bindingExceptions),
    ),
    extensionContexts: compileExtensionContexts(
      given(s.extensionContexts, DEFAULT_CONFIG.extensionContexts),
    ),
    freeExtensionPlaces: compileNames(
      given(s.freeExtensionPlaces, DEFAULT_CONFIG.freeExtensionPlaces),
      'freeExtensionPlaces',
    ),
    interfaces: compileNames(given(s.interfaces, DEFAULT_CONFIG.interfaces), 'interfaces'),
    idScopes: compileNames(given(s.idScopes, DEFAULT_CONFIG.idScopes), 'idScopes'),
    formatOverrides: compileFormatOverrides(
      given(s.formatOverrides, DEFAULT_CONFIG.formatOverrides),
    ),
    codeChecks: compileCodeChecks(given(s.codeChecks, DEFAULT_CONFIG.codeChecks)),
  };
  await addEntries(config, 'skip', given(s.skip, DEFAULT_CONFIG.skip), resolve);
  await addEntries(config, 'severity', given(s.severity, DEFAULT_CONFIG.severity), resolve);
  return config;
}

const URL_MATCH_KEYS = ['url', 'prefix', 'host'] as const;
// A host name: labels of letters, digits and hyphens, joined by dots.
const HOST_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i;

function compileUrlMatches(entries: unknown, where: string): UrlMatch[] {
  if (!Array.isArray(entries)) bad(`${where} must be a list`);
  return entries.map((entry, i) => {
    const at = `${where}[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${at} must be an object`);
    }
    const fields = Object.keys(entry);
    if (
      fields.length !== 1 ||
      !URL_MATCH_KEYS.includes(fields[0] as (typeof URL_MATCH_KEYS)[number])
    ) {
      bad(`${at} must have exactly one of url, prefix, host`);
    }
    const value = (entry as Record<string, unknown>)[fields[0] as string];
    if (typeof value !== 'string' || value.length === 0) bad(`${at} must be a non-empty string`);
    if (fields[0] === 'host') {
      if (!HOST_NAME.test(value)) {
        bad(`${at}.host must be a host name ("example.org"), got ${JSON.stringify(value)}`);
      }
      return { host: value.toLowerCase() };
    }
    return entry as UrlMatch;
  });
}

// The host of an url, in lower case; '' for a text that is not an url or has no host.
function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).hostname.toLowerCase() : '';
}

/** Whether `url` is one of `matches`. */
export function matchesUrl(matches: UrlMatch[], url: string): boolean {
  return matches.some((m) => {
    if ('url' in m) return url === m.url;
    if ('prefix' in m) return url.length > m.prefix.length && url.startsWith(m.prefix);
    const host = hostOf(url);
    return host === m.host || host.endsWith(`.${m.host}`);
  });
}

const BINDING_EXCEPTION_KEYS = new Set(['valueSet', 'type', 'path', 'values', 'beforeFhirVersion']);

function compileBindingExceptions(entries: unknown): BindingException[] {
  if (!Array.isArray(entries)) bad('bindingExceptions must be a list');
  return entries.map((entry, i) => {
    const at = `bindingExceptions[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${at} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    for (const field of Object.keys(e)) {
      if (!BINDING_EXCEPTION_KEYS.has(field)) bad(`${at} has an unknown field "${field}"`);
    }
    for (const field of ['valueSet', 'type', 'path'] as const) {
      if (typeof e[field] !== 'string' || (e[field] as string).length === 0) {
        bad(`${at}.${field} must be a non-empty string`);
      }
    }
    strictList(e.values, `${at}.values`);
    if (
      e.beforeFhirVersion !== undefined &&
      (typeof e.beforeFhirVersion !== 'string' || !/^\d+$/.test(e.beforeFhirVersion))
    ) {
      bad(`${at}.beforeFhirVersion must be a major version number ("6")`);
    }
    return { ...(e as unknown as BindingException), values: [...(e.values as string[])] };
  });
}

const CODE_CHECK_KEYS = new Set(['schema', 'key', 'check']);
const CODE_CHECKS = new Set(['contained-referenced']);

function compileCodeChecks(entries: unknown): CodeCheck[] {
  if (!Array.isArray(entries)) bad('codeChecks must be a list');
  return entries.map((entry, i) => {
    const at = `codeChecks[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${at} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    for (const field of Object.keys(e)) {
      if (!CODE_CHECK_KEYS.has(field)) bad(`${at} has an unknown field "${field}"`);
    }
    for (const field of ['schema', 'key'] as const) {
      if (typeof e[field] !== 'string' || (e[field] as string).length === 0) {
        bad(`${at}.${field} must be a non-empty string`);
      }
    }
    if (typeof e.check !== 'string' || !CODE_CHECKS.has(e.check)) {
      bad(`${at}.check must be one of: ${[...CODE_CHECKS].join(', ')}`);
    }
    return { ...(e as unknown as CodeCheck) };
  });
}

const FORMAT_OVERRIDE_KEYS = new Set(['type', 'path', 'declared', 'format']);
const JSON_NUMBERS = new Set(['integer', 'positiveInt', 'unsignedInt', 'decimal']);
const jsonKindOf = (type: string) =>
  type === 'boolean' ? 'boolean' : JSON_NUMBERS.has(type) ? 'number' : 'string';

function compileFormatOverrides(entries: unknown): FormatOverride[] {
  if (!Array.isArray(entries)) bad('formatOverrides must be a list');
  return entries.map((entry, i) => {
    const at = `formatOverrides[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${at} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    for (const field of Object.keys(e)) {
      if (!FORMAT_OVERRIDE_KEYS.has(field)) bad(`${at} has an unknown field "${field}"`);
    }
    for (const field of ['type', 'path', 'declared', 'format'] as const) {
      if (typeof e[field] !== 'string' || (e[field] as string).length === 0) {
        bad(`${at}.${field} must be a non-empty string`);
      }
    }
    // Only the lexical form is read another way: both are primitive types of FHIR, and the
    // value is the same JSON (boolean, number or string) either way.
    for (const field of ['declared', 'format'] as const) {
      if (!isPrimitiveType(e[field] as string)) {
        bad(`${at}.${field} must be a primitive type of FHIR ("${e[field]}")`);
      }
    }
    if (jsonKindOf(e.declared as string) !== jsonKindOf(e.format as string)) {
      bad(`${at}: "${e.declared}" and "${e.format}" are not the same JSON type`);
    }
    return { ...(e as unknown as FormatOverride) };
  });
}

const EXTENSION_CONTEXT_KEYS = new Set(['url', 'contexts', 'beforeFhirVersion']);
const CONTEXT_TYPES = new Set(['element', 'extension', 'fhirpath']);

// A list of names: each a string that names something. `[x]` is not part of a place — a
// place is compared without it, so an entry with it would never match and say nothing.
// An empty list is a setting too: nothing is let through.
function compileNames(entries: unknown, where: string): Set<string> {
  if (!Array.isArray(entries)) bad(`${where} must be a list of strings`);
  entries.forEach((name, i) => {
    if (typeof name !== 'string' || name.trim() === '') {
      bad(`${where}[${i}] must be a non-empty string`);
    }
    if (name.includes('[x]')) bad(`${where}[${i}]: "${name}" — write it without [x]`);
  });
  return new Set(entries as string[]);
}

function compileExtensionContexts(entries: unknown): ExtensionContextAddition[] {
  if (!Array.isArray(entries)) bad('extensionContexts must be a list');
  return entries.map((entry, i) => {
    const at = `extensionContexts[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${at} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    for (const field of Object.keys(e)) {
      if (!EXTENSION_CONTEXT_KEYS.has(field)) bad(`${at} has an unknown field "${field}"`);
    }
    if (typeof e.url !== 'string' || e.url.length === 0)
      bad(`${at}.url must be a non-empty string`);
    if (!Array.isArray(e.contexts) || e.contexts.length === 0) {
      bad(`${at}.contexts must be a non-empty list`);
    }
    const contexts = (e.contexts as unknown[]).map((c, j) => {
      const where = `${at}.contexts[${j}]`;
      if (c === null || typeof c !== 'object' || Array.isArray(c))
        bad(`${where} must be an object`);
      const { type, expression, ...rest } = c as Record<string, unknown>;
      if (Object.keys(rest).length > 0)
        bad(`${where} has an unknown field "${Object.keys(rest)[0]}"`);
      if (typeof type !== 'string' || !CONTEXT_TYPES.has(type)) {
        bad(`${where}.type must be one of element, extension, fhirpath`);
      }
      if (typeof expression !== 'string' || expression.length === 0) {
        bad(`${where}.expression must be a non-empty string`);
      }
      return { type, expression };
    });
    if (
      e.beforeFhirVersion !== undefined &&
      (typeof e.beforeFhirVersion !== 'string' || !/^\d+(\.\d+)?$/.test(e.beforeFhirVersion))
    ) {
      bad(`${at}.beforeFhirVersion must be a version number ("4.6")`);
    }
    // "5" is "5.0": versions are compared by major and minor.
    const before = e.beforeFhirVersion as string | undefined;
    return {
      url: e.url,
      contexts,
      ...(before !== undefined
        ? { beforeFhirVersion: before.includes('.') ? before : `${before}.0` }
        : {}),
    };
  });
}

function compileDefaultPackages(map: unknown): Record<string, string[]> {
  if (map === null || typeof map !== 'object' || Array.isArray(map)) {
    bad('defaultPackages must be a map of FHIR version → package ids');
  }
  for (const [version, ids] of Object.entries(map)) {
    if (!/^\d+\.\d+$/.test(version)) bad(`defaultPackages: "${version}" is not "major.minor"`);
    for (const id of strictList(ids, `defaultPackages["${version}"]`)) {
      if (!/^[^#\s]+#[^#\s]+$/.test(id))
        bad(`defaultPackages["${version}"]: "${id}" is not "name#version"`);
    }
  }
  return map as Record<string, string[]>;
}

/**
 * The packages a registry for this FHIR version is built from: `settings.defaultPackages`
 * when given, else `DEFAULT_CONFIG.defaultPackages`. `fhirVersion` is `4.0.1` or `4.0`;
 * a version with no entry gets `[]`.
 */
export function defaultPackagesFor(fhirVersion: string, settings?: ValidatorConfig): string[] {
  const map = compileDefaultPackages(
    given(settings?.defaultPackages, DEFAULT_CONFIG.defaultPackages),
  );
  const key = fhirVersion.split('.').slice(0, 2).join('.');
  return [...(map[key] ?? [])];
}

/**
 * The package of the cross-version tables (`name#version`): `settings.crossVersionPackage`
 * when given, else `DEFAULT_CONFIG.crossVersionPackage`. The caller installs it and hands
 * its `other/` folder to fcm `createXverResolver`.
 */
export function crossVersionPackageOf(settings?: ValidatorConfig): string {
  const id = given(settings?.crossVersionPackage, DEFAULT_CONFIG.crossVersionPackage);
  if (typeof id !== 'string' || !/^[^#\s]+#[^#\s]+$/.test(id)) {
    bad(`crossVersionPackage: "${String(id)}" is not "name#version"`);
  }
  return id;
}

const REPLACEMENT_KEYS = new Set<string>([
  'rule',
  'schema',
  'path',
  'key',
  'published',
  'expression',
]);

// `settings.replace`. An entry names one invariant; its schema may be one version of a
// schema (`url|version`). The schema is never asked for: the default entries cover many
// versions of many packages (every US Core, core types of other FHIR versions), and
// asking would make a package manager install a package for each. When a validation meets
// the schema an entry names, the entry is checked like an entry of `skip` — the invariant
// has to be written there (`checkReplacementsFor`); a schema never met leaves the entry
// without effect. An entry with `published` names a text, not a place: it is not checked,
// and takes effect only where the invariant reads that text.
function compileReplacements(
  entries: unknown,
  addresses: Map<string, ReplacementAddress[]>,
): Map<string, CompiledReplacement[]> {
  const byKey = new Map<string, CompiledReplacement[]>();
  if (!Array.isArray(entries)) bad('replace must be a list');
  const seen = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) {
    const where = `replace[${i}]`;
    const entry = entries[i] as unknown;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${where} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    for (const field of Object.keys(e)) {
      if (!REPLACEMENT_KEYS.has(field)) bad(`${where} has an unknown field "${field}"`);
    }
    if (e.rule !== 'constraint') {
      bad(`${where}.rule must be "constraint": only an invariant has an expression`);
    }
    if (e.schema === undefined)
      bad(`${where}.schema is required: the schema the invariant is written in`);
    const schemas = list(e.schema, `${where}.schema`);
    for (const field of ['key', 'expression'] as const) {
      if (typeof e[field] !== 'string' || e[field] === '') {
        bad(`${where}.${field} must be a non-empty string`);
      }
    }
    if (e.path !== undefined && (typeof e.path !== 'string' || e.path === '')) {
      bad(`${where}.path must be a non-empty string`);
    }
    const key = e.key as string;
    const path = e.path as string | undefined;
    const expression = e.expression as string;
    // No `published`: one entry for whatever text the invariant has.
    const texts: (string | undefined)[] =
      e.published === undefined ? [undefined] : list(e.published, `${where}.published`);

    for (const ref of schemas) {
      const bar = ref.indexOf('|');
      if (bar === 0) bad(`${where}.schema "${ref}" is not "url", "url|version" or "url|"`);
      const url = bar < 0 ? ref : ref.slice(0, bar);
      // `url|` — an empty version — is the schema that states NO version (the core
      // definitions of STU3 have none). `url` alone is the schema of any version.
      const version = bar < 0 ? undefined : ref.slice(bar + 1);

      for (const published of texts) {
        const id = JSON.stringify([ref, path ?? '', key, published ?? null]);
        const other = seen.get(id);
        if (other !== undefined && other !== expression) {
          bad(`${where}: ${key} of ${ref} is replaced twice, with different expressions`);
        }
        seen.set(id, expression);

        const compiled: CompiledReplacement = { url, expression };
        if (version !== undefined) compiled.version = version;
        if (path !== undefined) compiled.path = path;
        if (published !== undefined) compiled.published = published;
        const forKey = byKey.get(key);
        if (forKey) forKey.push(compiled);
        else byKey.set(key, [compiled]);
      }

      // `url|` names no schema to check: a schema that states no version may be anyone's —
      // one written by hand as well as the STU3 definition the entry is meant for. Nor does
      // an entry with `published`: it names a text, and a schema without it is not an error.
      if (version !== '' && e.published === undefined) {
        const address: ReplacementAddress = { where, ref, key };
        if (version !== undefined) address.version = version;
        if (path !== undefined) address.path = path;
        const forUrl = addresses.get(url);
        if (forUrl) forUrl.push(address);
        else addresses.set(url, [address]);
      }
    }
  }
  return byKey;
}

/**
 * Checks the entries of `settings.replace` that name this schema (its url, and its version
 * when the entry names one): the invariant has to be written there. Throws like a wrong
 * entry of `skip`. Which schemas are checked already is kept by the validation that asks.
 * An entry with `published` is not among them.
 */
export async function checkReplacementsFor(
  config: CompiledConfig,
  schema: FHIRSchema,
): Promise<void> {
  for (const a of config.replaceAddresses.get(schema.url) ?? []) {
    if (a.version !== undefined && a.version !== schema.version) continue;
    // Nothing is asked for the address of a replacement: the type on a path is not looked up
    // even for the hint of the message.
    const problem = await checkAddress(nothing, 'constraint', a.ref, a.path, a.key, schema);
    if (problem) bad(`${a.where}: ${problem}`);
  }
}

/**
 * The expression `settings.replace` gives the invariant at `address`, written in a
 * schema of this `version` with the text `published`. An entry for that version wins over
 * one for any version; then one that names the text over one for any text.
 */
export function replacementFor(
  config: CompiledConfig,
  address: RuleAddress,
  version: string | undefined,
  published: string,
): string | undefined {
  const entries = address.key === undefined ? undefined : config.replace.get(address.key);
  if (!entries) return undefined;
  let best: CompiledReplacement | undefined;
  for (const entry of entries) {
    if (entry.url !== address.schema) continue;
    if (entry.version !== undefined && entry.version !== (version ?? '')) continue;
    if (entry.path !== undefined && entry.path !== address.path) continue;
    if (entry.published !== undefined && entry.published !== published) continue;
    if (!best || rank(entry) > rank(best)) best = entry;
  }
  return best?.expression;
}

const rank = (entry: CompiledReplacement): number =>
  (entry.version === undefined ? 0 : 4) +
  (entry.published === undefined ? 0 : 2) +
  (entry.path === undefined ? 0 : 1);

// One version per url. Two different ones cannot both be meant: an error, not "the last
// one wins".
function compileVersions(versions: unknown): Map<string, string> {
  const pins = new Map<string, string>();
  if (versions === undefined) return pins;
  if (!Array.isArray(versions)) bad('versions must be a list of "url|version"');
  for (let i = 0; i < versions.length; i++) {
    const entry = versions[i] as unknown;
    const bar = typeof entry === 'string' ? entry.indexOf('|') : -1;
    if (typeof entry !== 'string' || bar <= 0 || bar === entry.length - 1) {
      bad(`versions[${i}] must be "url|version", got ${JSON.stringify(entry)}`);
    }
    const url = entry.slice(0, bar);
    const version = entry.slice(bar + 1);
    const seen = pins.get(url);
    if (seen !== undefined && seen !== version) {
      bad(`versions pins ${url} to both ${seen} and ${version}`);
    }
    pins.set(url, version);
  }
  return pins;
}

// The parameters of a FHIR version manifest that pin a canonical (IG guidance "Managing
// Canonical Versions", CRMI "Artifact Manifest"). `system-version` pins a code system:
// that is the terminology engine's.
const MANIFEST_PARAMETERS = new Set(['default-canonical-version', 'default-valueset-version']);

/**
 * `settings.versions` out of a FHIR version manifest — a `Parameters` resource whose
 * `default-canonical-version` / `default-valueset-version` parameters hold `url|version`
 * (what the IG publisher writes with `pin-manifest`). Other parameters are left out.
 */
export function versionsFromParameters(parameters: unknown): string[] {
  const resource = parameters as { resourceType?: unknown; parameter?: unknown } | null;
  if (resource === null || typeof resource !== 'object' || resource.resourceType !== 'Parameters') {
    bad('versionsFromParameters: a Parameters resource is expected');
  }
  const out: string[] = [];
  for (const item of Array.isArray(resource.parameter) ? resource.parameter : []) {
    if (item === null || typeof item !== 'object' || !MANIFEST_PARAMETERS.has(item.name)) continue;
    const value = item.valueCanonical ?? item.valueUri ?? item.valueString;
    if (typeof value !== 'string') continue;
    const bar = value.indexOf('|');
    if (bar > 0 && bar < value.length - 1) out.push(value);
  }
  return out;
}

async function addEntries(
  config: CompiledConfig,
  listName: 'skip' | 'severity',
  entries: unknown,
  resolve: SchemaLookup,
): Promise<void> {
  if (!Array.isArray(entries)) bad(`${listName} must be a list`);
  const tables = config[listName];
  for (let i = 0; i < entries.length; i++) {
    const where = `${listName}[${i}]`;
    const entry = entries[i] as unknown;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      bad(`${where} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    for (const field of Object.keys(e)) {
      if (!SELECTOR_KEYS.has(field) && !(listName === 'severity' && field === 'level')) {
        bad(`${where} has an unknown field "${field}"`);
      }
    }
    if (typeof e.rule !== 'string' || !RULE_TYPES.includes(e.rule as RuleType)) {
      bad(`${where}.rule "${String(e.rule)}" is not a rule type (known: ${RULE_TYPES.join(', ')})`);
    }
    const rule = e.rule as RuleType;
    if (listName === 'severity' && (typeof e.level !== 'string' || !LEVELS.has(e.level))) {
      bad(`${where}.level must be one of ${[...LEVELS].join(', ')}`);
    }

    const allowed = ADDRESS_FIELDS[rule];
    const schemas = e.schema === undefined ? undefined : list(e.schema, `${where}.schema`);
    const paths = e.path === undefined ? undefined : list(e.path, `${where}.path`);
    const keys = e.key === undefined ? undefined : list(e.key, `${where}.key`);
    for (const field of ['schema', 'path', 'key'] as const) {
      if (e[field] !== undefined && !allowed.includes(field)) {
        bad(
          allowed.length === 0
            ? `${where}: rule "${rule}" has no address, remove "${field}"`
            : `${where}: rule "${rule}" has no "${field}" (it is addressed by ${allowed.join(', ')})`,
        );
      }
    }
    for (const schema of schemas ?? []) {
      for (const path of paths ?? [undefined]) {
        for (const key of keys ?? [undefined]) {
          const problem = await checkAddress(resolve, rule, schema, path, key);
          if (problem) bad(`${where}: ${problem}`);
        }
      }
    }

    const selector: CompiledSelector = {
      specificity: (schemas ? 1 : 0) + (paths ? 1 : 0) + (keys ? 1 : 0),
    };
    if (paths) selector.paths = new Set(paths);
    if (keys) selector.keys = new Set(keys);
    if (listName === 'severity') selector.level = e.level as SeverityLevel;

    let table = tables.get(rule);
    if (!table) {
      table = { any: [], bySchema: new Map() };
      tables.set(rule, table);
    }
    if (!schemas) {
      table.any.push(selector);
      continue;
    }
    for (const schema of schemas) {
      const selectors = table.bySchema.get(schema);
      if (selectors) selectors.push(selector);
      else table.bySchema.set(schema, [selector]);
    }
  }
}

// ─── checking an address against the schema ────────────────────────────────

// The slice of a schema node this file reads. Kept loose on purpose: the
// address check must not depend on the converter's full element type.
type Node = {
  type?: string;
  array?: boolean;
  elements?: Record<string, Node>;
  required?: string[];
  excluded?: string[];
  choices?: string[];
  profiles?: unknown[];
  refers?: unknown[];
  binding?: { valueSet?: string; strength?: string };
  constraint?: Record<string, unknown>;
  slicing?: { slices?: Record<string, { schema?: Node }> };
  // `extension` / `modifierExtension`: the slices by name (DESIGN.md §3.8).
  slices?: Record<string, Node>;
  [field: string]: unknown;
};

// `maxLength`, `minLength` and every `minValue[x]` / `maxValue[x]`, whatever its type.
function hasValueLimit(node: Node): boolean {
  if (node.maxLength !== undefined || node.minLength !== undefined) return true;
  return Object.keys(node).some((field) => node[field] !== undefined && limitKey(field));
}

// Does `node` carry a rule of this type? `undefined` when the rule type has
// nothing to look for on a node (`type`, `format`, `empty`, …).
function hasRule(rule: RuleType, node: Node, key: string | undefined): boolean | undefined {
  switch (rule) {
    case 'binding':
      return node.binding !== undefined;
    case 'constraint':
      return key === undefined ? node.constraint !== undefined : key in (node.constraint ?? {});
    case 'pattern':
      return node.pattern !== undefined;
    case 'fixed':
      return node.fixed !== undefined;
    case 'value-limit':
      return hasValueLimit(node);
    case 'cardinality':
      return node.array === true || node.min !== undefined || node.max !== undefined;
    case 'slicing':
      // `extension` / `modifierExtension` write their slices as `slices` (DESIGN.md §3.8).
      return key === undefined
        ? node.slicing !== undefined || node.slices !== undefined
        : node.slicing?.slices?.[key] !== undefined || node.slices?.[key] !== undefined;
    case 'reference':
    case 'reference-target':
      return Array.isArray(node.refers) && node.refers.length > 0;
    case 'choice':
      return Array.isArray(node.choices);
    case 'profile':
      // With a schema the address is the element that allows several profiles (fs704).
      return Array.isArray(node.profiles) && node.profiles.length > 1;
    case 'extension-slice':
      // The address is the extension element; the key names one of its slices (fs1106).
      return key === undefined ? node.slices !== undefined : node.slices?.[key] !== undefined;
    default:
      return undefined;
  }
}

// `required` / `excluded` are lists on the parent, naming the child.
function listsChild(rule: RuleType, parent: Node, child: string): boolean {
  return ((rule === 'required' ? parent.required : parent.excluded) ?? []).includes(child);
}

function anywhere(node: Node, test: (node: Node) => boolean): boolean {
  if (test(node)) return true;
  for (const child of Object.values(node.elements ?? {})) {
    if (anywhere(child, test)) return true;
    for (const slice of Object.values(child.slicing?.slices ?? {})) {
      if (slice.schema && anywhere(slice.schema, test)) return true;
    }
    for (const slice of Object.values(child.slices ?? {})) {
      if (anywhere(slice, test)) return true;
    }
  }
  return false;
}

const nothing: SchemaLookup = async () => undefined;

/** The problem with this address, or `undefined` when it names a real rule. */
async function checkAddress(
  resolve: SchemaLookup,
  rule: RuleType,
  schemaUrl: string,
  path: string | undefined,
  key: string | undefined,
  // The schema, when the caller has found it already (`replace`: one version of it).
  loaded?: FHIRSchema,
): Promise<string | undefined> {
  const schema = (loaded ?? (await resolve(schemaUrl))) as (Node & { name?: string }) | undefined;
  if (!schema) return `schema not found: ${schemaUrl}`;
  const name = schema.name ?? schemaUrl;
  const ofKey = key === undefined ? '' : ` "${key}"`;

  if (path === undefined) {
    if (rule === 'required' || rule === 'excluded') {
      const any = anywhere(
        schema,
        (n) => ((rule === 'required' ? n.required : n.excluded) ?? []).length > 0,
      );
      return any ? undefined : `schema ${name} has no ${rule} elements`;
    }
    const found = anywhere(schema, (n) => hasRule(rule, n, key) !== false);
    return found ? undefined : `schema ${name} has no ${rule}${ofKey}`;
  }

  // `required` / `excluded` are lists on the parent that name the child, which
  // need not have an entry of its own in this schema — so the last segment is
  // looked up in the parent's list, not in `elements`.
  const listed = rule === 'required' || rule === 'excluded';
  const segments = path.split('.');
  const last = listed ? (segments.pop() as string) : '';

  let node: Node = schema;
  const walked: string[] = [];
  for (const segment of segments) {
    const [element, slice, extra] = segment.split(':');
    if (!element || extra !== undefined) return `path "${path}" is not a schema path`;
    const next = node.elements?.[element];
    if (!next) {
      const here = [...walked, element].join('.');
      const type =
        node !== schema && typeof node.type === 'string' ? await resolve(node.type) : undefined;
      if (type?.elements?.[element]) {
        const rest = path.split('.').slice(walked.length).join('.');
        return (
          `schema ${name} has no element "${here}": "${walked.join('.')}" is of type ` +
          `${type.name}, so its rules are written in schema ${type.url}, path "${rest}"`
        );
      }
      return `schema ${name} has no element "${here}"`;
    }
    node = next;
    walked.push(segment);
    if (slice !== undefined) {
      const sliceSchema = node.slicing?.slices?.[slice]?.schema ?? node.slices?.[slice];
      if (!sliceSchema) {
        return `element "${[...walked.slice(0, -1), element].join('.')}" of schema ${name} has no slice "${slice}"`;
      }
      node = sliceSchema;
    }
  }

  if (listed) {
    return listsChild(rule, node, last) ? undefined : `"${path}" is not ${rule} in schema ${name}`;
  }
  if (hasRule(rule, node, key) === false) {
    return `no ${rule}${ofKey} at "${path}" in schema ${name}`;
  }
  return undefined;
}

// ─── lookup ────────────────────────────────────────────────────────────────

function selects(selector: CompiledSelector, path: string | undefined, key: string | undefined) {
  if (selector.paths && !(path !== undefined && selector.paths.has(path))) return false;
  if (selector.keys && !(key !== undefined && selector.keys.has(key))) return false;
  return true;
}

/** Is the rule at this address switched off? */
export function isSkipped(config: CompiledConfig, address: RuleAddress): boolean {
  const table = config.skip.get(address.rule);
  if (!table) return false;
  for (const selector of table.any) {
    if (selects(selector, address.path, address.key)) return true;
  }
  if (address.schema === undefined) return false;
  for (const selector of table.bySchema.get(address.schema) ?? []) {
    if (selects(selector, address.path, address.key)) return true;
  }
  return false;
}

const STRICTNESS: Record<SeverityLevel, number> = { information: 0, warning: 1, error: 2 };

/**
 * The level the rule at this address reports at, if the configuration changes
 * it. Of several matching entries the one with more address fields wins; on a
 * tie, the stricter level.
 */
export function levelFor(config: CompiledConfig, address: RuleAddress): SeverityLevel | undefined {
  const table = config.severity.get(address.rule);
  if (!table) return undefined;
  let best: CompiledSelector | undefined;
  const consider = (selectors: CompiledSelector[] | undefined) => {
    for (const selector of selectors ?? []) {
      if (!selects(selector, address.path, address.key)) continue;
      if (
        !best ||
        selector.specificity > best.specificity ||
        (selector.specificity === best.specificity &&
          STRICTNESS[selector.level as SeverityLevel] > STRICTNESS[best.level as SeverityLevel])
      ) {
        best = selector;
      }
    }
  };
  consider(table.any);
  if (address.schema !== undefined) consider(table.bySchema.get(address.schema));
  return best?.level;
}
