// Bindings: which coded values are asked of terminology.

import type { RuleAddress } from './config.js';
import { levelFor } from './config.js';
import type { Deferred, DeferredCode } from './deferred.js';
import { fhirTypeOf, pickType } from './element-types.js';
import { FS } from './errors.js';
import { fhirVersionOf } from './extensions.js';
import { valueAt } from './primitive-fields.js';
import { pinned } from './profiles.js';
import { defer } from './run.js';
import { inheritedPart } from './slicing.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, addressOf, ruleOff } from './state.js';

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── terminology bindings ────────────────────────────────────────────────

type Binding = { strength?: string; valueSet?: string };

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
    if (!b?.valueSet || !b.strength) continue;
    // Examples are never validated; a strength that is none of the four says nothing.
    if (b.strength !== 'required' && b.strength !== 'extensible' && b.strength !== 'preferred') {
      continue;
    }
    const rule = addressOf(ctx, 'binding', o);
    if (ruleOff(ctx, rule)) continue;
    if (await bindingExcepted(ctx, o, b.valueSet, value)) continue;
    const item: Deferred = {
      type: 'terminology',
      path,
      value,
      // The manifest (`settings.versions`) may say which version of the value set is meant.
      valueSet: pinned(ctx.config.versions, b.valueSet),
      strength: b.strength,
      rule,
    };
    const valueType = fhirTypeOf(o.el) ?? pickType(schemaSet);
    if (valueType) item.valueType = valueType;
    if (o.source) item.schema = o.source;
    const level = levelFor(ctx.config, rule);
    if (level) item.severity = level;
    defer(ctx, item);
    if (value && typeof value === 'object') ctx.boundValues.add(value);
  }
}

// A Coding no binding judges — none, or an example one — is checked against its own code
// system: the code is there, the display is one the system has for it. As the Java
// validator does (checkCodedElement): a CodeableConcept is judged through its codings.
// Coding.system has to be an absolute reference: http:, https: or urn:, as the Java
// validator has it (TERMINOLOGY_TX_SYSTEM_RELATIVE). Checked in the walk, bound or not; a
// coding with a relative system is not asked about. DESIGN.md §5.21.
export function checkCodeSystemAddress(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): boolean {
  if (pickType(schemaSet) !== 'Coding' || !value || typeof value !== 'object') return true;
  const { system, code } = value as { system?: unknown; code?: unknown };
  // Without a code there is nothing to look up, and Java says nothing either.
  if (typeof system !== 'string' || typeof code !== 'string') return true;
  if (/^(https?|urn):/.test(system)) return true;
  addIssue(ctx, {
    code: FS.RELATIVE_CODE_SYSTEM,
    path: [...path, 'system'],
    rule: { rule: 'code' },
    expected: 'an absolute reference (http:, https:, urn:)',
    got: system,
  });
  return false;
}

export function deferCode(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  value: unknown,
  path: (string | number)[],
): void {
  if (pickType(schemaSet) !== 'Coding' || !value || typeof value !== 'object') return;
  const coding = value as {
    system?: unknown;
    code?: unknown;
    version?: unknown;
    display?: unknown;
  };
  if (typeof coding.system !== 'string' || typeof coding.code !== 'string') return;
  if (ctx.boundValues.has(value)) return;
  // A coding of a CodeableConcept a binding judges.
  if (path.length >= 2 && path[path.length - 2] === 'coding') {
    const concept = valueAt(ctx.resource, path.slice(0, -2));
    if (concept && typeof concept === 'object' && ctx.boundValues.has(concept)) return;
  }
  const rule: RuleAddress = { rule: 'code' };
  if (ruleOff(ctx, rule)) return;
  const asked: DeferredCode['value'] = { system: coding.system, code: coding.code };
  if (typeof coding.version === 'string') asked.version = coding.version;
  if (typeof coding.display === 'string') asked.display = coding.display;
  const item: DeferredCode = { type: 'code', path, value: asked, rule };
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
