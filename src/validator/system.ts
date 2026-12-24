// The steps of fhirschema for `system()` of @atomic-ehr/core/runtime (DESIGN.md §5.1): an
// application builds one context — one cache, one package manager — and every library adds
// its port to it, in an order the compiler checks.
//
//   const { ctx } = await system()
//     .use(() => ({ cache: createCache() }))
//     .use(() => ({ fcm }))
//     .use(provideSchemas())     // ctx.fhirschema — needs fcm and cache
//     .use(provideTerminology({ servers }))   // ctx.terminology — optional; needs cache
//     .use(provideFhirpath())    // ctx.fhirpath   — needs fhirschema
//     .use(provideValidator())   // ctx.validator  — needs fcm, fhirschema, cache
//     .start();
//   await ctx.validator.validate(resource);
//
// `createContext` builds the same context in one call; these are for an application that
// shares the context with other libraries.

import type {
  Cache,
  Canonicals,
  FHIRPath,
  Provider,
  Schemas,
  Terminology,
  Validator,
} from '@atomic-ehr/core/runtime';
import type { FHIRSchema } from '../converter/types.js';
import { type Context, type CreateContextOptions, schemasOver } from './context.js';
import { createAtomicFhirpath } from './fhirpath-atomic.js';
import {
  resolveDeferred,
  type TerminologyEvaluator,
  type ValidateOptions,
  type ValidationResult,
  validate,
} from './index.js';
import { createTerminology, type TerminologyOptions } from './terminology.js';

/** The schemas of fhirschema, as a port: `resolve(ref)` — a url, `url|version` or a type name. */
export type SchemasPort = Schemas<FHIRSchema>;

/**
 * `ctx.fhirschema`: the definitions of `ctx.fcm` translated into schemas and kept in
 * `ctx.cache` (as `createContext` does it). `fileCache` and `translations` are the options of
 * `createContext` of the same names.
 */
export function provideSchemas(
  options?: Pick<CreateContextOptions, 'fileCache' | 'translations'>,
): Provider<{ fcm: Canonicals; cache: Cache }, { fhirschema: SchemasPort }> {
  return (ctx) => ({
    fhirschema: schemasOver({
      fcm: ctx.fcm,
      cache: ctx.cache,
      fileCache: options?.fileCache,
      translations: options?.translations,
    }),
  });
}

/**
 * `ctx.fhirpath`: the default engine (@atomic-ehr/fhirpath), built once. Its type model is
 * the schemas of `ctx.fhirschema` — it installs no packages and translates nothing — and is
 * built again when `ctx.fcm.revision()` moves. A call may bring the schemas of its run
 * (`call.schemas`, as `validate` does): then those answer, not what the engine learned.
 * `onTrace` and `resolveReference` are the options of `createContext` of the same names.
 */
export function provideFhirpath(
  options?: Pick<CreateContextOptions, 'onTrace' | 'resolveReference'>,
): Provider<{ fhirschema: Schemas; fcm?: Canonicals }, { fhirpath: FHIRPath }> {
  return async (ctx) => {
    const fcm = ctx.fcm;
    const revision = fcm?.revision;
    return {
      fhirpath: await createAtomicFhirpath((ref) => ctx.fhirschema.resolve(ref) as never, {
        ...(options?.resolveReference ? { resolveReference: options.resolveReference } : {}),
        ...(options?.onTrace ? { onTrace: options.onTrace } : {}),
        ...(revision ? { revision: () => revision.call(fcm) } : {}),
      }),
    };
  };
}

/**
 * `ctx.terminology`: `createTerminology` over the cache of the context — the answers it keeps
 * in memory are in `ctx.cache` (`fhirschema.terminology`), with everything else that can be
 * asked again. The options are those of `createTerminology`, without `cache`.
 */
export function provideTerminology(
  options: Omit<TerminologyOptions, 'cache'>,
): Provider<{ cache: Cache }, { terminology: TerminologyEvaluator }> {
  // `cache` is the one of the context: an option of that name would be dropped without a word.
  if ((options as { cache?: unknown } | undefined)?.cache !== undefined) {
    throw new Error(
      'fhirschema: provideTerminology keeps its answers in the cache of the context (ctx.cache) and takes no cache of its own; an engine that keeps nothing is createTerminology({ cache: false })',
    );
  }
  return (ctx) => ({ terminology: createTerminology({ ...options, cache: ctx.cache }) });
}

/** What the validator of a system answers: the outcome every caller reads, and what fhirschema adds. */
export interface ValidatorPort extends Validator {
  validate(resource: unknown, options?: ValidateOptions): Promise<ValidationResult>;
}

/**
 * `ctx.validator`: `validate` and `resolveDeferred` in one call. A check whose engine is not
 * in the system (no `terminology`, no `referenceResolver`) stays in `deferred`; with them the
 * answer is final. It
 * reads the ports given before it: `fcm`, `fhirschema`, `cache`, and when they are there
 * `fhirpath` (without one the default engine is built for each validation) and
 * `terminology`. So it is the last step: an engine or a terminology given after it, it does
 * not see — and the compiler cannot say so, both are optional for it.
 * `onTrace` is the sink of the engine the validator builds itself: with an engine in the
 * context it is an error — give it to `provideFhirpath`.
 * The rest is what only the validator asks of the application — the options of
 * `createContext` of the same names; `fhirpath: false` — invariants are not evaluated.
 */
export function provideValidator(
  options?: Pick<
    CreateContextOptions,
    'settings' | 'referenceResolver' | 'resolveReference' | 'onTrace'
  > & { fhirpath?: false },
): Provider<
  {
    fcm: Canonicals;
    fhirschema: SchemasPort;
    cache: Cache;
    fhirpath?: FHIRPath;
    terminology?: Terminology;
  },
  { validator: ValidatorPort }
> {
  return (ctx) => {
    const own: Context = { fcm: ctx.fcm, fhirschema: ctx.fhirschema, cache: ctx.cache };
    if (options?.fhirpath === false) own.fhirpath = false;
    else if (ctx.fhirpath) {
      // The sink of `trace()` belongs to who builds the engine: an engine of the context
      // was built without this one, and would drop the calls without a word.
      if (options?.onTrace) {
        throw new Error(
          'fhirschema: provideValidator({ onTrace }) is the sink of the engine the validator builds itself; the context has an engine (ctx.fhirpath) — give onTrace to the step that builds it (provideFhirpath({ onTrace }))',
        );
      }
      own.fhirpath = ctx.fhirpath;
    }
    if (ctx.terminology) own.terminology = ctx.terminology;
    if (options?.referenceResolver) own.referenceResolver = options.referenceResolver;
    if (options?.resolveReference) own.resolveReference = options.resolveReference;
    if (options?.onTrace) own.onTrace = options.onTrace;
    if (options?.settings) own.settings = options.settings;
    return {
      validator: {
        validate: async (resource, validateOptions) =>
          resolveDeferred(own, await validate(own, resource, validateOptions)),
      },
    };
  };
}
