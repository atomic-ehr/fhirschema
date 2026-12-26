// Extensions: the definition of one, modifier or not, where it may stand.

import { MAX_BASES } from '../converter/bases.js';
import { coreUrl, isAbsoluteUri } from '../converter/core-url.js';
import type { FHIRSchema } from '../converter/types.js';
import type { RuleAddress } from './config.js';
import { matchesUrl } from './config.js';
import { fhirpathNodeOf, isFHIRPathTruthy } from './constraints.js';
import { fhirTypeOf } from './element-types.js';
import { FS } from './errors.js';
import {
  contextsAsUsed,
  contextText,
  hasVersionRange,
  inVersionRange,
  versionRangeText,
  withoutChoiceMark,
} from './extension-context.js';
import { valueAt } from './primitive-fields.js';
import { isPrimitiveType } from './primitives.js';
import { addSchemas, basesOfSchema, notFound, splitCanonical } from './profiles.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, noteNotChecked, ruleOff } from './state.js';
import type { IssueSeverity } from './types.js';

// An extension whose definition is not loaded, and that is let through all the same: a
// domain the caller allows, an example url with allowExampleExtensions, an url of
// extensionsWithoutDefinition. The lists are configuration (DEFAULT_CONFIG), not code.
function unknownExtensionAllowed(ctx: Ctx, url: string): boolean {
  const domains = ctx.settings.allowedExtensionDomains ?? [];
  if (domains.includes('any')) return true;
  if (domains.some((domain) => url.startsWith(domain))) return true;
  if (ctx.settings.allowExampleExtensions === true) {
    if (matchesUrl(ctx.config.exampleExtensionUrls, url)) return true;
  }
  return matchesUrl(ctx.config.extensionsWithoutDefinition, url);
}

