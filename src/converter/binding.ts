import type {
  FHIRSchemaElement,
  StructureDefinitionElement,
  StructureDefinitionExtension,
} from './types.js';

type SchemaBinding = NonNullable<FHIRSchemaElement['binding']>;
type FhirBinding = NonNullable<StructureDefinitionElement['binding']>;
type Additional = Record<string, unknown>;

const HL7 = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-';
const ADDITIONAL_BINDING = 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding';
// R5 `ElementDefinition.binding.additional` written in an R4 / R4B definition with the
// cross-version extension: the same parts as the tools extension.
const ADDITIONAL_BINDING_R5 =
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.binding.additional';

// Extensions of ElementDefinition.binding that are a plain field of the schema binding.
const EXTENSION_FIELDS = [
  { field: 'bindingName', url: `${HL7}bindingName`, value: 'valueString' },
  { field: 'isCommonBinding', url: `${HL7}isCommonBinding`, value: 'valueBoolean' },
] as const;

// The schema binding has the R6 shape: every further value set is an entry of
// `additional` with a purpose. R4 / R4B write the same thing as extensions:
//   elementdefinition-maxValueSet  = additional { purpose: 'maximum' }
//   elementdefinition-minValueSet  = additional { purpose: 'minimum' }
//   tools additional-binding       = additional { key, purpose, valueSet, … }
const VALUE_SET_EXTENSIONS = [
  { purpose: 'maximum', url: `${HL7}maxValueSet` },
  { purpose: 'minimum', url: `${HL7}minValueSet` },
] as const;

// Parts of the tools `additional-binding` extension = fields of R6 `binding.additional`.
const ADDITIONAL_PARTS: Record<string, { value: string; repeats?: boolean }> = {
  key: { value: 'valueId' },
  purpose: { value: 'valueCode' },
  valueSet: { value: 'valueCanonical' },
  documentation: { value: 'valueMarkdown' },
  shortDoco: { value: 'valueString' },
  usage: { value: 'valueUsageContext', repeats: true },
  any: { value: 'valueBoolean' },
};

const isPlain = (extension: object): boolean => Object.keys(extension).length === 2;

// An extension that states an additional binding -> the R6 entry. `undefined` when the
// extension is written in a way the entry cannot hold (another value type, an id, an
// unknown part): then it is kept as an extension.
function additionalFromExtension(extension: StructureDefinitionExtension): Additional | undefined {
  const valueSet = VALUE_SET_EXTENSIONS.find((e) => e.url === extension.url);
  if (valueSet) {
    return isPlain(extension) && typeof extension.valueCanonical === 'string'
      ? { purpose: valueSet.purpose, valueSet: extension.valueCanonical }
      : undefined;
  }
  return extension.url === ADDITIONAL_BINDING ? entryOfParts(extension) : undefined;
}

// An extension of parts (`purpose`, `valueSet`, …) -> the R6 entry, or `undefined` when a
// part is not one the entry has.
function entryOfParts(extension: StructureDefinitionExtension): Additional | undefined {
  if (!isPlain(extension)) return undefined;
  const parts = extension.extension;
  if (!Array.isArray(parts)) return undefined;
  const out: Additional = {};
  for (const part of parts as StructureDefinitionExtension[]) {
    const known = ADDITIONAL_PARTS[part.url];
    if (!known || !isPlain(part) || part[known.value] === undefined) return undefined;
    if (known.repeats) out[part.url] = [...((out[part.url] as unknown[]) ?? []), part[known.value]];
    else if (out[part.url] !== undefined) return undefined;
    else out[part.url] = part[known.value];
  }
  return out.purpose !== undefined && out.valueSet !== undefined ? out : undefined;
}

// The extension without its `id` and without the `id` of its parts. An id is why the
// converter keeps the extension as it is (an entry has no place for it); it changes
// nothing in what the extension says.
function withoutIds(extension: StructureDefinitionExtension): StructureDefinitionExtension {
  const bare = (value: StructureDefinitionExtension) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'id'));
  const out = bare(extension) as StructureDefinitionExtension;
  if (Array.isArray(out.extension)) {
    out.extension = (out.extension as StructureDefinitionExtension[]).map((part) =>
      part && typeof part === 'object' ? (bare(part) as StructureDefinitionExtension) : part,
    );
  }
  return out;
}

