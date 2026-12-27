// The walk over the data: a value against its schema nodes, an object by its elements.

import { isSystemType } from '../converter/system-types.js';
import { checkAbsentSlices, walkArrayItems } from './arrays.js';
import { checkCodeSystemAddress, codedValue, deferBindings, deferCode } from './bindings.js';
import {
  checkChoiceGroups,
  checkNarrowedResourceSlots,
  collectChoiceGroups,
  collectChoiceVariants,
  takeNarrowedResourceSlots,
} from './choices.js';
import { ruleOfCode } from './config.js';
import { checkConstraints, fhirpathNodeOf } from './constraints.js';
import {
  collectStrings,
  expandTypeSchemas,
  findChildSchemas,
  formatOf,
  pickType,
  resolveElementReferences,
  withoutUndefinedChildren,
} from './element-types.js';
import { FS } from './errors.js';
import { DATATYPE_HANDLERS, dataTypesOf, RESOURCE_HANDLERS } from './handlers.js';
import {
  checkExtensionOnly,
  checkShadowRequired,
  checkValueDemanded,
  noteRulesUnderValue,
  PrimitivePair,
  shadowSchemas,
  walkPrimitiveField,
  walkShadow,
} from './primitive-fields.js';
import { checkPrimitive, checkPrimitiveJsonType, isPrimitiveType } from './primitives.js';
import { checkReferenceTarget } from './references.js';
import { checkNarrativeText, noteInternalReference, tryInnerResource } from './resource.js';
import type { Ctx, SchemaNode } from './state.js';
import { activeAddress, addIssue, addressOf, noteElementId, ruleOff, typeNode } from './state.js';
import type { ProfileChoice } from './type-profiles.js';
import { chooseTypeProfiles, notePrimitiveTypeProfiles } from './type-profiles.js';
import {
  checkArrayCardinality,
  checkFixed,
  checkPatterns,
  checkValueConstraints,
  jsTypeOf,
} from './values.js';

// ─── core walker ───────────────────────────────────────────────────────────

