import { bindingToFhir, majorVersion } from './binding.js';
import { contextToFhir } from './extension-context.js';
import { isAbsoluteUri } from './core-url.js';
import { extensionSlicesAsSlicing } from './extension-slices.js';
import { BINDABLE_TYPES } from './choice-handler.js';
import {
  CONTENT_REFERENCE_PROFILE_EXT,
  MIN_LENGTH_EXT,
  PROFILE_ELEMENT_EXT,
  MUST_HAVE_VALUE_EXT,
  VALUE_ALTERNATIVES_EXT,
} from './element-transformer.js';
import {
  FHIR_TYPE_EXTENSION,
  fhirTypeOfSystemValue,
  isSystemType,
  REGEX_EXTENSION,
  SYSTEM_TYPE_NAMESPACE,
} from './system-types.js';
import { typeMustSupportExtension } from './type-must-support.js';
import type {
  FHIRSchema,
  FHIRSchemaElementRef,
  FHIRSchemaElement,
  StructureDefinition,
  StructureDefinitionElement,
  StructureDefinitionExtension,
} from './types.js';

interface ReverseConversionOptions {
  status?: StructureDefinition['status'];
  emitChoiceVariants?: 'all' | 'constrained' | 'strict';
  // The schema describes its elements completely (a base definition, or a schema merged
  // with its base chain): an element without `array` is a scalar, so every row gets
  // min and max. Default: true unless `schema.derivation === 'constraint'` — a profile
  // schema says nothing about what it does not constrain, and its rows state only the
  // cardinality the profile stated.
  completeCardinality?: boolean;
  // The FHIR version to write (`4.0.1`, `5.0.0`, `6.0.0-ballot4`). The schema is the
  // same for every version; an ElementDefinition is not: additional bindings are a
  // native field from R5 on and extensions before. Default: `fhirVersion` kept by mode
  // `all`, else the R4 way, which is valid in every version.
  fhirVersion?: string;
}

const TYPE_TO_SUFFIX: Record<string, string> = {
  base64Binary: 'Base64Binary',
  boolean: 'Boolean',
  canonical: 'Canonical',
  code: 'Code',
  date: 'Date',
  dateTime: 'DateTime',
  decimal: 'Decimal',
  id: 'Id',
  instant: 'Instant',
  integer: 'Integer',
  markdown: 'Markdown',
  oid: 'Oid',
  positiveInt: 'PositiveInt',
  string: 'String',
  time: 'Time',
  unsignedInt: 'UnsignedInt',
  uri: 'Uri',
  url: 'Url',
  uuid: 'Uuid',
};

const SUFFIX_TO_TYPE: Record<string, string> = {
  Base64Binary: 'base64Binary',
  Boolean: 'boolean',
  Canonical: 'canonical',
  Code: 'code',
  Date: 'date',
  DateTime: 'dateTime',
  Decimal: 'decimal',
  Id: 'id',
  Instant: 'instant',
  Integer: 'integer',
  Integer64: 'integer64',
  Markdown: 'markdown',
  Oid: 'oid',
  PositiveInt: 'positiveInt',
  String: 'string',
  Time: 'time',
  UnsignedInt: 'unsignedInt',
  Uri: 'uri',
  Url: 'url',
  Uuid: 'uuid',
  Address: 'Address',
  Age: 'Age',
  Annotation: 'Annotation',
  Attachment: 'Attachment',
  CodeableConcept: 'CodeableConcept',
  CodeableReference: 'CodeableReference',
  Coding: 'Coding',
  ContactPoint: 'ContactPoint',
  Count: 'Count',
  Distance: 'Distance',
  Duration: 'Duration',
  HumanName: 'HumanName',
  Identifier: 'Identifier',
  Money: 'Money',
  Period: 'Period',
  Quantity: 'Quantity',
  Range: 'Range',
  Ratio: 'Ratio',
  RatioRange: 'RatioRange',
  Reference: 'Reference',
  SampledData: 'SampledData',
  Signature: 'Signature',
  Timing: 'Timing',
  ContactDetail: 'ContactDetail',
  DataRequirement: 'DataRequirement',
  Expression: 'Expression',
  ParameterDefinition: 'ParameterDefinition',
  RelatedArtifact: 'RelatedArtifact',
  TriggerDefinition: 'TriggerDefinition',
  UsageContext: 'UsageContext',
  Availability: 'Availability',
  ExtendedContactDetail: 'ExtendedContactDetail',
  Dosage: 'Dosage',
  Meta: 'Meta',
};

function toFHIRTypeSuffix(typeName?: string): string | undefined {
  if (!typeName || typeName.length === 0) {
    return undefined;
  }
  return TYPE_TO_SUFFIX[typeName] || `${typeName[0].toUpperCase()}${typeName.slice(1)}`;
}

function inferPatternType(value: unknown): string | undefined {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'decimal';
  return undefined;
}

function choiceVariantToType(baseName: string, choiceName: string): string {
  const suffix = choiceName.slice(baseName.length);
  if (!suffix) {
    return 'string';
  }
  return SUFFIX_TO_TYPE[suffix] || suffix;
}

function buildPatternFields(
  pattern: FHIRSchemaElement['pattern'],
): Partial<StructureDefinitionElement> {
  if (!pattern) {
    return {};
  }

  const resolvedType = pattern.type || inferPatternType(pattern.value);
  const suffix = toFHIRTypeSuffix(resolvedType);
  if (!suffix) {
    return {};
  }
  return {
    [`pattern${suffix}`]: pattern.value,
  };
}

function buildFixedFields(fixed: FHIRSchemaElement['fixed']): Partial<StructureDefinitionElement> {
  if (!fixed) {
    return {};
  }

  const resolvedType = fixed.type || inferPatternType(fixed.value);
  const suffix = toFHIRTypeSuffix(resolvedType);
  if (!suffix) {
    return {};
  }
  return {
    [`fixed${suffix}`]: fixed.value,
  };
}

