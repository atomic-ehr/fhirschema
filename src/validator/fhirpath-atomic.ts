// Default FHIRPath engine for invariant evaluation: @atomic-ehr/fhirpath, with its type
// model served from the SAME schema lookup the validation walks with — given to the engine
// as its `schemas` source. No package download, no second copy of the model, nothing
// translated by the engine: `is(Composition)`, `ofType(canonical)`, `children()` see exactly
// the schemas the validation runs against.
//
// The package is imported lazily, so a caller that passes its own engine (or
// `fhirpath: false`) never loads it.

import type { SchemaSource, TypeInfo } from '@atomic-ehr/fhirpath';
import type {
  FHIRPathCall,
  FHIRPathEvaluator,
  FHIRPathNode,
  FHIRPathTrace,
  ResolveReference,
} from './index.js';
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
  options?: {
    resolveReference?: ResolveReference;
    onTrace?: FHIRPathTrace;
    /**
     * The revision of what `resolve` answers from (`ctx.fcm.revision()`): when it moves, the
     * type model is built again. Omitted — the schemas never change under this engine (the
     * engine of one validation).
     */
    revision?: () => number;
  },
): Promise<AtomicFhirpath> {
  const fp = await import('@atomic-ehr/fhirpath');

  // `trace()` of an invariant (dom-3 has one) goes to the sink the caller gave, and nowhere
  // without one: a validator does not write to stdout, and nothing of the process decides it.
  const onTrace: FHIRPathTrace = options?.onTrace ?? (() => {});

  // A type model of the engine over one source of schemas: the engine asks for a reference
  // as a schema writes it (a name, a url, `url|version`) and gets the schema the walk gets.
  // It translates nothing and has no package manager of its own. `undefined` is "no such
  // type"; an error of the lookup leaves `evaluate` as it is.
  // With it, the engine's description of the value an invariant runs on. Without that the
  // input is untyped: a date is a string, `start <= end` compares text and `lowBoundary()`
  // answers nothing. Looked up once per place.
  type Model = {
    modelProvider: InstanceType<typeof fp.FHIRModelProvider>;
    inputTypes: Map<string, Promise<TypeInfo | undefined>>;
  };
  const modelOver = async (lookup: (ref: string) => Promise<unknown>): Promise<Model> => {
    const schemas: SchemaSource = {
      resolve: (ref) => lookup(ref) as ReturnType<SchemaSource['resolve']>,
    };
    const modelProvider = new fp.FHIRModelProvider({ schemas });
    await modelProvider.initialize();
    return { modelProvider, inputTypes: new Map() };
  };

  // The model over the engine's own schemas is of one revision of them: what the engine
  // learned of a type before a package was replaced does not answer after it.
  const revision = options?.revision ?? (() => 0);
  let own = { at: revision(), model: await modelOver(resolve) };
  const ownModel = async (): Promise<Model> => {
    const now = revision();
    if (now !== own.at) own = { at: now, model: await modelOver(resolve) };
    return own.model;
  };
  // A call may bring the schemas of its run (a validation: its lookup notes the first error
  // and joins the answers of the run). The model over them lives as long as they do, and
  // what the engine keeps of its own schemas never answers instead of them.
  const ofCall = new WeakMap<object, Model>();
  const modelOf = async (call: FHIRPathCall | undefined): Promise<Model> => {
    const given = call?.schemas;
    if (!given) return ownModel();
    let model = ofCall.get(given);
    if (!model) {
      model = await modelOver((ref) => given.resolve(ref));
      ofCall.set(given, model);
    }
    return model;
  };

  const inputTypeOf = (
    model: Model,
    node: FHIRPathNode | undefined,
  ): Promise<TypeInfo | undefined> | undefined => {
    if (!node) return undefined;
    const key = `${node.type} ${node.path ?? ''}`;
    let type = model.inputTypes.get(key);
    if (!type) {
      // The type of ONE value: an invariant is evaluated on one at a time, whatever the
      // cardinality of the element. A type the model does not know is undefined; a failure
      // of the model is an error of the evaluation (fs602), and is not kept.
      type = model.modelProvider.getNodeType(node.type, node.path) as Promise<TypeInfo | undefined>;
      model.inputTypes.set(key, type);
      type.catch(() => model.inputTypes.delete(key));
    }
    return type;
  };

  // `resolve()` finds a contained resource and an entry of the Bundle by itself; any
  // other target it asks the host for. Without a host it answers nothing. A call names
  // where to look for this call (the Bundles around the resource of a validation); what it
  // does not find is asked of the engine's own host. A host that throws has not found it
  // (DESIGN.md, `resolve()`): the other one is still asked, and when neither answers the
  // error is thrown on — to the engine, which reads it as "not found".
  const hostOf = (
    own: ResolveReference | undefined,
    call: FHIRPathCall | undefined,
  ): ResolveReference | undefined => {
    const ofCall = call?.resolveReference;
    if (!ofCall || !own) return ofCall ?? own;
    return async (request) => {
      let failed: { error: unknown } | undefined;
      let found: unknown;
      try {
        found = await ofCall(request);
      } catch (error) {
        failed = { error };
      }
      if (found !== undefined && found !== null) return found;
      const ofOwn = await own(request);
      if (failed && (ofOwn === undefined || ofOwn === null)) throw failed.error;
      return ofOwn;
    };
  };

  const engineWith = (resolveReference: ResolveReference | undefined): FHIRPathEvaluator => ({
    // An expression is evaluated as written, once. An engine error (R4 invariants written
    // for FHIRPath STU1, where `as(T)` on a collection filtered) is reported by the
    // validator as fs602 — it is not retried with a rewritten expression.
    evaluate: async (expression, root, variables, node, call) => {
      const model = await modelOf(call);
      return fp.evaluate(expression, {
        input: root,
        variables,
        modelProvider: model.modelProvider,
        inputType: await inputTypeOf(model, node),
        onTrace,
        resolveReference: hostOf(resolveReference, call),
      }) as Promise<unknown[]>;
    },
  });

  return { ...engineWith(options?.resolveReference), withReferences: engineWith };
}
