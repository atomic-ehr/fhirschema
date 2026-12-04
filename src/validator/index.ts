import type { FHIRSchema, FHIRSchemaElement } from '../converter/types.js';
import { FS, type FSCode } from './errors.js';
import { checkPrimitive, isPrimitiveType, PRIMITIVE_TYPES } from './primitives.js';

export { FS } from './errors.js';

// ─── public surface ────────────────────────────────────────────────────────

export type SchemaRef = string;

// System context (immutable across validations): schema resolution + settings.
// This is what the caller builds once and reuses for many validate() calls.
export interface ValidateContext {
  resolve: (ref: SchemaRef) => FHIRSchema | undefined;
  settings?: ValidateSettings;
}

export interface ValidateSettings {
  /**
   * Modifier-extension URLs this system understands. With
   * `errorOnUnknownModifierExtension` on, a `modifierExtension` whose `url`
   * is not listed emits fs1102 — the consumer cannot safely interpret the
   * resource. (Per review: resolving a URL ≠ understanding the modifier.)
   */
  understoodModifierExtensions?: string[];
  errorOnUnknownModifierExtension?: boolean;
}

export interface ValidateOptions {
  /**
   * If true, unresolved `data.resourceType` and `data.meta.profile[]`
   * entries emit `fs701` profile-not-found. Default `false` — matches
   * reference validators' permissive default; unknown profiles silently
   * fall back to validating against whatever else is in the SchemaSet.
   */
  strict?: boolean;
  /**
   * FHIRPath engine for `constraint.expression` evaluation (fs601).
   *
   * - omitted — the default engine, `@atomic-ehr/fhirpath`, with its type model
   *   served from `ValidateContext.resolve` (see fhirpath-atomic.ts);
   * - an evaluator — your own engine (HL7 fhirpath.js, a custom adapter, …);
   * - `false` — invariants are not evaluated at all.
   */
  fhirpath?: FHIRPathEvaluator | false;
  /**
   * Pluggable terminology validator for `binding.valueSet` checks. If
   * absent, all bindings are silently skipped. May answer synchronously or
   * with a Promise (a real terminology server).
   */
  terminology?: TerminologyEvaluator;
  /**
   * Pluggable reference resolver. Returns 'resolved' if target exists,
   * 'unresolved' to emit `fs1002` (warning), 'unknown' to skip silently.
   * Fragment (`#x`) and URN refs are not passed to the resolver.
   */
  referenceResolver?: ReferenceResolver;
}

export type ReferenceVerdict = 'resolved' | 'unresolved' | 'unknown';

export interface ReferenceResolver {
  resolve(
    reference: string,
    ctx: { from: (string | number)[] },
  ): ReferenceVerdict | Promise<ReferenceVerdict>;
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
    };

export interface TerminologyEvaluator {
  /**
   * @param valueSet  canonical URL of the bound value set
   * @param value     the FHIR primitive value or composite (Coding / CodeableConcept)
   * @param ctx       binding context: type ('code', 'Coding', 'CodeableConcept') and strength
   */
  validateCode(
    valueSet: string,
    value: unknown,
    ctx: { type?: string; strength: string },
  ): TerminologyResult | Promise<TerminologyResult>;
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
  ): unknown[] | Promise<unknown[]>;
}

export type IssueSeverity = 'error' | 'warning' | 'information';