function buildConstraintArray(
  constraint: FHIRSchemaElement['constraint'],
): StructureDefinitionElement['constraint'] {
  if (!constraint) {
    return undefined;
  }

  const entries = Object.entries(constraint);
  if (entries.length === 0) {
    return undefined;
  }

  return entries.map(([key, value]) => ({
    key,
    expression: value.expression,
    human: value.human,
    severity: value.severity,
  }));
}

// Children every FHIR type starts with, in definition order.
const LEADING_CHILDREN = ['id', 'extension', 'modifierExtension'];

// Re-emit prohibited children (max=0 hoisted into a node's excluded[]) as explicit
// max=0 rows under `parentPath`. Their position in the source is lost in the hoist, so
// they are placed where the type defines them: id / extension / modifierExtension
// before the other children (`leading`), everything else after them (`trailing`).
function appendExcludedRows(
  elements: StructureDefinitionElement[],
  parentPath: string,
  excluded: string[] | undefined,
  position: 'leading' | 'trailing',
  present?: Record<string, FHIRSchemaElement>,
): void {
  if (!excluded) return;
  // A prohibited name that is also an element of the node gets its row in place
  // (addElementTree); only names with no element are placed here. A typed choice
  // variant is not emitted in place (it is part of its `value[x]`), so it stays here.
  const absent = excluded.filter((name) => !present?.[name] || present[name].choiceOf);
  const names =
    position === 'leading'
      ? LEADING_CHILDREN.filter((name) => absent.includes(name))
      : absent.filter((name) => !LEADING_CHILDREN.includes(name));
  for (const name of names) {
    elements.push({ path: `${parentPath}.${name}`, min: 0, max: '0' });
  }
}

const buildBinding = bindingToFhir;

// A FHIR contentReference is always within the same resource, so the target path is
// local: `#<type>.<path>`, whatever schema `elementReference.schema` names (the definition
// of the type, for a profile too).
function buildContentReference(
  elementReference: FHIRSchemaElement['elementReference'],
  rootType: string,
): string | undefined {
  if (!elementReference?.schema || !elementReference.path) return undefined;
  return `#${elementIdOf(rootType, elementReference.path)}`;
}

// The id of the FHIR element at a place of a schema of that type: `section:codeA` →
// `Composition.section:codeA`. The converter looks into no other schema, so the type is
// the type of the schema being written (DESIGN.md §3.9).
function elementIdOf(rootType: string, path: string): string {
  return `${rootType}.${path}`;
}

// `elementReference.profile` → the value of the extension `contentReferenceProfile`. A value
// the converter could not read as `<url>#<id>` was kept as the schema, as written.
function contentReferenceProfileValue(profile: FHIRSchemaElementRef, rootType: string): string {
  return profile.path === undefined
    ? profile.schema
    : `${profile.schema}#${elementIdOf(rootType, profile.path)}`;
}

// Cardinality of a row. A base definition (`definition`) states min and max on every
// row. A profile row states only what the schema knows the profile said: `required` ->
// min, an explicit `max` -> max. Nothing is invented there — writing max=1 for a row
// that only said min=1 would narrow an inherited array.
function applyCardinality(
  target: StructureDefinitionElement,
  source: FHIRSchemaElement,
  required: boolean,
  definition: boolean,
): void {
  // Explicit suppression cardinality should be preserved even for non-array fields.
  if (source.max === 0) {
    target.min = source.min ?? 0;
    target.max = '0';
    return;
  }

  if (source.array) {
    target.min = required ? Math.max(1, source.min ?? 0) : (source.min ?? 0);
    target.max = source.max !== undefined ? String(source.max) : '*';
    return;
  }

  if (required) target.min = Math.max(1, source.min ?? 0);
  else if (source.min !== undefined) target.min = source.min;
  else if (definition) target.min = 0;

  if (source.max !== undefined) target.max = String(source.max);
  else if (definition) target.max = '1';
}

