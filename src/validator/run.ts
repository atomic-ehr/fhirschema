// Validate() and resolveDeferred(): a validation from its options to its result.

import type { FHIRPathCall } from '@atomic-ehr/core/runtime';
import { defined } from '../converter/defined.js';
import type { FHIRSchema } from '../converter/types.js';
import type { NotChecked } from './config.js';
import { checkReplacementsFor, compileConfig } from './config.js';
import type { Context } from './context.js';
import type { Deferred, DeferredEngines } from './deferred.js';
import { settle } from './deferred.js';
import { FS } from './errors.js';
import { resourceTypeOf } from './handlers.js';
import { TYPE_AND_ID } from './primitives.js';
import { collectSchemaSet, versionAware } from './profiles.js';
import { walkResource } from './resource.js';
import type { DefinitionResolver, SchemaLookup } from './source.js';
import { packageRefOf, questionOf, refOfQuestion } from './source.js';
import type { Ctx } from './state.js';
import { attachSchemaPaths, derivedOf, resourceState } from './state.js';
import type {
  FHIRPathEvaluator,
  ResolveReference,
  ValidateOptions,
  ValidationIssue,
  ValidationResult,
} from './types.js';

// ─── entry point ───────────────────────────────────────────────────────────

export async function validate(
  ctx: Context,
  data: unknown,
  options?: ValidateOptions,
): Promise<ValidationResult> {
  refuseRemovedOptions(options);
  return validateOnce(ctx, data, options);
}

// The resolve of one validation: every definition is asked of `ctx.fhirschema` where the walk
// needs it, and the answer is kept for the rest of the call under the exact question — the
// reference as written, in the package it is written in (DESIGN.md §11.2). A question in
// flight is shared. Nothing outlives the call: the cache of `ctx.fhirschema` does that.
//
// One definition is one object for the whole call: the walk joins what it reaches by more
// than one route by identity (a base met through two profiles is one node). Two questions
// may be answered with two objects for one definition — the cache of the context evicted
// its translation between them, or the source answers with copies — so the answers of the
// call are joined here by the definition they are: package, url, version.
function callResolve(user: DefinitionResolver): SchemaLookup {
  const answers = new Map<string, Promise<FHIRSchema | undefined>>();
  const definitions = new Map<string, FHIRSchema>();
  const one = (schema: FHIRSchema | undefined): FHIRSchema | undefined => {
    if (!schema || typeof schema.url !== 'string') return schema;
    const id = JSON.stringify([
      schema.package_name ?? null,
      schema.package_version ?? null,
      schema.url,
      schema.version ?? null,
    ]);
    const known = definitions.get(id);
    if (known) return known;
    definitions.set(id, schema);
    return schema;
  };
  return (ref, from) => {
    if (typeof ref !== 'string') return Promise.resolve(undefined);
    const within = packageRefOf(from);
    // One question per url, version and package: `Patient` and the core url of Patient are
    // the same question.
    const { url, version } = refOfQuestion(ref);
    const key = JSON.stringify([
      url,
      version ?? null,
      within?.name ?? null,
      within?.version ?? null,
    ]);
    let answer = answers.get(key);
    if (!answer) {
      answer = user(url, defined({ version, sourceContext: within && { package: within } })).then(
        one,
      );
      answers.set(key, answer);
    }
    return answer;
  };
}

