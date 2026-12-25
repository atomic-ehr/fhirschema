// STU3 writes three things of an ElementDefinition in another shape than R4 and later.
// They are brought to the current shape before anything else reads the definition, so
// the rest of the converter knows one shape only.
//
//   type.profile, type.targetProfile   one uri            → a list of one
//   several `type` entries of one code that differ only in `targetProfile`
//     (`Reference` once per target)                       → one entry with the targets
//   binding.valueSetReference { reference }, binding.valueSetUri
//                                                         → binding.valueSet
//
// And one thing of the definition of an extension (extension-context.ts):
//
//   contextType + context: ['Patient.name']               → context: [{ type, expression }]
//
// A definition already in the current shape is returned as it is — the same object.

import { defined } from './defined.js';
import { currentContext } from './extension-context.js';
import type { StructureDefinition, StructureDefinitionElement } from './types.js';

type Row = StructureDefinitionElement;
type TypeEntry = NonNullable<Row['type']>[number];
type LegacyType = Omit<TypeEntry, 'profile' | 'targetProfile'> & {
  profile?: string | string[];
  targetProfile?: string | string[];
};
type LegacyBinding = NonNullable<Row['binding']> & {
  valueSetUri?: unknown;
  valueSetReference?: { reference?: unknown } & Record<string, unknown>;
};

export function withCurrentShapes(source: StructureDefinition): StructureDefinition {
  const definition = currentContext(source);
  const rows = definition.differential?.element;
  if (!Array.isArray(rows)) return definition;
  let changed = false;
  const current = rows.map((row) => {
    const next = currentRow(row);
    if (next !== row) changed = true;
    return next;
  });
  if (!changed) return definition;
  return { ...definition, differential: { ...definition.differential, element: current } };
}

function currentRow(row: Row): Row {
  const type = currentTypes(row.type as LegacyType[] | undefined);
  const binding = currentBinding(row.binding as LegacyBinding | undefined);
  if (type === row.type && binding === row.binding) return row;
  return { ...row, ...defined({ type, binding }) };
}

function currentTypes(types: LegacyType[] | undefined): Row['type'] {
  if (!Array.isArray(types)) return types;
  const legacy = types.some(
    (type) => typeof type.profile === 'string' || typeof type.targetProfile === 'string',
  );
  if (!legacy) return types as Row['type'];

  const out: TypeEntry[] = [];
  // One entry per code and whatever else the entry says, the targets gathered in order.
  const byRest = new Map<string, TypeEntry>();
  for (const type of types) {
    const { profile, targetProfile, ...rest } = type;
    const entry: TypeEntry = { ...rest };
    if (profile !== undefined) entry.profile = typeof profile === 'string' ? [profile] : profile;
    if (targetProfile === undefined) {
      out.push(entry);
      continue;
    }
    const targets = typeof targetProfile === 'string' ? [targetProfile] : targetProfile;
    const key = JSON.stringify({ ...rest, profile: entry.profile });
    const known = byRest.get(key);
    if (known) {
      known.targetProfile = [...(known.targetProfile ?? []), ...targets];
      continue;
    }
    entry.targetProfile = [...targets];
    byRest.set(key, entry);
    out.push(entry);
  }
  return out;
}

function currentBinding(binding: LegacyBinding | undefined): Row['binding'] {
  if (!binding || typeof binding !== 'object') return binding;
  if (binding.valueSetUri === undefined && binding.valueSetReference === undefined) return binding;
  const { valueSetUri, valueSetReference, ...rest } = binding;
  const reference = valueSetReference?.reference;
  const valueSet =
    typeof valueSetUri === 'string'
      ? valueSetUri
      : typeof reference === 'string'
        ? reference
        : undefined;
  if (valueSet === undefined || rest.valueSet !== undefined) return binding;
  // A reference that says more than where the value set is (a display, an extension) is
  // kept next to `valueSet`: nothing the definition says is dropped.
  const more = valueSetReference !== undefined && Object.keys(valueSetReference).length > 1;
  return { ...rest, valueSet, ...(more ? { valueSetReference } : {}) } as Row['binding'];
}
