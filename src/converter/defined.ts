/**
 * The fields that have a value: a key whose value is `undefined` is left out, so that
 * `{ ...base, ...defined({ max }) }` does not put `undefined` over what `base` says and an
 * object handed to a caller's function has no key it was not given.
 */
export function defined<T extends Record<string, unknown>>(
  fields: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}