export interface ValidationIssue {
  code: FSCode;
  /** Default 'error' when emitted without explicit severity. */
  severity?: IssueSeverity;
  path: (string | number)[];
  schema?: string;
  message?: string;
  expected?: unknown;
  got?: unknown;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

// Input schema may carry `base` (canonical) or `additionalProfiles` to combine.
export type InputSchema = FHIRSchema & { additionalProfiles?: string[] };

// Per-validation context threaded through every walk/check function (the
// "validateContext" / session of the three-context model). The `resolve` /
// `settings` half is the immutable system context (copied in from the public
// ValidateContext); the rest is mutable session state that accumulates as we
// descend. `opts` are the per-call options.
//
//   resource      — the resource currently being walked (%resource / %context)
//   rootResource  — the outermost resource (%rootResource), preserved through
//                   inner-resource walks
interface Ctx {
  resolve: (ref: SchemaRef) => FHIRSchema | undefined;
  settings: ValidateSettings;
  opts: ValidateOptions;
  // The FHIRPath engine in effect for this call: the caller's, the default one,
  // or none (`fhirpath: false`).
  fhirpath?: FHIRPathEvaluator;
  // Invariants the engine could not evaluate, already reported (fs602) in this
  // call. That is a property of the engine and the expression, not of a node,
  // so it is reported once per validation — shared with inner-resource walks.
  notEvaluated: Set<string>;
  issues: ValidationIssue[];
  resource: unknown;
  rootResource: unknown;
  // resourceType of the resource currently being walked — drives the
  // per-resource corner-case dispatcher (e.g. Bundle).
  currentResourceType?: string;
}

// Single issue-emission point — also the natural hook for logging.
function addIssue(ctx: Ctx, issue: ValidationIssue): void {
  ctx.issues.push(issue);
}

// ─── schema-set model ────────────────────────────────────────────────────────

// At each scope we carry a SchemaSet: one SchemaNode per schema currently active.
// At root: each node wraps a whole FHIRSchema. Below root: each node wraps a
// FHIRSchemaElement (the child def from the parent's `elements`).
type SchemaNode = {
  // The element/schema rules in effect at this scope.
  el: FHIRSchemaElement;
  // Which input schema this node traces back to (for issue.schema).
  source?: string;
};

// ─── entry point ───────────────────────────────────────────────────────────

export async function validate(
  ctx: ValidateContext,
  schemas: InputSchema[],
  data: unknown,
  options?: ValidateOptions,
): Promise<ValidationResult> {
  // Build the per-call session from the system context + options.
  const session: Ctx = {
    resolve: ctx.resolve,
    settings: ctx.settings ?? {},
    opts: options ?? {},
    fhirpath: await fhirpathFor(ctx, options),
    notEvaluated: new Set(),
    issues: [],
    resource: data,
    rootResource: data,
    currentResourceType: resourceTypeOf(data),
  };

  await runValidation(session, schemas, data);

  // Normalize severity: default 'error' if not set by emit site.
  for (const i of session.issues) {
    if (i.severity === undefined) i.severity = 'error';
  }

  return { valid: session.issues.every((i) => i.severity !== 'error'), issues: session.issues };
}

// The default engine is built once per schema resolver: its type model is that
// resolver, so it can be shared by every validation that uses the same one.
const defaultEngines = new WeakMap<ValidateContext['resolve'], Promise<FHIRPathEvaluator>>();

async function fhirpathFor(
  ctx: ValidateContext,
  options: ValidateOptions | undefined,
): Promise<FHIRPathEvaluator | undefined> {
  if (options?.fhirpath === false) return undefined;
  if (options?.fhirpath) return options.fhirpath;
  let engine = defaultEngines.get(ctx.resolve);
  if (!engine) {
    engine = import('./fhirpath-atomic.js').then((m) => m.createAtomicFhirpath(ctx.resolve));
    defaultEngines.set(ctx.resolve, engine);
  }
  return engine;
}

// Collect the SchemaSet and walk, into the given session. Reused for inner
// resources (Bundle.entry, contained) with a child session.
async function runValidation(ctx: Ctx, schemas: InputSchema[], data: unknown): Promise<void> {
  const schemaSet = collectSchemaSet(ctx, schemas, data);
  if (schemaSet.length > 0) {
    await walkObject(ctx, schemaSet, data, [], true);
  }
}

// Re-validate a nested object that fills a Resource-typed slot and carries its
// own `resourceType`, as if it were a root. Returns true when it handled the
// scope (the caller then stops). Gated on the scope's *element type being a
// Resource* — not the bare presence of a `resourceType` key — so a plain field
// named `resourceType` on a non-resource type stays an ordinary element.
//
// The outer schemaSet are inherited into the inner walk, so a constraint a
// Bundle/profile imposes on this resource slot still applies to the inner
// resource (then re-pathed under the current scope).
async function tryInnerResource(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<boolean> {
  if (typeof obj.resourceType !== 'string') return false;
  const type = pickType(schemaSet);
  if (!type || !isResourceType(ctx, type)) return false;
  if (!ctx.resolve(obj.resourceType)) return false;

  const innerCtx: Ctx = {
    ...ctx,
    issues: [],
    resource: obj,
    currentResourceType: obj.resourceType,
  };
  const innerOverlays = collectSchemaSet(innerCtx, [], obj);
  await walkObject(innerCtx, [...schemaSet, ...innerOverlays], obj, [], true);
  for (const i of innerCtx.issues) {
    addIssue(ctx, { ...i, path: [...path, ...i.path] });
  }
  return true;
}

// Whether `type` is (or descends from) the FHIR `Resource` meta-type.
function isResourceType(ctx: Ctx, type: string): boolean {
  if (type === 'Resource' || type === 'DomainResource') return true;
  let cur: FHIRSchema | undefined = ctx.resolve(type);
  const seen = new Set<string>();
  while (cur) {
    if (cur.kind === 'resource') return true;
    const key = cur.url ?? cur.name ?? '';
    if (!key || seen.has(key)) break;
    seen.add(key);
    cur = cur.base ? ctx.resolve(cur.base) : undefined;
  }
  return false;
}

// ─── schema-set collection ────────────────────────────────────────────────────

// Build the SchemaSet for a validation in one place: the explicit input schemas
// (+ their `additionalProfiles`), then data-driven discovery from the resource
// itself (`data.resourceType` → base schema, `data.meta.profile[]` → profiles).
// Each entry brings its full inheritance chain.
function collectSchemaSet(ctx: Ctx, schemas: InputSchema[], data: unknown): SchemaNode[] {
  const schemaSet: SchemaNode[] = [];
  const strict = ctx.opts.strict === true;

  for (const s of schemas) {
    addSchemas(ctx, s, s.url, schemaSet);
    for (const ap of s.additionalProfiles ?? []) {
      addResolvedProfile(ctx, ap, schemaSet, {
        reportMissing: true,
        path: [],
        schema: s.url,
      });
    }
  }

  for (const declared of findDeclaredProfiles(data)) {
    addResolvedProfile(ctx, declared.ref, schemaSet, {
      reportMissing: strict,
      path: declared.path,
    });
  }

  return schemaSet;
}

function addSchemas(
  ctx: Ctx,
  schema: FHIRSchema,
  source: string | undefined,
  out: SchemaNode[],
): void {
  collectChain(ctx, schema, source, out, new Set());
}

function addResolvedProfile(
  ctx: Ctx,
  ref: string,
  out: SchemaNode[],
  missing: { reportMissing: boolean; path: (string | number)[]; schema?: string },
): void {
  const resolved = ctx.resolve(ref);
  if (resolved) {
    addSchemas(ctx, resolved, resolved.url, out);
    return;
  }
  if (!missing.reportMissing) return;
  addIssue(ctx, {
    code: FS.PROFILE_NOT_FOUND,
    path: missing.path,
    schema: missing.schema,
    expected: ref,
  });
}

function findDeclaredProfiles(data: unknown): Array<{ ref: string; path: (string | number)[] }> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return [];

  const obj = data as { resourceType?: unknown; meta?: { profile?: unknown } };
  const out: Array<{ ref: string; path: (string | number)[] }> = [];
  if (typeof obj.resourceType === 'string') {
    out.push({ ref: obj.resourceType, path: [] });
  }

  if (Array.isArray(obj.meta?.profile)) {
    for (const canonical of obj.meta.profile) {
      if (typeof canonical === 'string') {
        out.push({ ref: canonical, path: ['meta', 'profile'] });
      }
    }
  }

  return out;
}

function collectChain(
  ctx: Ctx,
  schema: FHIRSchema,
  source: string | undefined,
  out: SchemaNode[],
  visited: Set<string>,
): void {
  const key = schema.url ?? schema.name ?? '';
  if (key && visited.has(key)) return;
  if (key) visited.add(key);

  if (schema.base) {
    const parent = ctx.resolve(schema.base);
    if (!parent) {
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        path: [],
        schema: source,
        expected: schema.base,
      });
    } else {
      collectChain(ctx, parent, source, out, visited);
    }
  }

  // A FHIRSchema's top-level `elements`/`required` act as an element-def at root.
  out.push({
    el: {
      elements: schema.elements,
      required: schema.required,
      excluded: schema.excluded,
      extensions: schema.extensions,
      constraint: schema.constraint,
    } as FHIRSchemaElement,
    source,
  });
}

// ─── core walker ───────────────────────────────────────────────────────────

async function walk(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): Promise<void> {
  if (schemaSet.length === 0) return;

  // Resolve `elementReference`: an element-def may point to another schema's
  // element via `[schemaUrl, ...path]`. The reference is fully substituted —
  // cyclic refs work because resolution happens fresh on each walk-in.
  const resolvedSchemas = schemaSet.map((o) => resolveElementReference(ctx, o));

  const declaredArray = resolvedSchemas.some((o) => o.el.array === true);

  if (Array.isArray(value)) {
    if (!declaredArray) {
      addIssue(ctx, { code: FS.EXPECTED_ARRAY, path, expected: 'scalar', got: 'array' });
      return;
    }
    // FHIR rule: empty arrays are not allowed in JSON. If a collection is
    // empty the field must be omitted. (aidbox: type "empty-value")
    if (value.length === 0) {
      addIssue(ctx, { code: FS.UNEXPECTED_EMPTY_ARRAY, path, expected: 'non-empty array', got: 0 });
      return;
    }
    checkArrayCardinality(ctx, resolvedSchemas, value, path);
    await walkArrayItems(ctx, resolvedSchemas, value, path);
    return;
  }

  if (declaredArray) {
    addIssue(ctx, { code: FS.EXPECTED_ARRAY, path, expected: 'array', got: jsTypeOf(value) });
    return;
  }

  // pattern[X] check (deep-partial) and fixed[X] check (strict equality).
  // Both run before the primitive/object branches so type checks still emit
  // their own issues independently.
  checkPatterns(ctx, resolvedSchemas, value, path);
  checkFixed(ctx, resolvedSchemas, value, path);
  checkValueConstraints(ctx, resolvedSchemas, value, path);

  // Terminology bindings (fs5xx). Pluggable; skipped if no engine wired.
  if (ctx.opts.terminology) {
    await checkBindings(ctx, resolvedSchemas, value, path);
  }

  // primitive / null / object
  const type = pickType(resolvedSchemas);

  if (type && isPrimitiveType(type)) {
    if (value === null) return; // primitive extension placeholder
    if (typeof value === 'object') {
      // object/array where a primitive value was expected
      addIssue(ctx, { code: FS.EXPECTED_PRIMITIVE, path, expected: type, got: jsTypeOf(value) });
      return;
    }
    const check = checkPrimitive(type, value);
    if (!check.ok && check.code) {
      addIssue(ctx, {
        code: check.code,
        path,
        expected: check.expected ?? type,
        got: jsTypeOf(value),
      });
    }
    return;
  }

  if (value === null) return;
  if (typeof value !== 'object') {
    // primitive value where complex type was expected
    addIssue(ctx, {
      code: FS.EXPECTED_OBJECT,
      path,
      expected: type ?? 'object',
      got: jsTypeOf(value),
    });
    return;
  }

  await walkObject(ctx, resolvedSchemas, value as Record<string, unknown>, path, false);
}

