// Default FHIRPath engine for invariant evaluation: @atomic-ehr/fhirpath, with its type
// model served from the SAME schema lookup the validation walks with — given to the engine
// as its `schemas` source. No package download, no second copy of the model, nothing
// translated by the engine: `is(Composition)`, `ofType(canonical)`, `children()` see exactly
// the schemas the validation runs against.
//
// The package is imported lazily, so a caller that passes its own engine (or
// `fhirpath: false`) never loads it.

import type { SchemaSource, TypeInfo } from '@atomic-ehr/fhirpath';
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

  // `trace()` of an invariant (dom-3 has one) goes to the sink the caller gave, and nowhere
  // without one: a validator does not write to stdout, and nothing of the process decides it.
  const onTrace: FHIRPathTrace = options?.onTrace ?? (() => {});

  // The type model of the engine is the schemas of this validation: the engine asks for a
  // reference as a schema writes it (a name, a url, `url|version`) and gets the schema the
  // walk gets. It translates nothing and has no package manager of its own. `undefined` is
  // "no such type"; an error of the lookup leaves `evaluate` as it is.
  const schemas: SchemaSource = {
    resolve: (ref) => resolve(ref) as ReturnType<SchemaSource['resolve']>,
  };
  const modelProvider = new fp.FHIRModelProvider({ schemas });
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
