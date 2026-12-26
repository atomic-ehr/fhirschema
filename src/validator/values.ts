// The value itself: limits, fixed and pattern, cardinality.

import { pickType } from './element-types.js';
import { FS } from './errors.js';
import type { LimitSide } from './limits.js';
import { checkLimit, limitKey } from './limits.js';
import type { Ctx, Derived, SchemaNode } from './state.js';
import { addIssue, addressOf, noteNotChecked, ruleOff } from './state.js';

// ─── value constraints: maxLength, minLength + minValue[x] / maxValue[x] ───

export type LimitRule = { key: string; side: LimitSide; type: string };

// The limits written on a schema node. Most nodes have none: looked up once per node.
const NO_LIMITS: LimitRule[] = [];

function limitsOf(derived: Derived, el: object): LimitRule[] {
  let rules = derived.limitRules.get(el);
  if (rules) return rules;
  rules = NO_LIMITS;
  for (const key of Object.keys(el)) {
    const limit = limitKey(key);
    if (!limit) continue;
    if (rules === NO_LIMITS) rules = [];
    rules.push({ key, ...limit });
  }
  derived.limitRules.set(el, rules);
  return rules;
}

export function checkValueConstraints(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const el = o.el as Record<string, unknown>;

    if (
      typeof el.maxLength === 'number' &&
      typeof value === 'string' &&
      value.length > el.maxLength
    ) {
      addIssue(ctx, {
        code: FS.STRING_TOO_LONG,
        path,
        schema: o.source,
        rule: addressOf(ctx, 'value-limit', o),
        expected: el.maxLength,
        got: value.length,
      });
    }

    // `minLength`: the least number of characters of a primitive value, as written. A
    // string, a boolean and an integer are written one way; a decimal is not (`1.50` is
    // 1.5 once JSON is read), so there the rule is not applied, and the result says so.
    if (typeof el.minLength === 'number' && value !== null && value !== undefined) {
      const rule = addressOf(ctx, 'value-limit', o);
      const written =
        typeof value === 'string'
          ? value
          : typeof value === 'boolean' ||
              (typeof value === 'number' && pickType(schemaSet) !== 'decimal')
            ? String(value)
            : undefined;
      if (written === undefined) {
        if (typeof value === 'number' && !ruleOff(ctx, rule)) noteNotChecked(ctx, rule);
      } else if (written.length < el.minLength) {
        addIssue(ctx, {
          code: FS.VALUE_TOO_SHORT,
          path,
          schema: o.source,
          rule,
          expected: el.minLength,
          got: written.length,
        });
      }
    }

    if (value === null || value === undefined) continue;
    for (const limit of limitsOf(ctx.derived, el)) {
      const result = checkLimit(limit.side, limit.type, el[limit.key], value, ctx.now);
      if (result.outcome === 'broken') {
        addIssue(ctx, {
          code: limit.side === 'min' ? FS.VALUE_BELOW_MINIMUM : FS.VALUE_ABOVE_MAXIMUM,
          path,
          schema: o.source,
          rule: addressOf(ctx, 'value-limit', o),
          expected: result.expected,
          got: result.got,
        });
      } else if (result.outcome === 'unknown') {
        // The limit is there and nothing can be said: a year against a day of that
        // year, a unit that cannot be converted.
        noteNotChecked(ctx, addressOf(ctx, 'value-limit', o));
      }
    }
  }
}

// ─── fixed[X] strict equality ─────────────────────────────────────────────

export function checkFixed(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const f = (o.el as { fixed?: { type: string; value: unknown } }).fixed;
    if (!f) continue;
    const rule = addressOf(ctx, 'fixed', o);
    if (ruleOff(ctx, rule)) continue;
    if (!deepEqual(f.value, value)) {
      addIssue(ctx, {
        code: FS.FIXED_MISMATCH,
        path,
        schema: o.source,
        rule,
        expected: f.value,
        got: value,
      });
    }
  }
}

/** Strict structural equality (FHIR `fixed[X]` semantics). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (a !== null && typeof a === 'object' && b !== null && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao);
    const bKeys = Object.keys(bo);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) if (!deepEqual(ao[k], bo[k])) return false;
    return true;
  }
  return false;
}

// ─── pattern ─────────────────────────────────────────────────────────────

export function checkPatterns(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  for (const o of schemaSet) {
    const p = o.el.pattern;
    if (!p) continue;
    const rule = addressOf(ctx, 'pattern', o);
    if (ruleOff(ctx, rule)) continue;
    if (!matchPattern(p.value, value)) {
      addIssue(ctx, {
        code: FS.PATTERN_MISMATCH,
        path,
        schema: o.source,
        rule,
        expected: p.value,
        got: value,
      });
    }
  }
}

/**
 * Deep-partial match used by `pattern[X]` (and reused for slice classification).
 * - Object: every key in pattern must deep-match in value; extras in value allowed.
 * - Array: every pattern item must be matched by some value item (subset, order-insensitive).
 * - Primitive: strict equality.
 *
 * Cross-cardinality leniency: if pattern is an object/primitive but value is
 * an array, we check whether *any* item in the array matches the pattern.
 * This mirrors FHIRPath's implicit "any item" semantics on array fields and
 * is what slicing discriminators expect (e.g. `coding.code` against a
 * `coding[]` array).
 */
export function matchPattern(pattern: unknown, value: unknown): boolean {
  if (Array.isArray(pattern)) {
    if (!Array.isArray(value)) return false;
    return pattern.every((p) => value.some((v) => matchPattern(p, v)));
  }
  // Non-array pattern vs array value → "any item matches"
  if (!Array.isArray(pattern) && Array.isArray(value)) {
    return value.some((v) => matchPattern(pattern, v));
  }
  if (pattern !== null && typeof pattern === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const po = pattern as Record<string, unknown>;
    const vo = value as Record<string, unknown>;
    for (const k of Object.keys(po)) {
      if (!matchPattern(po[k], vo[k])) return false;
    }
    return true;
  }
  return pattern === value;
}

export function checkArrayCardinality(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  arr: unknown[],
  path: (string | number)[],
): void {
  // Take the tightest bounds across schemaSet.
  let min = 0;
  let max = Number.POSITIVE_INFINITY;
  let minBy: SchemaNode | undefined;
  let maxBy: SchemaNode | undefined;
  for (const o of schemaSet) {
    const hasMin = typeof o.el.min === 'number';
    const hasMax = typeof o.el.max === 'number';
    if (!hasMin && !hasMax) continue;
    // A skipped bound does not take part in "tightest".
    if (ruleOff(ctx, addressOf(ctx, 'cardinality', o))) continue;
    if (hasMin && (o.el.min as number) > min) {
      min = o.el.min as number;
      minBy = o;
    }
    if (hasMax && (o.el.max as number) < max) {
      max = o.el.max as number;
      maxBy = o;
    }
  }
  if (arr.length < min) {
    addIssue(ctx, {
      code: FS.TOO_FEW,
      path,
      rule: addressOf(ctx, 'cardinality', minBy),
      expected: min,
      got: arr.length,
    });
  }
  if (arr.length > max) {
    addIssue(ctx, {
      code: FS.TOO_MANY,
      path,
      rule: addressOf(ctx, 'cardinality', maxBy),
      expected: max,
      got: arr.length,
    });
  }
}

export function jsTypeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
