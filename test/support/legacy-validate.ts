// TRANSITIONAL (FHIR-98, step A): the tests still give schemas directly, in the form
// validate() had before the context. This file maps that form onto the new API so the
// whole suite can show the change of API changes no behaviour. Step B replaces every use
// with StructureDefinitions in a package manager in memory, and this file is deleted.

import type { FHIRSchema } from '../../src/converter/types.js';
import type {
  Context,
  FHIRPathEvaluator,
  ResolveReference,
  ValidateSettings,
  ValidationResult,
} from '../../src/validator/index.js';
import {
  resolveDeferred as resolveDeferredNew,
  validate as validateNew,
} from '../../src/validator/index.js';
import type { DeferredEngines } from '../../src/validator/deferred.js';
import {
  type DefinitionResolver,
  firstOf,
  fromSchemas,
  type PackageManager,
} from '../../src/validator/source.js';

export { firstOf, fromSchemas };
export type { DefinitionResolver };

/** The old context: one function and the settings. */
export interface ValidateContext {
  resolve: DefinitionResolver;
  settings?: ValidateSettings;
}

export type InputSchema = FHIRSchema & { additionalProfiles?: string[] };

export interface ValidateOptions {
  strict?: boolean;
  fhirpath?: FHIRPathEvaluator | false;
  now?: Date;
  resolveReference?: ResolveReference;
}

// No package manager behind the old form: every question is answered by `resolve`.
const NO_PACKAGE_MANAGER: PackageManager = {
  resolveEntry: async (url) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
  resolve: async (url) => {
    throw Object.assign(new Error(`Cannot resolve canonical URL: ${url}`), { code: 'NOT_FOUND' });
  },
};

const contexts = new WeakMap<ValidateContext, Map<string, Context>>();

function contextOf(old: ValidateContext, extra: Partial<Context>, key: string): Context {
  let byOptions = contexts.get(old);
  if (!byOptions) {
    byOptions = new Map();
    contexts.set(old, byOptions);
  }
  let ctx = byOptions.get(key);
  if (!ctx) {
    ctx = {
      fcm: NO_PACKAGE_MANAGER,
      fhirschema: { resolve: old.resolve },
      ...(old.settings ? { settings: old.settings } : {}),
      ...extra,
    };
    if (key !== '') byOptions.set(key, ctx);
  }
  return ctx;
}

const engineIds = new WeakMap<object, number>();
let nextEngine = 1;
const idOf = (o: object | undefined) => {
  if (!o) return 0;
  let id = engineIds.get(o);
  if (!id) {
    id = nextEngine++;
    engineIds.set(o, id);
  }
  return id;
};

let synthetic = 0;

/** validate(ctx, schemas, data, options) as before the context. */
export async function validate(
  old: ValidateContext,
  schemas: InputSchema[],
  data: unknown,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  const { fhirpath, resolveReference, strict, now, ...unknown } = options;
  // Arguments the old API refused are passed through, so their errors stay.
  const rest = unknown as Record<string, unknown>;
  const extra: Partial<Context> = {
    ...(fhirpath !== undefined ? { fhirpath } : {}),
    ...(resolveReference ? { resolveReference } : {}),
  };
  const key = `${fhirpath === false ? 'f' : idOf(fhirpath || undefined)}:${idOf(resolveReference)}`;
  // The schemas given as arguments become profiles: answered first, then the old resolve.
  const given = new Map<string, FHIRSchema>();
  const profiles: string[] = [];
  for (const s of schemas) {
    if (s === null || typeof s !== 'object') {
      profiles.push(s as unknown as string);
      continue;
    }
    const url = s.url ?? `urn:legacy-argument:${++synthetic}`;
    const schema = s.url ? s : { ...s, url };
    given.set(url, schema);
    if (schema.version) given.set(`${url}|${schema.version}`, schema);
    profiles.push(url);
    for (const p of s.additionalProfiles ?? []) profiles.push(p);
  }
  const base = contextOf(old, extra, key);
  const ctx: Context =
    given.size > 0
      ? {
          ...base,
          fhirschema: { resolve: firstOf(fromSchemas(given), old.resolve) },
        }
      : base;
  return validateNew(ctx, data, {
    ...(profiles.length > 0 ? { profiles } : {}),
    ...(strict !== undefined ? { strict } : {}),
    ...(now ? { now } : {}),
    ...rest,
  });
}

export async function resolveDeferred(
  result: ValidationResult,
  engines: DeferredEngines,
): Promise<ValidationResult>;
export async function resolveDeferred(
  results: ValidationResult[],
  engines: DeferredEngines,
): Promise<ValidationResult[]>;
export async function resolveDeferred(
  input: ValidationResult | ValidationResult[],
  engines: DeferredEngines,
): Promise<ValidationResult | ValidationResult[]> {
  const ctx: Context = {
    fcm: NO_PACKAGE_MANAGER,
    fhirschema: { resolve: engines.resolve ?? (async () => undefined) },
    ...(engines.terminology ? { terminology: engines.terminology } : {}),
    ...(engines.referenceResolver ? { referenceResolver: engines.referenceResolver } : {}),
  };
  return Array.isArray(input) ? resolveDeferredNew(ctx, input) : resolveDeferredNew(ctx, input);
}
