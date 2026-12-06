import type { FHIRSchemaElement, StructureDefinitionElement } from './types.js';

type SchemaBinding = NonNullable<FHIRSchemaElement['binding']>;
type FhirBinding = NonNullable<StructureDefinitionElement['binding']>;

const HL7 = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-';

// Extensions of ElementDefinition.binding that are a plain field of the schema binding.
// Any other extension stays in `binding.extension` as it is written.
const EXTENSION_FIELDS = [
  { field: 'bindingName', url: `${HL7}bindingName`, value: 'valueString' },
  { field: 'isCommonBinding', url: `${HL7}isCommonBinding`, value: 'valueBoolean' },
  { field: 'maxValueSet', url: `${HL7}maxValueSet`, value: 'valueCanonical' },
  { field: 'minValueSet', url: `${HL7}minValueSet`, value: 'valueCanonical' },
] as const;

// ElementDefinition.binding -> the binding of a schema element. Nothing is dropped: the
// native fields (`description`, R5 `additional`) are copied, the known extensions become
// fields, the others are kept under `extension`.
// The fields are written in the order the source has them, and bindingToFhir() reads them
// back in that order — so the extensions come back in their original order.
export function bindingToSchema(binding: FhirBinding): SchemaBinding {
  const out: Record<string, unknown> = { strength: binding.strength };
  if (binding.valueSet) out.valueSet = binding.valueSet;
  for (const [key, value] of Object.entries(binding)) {
    if (key === 'strength' || key === 'valueSet' || key === 'extension') continue;
    if (value !== undefined) out[key] = value;
  }
  for (const extension of binding.extension ?? []) {
    const known = EXTENSION_FIELDS.find((f) => f.url === extension.url);
    const value = known ? (extension as Record<string, unknown>)[known.value] : undefined;
    // A known extension written another way (another value type, an id, twice) is kept
    // as it is.
    const plain = Object.keys(extension).length === 2;
    if (known && value !== undefined && plain && out[known.field] === undefined) {
      out[known.field] = value;
    } else {
      out.extension = [...((out.extension as unknown[] | undefined) ?? []), extension];
    }
  }
  return out as SchemaBinding;
}

export function bindingToFhir(binding: SchemaBinding | undefined): FhirBinding | undefined {
  if (!binding) return undefined;
  const out: Record<string, unknown> = {};
  const extension: unknown[] = [];
  for (const [key, value] of Object.entries(binding)) {
    if (value === undefined) continue;
    const known = EXTENSION_FIELDS.find((f) => f.field === key);
    if (known) extension.push({ url: known.url, [known.value]: value });
    else if (key === 'extension') extension.push(...(value as unknown[]));
    else out[key] = value;
  }
  if (extension.length > 0) out.extension = extension;
  return out as FhirBinding;
}
