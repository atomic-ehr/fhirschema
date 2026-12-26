// The type of an element: its schemas, contentReference, the profiles a type names.

import { extensionSlicesAsSlicing } from '../converter/extension-slices.js';
import { fhirTypeOfSystemValue, isSystemType } from '../converter/system-types.js';
import type {
  FHIRSchema,
  FHIRSchemaElement,
  FHIRSchemaElementRef,
  FHIRSchemaElementReference,
} from '../converter/types.js';
import { stripArrayAndSlicing } from './arrays.js';
import { resourceSlotOf } from './choices.js';
import type { RuleAddress } from './config.js';
import { isSkipped } from './config.js';
import { FS } from './errors.js';
import { isPrimitiveType, PRIMITIVE_TYPES } from './primitives.js';
import { basesOfSchema, collectChain, notFound } from './profiles.js';
import type { SchemaStep } from './schema-path.js';
import type { SliceDef } from './slicing.js';
import type { Ctx, Derived, SchemaNode } from './state.js';
import { addIssue, addNode, addressOf, MAX_SCHEMA_PATH_STEPS, noteNotChecked } from './state.js';
import type { ProfileChoice } from './type-profiles.js';
import { addTypeProfiles } from './type-profiles.js';

// ─── schema-set helpers ───────────────────────────────────────────────────────

// The FHIR type of the value a node describes. A FHIRPath system type (`System.String`)
// names a bare value — no `id`, no `extension`; what it holds is the FHIR type stated
// next to it (`Extension.url`: `uri`), or the obvious one. docs/system-types.md.
export function fhirTypeOf(el: FHIRSchemaElement): string | undefined {
  return isSystemType(el.type) ? fhirTypeOfSystemValue(el.type, el.fhirType) : el.type;
}

// The format a value is checked by: the type its definition states, unless an entry of
// `formatOverrides` names the element (DEFAULT_CONFIG — `Resource.id` of R4,
// `ElementDefinition.id`).
export function formatOf(ctx: Ctx, type: string, schemaSet: SchemaNode[]): string {
  for (const entry of ctx.config.formatOverrides) {
    if (entry.declared !== type) continue;
    if (schemaSet.some((o) => o.at === entry.path && isElementOf(o, entry.type))) {
      return entry.format;
    }
  }
  return type;
}

// The element is the one `type` declares, or one `type` inherits: from the schema that
// declares it down the `base` steps to `type`.
function isElementOf(o: SchemaNode, type: string): boolean {
  if (o.declared === type) return true;
  for (const origin of o.origins) {
    let node = origin.step.step === 'element' ? origin.parent : undefined;
    for (let depth = 0; node && depth < MAX_SCHEMA_PATH_STEPS; depth++) {
      if (node.declared === type && node.at === '') return true;
      node = node.origins.find((up) => up.step.step === 'base')?.parent;
    }
  }
  return false;
}

export function pickType(schemaSet: SchemaNode[]): string | undefined {
  for (const o of schemaSet) {
    if (o.el.type) return fhirTypeOf(o.el);
  }
  return undefined;
}

export function collectStrings(
  schemaSet: SchemaNode[],
  getValues: (o: SchemaNode) => string[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const o of schemaSet) {
    for (const value of getValues(o) ?? []) out.add(value);
  }
  return out;
}

// `extension` / `modifierExtension` write their slices by name with `url` as a field
// (DESIGN.md §3.8); the walk sees them as ordinary slicing by `url`. Converted once per
// element, so the node keeps one identity however often it is reached.
export function asWalked(
  derived: Derived,
  key: string,
  child: FHIRSchemaElement | undefined,
): FHIRSchemaElement | undefined {
  if (!child || (key !== 'extension' && key !== 'modifierExtension')) return child;
  if ((child as { slices?: unknown }).slices === undefined) return child;
  let walked = derived.walkedExtensionSlots.get(child);
  if (!walked) {
    walked = extensionSlicesAsSlicing(child);
    derived.walkedExtensionSlots.set(child, walked);
  }
  return walked;
}

