// Comparing StructureDefinition element lists in tests.
//
// A row is identified by its slice-aware id (`Observation.component:systolic.code`),
// derived from list ORDER the way a consumer reads an element list: a row with a
// sliceName opens that slice at its path, and the rows under that path belong to it
// until a sibling row replaces it. `path|sliceName` is not enough — the `code` rows of
// two slices share it. Converter output carries no `id`, so it is always derived.

import type { StructureDefinitionElement } from '../../src/converter/types';

export type Row = StructureDefinitionElement;
export type Fields = Record<string, unknown>;
/** One row as the tests write it: `[id, fields]`, fields without path / sliceName. */
export type IdRow = [id: string, fields: Fields];

export function orderIds(rows: Row[]): string[] {
  const stack: Array<{ path: string; sliceName?: string }> = [];
  return rows.map((row) => {
    while (stack.length > 0 && !row.path.startsWith(`${stack[stack.length - 1]?.path}.`)) {
      stack.pop();
    }
    stack.push({ path: row.path, sliceName: row.sliceName });
    const segments = row.path.split('.');
    return segments
      .map((segment, i) => {
        const prefix = segments.slice(0, i + 1).join('.');
        const slice = stack.find((s) => s.path === prefix)?.sliceName;
        return slice ? `${segment}:${slice}` : segment;
      })
      .join('.');
  });
}

/** Key order and `undefined` values do not matter. */
export function canon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const out: Fields = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Fields)[key];
      if (v !== undefined) out[key] = canon(v);
    }
    return out;
  }
  return value;
}

export const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canon(a)) === JSON.stringify(canon(b));

/**
 * ElementDefinition fields `translate` drops by design (documentation and authoring
 * metadata; kept only under `preserveSource`).
 */
export const DOCUMENTATION = new Set([
  'id',
  'definition',
  'comment',
  'requirements',
  'alias',
  'mapping',
  'example',
  'condition',
  'extension',
]);
/** Fields only a snapshot row has; produced under `preserveSource` only. */
export const SNAPSHOT_BOOKKEEPING = new Set(['base', 'isModifier', 'isSummary']);

/** `[id, fields]` for every row, in order; `drop` names fields to leave out. */
export function toIdRows(rows: Row[], drop?: Set<string>): IdRow[] {
  const ids = orderIds(rows);
  return rows.map((row, i) => {
    const fields: Fields = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === 'path' || key === 'sliceName' || value === undefined) continue;
      if (drop?.has(key)) continue;
      fields[key] = value;
    }
    return [ids[i] as string, fields];
  });
}

// fixed[x] / pattern[x] / defaultValue[x] / minValue[x] / maxValue[x] are one field each,
// whatever the type suffix: `fixedCode` against `fixedString` is one difference, not two.
function logicalFields(fields: Fields): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(fields)) {
    const prefix = ['fixed', 'pattern', 'defaultValue', 'minValue', 'maxValue'].find(
      (p) => key.startsWith(p) && key.length > p.length,
    );
    out.set(prefix ? `${prefix}[x]` : key, prefix ? { [key]: value } : value);
  }
  return out;
}

/** The fields in which two rows differ (a field present on one side only counts). */
export function differingFields(a: Fields, b: Fields): string[] {
  const left = logicalFields(a);
  const right = logicalFields(b);
  const out: string[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    if (!same(left.get(key), right.get(key))) out.push(key);
  }
  return out;
}

// Arrays of objects that have a natural key are compared entry by entry.
const ENTRY_KEY: Record<string, string> = {
  constraint: 'key',
  type: 'code',
  discriminator: 'path',
};

function leafDifferences(a: unknown, b: unknown, path: string, field: string, out: string[]): void {
  if (same(a, b)) return;
  const isObject = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
  const entryKey = ENTRY_KEY[field];
  const keyed = (v: unknown): v is Fields[] =>
    Array.isArray(v) && v.every((x) => isObject(x) && typeof x[entryKey as string] === 'string');

  // A side that is absent is compared as an empty object / list, so every leaf of the
  // other side counts: losing a whole constraint weighs more than losing its `xpath`.
  // (Otherwise dropping a half-matching entry would look like an improvement.)
  if ((isObject(a) || a === undefined) && (isObject(b) || b === undefined)) {
    const left = a ?? {};
    const right = b ?? {};
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      leafDifferences(left[key], right[key], `${path}.${key}`, key, out);
    }
    return;
  }
  if (entryKey && (keyed(a) || a === undefined) && (keyed(b) || b === undefined)) {
    const right = new Map((b ?? []).map((x) => [x[entryKey] as string, x]));
    for (const entry of a ?? []) {
      const name = entry[entryKey] as string;
      leafDifferences(entry, right.get(name), `${path}[${name}]`, '', out);
      right.delete(name);
    }
    for (const [name, entry] of right)
      leafDifferences(undefined, entry, `${path}[${name}]`, '', out);
    return;
  }
  out.push(path);
}

/**
 * The same comparison, but down to the leaves: `binding.description`,
 * `constraint[t-1].xpath`, `type[Reference].targetProfile`. A field that already differs
 * in one place does not hide a second difference in it, and a missing object or entry
 * counts once per leaf it had — so the count only grows when more is lost.
 */
export function differingDetails(a: Fields, b: Fields): string[] {
  const left = logicalFields(a);
  const right = logicalFields(b);
  const out: string[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    leafDifferences(left.get(key), right.get(key), key, key, out);
  }
  return out;
}

