// The compiler builds a profile as a tree of FHIRSchema-shaped nodes that say only what
// the FSH changed; here that tree is written out as a StructureDefinition with a
// differential — the rows SUSHI would write before it takes a snapshot. `translate` reads
// these rows back into the same tree (test/unit/fsh-differential.test.ts).
import { bindingToFhir } from '../converter/binding.js';
import { contextToFhir } from '../converter/extension-context.js';
import { extensionSlicesAsSlicing, isAbsolute } from '../converter/extension-slices.js';
import type { FHIRSchema, FHIRSchemaElement } from '../converter/types.js';

type Json = Record<string, unknown>;
type Node = FHIRSchemaElement & Json;

export interface DifferentialOptions {
  fhirVersion?: string;
  /** `id` of the StructureDefinition; the last segment of the url when absent. */
  id?: string;
}

// Element fields copied to the row as they are.
const PLAIN = ['short', 'mustSupport', 'isModifier', 'isSummary', 'maxLength', 'minLength'];

export function toDifferential(schema: FHIRSchema, options: DifferentialOptions = {}): Json {
  const fhirVersion = options.fhirVersion ?? '4.0.1';
  const url = String(schema.url);
  const id = options.id ?? url.slice(url.lastIndexOf('/') + 1);
  const logical = schema.kind === 'logical';
  // A logical model's type is its url, which is no element path: its rows start with the id.
  const root = logical ? id : String(schema.type);
  const rows: Json[] = [];
  const rootRow: Json = { id: root, path: root };
  const head = schema as unknown as Json;
  for (const key of PLAIN) if (head[key] !== undefined) rootRow[key] = head[key];
  const constraints = constraintRows(schema.constraint, url);
  if (constraints) rootRow.constraint = constraints;
  rows.push(rootRow);
  writeChildren(schema as unknown as Node, root, root, rows, url, fhirVersion);

  const sd: Json = {
    resourceType: 'StructureDefinition',
    id,
    url,
    name: schema.name,
    status: 'active',
    fhirVersion,
    kind: schema.kind,
    abstract: schema.abstract ?? false,
    type: schema.type,
    ...(schema.base && { baseDefinition: schema.base }),
    derivation: schema.derivation,
    ...(schema.context && contextToFhir(schema, fhirVersion)),
    differential: { element: rows },
  };
  if (schema.version) sd.version = schema.version;
  return sd;
}

function writeChildren(
  node: Node,
  id: string,
  path: string,
  rows: Json[],
  source: string,
  fhirVersion: string,
): void {
  const elements = (node.elements ?? {}) as Record<string, Node>;
  const required = new Set(node.required ?? []);
  const excluded = new Set(node.excluded ?? []);
  const written = new Set<string>();

  for (const [name, child] of Object.entries(elements)) {
    if (child.choiceOf && elements[child.choiceOf]?.choices) continue;
    written.add(name);
    if (child.choiceOf) {
      // A variant whose declaration is inherited (`valueCodeableConcept` of a choice the
      // parent narrowed): a type slice of the choice.
      const choice = `${child.choiceOf}[x]`;
      writeVariant(child, name, `${id}.${choice}`, `${path}.${choice}`, rows, source, fhirVersion);
      continue;
    }
    if (child.choices) {
      writeChoice(node, name, child, id, path, rows, source, fhirVersion, {
        required: required.has(name),
        excluded: excluded.has(name),
      });
      continue;
    }
    writeElement(child, `${id}.${name}`, `${path}.${name}`, rows, source, fhirVersion, {
      required: required.has(name),
      excluded: excluded.has(name),
    });
  }
  // Cardinality of an element the FSH did not otherwise touch.
  for (const name of new Set([...required, ...excluded])) {
    if (written.has(name)) continue;
    const row: Json = { id: `${id}.${name}`, path: `${path}.${name}` };
    if (excluded.has(name)) row.max = '0';
    else row.min = 1;
    rows.push(row);
  }
}

interface Card {
  required: boolean;
  excluded: boolean;
}

function writeElement(
  node: Node,
  id: string,
  path: string,
  rows: Json[],
  source: string,
  fhirVersion: string,
  card: Card,
  extra: Json = {},
): void {
  // Extension slots keep their slices by name; as rows they are ordinary slicing by url.
  const element = (node as Json).slices ? (extensionSlicesAsSlicing(node) as Node) : node;
  const row: Json = { id, path, ...extra };
  cardinality(element, row, card);
  fields(element, row, source, fhirVersion);
  const slicing = element.slicing as Json | undefined;
  // The slicing of an extension slot by url is inherited (Extension.extension, every
  // DomainResource.extension); a row states it only when the profile set its rules.
  const inherited = element !== node && (node as Json).rules === undefined;
  const slicingSaid = slicing && ['discriminator', 'rules', 'ordered'].some((k) => k in slicing);
  if (slicingSaid && !inherited) {
    row.slicing = {
      ...(slicing.discriminator !== undefined && { discriminator: slicing.discriminator }),
      ...(slicing.ordered !== undefined && { ordered: slicing.ordered }),
      ...(slicing.rules !== undefined && { rules: slicing.rules }),
    };
  }
  rows.push(row);
  writeChildren(element, id, path, rows, source, fhirVersion);
  const slices = (slicing?.slices ?? {}) as Record<string, Json>;
  for (const [name, slice] of Object.entries(slices)) {
    const schema = { ...((slice.schema ?? {}) as Node) } as Node;
    const sliceRow: Json = { sliceName: name };
    if (slice.min !== undefined) sliceRow.min = slice.min;
    if (slice.max !== undefined) sliceRow.max = String(slice.max);
    // An extension slice by an absolute url is that extension's profile.
    if (schema.type === 'Extension' && typeof schema.url === 'string' && isAbsolute(schema.url)) {
      const { url, type: _type, ...rest } = schema as Node & { url: string };
      sliceRow.type = [{ code: 'Extension', profile: [url] }];
      writeElement(
        rest as Node,
        `${id}:${name}`,
        path,
        rows,
        source,
        fhirVersion,
        NO_CARD,
        sliceRow,
      );
      continue;
    }
    writeElement(schema, `${id}:${name}`, path, rows, source, fhirVersion, NO_CARD, sliceRow);
  }
}

