// Invariants: FHIRPath constraints of the schemas.

import { replacementFor } from './config.js';
import { pickType } from './element-types.js';
import { FS } from './errors.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, addressOf, count, ruleOff } from './state.js';
import type { FHIRPathNode, IssueSeverity } from './types.js';

export async function checkConstraints(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  // An object, or the value of a primitive element.
  obj: unknown,
  path: (string | number)[],
  node: FHIRPathNode | undefined,
): Promise<void> {
  const engine = ctx.fhirpath;
  if (!engine) return;

  // R5 constraint.suppress: a suppression on any schema-set node silences that key
  // everywhere (so a derived profile can suppress an inherited invariant).
  const suppressed = new Set<string>();
  for (const o of schemaSet) {
    const constraints = (o.el as { constraint?: Record<string, ConstraintDef> }).constraint;
    if (!constraints) continue;
    for (const [key, c] of Object.entries(constraints)) {
      if (c?.suppress) suppressed.add(key);
    }
  }

  for (const o of schemaSet) {
    const constraints = (o.el as { constraint?: Record<string, ConstraintDef> }).constraint;
    if (!constraints) continue;
    for (const [key, c] of Object.entries(constraints)) {
      if (suppressed.has(key)) continue;
      if (!c?.expression) continue;
      // `ele-1` / `txt-1` / `txt-2` are skipped by DEFAULT_CONFIG (config.ts).
      const rule = addressOf(ctx, 'constraint', o, undefined, key);
      if (ruleOff(ctx, rule)) continue;
      // `settings.replace`: another expression for this invariant of this version of
      // the schema it is written in — or, for an entry that names a text, of this text.
      const replacement = replacementFor(ctx.config, rule, o.owner?.version, c.expression);
      // An invariant the configuration gives to a named check (dom-3 → contained-referenced,
      // `codeChecks`) is checked in code, once the whole resource is walked.
      if (
        replacement === undefined &&
        obj === ctx.resource &&
        ctx.config.codeChecks.some(
          (entry) =>
            entry.check === 'contained-referenced' &&
            entry.key === key &&
            entry.schema === o.declared,
        )
      ) {
        if (!ctx.own.containedReferenced) ctx.own.containedReferenced = [];
        const checks = ctx.own.containedReferenced;
        // The same invariant reached by more than one route is one check.
        const id = JSON.stringify(rule);
        if (!checks.some((check) => JSON.stringify(check.rule) === id)) {
          checks.push({ node: o, rule, def: c, key });
        }
        continue;
      }
      const expression = replacement ?? c.expression;
      if (replacement !== undefined) count(ctx.replaced, rule);
      let result: unknown[];
      try {
        // %resource — the resource the value is in; %rootResource — the resource that
        // contains that one (itself, unless it is in `contained`); %context — the value.
        // An invariant written on the PLACE of a resource belongs to the resource around.
        const outer = ctx.slot?.nodes.has(o) ? ctx.slot : undefined;
        const resource = outer ? outer.resource : (ctx.resource ?? obj);
        const rootResource = outer
          ? (outer.rootResource ?? outer.resource)
          : (ctx.rootResource ?? ctx.resource ?? obj);
        result = await engine.evaluate(
          expression,
          obj,
          { resource, rootResource, context: obj },
          node,
        );
      } catch (e) {
        // The engine could not evaluate the expression. That says nothing about
        // the data, so it is not reported as a violation: surface it as a
        // warning (fs602), once per invariant, and move on.
        const seen = `${key}\u0000${expression}`;
        if (ctx.notEvaluated.has(seen)) continue;
        ctx.notEvaluated.add(seen);
        addIssue(ctx, {
          code: FS.INVARIANT_NOT_EVALUATED,
          severity: 'warning',
          path,
          schema: o.source,
          rule,
          expected: key,
          message: `${key} was not evaluated: ${e instanceof Error ? e.message : String(e)}`,
        });
        continue;
      }
      if (!isFHIRPathTruthy(result)) {
        const sev: IssueSeverity =
          c.severity === 'warning' || c.severity === 'information' ? c.severity : 'error';
        addIssue(ctx, {
          code: FS.INVARIANT_VIOLATED,
          severity: sev,
          path,
          schema: o.source,
          rule,
          expected: key,
          message: c.human,
        });
      }
    }
  }
}

// What the value at this scope is, for the FHIRPath engine. An element of a named
// type is that type; a nested element without one (`Bundle.entry`, a slice of
// `Observation.component`) is addressed from the type its schema describes. A
// profile describes the type it constrains, and a slice is the element it slices.
export async function fhirpathNodeOf(
  ctx: Ctx,
  schemaSet: SchemaNode[],
): Promise<FHIRPathNode | undefined> {
  const type = pickType(schemaSet);
  if (type && type !== 'BackboneElement' && type !== 'Element') return { type };
  for (const o of schemaSet) {
    if (o.declared === undefined || o.at === undefined) continue;
    const of = (o.owner ?? (await ctx.resolve(o.declared)))?.type;
    if (!of) continue;
    const path = o.at
      .split('.')
      .map((segment) => segment.split(':')[0])
      .filter(Boolean)
      .join('.');
    return path ? { type: of, path } : { type: of };
  }
  return undefined;
}

export type ConstraintDef = {
  expression?: string;
  human?: string;
  severity?: string;
  suppress?: boolean;
};

/** FHIRPath truthy: non-empty collection whose first element is not `false`. */
export function isFHIRPathTruthy(result: unknown[]): boolean {
  if (!Array.isArray(result) || result.length === 0) return false;
  return result[0] !== false;
}