/**
 * Pair the rows of two lists by id. Rows with the same id are paired in order, so a
 * repeated id on one side only shows up as missing / extra. `sameOrder` is about the
 * paired rows alone: do they come in the same relative order on both sides.
 */
export function matchRows(
  expected: IdRow[],
  actual: IdRow[],
): {
  matched: Array<[Fields, Fields]>;
  missing: IdRow[];
  extra: IdRow[];
  sameOrder: boolean;
} {
  const queues = new Map<string, number[]>();
  actual.forEach(([id], index) => {
    const queue = queues.get(id);
    if (queue) queue.push(index);
    else queues.set(id, [index]);
  });
  const matched: Array<[Fields, Fields]> = [];
  const missing: IdRow[] = [];
  let sameOrder = true;
  let last = -1;
  for (const row of expected) {
    const index = queues.get(row[0])?.shift();
    if (index === undefined) {
      missing.push(row);
      continue;
    }
    matched.push([row[1], (actual[index] as IdRow)[1]]);
    if (index < last) sameOrder = false;
    last = Math.max(last, index);
  }
  const left = new Set([...queues.values()].flat());
  const extra = actual.filter((_, index) => left.has(index));
  return { matched, missing, extra, sameOrder };
}

/**
 * How far two row lists are apart, as two counts that only shrink when the lists get
 * closer: `fields` counts a field once, `details` goes down to the leaves. A missing or
 * an extra row counts everything it carries, plus one for the row itself — so a row
 * that comes back with a wrong field is still closer than a row that is not there.
 */
export function distance(
  matched: Array<[Fields, Fields]>,
  unmatched: IdRow[],
): { fields: number; details: number } {
  let fields = 0;
  let details = 0;
  for (const [a, b] of matched) {
    fields += differingFields(a, b).length;
    details += differingDetails(a, b).length;
  }
  for (const [, row] of unmatched) {
    fields += 1 + differingFields(row, {}).length;
    details += 1 + differingDetails(row, {}).length;
  }
  return { fields, details };
}

// Is every field of `expected` in `actual` with the same value? (`actual` may have more.)
// An expected `null` (`field: ~` in YAML) says the field must be absent.
function subsetOf(expected: unknown, actual: unknown): boolean {
  if (expected === null) return actual === undefined;
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([k, v]) => subsetOf(v, (actual as Fields)[k]));
  }
  return same(expected, actual);
}

/**
 * Compare two row lists. The ids must be the same, in the same order. The fields of a
 * row must be equal (`exact`) or the expected ones must be a subset of the actual ones.
 * Returns a readable description of the first few differences, or `null`.
 */
export function compareRows(
  expected: IdRow[],
  actual: IdRow[],
  mode: 'exact' | 'subset',
): string | null {
  const problems: string[] = [];
  const expectedIds = expected.map(([id]) => id);
  const actualIds = actual.map(([id]) => id);
  if (!same(expectedIds, actualIds)) {
    const missing = expectedIds.filter((id) => !actualIds.includes(id));
    const extra = actualIds.filter((id) => !expectedIds.includes(id));
    if (missing.length > 0) problems.push(`rows missing: ${missing.join(', ')}`);
    if (extra.length > 0) problems.push(`rows not expected: ${extra.join(', ')}`);
    if (missing.length === 0 && extra.length === 0) {
      problems.push(
        `row order differs:\n    expected ${expectedIds.join(' | ')}\n    actual   ${actualIds.join(' | ')}`,
      );
    }
  }
  const actualById = new Map(actual);
  for (const [id, fields] of expected) {
    const got = actualById.get(id);
    if (!got) continue;
    const ok = mode === 'exact' ? same(fields, got) : subsetOf(fields, got);
    if (!ok) {
      problems.push(
        `${id}\n    expected ${JSON.stringify(canon(fields))}\n    actual   ${JSON.stringify(canon(got))}`,
      );
    }
  }
  return problems.length > 0 ? problems.join('\n') : null;
}

/** `[{ 'T.a': { min: 1 } }, …]` as written in a YAML case → `[id, fields][]`. */
export function fromYamlRows(rows: Array<Record<string, Fields | null>>): IdRow[] {
  return rows.map((entry) => {
    const keys = Object.keys(entry);
    if (keys.length !== 1) throw new Error(`a row is one "id: {fields}" entry, got ${keys}`);
    const id = keys[0] as string;
    return [id, entry[id] ?? {}];
  });
}

/** Remove the positional `index` the translator adds to every element. */
export function withoutIndex(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutIndex);
  if (value && typeof value === 'object') {
    const out: Fields = {};
    for (const [key, v] of Object.entries(value)) {
      if (key !== 'index') out[key] = withoutIndex(v);
    }
    return out;
  }
  return value;
}

/**
 * A case marked `knownGap` describes behaviour that is wrong today. It must FAIL: when
 * the converter is fixed, the test says so and the mark has to be removed.
 * `SHOW_GAPS=1` prints what exactly is wrong in each such case.
 */
export function check(knownGap: string | undefined, problem: string | null): void {
  if (knownGap === undefined) {
    if (problem) throw new Error(problem);
    return;
  }
  if (problem && process.env.SHOW_GAPS === '1') {
    process.stderr.write(`\n[known gap] ${knownGap}\n${problem}\n`);
  }
  if (!problem) {
    throw new Error(`this case passes now — remove its "knownGap: ${knownGap}"`);
  }
}
