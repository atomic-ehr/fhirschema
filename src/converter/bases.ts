// The bases of a definition, walked one way everywhere: a FHIRSchema along `base`, a
// StructureDefinition along `baseDefinition`. Every walk used to be written where it was
// needed, and each ended differently on a base that is not found or on bases in a circle.
//
// A walk has four ends, and only one of them proves that something is NOT among the bases:
//  - `root`    — the last definition names no base: the chain is whole;
//  - `missing` — a base is named and not found;
//  - `loop`    — a base is a definition of the chain already;
//  - `long`    — more bases than the limit.
// After anything but `root` the chain is only what was reached: what is not in it is not
// known to be absent.

/** How many bases a definition may have before the walk gives up. */
export const MAX_BASES = 32;

export interface Bases<T> {
  /** The definition itself, then each base that was found: the nearest first. */
  chain: T[];
  end: 'root' | 'missing' | 'loop' | 'long';
  /** `missing`: the base that was not found, as it is written. */
  missing?: string;
  /** `loop`: the definition of the chain that was met again. */
  again?: T;
}

export interface BasesWalk<T, Found> {
  /** The base a definition names. None, or an empty one: the root. */
  baseOf: (definition: T) => string | undefined;
  /** The definition a base names, asked from the definition that names it. */
  resolve: (base: string, from: T) => Found;
  limit?: number;
  /**
   * What makes two definitions the same one. The definition itself by default: two versions
   * of one url are two definitions. A resolver that answers with a new object every time
   * needs a key, or its circle ends as `long`.
   */
  key?: (definition: T) => unknown;
}

// The walk itself: it asks for a base by yielding it, so that the same steps run with a
// resolver that answers at once and with one that answers later.
function* walk<T>(
  start: T,
  { baseOf, limit = MAX_BASES, key = (definition: T) => definition }: BasesWalk<T, unknown>,
): Generator<{ base: string; from: T }, Bases<T>, T | undefined> {
  const chain = [start];
  for (;;) {
    const from = chain[chain.length - 1] as T;
    const base = baseOf(from);
    if (!base) return { chain, end: 'root' };
    if (chain.length > limit) return { chain, end: 'long' };
    const next = yield { base, from };
    if (next === undefined) return { chain, end: 'missing', missing: base };
    const same = key(next);
    if (chain.some((d) => key(d) === same)) return { chain, end: 'loop', again: next };
    chain.push(next);
  }
}

export async function basesOf<T>(
  start: T,
  options: BasesWalk<T, Promise<T | undefined> | T | undefined>,
): Promise<Bases<T>> {
  const steps = walk(start, options);
  let step = steps.next();
  while (!step.done) step = steps.next(await options.resolve(step.value.base, step.value.from));
  return step.value;
}

export function basesOfSync<T>(start: T, options: BasesWalk<T, T | undefined>): Bases<T> {
  const steps = walk(start, options);
  let step = steps.next();
  while (!step.done) step = steps.next(options.resolve(step.value.base, step.value.from));
  return step.value;
}