async function walkObject(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  data: unknown,
  path: (string | number)[],
  atRoot: boolean,
): Promise<void> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    // A non-object always fails here — including at root. (Previously root
    // returned silently, letting an array/scalar resource pass unvalidated.)
    addIssue(ctx, { code: FS.EXPECTED_OBJECT, path, expected: 'object', got: jsTypeOf(data) });
    return;
  }
  const obj = data as Record<string, unknown>;

  // Inner-resource walk (Bundle.entry.resource, contained[], Parameters
  // .parameter.resource). Handled before the rest of the scope.
  if (!atRoot && (await tryInnerResource(ctx, schemaSet, obj, path))) return;

  // Corner-case dispatch by current resource type (e.g. Bundle integrity +
  // entry.fullUrl), at the resource root. Keeps walkObject generic.
  if (atRoot && ctx.currentResourceType) {
    RESOURCE_HANDLERS[ctx.currentResourceType]?.(ctx, obj, path);
  }

  // Expand schemaSet through `type` references: e.g. element typed `HumanName`
  // pulls in HumanName's elements as additional schemaSet at this scope.
  let expanded = expandTypeSchemas(ctx, schemaSet, path);

  // Corner-case dispatch by current data type (e.g. Extension URL deref).
  for (const t of dataTypesOf(expanded)) {
    const handler = DATATYPE_HANDLERS[t];
    if (handler) expanded = handler(ctx, expanded, obj, path);
  }

  // Reference target type check (fs1001) + resolver (fs1002). Operates on
  // schemaSet before expansion — `refers` lives on the parent element-def,
  // not on Reference's own elements.
  await checkReferenceTarget(ctx, schemaSet, obj, path);

  // FHIRPath constraints (fs601). Skipped with `fhirpath: false`.
  if (ctx.fhirpath) {
    await checkConstraints(ctx, expanded, obj, path);
  }

  // Empty composite check (only at non-root). Continue afterwards — a
  // required-key check on an empty object still wants to report what's
  // missing, matching Graham java validator's output ("Object must have
  // some content" + "minimum required = 1, but only found 0").
  // An object with any key (incl. a lone `resourceType`, or a `_field` shadow
  // carrying id/extension) is NOT empty — only a truly `{}` object is.
  if (Object.keys(obj).length === 0 && !atRoot) {
    addIssue(ctx, { code: FS.UNEXPECTED_EMPTY_OBJECT, path, expected: 'non-empty object' });
  }

  // Choice groups (value[x]): map parent → intersection of allowed variants.
  // Profile narrowing intersects; base widening is not allowed.
  const choiceGroups = collectChoiceGroups(expanded);

  // Excluded keys union across the SchemaSet — any node forbidding the key
  // makes it forbidden globally.
  const excluded = collectStrings(expanded, (o) => o.el.excluded);

  // Required keys union across schemaSet.
  // A choice parent (key in `choiceGroups`) is satisfied by ANY variant.
  const required = collectStrings(expanded, (o) => o.el.required);
  for (const r of required) {
    if (choiceGroups.has(r)) {
      // For a required choice parent, ANY declared variant present
      // satisfies the slot — even a narrowed-away one. Variant-not-allowed
      // is handled by checkChoiceGroups (fs801); we don't double-fire.
      const allVariants = collectChoiceVariants(expanded, r);
      const present = allVariants.some((v) => v in obj || `_${v}` in obj);
      if (!present) {
        addIssue(ctx, { code: FS.REQUIRED, path: [...path, r], expected: r });
      }
      continue;
    }
    if (!(r in obj) && !(`_${r}` in obj)) {
      addIssue(ctx, { code: FS.REQUIRED, path: [...path, r], expected: r });
    }
  }

  // Choice enforcement: at most one variant present (per parent), narrowed
  // choices respected.
  checkChoiceGroups(ctx, expanded, choiceGroups, obj, path);

  // Iterate over data keys (data-driven traversal).
  for (const key of Object.keys(obj)) {
    if (atRoot && key === 'resourceType') continue;
    // Non-standard JSON5 metadata field emitted by some FHIR producers
    // (e.g. Graham's test suite). Silently tolerated like Java validator.
    if (key === 'fhir_comments') continue;

    const isShadow = key.startsWith('_') && key.length > 1;
    const baseKey = isShadow ? key.slice(1) : key;

    // Excluded keys: emit fs207 but otherwise stop (don't descend further).
    if (excluded.has(baseKey)) {
      addIssue(ctx, { code: FS.EXCLUDED_ELEMENT, path: [...path, key], got: key });
      continue;
    }

    const childSchemas = findChildSchemas(expanded, baseKey);

    if (childSchemas.length === 0) {
      addIssue(ctx, { code: FS.UNKNOWN_ELEMENT, path: [...path, key], got: key });
      continue;
    }

    // modifierExtension must-understand: a system MUST understand every
    // modifier extension. "Understanding" is declarative — the URL is listed in
    // settings.understoodModifierExtensions — NOT "the URL resolves" (resolving
    // a definition ≠ implementing its meaning). Opt-in via
    // settings.errorOnUnknownModifierExtension (off by default).
    if (
      baseKey === 'modifierExtension' &&
      ctx.settings.errorOnUnknownModifierExtension &&
      Array.isArray(obj[key])
    ) {
      const understood = new Set(ctx.settings.understoodModifierExtensions ?? []);
      const items = obj[key] as unknown[];
      for (let i = 0; i < items.length; i++) {
        const url = (items[i] as { url?: unknown } | null)?.url;
        if (typeof url !== 'string') continue;
        if (!understood.has(url)) {
          addIssue(ctx, {
            code: FS.MODIFIER_EXTENSION_NOT_UNDERSTOOD,
            severity: 'error',
            path: [...path, key, i],
            expected: url,
          });
        }
      }
    }

    if (isShadow) {
      // `_field` is only valid for primitive-typed fields.
      const type = pickType(childSchemas);
      if (!type || !isPrimitiveType(type)) {
        addIssue(ctx, {
          code: FS.INVALID_PRIMITIVE_EXTENSION,
          path: [...path, key],
          expected: 'primitive field',
          got: type,
        });
        continue;
      }
      // Spec-strict rule: a primitive with `binding.strength=required`
      // cannot be extension-only. The shadow may carry id/extension but
      // a code MUST also be present. Per chat.fhir.org consensus (Grahame
      // Grieve, Elliot Silver, Lloyd McKenzie):
      //   "not if there's a required binding" — Grahame
      //   "For a code-type element with a required binding... must be
      //    present with one of the specified values" — Elliot
      // Reference Java validator emits this even without a tx server.
      if (!(baseKey in obj)) {
        for (const o of childSchemas) {
          const b = (o.el as { binding?: { strength?: string; valueSet?: string } }).binding;
          if (b?.strength === 'required' && b.valueSet) {
            addIssue(ctx, {
              code: FS.INVALID_CODE_FOR_BINDING,
              path: [...path, baseKey],
              schema: o.source,
              expected: b.valueSet,
              got: 'extension-only',
            });
            break;
          }
        }
      }
      // Deep `_field` validation: payload shape (object for scalar primitive,
      // array<object|null> for array primitive) plus walking into Element
      // (id + extension[]). Extension's own elements are resolved via the
      // standard expandTypeSchemas path.
      const isArrayPrimitive = childSchemas.some((o) => o.el.array === true);
      await validateShadowPayload(ctx, obj[key], [...path, key], isArrayPrimitive);
      continue;
    }

    await walk(ctx, childSchemas, obj[key], [...path, key]);
  }
}

