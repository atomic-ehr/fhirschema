// Checked by the compiler, never run (`bun run typecheck`, tsconfig.types.json): the order of
// the steps of a system is a matter of types — a step that needs a port not given yet does
// not compile — and what the system builds is the context fhirschema takes.

import { createCanonicalManager, createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import {
  type Context,
  createCache,
  createContext,
  provideFhirpath,
  provideSchemas,
  provideValidator,
  system,
  validate,
} from '../../src/index';

const cache = () => ({ cache: createCache() });
const memory = () => ({ fcm: createMemoryManager([]) });
// The package manager of fcm — in memory or over packages on disk — is the `fcm` of a step.
const onDisk = () => ({ fcm: createCanonicalManager({ packages: [], workingDir: 'tmp/none' }) });

export async function inOrder(): Promise<void> {
  const { ctx } = await system()
    .use(cache)
    .use(onDisk)
    .use(provideSchemas())
    .use(provideFhirpath())
    .use(provideValidator())
    .start();
  // What the system built is a context of fhirschema: its functions take it as it is.
  const own: Context = ctx;
  await validate(own, {});
  await validate(ctx, {});
  // And the ports are the ports `createContext` builds.
  const made = createContext({ fcm: ctx.fcm, cache: ctx.cache, fhirpath: ctx.fhirpath });
  await made.fhirschema.resolve('Patient');
  const outcome = await ctx.validator.validate({});
  const valid: boolean = outcome.valid;
  void valid;
}

export function outOfOrder(): void {
  // @ts-expect-error the schemas need a package manager: fcm is not given yet
  system().use(cache).use(provideSchemas());
  // @ts-expect-error the schemas need a cache
  system().use(memory).use(provideSchemas());
  // @ts-expect-error the engine needs the schemas
  system().use(cache).use(memory).use(provideFhirpath());
  // @ts-expect-error the validator needs the schemas
  system().use(cache).use(memory).use(provideValidator());
  // The engine is optional for the validator: without one it builds the default.
  system().use(cache).use(memory).use(provideSchemas()).use(provideValidator());
}
