// FHIR Value Union Type - covers all possible FHIR values
export type FHIRValue =
  // Primitive types
  | string
  | boolean
  | number
  // Complex types
  | FHIRCodeableConcept
  | FHIRCoding
  | FHIRQuantity
  | FHIRReference
  | FHIRIdentifier
  | FHIRPeriod
  | FHIRRange
  | FHIRRatio
  | FHIRAttachment
  | FHIRContactPoint
  | FHIRHumanName
  | FHIRAddress
  | FHIRTiming
  | FHIRSignature
  | FHIRAnnotation
  | FHIRMoney
  | FHIRAge
  | FHIRCount
  | FHIRDistance
  | FHIRDuration;

// FHIR Complex Type Interfaces
export interface FHIRCodeableConcept {
  coding?: FHIRCoding[];
  text?: string;
}

export interface FHIRCoding {
  system?: string;
  version?: string;
  code?: string;
  display?: string;
  userSelected?: boolean;
}

export interface FHIRQuantity {
  value?: number;
  comparator?: '<' | '<=' | '>=' | '>' | 'ad';
  unit?: string;
  system?: string;
  code?: string;
}

export interface FHIRReference {
  reference?: string;
  type?: string;
  identifier?: FHIRIdentifier;
  display?: string;
}

export interface FHIRIdentifier {
  use?: 'usual' | 'official' | 'temp' | 'secondary' | 'old';
  type?: FHIRCodeableConcept;
  system?: string;
  value?: string;
  period?: FHIRPeriod;
  assigner?: FHIRReference;
}

export interface FHIRPeriod {
  start?: string; // dateTime
  end?: string; // dateTime
}

export interface FHIRRange {
  low?: FHIRQuantity;
  high?: FHIRQuantity;
}

export interface FHIRRatio {
  numerator?: FHIRQuantity;
  denominator?: FHIRQuantity;
}

export interface FHIRAttachment {
  contentType?: string;
  language?: string;
  data?: string; // base64Binary
  url?: string;
  size?: number;
  hash?: string; // base64Binary
  title?: string;
  creation?: string; // dateTime
  height?: number;
  width?: number;
  frames?: number;
  duration?: number;
  pages?: number;
}

export interface FHIRContactPoint {
  system?: 'phone' | 'fax' | 'email' | 'pager' | 'url' | 'sms' | 'other';
  value?: string;
  use?: 'home' | 'work' | 'temp' | 'old' | 'mobile';
  rank?: number;
  period?: FHIRPeriod;
}

export interface FHIRHumanName {
  use?: 'usual' | 'official' | 'temp' | 'nickname' | 'anonymous' | 'old' | 'maiden';
  text?: string;
  family?: string;
  given?: string[];
  prefix?: string[];
  suffix?: string[];
  period?: FHIRPeriod;
}

export interface FHIRAddress {
  use?: 'home' | 'work' | 'temp' | 'old' | 'billing';
  type?: 'postal' | 'physical' | 'both';
  text?: string;
  line?: string[];
  city?: string;
  district?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  period?: FHIRPeriod;
}

export interface FHIRTiming {
  event?: string[]; // dateTime[]
  repeat?: {
    bounds?: FHIRDuration | FHIRRange | FHIRPeriod;
    count?: number;
    countMax?: number;
    duration?: number;
    durationMax?: number;
    durationUnit?: 's' | 'min' | 'h' | 'd' | 'wk' | 'mo' | 'a';
    frequency?: number;
    frequencyMax?: number;
    period?: number;
    periodMax?: number;
    periodUnit?: 's' | 'min' | 'h' | 'd' | 'wk' | 'mo' | 'a';
    dayOfWeek?: ('mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun')[];
    timeOfDay?: string[]; // time[]
    when?: string[];
    offset?: number;
  };
  code?: FHIRCodeableConcept;
}

export interface FHIRSignature {
  type: FHIRCoding[];
  when: string; // instant
  who: FHIRReference;
  onBehalfOf?: FHIRReference;
  targetFormat?: string;
  sigFormat?: string;
  data?: string; // base64Binary
}

export interface FHIRAnnotation {
  author?: FHIRReference | string;
  time?: string; // dateTime
  text: string; // markdown
}

export interface FHIRMoney {
  value?: number;
  currency?: string;
}