// ─── corner-case dispatchers ────────────────────────────────────────────────
//
// Resource-type and data-type specific rules live here, out of the generic
// walkObject flow. Add an entry to register a new corner case.

const RESOURCE_HANDLERS: Record<
  string,
  (ctx: Ctx, obj: Record<string, unknown>, path: (string | number)[]) => void
> = {
  Bundle: handleBundle,
};

const DATATYPE_HANDLERS: Record<
  string,
  (
    ctx: Ctx,
    expanded: SchemaNode[],
    obj: Record<string, unknown>,
    path: (string | number)[],
  ) => SchemaNode[]
> = {
  Extension: handleExtension,
};

function resourceTypeOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rt = (data as { resourceType?: unknown }).resourceType;
    if (typeof rt === 'string') return rt;
  }
  return undefined;
}

function dataTypesOf(schemaSet: SchemaNode[]): Set<string> {
  const out = new Set<string>();
  for (const o of schemaSet) {
    const t = (o.el as { type?: string }).type;
    if (t) out.add(t);
  }
  return out;
}

// Bundle integrity + every entry's `fullUrl` must be an absolute URL (or a
// `urn:` form). Runs once at the Bundle root.
function handleBundle(ctx: Ctx, obj: Record<string, unknown>, path: (string | number)[]): void {
  checkBundleIntegrity(ctx, obj, path);

  const entries = Array.isArray(obj.entry) ? obj.entry : [];
  for (let i = 0; i < entries.length; i++) {
    const fullUrl = (entries[i] as { fullUrl?: unknown } | null)?.fullUrl;
    if (typeof fullUrl !== 'string') continue;
    if (!fullUrl.startsWith('urn:') && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(fullUrl)) {
      addIssue(ctx, {
        code: FS.FULLURL_NOT_ABSOLUTE,
        path: [...path, 'entry', i, 'fullUrl'],
        got: fullUrl,
      });
    }
  }
}

// Extension URL dereferencing: when this scope is an Extension carrying an
// absolute-URL `url`, pull its definition by URL and apply as extra schemaSet
// (so e.g. us-core-race sub-extensions validate). Short bare URLs (sub-extension
// names like "species") are NOT resolved — they collide with the resolver's
// `name` index and would deref to unrelated canonicals.
function handleExtension(
  ctx: Ctx,
  expanded: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): SchemaNode[] {
  if (typeof obj.url !== 'string' || !obj.url.includes('://')) return expanded;
  const extSchema = ctx.resolve(obj.url);
  if (!extSchema) {
    // Opportunistic: definition not available → warn (not error) and leave the
    // content unvalidated. (Bare sub-extension names are excluded above.)
    addIssue(ctx, { code: FS.UNKNOWN_EXTENSION, severity: 'warning', path, got: obj.url });
    return expanded;
  }
  const chain: SchemaNode[] = [];
  addSchemas(ctx, extSchema, extSchema.url, chain);
  return [...expanded, ...chain];
}

// Inline SchemaNode describing the Element complex type: `{id?, extension?[]}`.
// Used to walk `_field` payloads so primitive-extension extensions get full
// validation (URL deref, choice intersection, required-key checks).
//
// Only emitted when Extension is resolvable. If not (e.g. inline-schema
// tests with no R4 loaded), we fall back to a shape-only check upstream.
const ELEMENT_SCHEMA: SchemaNode = {
  el: {
    elements: {
      id: { type: 'id' },
      extension: { type: 'Extension', array: true },
    },
  } as FHIRSchemaElement,
  source: undefined,
};

async function validateShadowPayload(
  ctx: Ctx,
  payload: unknown,
  path: (string | number)[],
  isArrayPrimitive: boolean,
): Promise<void> {
  // Walking into the Element shape requires the Extension type to be
  // resolvable in ctx (R4 loaded). Otherwise shape-check only.
  const deep = ctx.resolve('Extension') !== undefined;

  if (isArrayPrimitive) {
    if (!Array.isArray(payload)) {
      addIssue(ctx, {
        code: FS.INVALID_PRIMITIVE_EXTENSION,
        path,
        expected: 'array of Element|null',
        got: jsTypeOf(payload),
      });
      return;
    }
    for (let i = 0; i < payload.length; i++) {
      const item = payload[i];
      if (item === null) continue;
      if (typeof item !== 'object' || Array.isArray(item)) {
        addIssue(ctx, {
          code: FS.INVALID_PRIMITIVE_EXTENSION,
          path: [...path, i],
          expected: 'Element object or null',
          got: jsTypeOf(item),
        });
        continue;
      }
      if (deep) {
        await walkObject(ctx, [ELEMENT_SCHEMA], item, [...path, i], false);
      }
    }
    return;
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    addIssue(ctx, {
      code: FS.INVALID_PRIMITIVE_EXTENSION,
      path,
      expected: 'Element object',
      got: jsTypeOf(payload),
    });
    return;
  }
  if (deep) {
    await walkObject(ctx, [ELEMENT_SCHEMA], payload, path, false);
  }
}

// ─── schema-set helpers ───────────────────────────────────────────────────────

function pickType(schemaSet: SchemaNode[]): string | undefined {
  for (const o of schemaSet) {
    if (o.el.type) return o.el.type;
  }
  return undefined;
}

function collectStrings(
  schemaSet: SchemaNode[],
  getValues: (o: SchemaNode) => string[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const value of getValues(o) ?? []) out.add(value);
  }
  return out;
}

function findChildSchemas(schemaSet: SchemaNode[], key: string): SchemaNode[] {
  const out: SchemaNode[] = [];
  for (const o of schemaSet) {
    const child = o.el.elements?.[key];
    if (!child) continue;
    // Skip virtual choice parents (e.g. `deceased`, `value`): they exist in
    // the IR only to organize `value[x]` variants, but the literal key is
    // not a valid FHIR JSON field. Variants like `deceasedBoolean` carry
    // `choiceOf` and are real; the virtual parent has `choices` instead.
    if (Array.isArray(child.choices)) continue;
    out.push({ el: child, source: o.source });
  }
  return out;
}

function resolveElementReference(ctx: Ctx, o: SchemaNode): SchemaNode {
  const ref = (o.el as { elementReference?: string[] }).elementReference;
  if (!ref || ref.length === 0) return o;
  const [schemaUrl, ...segments] = ref;
  if (!schemaUrl) return o;
  const schema = ctx.resolve(schemaUrl);
  if (!schema) return o;
  let cursor: unknown = schema;
  for (const seg of segments) {
    if (
      cursor !== null &&
      typeof cursor === 'object' &&
      seg in (cursor as Record<string, unknown>)
    ) {
      cursor = (cursor as Record<string, unknown>)[seg];
    } else {
      return o;
    }
  }
  if (!cursor || typeof cursor !== 'object') return o;
  return { el: cursor as FHIRSchemaElement, source: o.source };
}

function expandTypeSchemas(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
): SchemaNode[] {
  const out: SchemaNode[] = [...schemaSet];
  for (const o of schemaSet) {
    const type = o.el.type;
    if (!type || isPrimitiveType(type) || PRIMITIVE_TYPES.has(type)) continue;
    // Resolve named complex type into its element-def.
    const sch = ctx.resolve(type);
    if (!sch) {
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        path,
        schema: o.source,
        expected: type,
      });
      continue;
    }
    // Walk the type's chain too.
    const chain: SchemaNode[] = [];
    collectChain(ctx, sch, o.source, chain, new Set());
    out.push(...chain);
  }
  return out;
}