// Cardinality of the extension-slot base row (`Patient.extension 1..2`). translate()
// puts `min` / `max` on the slot node only from the slot's own row — a required slice
// leaves a name in the slot's `required` (and maybe the parent's), never a `min` on the
// node — so a stated `min` / `max` is the slot's and comes back. A node with a folded-in
// extension `url` carries that extension's cardinality, not the slot's: not restored.
// Without either the row is the generic 0..* (docs/converter-status.md, Q2).
// A slot stated only `min 1` leaves just its name in the parent's `required`: with no
// required slice to explain that name, it is the slot's own min and comes back. With a
// required slice the name may be the slice's doing, and no slot min is invented.
function extensionSlotCardinality(
  source: FHIRSchemaElement,
  required: boolean,
): { min?: number; max?: string } {
  if (source.url !== undefined) return {};
  const slices = Object.values(source.slicing?.slices ?? {}) as Array<{ min?: number }>;
  const requiredBySlot = required && !slices.some((s) => (s.min ?? 0) >= 1);
  const min =
    source.min !== undefined
      ? required
        ? Math.max(1, source.min)
        : source.min
      : requiredBySlot
        ? 1
        : undefined;
  const max = source.max !== undefined ? String(source.max) : undefined;
  return { ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
}

// `ownerType`: the primitive type whose `value` row this is (system-types.ts).
// `marked: false` — without the type-must-support mark: for a row that repeats a type
// entry stated (with its mark) on another row.
function buildType(
  source: FHIRSchemaElement,
  ownerType?: string,
  marked = true,
  // The type of the schema being written: an entry of `profiles` with a `path` names the
  // element `<rootType>.<path>` (the extension `profile-element`).
  rootType?: string,
): StructureDefinitionElement['type'] {
  const entries = typeEntriesOf(source, ownerType, rootType);
  if (!entries || !marked || source.typeMustSupport === undefined) return entries;
  const [{ extension, ...rest }, ...others] = entries;
  return [
    {
      extension: [...(extension ?? []), typeMustSupportExtension(source.typeMustSupport)],
      ...rest,
    },
    ...others,
  ];
}

function typeEntriesOf(
  source: FHIRSchemaElement,
  ownerType?: string,
  rootType?: string,
): StructureDefinitionElement['type'] {
  if (!source.type) {
    return undefined;
  }

  // A system type is written as FHIR writes it: the FHIRPath url as the code, the FHIR
  // type (stated, or the obvious one) and the regex as extensions. `fhirType: null` —
  // the source had no fhir-type extension, none is written.
  if (isSystemType(source.type)) {
    const extension: Array<{ url: string; valueUrl?: string; valueString?: string }> = [];
    const fhirType =
      source.fhirType === null
        ? undefined
        : fhirTypeOfSystemValue(source.type, source.fhirType, ownerType);
    if (fhirType !== undefined) extension.push({ url: FHIR_TYPE_EXTENSION, valueUrl: fhirType });
    if (source.regex !== undefined)
      extension.push({ url: REGEX_EXTENSION, valueString: source.regex });
    return [
      {
        ...(extension.length > 0 && { extension }),
        code: `${SYSTEM_TYPE_NAMESPACE}${source.type}`,
      },
    ] as StructureDefinitionElement['type'];
  }

  if (source.type === 'Reference') {
    const referenceType: NonNullable<StructureDefinitionElement['type']>[number] = {
      code: 'Reference',
    };
    writeProfiles(referenceType, source.profiles, rootType);
    writeTargets(referenceType, source.refers);
    return [referenceType];
  }

  if (source.url) {
    return [{ code: 'Extension', profile: [source.url] }];
  }

  // canonical / CodeableReference carry their target profiles in `refers` too.
  const typeEntry: NonNullable<StructureDefinitionElement['type']>[number] = {
    code: source.type as string,
  };
  writeProfiles(typeEntry, source.profiles, rootType);
  writeTargets(typeEntry, source.refers);
  return [typeEntry];
}

type TypeEntry = NonNullable<StructureDefinitionElement['type']>[number];

// `profiles` -> `profile`; an entry with a `path` names an element of the profile: its id
// goes to the extension `profile-element` of the parallel `_profile` (written only when an
// entry names one; `null` where one does not).
// The id named by \`profile-element\` starts with the type the profile is a profile of:
// \`type.profile\` is always a profile of the type in \`code\`. A backbone element has no
// definition of its own — its library is a profile of the resource the schema is about.
function profileElementType(
  code: string | undefined,
  rootType: string | undefined,
): string | undefined {
  if (code && code !== 'BackboneElement' && code !== 'Element') return code;
  return rootType;
}

function writeProfiles(
  entry: TypeEntry,
  profiles: FHIRSchemaElement['profiles'],
  rootType: string | undefined,
): void {
  if (!profiles || profiles.length === 0) return;
  entry.profile = profiles.map((profile) => profile.schema);
  if (profiles.some((profile) => profile.path !== undefined)) {
    entry._profile = profiles.map((profile) =>
      profile.path === undefined
        ? null
        : {
            extension: [
              {
                url: PROFILE_ELEMENT_EXT,
                valueString: (() => {
                  const type = profileElementType(entry.code, rootType);
                  return type ? elementIdOf(type, profile.path) : profile.path;
                })(),
              },
            ],
          },
    );
  }
}

// `refers` -> `targetProfile`, and the marks of the targets -> the parallel
// `_targetProfile` (written only when a target is marked; `null` where one is not).
function writeTargets(entry: TypeEntry, refers: FHIRSchemaElement['refers']): void {
  if (!refers || refers.length === 0) return;
  entry.targetProfile = refers.map((target) => target.profile);
  if (refers.some((target) => target.mustSupport !== undefined)) {
    entry._targetProfile = refers.map((target) =>
      target.mustSupport === undefined
        ? null
        : { extension: [typeMustSupportExtension(target.mustSupport)] },
    );
  }
}

// The keys buildBaseElement writes in its own way (or not at all); every other key of an
// element is copied onto its row as it is (minValueDecimal, maxLength, …).
const STRUCTURAL_KEYS = new Set([
  'fhir',
  'type',
  'fhirType',
  'regex',
  'profiles',
  'array',
  'min',
  'max',
  'refers',
  'typeMustSupport',
  'short',
  'binding',
  'pattern',
  'fixed',
  'constraint',
  'elements',
  'choiceOf',
  'choices',
  'url',
  'mustSupport',
  'isModifier',
  'isModifierReason',
  'isSummary',
  'elementReference',
  'elementReferenceProfile',
  'minLength',
  'mustHaveValue',
  'valueAlternatives',
  'slicing',
  'slices',
  'rules',
  'required',
  'excluded',
  '_required',
  'index',
]);

function hasMeaningfulFields(element: FHIRSchemaElement): boolean {
  const {
    type,
    array,
    min,
    max,
    refers,
    short,
    binding,
    pattern,
    constraint,
    choiceOf,
    choices,
    url,
    mustSupport,
    isModifier,
    isModifierReason,
    isSummary,
    elementReference,
    minLength,
    slicing,
  } = element;

  return Boolean(
    type ||
      array ||
      min !== undefined ||
      max !== undefined ||
      (refers && refers.length > 0) ||
      short ||
      binding ||
      pattern ||
      element.fixed ||
      (constraint && Object.keys(constraint).length > 0) ||
      choiceOf ||
      (choices && choices.length > 0) ||
      url ||
      mustSupport !== undefined ||
      isModifier !== undefined ||
      isModifierReason ||
      isSummary !== undefined ||
      (elementReference !== undefined && Object.keys(elementReference).length > 0) ||
      minLength !== undefined ||
      element.mustHaveValue !== undefined ||
      element.valueAlternatives !== undefined ||
      slicing ||
      // mode `all`: a row may state nothing but its documentation
      element.definition !== undefined ||
      element.comment !== undefined ||
      (element.fhir && Object.keys(element.fhir).length > 0) ||
      // what is copied onto the row as it is (minValueDecimal, maxLength, …)
      Object.keys(element).some(
        (key) =>
          !STRUCTURAL_KEYS.has(key) && (element as Record<string, unknown>)[key] !== undefined,
      ),
  );
}

// What a slice is recognised by (`match`), written where FHIR states it: for a value
// discriminator at a child, a pattern on that child of the slice (`Thing.item:a` +
// `Thing.item.system` patternUri) — unless the slice states a pattern or fixed value
// there itself. Only a value whose type is known (stated, or a primitive) is written.
function withMatchPatterns(
  match: unknown,
  own: Record<string, FHIRSchemaElement> | undefined,
  discriminator: { type?: string; path?: string }[] | undefined,
  ofExtension: boolean,
): Record<string, FHIRSchemaElement> | undefined {
  if (match === null || typeof match !== 'object' || Array.isArray(match)) return own;
  let out = own;
  for (const d of discriminator ?? []) {
    if (!(d.type === 'value' || d.type === 'pattern' || d.type === undefined)) continue;
    // `$this` is the slice row itself: written there (see the slice rows).
    if (!d.path || d.path === '$this') continue;
    const steps = d.path.split('.');
    if (ofExtension && steps[0] === 'url') continue;
    // The value the match holds at the path: `coding.system` reads `{ coding: { system } }`.
    let value: unknown = match;
    for (const step of steps) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[step];
    }
    if (value === undefined) continue;
    out = withPatternAt(out, steps, value);
  }
  return out;
}

