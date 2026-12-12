import { bindingToSchema, majorVersion } from './binding.js';
import {
  defaultFhirType,
  FHIR_TYPE_EXTENSION,
  REGEX_EXTENSION,
  systemTypeOfCode,
} from './system-types.js';
import { typeMustSupportOf } from './type-must-support.js';
import type {
  FHIRSchemaElement,
  FHIRSchemaElementRef,
  FHIRSchemaElementReference,
  FHIRSchemaReferenceTarget,
  StructureDefinition,
  StructureDefinitionElement,
  StructureDefinitionExtension,
} from './types.js';

const DEFAULT_TYPE_EXT = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-defaulttype';
// `<profile url>#<element id>`: the element is validated against that element of that
// profile as well (DESIGN.md §5.15).
export const CONTENT_REFERENCE_PROFILE_EXT =
  'http://hl7.org/fhir/StructureDefinition/contentReferenceProfile';
// The least number of characters of a primitive value: `maxLength` has a field of its own
// in ElementDefinition, the minimum is this extension.
export const MIN_LENGTH_EXT = 'http://hl7.org/fhir/StructureDefinition/minLength';
export const PROFILE_ELEMENT_EXT =
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element';
// `mustHaveValue` and `valueAlternatives` are fields of an R5 ElementDefinition. A
// definition written in an earlier version states them with the cross-version extensions.
const R5_ELEMENT_DEFINITION =
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition';
export const MUST_HAVE_VALUE_EXT = `${R5_ELEMENT_DEFINITION}.mustHaveValue`;
export const VALUE_ALTERNATIVES_EXT = `${R5_ELEMENT_DEFINITION}.valueAlternatives`;

// Helper types for internal processing
interface ProcessingElement extends Record<string, unknown> {
  type?:
    | string
    | Array<{
        code: string;
        profile?: string[];
        _profile?: Array<{ extension?: StructureDefinitionExtension[] } | null>;
        targetProfile?: string[];
        _targetProfile?: Array<{ extension?: StructureDefinitionExtension[] } | null>;
        extension?: StructureDefinitionExtension[];
      }>;
  binding?: StructureDefinitionElement['binding'] | FHIRSchemaElement['binding'];
  constraint?: Record<string, { expression: string; human: string; severity: string }>;
  extension?: StructureDefinitionExtension[];
  min?: number;
  max?: string | number; // Can be string or number during processing
  contentReference?: string;
  choiceOf?: string;
  choices?: string[];
  refers?: FHIRSchemaReferenceTarget[];
  profiles?: FHIRSchemaElementRef[];
  url?: string;
  array?: boolean;
  _required?: boolean;
  pattern?: {
    type: string;
    value: unknown;
  };
  defaultType?: string;
}

function getExtension(
  extensions: StructureDefinitionExtension[] | undefined,
  url: string,
): StructureDefinitionExtension | undefined {
  if (!extensions) return undefined;
  return extensions.find((ext) => ext.url === url);
}

function patternTypeNormalize(typeName: string): string {
  const typeMap: Record<string, string> = {
    Instant: 'instant',
    Time: 'time',
    Date: 'date',
    DateTime: 'dateTime',
    Decimal: 'decimal',
    Boolean: 'boolean',
    Integer: 'integer',
    String: 'string',
    Uri: 'uri',
    Base64Binary: 'base64Binary',
    Code: 'code',
    Id: 'id',
    Oid: 'oid',
    UnsignedInt: 'unsignedInt',
    PositiveInt: 'positiveInt',
    Markdown: 'markdown',
    Url: 'url',
    Canonical: 'canonical',
    Uuid: 'uuid',
  };
  return typeMap[typeName] || typeName;
}

function processPatterns(element: ProcessingElement): ProcessingElement {
  const result: ProcessingElement = {};

  for (const [key, value] of Object.entries(element)) {
    if (typeof key === 'string' && key.startsWith('pattern')) {
      const type = patternTypeNormalize(key.replace(/^pattern/, ''));
      result.pattern = { type, value };
    } else if (typeof key === 'string' && key.startsWith('fixed')) {
      const type = patternTypeNormalize(key.replace(/^fixed/, ''));
      result.fixed = { type, value };
    } else {
      result[key] = value;
    }
  }

  // If pattern has type but element doesn't, use pattern type
  if (result.pattern?.type && !result.type) {
    result.type = result.pattern.type;
  }

  return result;
}