/**
 * Find `value[x]` choice groups across schemaSet. Returns parent-name → list
 * of allowed variant names (intersection — a profile narrows but never widens).
 * Empty intersection still emits a group; a present variant will then fail
 * fs801.
 */
/** Union of variants for one choice parent across schemaSet. */
function collectChoiceVariants(schemaSet: SchemaNode[], parent: string): string[] {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const [n, el] of Object.entries(o.el.elements ?? {})) {
      if (el.choiceOf === parent) out.add(n);
    }
    const pEl = o.el.elements?.[parent];
    if (Array.isArray(pEl?.choices)) {
      for (const v of pEl.choices) out.add(v);
    }
  }
  return [...out];
}

function collectChoiceGroups(schemaSet: SchemaNode[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const o of schemaSet) {
    for (const [name, el] of Object.entries(o.el.elements ?? {})) {
      if (Array.isArray(el.choices)) {
        const cur = out.get(name);
        if (cur === undefined) {
          out.set(name, [...el.choices]);
        } else {
          out.set(
            name,
            cur.filter((v) => (el.choices as string[]).includes(v)),
          );
        }
      }
    }
  }
  return out;
}

function checkChoiceGroups(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  groups: Map<string, string[]>,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  for (const [parent, allowed] of groups) {
    // All known variant names for this parent: anything declared `choiceOf: parent`
    // anywhere, plus the union of all `choices` lists across schemaSet.
    const present = collectChoiceVariants(schemaSet, parent).filter(
      (v) => v in obj || `_${v}` in obj,
    );

    // Variants present but narrowed away by some node's choices list.
    for (const v of present) {
      if (!allowed.includes(v)) {
        addIssue(ctx, {
          code: FS.INVALID_CHOICE_TYPE,
          path: [...path, v],
          expected: allowed,
          got: v,
        });
      }
    }

    // Multiple allowed variants simultaneously present.
    const allowedPresent = present.filter((v) => allowed.includes(v));
    if (allowedPresent.length > 1) {
      addIssue(ctx, {
        code: FS.MULTIPLE_CHOICE_VALUES,
        path,
        expected: parent,
        got: allowedPresent,
      });
    }
  }
}

// ─── slicing ─────────────────────────────────────────────────────────────

// Local copy of the slicing block shape from src/types.ts. We avoid importing
// the broader type to keep this file self-contained against schema-shape drift.
type SliceDef = {
  match?: unknown;
  schema?: FHIRSchemaElement;
  min?: number;
  max?: number;
  /**
   * FHIR `sliceIsConstraining`: when set on a slice in a child profile,
   * signals that it constrains the SAME slice in the parent (i.e. shares
   * the slice name) rather than introducing a new one. Effect at merge
   * time: shallow-merge child fields onto the parent slice instead of
   * replacing the whole def.
   */
  sliceIsConstraining?: boolean;
};
type Slicing = {
  rules?: string;
  ordered?: boolean;
  slices?: Record<string, SliceDef>;
};

/**
 * Merge slicing blocks across schemaSet on the same array element.
 * - `slices`: union (last write wins on same slice name; profile typically
 *   adds new slices on top of the base). When the child slice has
 *   `sliceIsConstraining: true`, shallow-merge its fields onto the
 *   parent's slice instead of replacing — letting the child tighten an
 *   existing slice (e.g. add `max: 0`) while preserving the parent's
 *   match pattern and other fields.
 * - `rules`: take the tightest (closed > openAtEnd > open).
 * - `ordered`: any node claiming `true`.
 * Returns undefined if no node declared slicing.
 */
function mergeSlicing(schemaSet: SchemaNode[]): Slicing | undefined {
  let merged: Slicing | undefined;
  const tightness: Record<string, number> = { open: 0, openAtEnd: 1, closed: 2 };
  for (const o of schemaSet) {
    const s = (o.el as unknown as { slicing?: Slicing }).slicing;
    if (!s) continue;
    if (!merged) merged = { slices: {} };
    const target = merged.slices as Record<string, SliceDef>;
    for (const [name, def] of Object.entries(s.slices ?? {})) {
      const existing = target[name];
      if (existing && def.sliceIsConstraining === true) {
        target[name] = { ...existing, ...def };
      } else {
        target[name] = def;
      }
    }
    if (s.rules !== undefined) {
      if (
        merged.rules === undefined ||
        (tightness[s.rules] ?? 0) > (tightness[merged.rules] ?? 0)
      ) {
        merged.rules = s.rules;
      }
    }
    if (s.ordered === true) merged.ordered = true;
  }
  return merged;
}

/**
 * Return slice names whose `match` pattern is satisfied by the item.
 * The `@default` slice is excluded — it's a fallback, not a match-by-pattern.
 */
function classifyItem(item: unknown, slicing: Slicing): string[] {
  const out: string[] = [];
  for (const [name, def] of Object.entries(slicing.slices ?? {})) {
    if (name === '@default') continue;
    const effective = effectiveMatch(def, name);
    if (effective === undefined) continue;
    if (matchPattern(effective, item)) out.push(name);
  }
  return out;
}

/**
 * The slice's effective discriminator pattern, with two FHIR-extension
 * conventions baked in:
 *
 * 1. If translator left `match: {}` empty because the URL lives in the
 *    slice's element schema, use `{url: schema.url}`.
 * 2. For sub-extensions inside a composite Extension, slice schemas often
 *    have no `url` (it'd be redundant — sub-extension URLs are short
 *    names). In that case, the slice name conventionally equals the
 *    sub-extension's `url` value, so fall back to `{url: <sliceName>}`.
 */
function effectiveMatch(def: SliceDef, sliceName?: string): unknown | undefined {
  if (def.match !== undefined) {
    const isEmptyObj =
      def.match !== null &&
      typeof def.match === 'object' &&
      !Array.isArray(def.match) &&
      Object.keys(def.match as Record<string, unknown>).length === 0;
    if (!isEmptyObj) return def.match;
  }
  const url = (def.schema as { url?: unknown } | undefined)?.url;
  if (typeof url === 'string') return { url };
  if (sliceName) return { url: sliceName };
  return undefined;
}

