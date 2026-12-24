// The canonical address of the core definitions (`…/StructureDefinition/Patient`) and the
// ways a type name and that address turn into each other. One place, used by the converter,
// the validator and the FSH compiler.

/** The prefix of every core definition: `http://hl7.org/fhir/StructureDefinition/`. */
export const CORE_STRUCTURE_DEFINITION = 'http://hl7.org/fhir/StructureDefinition/';

/**
 * An absolute URI: a scheme, a colon and a rest without whitespace — `http://…`,
 * `HTTPS://…`, `urn:uuid:…`, `urn:oid:…`. The scheme is case-insensitive (RFC 3986 §3.1);
 * the reference validator reads it as `Utilities.isAbsoluteUrl`. One test for the
 * converter, the validator and the FSH compiler. It is this shape and no more — not a parse
 * of RFC 3986: `urn:` with nothing after it is not one, `c:\path` is.
 */
export function isAbsoluteUri(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\S+$/i.test(url);
}

/**
 * The version a definition is of: the one it states, else the one of its package — the rule
 * of the package manager (fcm, "Which entry answers"). A definition that states none and
 * comes from no package is of no version: it is not the answer to `url|version`.
 */
export function versionOfDefinition(definition: {
  version?: string;
  package_version?: string;
}): string | undefined {
  return definition.version ?? definition.package_version;
}

/** The core url of a type name: `Patient` → `…/StructureDefinition/Patient`. */
export function coreUrl(name: string): string {
  return `${CORE_STRUCTURE_DEFINITION}${name}`;
}

/** A type as `type` / `type.code` write it: a name is a core type, a url stays as it is. */
export function typeUrl(type: string): string {
  return isAbsoluteUri(type) ? type : coreUrl(type);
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
