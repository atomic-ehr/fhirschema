// The name of a type inside the name of an element: `value[x]` of type `dateTime` is
// `valueDateTime`, a pattern of type `integer64` is `patternInteger64`. One rule, written
// once: the suffix is the type name with its first letter in upper case; back, a suffix that
// is a primitive type in upper case is that primitive, and any other suffix is the type
// itself (`Quantity`, `CodeableConcept` — a complex type is written the same both ways).
//
// The list of primitive types is the only table. It is the FHIR one (R4, R4B, R5): a type
// that is not in it is not turned into lower case, so a new complex type needs no entry.

export const PRIMITIVE_TYPE_NAMES = [
  'base64Binary',
  'boolean',
  'canonical',
  'code',
  'date',
  'dateTime',
  'decimal',
  'id',
  'instant',
  'integer',
  'integer64',
  'markdown',
  'oid',
  'positiveInt',
  'string',
  'time',
  'unsignedInt',
  'uri',
  'url',
  'uuid',
  'xhtml',
] as const;

/** `dateTime` → `DateTime`, `Quantity` → `Quantity`. An empty name has no suffix. */
export function suffixOfType(type: string): string {
  return type ? type.charAt(0).toUpperCase() + type.slice(1) : type;
}

const PRIMITIVE_OF_SUFFIX: ReadonlyMap<string, string> = new Map(
  PRIMITIVE_TYPE_NAMES.map((type) => [suffixOfType(type), type]),
);

/** `DateTime` → `dateTime`, `Quantity` → `Quantity`: the type a suffix stands for. */
export function typeOfSuffix(suffix: string): string {
  return PRIMITIVE_OF_SUFFIX.get(suffix) ?? suffix;
}