async function walkArrayItems(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  arr: unknown[],
  path: (string | number)[],
): Promise<void> {
  // Item-level schemaSet: strip `array` and the slicing block (slicing applies
  // at the array level, not per item).
  const itemSchemas = schemaSet.map((o) => ({
    ...o,
    el: stripArrayAndSlicing(o.el),
  }));

  const slicing = mergeSlicing(schemaSet);

  if (!slicing) {
    for (let i = 0; i < arr.length; i++) {
      await walk(ctx, itemSchemas, arr[i], [...path, i]);
    }
    return;
  }

  const counts = new Map<string, number>();
  const sliceOrder = Object.keys(slicing.slices ?? {});
  for (const name of sliceOrder) counts.set(name, 0);
  let maxIdx = -1; // highest slice-declaration index seen so far (for ordered)
  let sawUnmatched = false; // for openAtEnd: matched-after-unmatched → fs904
  const defaultSlice = (slicing.slices as Record<string, SliceDef> | undefined)?.['@default'];

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    const matched = classifyItem(item, slicing);

    if (matched.length > 1) {
      addIssue(ctx, {
        code: FS.SLICE_NOT_MATCHED,
        path: [...path, i],
        expected: 'one matching slice',
        got: matched,
      });
      await walk(ctx, itemSchemas, item, [...path, i]);
      continue;
    }

    if (matched.length === 0) {
      // `@default` slice (if present) is the fallback schema for items
      // that match no other slice. Its presence also suppresses the
      // closed-rule fs901 error.
      if (defaultSlice) {
        counts.set('@default', (counts.get('@default') ?? 0) + 1);
        await walk(ctx, withSliceSchema(itemSchemas, defaultSlice.schema), item, [...path, i]);
        continue;
      }
      if (slicing.rules === 'closed') {
        addIssue(ctx, {
          code: FS.SLICE_NOT_MATCHED,
          path: [...path, i],
          expected: Object.keys(slicing.slices ?? {}),
        });
      }
      // open / openAtEnd without @default: validate against base element only.
      sawUnmatched = true;
      await walk(ctx, itemSchemas, item, [...path, i]);
      continue;
    }

    // Exactly one slice — validate item with the slice schema on top.
    const name = matched[0] as string;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const slice = (slicing.slices as Record<string, SliceDef>)[name];

    // openAtEnd: a matched item appearing AFTER any unmatched one → fs904.
    if (slicing.rules === 'openAtEnd' && sawUnmatched) {
      addIssue(ctx, {
        code: FS.UNMATCHED_NOT_AT_END,
        path: [...path, i],
        expected: 'matched items before unmatched',
      });
    }

    // Ordered slicing (fs903): slice index must be non-decreasing across
    // matched items. Slices A,B,C declared in that order → data may run
    // [A, A, B, C] but not [B, A].
    if (slicing.ordered === true) {
      const idx = sliceOrder.indexOf(name);
      if (idx < maxIdx) {
        addIssue(ctx, {
          code: FS.SLICE_OUT_OF_ORDER,
          path: [...path, i],
          expected: { sliceOrder, after: sliceOrder[maxIdx] },
          got: name,
        });
      } else {
        maxIdx = idx;
      }
    }

    await walk(ctx, withSliceSchema(itemSchemas, slice.schema), item, [...path, i]);
  }

  // Per-slice cardinality
  for (const [name, slice] of Object.entries(slicing.slices ?? {})) {
    const count = counts.get(name) ?? 0;
    if (typeof slice.min === 'number' && count < slice.min) {
      addIssue(ctx, {
        code: FS.SLICE_CARDINALITY,
        path,
        expected: { slice: name, min: slice.min },
        got: count,
      });
    }
    if (typeof slice.max === 'number' && count > slice.max) {
      addIssue(ctx, {
        code: FS.SLICE_CARDINALITY,
        path,
        expected: { slice: name, max: slice.max },
        got: count,
      });
    }
  }
}

function withSliceSchema(
  schemaSet: SchemaNode[],
  schema: FHIRSchemaElement | undefined,
): SchemaNode[] {
  if (!schema) return schemaSet;
  return [
    ...schemaSet,
    {
      el: stripArrayAndSlicing(schema),
      source: undefined,
    },
  ];
}

function stripArrayAndSlicing(el: FHIRSchemaElement): FHIRSchemaElement {
  if (!el.array && !(el as unknown as { slicing?: unknown }).slicing) return el;
  const { array: _a, ...rest } = el;
  delete (rest as { slicing?: unknown }).slicing;
  return rest as FHIRSchemaElement;
}

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── constraints (FHIRPath) ──────────────────────────────────────────────

/**
 * Evaluate `constraint` expressions via the pluggable FHIRPath engine.
 * One issue per failed constraint per node (union semantics — every
 * node's constraints apply).
 */
/**
 * Constraint keys we DO NOT evaluate. These are FHIR baseline rules that
 * encode JSON-shape requirements already enforced syntactically by our
 * validator (e.g. fs202 empty composite). Evaluating them here causes
 * double-firing and depends on model-aware FHIRPath features (`children()`
 * etc.) that our minimal adapter does not provide. See DESIGN §6.1, §14.
 */
const DROPPED_CONSTRAINTS = new Set<string>([
  'ele-1', // "All FHIR elements must have a @value or children"
  'ext-1', // "Must have either extensions or value[x], not both"
]);

// ─── bundle integrity ────────────────────────────────────────────────────

/**
 * Bundle-specific validation that runs once at the Bundle root after
 * structural checks.
 *
 * - `fs1201` BUNDLE_DUPLICATE_ID: two entry resources share the same
 *   `resourceType + id` pair (e.g. `Patient/1` appears twice). Allowed
 *   only if the matching entries have distinct `fullUrl`s pointing at
 *   different absolute resources.
 * - `fs1202` BUNDLE_TYPE_STRUCTURE: Bundle.type=document/message imposes
 *   first-entry rules (Composition for document, MessageHeader for
 *   message). Other types are unconstrained here.
 * - `fs1004` BUNDLE_REFERENCE_AMBIGUOUS: a relative reference
 *   `Type/id` matches multiple entries (by type+id) with different
 *   fullUrls. Java says "Multiple matches in bundle for reference X".
 * - `fs1005` BUNDLE_REFERENCE_FULLURL_MISMATCH: an entry's fullUrl
 *   doesn't align with the referencing form ("Entry N matches the
 *   reference X by type and id but its fullUrl Y does not match the
 *   full target URL Z by Bundle resolution rules").
 */
