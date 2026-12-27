// Bindings: which coded values are asked of terminology.

import { additionalBindings } from '../converter/binding.js';
import type { RuleAddress } from './config.js';
import { levelFor } from './config.js';
import type { Deferred, DeferredCode } from './deferred.js';
import { fhirTypeOf, pickType } from './element-types.js';
import { FS } from './errors.js';
import { fhirVersionOf } from './extensions.js';
import { basesOfSchema, pinned } from './profiles.js';
import { defer } from './run.js';
import { inheritedPart } from './slicing.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, addressOf, ruleOff } from './state.js';

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── terminology bindings ────────────────────────────────────────────────

type Binding = { strength?: string; valueSet?: string; additional?: unknown; extension?: unknown };
type Strength = 'required' | 'extensible' | 'preferred';

// Examples are never validated; a strength that is none of the four says nothing.
const isStrength = (strength: unknown): strength is Strength =>
  strength === 'required' || strength === 'extensible' || strength === 'preferred';

// The purpose of an additional binding that is a rule for an instance, and the strength it
// is checked with (FHIR, additional-binding-purpose: maximum is "a required binding, for
// use when the binding strength is extensible or preferred"; required, extensible and
// preferred are bindings of that strength "in addition to the base binding"). The other
// purposes — minimum, candidate, current, ui, starter, component — say nothing of a value.
const ADDITIONAL_STRENGTH: Record<string, Strength> = {
  maximum: 'required',
  required: 'required',
  extensible: 'extensible',
  preferred: 'preferred',
};

export const bindingOf = (node: SchemaNode): Binding | undefined =>
  (node.el as { binding?: Binding }).binding;

// The binding a node states, completed along the base chain: a profile may restate only
// the strength of a binding (`extensible` over the base's `example`) and leave the value
// set to its base. The rule is the profile's — its strength, its address — with the
// inherited value set.
export async function effectiveBinding(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
): Promise<Binding | undefined> {
  const own = bindingOf(o);
  if (!own || own.valueSet) return own;
  const valueSet = await inheritedPart(ctx, schemaSet, o, (node) => bindingOf(node)?.valueSet);
  return valueSet === undefined ? own : { ...own, valueSet };
}

export async function deferBindings(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): Promise<void> {
  for (const o of schemaSet) {
    const b = await effectiveBinding(ctx, schemaSet, o);
    if (!b) continue;
    const asked: { valueSet: string; strength: Strength; additional?: true }[] = [];
    if (b.valueSet && isStrength(b.strength)) {
      asked.push({ valueSet: b.valueSet, strength: b.strength });
    }
    for (const entry of await additionalOf(ctx, schemaSet, o)) asked.push(entry);
    if (asked.length === 0) continue;
    const rule = addressOf(ctx, 'binding', o);
    if (ruleOff(ctx, rule)) continue;
    const valueType = fhirTypeOf(o.el) ?? pickType(schemaSet);
    for (const one of asked) {
      if (await bindingExcepted(ctx, o, one.valueSet, value)) continue;
      // The manifest (`settings.versions`) may say which version of the value set is meant.
      const valueSet = pinned(ctx.config.versions, one.valueSet);
      if (one.strength === 'required' && valueType === 'CodeableConcept' && lacksCoding(value)) {
        // No engine is needed to know the answer, so none is asked.
        addIssue(ctx, {
          code: FS.INVALID_CODE_FOR_BINDING,
          path,
          rule,
          ...(o.source ? { schema: o.source } : {}),
          expected: valueSet,
          got: value,
        });
        continue;
      }
      const item: Deferred = {
        type: 'terminology',
        path,
        value,
        valueSet,
        strength: one.strength,
        rule,
      };
      if (valueType) item.valueType = valueType;
      if (o.source) item.schema = o.source;
      const level = levelFor(ctx.config, rule);
      if (level) item.severity = level;
      defer(ctx, item);
      // An additional binding is "in addition": alone it does not make the value a bound
      // one, so a Coding under it is still asked about its own code system.
      if (!one.additional && value && typeof value === 'object') {
        ctx.own.bound.add(JSON.stringify(path));
      }
    }
  }
}

// "The following rules apply when required bindings are used with the CodeableConcept
// datatype: at least one Coding element SHALL be present … text can be provided as well …
// but is not an acceptable substitute for the required code" (FHIR, terminologies). A
// concept without a coding fails a required binding whatever the value set holds. A value
// of another shape (not an object, `coding` not a list) is a finding of its own and is
// asked as before.
function lacksCoding(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const coding = (value as { coding?: unknown }).coding;
  return Array.isArray(coding) ? coding.length === 0 : coding == null;
}

// The additional bindings of a node that are checked: with a value set, a purpose that is
// a rule for an instance, and no usage context — whether a context applies is "usually
// outside the resource" (FHIR), so a binding for a context is not checked. `any` is not
// read. An entry with a key that a schema derived from this one states again for the same
// value — at the element, or at a slice of it the value is in — is replaced by that one
// (as the snapshot merge does), not checked beside it.
async function additionalOf(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
): Promise<{ valueSet: string; strength: Strength; additional: true }[]> {
  const out: { valueSet: string; strength: Strength; additional: true }[] = [];
  for (const entry of additionalBindings(bindingOf(o))) {
    const { purpose, valueSet, usage, key } = entry;
    if (typeof valueSet !== 'string' || typeof purpose !== 'string') continue;
    if (!Object.hasOwn(ADDITIONAL_STRENGTH, purpose)) continue;
    if (Array.isArray(usage) && usage.length > 0) continue;
    if (typeof key === 'string' && (await replaced(ctx, schemaSet, o, key))) continue;
    out.push({ valueSet, strength: ADDITIONAL_STRENGTH[purpose] as Strength, additional: true });
  }
  return out;
}