function buildReferenceTargets(
  types: Array<{
    targetProfile?: string | string[];
    _targetProfile?: Array<{ extension?: StructureDefinitionExtension[] } | null>;
  }>,
): FHIRSchemaReferenceTarget[] | undefined {
  // The order of the source is kept: it means nothing to a validator (a target is in the
  // list or not), but it is what the definition says and what is written back. A target
  // named twice is one target.
  const refers = new Map<string, FHIRSchemaReferenceTarget>();

  for (const type of types) {
    if (!type.targetProfile) continue;
    const profiles = Array.isArray(type.targetProfile) ? type.targetProfile : [type.targetProfile];
    profiles.forEach((profile, at) => {
      // The mark of a target lies in the parallel `_targetProfile`, at the same position.
      const mustSupport = typeMustSupportOf(type._targetProfile?.[at]);
      const known = refers.get(profile);
      if (!known)
        refers.set(profile, { profile, ...(mustSupport !== undefined && { mustSupport }) });
      else if (known.mustSupport === undefined && mustSupport !== undefined)
        known.mustSupport = mustSupport;
    });
  }

  return refers.size > 0 ? [...refers.values()] : undefined;
}

// Types whose `targetProfile` constrains what the value points at. Reference is the
// classic one; canonical and CodeableReference carry it too (it constrains the
// referenced resource's profile). All three collapse to a bare type code + `refers`.
const TARGET_PROFILE_TYPES = new Set(['Reference', 'canonical', 'CodeableReference']);

function preprocessElement(element: StructureDefinitionElement): StructureDefinitionElement {
  if (!element.type || element.type.length === 0) {
    return element;
  }

  const firstType = element.type[0];
  if (TARGET_PROFILE_TYPES.has(firstType.code)) {
    const refers = buildReferenceTargets(element.type);
    return {
      ...element,
      // `targetProfile` becomes `refers`; a profile of the type itself stays on the type.
      type: [
        {
          code: firstType.code,
          ...(firstType.profile && { profile: firstType.profile }),
          ...(firstType._profile && { _profile: firstType._profile }),
        },
      ],
      ...(refers && { refers }),
    };
  }

  return element;
}

function buildElementBinding(element: ProcessingElement): ProcessingElement {
  // Skip binding for choice parent elements
  if (element.choices) {
    const { binding, ...rest } = element;
    return rest;
  }

  // A binding is kept as the row states it. A profile may restate only the strength
  // (`extensible`) of a binding whose value set is in its base: the translator sees one
  // definition and cannot complete it — the validator and the schema merge do, along
  // the base chain.
  if (element.binding?.valueSet || element.binding?.strength) {
    return {
      ...element,
      binding: bindingToSchema(
        element.binding as NonNullable<StructureDefinitionElement['binding']>,
      ),
    };
  }

  // Remove empty binding
  const { binding, ...rest } = element;
  return rest;
}

function buildElementConstraints(element: ProcessingElement): ProcessingElement {
  // Handle case where constraint is already a Record (from previous processing)
  if (element.constraint && !Array.isArray(element.constraint)) {
    return element;
  }

  // Handle array constraint case
  const constraintArray = element.constraint as
    | Array<{
        key: string;
        expression: string;
        human: string;
        severity: string;
        suppress?: boolean;
      }>
    | undefined;
  if (!constraintArray || constraintArray.length === 0) {
    return element;
  }

  const constraints: Record<
    string,
    { expression: string; human: string; severity: string; suppress?: boolean }
  > = {};
  for (const constraint of constraintArray) {
    constraints[constraint.key] = {
      expression: constraint.expression,
      human: constraint.human,
      severity: constraint.severity,
      // R5: carry the suppression flag so the validator can skip an inherited invariant.
      ...(constraint.suppress !== undefined ? { suppress: constraint.suppress } : {}),
    };
  }

  return { ...element, constraint: constraints };
}