// The value of a match at `$this`, as the pattern of a row of that type: a primitive is
// matched as `{ value }` (buildSliceMatch) or as the value itself; a complex type as an object.
function thisValueOf(match: unknown, type: string | undefined): unknown {
  if (match === undefined || match === null) return undefined;
  const primitive = type !== undefined && /^[a-z]/.test(type);
  if (typeof match !== 'object' || Array.isArray(match)) return primitive ? match : undefined;
  const keys = Object.keys(match);
  if (keys.length === 0) return undefined;
  if (primitive) {
    return keys.length === 1 && keys[0] === 'value'
      ? (match as { value: unknown }).value
      : undefined;
  }
  return match;
}

// A pattern on the element at the path (`coding.system`), below the elements the slice
// states; an element that states a pattern or fixed value itself is left as it is.
function withPatternAt(
  own: Record<string, FHIRSchemaElement> | undefined,
  steps: string[],
  value: unknown,
): Record<string, FHIRSchemaElement> | undefined {
  const [head, ...rest] = steps as [string, ...string[]];
  const stated = own?.[head];
  // A value stated there, or reached through slices of its own (`code.coding` sliced by
  // system and code): the rows already say it.
  if (stated?.pattern || stated?.fixed || stated?.slicing) return own;
  if (rest.length === 0) {
    const type = stated?.type ?? inferPatternType(value);
    if (!type) return own;
    return { ...own, [head]: { ...stated, pattern: { type, value } } as FHIRSchemaElement };
  }
  const inner = withPatternAt(stated?.elements, rest, value);
  if (inner === stated?.elements) return own;
  return { ...own, [head]: { ...stated, elements: inner } as FHIRSchemaElement };
}

const isFixedOrPatternKey = (key: string): boolean => /^(fixed|pattern)[A-Z]/.test(key);

// translate() expands a `value[x]` row into a declaration plus one element per type that
// repeats the declaration's fields. Such a variant says nothing the `value[x]` row (with
// its type list) does not say, so it is not a row of its own. A fixed / pattern value is
// typed and lives on the variant only; with a single type it goes back onto the
// `value[x]` row.
// With `moveTyped: false` the declaration is only compared, never changed: a typed
// fixed / pattern value the declaration lacks makes the variant a row of its own.
function variantRepeatsDeclaration(
  variant: StructureDefinitionElement,
  declaration: StructureDefinitionElement,
  singleType: boolean,
  moveTyped = true,
): boolean {
  const own = variant as unknown as Record<string, unknown>;
  const declared = declaration as unknown as Record<string, unknown>;
  const typedValues: string[] = [];
  for (const [key, value] of Object.entries(own)) {
    if (key === 'path' || key === 'type' || value === undefined) continue;
    if (moveTyped && singleType && isFixedOrPatternKey(key) && declared[key] === undefined) {
      typedValues.push(key);
      continue;
    }
    if (JSON.stringify(value) !== JSON.stringify(declared[key])) return false;
  }
  for (const key of typedValues) declared[key] = own[key];
  return true;
}

// Whether `name` is written out as a `name[x]` row: it lists its variants, or allows
// none, or its variants are its siblings.
function isChoiceDeclaration(elementMap: Record<string, FHIRSchemaElement>, name: string): boolean {
  if (Array.isArray(elementMap[name]?.choices)) return true;
  return (
    elementMap[name] !== undefined &&
    Object.values(elementMap).some((sibling) => sibling.choiceOf === name)
  );
}

