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

/** How many fields of two rows differ (a field present on one side only counts). */
export function differingFields(a: Fields, b: Fields): string[] {
  const out: string[] = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!same(a[key], b[key])) out.push(key);
  }
  return out;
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