// `ownerType`: the primitive type whose `value` row this is (system-types.ts).
function buildElementType(element: ProcessingElement, ownerType?: string): ProcessingElement {
  if (!element.type || (Array.isArray(element.type) && element.type.length === 0)) {
    return element;
  }

  // Handle array type (from StructureDefinitionElement)
  if (Array.isArray(element.type)) {
    const firstType = element.type[0];

    // A FHIRPath system type stays the type: the value is bare, with no `id` and no
    // `extension`. The FHIR type from the fhir-type extension is kept next to it, and
    // only when it is not the obvious one — `null` when the source has no extension.
    const systemType = systemTypeOfCode(firstType.code);
    if (systemType) {
      const stated = getExtension(firstType.extension, FHIR_TYPE_EXTENSION);
      const fhirType = stated?.valueUrl ?? stated?.valueUri ?? stated?.valueString;
      const regex = getExtension(firstType.extension, REGEX_EXTENSION)?.valueString;
      const result: ProcessingElement = { ...element, type: systemType };
      if (typeof fhirType !== 'string') result.fhirType = null;
      else if (fhirType !== defaultFhirType(systemType, ownerType)) result.fhirType = fhirType;
      if (typeof regex === 'string') result.regex = regex;
      return result;
    }

    // Normal type. (defaultType for logical models is captured in transformElement
    // before stripElementMetadata removes element.extension.)
    const typeCode = firstType.code;
    const result: ProcessingElement = { ...element, type: typeCode };
    return result;
  }

  return element;
}

// `type.profile` of a type other than Extension: the profiles the value must conform to.
// It stays next to the type name (`profiles`), which keeps naming the FHIR type. An
// Extension's profile is the extension definition and is kept as `url` (below).
function buildElementTypeProfiles(element: ProcessingElement): ProcessingElement {
  if (!Array.isArray(element.type) || element.type.length === 0) return element;
  const firstType = element.type[0];
  if (firstType.code === 'Extension') return element;
  const profiles = firstType.profile;
  if (!Array.isArray(profiles) || profiles.length === 0) return element;
  // The extension `profile-element` on an entry names ONE element of that profile, by its
  // id: the value is that element, not the whole profile.
  const named = profiles.map((profile, at): FHIRSchemaElementRef => {
    const id = getExtension(firstType._profile?.[at]?.extension, PROFILE_ELEMENT_EXT)?.valueString;
    const path = typeof id === 'string' ? pathOfElementId(id) : undefined;
    return path === undefined ? { schema: profile } : { schema: profile, path };
  });
  return { ...element, profiles: named };
}

function buildElementExtension(element: ProcessingElement): ProcessingElement {
  // Handle array type case
  if (Array.isArray(element.type)) {
    const firstType = element.type[0];
    if (firstType.code !== 'Extension') {
      return element;
    }

    const extUrl = firstType.profile?.[0];
    if (!extUrl) {
      return element;
    }

    const result: ProcessingElement = {
      ...element,
      url: extUrl,
    };

    if (element.min) {
      result.min = element.min;
    }
    // Repeating extension elements carry array like any other element; an
    // unbounded '*' is expressed by array alone, a bounded max stays numeric
    if (element.max === '*') {
      delete result.max;
      result.array = true;
    } else if (element.max) {
      const maxStr = typeof element.max === 'string' ? element.max : String(element.max);
      result.max = Number.parseInt(maxStr, 10);
      if (result.max >= 2) result.array = true;
    }

    return result;
  }

  if (element.type !== 'Extension') {
    return element;
  }
  return element;
}

function buildElementCardinality(
  element: ProcessingElement,
  explicitMax?: boolean,
  isSliceRow?: boolean,
): ProcessingElement {
  // Any min > 0 on an ELEMENT row makes the key required in its parent. The validator
  // walks the keys present in the data, so `min` on the element alone never fires for
  // an absent array; `required[]` is what reports it.
  // A SLICE row states the slice's own bound (kept in `slicing.slices[name].min`).
  // Whether a required slice should also make the sliced array required is an open
  // question (docs/converter-status.md), so a slice row marks only at min === 1.
  const hasMin = typeof element.min === 'number' && element.min > 0;
  const isRequired = isSliceRow ? element.min === 1 : hasMin;

  if (element.url) {
    // Extension element: min/max/array were already set by buildElementExtension.
    return isRequired && !isSliceRow ? { ...element, _required: true } : element;
  }

  const maxValue = typeof element.max === 'string' ? element.max : String(element.max || '');

  const isArray =
    maxValue === '*' ||
    (element.min && element.min >= 2) ||
    (maxValue && maxValue !== '*' && Number.parseInt(maxValue, 10) >= 2);

  const isExcluded = maxValue === '0';

  const result: ProcessingElement = { ...element };
  delete result.min;
  delete result.max;

  if (isArray) {
    result.array = true;
    if (typeof element.min === 'number' && element.min > 0) {
      result.min = element.min;
    }
    if (maxValue && maxValue !== '*') {
      result.max = Number.parseInt(maxValue, 10);
    }
  } else if (explicitMax && !isExcluded && maxValue && maxValue !== '*') {
    // A constraint may tighten an inherited array down to max=1. The element looks
    // scalar in isolation (max=1), but array-ness is hereditary and resolves against
    // the base (validator overlays, schema merge) — so the explicit `max` is kept.
    result.max = Number.parseInt(maxValue, 10);
  }

  if (isRequired) {
    result._required = true;
  }

  // max="0" prohibits the field — hoisted into parent.excluded[] (parallel
  // to how min>0 hoists into parent.required[]).
  if (isExcluded) {
    (result as ProcessingElement & { _excluded?: boolean })._excluded = true;
  }

  return result;
}