export async function findChildSchemas(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  key: string,
): Promise<SchemaNode[]> {
  const out: SchemaNode[] = [];
  // `value[x]` is how a schema keys the rules shared by the variants of a choice (below).
  // It is never the name of a JSON property.
  if (key.endsWith('[x]')) return out;
  let choice: string | undefined;
  const add = (o: SchemaNode, name: string, child: FHIRSchemaElement) =>
    addNode(out, {
      el: child,
      def: child,
      origins: [{ parent: o, step: { step: 'element', name } }],
      source: o.source,
      declared: o.declared,
      at: o.at ? `${o.at}.${name}` : name,
      owner: o.owner,
    });
  for (const o of schemaSet) {
    const child = asWalked(ctx.derived, key, o.el.elements?.[key]);
    if (!child) continue;
    // Skip virtual choice parents (e.g. `deceased`, `value`): they exist in
    // the IR only to organize `value[x]` variants, but the literal key is
    // not a valid FHIR JSON field. Variants like `deceasedBoolean` carry
    // `choiceOf` and are real; the virtual parent has `choices` instead.
    if (Array.isArray(child.choices)) continue;
    if (typeof child.choiceOf === 'string') {
      // `resourcePractitioner` of a narrowed resource slot is how the schema states a
      // type, not a JSON property.
      if (await resourceSlotOf(ctx, schemaSet, child.choiceOf)) continue;
      choice = child.choiceOf;
    }
    add(o, key, child);
  }
  if (choice !== undefined) addSharedChoiceRules(ctx, schemaSet, choice, key, add);
  return out;
}

// A profile may constrain what is INSIDE the value of a choice without naming a variant:
// `Observation.value[x].system`. translate() keeps such rows under the key `value[x]`.
// They say which type they are about only when the choice is narrowed to ONE type — then
// they are rules of that variant. With several types allowed the rows are ambiguous (a
// `comparator` is required of a Quantity, not of a CodeableConcept; FHIR wants a type
// slice there): they are not applied, and the result says so. DESIGN.md §9.4.
function addSharedChoiceRules(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  choice: string,
  variant: string,
  add: (o: SchemaNode, name: string, child: FHIRSchemaElement) => unknown,
): void {
  const shared = `${choice}[x]`;
  const holders = schemaSet.filter((o) => o.el.elements?.[shared] !== undefined);
  if (holders.length === 0) return;
  let allowed: string[] | undefined;
  for (const o of schemaSet) {
    const choices = o.el.elements?.[choice]?.choices;
    if (!Array.isArray(choices)) continue;
    allowed = allowed === undefined ? [...choices] : allowed.filter((v) => choices.includes(v));
  }
  const single = allowed?.length === 1 && allowed[0] === variant;
  for (const o of holders) {
    const child = o.el.elements?.[shared] as FHIRSchemaElement;
    if (single) add(o, shared, child);
    else noteNotChecked(ctx, addressOf(ctx, 'choice', o, shared));
  }
}

// An element with `elementReference` (FHIR `contentReference`) has the CONTENT of another
// element and its own place: `Consent.provision.provision` is a list of what
// `Consent.provision` is one of. So the node becomes two (DESIGN.md §5.15):
//
//   - the content of the target — its type, children and invariants, at the target's
//     address — without the target's cardinality, which is about the target's own place;
//   - what the element states itself — `array`, `min`, `max`, its own invariants — at
//     its own address.
//
// The content comes first: it is the node the type of the value is read from.

type Referring = FHIRSchemaElement & { elementReference?: FHIRSchemaElementReference };

function refersElsewhere(el: FHIRSchemaElement): boolean {
  const ref = (el as Referring).elementReference;
  return ref !== undefined && (ref.schema !== undefined || ref.profile !== undefined);
}

// How a reference to a node of a schema is named where one string is needed — the key of
// a rule \`profile\`, an \`expected\`: \`<schema>#<path>\`, or the schema alone.
export function refKey(ref: FHIRSchemaElementRef): string {
  return ref.path ? `${ref.schema}#${ref.path}` : ref.schema;
}

// The place a path names inside its schema: \`section:codeA.code\` → ['section:codeA', 'code'].
// Empty — the root: the schema as a whole. \`undefined\` — through a choice (\`value[x]\`),
// which a schema does not address this way.
export function placeOf(path: string | undefined): string[] | undefined {
  if (path === undefined || path === '') return [];
  const segments = path.split('.');
  return segments.some((segment) => segment.includes('[x]')) ? undefined : segments;
}