export async function walk(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  input: unknown,
  path: (string | number)[],
): Promise<void> {
  if (schemaSet.length === 0) return;

  // An element may take its content from another element (`elementReference`) and be
  // held to an element of a profile as well (`elementReference.profile`): DESIGN.md §5.15.
  // Cyclic references work because resolution happens fresh on each walk-in.
  const resolvedSchemas = await resolveElementReferences(
    ctx,
    schemaSet,
    Array.isArray(input) ? [...path, 0] : path,
  );

  const declaredArray = resolvedSchemas.some((o) => o.el.array === true);
  const self = typeNode(resolvedSchemas);

  // An element of a primitive type comes as a pair: the value and the `_field` half
  // (DESIGN.md §7). The `_field` half is walked here, the value below, like any value.
  const pair = input instanceof PrimitivePair ? input : undefined;
  const value = pair ? (pair.hasValue ? pair.value : undefined) : input;
  if (pair) {
    const rule = addressOf(ctx, 'primitive-extension', self);
    noteRulesUnderValue(ctx, resolvedSchemas, pair);
    if (pair.hasShadow) await walkShadow(ctx, pair, rule, resolvedSchemas);
    else if (pair.hasValue) {
      checkShadowRequired(ctx, resolvedSchemas, pair.shadowPath);
      await checkAbsentSlices(
        ctx,
        shadowSchemas(ctx.derived, [], resolvedSchemas),
        {},
        pair.shadowPath,
      );
    }
    if (!pair.hasValue) {
      if (pair.hasShadow) {
        await checkExtensionOnly(ctx, resolvedSchemas, path, pair.shadow);
        checkValueDemanded(ctx, resolvedSchemas, path, pair.shadow);
      } else {
        // `null` on both sides (or one array shorter than the other, and `null` here):
        // an element with nothing in it.
        addIssue(ctx, {
          code: FS.EMPTY_PRIMITIVE_ELEMENT,
          path,
          rule,
          expected: 'a value or an extension',
          got: 'null',
        });
      }
      return;
    }
    if (value === null) {
      // `"birthDate": null`: `null` is only a placeholder inside the two arrays of a
      // repeating primitive. An element without a value is written as `_field` alone.
      addIssue(ctx, {
        code: FS.UNEXPECTED_NULL,
        path,
        rule: addressOf(ctx, 'empty', self),
        expected: 'a value, or no property',
        got: 'null',
      });
      return;
    }
  }

  if (Array.isArray(value)) {
    if (!declaredArray) {
      addIssue(ctx, {
        code: FS.EXPECTED_ARRAY,
        path,
        rule: addressOf(ctx, 'type', self),
        expected: 'scalar',
        got: 'array',
      });
      return;
    }
    // FHIR rule: empty arrays are not allowed in JSON. If a collection is
    // empty the field must be omitted. (aidbox: type "empty-value")
    if (value.length === 0) {
      addIssue(ctx, {
        code: FS.UNEXPECTED_EMPTY_ARRAY,
        path,
        rule: addressOf(ctx, 'empty', self),
        expected: 'non-empty array',
        got: 0,
      });
      return;
    }
    checkArrayCardinality(ctx, resolvedSchemas, value, path);
    await walkArrayItems(ctx, resolvedSchemas, value, path);
    return;
  }

  if (declaredArray) {
    addIssue(ctx, {
      code: FS.EXPECTED_ARRAY,
      path,
      rule: addressOf(ctx, 'type', self),
      expected: 'array',
      got: jsTypeOf(value),
    });
    // The value is not walked: the references it may hold stay unknown (dom-3).
    ctx.own.partial = true;
    return;
  }

  // pattern[X] check (deep-partial) and fixed[X] check (strict equality).
  // Both run before the primitive/object branches so type checks still emit
  // their own issues independently.
  checkPatterns(ctx, resolvedSchemas, value, path);
  checkFixed(ctx, resolvedSchemas, value, path);
  checkValueConstraints(ctx, resolvedSchemas, value, path);

  // Terminology bindings (fs5xx): collected here, answered after the walk.
  await deferBindings(ctx, resolvedSchemas, value, path);
  const coded = await codedValue(ctx, resolvedSchemas, value);
  if (coded && checkCodeSystemAddress(ctx, coded, path)) deferCode(ctx, coded, path);

  // primitive / null / object
  const type = pickType(resolvedSchemas);

  if (type && isPrimitiveType(type)) {
    await notePrimitiveTypeProfiles(ctx, resolvedSchemas, type);
    if (value === null) return; // primitive extension placeholder
    if (typeof value === 'object') {
      // object/array where a primitive value was expected
      addIssue(ctx, {
        code: FS.EXPECTED_PRIMITIVE,
        path,
        rule: addressOf(ctx, 'type', self),
        expected: type,
        got: jsTypeOf(value),
      });
      return;
    }
    noteInternalReference(ctx, type, value);
    // With the `format` rule skipped only the JSON type is checked.
    const formatOff = ruleOff(ctx, addressOf(ctx, 'format', self));
    const format = formatOf(ctx, type, resolvedSchemas);
    const check = formatOff ? checkPrimitiveJsonType(type, value) : checkPrimitive(format, value);
    if (!check.ok && check.code) {
      addIssue(ctx, {
        code: check.code,
        path,
        rule: addressOf(ctx, ruleOfCode(check.code), self),
        expected: check.expected ?? type,
        got: jsTypeOf(value),
      });
      return;
    }
    // Invariants written on the element itself (us-core-1 on `effectiveDateTime`),
    // on a well-formed value. The type's own schema is not in the set — a primitive
    // is checked in code — so only what the element states runs here.
    if (ctx.fhirpath) {
      await checkConstraints(ctx, resolvedSchemas, value, path, { type });
    }
    if (type === 'xhtml' && typeof value === 'string') checkNarrativeText(ctx, value, path);
    return;
  }

  if (value === null) {
    // JSON properties never have null values; the one exception is the pair of arrays
    // of a repeating primitive, handled above.
    addIssue(ctx, {
      code: FS.UNEXPECTED_NULL,
      path,
      rule: addressOf(ctx, 'empty', self),
      expected: 'an object, or no property',
      got: 'null',
    });
    return;
  }
  if (typeof value !== 'object') {
    // primitive value where complex type was expected
    addIssue(ctx, {
      code: FS.EXPECTED_OBJECT,
      path,
      rule: addressOf(ctx, 'type', self),
      expected: type ?? 'object',
      got: jsTypeOf(value),
    });
    return;
  }

  await walkObject(ctx, resolvedSchemas, value as Record<string, unknown>, path, false);
}

