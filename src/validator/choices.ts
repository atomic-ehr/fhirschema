// Choice elements (value[x]) and the slots a profile narrows a resource to.

import { FS } from './errors.js';
import { isResourceType } from './profiles.js';
import type { Ctx, SchemaNode } from './state.js';
import { activeAddress, addIssue, addressOf, noteNotChecked, ruleOff } from './state.js';

/**
 * Find `value[x]` choice groups across schemaSet. Returns parent-name → list
 * of allowed variant names (intersection — a profile narrows but never widens).
 * Empty intersection still emits a group; a present variant will then fail
 * fs801.
 */
/** Union of variants for one choice parent across schemaSet. */
export function collectChoiceVariants(schemaSet: SchemaNode[], parent: string): string[] {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const [n, el] of Object.entries(o.el.elements ?? {})) {
      if (el.choiceOf === parent) out.add(n);
    }
    const pEl = o.el.elements?.[parent];
    if (Array.isArray(pEl?.choices)) {
      for (const v of pEl.choices) out.add(v);
    }
  }
  return [...out];
}

export function collectChoiceGroups(ctx: Ctx, schemaSet: SchemaNode[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const known = new Set<string>();
  for (const o of schemaSet) {
    for (const [name, el] of Object.entries(o.el.elements ?? {})) {
      if (Array.isArray(el.choices)) {
        known.add(name);
        // A skipped `choice` rule does not narrow the allowed variants.
        if (ruleOff(ctx, addressOf(ctx, 'choice', o, name))) continue;
        const cur = out.get(name);
        if (cur === undefined) {
          out.set(name, [...el.choices]);
        } else {
          out.set(
            name,
            cur.filter((v) => (el.choices as string[]).includes(v)),
          );
        }
      }
    }
  }
  // The group itself must survive a skip: it is what tells the walk that
  // `value` is a choice parent and not a literal key.
  for (const name of known) {
    if (!out.has(name)) out.set(name, collectChoiceVariants(schemaSet, name));
  }
  return out;
}

// ─── a resource slot narrowed to several types ───────────────────────────

// A profile may narrow a slot that holds a resource — `Parameters.parameter.resource`,
// `contained` — to several resource types. It writes the element with those types, and
// translate(), which sees one definition and no base, keeps an element with several types
// as a choice: `resource: { choices: [resourcePractitioner, …] }` plus one variant per
// type. The base tells the two apart: there the element is one property of an (abstract)
// resource type, so the property keeps its name, satisfies `required` by itself, and the
// variants say which types its value may be. DESIGN.md §9.5.
type NarrowedSlot = {
  types: string[];
  nodes: SchemaNode[];
  // Variants that say more than a type (a profile of that type, rules inside it).
  more: Array<{ node: SchemaNode; variant: string; type: string }>;
};

const VARIANT_OWN_KEYS = new Set(['type', 'choiceOf', 'index', 'array']);

// The node that states `name` as a property holding a resource, if any.
export async function resourceSlotOf(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  name: string,
): Promise<SchemaNode | undefined> {
  for (const o of schemaSet) {
    const el = o.el.elements?.[name];
    if (typeof el?.type === 'string' && (await isResourceType(ctx, el.type, o.owner))) return o;
  }
  return undefined;
}

// Takes such slots out of the choice groups; what is left there are choices.
export async function takeNarrowedResourceSlots(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  groups: Map<string, string[]>,
): Promise<Map<string, NarrowedSlot>> {
  const out = new Map<string, NarrowedSlot>();
  for (const name of [...groups.keys()]) {
    if (!(await resourceSlotOf(ctx, schemaSet, name))) continue;
    groups.delete(name);
    let types: string[] | undefined;
    const nodes: SchemaNode[] = [];
    const more: NarrowedSlot['more'] = [];
    for (const o of schemaSet) {
      const variants = o.el.elements?.[name]?.choices;
      if (!Array.isArray(variants)) continue;
      const stated: string[] = [];
      const saysMore: NarrowedSlot['more'] = [];
      for (const variant of variants) {
        const el = o.el.elements?.[variant];
        const schema =
          typeof el?.type === 'string' ? await ctx.resolve(el.type, o.owner) : undefined;
        // A type that is not a concrete resource type tells nothing about `resourceType`.
        if (!el || schema?.kind !== 'resource' || schema.abstract === true) {
          stated.length = 0;
          break;
        }
        const type = schema.type ?? (el.type as string);
        stated.push(type);
        if (Object.keys(el).some((k) => !VARIANT_OWN_KEYS.has(k))) {
          saysMore.push({ node: o, variant, type });
        }
      }
      if (stated.length === 0) continue;
      nodes.push(o);
      more.push(...saysMore);
      types = types === undefined ? stated : types.filter((t) => stated.includes(t));
    }
    if (types !== undefined) out.set(name, { types, nodes, more });
  }
  return out;
}

export function checkNarrowedResourceSlots(
  ctx: Ctx,
  slots: Map<string, NarrowedSlot>,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  for (const [name, { types, nodes, more }] of slots) {
    const value = obj[name];
    if (value === undefined || value === null) continue;
    const rule = activeAddress(ctx, 'choice', nodes, name);
    const items = Array.isArray(value) ? value : [value];
    items.forEach((item, index) => {
      const got = (item as { resourceType?: unknown } | null)?.resourceType;
      if (typeof got !== 'string') return;
      // What a variant says beyond the type (a profile for that type) is not applied.
      for (const m of more) {
        if (m.type === got) noteNotChecked(ctx, addressOf(ctx, 'choice', m.node, m.variant));
      }
      if (!rule || types.includes(got)) return;
      addIssue(ctx, {
        code: FS.INVALID_CHOICE_TYPE,
        path: Array.isArray(value) ? [...path, name, index] : [...path, name],
        rule,
        expected: types,
        got,
      });
    });
  }
}

export function checkChoiceGroups(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  groups: Map<string, string[]>,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  for (const [parent, allowed] of groups) {
    // All known variant names for this parent: anything declared `choiceOf: parent`
    // anywhere, plus the union of all `choices` lists across schemaSet.
    const present = collectChoiceVariants(schemaSet, parent).filter(
      (v) => v in obj || `_${v}` in obj,
    );

    // Variants present but narrowed away by some node's choices list.
    for (const v of present) {
      if (!allowed.includes(v)) {
        // Reported for the schema whose `choices` list leaves the variant out.
        const narrowing = schemaSet.filter((o) => {
          const choices = o.el.elements?.[parent]?.choices;
          return Array.isArray(choices) && !choices.includes(v);
        });
        const rule = activeAddress(ctx, 'choice', narrowing, parent);
        if (!rule) continue;
        addIssue(ctx, {
          code: FS.INVALID_CHOICE_TYPE,
          path: [...path, v],
          rule,
          expected: allowed,
          got: v,
        });
      }
    }

    // Multiple allowed variants simultaneously present.
    const allowedPresent = present.filter((v) => allowed.includes(v));
    if (allowedPresent.length > 1) {
      const declaring = schemaSet.filter((o) => Array.isArray(o.el.elements?.[parent]?.choices));
      const rule = activeAddress(ctx, 'choice', declaring, parent);
      if (!rule) continue;
      addIssue(ctx, {
        code: FS.MULTIPLE_CHOICE_VALUES,
        path,
        rule,
        expected: parent,
        got: allowedPresent,
      });
    }
  }
}