// What an element holds, without its place: no `array`, `min`, `max`.
function contentOf(derived: Derived, target: object): FHIRSchemaElement {
  let content = derived.contentOfTarget.get(target);
  if (!content) {
    const { array: _array, min: _min, max: _max, ...rest } = target as FHIRSchemaElement;
    content = rest as FHIRSchemaElement;
    derived.contentOfTarget.set(target, content);
  }
  return content;
}

// The same of an element of a profile a value is held to. Its slicing stays behind too:
// slices divide the list at the element's own place, and the value is one item of
// another list. (A reference that names a slice — `…#X.y:slice` — gets that slice.)
function contentWithoutSlicing(derived: Derived, target: object): FHIRSchemaElement {
  let content = derived.contentOfHeldTo.get(target);
  if (!content) {
    content = stripArrayAndSlicing(contentOf(derived, target));
    derived.contentOfHeldTo.set(target, content);
  }
  return content;
}

// What an element states itself, without the references that were followed.
function ownOf(derived: Derived, el: FHIRSchemaElement): FHIRSchemaElement {
  let own = derived.ownOfReferrer.get(el);
  if (!own) {
    const { elementReference: _reference, ...rest } = el as Referring;
    own = rest as FHIRSchemaElement;
    derived.ownOfReferrer.set(el, own);
  }
  return own;
}

// The set with every reference followed. For each node that refers elsewhere, in this
// order: the content of the element it refers to, what it states itself, the content of
// the element of a profile it is held to — and whatever those refer to in turn. A
// definition is taken once, which is also what ends a cycle of references. `path`: the
// value being validated, for a reference that cannot be followed; absent — say nothing.
export async function resolveElementReferences(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path?: (string | number)[],
): Promise<SchemaNode[]> {
  if (!schemaSet.some((o) => refersElsewhere(o.el))) return schemaSet;
  const out: SchemaNode[] = [];
  // A node of the set keeps its place: it is never added as the mere content of itself.
  const given = new Set(schemaSet.map((o) => o.def));
  const followed = new Set<object>();
  const add = async (o: SchemaNode): Promise<void> => {
    if (!refersElsewhere(o.el)) {
      addNode(out, o);
      return;
    }
    const own = { ...o, el: ownOf(ctx.derived, o.el) };
    if (followed.has(o.def)) {
      addNode(out, own);
      return;
    }
    followed.add(o.def);
    const target = await elementReferenceTarget(ctx, o);
    if (target && !given.has(target.def)) await add(target);
    addNode(out, own);
    for (const node of await elementProfileTargets(ctx, o, path)) {
      if (!given.has(node.def)) await add(node);
    }
  };
  for (const o of schemaSet) await add(o);
  return out;
}

// `elementReference: { schema, path: item }` — the element \`item\` of that schema.
async function elementReferenceTarget(ctx: Ctx, o: SchemaNode): Promise<SchemaNode | undefined> {
  const ref = (o.el as Referring).elementReference;
  if (ref?.schema === undefined) return undefined;
  const segments = placeOf(ref.path);
  if (!segments || segments.length === 0) return undefined;
  const schema = await ctx.resolve(ref.schema, o.owner);
  if (!schema) return undefined;
  const target = elementById(ctx.derived, schema, segments);
  if (!target) return undefined;
  const at = segments.join('.');
  return {
    el: contentOf(ctx.derived, target),
    def: target,
    origins: [
      {
        parent: o,
        step: { step: 'elementReference', schema: schema.url ?? ref.schema, path: at },
      },
    ],
    source: o.source,
    declared: schema.url,
    at,
    owner: schema,
  };
}