// Specialized Quantity types
export interface FHIRAge extends FHIRQuantity {}
export interface FHIRCount extends FHIRQuantity {}
export interface FHIRDistance extends FHIRQuantity {}
export interface FHIRDuration extends FHIRQuantity {}

// Mapping interface for ElementDefinition
export interface StructureDefinitionMapping {
  identity: string;
  language?: string;
  map: string;
  comment?: string;
}

// Example interface for ElementDefinition
export interface StructureDefinitionExample {
  label?: string;
  valueString?: string;
  valueBoolean?: boolean;
  valueInteger?: number;
  valueDecimal?: number;
  valueUri?: string;
  valueCode?: string;
  valueDate?: string;
  valueDateTime?: string;
  valueInstant?: string;
  valueCodeableConcept?: FHIRCodeableConcept;
  valueCoding?: FHIRCoding;
  valueQuantity?: FHIRQuantity;
  valueReference?: FHIRReference;
  valueIdentifier?: FHIRIdentifier;
  valuePeriod?: FHIRPeriod;
  valueRange?: FHIRRange;
  valueRatio?: FHIRRatio;
  valueAttachment?: FHIRAttachment;
  valueContactPoint?: FHIRContactPoint;
  valueHumanName?: FHIRHumanName;
  valueAddress?: FHIRAddress;
  valueTiming?: FHIRTiming;
  valueSignature?: FHIRSignature;
  valueAnnotation?: FHIRAnnotation;
  valueMoney?: FHIRMoney;
  // For other value[x] variants
  [key: string]: unknown;
}

// Extension interface
export interface StructureDefinitionExtension {
  url: string;
  valueString?: string;
  valueCanonical?: string;
  valueBoolean?: boolean;
  valueInteger?: number;
  valueDecimal?: number;
  valueUri?: string;
  valueCode?: string;
  valueDate?: string;
  valueDateTime?: string;
  valueInstant?: string;
  // For other value[x] variants
  [key: string]: unknown;
}

// Slicing interface for schema elements
export interface FHIRSchemaSlicing {
  discriminator?: Array<{
    type: string;
    path: string;
  }>;
  rules?: string;
  ordered?: boolean;
  slices?: Record<
    string,
    {
      match?: FHIRValue; // Changed from any
      schema?: FHIRSchemaElement;
      min?: number;
      max?: number;
    }
  >;
}

export interface StructureDefinitionElement {
  id?: string;
  path: string;
  sliceName?: string;
  slicing?: {
    discriminator?: Array<{
      type: string;
      path: string;
    }>;
    rules?: string;
    ordered?: boolean;
    description?: string;
  };
  short?: string;
  definition?: string;
  comment?: string;
  requirements?: string;
  alias?: string[];
  min?: number;
  max?: string;
  base?: {
    path: string;
    min: number;
    max: string;
  };
  contentReference?: string;
  type?: Array<{
    code: string;
    profile?: string[];
    // Extensions of the items of `profile`, by position (`null` — none).
    _profile?: Array<{ extension?: StructureDefinitionExtension[] } | null>;
    targetProfile?: string[];
    // Extensions of the items of `targetProfile`, by position (`null` — none).
    _targetProfile?: Array<{ extension?: StructureDefinitionExtension[] } | null>;
    extension?: StructureDefinitionExtension[];
  }>;
  constraint?: Array<{
    key: string;
    requirements?: string;
    severity: string;
    human: string;
    expression: string;
    xpath?: string;
  }>;
  mustSupport?: boolean;
  isModifier?: boolean;
  isModifierReason?: string;
  isSummary?: boolean;
  binding?: {
    strength: string;
    description?: string;
    valueSet?: string;
    // R5+: additional bindings (`purpose`, `valueSet`, `documentation`, …).
    additional?: Array<Record<string, unknown>>;
    extension?: StructureDefinitionExtension[];
  };
  mapping?: unknown[];
  example?: unknown[];
  extension?: Array<{
    url: string;
    valueString?: string;
    valueCanonical?: string;
  }>;
  patternString?: string;
  patternBoolean?: boolean;
  patternInteger?: number;
  patternDecimal?: number;
  patternUri?: string;
  patternCode?: string;
  patternDate?: string;
  patternDateTime?: string;
  patternInstant?: string;
  patternCodeableConcept?: unknown;
  [key: string]: unknown; // For pattern[x] and fixed[x]
}

