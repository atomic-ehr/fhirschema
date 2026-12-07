// The `elementdefinition-type-must-support` extension: which of the types of a `value[x]`
// and which of the targets of a Reference an implementation must support
// (docs/type-entries.md). In a schema it is `typeMustSupport` of the element (for a
// `value[x]` — of the variant of that type) and `mustSupport` of the entry of `refers`.
import type { StructureDefinitionExtension } from './types.js';

export const TYPE_MUST_SUPPORT_EXTENSION =
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-type-must-support';

// The mark of a type entry, or of one item of `_targetProfile`. `undefined` — not marked.
export function typeMustSupportOf(
  holder: { extension?: StructureDefinitionExtension[] } | null | undefined,
): boolean | undefined {
  const value = holder?.extension?.find(
    (ext) => ext.url === TYPE_MUST_SUPPORT_EXTENSION,
  )?.valueBoolean;
  return typeof value === 'boolean' ? value : undefined;
}

export const typeMustSupportExtension = (value: boolean): StructureDefinitionExtension => ({
  url: TYPE_MUST_SUPPORT_EXTENSION,
  valueBoolean: value,
});