// Where a local `#X.y` leads. In the definition of a type it is that definition. In a
// profile it is still the definition of the type, not the profile: the nested element
// holds what the type says, and the rules a profile puts on the outer element do not
// travel inward with it (DESIGN.md §5.15).
function contentReferenceHome(structureDefinition: StructureDefinition): string {
  if (structureDefinition.derivation !== 'constraint') return structureDefinition.url;
  const type = structureDefinition.type;
  return type.includes(':') ? type : `http://hl7.org/fhir/StructureDefinition/${type}`;
}

function contentReferenceToElementReference(
  ref: string,
  structureDefinition: StructureDefinition,
): FHIRSchemaElementReference {
  const parts = ref.split('#');
  if (parts.length !== 2) throw new Error(`Invalid content reference: ${ref}`);
  // `url#X.y` names the definition itself; `#X.y` leaves it to the context.
  const [named, localRef] = parts as [string, string];
  const schema = named || contentReferenceHome(structureDefinition);
  const path = pathOfElementId(localRef);
  return path === undefined ? { schema } : { schema, path };
}

// The place of an element in its schema: the id of the FHIR element without its first
// segment, the name of the type (`Composition.section:codeA` → `section:codeA`). The root
// has no place.
export function pathOfElementId(id: string): string | undefined {
  const dot = id.indexOf('.');
  if (dot < 0 || dot === id.length - 1) return undefined;
  return id.slice(dot + 1);
}

// The value of the extension `contentReferenceProfile`: `<profile url>#<element id>`. A value
// of another shape is kept as written, as a schema nobody has (DESIGN.md §3.9).
function profileOfContentReference(value: string): FHIRSchemaElementRef {
  const hash = value.indexOf('#');
  if (hash <= 0 || hash === value.length - 1 || value.indexOf('#', hash + 1) >= 0) {
    return { schema: value };
  }
  const schema = value.slice(0, hash);
  const path = pathOfElementId(value.slice(hash + 1));
  return path === undefined ? { schema } : { schema, path };
}

function buildElementContentReference(
  element: ProcessingElement,
  structureDefinition: StructureDefinition,
): ProcessingElement {
  if (!element.contentReference) {
    return element;
  }

  const { contentReference, ...rest } = element;
  return {
    ...rest,
    elementReference: contentReferenceToElementReference(contentReference, structureDefinition),
  };
}

function stripElementMetadata(element: StructureDefinitionElement): ProcessingElement {
  const {
    path,
    slicing,
    sliceName,
    id,
    mapping,
    example,
    alias,
    condition,
    comment,
    definition,
    requirements,
    extension,
    ...rest
  } = element;

  return rest as ProcessingElement;
}

export function isArrayElement(element: StructureDefinitionElement): boolean {
  return (
    element.max === '*' ||
    (element.min !== undefined && element.min >= 2) ||
    (element.max !== undefined && element.max !== '*' && Number.parseInt(element.max, 10) >= 2)
  );
}

export function isRequiredElement(element: StructureDefinitionElement): boolean {
  return typeof element.min === 'number' && element.min > 0;
}

// ElementDefinition fields with no field of their own in the schema. In mode `all` they
// are kept verbatim under `fhir`. (`definition` and `comment` are fields of the element.)
const SIDECAR_FIELDS = ['id', 'requirements', 'alias', 'mapping', 'example', 'condition'] as const;

function collectSidecar(element: StructureDefinitionElement): Record<string, unknown> | undefined {
  const sidecar: Record<string, unknown> = {};
  for (const key of SIDECAR_FIELDS) {
    const value = (element as Record<string, unknown>)[key];
    if (value !== undefined) sidecar[key] = value;
  }
  if (element.extension) sidecar.extension = element.extension;
  return Object.keys(sidecar).length > 0 ? sidecar : undefined;
}