export interface StructureDefinition {
  resourceType: string;
  id?: string;
  url: string;
  version?: string;
  name: string;
  title?: string;
  status: 'draft' | 'active' | 'retired' | 'unknown';
  date?: string;
  description?: string;
  kind: string;
  abstract?: boolean;
  type: string;
  baseDefinition?: string;
  derivation?: string;
  fhirVersion?: string;
  package_name?: string;
  package_version?: string;
  package_id?: string;
  extension?: StructureDefinitionExtension[];
  // Of an extension definition: where it may be used. STU3 writes `contextType` once and
  // `context` as strings.
  context?: unknown[];
  contextType?: string;
  contextInvariant?: string[];
  snapshot?: {
    element: StructureDefinitionElement[];
  };
  differential?: {
    element: StructureDefinitionElement[];
  };
}

type FHIROpenTypeSuffix =
  // https://hl7.org/fhir/datatypes.html#open
  // Primitive Types
  | 'Base64Binary'
  | 'Boolean'
  | 'Canonical'
  | 'Code'
  | 'Date'
  | 'DateTime'
  | 'Decimal'
  | 'Id'
  | 'Instant'
  | 'Integer'
  | 'Integer64'
  | 'Markdown'
  | 'Oid'
  | 'PositiveInt'
  | 'String'
  | 'Time'
  | 'UnsignedInt'
  | 'Uri'
  | 'Url'
  | 'Uuid'
  // Datatypes
  | 'Address'
  | 'Age'
  | 'Annotation'
  | 'Attachment'
  | 'CodeableConcept'
  | 'CodeableReference'
  | 'Coding'
  | 'ContactPoint'
  | 'Count'
  | 'Distance'
  | 'Duration'
  | 'HumanName'
  | 'Identifier'
  | 'Money'
  | 'Period'
  | 'Quantity'
  | 'Range'
  | 'Ratio'
  | 'RatioRange'
  | 'Reference'
  | 'SampledData'
  | 'Signature'
  | 'Timing'
  // MetaDataTypes
  | 'ContactDetail'
  | 'DataRequirement'
  | 'Expression'
  | 'ParameterDefinition'
  | 'RelatedArtifact'
  | 'TriggerDefinition'
  | 'UsageContext'
  | 'Availability'
  | 'ExtendedContactDetail'
  // Special Types
  | 'Dosage'
  | 'Meta';

export type FhirSchemaSlicingDiscriminator = { type: string; path: string };

export type FhirSchemaSlicing = {
  discriminator?: FhirSchemaSlicingDiscriminator[];
  rules?: string;
  ordered?: boolean;
  description?: string;
  slices?: { [key in string]: FHIRSchemaElement };
};

// A reference to a node of a schema (DESIGN.md §4.2): the schema, and the place in it —
// names of elements joined by `.`, a slice by `:` (`section:codeA.code`). No `path` — the
// schema as a whole.
export type FHIRSchemaElementRef = { schema: string; path?: string };

export type FHIRSchemaElementReference = {
  schema?: string;
  path?: string;
  profile?: FHIRSchemaElementRef;
};

// One target of a reference (docs/type-entries.md).
export type FHIRSchemaReferenceTarget = {
  // The canonical of the resource definition or of the profile the target conforms to.
  profile: string;
  // The `type-must-support` mark of this target: `true` — an implementation must support
  // it, `false` — stated as not required. Absent — the definition does not say.
  mustSupport?: boolean;
};

