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
import type { FHIRPathEvaluator, FHIRPathNode, FHIRPathTrace, ResolveReference } from './index.js';
import type { SchemaLookup } from './source.js';

/** The default engine, and the same engine with another source of referenced resources. */
export interface AtomicFhirpath extends FHIRPathEvaluator {
  /**
   * The same engine — one type model, one set of input types — whose `resolve()` asks
   * `resolveReference` for a target it does not find in the resource itself.
   */
  withReferences(resolveReference: ResolveReference | undefined): FHIRPathEvaluator;
}

export async function createAtomicFhirpath(
  resolve: SchemaLookup,
  options?: { resolveReference?: ResolveReference; onTrace?: FHIRPathTrace },
): Promise<AtomicFhirpath> {
  const fp = await import('@atomic-ehr/fhirpath');

  // The engine prints every `trace()` call to stdout (dom-3 has one) unless it is given
  // somewhere else to send them. A validator must not write to stdout, so the calls go to
  // the sink the caller gave, and nowhere without one. Nothing of the process decides it:
  // the engine is always given a sink, so its own reading of FHIRPATH_TRACE is not reached.
  const onTrace: FHIRPathTrace = options?.onTrace ?? (() => {});

  // FHIRModelProvider loads schemas through `getSchema`; overriding that one method is
  // enough to feed it ours.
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
      return resolve(typeName);
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: instance of the dynamically subclassed provider
  const modelProvider: any = new SchemaModelProvider();
  await modelProvider.initialize();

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
      // The type of ONE value: an invariant is evaluated on one at a time, whatever the
      // cardinality of the element. A type the model does not know is undefined; a failure
      // of the model is an error of the evaluation (fs602), and is not kept.
      type = modelProvider.getNodeType(node.type, node.path) as Promise<TypeInfo | undefined>;
      inputTypes.set(key, type);
      type.catch(() => inputTypes.delete(key));
    }
    return type;
  };

  // `resolve()` finds a contained resource and an entry of the Bundle by itself; any
  // other target it asks the host for. Without a host it answers nothing.
  const engineWith = (resolveReference: ResolveReference | undefined): FHIRPathEvaluator => {
    const run = async (
      expression: string,
      root: unknown,
      variables: Record<string, unknown> | undefined,
      node: FHIRPathNode | undefined,
    ): Promise<unknown[]> =>
      fp.evaluate(expression, {
        input: root,
        variables,
        modelProvider,
        inputType: await inputTypeOf(node),
        onTrace,
        resolveReference,
      }) as Promise<unknown[]>;

    return {
      // An expression is evaluated as written, once. An engine error (R4 invariants written
      // for FHIRPath STU1, where `as(T)` on a collection filtered) is reported by the
      // validator as fs602 — it is not retried with a rewritten expression.
      evaluate: (expression, root, context, node) => run(expression, root, context, node),
    };
  };

  return { ...engineWith(options?.resolveReference), withReferences: engineWith };
}