// The element at this place (`section.section`, `component:Flow.code`) in one schema: `undefined` when the schema says nothing about it.
function elementById(derived: Derived, schema: FHIRSchema, segments: string[]): object | undefined {
  let cursor: FHIRSchemaElement | undefined = schema as unknown as FHIRSchemaElement;
  for (const segment of segments) {
    const colon = segment.indexOf(':');
    const name = colon < 0 ? segment : segment.slice(0, colon);
    const child: FHIRSchemaElement | undefined = asWalked(derived, name, cursor.elements?.[name]);
    if (!child || typeof child !== 'object') return undefined;
    cursor = child;
    if (colon >= 0) {
      const sliced = child as { slicing?: { slices?: Record<string, SliceDef> } };
      const slice: FHIRSchemaElement | undefined =
        sliced.slicing?.slices?.[segment.slice(colon + 1)]?.schema;
      if (!slice || typeof slice !== 'object') return undefined;
      cursor = slice;
    }
  }
  return cursor;
}

// \`elementReference.profile: { schema, path }\` (the FHIR extension
// \`contentReferenceProfile\`): the value is validated against that element of that profile
// as well — its content, as the profile and every schema it is based on state it. This is
// how a profile carries a rule to every depth of a nested element (DESIGN.md §5.15).
//
// A profile that leads nowhere is a fault of the profile, reported on the data it left
// unjudged: fs703, once per validation for each such row.
async function elementProfileTargets(
  ctx: Ctx,
  o: SchemaNode,
  path: (string | number)[] | undefined,
): Promise<SchemaNode[]> {
  const ref = (o.el as Referring).elementReference?.profile;
  if (ref === undefined) return [];
  const key = refKey(ref);
  // Addressed like every rule \`profile\`: by key — \`<schema>#<path>\`.
  const rule: RuleAddress = { rule: 'profile', key };
  ctx.ruleNodes.set(rule, [o]);
  if (isSkipped(ctx.config, rule)) {
    if (path) noteNotChecked(ctx, rule);
    return [];
  }
  const fail = (message: string): SchemaNode[] => {
    const seen = `${o.declared ?? ''}\u0000${o.at ?? ''}\u0000${key}`;
    if (!path || ctx.elementProfilesNotResolved.has(seen)) return [];
    ctx.elementProfilesNotResolved.add(seen);
    addIssue(ctx, {
      code: FS.ELEMENT_PROFILE_NOT_RESOLVED,
      path,
      schema: o.source,
      rule,
      expected: key,
      message,
    });
    return [];
  };

  const url = ref.schema;
  const profile =
    o.owner && (url === o.owner.url || url === `${o.owner.url}|${o.owner.version}`)
      ? o.owner
      : await ctx.resolve(url, o.owner);
  // A value the converter could not read as \`<profile>#<element id>\` is kept as written,
  // as the schema: no schema has that address.
  if (!profile) return fail(`the profile ${url} is not found`);

  const segments = placeOf(ref.path);
  if (segments === undefined || segments.length === 0) {
    // The root of a profile, or an element of a choice: not an element a schema
    // addresses this way. Nothing is applied, and the result says so.
    if (path) noteNotChecked(ctx, rule);
    return [];
  }
  const nodes = await nodesOfProfileElement(ctx, o, profile, segments, 'elementReferenceProfile');
  if (nodes.length === 0) {
    return fail(`the profile ${profile.url ?? url} has no element ${ref.path}`);
  }
  return nodes;
}

// One element of a profile, as the profile and every schema it is based on state it, the
// base first: what the element holds, without its place and its slicing. Empty when none
// of them says anything about it.
export async function nodesOfProfileElement(
  ctx: Ctx,
  o: SchemaNode,
  profile: FHIRSchema,
  segments: string[],
  step: 'elementReferenceProfile' | 'typeProfile',
): Promise<SchemaNode[]> {
  const chain = (await basesOfSchema(ctx, profile)).chain.reverse();
  const at = segments.join('.');
  const nodes: SchemaNode[] = [];
  for (const schema of chain) {
    const target = elementById(ctx.derived, schema, segments);
    if (!target) continue;
    nodes.push({
      el: contentWithoutSlicing(ctx.derived, target),
      def: target,
      origins: [{ parent: o, step: { step, schema: schema.url ?? profile.url ?? '', path: at } }],
      source: o.source,
      declared: schema.url,
      at,
      owner: schema,
    });
  }
  return nodes;
}

