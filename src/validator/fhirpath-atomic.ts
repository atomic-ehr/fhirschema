// Default FHIRPath engine for invariant evaluation: @atomic-ehr/fhirpath, with
// its type model served from the SAME schema resolver the validator walks with
// (`ValidateContext.resolve`). No package download, no second copy of the model:
// `is(Composition)`, `ofType(canonical)`, `children()` see exactly the schemas
// the validation runs against.
//
// The package is imported lazily, so a caller that passes its own engine (or
// `fhirpath: false`) never loads it.

import type { FHIRSchema } from '../converter/types.js';
import type { FHIRPathEvaluator } from './index.js';

type Resolve = (ref: string) => FHIRSchema | undefined;

// FHIR R4 invariants were written against FHIRPath STU1, where the FUNCTION form
// `as(T)` filtered a collection (what `ofType(T)` does today). The current spec —
// and this engine — reject `as()` on a collection, which breaks published
// expressions such as dom-3 (`%resource.descendants().as(canonical)`). When the
// engine reports exactly that, the expression is retried with the STU1 reading.
const AS_ON_COLLECTION = 'as() can only be used on single values';
const AS_FUNCTION = /(^|[.(\s])as\(/g;

export async function createAtomicFhirpath(resolve: Resolve): Promise<FHIRPathEvaluator> {
  const fp = await import('@atomic-ehr/fhirpath');

  // The engine prints every `trace()` call to stdout (dom-3 has one) unless told
  // otherwise. A validator must not write to stdout; respect an explicit setting.
  if (typeof process !== 'undefined' && process.env.FHIRPATH_TRACE === undefined) {
    process.env.FHIRPATH_TRACE = 'false';
  }

  // FHIRModelProvider keeps its schema cache private and loads schemas through
  // `getSchema`; overriding that one method is enough to feed it our schemas.
  // biome-ignore lint/suspicious/noExplicitAny: subclassing across the package's node/browser constructors
  const Base = fp.FHIRModelProvider as any;
  class SchemaModelProvider extends Base {
    constructor() {
      // Satisfies both entry points: node takes `packages`, browser `resolve`/`search`.
      super({ packages: [], resolve: async () => null, search: async () => [] });
    }
    async prepare(): Promise<void> {}
    async resolve(): Promise<null> {
      return null;
    }
    async search(): Promise<never[]> {
      return [];
    }
    async getSchema(typeName: string): Promise<FHIRSchema | undefined> {
      const schema = resolve(typeName);
      // biome-ignore lint/suspicious/noExplicitAny: the base class reads this cache synchronously
      if (schema) (this as any).schemaCache?.set(typeName, schema);
      return schema;
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: instance of the dynamically subclassed provider
  const modelProvider: any = new SchemaModelProvider();
  await modelProvider.initialize();

  // Expressions known to need the STU1 `as()` reading — decided once per expression.
  const legacyAs = new Map<string, string>();

  const run = (expression: string, root: unknown, variables?: Record<string, unknown>) =>
    fp.evaluate(expression, { input: root, variables, modelProvider }) as Promise<unknown[]>;

  return {
    async evaluate(expression, root, context) {
      const rewritten = legacyAs.get(expression);
      if (rewritten) return run(rewritten, root, context);
      try {
        return await run(expression, root, context);
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes(AS_ON_COLLECTION)) throw e;
        const legacy = expression.replace(AS_FUNCTION, '$1ofType(');
        if (legacy === expression) throw e;
        const result = await run(legacy, root, context);
        legacyAs.set(expression, legacy);
        return result;
      }
    },
  };
}