async function validateOnce(
  ctx: Context,
  data: unknown,
  options: ValidateOptions | undefined,
): Promise<ValidationResult> {
  // Build the per-call session from the system context + options. The addresses of `skip`
  // and `severity` are checked here, through `resolve`; the addresses of `replace` when the
  // schema they name is answered (a replacement for US Core 3.1.0 does not make the
  // package manager install US Core 3.1.0).
  // Called as a method of the port: a `fhirschema` given by an application may be an object
  // that reads `this`.
  const asked = callResolve((url, asked) => ctx.fhirschema.resolve(url, asked));
  const config = await compileConfig(ctx.settings, (ref) => asked(ref));
  // The first error of `resolve` (or of a wrong `replace` entry met on an answer) is the
  // error of the validation — also when it is raised inside the FHIRPath engine, which
  // reports what fails in an expression as fs602 and goes on.
  let failure: { error: unknown } | undefined;
  // A schema is marked when its check has passed, not before: one that failed is not "done".
  const replacementsChecked = new WeakSet<object>();
  const answered: SchemaLookup = async (ref, from) => {
    try {
      const schema = await asked(ref, from);
      if (schema && !replacementsChecked.has(schema)) {
        await checkReplacementsFor(config, schema);
        replacementsChecked.add(schema);
      }
      return schema;
    } catch (error) {
      failure ??= { error };
      throw error;
    }
  };
  const resolve = answered;
  const session: Ctx = {
    resolve: versionAware(resolve, config.versions),
    asWritten: resolve,
    settings: ctx.settings ?? {},
    config,
    opts: options ?? {},
    fhirpath: undefined,
    notEvaluated: new Set(),
    targetsNotResolved: new Set(),
    elementProfilesNotResolved: new Set(),
    notChecked: new Map(),
    replaced: new Map(),
    deferred: [],
    bundleTargets: { root: data },
    bundles: [],
    bundlesOf: new WeakMap(),
    conformance: new WeakMap(),
    own: resourceState(),
    refsOf: new WeakMap(),
    issues: [],
    resource: data,
    rootResource: data,
    currentResourceType: resourceTypeOf(data),
    now: (options?.now ?? new Date()).getTime(),
    nodesOf: new WeakMap(),
    shadowOf: new WeakMap(),
    narratives: new Map(),
    ruleNodes: new WeakMap(),
    bundleIndexes: new WeakMap(),
    carriedIndexes: new WeakMap(),
    resolveIndexes: new WeakMap(),
    linkTargets: new WeakMap(),
    slicesWithoutUrl: new WeakMap(),
    derived: await derivedOf(ctx),
  };
  if (!Number.isFinite(session.now))
    throw new Error('fhirschema validator: options.now is not a date');
  session.fhirpath = await fhirpathFor(resolve, ctx, session);

  try {
    await runValidation(session, options?.profiles ?? [], data);
  } catch (error) {
    throw failure ? failure.error : error;
  }
  if (failure) throw failure.error;
  const deferred = session.deferred;

  // Normalize severity: default 'error' if not set by emit site.
  for (const i of session.issues) {
    if (i.severity === undefined) i.severity = 'error';
  }

  const result: ValidationResult = {
    valid: session.issues.every((i) => i.severity !== 'error'),
    issues: session.issues,
  };
  if (session.notChecked.size > 0) result.notChecked = [...session.notChecked.values()];
  if (session.replaced.size > 0) result.replaced = [...session.replaced.values()];
  if (deferred.length > 0) result.deferred = deferred;
  return result;
}

// `validate` asks no engine: what needs a terminology service or a store of resources is
// returned in `result.deferred` and answered by `resolveDeferred`. The options that used
// to take the engines are refused, not ignored — ignored, the bindings of a caller who
// still passes them would silently stop being checked.
// The engines live in the context now: an option that used to carry one is refused, not
// ignored — ignored, a caller who still passes it would silently lose the check.
// Options `validate` took once, and the option of `createContext` that takes each now.
const MOVED_TO_CONTEXT: Readonly<Record<string, string>> = {
  terminology: 'terminology',
  referenceResolver: 'references',
  fhirpath: 'fhirpath',
  resolveReference: 'resolveReference',
};

function refuseRemovedOptions(options: ValidateOptions | undefined): void {
  for (const [name, now] of Object.entries(MOVED_TO_CONTEXT)) {
    if (options && (options as Record<string, unknown>)[name] !== undefined) {
      throw new Error(
        `fhirschema validator: options.${name} was removed — give it to createContext({ ${now} })`,
      );
    }
  }
}

// `skip` and `severity` were applied when the check was collected; what is left of
// `addIssue` is why the rule applied here.
function withSchemaPaths(issue: ValidationIssue, item: Deferred): ValidationIssue {
  if (item.schemaPaths) {
    issue.schemaPaths = item.schemaPaths.map((path) => path.map((step) => ({ ...step })));
    if (item.schemaPathsOmitted !== undefined) issue.schemaPathsOmitted = item.schemaPathsOmitted;
  }
  return issue;
}