const NO_CARD: Card = { required: false, excluded: false };

function writeChoice(
  _owner: Node,
  name: string,
  choice: Node,
  id: string,
  path: string,
  rows: Json[],
  source: string,
  fhirVersion: string,
  card: Card,
): void {
  const choiceId = `${id}.${name}[x]`;
  const choicePath = `${path}.${name}[x]`;
  const row: Json = { id: choiceId, path: choicePath };
  cardinality(choice, row, card);
  const owner = _owner.elements as Record<string, Node>;
  const variants = (choice.choices ?? []).map((v) => ({ name: v, node: owner[v] }));
  if (variants.length === 0) row.max = '0';
  else row.type = variants.flatMap((v) => (v.node ? typeRows(v.node) : []));
  fields(choice, row, source, fhirVersion);
  const slicing = choice.slicing as Json | undefined;
  if (slicing?.discriminator) {
    row.slicing = {
      discriminator: slicing.discriminator,
      ordered: slicing.ordered ?? false,
      rules: slicing.rules ?? 'open',
    };
  }
  rows.push(row);
  for (const v of variants) {
    if (!v.node || !saysMore(v.node)) continue;
    writeVariant(v.node, v.name, choiceId, choicePath, rows, source, fhirVersion);
  }
}

// A variant says more than "this type is allowed": a binding, a value, its own elements.
function saysMore(variant: Node): boolean {
  return Object.keys(variant).some(
    (k) => !['type', 'choiceOf', 'profiles', 'refers', 'index'].includes(k),
  );
}

function writeVariant(
  variant: Node,
  name: string,
  choiceId: string,
  choicePath: string,
  rows: Json[],
  source: string,
  fhirVersion: string,
): void {
  const { choiceOf: _c, ...rest } = variant;
  writeElement(
    rest as Node,
    `${choiceId}:${name}`,
    choicePath,
    rows,
    source,
    fhirVersion,
    NO_CARD,
    {
      sliceName: name,
    },
  );
}

function cardinality(node: Node, row: Json, card: Card): void {
  if (card.excluded) {
    row.max = '0';
    return;
  }
  const min = node.min ?? (card.required ? 1 : undefined);
  if (min !== undefined && row.min === undefined) row.min = min;
  if (node.max !== undefined && row.max === undefined) row.max = String(node.max);
  else if (node.array && row.max === undefined) row.max = '*';
}

function fields(node: Node, row: Json, source: string, fhirVersion: string): void {
  if (node.type && !row.type) row.type = typeRows(node);
  for (const key of PLAIN) if (node[key] !== undefined) row[key] = node[key];
  for (const key of Object.keys(node)) {
    if (/^(minValue|maxValue)[A-Z]/.test(key)) row[key] = node[key];
  }
  for (const kind of ['fixed', 'pattern'] as const) {
    const v = node[kind] as { type?: string; value: unknown } | undefined;
    if (v) row[`${kind}${capitalize(v.type ?? String(node.type ?? 'string'))}`] = v.value;
  }
  if (node.binding) row.binding = bindingToFhir(node.binding, fhirVersion);
  const constraints = constraintRows(node.constraint, source);
  if (constraints) row.constraint = constraints;
}

function typeRows(node: Node): Json[] {
  if (!node.type) return [];
  const entry: Json = { code: node.type };
  const profiles = (node.profiles ?? []) as { schema?: string }[];
  if (profiles.length) entry.profile = profiles.map((p) => p.schema).filter(Boolean);
  const refers = (node.refers ?? []) as { profile?: string }[];
  if (refers.length) {
    entry.targetProfile = refers.map((r) => r.profile).filter(Boolean);
  }
  return [entry];
}

function constraintRows(
  constraint:
    | Record<string, { expression?: string; human?: string; severity?: string }>
    | undefined,
  source: string,
): Json[] | undefined {
  if (!constraint || Object.keys(constraint).length === 0) return undefined;
  return Object.entries(constraint).map(([key, c]) => ({
    key,
    severity: c.severity ?? 'error',
    human: c.human ?? '',
    expression: c.expression,
    source,
  }));
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