function checkBundleIntegrity(
  ctx: Ctx,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  const entries = Array.isArray(obj.entry) ? (obj.entry as unknown[]) : [];
  if (entries.length === 0) return;

  // Index entries: collect (idx, fullUrl, resourceType, id) tuples.
  type EntryInfo = { idx: number; fullUrl?: string; resourceType?: string; id?: string };
  const infos: EntryInfo[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === null || typeof e !== 'object' || Array.isArray(e)) continue;
    const ee = e as Record<string, unknown>;
    const fullUrl = typeof ee.fullUrl === 'string' ? ee.fullUrl : undefined;
    const res = ee.resource;
    let resourceType: string | undefined;
    let id: string | undefined;
    if (res && typeof res === 'object' && !Array.isArray(res)) {
      const rr = res as Record<string, unknown>;
      if (typeof rr.resourceType === 'string') resourceType = rr.resourceType;
      if (typeof rr.id === 'string') id = rr.id;
    }
    infos.push({ idx: i, fullUrl, resourceType, id });
  }

  // ─── fs1202 type-structure ─────────────────────────────────────────
  if (obj.type === 'document') {
    const first = infos[0];
    if (first && first.resourceType !== 'Composition') {
      addIssue(ctx, {
        code: FS.BUNDLE_TYPE_STRUCTURE,
        path: [...path, 'entry', 0, 'resource'],
        expected: 'Composition',
        got: first.resourceType ?? '<missing>',
      });
    }
  } else if (obj.type === 'message') {
    const first = infos[0];
    if (first && first.resourceType !== 'MessageHeader') {
      addIssue(ctx, {
        code: FS.BUNDLE_TYPE_STRUCTURE,
        path: [...path, 'entry', 0, 'resource'],
        expected: 'MessageHeader',
        got: first.resourceType ?? '<missing>',
      });
    }
  }

  // ─── fs1201 duplicate ids ──────────────────────────────────────────
  // Group by `resourceType/id`. More than one entry under same key with
  // distinct fullUrls is an error (the same resource can't have two
  // identities in one Bundle).
  const byKey = new Map<string, EntryInfo[]>();
  for (const e of infos) {
    if (!e.resourceType || !e.id) continue;
    const k = `${e.resourceType}/${e.id}`;
    const arr = byKey.get(k);
    if (arr) arr.push(e);
    else byKey.set(k, [e]);
  }
  for (const [key, list] of byKey) {
    if (list.length < 2) continue;
    // If all share the same fullUrl, they're identifying the same logical
    // resource and Java permits the duplicate (rare; usually a bug, but
    // strictly speaking only fullUrl uniqueness is required).
    const urls = new Set(list.map((e) => e.fullUrl ?? '<none>'));
    if (urls.size === 1) continue;
    for (const e of list) {
      addIssue(ctx, {
        code: FS.BUNDLE_DUPLICATE_ID,
        path: [...path, 'entry', e.idx, 'resource', 'id'],
        expected: 'unique resourceType+id per Bundle',
        got: key,
      });
    }
  }

  // ─── fs1004/fs1005 reference resolution ────────────────────────────
  // Build a map: `Type/id` → list of {idx, fullUrl}. Then walk every
  // entry resource and inspect every `reference` string. If the
  // reference is relative `Type/id` and the bundle has multiple matches
  // with distinct fullUrls, emit fs1004. If exactly one match but
  // fullUrl doesn't align with the absolute form of the reference
  // (relative `Patient/1` vs fullUrl `http://x/Patient/1`), Java emits
  // fs1005 only when it could match by type+id but the fullUrls don't
  // line up across multiple candidates — typically the same ambiguity.
  const byTypeId = new Map<string, EntryInfo[]>();
  for (const e of infos) {
    if (!e.resourceType || !e.id) continue;
    const k = `${e.resourceType}/${e.id}`;
    const arr = byTypeId.get(k);
    if (arr) arr.push(e);
    else byTypeId.set(k, [e]);
  }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== 'object') continue;
    const ee = e as Record<string, unknown>;
    if (!ee.resource || typeof ee.resource !== 'object') continue;
    forEachReference(ee.resource, [...path, 'entry', i, 'resource'], (ref, refPath) => {
      if (ref.startsWith('#') || ref.startsWith('urn:')) return;
      const m =
        /^(?:(?:[a-zA-Z][a-zA-Z0-9+.-]*):\/\/[^/]+\/(?:.*\/)?)?([A-Z][A-Za-z]+)\/([A-Za-z0-9\-.]+)(?:\/_history\/.+)?$/.exec(
          ref,
        );
      if (!m) return;
      const key = `${m[1]}/${m[2]}`;
      const candidates = byTypeId.get(key);
      if (!candidates || candidates.length === 0) return;
      if (candidates.length > 1) {
        // WARNING per Java behavior. Same Type/id with different fullUrls
        // is usually a versioning/history case where the referencing
        // system might still pick one validly. Not a hard error.
        addIssue(ctx, {
          code: FS.BUNDLE_REFERENCE_AMBIGUOUS,
          severity: 'warning',
          path: refPath,
          expected: candidates.map((c) => c.fullUrl ?? '<no-fullUrl>'),
          got: ref,
        });
      }
    });
  }
}

/** Recursively visit every string `reference` field in a resource. */
function forEachReference(
  node: unknown,
  path: (string | number)[],
  cb: (ref: string, path: (string | number)[]) => void,
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) forEachReference(node[i], [...path, i], cb);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'reference' && typeof v === 'string') {
      cb(v, [...path, k]);
    } else {
      forEachReference(v, [...path, k], cb);
    }
  }
}

async function checkConstraints(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const engine = ctx.fhirpath;
  if (!engine) return;

  // R5 constraint.suppress: a suppression on any schema-set node silences that key
  // everywhere (so a derived profile can suppress an inherited invariant).
  const suppressed = new Set<string>();
  for (const o of schemaSet) {
    const constraints = (o.el as { constraint?: Record<string, ConstraintDef> }).constraint;
    if (!constraints) continue;
    for (const [key, c] of Object.entries(constraints)) {
      if (c?.suppress) suppressed.add(key);
    }
  }

  for (const o of schemaSet) {
    const constraints = (o.el as { constraint?: Record<string, ConstraintDef> }).constraint;
    if (!constraints) continue;
    for (const [key, c] of Object.entries(constraints)) {
      if (DROPPED_CONSTRAINTS.has(key)) continue;
      if (suppressed.has(key)) continue;
      if (!c?.expression) continue;
      let result: unknown[];
      try {
        // FHIR FHIRPath env vars: %resource (containing resource),
        // %rootResource (outermost — e.g. Bundle for Bundle.entry), %context
        // (current node being validated). Constraints like dom-3 reference
        // %resource explicitly.
        result = await engine.evaluate(c.expression, obj, {
          resource: ctx.resource ?? obj,
          rootResource: ctx.rootResource ?? ctx.resource ?? obj,
          context: obj,
        });
      } catch (e) {
        // The engine could not evaluate the expression. That says nothing about
        // the data, so it is not reported as a violation: surface it as a
        // warning (fs602), once per invariant, and move on.
        const seen = `${key}\u0000${c.expression}`;
        if (ctx.notEvaluated.has(seen)) continue;
        ctx.notEvaluated.add(seen);
        addIssue(ctx, {
          code: FS.INVARIANT_NOT_EVALUATED,
          severity: 'warning',
          path,
          schema: o.source,
          expected: key,
          message: `${key} was not evaluated: ${e instanceof Error ? e.message : String(e)}`,
        });
        continue;
      }
      if (!isFHIRPathTruthy(result)) {
        const sev: IssueSeverity =
          c.severity === 'warning' || c.severity === 'information' ? c.severity : 'error';
        addIssue(ctx, {
          code: FS.INVARIANT_VIOLATED,
          severity: sev,
          path,
          schema: o.source,
          expected: key,
          message: c.human,
        });
      }
    }
  }
}

type ConstraintDef = {
  expression?: string;
  human?: string;
  severity?: string;
  suppress?: boolean;
};

/** FHIRPath truthy: non-empty collection whose first element is not `false`. */
function isFHIRPathTruthy(result: unknown[]): boolean {
  if (!Array.isArray(result) || result.length === 0) return false;
  return result[0] !== false;
}

// ─── references ──────────────────────────────────────────────────────────

/**
 * Syntactic check of `Reference.reference` against the parent element's
 * `refers: [canonical, ...]` constraint. Emits `fs1001` if the resource type
 * parsed from the string is not in the allowed list. Skips fragment (`#x`)
 * and URN references — their target type is opaque without resolution.
 *
 * Deferred follow-up (DESIGN §12): `fs1002` unresolved-reference would
 * require actually fetching the target. Out of scope for the pure validator.
 */
async function checkReferenceTarget(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  const resolver = ctx.opts.referenceResolver;
  const ref = obj.reference;
  if (typeof ref !== 'string') return;

  // fs1001 — target type vs refers[]
  const refers = collectRefers(schemaSet);
  const targetType = parseReferenceType(ref);
  if (refers && targetType) {
    const allowed = refers.map(canonicalTail);
    // `Resource` and `DomainResource` are FHIR meta-types meaning
    // "any resource". When the refers list contains either, accept any
    // concrete resource type — Java behavior, see DESIGN §15.
    if (allowed.includes('Resource') || allowed.includes('DomainResource')) {
      // allow-any; no check
    } else if (!allowed.includes(targetType)) {
      addIssue(ctx, {
        code: FS.INVALID_REFERENCE_TYPE,
        path: [...path, 'reference'],
        expected: allowed,
        got: targetType,
      });
    }
  }

  // fs1002 — resolver-side existence check. Fragment / URN skipped.
  if (resolver && !ref.startsWith('#') && !ref.startsWith('urn:')) {
    const verdict = await resolver.resolve(ref, { from: [...path, 'reference'] });
    if (verdict === 'unresolved') {
      addIssue(ctx, {
        code: FS.UNRESOLVED_REFERENCE,
        severity: 'warning',
        path: [...path, 'reference'],
        got: ref,
      });
    }
  }
}