// A check is answered later, maybe by another process, from the result alone: why its
// rule applied is written on it when it is collected.
export function defer(ctx: Ctx, item: Deferred): void {
  const nodes = ctx.ruleNodes.get(item.rule);
  if (nodes) attachSchemaPaths(item, nodes);
  ctx.deferred.push(item);
}

/**
 * Answers the deferred checks of a result — or of many results at once — with the
 * engines of the context (`ctx.terminology`, `ctx.references`), and returns the result(s) with the findings added: `issues` grows,
 * `deferred` keeps only the checks no engine was given for, `valid` is counted again.
 * The input is not changed.
 *
 * With many results every distinct question is still asked once, and an engine that
 * takes a batch (`validateCodes`, `resolveMany`) is called once for all of them (the
 * codings that waited for a binding are a second call, DESIGN.md §5.21): validate
 * a thousand resources first, then ask the terminology server and the database once.
 */
export async function resolveDeferred(
  ctx: Context,
  result: ValidationResult,
): Promise<ValidationResult>;

export async function resolveDeferred(
  ctx: Context,
  results: ValidationResult[],
): Promise<ValidationResult[]>;

export async function resolveDeferred(
  ctx: Context,
  input: ValidationResult | ValidationResult[],
): Promise<ValidationResult | ValidationResult[]> {
  const engines: DeferredEngines = {
    terminology: ctx.terminology,
    references: ctx.references,
    resolve: (url, asked) => ctx.fhirschema.resolve(url, asked),
  };
  const results = Array.isArray(input) ? input : [input];
  // One check may be in several results (the same result given twice): each owner gets
  // what the check found.
  const owners = new Map<Deferred, number[]>();
  results.forEach((result, i) => {
    for (const item of result.deferred ?? []) {
      const list = owners.get(item);
      if (!list) owners.set(item, [i]);
      else if (!list.includes(i)) list.push(i);
    }
  });
  const ownersOf = (item: Deferred) => owners.get(item) ?? [];
  const { found, left, unanswered } = await settle([...owners.keys()], engines, ownersOf);
  const out = results.map((result): ValidationResult => {
    const { deferred: _deferred, ...rest } = result;
    return { ...rest, issues: [...result.issues] };
  });
  // One finding per value: a coding two bindings judge (a profile and its base) gets one
  // wrong display, not two — as the Java validator reports it.
  const seen = out.map(() => new Set<string>());
  for (const { item, issues } of found) {
    for (const at of ownersOf(item)) {
      const target = out[at] as ValidationResult;
      for (const issue of issues) {
        if (issue.code === FS.INVALID_DISPLAY) {
          const key = issue.path.join('\u0001');
          if (seen[at]?.has(key)) continue;
          seen[at]?.add(key);
        }
        target.issues.push(withSchemaPaths(issue, item));
      }
    }
  }
  for (const item of left) {
    for (const at of ownersOf(item)) {
      const target = out[at] as ValidationResult;
      if (target.deferred) target.deferred.push(item);
      else target.deferred = [item];
    }
  }
  // Asked, and the engine could not tell: not checked, and why — never a silent pass.
  for (const { item, reason } of unanswered) {
    for (const at of ownersOf(item)) notCheckedAt(out[at] as ValidationResult, item, reason);
  }
  for (const result of out) result.valid = result.issues.every((i) => i.severity !== 'error');
  return Array.isArray(input) ? out : (out[0] as ValidationResult);
}

// A check asked and not answered: not checked, and why — the same rule and reason once,
// with a count.
function notCheckedAt(target: ValidationResult, item: Deferred, reason: string): void {
  const list = target.notChecked ? [...target.notChecked] : [];
  const same = list.findIndex(
    (n) =>
      n.rule === item.rule.rule &&
      n.schema === item.rule.schema &&
      n.path === item.rule.path &&
      n.key === item.rule.key &&
      n.reason === reason,
  );
  if (same >= 0) {
    const n = list[same] as NotChecked;
    list[same] = { ...n, count: n.count + 1 };
  } else list.push({ ...item.rule, count: 1, reason });
  target.notChecked = list;
}