export type FHIRSchemaElement = {
  // A FHIR type (`string`, `HumanName`), or a FHIRPath system type (`System.String`) —
  // a bare value with no `id` and no `extension` of its own (docs/system-types.md).
  type?: string;
  // Next to a system type: the FHIR type the value conforms to, when it is not the
  // obvious one (`Extension.url`: `System.String` + `uri`). Absent — the default
  // (`System.String` -> `string`; in a primitive's `value` — the primitive itself).
  // `null` — the source states a system type and no FHIR type at all.
  fhirType?: string | null;
  // The `regex` extension of the type entry (the `value` of a primitive type).
  regex?: string;
  // Profiles of the type the value must conform to (ElementDefinition.type.profile):
  // `type: 'Quantity', profiles: [{ schema: '…/SimpleQuantity' }]`. Several mean "at least
  // one of them". An extension keeps its definition in `url`, not here.
  // `{ schema: '…/library', path: 'section:codeA' }` — one element of the profile (the FHIR
  // extension `elementdefinition-profile-element`): how an element without a type of its
  // own (a backbone element) is said to be built like an element of another profile.
  profiles?: FHIRSchemaElementRef[];
  array?: boolean;
  min?: number;
  max?: number;
  // The `type-must-support` mark of the element's type entry. On a variant of a choice:
  // `true` — an implementation must support this type of the `value[x]`, `false` — stated
  // as not required. Absent — the definition does not say. Not `mustSupport`: that one is
  // about the element, and a variant has it from its own row (docs/type-entries.md).
  typeMustSupport?: boolean;
  // What a Reference / canonical / CodeableReference may point at
  // (ElementDefinition.type.targetProfile), in the order of the source.
  refers?: FHIRSchemaReferenceTarget[];
  short?: string;
  // Mode `all`: the element's documentation. (`short` is kept in both modes.)
  definition?: string;
  comment?: string;
  // The whole ElementDefinition.binding, in both modes, in the R6 shape whatever the
  // version of the source (src/converter/binding.ts): R4 `maxValueSet` / `minValueSet` /
  // `additional-binding` extensions are entries of `additional`.
  binding?: {
    strength: string;
    valueSet?: string;
    description?: string;
    bindingName?: string;
    isCommonBinding?: boolean;
    additional?: Array<{
      key?: string;
      purpose: string; // maximum | minimum | required | extensible | current | preferred | ui | starter | …
      valueSet: string;
      documentation?: string;
      shortDoco?: string;
      usage?: unknown[];
      any?: boolean;
      [field: string]: unknown;
    }>;
    extension?: StructureDefinitionExtension[];
  };
  pattern?: {
    type: string;
    value: FHIRValue; // Changed from any to FHIRValue
  };
  fixed?: {
    type: string;
    value: FHIRValue;
  };
  constraint?: Record<
    string,
    {
      expression: string;
      human: string;
      severity: string;
      suppress?: boolean;
    }
  >;
  elements?: Record<string, FHIRSchemaElement>;
  choiceOf?: string;
  choices?: string[];
  url?: string;
  mustSupport?: boolean;
  isModifier?: boolean;
  isModifierReason?: string;
  isSummary?: boolean;
  // Made like another element (FHIR `contentReference`), and held to an element of a
  // profile as well (the FHIR extension `contentReferenceProfile`). Each layer writes its
  // own part: the type gives `schema` and `path`, a profile adds `profile` (DESIGN.md §5.15).
  elementReference?: FHIRSchemaElementReference;
  // The least number of characters of a primitive value (the FHIR extension `minLength`).
  minLength?: number;
  // A primitive element has to have a value: extensions alone are not enough (R5
  // `ElementDefinition.mustHaveValue`; before R5 the cross-version extension of that name).
  mustHaveValue?: boolean;
  // A primitive element without a value has to carry one of these extensions (R5
  // `ElementDefinition.valueAlternatives`; before R5 the cross-version extension).
  valueAlternatives?: string[];
  slicing?: FhirSchemaSlicing;
  // `extension` / `modifierExtension` only: the slices by name, each an element with its
  // `url` (DESIGN.md §3.8); `rules` as stated (`open` when absent).
  slices?: Record<string, FHIRSchemaElement>;
  rules?: 'open' | 'closed' | 'openAtEnd';
  required?: string[];
  excluded?: string[];
  // Mode `all`: ElementDefinition fields that have no field of their own in the schema
  // yet (requirements, alias, mapping, …). Ignored by the validator; restored by the
  // reverse.
  fhir?: Record<string, unknown>;
  _required?: boolean; // Internal flag
  index?: number; // For tracking element order
} & {
  //defaultValue[x] (https://hl7.org/fhir/elementdefinition-definitions.html#ElementDefinition.defaultValue_x_)
  [key in `defaultValue${FHIROpenTypeSuffix}`]?: unknown;
} & {
  //fixed[x] (https://hl7.org/fhir/elementdefinition-definitions.html#ElementDefinition.fixed_x_)
  [key in `fixed${FHIROpenTypeSuffix}`]?: unknown;
} & {
  //pattern[x] (https://hl7.org/fhir/elementdefinition-definitions.html#ElementDefinition.pattern_x_)
  [key in `pattern${FHIROpenTypeSuffix}`]?: unknown;
};

export interface PackageMeta {
  name: string;
  version: string;
}

