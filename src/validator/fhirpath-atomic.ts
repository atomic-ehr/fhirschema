// Default FHIRPath engine for invariant evaluation: @atomic-ehr/fhirpath, with
// its type model served from the SAME schema resolver the validator walks with
// (`ValidateContext.resolve`). No package download, no second copy of the model:
// `is(Composition)`, `ofType(canonical)`, `children()` see exactly the schemas
// the validation runs against.
//
// The package is imported lazily, so a caller that passes its own engine (or
// `fhirpath: false`) never loads it.

import type { TypeInfo } from '@atomic-ehr/fhirpath';
import type { FHIRSchema } from '../converter/types.js';
import type { FHIRPathEvaluator, FHIRPathNode } from './index.js';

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
      // The engine asks for the type of an element that has none of its own
      // (`Questionnaire.item.item` is an `elementReference`) with `undefined`.
      if (typeof typeName !== 'string') return undefined;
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

  // The engine's description of the value an invariant runs on. Without it the
  // input is untyped: a date is a string, `start <= end` compares text and
  // `lowBoundary()` answers nothing. Looked up once per place.
  const inputTypes = new Map<string, Promise<TypeInfo | undefined>>();
  const inputTypeOf = (
    node: FHIRPathNode | undefined,
  ): Promise<TypeInfo | undefined> | undefined => {
    if (!node) return undefined;
    const key = `${node.type} ${node.path ?? ''}`;
    let type = inputTypes.get(key);
    if (!type) {
      type = (async (): Promise<TypeInfo | undefined> => {
        try {
          let info: TypeInfo | undefined = await modelProvider.getType(node.type);
          for (const name of node.path ? node.path.split('.') : []) {
            if (!info) break;
            info = await modelProvider.getElementType(info, name);
          }
          // One value is evaluated at a time, whatever the element's cardinality.
          return info ? { ...info, singleton: true } : undefined;
        } catch {
          return undefined;
        }
      })();
      inputTypes.set(key, type);
    }
    return type;
  };

  const evaluateWith = (
    expression: string,
    root: unknown,
    variables: Record<string, unknown> | undefined,
    inputType: TypeInfo | undefined,
  ) =>
    fp.evaluate(expression, { input: root, variables, modelProvider, inputType }) as Promise<
      unknown[]
    >;

  // With a type the engine checks the expression before it runs, and that check is
  // stricter than the published invariants: `practitioner or location` is refused
  // because `location` may repeat, us-core-17 because `select()` may return several
  // numbers. Such an expression is evaluated as it was before the type was passed.
  // Tried anew on every call, so the answer never depends on what was validated before.
  const run = async (
    expression: string,
    root: unknown,
    variables: Record<string, unknown> | undefined,
    node: FHIRPathNode | undefined,
  ): Promise<unknown[]> => {
    const inputType = await inputTypeOf(node);
    if (!inputType) return evaluateWith(expression, root, variables, undefined);
    try {
      return await evaluateWith(expression, root, variables, inputType);
    } catch (typed) {
      if (typed instanceof Error && typed.message.includes(AS_ON_COLLECTION)) throw typed;
      return evaluateWith(expression, root, variables, undefined);
    }
  };

  return {
    async evaluate(expression, root, context, node) {
      const rewritten = legacyAs.get(expression);
      if (rewritten) return run(rewritten, root, context, node);
      try {
        return await run(expression, root, context, node);
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes(AS_ON_COLLECTION)) throw e;
        const legacy = expression.replace(AS_FUNCTION, '$1ofType(');
        if (legacy === expression) throw e;
        const result = await run(legacy, root, context, node);
        legacyAs.set(expression, legacy);
        return result;
      }
    },
  };
}