export function transformElement(
  element: StructureDefinitionElement,
  structureDefinition: StructureDefinition,
  options?: { explicitMaxCardinality?: boolean; mode?: 'minimal' | 'all' },
): FHIRSchemaElement {
  // Capture the logical-model default type before stripElementMetadata drops
  // element.extension (where elementdefinition-defaulttype lives).
  const defaultType =
    structureDefinition.kind === 'logical'
      ? getExtension(element.extension, DEFAULT_TYPE_EXT)?.valueCanonical
      : undefined;

  // Kept as written, also when it is not `url#id`: the validator reports that on the data.
  const heldTo = getExtension(element.extension, CONTENT_REFERENCE_PROFILE_EXT);
  const elementReferenceProfile = heldTo?.valueUri ?? heldTo?.valueCanonical ?? heldTo?.valueString;
  const minLength = getExtension(element.extension, MIN_LENGTH_EXT)?.valueInteger;
  // Read from the extensions only where they are the way to say it: from R5 on the
  // fields are native, and the Java validator does not read the extensions there either.
  const beforeR5 = majorVersion(structureDefinition.fhirVersion) < 5;
  const mustHaveValue = beforeR5
    ? getExtension(element.extension, MUST_HAVE_VALUE_EXT)?.valueBoolean
    : undefined;
  const valueAlternatives = beforeR5
    ? (element.extension ?? [])
        .filter((e) => e.url === VALUE_ALTERNATIVES_EXT)
        .map((e) => (e as StructureDefinitionExtension).valueCanonical)
        .filter((canonical): canonical is string => typeof canonical === 'string')
    : [];

  const sidecar = options?.mode === 'all' ? collectSidecar(element) : undefined;
  // Read before preprocessElement rebuilds the type entry of a Reference.
  const typeMustSupport = typeMustSupportOf(element.type?.[0]);

  let transformed: ProcessingElement = preprocessElement(element) as ProcessingElement;
  transformed = stripElementMetadata(transformed as StructureDefinitionElement);
  transformed = buildElementBinding(transformed);
  transformed = buildElementConstraints(transformed);
  transformed = buildElementContentReference(transformed, structureDefinition);
  transformed = buildElementExtension(transformed);
  transformed = buildElementTypeProfiles(transformed);
  // explicitMax never applies to a slice row: a slice's `max` belongs to its
  // `slicing.slices[name]` wrapper (carried independently). Leaking it onto the
  // parent element node would wrongly narrow the sliced array (e.g. a lone
  // `category:slice 1..1` row must not make the parent `category` 1..1).
  // A profile row that states max=1 keeps it: the element may be an array in the base,
  // and then this is a narrowing the validator must see (fs302 on the second item). The
  // translator cannot know the base, so every stated max=1 of a profile is kept. Base
  // definitions stay sparse: there max=1 is just "scalar".
  const explicitMax =
    (options?.explicitMaxCardinality || structureDefinition.derivation === 'constraint') &&
    !element.sliceName;
  transformed = buildElementCardinality(transformed, explicitMax, Boolean(element.sliceName));
  const isPrimitiveValue =
    structureDefinition.kind === 'primitive-type' &&
    element.path === `${structureDefinition.type}.value`;
  transformed = buildElementType(
    transformed,
    isPrimitiveValue ? structureDefinition.type : undefined,
  );
  transformed = processPatterns(transformed);
  if (typeMustSupport !== undefined) transformed.typeMustSupport = typeMustSupport;
  if (typeof elementReferenceProfile === 'string') {
    transformed.elementReference = {
      ...(transformed.elementReference as FHIRSchemaElementReference | undefined),
      profile: profileOfContentReference(elementReferenceProfile),
    };
  }
  if (typeof minLength === 'number') transformed.minLength = minLength;
  if (typeof mustHaveValue === 'boolean') transformed.mustHaveValue = mustHaveValue;
  if (valueAlternatives.length > 0) transformed.valueAlternatives = valueAlternatives;

  if (defaultType && transformed.defaultType === undefined) {
    transformed.defaultType = defaultType;
  }

  if (options?.mode === 'all') {
    if (element.definition !== undefined) transformed.definition = element.definition;
    if (element.comment !== undefined) transformed.comment = element.comment;
  }
  if (sidecar) {
    transformed.fhir = sidecar;
  }

  return transformed as FHIRSchemaElement;
}