function collectRefers(schemaSet: SchemaNode[]): string[] | undefined {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const r of o.el.refers ?? []) out.add(r);
  }
  return out.size ? [...out] : undefined;
}

const REF_TYPE_RX = /(?:^|\/)([A-Z][A-Za-z]+)\/[^/]+(?:\/_history\/.+)?$/;

function parseReferenceType(ref: string): string | undefined {
  if (ref.startsWith('#')) return undefined;
  if (ref.startsWith('urn:')) return undefined;
  return REF_TYPE_RX.exec(ref)?.[1];
}

function canonicalTail(canonical: string): string {
  return canonical.split('/').pop() ?? canonical;
}

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── terminology bindings ────────────────────────────────────────────────

async function checkBindings(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): Promise<void> {
  const engine = ctx.opts.terminology;
  if (!engine) return;
  for (const o of schemaSet) {
    const b = (o.el as { binding?: { strength?: string; valueSet?: string } }).binding;
    if (!b?.valueSet || !b.strength) continue;
    if (b.strength === 'example') continue; // examples never validated
    const type = (o.el as { type?: string }).type;
    const raw = await engine.validateCode(b.valueSet, value, {
      type,
      strength: b.strength,
    });
    const result = typeof raw === 'string' ? { verdict: raw } : raw;
    const verdict = result.verdict;

    // Display-name verification (fs504). Fires when the code IS in the
    // value set but the provided Coding.display doesn't match any
    // canonical display in the CodeSystem. Always error severity
    // (matches Java reference validator default).
    if (verdict === 'in' && 'displayMismatch' in result && result.displayMismatch) {
      addIssue(ctx, {
        code: FS.INVALID_DISPLAY,
        severity: 'error',
        path,
        schema: o.source,
        expected: result.displayMismatch.canonical,
        got: result.displayMismatch.provided,
      });
    }

    if (verdict !== 'not-in') continue; // 'in' and 'unknown' don't fire
    if (b.strength === 'required') {
      addIssue(ctx, {
        code: FS.INVALID_CODE_FOR_BINDING,
        severity: 'error',
        path,
        schema: o.source,
        expected: b.valueSet,
        got: value,
      });
    } else if (b.strength === 'extensible') {
      addIssue(ctx, {
        code: FS.CODE_NOT_IN_EXTENSIBLE,
        severity: 'warning',
        path,
        schema: o.source,
        expected: b.valueSet,
        got: value,
      });
    } else if (b.strength === 'preferred') {
      addIssue(ctx, {
        code: FS.CODE_NOT_IN_PREFERRED,
        severity: 'information',
        path,
        schema: o.source,
        expected: b.valueSet,
        got: value,
      });
    }
  }
}

// ─── value constraints: maxLength + numeric minValue[x]/maxValue[x] ────────

// Only the genuinely-numeric value[x] variants (integer64 is a string in FHIR).
const NUMERIC_MIN_KEYS = [
  'minValueInteger',
  'minValueDecimal',
  'minValueUnsignedInt',
  'minValuePositiveInt',
] as const;
const NUMERIC_MAX_KEYS = [
  'maxValueInteger',
  'maxValueDecimal',
  'maxValueUnsignedInt',
  'maxValuePositiveInt',
] as const;

function checkValueConstraints(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const el = o.el as Record<string, unknown>;

    if (
      typeof el.maxLength === 'number' &&
      typeof value === 'string' &&
      value.length > el.maxLength
    ) {
      addIssue(ctx, {
        code: FS.STRING_TOO_LONG,
        path,
        schema: o.source,
        expected: el.maxLength,
        got: value.length,
      });
    }

    if (typeof value !== 'number') continue;
    for (const k of NUMERIC_MIN_KEYS) {
      if (typeof el[k] === 'number' && value < (el[k] as number)) {
        addIssue(ctx, {
          code: FS.VALUE_BELOW_MINIMUM,
          path,
          schema: o.source,
          expected: el[k],
          got: value,
        });
      }
    }
    for (const k of NUMERIC_MAX_KEYS) {
      if (typeof el[k] === 'number' && value > (el[k] as number)) {
        addIssue(ctx, {
          code: FS.VALUE_ABOVE_MAXIMUM,
          path,
          schema: o.source,
          expected: el[k],
          got: value,
        });
      }
    }
  }
}

// ─── fixed[X] strict equality ─────────────────────────────────────────────

function checkFixed(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const f = (o.el as { fixed?: { type: string; value: unknown } }).fixed;
    if (!f) continue;
    if (!deepEqual(f.value, value)) {
      addIssue(ctx, {
        code: FS.FIXED_MISMATCH,
        path,
        schema: o.source,
        expected: f.value,
        got: value,
      });
    }
  }
}

/** Strict structural equality (FHIR `fixed[X]` semantics). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (a !== null && typeof a === 'object' && b !== null && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao);
    const bKeys = Object.keys(bo);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) if (!deepEqual(ao[k], bo[k])) return false;
    return true;
  }
  return false;
}

// ─── pattern ─────────────────────────────────────────────────────────────

function checkPatterns(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const p = o.el.pattern;
    if (!p) continue;
    if (!matchPattern(p.value, value)) {
      addIssue(ctx, {
        code: FS.PATTERN_MISMATCH,
        path,
        schema: o.source,
        expected: p.value,
        got: value,
      });
    }
  }
}

/**
 * Deep-partial match used by `pattern[X]` (and reused for slice classification).
 * - Object: every key in pattern must deep-match in value; extras in value allowed.
 * - Array: every pattern item must be matched by some value item (subset, order-insensitive).
 * - Primitive: strict equality.
 *
 * Cross-cardinality leniency: if pattern is an object/primitive but value is
 * an array, we check whether *any* item in the array matches the pattern.
 * This mirrors FHIRPath's implicit "any item" semantics on array fields and
 * is what slicing discriminators expect (e.g. `coding.code` against a
 * `coding[]` array).
 */
function matchPattern(pattern: unknown, value: unknown): boolean {
  if (Array.isArray(pattern)) {
    if (!Array.isArray(value)) return false;
    return pattern.every((p) => value.some((v) => matchPattern(p, v)));
  }
  // Non-array pattern vs array value → "any item matches"
  if (!Array.isArray(pattern) && Array.isArray(value)) {
    return value.some((v) => matchPattern(pattern, v));
  }
  if (pattern !== null && typeof pattern === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const po = pattern as Record<string, unknown>;
    const vo = value as Record<string, unknown>;
    for (const k of Object.keys(po)) {
      if (!matchPattern(po[k], vo[k])) return false;
    }
    return true;
  }
  return pattern === value;
}

function checkArrayCardinality(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  arr: unknown[],
  path: (string | number)[],
): void {
  // Take the tightest bounds across schemaSet.
  let min = 0;
  let max = Number.POSITIVE_INFINITY;
  for (const o of schemaSet) {
    if (typeof o.el.min === 'number' && o.el.min > min) min = o.el.min;
    if (typeof o.el.max === 'number' && o.el.max < max) max = o.el.max;
  }
  if (arr.length < min) {
    addIssue(ctx, { code: FS.TOO_FEW, path, expected: min, got: arr.length });
  }
  if (arr.length > max) {
    addIssue(ctx, { code: FS.TOO_MANY, path, expected: max, got: arr.length });
  }
}

function jsTypeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
