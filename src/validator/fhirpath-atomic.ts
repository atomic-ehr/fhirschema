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
import type { FHIRPathEvaluator, FHIRPathNode, ResolveReference } from './index.js';

type Resolve = (ref: string) => FHIRSchema | undefined;

// FHIR R4 invariants were written against FHIRPath STU1, where the FUNCTION form
// `as(T)` filtered a collection (what `ofType(T)` does today). The current spec —
// and this engine — reject `as()` on a collection, which breaks published
// expressions such as dom-3 (`%resource.descendants().as(canonical)`). When the
// engine reports exactly that, the expression is retried with the STU1 reading.
const AS_ON_COLLECTION = 'as() can only be used on single values';
const AS_FUNCTION = /(^|[.(\s])as\(/g;

/** The default engine, and the same engine with another source of referenced resources. */
export interface AtomicFhirpath extends FHIRPathEvaluator {
  /**
   * The same engine — one type model, one set of caches — whose `resolve()` asks
   * `resolveReference` for a target it does not find in the resource itself.
   */
  withReferences(resolveReference: ResolveReference | undefined): FHIRPathEvaluator;
}

const lastSegment = (url: string): string => url.slice(url.lastIndexOf('/') + 1);

export async function createAtomicFhirpath(
  resolve: Resolve,
  options?: { resolveReference?: ResolveReference },
): Promise<AtomicFhirpath> {
  const fp = await import('@atomic-ehr/fhirpath');

  // The engine prints every `trace()` call to stdout (dom-3 has one) unless it is given
  // somewhere else to send them. A validator must not write to stdout, so the calls go
  // nowhere — unless the caller asked for the printing with FHIRPATH_TRACE.
  const asked = typeof process !== 'undefined' ? process.env.FHIRPATH_TRACE : undefined;
  const onTrace = asked === undefined || asked === 'false' ? () => {} : undefined;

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
      const schema = resolve(typeName);
      // The engine walks `base` by the last segment of its url, with no guard against a
      // cycle. A registry that answers the name of a type with a schema DERIVED from that
      // type (a profile declared `specialization`, type `Practitioner`, base
      // `…/Practitioner`) would send it round forever: such a schema is not the type —
      // the type is what its `base` names.
      if (schema?.base && schema.base !== schema.url && lastSegment(schema.base) === typeName) {
        const base = resolve(schema.base);
        return base === schema ? undefined : base;
      }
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
          // The type of ONE value: an invariant is evaluated on one at a time, whatever
          // the cardinality of the element.
          return await modelProvider.getNodeType(node.type, node.path);
        } catch {
          return undefined;
        }
      })();
      inputTypes.set(key, type);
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
  };

  return { ...engineWith(options?.resolveReference), withReferences: engineWith };
}