// Extension URL dereferencing: when this scope is an Extension carrying an
// absolute `url` (any scheme — `http://…`, `urn:uuid:…`, `urn:oid:…`; isAbsoluteUri), pull its definition by URL and apply as extra schemaSet
// (so e.g. us-core-race sub-extensions validate). Short bare URLs (sub-extension
// names like "species") are NOT resolved — they collide with the resolver's
// `name` index and would deref to unrelated canonicals.
export async function handleExtension(
  ctx: Ctx,
  expanded: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<SchemaNode[]> {
  if (typeof obj.url !== 'string' || !isAbsoluteUri(obj.url)) return expanded;
  // The `extension` rule is addressed by the extension's url. Skipped: the
  // definition is not looked up and only the base Extension shape is checked.
  const rule: RuleAddress = { rule: 'extension', key: obj.url };
  if (ruleOff(ctx, rule)) return expanded;
  // `Extension.url` is a uri, not a canonical: the data does not say which version of the
  // definition it means. The profiles may: a slice the item is in names the extension as
  // `url|version` (`type.profile`), and then that version is asked for — nothing else is put
  // in its place. Every version so named is asked for and applied: two profiles that pin
  // two versions both hold, whatever their order. Without a pin the manifest
  // (`settings.versions`) may say. Asked through `ctx.resolve` either way: what comes back
  // is checked against what was asked.
  const manifest = ctx.config.versions.get(obj.url);
  const pins = versionsOfSlices(expanded, obj.url);
  const asked = pins.length ? pins : [manifest === undefined ? obj.url : `${obj.url}|${manifest}`];
  const definitions: FHIRSchema[] = [];
  let unknown = false;
  for (const ref of asked) {
    const extSchema = await ctx.resolve(ref);
    if (extSchema) {
      definitions.push(extSchema);
      continue;
    }
    if (ref !== obj.url) {
      const what = await notFound(ctx, ref);
      if (what.got !== undefined) {
        addIssue(ctx, {
          code: FS.PROFILE_NOT_FOUND,
          path,
          rule: { rule: 'profile', key: obj.url },
          ...what,
        });
        continue;
      }
    }
    unknown = true;
  }
  if (unknown) {
    // Opportunistic: definition not available → warn (not error) and leave the
    // content unvalidated. (Bare sub-extension names are excluded above.)
    const severity =
      ctx.settings.errorOnUnknownExtension === true && !unknownExtensionAllowed(ctx, obj.url)
        ? 'error'
        : 'warning';
    addIssue(ctx, { code: FS.UNKNOWN_EXTENSION, severity, path, rule, got: obj.url });
  }
  if (definitions.length === 0) return expanded;
  const out = [...expanded];
  // Every version is judged. Two versions that say the same of this place (the same
  // contexts, the same slot) find the same thing: it is said once. What differs — another
  // list of contexts — is another finding and stays.
  const before = ctx.issues.length;
  for (const extSchema of definitions) {
    await checkExtensionModifier(ctx, extSchema, obj.url, path, rule);
    await checkExtensionContext(ctx, extSchema, obj, path, rule);
    await addSchemas(ctx, extSchema, extSchema.url, out, 'extension');
  }
  if (definitions.length > 1) {
    const said = new Set<string>();
    const found = ctx.issues.splice(before).filter((issue) => {
      const text = JSON.stringify(issue);
      if (said.has(text)) return false;
      said.add(text);
      return true;
    });
    ctx.issues.push(...found);
  }
  return out;
}

// The extension as the slices the item is in name it, where they pin a version: every
// distinct `url|version` stated, in the order of the statements.
function versionsOfSlices(nodes: SchemaNode[], url: string): string[] {
  const pins: string[] = [];
  for (const node of nodes) {
    const stated = (node.el as { url?: unknown }).url;
    if (typeof stated !== 'string') continue;
    const named = splitCanonical(stated);
    if (named.url === url && named.version !== undefined && !pins.includes(stated)) {
      pins.push(stated);
    }
  }
  return pins;
}

// A modifier extension stands in `modifierExtension`, any other in `extension` (fs1108, as
// Java EXTENSION_EXT_MODIFIER_Y / _N): the definition says which it is — `isModifier` of its
// root element, or of the nearest base that states it (a profile of an extension need not
// restate it). Every extension with a definition is judged, a nested one with an absolute
// url too (`extension.0.extension.0`, DESIGN.md §5.18 "Modifier slot"); a bare sub-extension
// name has no definition and does not get here.
async function checkExtensionModifier(
  ctx: Ctx,
  definition: FHIRSchema,
  url: string,
  path: (string | number)[],
  rule: RuleAddress,
): Promise<void> {
  const slot = path[path.length - 2];
  if (slot !== 'extension' && slot !== 'modifierExtension') return;
  const inModifierSlot = slot === 'modifierExtension';
  const modifier = await isModifierExtension(ctx, definition);
  // The base chain is broken or loops (an issue of its own says so): whether it is a
  // modifier is not known, and the reason says which.
  if (typeof modifier === 'string') return noteNotChecked(ctx, rule, modifier);
  if (modifier === inModifierSlot) return;
  addIssue(ctx, {
    code: FS.EXTENSION_MODIFIER_MISMATCH,
    path,
    rule,
    expected: inModifierSlot ? 'extension' : 'modifierExtension',
    got: slot,
    message: inModifierSlot
      ? `the extension ${url} is not a modifier: it stands in extension, not modifierExtension`
      : `the extension ${url} is a modifier: it stands in modifierExtension, not extension`,
  });
}

// `isModifier` of an extension definition: its own, or of the nearest base that states it.
// `false` only when the chain of bases ends normally without stating it; a string (the
// reason) when a base is not found, the chain loops or is too long — then it is not known.
async function isModifierExtension(ctx: Ctx, definition: FHIRSchema): Promise<boolean | string> {
  const { chain, end } = await basesOfSchema(ctx, definition);
  const stated = chain.find((s) => s.isModifier !== undefined);
  if (stated) return stated.isModifier === true;
  if (end === 'root') return false;
  if (end === 'missing') return 'the base of the extension is not found';
  if (end === 'loop') return 'the base chain of the extension loops';
  return `the extension has more than ${MAX_BASES} bases`;
}

// ─── where an extension may be used ──────────────────────────────────────────

// The definition of an extension says where it may stand (`context`), under which
// condition (`contextInvariant`) and, sometimes, for which versions of FHIR. Checked for
// every extension whose definition is found. DESIGN.md §5.18.
//
//  - fs1105: the definition is for other versions of FHIR than the one of the resource;
//  - fs1103: no context allows the element the extension stands on;
//  - fs1104: a context does, but a `contextInvariant` is not true there.
//
// All three are at the extension, rule `extension`, key — its url; warnings for a
// cross-version extension. What cannot be judged is not an error: the rule is listed as
// not checked (`unjudged` below says when).
async function checkExtensionContext(
  ctx: Ctx,
  definition: FHIRSchema,
  extension: Record<string, unknown>,
  path: (string | number)[],
  rule: RuleAddress,
): Promise<void> {
  const stated = definition.context;
  if (!stated || stated.length === 0) return;
  const slot = path[path.length - 2];
  if (slot !== 'extension' && slot !== 'modifierExtension') return;
  const hostPath = path.slice(0, -2);
  const host = valueAt(ctx.resource, hostPath);
  if (host === null || typeof host !== 'object') return;
  const lastKey = [...hostPath].reverse().find((segment) => typeof segment === 'string');
  const inShadow = typeof lastKey === 'string' && lastKey.startsWith('_');
  const nodes = (inShadow ? ctx.shadowOf : ctx.nodesOf).get(host);
  // The element was not walked with a schema: what it is is not known.
  if (!nodes) return noteNotChecked(ctx, rule);

  const url = extension.url as string;
  const severity: IssueSeverity | undefined = matchesUrl(ctx.config.crossVersionExtensions, url)
    ? 'warning'
    : undefined;
  const places = placesOf(ctx, hostPath, nodes);
  if ([...places].some((place) => ctx.config.freeExtensionPlaces.has(place))) return;

  const version = await fhirVersionOf(ctx);
  let unjudged = false;
  if (hasVersionRange(definition)) {
    // Which version this is is not known: the range is not judged, wherever the
    // extension stands.
    if (version === undefined) noteNotChecked(ctx, rule);
    else if (!inVersionRange(version, definition)) {
      addIssue(ctx, {
        code: FS.EXTENSION_FHIR_VERSION,
        ...(severity && { severity }),
        path,
        rule,
        expected: versionRangeText(definition),
        got: version,
        message: `the extension is defined for FHIR ${versionRangeText(definition)}, the resource is FHIR ${version}`,
      });
    }
  }

  let allowed = false;
  const inForce: string[] = [];
  for (const context of contextsAsUsed(url, stated, version, ctx.config.extensionContexts)) {
    if (hasVersionRange(context)) {
      // Which version this is is not known: the context may or may not be in force.
      if (version === undefined) {
        unjudged = true;
        continue;
      }
      if (!inVersionRange(version, context)) continue;
    }
    inForce.push(contextText(context));
    const verdict = await contextAllows(ctx, context, host, hostPath, places, inShadow, rule);
    if (verdict === true) {
      allowed = true;
      break;
    }
    if (verdict === undefined) unjudged = true;
  }

  if (!allowed) {
    if (unjudged) return noteNotChecked(ctx, rule);
    addIssue(ctx, {
      code: FS.EXTENSION_NOT_ALLOWED_HERE,
      ...(severity && { severity }),
      path,
      rule,
      expected: inForce,
      got: [...places].sort(),
    });
    return;
  }

  for (const expression of definition.contextInvariant ?? []) {
    // The engine is given the element as the focus: a primitive element has no object
    // to give — that is not judged. `%extension` is the extension itself (FHIR: the
    // variable of a contextInvariant), given to the engine as a variable.
    if (!ctx.fhirpath || inShadow) {
      noteNotChecked(ctx, rule);
      continue;
    }
    let result: unknown[];
    try {
      result = await ctx.fhirpath.evaluate(
        expression,
        host,
        {
          resource: ctx.resource,
          rootResource: ctx.rootResource ?? ctx.resource,
          context: host,
          extension,
        },
        await fhirpathNodeOf(ctx, nodes),
      );
    } catch (e) {
      // The engine failed, not the data: said so, with why.
      reportNotEvaluated(ctx, rule, path, expression, e);
      continue;
    }
    if (isFHIRPathTruthy(result)) continue;
    addIssue(ctx, {
      code: FS.EXTENSION_CONTEXT_INVARIANT,
      ...(severity && { severity }),
      path,
      rule,
      expected: expression,
    });
    return;
  }
}

// An expression of an extension's definition the engine could not evaluate: fs602 (the
// engine failed, not the data), once per place and expression, with the engine's reason.
function reportNotEvaluated(
  ctx: Ctx,
  rule: RuleAddress,
  path: (string | number)[],
  expression: string,
  error: unknown,
): void {
  const seen = `${path.join('.')}\u0000${expression}`;
  if (ctx.notEvaluated.has(seen)) return;
  ctx.notEvaluated.add(seen);
  addIssue(ctx, {
    code: FS.INVARIANT_NOT_EVALUATED,
    severity: 'warning',
    path,
    rule,
    expected: expression,
    message: `${expression} was not evaluated: ${error instanceof Error ? error.message : String(error)}`,
  });
}

// Does this context allow the element? `undefined` — it cannot be told.
async function contextAllows(
  ctx: Ctx,
  context: { type: string; expression: string },
  host: object,
  hostPath: (string | number)[],
  places: Set<string>,
  inShadow: boolean,
  rule: RuleAddress,
): Promise<boolean | undefined> {
  if (context.type === 'extension') {
    // On the extension with that url, or on the value of one.
    const key = hostPath[hostPath.length - 1];
    const ofValue = typeof key === 'string' && /^_?value[A-Z]/.test(key);
    const holder = ofValue ? valueAt(ctx.resource, hostPath.slice(0, -1)) : host;
    return (holder as { url?: unknown } | null)?.url === context.expression;
  }

  if (context.type === 'fhirpath') {
    // The elements the expression selects in the resource; the element has to be one of
    // them.
    if (!ctx.fhirpath) return undefined;
    let selected: unknown[];
    try {
      selected = await ctx.fhirpath.evaluate(
        context.expression,
        ctx.resource,
        {
          resource: ctx.resource,
          rootResource: ctx.rootResource ?? ctx.resource,
          context: ctx.resource,
        },
        typeof ctx.currentResourceType === 'string' ? { type: ctx.currentResourceType } : undefined,
      );
    } catch (e) {
      // The engine failed, not the data: said so, with why; the context is not judged.
      reportNotEvaluated(ctx, rule, hostPath, context.expression, e);
      return undefined;
    }
    const objects = selected.filter((v) => v !== null && typeof v === 'object');
    // A primitive element comes back as its bare value: it cannot be told from another
    // element with the same value. Among objects only, it is not there.
    if (inShadow) return objects.length === selected.length ? false : undefined;
    if (objects.includes(host)) return true;
    // An expression that selects values, not elements (`type = 'composed-of'`), is a
    // condition: it does not say where.
    return objects.length === selected.length ? false : undefined;
  }

  if (context.type !== 'element') return undefined;
  let expression = context.expression;
  const hash = expression.indexOf('#');
  if (hash >= 0) {
    // `profile#Path`: only where the resource conforms to the profile — not judged,
    // unless the "profile" is the definition of the resource type itself.
    const profile = expression.slice(0, hash);
    if (profile !== coreUrl(ctx.currentResourceType ?? '')) return undefined;
    expression = expression.slice(hash + 1);
  }
  if (expression === 'Element' || expression === 'Any' || expression === 'Base') return true;
  if (expression === 'Resource' && host === ctx.resource) return true;
  if (places.has(withoutChoiceMark(expression))) return true;
  const first = expression.split('.')[0] as string;
  // Is the resource one of an interface, is a type the registry does not have this type:
  // neither can be told. A primitive type is known without a schema.
  if (ctx.config.interfaces.has(first)) return undefined;
  if (!isPrimitiveType(first) && !(await ctx.resolve(first))) return undefined;
  return false;
}

// What the element at `hostPath` is, in the words a context uses: its path from the
// resource type (`Patient.name.family`), its place in every schema it was walked with
// (`HumanName.family`, `DomainResource.text`) and its types (`string`, `HumanName`). A
// variant of a choice is there under both names: `Observation.valueQuantity` and
// `Observation.value`.
function placesOf(ctx: Ctx, hostPath: (string | number)[], nodes: SchemaNode[]): Set<string> {
  const places = new Set<string>();
  const strip = (at: string): string =>
    at
      .split('.')
      .map((segment) => segment.split(':')[0] as string)
      .join('.');
  for (const o of nodes) {
    const type = fhirTypeOf(o.el);
    if (typeof type === 'string') places.add(type);
    const of = o.owner?.type;
    if (typeof of !== 'string' || o.at === undefined) continue;
    const at = strip(o.at);
    places.add(at ? `${of}.${at}` : of);
    const choice = o.el.choiceOf;
    if (at && typeof choice === 'string') {
      const parent = at.includes('.') ? `${at.slice(0, at.lastIndexOf('.'))}.` : '';
      places.add(`${of}.${parent}${choice}`);
    }
  }

  // The path in the data, from the type of the resource.
  const type = ctx.currentResourceType;
  if (typeof type !== 'string') return places;
  let written = type;
  let named = type;
  let holder: unknown = ctx.resource;
  for (const segment of hostPath) {
    if (holder === null || typeof holder !== 'object') return places;
    if (typeof segment === 'string') {
      const key = segment.startsWith('_') ? segment.slice(1) : segment;
      let choice: string | undefined;
      for (const o of ctx.nodesOf.get(holder) ?? []) {
        const of = o.el.elements?.[key]?.choiceOf;
        if (typeof of === 'string') choice = of;
      }
      written += `.${key}`;
      named += `.${choice ?? key}`;
    }
    holder = (holder as Record<string | number, unknown>)[segment];
  }
  places.add(written);
  places.add(named);
  return places;
}

// The version of FHIR the resource is written in: the version of the definition of its
// type, when that is a definition of the core.
export async function fhirVersionOf(ctx: Ctx): Promise<string | undefined> {
  const type = ctx.currentResourceType;
  if (typeof type !== 'string') return undefined;
  const version = (await ctx.resolve(coreUrl(type)))?.version;
  return typeof version === 'string' && /^\d+\.\d+/.test(version) ? version : undefined;
}
