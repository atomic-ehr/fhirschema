// Validator configuration: which rules are skipped and which are re-graded.
//
// Every check the validator makes is a *rule* with a type and an address — the
// schema it is written in and the place inside that schema. The configuration
// is two lists of such addresses (`skip`, `severity`), compiled once per
// settings object into lookup tables. Reference: docs/validator-config.md.

import type { FHIRSchema } from '../converter/types.js';
import { FS } from './errors.js';
import { limitKey } from './limits.js';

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
  'extension',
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
}

/**
 * In effect when the caller gives no `skip` / `severity` of their own. A
 * caller's list REPLACES the default one — spread it to keep the defaults:
 * `skip: [...DEFAULT_CONFIG.skip, ...mine]`.
 *
 * `ele-1` and `ext-1` restate JSON-shape requirements the walk enforces in
 * code, and FHIR inherits them into every element, so evaluating them costs a
 * FHIRPath call per node.
 *
 * `txt-1` and `txt-2` (on `Narrative.div`) call `htmlChecks()`, a function the
 * default FHIRPath engine does not have: evaluated, each would be an `fs602`
 * warning on every resource that has a narrative. The XHTML is not checked.
 *
 * `system-value` (fs403: `_id` / `_url` on a value of a FHIRPath system type) follows
 * from the type but is not what implementations do: extensions on `Resource.id` are
 * widely accepted (docs/system-types.md). Off unless asked for.
 */
export const DEFAULT_CONFIG: { skip: RuleSelector[]; severity: SeverityOverride[] } = {
  skip: [
    { rule: 'constraint', key: ['ele-1', 'ext-1', 'txt-1', 'txt-2'] },
    { rule: 'system-value' },
  ],
  severity: [],
};

/** A rule the configuration kept from running, with how many times. */
export interface NotChecked extends RuleAddress {
  count: number;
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
  [FS.VALUE_BELOW_MINIMUM]: 'value-limit',
  [FS.VALUE_ABOVE_MAXIMUM]: 'value-limit',
  [FS.REQUIRED]: 'required',
  [FS.TOO_MANY]: 'cardinality',
  [FS.TOO_FEW]: 'cardinality',
  [FS.INVALID_PRIMITIVE_EXTENSION]: 'primitive-extension',
  [FS.EMPTY_PRIMITIVE_ELEMENT]: 'primitive-extension',
  [FS.EXTENSION_ON_SYSTEM_VALUE]: 'system-value',
  [FS.INVALID_CODE_FOR_BINDING]: 'binding',
  [FS.CODE_NOT_IN_PREFERRED]: 'binding',
  [FS.CODE_NOT_IN_EXTENSIBLE]: 'binding',
  [FS.INVALID_DISPLAY]: 'binding',
  [FS.INVARIANT_VIOLATED]: 'constraint',
  [FS.INVARIANT_NOT_EVALUATED]: 'constraint',
  [FS.PROFILE_NOT_FOUND]: 'profile',
  [FS.INVALID_CHOICE_TYPE]: 'choice',
  [FS.MULTIPLE_CHOICE_VALUES]: 'choice',
  [FS.SLICE_NOT_MATCHED]: 'slicing',
  [FS.SLICE_CARDINALITY]: 'slicing',
  [FS.SLICE_OUT_OF_ORDER]: 'slicing',
  [FS.UNMATCHED_NOT_AT_END]: 'slicing',
  [FS.INVALID_REFERENCE_TYPE]: 'reference',
  [FS.UNRESOLVED_REFERENCE]: 'reference',
  [FS.REFERENCE_TARGET_NOT_RESOLVED]: 'reference-target',
  [FS.FULLURL_NOT_ABSOLUTE]: 'bundle',
  [FS.BUNDLE_REFERENCE_AMBIGUOUS]: 'bundle',
  [FS.BUNDLE_REFERENCE_FULLURL_MISMATCH]: 'bundle',
  [FS.BUNDLE_DUPLICATE_ID]: 'bundle',
  [FS.BUNDLE_TYPE_STRUCTURE]: 'bundle',
  [FS.UNKNOWN_EXTENSION]: 'extension',
  [FS.MODIFIER_EXTENSION_NOT_UNDERSTOOD]: 'extension',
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
}