export async function expandTypeSchemas(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  path: (string | number)[],
  choice?: ProfileChoice,
): Promise<SchemaNode[]> {
  const out: SchemaNode[] = [...schemaSet];
  for (const o of schemaSet) {
    const type = fhirTypeOf(o.el);
    if (!type || isPrimitiveType(type) || PRIMITIVE_TYPES.has(type)) continue;
    // SchemaLookup named complex type into its element-def.
    const sch = await ctx.resolve(type, o.owner);
    if (!sch) {
      const rule: RuleAddress = { rule: 'profile', key: type };
      ctx.ruleNodes.set(rule, [o]);
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        path,
        schema: o.source,
        rule,
        ...(await notFound(ctx, type, o.owner)),
      });
      continue;
    }
    // The type's chain too. A type already in the set (two elements of the
    // same type, or a resource reached both by its type and by `resourceType`)
    // is not added again.
    const step: SchemaStep = { step: 'type', schema: sch.url ?? type };
    await collectChain(ctx, sch, o.source, out, new Set(), { parent: o, step });
  }
  await addTypeProfiles(ctx, schemaSet, out, path, choice);
  return out;
}

// ─── children only a profile names ───────────────────────────────────────────

// A profile constrains the elements its type has; it cannot add one. A row that names a
// child the type does not have (`Patient.dateOfBirth`, `Patient.contact.nickname`) is a
// mistake of the profile, and says nothing about the data: the Java validator does not
// apply it — the child is not required, and a value under that name is an unknown
// property. So where the definition of the type is at hand, a child that only profiles
// name is taken out of them. DESIGN.md §5.16.
//
// Left as they are: a logical model (it may be written as a constraint on `Element` and
// still define its elements), the key of the rows shared by a choice (`value[x]`), and a
// variant under a parent the type does have — that is how a profile states the types of
// a choice or of a resource slot.

const narrows = (o: SchemaNode): boolean =>
  o.owner?.derivation === 'constraint' && o.owner.kind !== 'logical';

export function withoutUndefinedChildren(ctx: Ctx, schemaSet: SchemaNode[]): SchemaNode[] {
  let defining: SchemaNode[] | undefined;
  let out: SchemaNode[] | undefined;
  for (let i = 0; i < schemaSet.length; i++) {
    const o = schemaSet[i] as SchemaNode;
    if (!narrows(o)) continue;
    const elements = o.el.elements;
    const required = o.el.required;
    if (!elements && !required?.length) continue;
    defining ??= schemaSet.filter((n) => !narrows(n) && n.el.elements !== undefined);
    // The type is not known here (its schema was not found): nothing to compare with.
    if (defining.length === 0) return schemaSet;
    const defined = (name: string) =>
      (defining as SchemaNode[]).some((n) => name in (n.el.elements as object));

    let unknown: string[] | undefined;
    for (const name of new Set([...Object.keys(elements ?? {}), ...(required ?? [])])) {
      if (name.endsWith('[x]') || defined(name)) continue;
      const parent = elements?.[name]?.choiceOf;
      if (typeof parent === 'string' && defined(parent)) continue;
      unknown ??= [];
      unknown.push(name);
    }
    if (!unknown) continue;

    // The row is not applied, and the result says so for the rule that would have
    // spoken about data without the child.
    for (const name of unknown) {
      if (required?.includes(name)) noteNotChecked(ctx, addressOf(ctx, 'required', o, name));
    }
    const key = unknown.join('\u0000');
    let known = ctx.derived.withoutChildren.get(o.el);
    if (!known) {
      known = new Map();
      ctx.derived.withoutChildren.set(o.el, known);
    }
    let el = known.get(key);
    if (!el) {
      const gone = new Set(unknown);
      el = { ...o.el };
      if (elements) {
        el.elements = Object.fromEntries(Object.entries(elements).filter(([n]) => !gone.has(n)));
      }
      if (required) el.required = required.filter((n) => !gone.has(n));
      known.set(key, el);
    }
    out ??= [...schemaSet];
    const node = { ...o, el };
    out[i] = node;
    // Still a node of the place the resource sits in (DESIGN.md §5.13).
    if (ctx.slot?.nodes.has(o)) ctx.slot.nodes.add(node);
  }
  return out ?? schemaSet;
}
