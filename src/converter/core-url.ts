// The canonical address of the core definitions (`…/StructureDefinition/Patient`) and the
// ways a type name and that address turn into each other. One place, used by the converter,
// the validator and the FSH compiler.

/** The prefix of every core definition: `http://hl7.org/fhir/StructureDefinition/`. */
export const CORE_STRUCTURE_DEFINITION = 'http://hl7.org/fhir/StructureDefinition/';

/** The core url of a type name: `Patient` → `…/StructureDefinition/Patient`. */
export function coreUrl(name: string): string {
  return `${CORE_STRUCTURE_DEFINITION}${name}`;
}

/** A type as `type` / `type.code` write it: a name is a core type, a url stays as it is. */
export function typeUrl(type: string): string {
  return type.includes(':') ? type : coreUrl(type);
}

/** The name a core url is the definition of (`…/StructureDefinition/Patient` → `Patient`). */
export function coreNameOf(url: string): string | undefined {
  return url.startsWith(CORE_STRUCTURE_DEFINITION)
    ? url.slice(CORE_STRUCTURE_DEFINITION.length)
    : undefined;
}

/** A bare type name as the walk writes a reference to a type (`Patient`, `string`). */
export function isTypeName(ref: string): boolean {
  return /^[A-Za-z][A-Za-z0-9]*$/.test(ref);
}
