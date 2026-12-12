// Schema paths: why a rule applied to a piece of data — the chain of schemas
// that led from a schema the validation started with to the node the rule is
// written on. Reference: docs/validator-schema-paths.md.

/** Why a root schema is in the set. */
export type SchemaRootVia =
  | 'argument'
  | 'additionalProfiles'
  | 'resourceType'
  | 'meta.profile'
  | 'extension'
  | 'built-in';

export type SchemaStep =
  /** A schema the validation started from. */
  | { step: 'root'; schema: string; via: SchemaRootVia }
  /** To the schema's `base`. */
  | { step: 'base'; schema: string }
  /** Into `elements.<name>`. */
  | { step: 'element'; name: string }
  /** To the schema of the element's `type`. */
  | { step: 'type'; schema: string }
  /** To a profile of the element's type (`profiles`) — with `path`, to that element of it. */
  | { step: 'typeProfile'; schema: string; path?: string }
  /** Into the schema of the slice the item matched. */
  | { step: 'slice'; name: string }
  /** The element is defined elsewhere (`elementReference`). */
  | { step: 'elementReference'; schema: string; path: string }
  /** The element is held to an element of a profile as well (`elementReference.profile`). */
  | { step: 'elementReferenceProfile'; schema: string; path: string };

export type SchemaPath = SchemaStep[];

const tail = (canonical: string): string => canonical.slice(canonical.lastIndexOf('/') + 1);

/**
 * Render a schema path for people:
 * `us-core-patient (meta.profile) → base Patient → name → type HumanName → use`.
 * Canonical URLs are cut to their last segment — programs should read the steps.
 */
export function formatSchemaPath(path: SchemaPath): string {
  return path.map(formatStep).join(' → ');
}

function formatStep(s: SchemaStep): string {
  switch (s.step) {
    case 'root':
      return `${tail(s.schema)} (${s.via})`;
    case 'base':
      return `base ${tail(s.schema)}`;
    case 'element':
      return s.name;
    case 'type':
      return `type ${tail(s.schema)}`;
    case 'typeProfile':
      return s.path ? `profile ${tail(s.schema)} ${s.path}` : `profile ${tail(s.schema)}`;
    case 'slice':
      return `slice ${s.name}`;
    case 'elementReference':
      return `ref ${tail(s.schema)} ${s.path}`;
    case 'elementReferenceProfile':
      return `held to ${tail(s.schema)} ${s.path}`;
  }
}