export async function walkObject(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  data: unknown,
  path: (string | number)[],
  atRoot: boolean,
  // Which of several profiles of the type to apply, when that is already decided: the
  // trial walks of `chooseTypeProfiles`.
  decided?: ProfileChoice,
): Promise<void> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    // A non-object always fails here — including at root. (Previously root
    // returned silently, letting an array/scalar resource pass unvalidated.)
    addIssue(ctx, {
      code: FS.EXPECTED_OBJECT,
      path,
      rule: addressOf(ctx, 'type', typeNode(schemaSet)),
      expected: 'object',
      got: jsTypeOf(data),
    });
    return;
  }
  const obj = data as Record<string, unknown>;

  // Inner-resource walk (Bundle.entry.resource, contained[], Parameters
  // .parameter.resource). Handled before the rest of the scope.
  if (!atRoot && (await tryInnerResource(ctx, schemaSet, obj, path))) return;
  // The id of a resource is its logical id, not the id of an element.
  if (!atRoot) noteElementId(ctx, obj, path);

  // Corner-case dispatch by current resource type (e.g. Bundle integrity +
  // entry.fullUrl), at the resource root. Keeps walkObject generic.
  // Awaited: a handler asks for definitions (the Bundle one does), and what it finds — or
  // the error of the source — belongs to this validation, not to a moment after it returned.
  if (atRoot && ctx.currentResourceType) {
    await RESOURCE_HANDLERS[ctx.currentResourceType]?.(ctx, obj, path);
  }

  // Expand schemaSet through `type` references: e.g. element typed `HumanName`
  // pulls in HumanName's elements as additional schemaSet at this scope.
  const choice = decided ?? (await chooseTypeProfiles(ctx, schemaSet, obj, path, atRoot));
  let expanded = await expandTypeSchemas(ctx, schemaSet, path, choice);
  ctx.nodesOf.set(obj, expanded);

  // Corner-case dispatch by current data type (e.g. Extension URL deref).
  for (const t of dataTypesOf(expanded)) {
    const handler = DATATYPE_HANDLERS[t];
    if (handler) expanded = await handler(ctx, expanded, obj, path);
  }

  // A profile cannot add an element: what only profiles name here is not one.
  expanded = withoutUndefinedChildren(ctx, expanded);

  // Reference target type check (fs1001) + resolver (fs1002). Operates on
  // schemaSet before expansion — `refers` lives on the parent element-def,
  // not on Reference's own elements.
  await checkReferenceTarget(ctx, schemaSet, obj, path);
  if (
    typeof obj.reference === 'string' &&
    obj.reference.startsWith('#') &&
    dataTypesOf(schemaSet).has('Reference')
  ) {
    ctx.own.refs.add(obj.reference);
  }

  // FHIRPath constraints (fs601). Skipped with `fhirpath: false`.
  if (ctx.fhirpath) {
    await checkConstraints(ctx, expanded, obj, path, await fhirpathNodeOf(ctx, schemaSet));
  }

  // Empty composite check (only at non-root). Continue afterwards — a
  // required-key check on an empty object still wants to report what's
  // missing, matching Graham java validator's output ("Object must have
  // some content" + "minimum required = 1, but only found 0").
  // An object with any key (incl. a lone `resourceType`, or a `_field` shadow
  // carrying id/extension) is NOT empty — only a truly `{}` object is.
  if (Object.keys(obj).length === 0 && !atRoot) {
    addIssue(ctx, {
      code: FS.UNEXPECTED_EMPTY_OBJECT,
      path,
      rule: addressOf(ctx, 'empty', typeNode(schemaSet)),
      expected: 'non-empty object',
    });
  }

  // Choice groups (value[x]): map parent → intersection of allowed variants.
  // Profile narrowing intersects; base widening is not allowed.
  const choiceGroups = collectChoiceGroups(ctx, expanded);
  // A resource slot a profile narrowed to several types is not a choice (below).
  const narrowedSlots = await takeNarrowedResourceSlots(ctx, expanded, choiceGroups);

  // Excluded keys union across the SchemaSet — any node forbidding the key
  // makes it forbidden globally.
  const excluded = collectStrings(expanded, (o) => o.el.excluded);

  // Required keys union across schemaSet.
  // A choice parent (key in `choiceGroups`) is satisfied by ANY variant.
  const required = collectStrings(expanded, (o) => o.el.required);
  for (const r of required) {
    // The rule is written wherever a schema lists `r` as required; it runs
    // unless every one of those copies is skipped.
    const rule = activeAddress(
      ctx,
      'required',
      expanded.filter((o) => o.el.required?.includes(r)),
      r,
    );
    if (!rule) continue;
    if (choiceGroups.has(r)) {
      // For a required choice parent, ANY declared variant present
      // satisfies the slot — even a narrowed-away one. Variant-not-allowed
      // is handled by checkChoiceGroups (fs801); we don't double-fire.
      const allVariants = collectChoiceVariants(expanded, r);
      const present = allVariants.some((v) => v in obj || `_${v}` in obj);
      if (!present) {
        addIssue(ctx, { code: FS.REQUIRED, path: [...path, r], rule, expected: r });
      }
      continue;
    }
    if (!(r in obj) && !(`_${r}` in obj)) {
      addIssue(ctx, { code: FS.REQUIRED, path: [...path, r], rule, expected: r });
    }
  }

  // Choice enforcement: at most one variant present (per parent), narrowed
  // choices respected.
  checkChoiceGroups(ctx, expanded, choiceGroups, obj, path);
  checkNarrowedResourceSlots(ctx, narrowedSlots, obj, path);

  // Slices that need an item, on elements that are not in the data.
  await checkAbsentSlices(ctx, expanded, obj, path);

  // Iterate over data keys (data-driven traversal).
  for (const key of Object.keys(obj)) {
    if (atRoot && key === 'resourceType') continue;

    const isShadow = key.startsWith('_') && key.length > 1;
    const baseKey = isShadow ? key.slice(1) : key;

    // Excluded keys: emit fs207 but otherwise stop (don't descend further).
    if (excluded.has(baseKey)) {
      const rule = activeAddress(
        ctx,
        'excluded',
        expanded.filter((o) => o.el.excluded?.includes(baseKey)),
        baseKey,
      );
      // With the rule skipped the key is an ordinary element again.
      if (rule) {
        addIssue(ctx, { code: FS.EXCLUDED_ELEMENT, path: [...path, key], rule, got: key });
        continue;
      }
    }

    const childSchemas = await findChildSchemas(ctx, expanded, baseKey);

    if (childSchemas.length === 0) {
      addIssue(ctx, { code: FS.UNKNOWN_ELEMENT, path: [...path, key], got: key });
      continue;
    }

    // modifierExtension must-understand: a system MUST understand every
    // modifier extension. "Understanding" is declarative — the URL is listed in
    // settings.understoodModifierExtensions — NOT "the URL resolves" (resolving
    // a definition ≠ implementing its meaning). Opt-in via
    // settings.errorOnUnknownModifierExtension (off by default).
    if (
      baseKey === 'modifierExtension' &&
      ctx.settings.errorOnUnknownModifierExtension &&
      Array.isArray(obj[key])
    ) {
      const understood = new Set(ctx.settings.understoodModifierExtensions ?? []);
      const items = obj[key] as unknown[];
      for (let i = 0; i < items.length; i++) {
        const url = (items[i] as { url?: unknown } | null)?.url;
        if (typeof url !== 'string') continue;
        if (!understood.has(url)) {
          addIssue(ctx, {
            code: FS.MODIFIER_EXTENSION_NOT_UNDERSTOOD,
            severity: 'error',
            path: [...path, key, i],
            rule: { rule: 'extension', key: url },
            expected: url,
          });
        }
      }
    }

    // A primitive is two JSON properties: the value in `field`, its id and extensions
    // in `_field`. Both lead to ONE element, walked once (DESIGN.md §7).
    const type = pickType(childSchemas);
    const primitive = type !== undefined && isPrimitiveType(type);
    if (isShadow && !primitive) {
      // `_field` is only valid for primitive-typed fields.
      addIssue(ctx, {
        code: FS.INVALID_PRIMITIVE_EXTENSION,
        path: [...path, key],
        rule: addressOf(ctx, 'primitive-extension', typeNode(childSchemas)),
        expected: 'primitive field',
        got: type,
      });
      continue;
    }
    if (primitive) {
      if (isShadow) {
        // A value of a system type is bare: it has no `id` and no `extension`, so there
        // is nothing a `_field` could hold. Skipped by default (DEFAULT_CONFIG) — real
        // systems do put extensions on `Resource.id`; docs/system-types.md.
        const bare = childSchemas.find((o) => isSystemType(o.el.type));
        if (bare) {
          addIssue(ctx, {
            code: FS.EXTENSION_ON_SYSTEM_VALUE,
            severity: 'warning',
            path: [...path, key],
            rule: addressOf(ctx, 'system-value', bare),
            expected: 'no id or extension on a value of a system type',
            got: bare.el.type,
          });
        }
        // The element is walked at `field` when the value is there too.
        if (baseKey in obj) continue;
      }
      await walkPrimitiveField(ctx, childSchemas, obj, baseKey, path);
      continue;
    }

    await walk(ctx, childSchemas, obj[key], [...path, key]);
  }
}