// Every additional binding a schema binding states: the entries of `additional`, and the
// ones still written as extensions — the cross-version extension of an R4 / R4B
// definition, and a max / min value set or a tools extension that carries an `id`. Those
// stay under `extension` in the schema — the definition is given back as it was written —
// so a reader of the rules takes them from here.
export function additionalBindings(
  binding: { additional?: unknown; extension?: unknown } | undefined,
): Additional[] {
  const out: Additional[] = Array.isArray(binding?.additional) ? [...binding.additional] : [];
  const extensions = Array.isArray(binding?.extension) ? binding.extension : [];
  for (const extension of extensions as StructureDefinitionExtension[]) {
    if (!extension || typeof extension !== 'object') continue;
    const bare = withoutIds(extension);
    const entry =
      bare.url === ADDITIONAL_BINDING_R5 ? entryOfParts(bare) : additionalFromExtension(bare);
    if (entry) out.push(entry);
  }
  return out;
}

// The R4 way to write one `additional` entry. A bare maximum / minimum is the HL7
// extension; anything else is the tools extension. A field the tools extension has no
// part for (possible in an entry that came from R5+) is not written.
function additionalToExtension(entry: Additional): StructureDefinitionExtension {
  const keys = Object.keys(entry);
  const valueSet = VALUE_SET_EXTENSIONS.find((e) => e.purpose === entry.purpose);
  if (valueSet && keys.length === 2 && typeof entry.valueSet === 'string') {
    return { url: valueSet.url, valueCanonical: entry.valueSet };
  }
  const parts: StructureDefinitionExtension[] = [];
  for (const key of keys) {
    const known = ADDITIONAL_PARTS[key];
    if (!known) continue;
    const values = known.repeats ? (entry[key] as unknown[]) : [entry[key]];
    for (const value of values) parts.push({ url: key, [known.value]: value });
  }
  return { url: ADDITIONAL_BINDING, extension: parts };
}

// `4.0.1`, `4.3.0`, `5.0.0`, `6.0.0-ballot4`, `R5`. Unknown -> 4: the R4 way (extensions)
// is valid in every version, the native `additional` only from R5 on.
export const majorVersion = (fhirVersion: string | undefined): number => {
  const major = Number.parseInt(String(fhirVersion ?? '').replace(/^R/i, ''), 10);
  return Number.isNaN(major) ? 4 : major;
};

// ElementDefinition.binding -> the binding of a schema element. Nothing is dropped: the
// native fields (`description`, R5+ `additional`) are copied, the known extensions become
// fields or `additional` entries, the others are kept under `extension`.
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
    const value = known ? extension[known.value] : undefined;
    if (known && value !== undefined && isPlain(extension) && out[known.field] === undefined) {
      out[known.field] = value;
      continue;
    }
    const additional = additionalFromExtension(extension);
    if (additional) out.additional = [...((out.additional as unknown[]) ?? []), additional];
    else out.extension = [...((out.extension as unknown[]) ?? []), extension];
  }
  return out as SchemaBinding;
}

// The binding of a schema element -> ElementDefinition.binding of the given FHIR version:
// `additional` is a native field from R5 on, extensions before.
export function bindingToFhir(
  binding: SchemaBinding | undefined,
  fhirVersion?: string,
): FhirBinding | undefined {
  if (!binding) return undefined;
  const native = majorVersion(fhirVersion) >= 5;
  const out: Record<string, unknown> = {};
  const extension: unknown[] = [];
  for (const [key, value] of Object.entries(binding)) {
    if (value === undefined) continue;
    const known = EXTENSION_FIELDS.find((f) => f.field === key);
    if (known) extension.push({ url: known.url, [known.value]: value });
    else if (key === 'extension') extension.push(...(value as unknown[]));
    else if (key === 'additional' && !native) {
      extension.push(...(value as Additional[]).map(additionalToExtension));
    } else out[key] = value;
  }
  if (extension.length > 0) out.extension = extension;
  return out as FhirBinding;
}