function buildBaseElement(
  path: string,
  source: FHIRSchemaElement,
  required: boolean,
  rootType: string,
  rootUrl: string,
  definition = false,
  fhirVersion?: string,
): StructureDefinitionElement {
  const element: StructureDefinitionElement = {
    path,
  };

  applyCardinality(element, source, required, definition);

  const type = buildType(source, undefined, true, rootType);
  if (type) {
    element.type = type;
  }

  if (source.short) {
    element.short = source.short;
  }

  if (source.binding) {
    const binding = buildBinding(source.binding, fhirVersion);
    if (binding) {
      element.binding = binding;
    }
  }

  if (source.constraint) {
    const constraints = buildConstraintArray(source.constraint);
    if (constraints) {
      element.constraint = constraints;
    }
  }

  if (source.mustSupport !== undefined) {
    element.mustSupport = source.mustSupport;
  }

  if (source.isModifier !== undefined) {
    element.isModifier = source.isModifier;
  }

  if (source.isModifierReason) {
    element.isModifierReason = source.isModifierReason;
  }

  if (source.isSummary !== undefined) {
    element.isSummary = source.isSummary;
  }

  if (source.elementReference) {
    const contentReference = buildContentReference(source.elementReference, rootType);
    if (contentReference) {
      element.contentReference = contentReference;
    }
  }

  // Mode `all` keeps the extensions of the row verbatim (`fhir.extension`, restored
  // below): the extension is written here only when it is not among them.
  const kept = (source.fhir?.extension as StructureDefinitionExtension[] | undefined) ?? [];
  const restored: StructureDefinitionExtension[] = [];
  const heldTo = source.elementReference?.profile;
  if (heldTo && !kept.some((e) => e.url === CONTENT_REFERENCE_PROFILE_EXT)) {
    restored.push({
      url: CONTENT_REFERENCE_PROFILE_EXT,
      valueUri: contentReferenceProfileValue(heldTo, rootType),
    });
  }
  if (typeof source.minLength === 'number' && !kept.some((e) => e.url === MIN_LENGTH_EXT)) {
    restored.push({ url: MIN_LENGTH_EXT, valueInteger: source.minLength });
  }
  // `mustHaveValue` / `valueAlternatives`: fields of the row from R5 on, the cross-version
  // extensions before (and when the version is not known — the way of `binding.additional`).
  const native = majorVersion(fhirVersion) >= 5;
  const alternatives = Array.isArray(source.valueAlternatives) ? source.valueAlternatives : [];
  if (typeof source.mustHaveValue === 'boolean') {
    if (native) (element as Record<string, unknown>).mustHaveValue = source.mustHaveValue;
    else if (!kept.some((e) => e.url === MUST_HAVE_VALUE_EXT)) {
      restored.push({ url: MUST_HAVE_VALUE_EXT, valueBoolean: source.mustHaveValue });
    }
  }
  if (alternatives.length > 0) {
    if (native) (element as Record<string, unknown>).valueAlternatives = [...alternatives];
    else if (!kept.some((e) => e.url === VALUE_ALTERNATIVES_EXT)) {
      for (const valueCanonical of alternatives) {
        restored.push({ url: VALUE_ALTERNATIVES_EXT, valueCanonical });
      }
    }
  }
  if (restored.length > 0) {
    (element as { extension?: StructureDefinitionExtension[] }).extension = [...restored, ...kept];
  }

  Object.assign(element, buildPatternFields(source.pattern));
  Object.assign(element, buildFixedFields(source.fixed));

  // Restore opt-in preserved metadata (preserveSource). Normalized fields already on
  // the element win — the sidecar only carries fields with no normalized home.
  if (source.fhir) {
    for (const [key, value] of Object.entries(source.fhir)) {
      if ((element as Record<string, unknown>)[key] === undefined) {
        (element as Record<string, unknown>)[key] = value;
      }
    }
  }

  // Preserve already-normalized fixed/default/pattern fields as-is.
  for (const [key, value] of Object.entries(source)) {
    if (/^(fixed|defaultValue|pattern)[A-Z]/.test(key)) {
      (element as Record<string, unknown>)[key] = value;
    }
  }

  // Preserve unknown passthrough fields that are neither structural nor derived.

  for (const [key, value] of Object.entries(source)) {
    if (STRUCTURAL_KEYS.has(key)) {
      continue;
    }
    if (/^(fixed|defaultValue|pattern)[A-Z]/.test(key)) {
      continue;
    }
    if ((element as Record<string, unknown>)[key] === undefined) {
      (element as Record<string, unknown>)[key] = value;
    }
  }

  return element;
}

