// Where an extension may be used: `StructureDefinition.context`, `contextInvariant` and
// the FHIR versions the definition — or one of its contexts — is for
// (`…/StructureDefinition/version-specific-use`). Kept in the header of the schema, in
// one shape for every FHIR version; the validator reads them (DESIGN.md §5.18).
//
//   context: [{ type: 'element', expression: 'Patient.name' }, …]
//   contextInvariant: ['%resource.is(Questionnaire)']
//   startFhirVersion / endFhirVersion — on the header and on a context entry
//
// STU3 writes `contextType` once and `context` as strings; legacy-shapes.ts brings that
// to the current shape first.

import { majorVersion } from './binding.js';
import type {
  FHIRSchema,
  FHIRSchemaExtensionContext,
  StructureDefinition,
  StructureDefinitionExtension,
} from './types.js';

export const VERSION_SPECIFIC_USE = 'http://hl7.org/fhir/StructureDefinition/version-specific-use';

type Range = { startFhirVersion?: string; endFhirVersion?: string };

const stringValueOf = (extension: StructureDefinitionExtension): string | undefined => {
  for (const [key, value] of Object.entries(extension)) {
    if (key.startsWith('value') && typeof value === 'string') return value;
  }
  return undefined;
};

// The version range among `extensions`, and the extensions that are something else.
function takeRange(extensions: unknown): { range: Range; rest: StructureDefinitionExtension[] } {
  const range: Range = {};
  const rest: StructureDefinitionExtension[] = [];
  for (const extension of Array.isArray(extensions) ? extensions : []) {
    if (extension?.url !== VERSION_SPECIFIC_USE) {
      rest.push(extension);
      continue;
    }
    for (const part of Array.isArray(extension.extension) ? extension.extension : []) {
      const value = stringValueOf(part);
      if (value === undefined) continue;
      if (part.url === 'startFhirVersion') range.startFhirVersion = value;
      if (part.url === 'endFhirVersion') range.endFhirVersion = value;
    }
  }
  return { range, rest };
}

function rangeExtension(range: Range): StructureDefinitionExtension | undefined {
  const parts: StructureDefinitionExtension[] = [];
  if (range.startFhirVersion !== undefined) {
    parts.push({ url: 'startFhirVersion', valueCode: range.startFhirVersion });
  }
  if (range.endFhirVersion !== undefined) {
    parts.push({ url: 'endFhirVersion', valueCode: range.endFhirVersion });
  }
  return parts.length > 0 ? { url: VERSION_SPECIFIC_USE, extension: parts } : undefined;
}

type Header = Pick<
  FHIRSchema,
  'context' | 'contextInvariant' | 'startFhirVersion' | 'endFhirVersion'
>;

/** What the definition says about where it may be used, as header fields of the schema. */
export function contextToSchema(definition: StructureDefinition): Header {
  const header: Header = {};
  if (Array.isArray(definition.context)) {
    const context: FHIRSchemaExtensionContext[] = [];
    for (const entry of definition.context) {
      if (entry === null || typeof entry !== 'object') continue;
      const { type, expression, extension, ...other } = entry as Record<string, unknown>;
      if (typeof type !== 'string' || typeof expression !== 'string') continue;
      const { range, rest } = takeRange(extension);
      context.push({
        type,
        expression,
        ...range,
        ...(rest.length > 0 && { extension: rest }),
        ...other,
      });
    }
    if (context.length > 0) header.context = context;
  }
  if (Array.isArray(definition.contextInvariant)) {
    const invariants = definition.contextInvariant.filter(
      (expression): expression is string => typeof expression === 'string',
    );
    if (invariants.length > 0) header.contextInvariant = invariants;
  }
  const { range } = takeRange(definition.extension);
  if (range.startFhirVersion !== undefined) header.startFhirVersion = range.startFhirVersion;
  if (range.endFhirVersion !== undefined) header.endFhirVersion = range.endFhirVersion;
  return header;
}

/**
 * The same, back in a StructureDefinition. STU3 has one `contextType` for the whole
 * definition and cannot tell a resource from a data type any more: `extension` when
 * every context is one, else `resource`.
 */
export function contextToFhir(
  schema: FHIRSchema,
  fhirVersion: string | undefined,
): Partial<StructureDefinition> {
  const out: Partial<StructureDefinition> = {};
  const own = rangeExtension(schema);
  if (own) out.extension = [own];
  if (schema.contextInvariant) out.contextInvariant = [...schema.contextInvariant];
  if (!schema.context) return out;
  if (majorVersion(fhirVersion) === 3) {
    out.contextType = schema.context.every((entry) => entry.type === 'extension')
      ? 'extension'
      : 'resource';
    out.context = schema.context.map((entry) =>
      entry.type !== 'extension' && entry.expression === 'Element' ? '*' : entry.expression,
    );
    return out;
  }
  out.context = schema.context.map((entry) => {
    const { type, expression, startFhirVersion, endFhirVersion, extension, ...other } = entry;
    const range = rangeExtension({ startFhirVersion, endFhirVersion });
    const extensions = [...(range ? [range] : []), ...(extension ?? [])];
    return { ...(extensions.length > 0 && { extension: extensions }), type, expression, ...other };
  });
  return out;
}

/**
 * STU3 → the current shape: `contextType: 'resource' | 'datatype' | 'extension'` with
 * `context: ['Patient.name']`. `*` is "any element".
 */
export function currentContext(definition: StructureDefinition): StructureDefinition {
  const legacy = definition as StructureDefinition & { contextType?: unknown };
  const strings =
    Array.isArray(definition.context) &&
    definition.context.some((entry: unknown) => typeof entry === 'string');
  if (legacy.contextType === undefined && !strings) return definition;
  const { contextType, context, ...rest } = legacy;
  const type = contextType === 'extension' ? 'extension' : 'element';
  const entries = (Array.isArray(context) ? context : []).map((entry: unknown) =>
    typeof entry === 'string'
      ? { type, expression: type === 'element' && entry === '*' ? 'Element' : entry }
      : entry,
  );
  return { ...rest, ...(entries.length > 0 && { context: entries }) } as StructureDefinition;
}
