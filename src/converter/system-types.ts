// FHIRPath system types — `http://hl7.org/fhirpath/System.String` and its seven siblings.
// A StructureDefinition uses them where a value is "bare": it has no `id` and no
// `extension` of its own (the `value` of a primitive type, `Element.id`, `Resource.id`,
// `Extension.url`). The FHIR type the value conforms to is stated next to it, in the
// `structuredefinition-fhir-type` extension. docs/system-types.md.

export const SYSTEM_TYPE_NAMESPACE = 'http://hl7.org/fhirpath/';
export const FHIR_TYPE_EXTENSION =
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-fhir-type';
export const REGEX_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/regex';

// The FHIR type a system type stands for when nothing says otherwise. Measured on the
// base definitions of R4, R4B, R5 and R6: outside the `value` of a primitive type the
// extension differs from this in three places only (`Extension.url` -> uri,
// `Resource.id` / `Element.id` -> id in some versions).
const DEFAULT_FHIR_TYPE: Record<string, string> = {
  'System.String': 'string',
  'System.Boolean': 'boolean',
  'System.Integer': 'integer',
  'System.Long': 'integer64',
  'System.Decimal': 'decimal',
  'System.Date': 'date',
  'System.DateTime': 'dateTime',
  'System.Time': 'time',
};

// A schema comes from outside (a fixture, a hand-written test, a profile read from XML),
// so `type` is not trusted to be a string.
export const isSystemType = (type: unknown): type is string =>
  typeof type === 'string' && type.startsWith('System.');

// `http://hl7.org/fhirpath/System.String` -> `System.String`; anything else -> undefined.
export function systemTypeOfCode(code: string | undefined): string | undefined {
  // `code` is whatever the source holds: a profile read from XML may carry it as an object.
  return typeof code === 'string' && code.startsWith(`${SYSTEM_TYPE_NAMESPACE}System.`)
    ? code.slice(SYSTEM_TYPE_NAMESPACE.length)
    : undefined;
}

// `ownerType`: the primitive type whose `value` this is — there the obvious FHIR type is
// the primitive itself (`date.value` is a `date`).
export function defaultFhirType(systemType: string, ownerType?: string): string | undefined {
  return ownerType ?? DEFAULT_FHIR_TYPE[systemType];
}

// The FHIR type a value of a system type conforms to. `fhirType` is what the schema
// states: a name, `null` (the source has no fhir-type extension) or nothing (the default).
export function fhirTypeOfSystemValue(
  systemType: string,
  fhirType: string | null | undefined,
  ownerType?: string,
): string | undefined {
  return fhirType ?? defaultFhirType(systemType, ownerType);
}