// One place an extension may be used in.
export interface FHIRSchemaExtensionContext {
  // `element` — a path (`Patient.name`, `HumanName`, `Element`); `extension` — the url of
  // the extension it may be used inside; `fhirpath` — an expression that selects the places.
  type: string;
  expression: string;
  // The FHIR versions this context is for; absent — every version.
  startFhirVersion?: string;
  endFhirVersion?: string;
  extension?: StructureDefinitionExtension[];
}

export interface FHIRSchema {
  url: string;
  version?: string;
  name: string;
  type: string;
  kind: string;
  derivation?: 'specialization' | 'constraint';
  regex?: string;
  base?: string;
  abstract?: boolean;
  // An extension definition: where the extension may be used (`StructureDefinition.context`),
  // what has to hold there (`contextInvariant`), and the FHIR versions the definition is
  // for (`version-specific-use`). DESIGN.md §5.18.
  context?: FHIRSchemaExtensionContext[];
  contextInvariant?: string[];
  startFhirVersion?: string;
  endFhirVersion?: string;
  class: string;
  description?: string;
  package_name?: string;
  package_version?: string;
  package_id?: string;
  package_meta?: PackageMeta;
  // Mode `all`: StructureDefinition metadata with no field of its own (title, date,
  // publisher, …).
  fhir?: Record<string, unknown>;
  // A primitive type: its `value` row — a system type, with its regex and limits.
  value?: FHIRSchemaElement;
  // What the root row (`Patient`, `Extension`) says about the type itself.
  // `short` in both modes, `definition` and `comment` in mode `all`.
  short?: string;
  definition?: string;
  comment?: string;
  // The cardinality of the root row is not "how many times the type occurs": it bounds
  // every USE of the type (for an extension: on one element). Stored by its meaning, and
  // only when the root row states it — absent means "as the base says", and the root of
  // every chain says `0..*`.
  //   repeats:   max — `false` for `..1` (may be used once), `true` for `..*`
  //   mandatory: min — `true` for `1..` (where it is used, it must be present)
  repeats?: boolean;
  mandatory?: boolean;
  // The other fields of the root row, as on any element.
  isModifier?: boolean;
  isModifierReason?: string;
  mustSupport?: boolean;
  binding?: FHIRSchemaElement['binding'];
  elements?: { [key in string]: FHIRSchemaElement };
  required?: string[];
  excluded?: string[];
  constraint?: Record<
    string,
    {
      expression: string;
      human: string;
      severity: string;
      suppress?: boolean;
    }
  >;
}

// What a row of a differential says about slicing, on the way from its path to the actions:
// the slicing of the element (with the bounds of the element itself) and the bounds of a slice.
export type PathSlicing = NonNullable<StructureDefinitionElement['slicing']> & {
  min?: number;
  max?: number;
};
export type PathSlice = { min?: number; max?: number };

export interface PathComponent {
  el: string;
  slicing?: PathSlicing;
  sliceName?: string;
  slice?: PathSlice;
}

export type Action =
  | { type: 'enter'; el: string }
  | { type: 'exit'; el: string }
  | { type: 'enter-slice'; sliceName: string }
  | { type: 'exit-slice'; sliceName: string; slicing?: PathSlicing; slice?: PathSlice };

export interface ConversionContext {
  package_meta?: Record<string, unknown>;
  // Snapshot mode: keep an explicit `max` on a non-array element (e.g. a
  // constraint tightening an inherited array to max=1) instead of dropping it.
  // The canonical translate leaves this off so genuine scalars stay sparse.
  explicitMaxCardinality?: boolean;
  // `minimal` (default): what a validator needs, plus `short` and the whole binding.
  // `all`: everything the StructureDefinition says, so that it can be written back:
  // `definition` and `comment` as fields of the element, the other documentation fields
  // under `fhir` for now (docs/converter-status.md §16).
  mode?: 'minimal' | 'all';
}

// FHIR types

export type Coding = {
  code?: string;
  display?: string;
  system?: string;
};

export type CodeableConcept = {
  coding?: Coding[];
  text?: string;
};

export type OperationOutcomeIssue = {
  severity: string;
  code: string;
  details?: CodeableConcept;
  diagnostics?: string;
  expression?: string[];
  id?: string;
  location?: string[];
};

export type Resource = { resourceType: string };

export type OperationOutcome = Resource & {
  resourceType: 'OperationOutcome';
  issue?: OperationOutcomeIssue[];
};