export type Resolve = (ref: string) => FHIRSchema | undefined;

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
  profile: ['key'],
  choice: ['schema', 'path'],
  slicing: ['schema', 'path', 'key'],
  reference: ['schema', 'path'],
  'reference-target': ['schema', 'path'],
  bundle: [],
  extension: ['key'],
};

const SELECTOR_KEYS = new Set<string>(['rule', 'schema', 'path', 'key']);
// Everything `ValidateContext.settings` may hold; the rest is a typo.
const SETTINGS_KEYS = new Set<string>([
  'skip',
  'severity',
  'versions',
  'metaProfiles',
  'understoodModifierExtensions',
  'errorOnUnknownModifierExtension',
]);
const LEVELS = new Set<string>(['error', 'warning', 'information']);

// A mistyped entry must not pass silently: it would read as "nothing to skip".
function bad(message: string): never {
  throw new Error(`fhirschema validator config: ${message}`);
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

const byResolve = new WeakMap<Resolve, WeakMap<object, CompiledConfig>>();
const defaults = new WeakMap<Resolve, CompiledConfig>();

/**
 * Compile `settings.skip` + `settings.severity`. Cached per settings object and
 * resolver: settings are part of the immutable system context, so build a new
 * object to change them.
 *
 * Throws on an unknown rule type, field or level, and on an address that names
 * nothing: an entry with `schema` is checked against that schema (does the
 * schema resolve, does the path exist, is such a rule written there).
 */
export function compileConfig(
  settings: ValidatorConfig | undefined,
  resolve: Resolve,
): CompiledConfig {
  if (!settings) {
    let config = defaults.get(resolve);
    if (!config) {
      config = build(undefined, undefined, undefined, resolve);
      defaults.set(resolve, config);
    }
    return config;
  }
  let perSettings = byResolve.get(resolve);
  if (!perSettings) {
    perSettings = new WeakMap();
    byResolve.set(resolve, perSettings);
  }
  let config = perSettings.get(settings);
  if (!config) {
    for (const field of Object.keys(settings)) {
      if (!SETTINGS_KEYS.has(field)) bad(`unknown setting "${field}"`);
    }
    config = build(settings.skip, settings.severity, settings.versions, resolve);
    perSettings.set(settings, config);
  }
  return config;
}

function build(
  skip: RuleSelector[] | undefined,
  severity: SeverityOverride[] | undefined,
  versions: unknown,
  resolve: Resolve,
): CompiledConfig {
  const config: CompiledConfig = {
    skip: new Map(),
    severity: new Map(),
    versions: compileVersions(versions),
  };
  addEntries(config, 'skip', skip ?? DEFAULT_CONFIG.skip, resolve);
  addEntries(config, 'severity', severity ?? DEFAULT_CONFIG.severity, resolve);
  return config;
}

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

function addEntries(
  config: CompiledConfig,
  listName: 'skip' | 'severity',
  entries: unknown,
  resolve: Resolve,
): void {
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
          const problem = checkAddress(resolve, rule, schema, path, key);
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
  refers?: unknown[];
  binding?: { valueSet?: string; strength?: string };
  constraint?: Record<string, unknown>;
  slicing?: { slices?: Record<string, { schema?: Node }> };
  [field: string]: unknown;
};

// `maxLength` and every `minValue[x]` / `maxValue[x]`, whatever its type.
function hasValueLimit(node: Node): boolean {
  if (node.maxLength !== undefined) return true;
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
      return key === undefined
        ? node.slicing !== undefined
        : node.slicing?.slices?.[key] !== undefined;
    case 'reference':
    case 'reference-target':
      return Array.isArray(node.refers) && node.refers.length > 0;
    case 'choice':
      return Array.isArray(node.choices);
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
  }
  return false;
}

/** The problem with this address, or `undefined` when it names a real rule. */
function checkAddress(
  resolve: Resolve,
  rule: RuleType,
  schemaUrl: string,
  path: string | undefined,
  key: string | undefined,
): string | undefined {
  const schema = resolve(schemaUrl) as (Node & { name?: string }) | undefined;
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
        node !== schema && typeof node.type === 'string' ? resolve(node.type) : undefined;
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
      const sliceSchema = node.slicing?.slices?.[slice]?.schema;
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
