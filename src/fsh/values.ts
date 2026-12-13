// FSH values (`#code`, `$loinc#1234-5 "Display"`, `5 'mg'`, `Reference(Pat1)`) as FHIR JSON,
// shaped by the type of the element they are assigned to — the way SUSHI assigns them.

type Json = Record<string, unknown>;

export interface ValueNames {
  /** A CodeSystem named in the FSH (name or id) → its url; anything else as is. */
  system(nameOrUrl: string): string;
  /** `Reference(X)`: X an Instance of the FSH → `Type/id`; anything else as is. */
  reference(target: string): string;
  /** `Canonical(X)`: X an entity of the FSH → its url. */
  canonical(name: string): string | undefined;
}

const kind = (value: unknown): string =>
  value !== null && typeof value === 'object' ? (value.constructor?.name ?? '') : typeof value;

function coding(code: Json, names: ValueNames): Json {
  const out: Json = { code: code.code };
  if (typeof code.system === 'string') {
    // `system|version#code`, as SUSHI splits it.
    const [system = '', ...version] = code.system.split('|');
    out.system = names.system(system);
    if (version.length) out.version = version.join('|');
  }
  if (code.display !== undefined) out.display = code.display;
  return out;
}

function quantity(value: Json, names: ValueNames): Json {
  const out: Json = {};
  if (value.value !== undefined && value.value !== null) out.value = toNumber(value.value);
  const unit = value.unit as Json | undefined;
  if (unit) {
    out.code = unit.code;
    if (typeof unit.system === 'string') out.system = names.system(unit.system);
    if (unit.display !== undefined) out.unit = unit.display;
  }
  return out;
}

const toNumber = (value: unknown): unknown => (typeof value === 'bigint' ? Number(value) : value);

/** The JSON of `value` in an element of `type` (`undefined` — the type is not known). */
export function fhirValue(value: unknown, type: string | undefined, names: ValueNames): unknown {
  switch (kind(value)) {
    case 'bigint':
      return Number(value);
    case 'FshCode': {
      const code = value as Json;
      if (type === 'Coding') return coding(code, names);
      if (type === 'CodeableConcept') return { coding: [coding(code, names)] };
      if (type === 'Quantity' || type === 'Age' || type === 'Duration' || type === 'Count') {
        const { display: _d, ...rest } = coding(code, names);
        return rest;
      }
      return code.code;
    }
    case 'FshQuantity':
      return quantity(value as Json, names);
    case 'FshRatio': {
      const ratio = value as Json;
      return {
        numerator: quantity(ratio.numerator as Json, names),
        denominator: quantity(ratio.denominator as Json, names),
      };
    }
    case 'FshReference': {
      const ref = value as Json;
      const out: Json = { reference: names.reference(String(ref.reference)) };
      if (ref.display !== undefined) out.display = ref.display;
      return out;
    }
    case 'FshCanonical': {
      const canonical = value as Json;
      const url = names.canonical(String(canonical.entityName)) ?? String(canonical.entityName);
      return canonical.version ? `${url}|${canonical.version}` : url;
    }
    default:
      return value;
  }
}

/** `#code` and friends where a plain JSON value is wanted (caret rules on definitions). */
export function plainValue(value: unknown, names: ValueNames): unknown {
  if (kind(value) === 'FshCode') return (value as Json).code;
  return fhirValue(value, undefined, names);
}