// The default engine is built for each validation and kept nowhere: its type model asks the
// resolve of this validation, so a failure of that resolve is the failure of this validation
// and of no other. Building one costs about 15 µs (the package is imported once).
async function fhirpathFor(
  resolve: SchemaLookup,
  ctx: Context,
  session: Pick<Ctx, 'bundlesOf' | 'resolveIndexes'>,
): Promise<FHIRPathEvaluator | undefined> {
  if (ctx.fhirpath === false) return undefined;
  const resolveReference = resolveWithin(session, ctx.resolveReference);
  // An engine of the context is built once and serves every validation: what belongs to
  // this one — the Bundles `resolve()` looks in, the lookup that notes the first error of
  // this validation — is given to it with each call.
  if (ctx.fhirpath) {
    const given = ctx.fhirpath;
    const call: FHIRPathCall = {
      resolveReference,
      schemas: {
        resolve: (ref, asked) => {
          const { url, options } = questionOf(ref, asked);
          const within = options?.sourceContext?.package;
          return resolve(
            options?.version ? `${url}|${options.version}` : url,
            within
              ? ({ package_name: within.name, package_version: within.version } as FHIRSchema)
              : undefined,
          );
        },
      },
    };
    return {
      evaluate: (expression, root, variables, node) =>
        given.evaluate(expression, root, variables, node, call),
    };
  }
  const { createAtomicFhirpath } = await import('./fhirpath-atomic.js');
  return createAtomicFhirpath(resolve, { resolveReference, onTrace: ctx.onTrace });
}

// What `resolve()` of an invariant finds beyond the resource itself. The engine looks in
// `%rootResource` — its `contained`, its entries when it is a Bundle — and asks this for
// the rest. An entry of a Bundle is its own `%rootResource`, so the Bundles around it are
// searched here, the nearest first; then the caller's `resolveReference`.
function resolveWithin(
  session: Pick<Ctx, 'bundlesOf' | 'resolveIndexes'>,
  external: ResolveReference | undefined,
): ResolveReference {
  const around = (resource: unknown): object[] | undefined =>
    resource !== null && typeof resource === 'object' ? session.bundlesOf.get(resource) : undefined;
  return (request) => {
    if (typeof request.reference === 'string') {
      for (const bundle of around(request.rootResource) ?? around(request.resource) ?? []) {
        const found = entryForResolve(session.resolveIndexes, bundle, request.reference);
        if (found) return found;
      }
    }
    return external?.(request);
  };
}

// The entry `resolve()` means, read the way the engine reads its own Bundle: the one
// entry with that `fullUrl`, else the one resource of that type and id — whatever the
// base of its `fullUrl`. (A reference VALIDATED against a list of targets is stricter:
// `bundleEntry`, §5.10. The Java validator has the same two readings.)
export type ResolveIndex = {
  byFullUrl: Map<string, object | null>;
  byTypeId: Map<string, object | null>;
};

function entryForResolve(
  resolveIndexes: WeakMap<object, ResolveIndex>,
  bundle: object,
  reference: string,
): object | undefined {
  let index = resolveIndexes.get(bundle);
  if (!index) {
    index = { byFullUrl: new Map(), byTypeId: new Map() };
    resolveIndexes.set(bundle, index);
    // Two entries under one key: the key means neither.
    const put = (map: Map<string, object | null>, key: string, resource: object) =>
      map.set(key, map.has(key) ? null : resource);
    const entries = (bundle as { entry?: unknown }).entry;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const resource = entry !== null && typeof entry === 'object' ? entry.resource : undefined;
      if (resource === null || typeof resource !== 'object' || Array.isArray(resource)) continue;
      if (typeof entry.fullUrl === 'string') put(index.byFullUrl, entry.fullUrl, resource);
      if (typeof resource.resourceType === 'string' && typeof resource.id === 'string') {
        put(index.byTypeId, `${resource.resourceType}/${resource.id}`, resource);
      }
    }
  }
  const byFullUrl = index.byFullUrl.get(reference);
  if (byFullUrl) return byFullUrl;
  return TYPE_AND_ID.test(reference) ? (index.byTypeId.get(reference) ?? undefined) : undefined;
}

// Collect the SchemaSet and walk, into the given session. Reused for inner
// resources (Bundle.entry, contained) with a child session.
async function runValidation(ctx: Ctx, profiles: string[], data: unknown): Promise<void> {
  const schemaSet = await collectSchemaSet(ctx, profiles, data);
  if (schemaSet.length > 0) {
    await walkResource(ctx, schemaSet, data);
  }
}