async function replaced(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  o: SchemaNode,
  key: string,
): Promise<boolean> {
  if (!o.owner) return false;
  for (const node of schemaSet) {
    if (!node.owner || node.owner === o.owner) continue;
    if (!additionalBindings(bindingOf(node)).some((entry) => entry.key === key)) continue;
    if ((await basesOfSchema(ctx, node.owner)).chain.includes(o.owner)) return true;
  }
  return false;
}

// A Coding no binding judges — none, or an example one — is checked against its own code
// system: the code is there, the display is one the system has for it. As the Java
// validator does (checkCodedElement): a CodeableConcept is judged through its codings.
// A Quantity names a code of a code system the same way, by `system` and `code` — a unit
// of UCUM, a currency — and is asked about it too (Java: checkQuantity). Its `unit` is how
// a person reads the amount, not a display of the code: it is not part of the question.
// DESIGN.md §5.21.
const CODED = new Set(['Coding', 'Quantity']);

type Coded = { value: Record<string, unknown>; system: string; code: string };

// The value as a code of a code system: it has a system and a code, and its type is one of
// CODED or is based on one (Age, Duration, Count and Distance are Quantities). Without a
// code there is nothing to look up, and Java says nothing either.
export async function codedValue(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
): Promise<Coded | undefined> {
  if (!value || typeof value !== 'object') return undefined;
  const held = value as Record<string, unknown>;
  const { system, code } = held;
  if (typeof system !== 'string' || typeof code !== 'string') return undefined;
  const node = schemaSet.find((o) => o.el.type);
  const named = node ? fhirTypeOf(node.el) : undefined;
  if (!node || named === undefined) return undefined;
  // The name is enough for a Coding and a Quantity; the definition is read only to learn
  // what another type is based on.
  if (!CODED.has(named)) {
    const schema = await ctx.resolve(named, node.owner);
    if (!schema) return undefined;
    const { chain } = await basesOfSchema(ctx, schema);
    if (!chain.some((base) => base.type !== undefined && CODED.has(base.type))) return undefined;
  }
  return { value: held, system, code };
}

// The system has to be an absolute reference: http:, https: or urn:, as the Java validator
// has it (TERMINOLOGY_TX_SYSTEM_RELATIVE). Checked in the walk, bound or not; a value with
// a relative system is not asked about. DESIGN.md §5.21.
export function checkCodeSystemAddress(ctx: Ctx, coded: Coded, path: (string | number)[]): boolean {
  if (/^(https?|urn):/.test(coded.system)) return true;
  addIssue(ctx, {
    code: FS.RELATIVE_CODE_SYSTEM,
    path: [...path, 'system'],
    rule: { rule: 'code' },
    expected: 'an absolute reference (http:, https:, urn:)',
    got: coded.system,
  });
  return false;
}

export function deferCode(ctx: Ctx, coded: Coded, path: (string | number)[]): void {
  // A binding judges the value at this place: its answer is the answer.
  if (ctx.own.bound.has(JSON.stringify(path))) return;
  const rule: RuleAddress = { rule: 'code' };
  if (ruleOff(ctx, rule)) return;
  const asked: DeferredCode['value'] = { system: coded.system, code: coded.code };
  const { version, display } = coded.value;
  if (typeof version === 'string') asked.version = version;
  if (typeof display === 'string') asked.display = display;
  const item: DeferredCode = { type: 'code', path, value: asked, rule };
  // A coding of a CodeableConcept a binding judges waits for that binding: a concept the
  // binding finds in its value set is answered for, any other leaves the coding unjudged.
  if (path.length >= 2 && path[path.length - 2] === 'coding') {
    const concept = path.slice(0, -2);
    if (ctx.own.bound.has(JSON.stringify(concept))) item.within = concept;
  }
  const level = levelFor(ctx.config, rule);
  if (level) item.severity = level;
  defer(ctx, item);
}

// A value an entry of bindingExceptions (DEFAULT_CONFIG) says is not asked of this value
// set under this element: by default xml | json | ttl in CapabilityStatement.format before
// R6. Any other binding of the element still applies.
async function bindingExcepted(
  ctx: Ctx,
  o: SchemaNode,
  valueSet: string,
  value: unknown,
): Promise<boolean> {
  if (typeof value !== 'string') return false;
  const url = valueSet.split('|')[0];
  for (const e of ctx.config.bindingExceptions) {
    if (e.valueSet !== url || o.at !== e.path || o.owner?.type !== e.type) continue;
    if (!e.values.includes(value)) continue;
    if (e.beforeFhirVersion !== undefined) {
      const version = await fhirVersionOf(ctx);
      if (version !== undefined && Number.parseInt(version, 10) >= Number(e.beforeFhirVersion)) {
        continue;
      }
    }
    return true;
  }
  return false;
}