// The slicing a row states: its discriminator, order, rules and description. A schema
// whose slices were declared without a slicing row has a slicing with none of them —
// no slicing on the row either (as in the source).
function buildSlicing(
  slicing: FHIRSchemaElement['slicing'],
): StructureDefinitionElement['slicing'] | undefined {
  if (!slicing) return undefined;
  const { discriminator, ordered, rules, description } = slicing;
  if (
    discriminator === undefined &&
    ordered === undefined &&
    rules === undefined &&
    description === undefined
  ) {
    return undefined;
  }
  return {
    ...(discriminator !== undefined ? { discriminator } : {}),
    ...(ordered !== undefined ? { ordered } : {}),
    ...(rules !== undefined ? { rules } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

function addElementTree(
  elements: StructureDefinitionElement[],
  elementMap: Record<string, FHIRSchemaElement>,
  parentPath: string,
  rootType: string,
  rootUrl: string,
  required: string[] | undefined,
  options: ReverseConversionOptions,
  excluded?: string[],
): void {
  const requiredSet = new Set(required || []);
  const excludedSet = new Set(excluded || []);

  for (const [name, stated] of Object.entries(elementMap)) {
    const child =
      (name === 'extension' || name === 'modifierExtension') &&
      (stated as { slices?: unknown }).slices !== undefined
        ? extensionSlicesAsSlicing(stated)
        : stated;
    if (child.choiceOf) {
      continue;
    }
    // `value[x]` holds the rows written under the choice itself (`value[x].system`).
    // With a declaration of the choice next to it they follow its `value[x]` row.
    if (name.endsWith('[x]') && isChoiceDeclaration(elementMap, name.slice(0, -3))) {
      continue;
    }

    const elementPath = `${parentPath}.${name}`;

    // A merged schema can hold an element that a derived layer prohibits (the base's
    // `extension 0..*` slot under a simple extension's `excluded: ["extension"]`). The
    // prohibition wins and the 0..0 row stays where the element is defined. For an
    // extension slot the row is bare: whatever was folded onto the slot is void.
    const prohibited = excludedSet.has(name);
    if (prohibited && (name === 'extension' || name === 'modifierExtension')) {
      // In a complete description (a snapshot) the row keeps the type of the slot.
      elements.push({
        path: elementPath,
        min: 0,
        max: '0',
        ...(options.completeCardinality && child.type ? { type: [{ code: child.type }] } : {}),
      });
      continue;
    }
    const isRequired = requiredSet.has(name);

    // FHIR row order: the element, its own children, then its slices (each followed by
    // its children). Rows that follow a slice row belong to that slice, so the element's
    // own children must not come after the slices.
    let ownChildrenEmitted = false;
    const emitOwnChildren = (): void => {
      if (ownChildrenEmitted) return;
      ownChildrenEmitted = true;
      appendExcludedRows(elements, elementPath, child.excluded, 'leading', child.elements);
      // A child that only says which of its children are required still has rows to write:
      // one `min 1` row per required name.
      if (child.elements || child.required?.length) {
        addElementTree(
          elements,
          child.elements ?? {},
          elementPath,
          rootType,
          rootUrl,
          child.required,
          options,
          child.excluded,
        );
      }
      appendExcludedRows(elements, elementPath, child.excluded, 'trailing', child.elements);
    };

    // A choice declaration lists its variants in `choices` only when the source gave an
    // explicit type ceiling. A type-sliced root without one (collapseChoiceTypeSlicing)
    // has no `choices`, yet its variants are still siblings marked `choiceOf: <name>` —
    // pick those up too, or the variants and their children are lost on the way back.
    const declaredChoices = child.choices ?? [];
    const siblingVariants = Object.entries(elementMap)
      .filter(([, sibling]) => sibling.choiceOf === name)
      .map(([siblingName]) => siblingName);
    const choiceVariantNames = [
      ...declaredChoices,
      ...siblingVariants.filter((variant) => !declaredChoices.includes(variant)),
    ];

    // `choices: []` — a declaration that allows no variant: the choice is prohibited.
    const prohibitedChoice = Array.isArray(child.choices) && child.choices.length === 0;

    if (choiceVariantNames.length > 0 || prohibitedChoice) {
      const choiceElement = buildBaseElement(
        `${parentPath}.${name}[x]`,
        child,
        isRequired,
        rootType,
        rootUrl,
        options.completeCardinality,
        options.fhirVersion,
      );
      if (declaredChoices.length > 0) {
        // The type entry of a variant carries its target profiles (`refers`) and its
        // type-must-support mark: take it from the variant element when there is one.
        choiceElement.type = declaredChoices.map((choiceName) => {
          const variant = elementMap[choiceName];
          return (
            (variant ? buildType(variant, undefined, true, rootType)?.[0] : undefined) ?? {
              code: choiceVariantToType(name, choiceName),
            }
          );
        });
      }
      // translate() moves the binding of a `value[x]` row onto its bindable variants.
      // When every bindable variant carries the same binding, it is the declaration's
      // binding again. (One bound variant among several bindable ones is a binding a
      // profile put on that variant alone.)
      // Only the variants the declaration allows count: a merged schema still holds the
      // elements of variants a profile has narrowed away.
      const allowed = declaredChoices.length > 0 ? declaredChoices : choiceVariantNames;
      const bindable = allowed.filter((choiceName) =>
        BINDABLE_TYPES.has(String(elementMap[choiceName]?.type ?? '')),
      );
      const variantBindings = bindable.map((choiceName) =>
        JSON.stringify(buildBinding(elementMap[choiceName]?.binding, options.fhirVersion)),
      );
      // A type-sliced choice keeps the binding on the variant rows, where its source
      // states it (a binding on the sliced `value[x]` row is not read back the same way).
      if (
        child.slicing === undefined &&
        choiceElement.binding === undefined &&
        variantBindings.length > 0 &&
        variantBindings[0] !== undefined &&
        variantBindings.every((b) => b === variantBindings[0])
      ) {
        choiceElement.binding = buildBinding(elementMap[bindable[0]].binding, options.fhirVersion);
      }
      // Type slicing on the choice (`value[x]` sliced by type at `$this`).
      const choiceSlicing = buildSlicing(child.slicing);
      if (choiceSlicing) choiceElement.slicing = choiceSlicing;
      elements.push(choiceElement);

      const shared = elementMap[`${name}[x]`];
      if (shared?.elements) {
        addElementTree(
          elements,
          shared.elements,
          `${parentPath}.${name}[x]`,
          rootType,
          rootUrl,
          shared.required,
          options,
          shared.excluded,
        );
      }

      if (prohibitedChoice) {
        choiceElement.min = 0;
        choiceElement.max = '0';
        // In a merged schema the base's variants are still there: they are the types
        // the (prohibited) row lists, as in a shipped snapshot.
        const types = choiceVariantNames.flatMap((choiceName) =>
          elementMap[choiceName]
            ? (buildType(elementMap[choiceName], undefined, true, rootType) ?? [])
            : [],
        );
        if (types.length > 0) choiceElement.type = types;
      }
      const choiceDisabled = choiceElement.max === '0';
      if (choiceDisabled) {
        // Snapshot encodes suppressed value[x] by max=0 on parent.
        // Do not emit expanded variants in this case.
        continue;
      }

      for (const choiceName of choiceVariantNames) {
        const choiceVariant = elementMap[choiceName];
        if (!choiceVariant) {
          continue;
        }

        const emitMode = options.emitChoiceVariants ?? 'all';
        const variantElement = buildBaseElement(
          `${parentPath}.${choiceName}`,
          choiceVariant,
          false,
          rootType,
          rootUrl,
          false,
          options.fhirVersion,
        );
        // In a differential the mark of a listed variant is stated once, on the `value[x]`
        // row (above). A complete description (a snapshot) repeats the type entry in full
        // on the type-slice row, as US Core 8 ships it (docs/type-entries.md).
        variantElement.type = buildType(
          choiceVariant,
          undefined,
          Boolean(options.completeCardinality) || !declaredChoices.includes(choiceName),
          rootType,
        );
        const shouldEmitVariant =
          emitMode === 'strict'
            ? Boolean(choiceVariant.elements && Object.keys(choiceVariant.elements).length > 0)
            : emitMode === 'constrained'
              ? // A variant is a row when it has children or states something the
                // `value[x]` row does not: what it repeats from there is inherited.
                Boolean(choiceVariant.elements && Object.keys(choiceVariant.elements).length > 0) ||
                !variantRepeatsDeclaration(variantElement, choiceElement, false, false)
              : // A variant the declaration does not list (type slicing without a type
                // list) is the only place its type is stated: it is always a row.
                !declaredChoices.includes(choiceName) ||
                !variantRepeatsDeclaration(
                  variantElement,
                  choiceElement,
                  declaredChoices.length === 1,
                );

        if (shouldEmitVariant) {
          elements.push(variantElement);
        }

        if (choiceVariant.elements || choiceVariant.required?.length) {
          addElementTree(
            elements,
            choiceVariant.elements ?? {},
            `${parentPath}.${choiceName}`,
            rootType,
            rootUrl,
            choiceVariant.required,
            options,
            choiceVariant.excluded,
          );
        }
      }

      continue;
    }

    // A profile row that states only `min: 1` leaves an empty element and a name in the
    // parent's `required` — still a row.
    if (hasMeaningfulFields(child) || child.elements || child.slicing || isRequired) {
      const isExtensionSlot = name === 'extension' || name === 'modifierExtension';
      // The base extension/modifierExtension row is always the generic 0..* Extension
      // slot. Any specific extension folded onto it (url, max, mustSupport) belongs to
      // the named slices, not to the base. modifierExtension keeps its isModifier flag.
      // A profile's row states only what the profile stated: a slot it never restated
      // (only its slices) gets neither type nor cardinality back.
      const slotStated = options.completeCardinality || child.type !== undefined;
      const slot =
        isExtensionSlot && child.slicing ? extensionSlotCardinality(child, isRequired) : {};
      const element: StructureDefinitionElement =
        isExtensionSlot && child.slicing
          ? {
              path: elementPath,
              ...(slotStated || child.array || slot.min !== undefined
                ? { min: slot.min ?? 0 }
                : {}),
              ...(slotStated || child.array || slot.max !== undefined
                ? { max: slot.max ?? '*' }
                : {}),
              ...(slotStated ? { type: [{ code: 'Extension' }] } : {}),
              ...(name === 'modifierExtension' ? { isModifier: true } : {}),
            }
          : buildBaseElement(
              elementPath,
              child,
              isRequired,
              rootType,
              rootUrl,
              options.completeCardinality,
              options.fhirVersion,
            );

      const slicing = buildSlicing(child.slicing);
      if (slicing) element.slicing = slicing;

      if (prohibited) {
        element.min = 0;
        element.max = '0';
      }
      elements.push(element);
      emitOwnChildren();

      if (child.slicing?.slices) {
        for (const [sliceName, sliceValue] of Object.entries(child.slicing.slices)) {
          const sliceNode = sliceValue as FHIRSchemaElement & {
            schema?: FHIRSchemaElement;
            min?: number;
            max?: number;
            match?: unknown;
          };

          const schema = sliceNode.schema || sliceNode;
          const sliceElement = buildBaseElement(
            elementPath,
            schema,
            false,
            rootType,
            rootUrl,
            false,
            options.fhirVersion,
          );
          sliceElement.sliceName = sliceName;

          // A slice constrains the sliced element, so it carries the same FHIR type.
          // FHIRSchema keeps the type on the parent only; restore it on the slice row.
          if (!sliceElement.type || sliceElement.type.length === 0) {
            // A slice that names its extension (the url of its schema) is an Extension of
            // that profile, whether or not the slot names its type; a slice that names
            // nothing says no more than its source did.
            const inheritedType =
              buildType(child, undefined, true, rootType) ??
              (isExtensionSlot && typeof sliceNode.schema?.url === 'string'
                ? [{ code: 'Extension' }]
                : undefined);
            if (inheritedType) {
              // On an extension slot the node's `url` is ONE specific extension folded
              // onto it; another slice must not take that profile — only the type code.
              // The extension a slice is, when its schema names it: the profile of its row.
              const sliceUrl =
                isExtensionSlot && typeof sliceNode.schema?.url === 'string'
                  ? sliceNode.schema.url
                  : undefined;
              sliceElement.type = isExtensionSlot
                ? inheritedType.map(({ profile: _profile, ...rest }) =>
                    sliceUrl ? { ...rest, profile: [sliceUrl] } : rest,
                  )
                : inheritedType;
            }
          }

          if (sliceNode.min !== undefined) {
            sliceElement.min = sliceNode.min;
          }
          if (sliceNode.max !== undefined) {
            sliceElement.max = String(sliceNode.max);
          }

          // A slice with no explicit cardinality spans the sliced array's range:
          // up to the parent's max (often unbounded), min 0.
          if (sliceElement.max === undefined && child.array) {
            sliceElement.max = child.max !== undefined ? String(child.max) : '*';
            if (sliceElement.min === undefined) {
              sliceElement.min = 0;
            }
          }

          // A value discriminator at `$this` is the slice row itself: the match is its pattern
          // — unless the slice states a pattern or fixed value of its own. Other paths are
          // patterns on children (withMatchPatterns).
          const match = sliceNode.match;
          const atThis = child.slicing.discriminator?.some(
            (d) => (d.type === 'value' || d.type === 'pattern') && d.path === '$this',
          );
          const statesValue = Object.keys(sliceElement).some(
            (key) => key.startsWith('pattern') || key.startsWith('fixed'),
          );
          if (atThis && !statesValue) {
            const type = sliceElement.type?.[0]?.code ?? child.type;
            const value = thisValueOf(match, type);
            if (type && value !== undefined && value !== null) {
              Object.assign(
                sliceElement,
                buildPatternFields({ type, value } as FHIRSchemaElement['pattern']),
              );
            }
          }

          elements.push(sliceElement);

          appendExcludedRows(elements, elementPath, schema.excluded, 'leading', schema.elements);
          // A slice that states its value as a whole (`fixedContactPoint: { use: home }`) is
          // recognised by that value: its match is read from it, so it is not written again
          // on the children.
          const sliceElements = statesValue
            ? schema.elements
            : withMatchPatterns(
                sliceNode.match,
                schema.elements,
                child.slicing.discriminator,
                name === 'extension' || name === 'modifierExtension',
              );
          if (sliceElements || schema.required) {
            addElementTree(
              elements,
              sliceElements ?? {},
              elementPath,
              rootType,
              rootUrl,
              schema.required,
              options,
              schema.excluded,
            );
          }
          appendExcludedRows(elements, elementPath, schema.excluded, 'trailing', schema.elements);
        }
      }
    }

    emitOwnChildren();
  }

  // A name in `required` with no element of its own is still a row: `min 1` is all the
  // profile states about it.
  for (const name of requiredSet) {
    if (Object.hasOwn(elementMap, name) || excludedSet.has(name)) continue;
    elements.push({ path: `${parentPath}.${name}`, min: 1 });
  }
}

export function toStructureDefinition(
  schema: FHIRSchema,
  options?: ReverseConversionOptions,
): StructureDefinition {
  const status = options?.status ?? 'active';
  // The root row states what the schema states about its root. Nothing is invented: a
  // profile whose root row gave no cardinality gets none back. A complete description (a
  // base definition, a snapshot) states both bounds; what no layer said is `0..*`, the
  // cardinality of the root of every chain.
  const complete = options?.completeCardinality ?? schema.derivation !== 'constraint';
  const fhirVersion = options?.fhirVersion ?? (schema.fhir?.fhirVersion as string | undefined);
  // The path of the root row. A logical model names its type by a url; its rows start
  // with the url's last segment (StructureDefinition.type: "the type name SHOULD start
  // with the final path segment of the type URL").
  const rootPath =
    schema.kind === 'logical' && isAbsoluteUri(schema.type)
      ? schema.type.slice(schema.type.lastIndexOf('/') + 1)
      : schema.type;
  const rootElement: StructureDefinitionElement = { path: rootPath };
  if (schema.mandatory !== undefined) rootElement.min = schema.mandatory ? 1 : 0;
  else if (complete) rootElement.min = 0;
  if (schema.repeats !== undefined) rootElement.max = schema.repeats ? '*' : '1';
  else if (complete) rootElement.max = '*';
  if (schema.isModifier !== undefined) rootElement.isModifier = schema.isModifier;
  if (schema.isModifierReason !== undefined) {
    rootElement.isModifierReason = schema.isModifierReason;
  }
  if (schema.mustSupport !== undefined) rootElement.mustSupport = schema.mustSupport;
  const rootBinding = buildBinding(schema.binding, fhirVersion);
  if (rootBinding) rootElement.binding = rootBinding;
  if (schema.short !== undefined) rootElement.short = schema.short;
  if (schema.definition !== undefined) rootElement.definition = schema.definition;
  if (schema.comment !== undefined) rootElement.comment = schema.comment;
  // Resource-level invariants live at the schema root; restore them on the root row.
  const rootConstraints = buildConstraintArray(schema.constraint);
  if (rootConstraints) {
    rootElement.constraint = rootConstraints;
  }
  const differential: StructureDefinitionElement[] = [rootElement];

  appendExcludedRows(differential, rootPath, schema.excluded, 'leading', schema.elements);
  if (schema.elements || schema.required) {
    addElementTree(
      differential,
      schema.elements ?? {},
      rootPath,
      rootPath,
      schema.url,
      schema.required,
      {
        ...options,
        completeCardinality: complete,
        fhirVersion,
      },
      schema.excluded,
    );
  }
  // Top-level prohibitions (max=0 hoisted to schema.excluded[]).
  appendExcludedRows(differential, rootPath, schema.excluded, 'trailing', schema.elements);

  // A primitive type has one row of its own besides the root: its `value`. It comes
  // last, after what the type inherits (`id`, `extension`).
  if (schema.value) {
    const valueRow = buildBaseElement(
      `${schema.type}.value`,
      schema.value,
      (schema.value.min ?? 0) > 0,
      schema.type,
      schema.url,
      true,
      fhirVersion,
    );
    const type = buildType(schema.value, schema.type, true, schema.type);
    if (type) valueRow.type = type;
    differential.push(valueRow);
  }

  // A prohibited row of a profile states `max = 0`; the schema holds nothing about its
  // min (excluded[] is just the name), so none is written. Complete schemas get 0..0.
  if (!complete) {
    for (const row of differential) {
      if (row !== rootElement && row.max === '0' && row.min === 0) delete row.min;
    }
  }

  const result: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: schema.url,
    version: schema.version,
    name: schema.name,
    description: schema.description,
    status,
    kind: schema.kind,
    abstract: schema.abstract,
    type: schema.type,
    baseDefinition: schema.base,
    derivation: schema.derivation,
    package_name: schema.package_name,
    package_version: schema.package_version,
    package_id: schema.package_id,
    ...contextToFhir(schema, fhirVersion),
    differential: {
      element: differential,
    },
  };

  // Restore opt-in SD-level metadata (preserveSource). IR-derived header fields win;
  // the sidecar fills the rest (title, date, publisher, …) and the real status.
  if (schema.fhir) {
    const out = result as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(schema.fhir)) {
      if (out[key] === undefined) out[key] = value;
    }
    if (schema.fhir.status !== undefined) {
      result.status = schema.fhir.status as StructureDefinition['status'];
    }
  }

  return result;
}
