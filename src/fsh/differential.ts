// The compiler builds a profile as a tree of FHIRSchema-shaped nodes that say only what
// the FSH changed; here that tree is written out as a StructureDefinition with a
// differential — the rows SUSHI would write before it takes a snapshot. `translate` reads
// these rows back into the same tree (test/unit/fsh-differential.test.ts).
import { bindingToFhir } from '../converter/binding.js';
import { contextToFhir } from '../converter/extension-context.js';
import { isAbsoluteUri } from '../converter/core-url.js';
import { extensionSlicesAsSlicing } from '../converter/extension-slices.js';
import { suffixOfType } from '../converter/type-suffix.js';
import type { FHIRSchema, FHIRSchemaElement } from '../converter/types.js';
import { DEFAULT_FSH_OPTIONS } from './parse.js';

type Json = Record<string, unknown>;
type Node = FHIRSchemaElement & Json;

export interface DifferentialOptions {
  /** Default `DEFAULT_FSH_OPTIONS.fhirVersion` (`4.0.1`). */
  fhirVersion?: string;
  /** `id` of the StructureDefinition; the last segment of the url when absent. */
  id?: string;
  /**
   * The element of the parent at a path below the root (`value`, `component.code`): tells
   * a choice (`value[x]`) and its variants apart from plain elements. Without it every
   * element is written under its own name.
   */
  baseAt?: (path: string) => FHIRSchemaElement | undefined;
}

interface Writer {
  rows: Json[];
  root: string;
  source: string;
  fhirVersion: string;
  baseAt: (path: string) => FHIRSchemaElement | undefined;
}

// Element fields copied to the row as they are.
const PLAIN = ['short', 'mustSupport', 'isModifier', 'isSummary', 'maxLength', 'minLength'];

export function toDifferential(schema: FHIRSchema, options: DifferentialOptions = {}): Json {
  const fhirVersion = options.fhirVersion ?? DEFAULT_FSH_OPTIONS.fhirVersion;
  const url = String(schema.url);
  const id = options.id ?? url.slice(url.lastIndexOf('/') + 1);
  const logical = schema.kind === 'logical';
  // A logical model's type is its url, which is no element path: its rows start with the id.
  const root = logical ? id : String(schema.type);
  const w: Writer = {
    rows: [],
    root,
    source: url,
    fhirVersion,
    baseAt: options.baseAt ?? (() => undefined),
  };
  const rootRow: Json = { id: root, path: root };
  const head = schema as unknown as Json;
  for (const key of PLAIN) if (head[key] !== undefined) rootRow[key] = head[key];
  const constraints = constraintRows(schema.constraint, url);
  if (constraints) rootRow.constraint = constraints;
  w.rows.push(rootRow);
  writeChildren(schema as unknown as Node, root, root, w);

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
    differential: { element: w.rows },
  };
  if (schema.version) sd.version = schema.version;
  return sd;
}

// The path of an element below the root, as the parent knows it: no `[x]`.
function below(w: Writer, path: string, name: string): string {
  const own = path === w.root ? '' : path.slice(w.root.length + 1).replace(/\[x\]/g, '');
  return own ? `${own}.${name}` : name;
}

const TYPE_SLICING = { discriminator: [{ type: 'type', path: '$this' }], ordered: false };

// One row per element id: what two rules say of the same element (`value[x] 1..1` and
// `valueQuantity MS` once the parent left one type) goes into one row, as in SUSHI.
function push(w: Writer, row: Json): void {
  const same = w.rows.find((r) => r.id === row.id);
  if (!same) {
    w.rows.push(row);
    return;
  }
  for (const [k, v] of Object.entries(row)) if (same[k] === undefined) same[k] = v;
}

function writeChildren(node: Node, id: string, path: string, w: Writer): void {
  const elements = (node.elements ?? {}) as Record<string, Node>;
  const required = new Set(node.required ?? []);
  const excluded = new Set(node.excluded ?? []);
  const cardOf = (name: string): Card => ({
    required: required.has(name),
    excluded: excluded.has(name),
  });
  const written = new Set<string>();
  // A required variant makes the choice required too, as SUSHI writes it.
  const requiredChoices = new Set<string>();
  for (const name of required) {
    const choiceOf = elements[name]?.choiceOf ?? w.baseAt(below(w, path, name))?.choiceOf;
    if (choiceOf) requiredChoices.add(choiceOf);
  }
  const choiceCard = (name: string): Card => ({
    ...cardOf(name),
    required: required.has(name) || requiredChoices.has(name),
  });
  // `value` of the parent is `value[x]`: the choice keeps its brackets in every row.
  const nameOf = (name: string) => (w.baseAt(below(w, path, name))?.choices ? `${name}[x]` : name);

  for (const [name, child] of Object.entries(elements)) {
    written.add(name);
    if (child.choiceOf && elements[child.choiceOf]?.choices) continue;
    if (child.choiceOf) {
      const choice = `${child.choiceOf}[x]`;
      const inherited = w.baseAt(below(w, path, child.choiceOf))?.choices;
      if (inherited?.length === 1) {
        // The parent narrowed the choice to this one type: SUSHI writes the rule on
        // `value[x]` itself.
        const { choiceOf: _c, ...rest } = child;
        const own = rest.profiles?.length || rest.refers?.length ? rest : withoutType(rest);
        writeElement(own as Node, `${id}.${choice}`, `${path}.${choice}`, w, cardOf(name));
        continue;
      }
      // A variant whose declaration is inherited (`valueQuantity` of `value[x]`): a type
      // slice of the choice.
      if (!elements[child.choiceOf]) {
        written.add(child.choiceOf);
        writeTypeSlicing(`${id}.${choice}`, `${path}.${choice}`, w, choiceCard(child.choiceOf));
      }
      writeVariant(child, name, `${id}.${choice}`, `${path}.${choice}`, w, cardOf(name));
      continue;
    }
    const out = nameOf(name);
    if (child.choices) {
      writeChoice(node, name, child, id, path, w, choiceCard(name), cardOf);
      continue;
    }
    writeElement(child, `${id}.${out}`, `${path}.${out}`, w, choiceCard(name));
  }
  // Cardinality of an element the FSH did not otherwise touch.
  for (const name of new Set([...required, ...excluded])) {
    if (written.has(name)) continue;
    const base = w.baseAt(below(w, path, name));
    if (base?.choiceOf) {
      const choice = `${base.choiceOf}[x]`;
      if (w.baseAt(below(w, path, base.choiceOf))?.choices?.length === 1) {
        // The parent left this one type: the cardinality is of `value[x]` itself.
        const row: Json = { id: `${id}.${choice}`, path: `${path}.${choice}` };
        if (excluded.has(name)) row.max = '0';
        else row.min = 1;
        push(w, row);
        continue;
      }
      // `valueQuantity 0..0`: a type slice of the choice that allows none. The slicing
      // goes onto `value[x]` also when another rule already wrote that row.
      written.add(base.choiceOf);
      writeTypeSlicing(`${id}.${choice}`, `${path}.${choice}`, w, choiceCard(base.choiceOf));
      const row: Json = {
        id: `${id}.${choice}:${name}`,
        path: `${path}.${choice}`,
        sliceName: name,
      };
      if (excluded.has(name)) Object.assign(row, { min: 0, max: '0' });
      else row.min = 1;
      if (base.type) row.type = [{ code: base.type }];
      push(w, row);
      continue;
    }
    const out = nameOf(name);
    const row: Json = { id: `${id}.${out}`, path: `${path}.${out}` };
    if (excluded.has(name)) row.max = '0';
    else row.min = 1;
    push(w, row);
  }
}

function writeTypeSlicing(id: string, path: string, w: Writer, card: Card): void {
  const row: Json = { id, path, slicing: { ...TYPE_SLICING, rules: 'open' } };
  if (card.required) row.min = 1;
  push(w, row);
}

function withoutType(node: Node): Node {
  const { type: _t, ...rest } = node;
  return rest as Node;
}

interface Card {
  required: boolean;
  excluded: boolean;
}

function writeElement(
  node: Node,
  id: string,
  path: string,
  w: Writer,
  card: Card,
  extra: Json = {},
): void {
  // Extension slots keep their slices by name; as rows they are ordinary slicing by url.
  const element = (node as Json).slices ? (extensionSlicesAsSlicing(node) as Node) : node;
  const row: Json = { id, path, ...extra };
  cardinality(element, row, card);
  fields(element, row, w);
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
  push(w, row);
  writeChildren(element, id, path, w);
  const slices = (slicing?.slices ?? {}) as Record<string, Json>;
  for (const [name, slice] of Object.entries(slices)) {
    const schema = { ...((slice.schema ?? {}) as Node) } as Node;
    const sliceRow: Json = { sliceName: name };
    if (slice.min !== undefined) sliceRow.min = slice.min;
    if (slice.max !== undefined) sliceRow.max = String(slice.max);
    // An extension slice by an absolute url is that extension's profile.
    if (
      schema.type === 'Extension' &&
      typeof schema.url === 'string' &&
      isAbsoluteUri(schema.url)
    ) {
      const { url, type: _type, ...rest } = schema as Node & { url: string };
      sliceRow.type = [{ code: 'Extension', profile: [url] }];
      writeElement(rest as Node, `${id}:${name}`, path, w, NO_CARD, sliceRow);
      continue;
    }
    writeElement(schema, `${id}:${name}`, path, w, NO_CARD, sliceRow);
  }
}

const NO_CARD: Card = { required: false, excluded: false };

function writeChoice(
  owner: Node,
  name: string,
  choice: Node,
  id: string,
  path: string,
  w: Writer,
  card: Card,
  cardOf: (name: string) => Card,
): void {
  const choiceId = `${id}.${name}[x]`;
  const choicePath = `${path}.${name}[x]`;
  const row: Json = { id: choiceId, path: choicePath };
  cardinality(choice, row, card);
  const elements = owner.elements as Record<string, Node>;
  const variants = (choice.choices ?? []).map((v) => ({ name: v, node: elements[v] }));
  if (variants.length === 0) row.max = '0';
  else row.type = variants.flatMap((v) => (v.node ? typeRows(v.node) : []));
  fields(choice, row, w);
  const only = variants.length === 1 ? variants[0] : undefined;
  if (only?.node) {
    // One type left: what is said of the variant is said of `value[x]` (SUSHI writes
    // `Observation.value[x].value`, no slice).
    const { type: _t, choiceOf: _c, profiles: _p, refers: _r, ...rest } = only.node;
    fields(rest as Node, row, w);
    if (cardOf(only.name).required && row.min === undefined) row.min = 1;
    push(w, row);
    writeChildren(rest as Node, choiceId, choicePath, w);
    return;
  }
  const slices = variants.filter((v) => {
    const vCard = cardOf(v.name);
    return v.node && (saysMore(v.node) || vCard.required || vCard.excluded);
  });
  const slicing = choice.slicing as Json | undefined;
  // A variant written as a slice needs the type slicing on `value[x]`, said or not.
  if (slicing?.discriminator || slices.length) {
    row.slicing = {
      discriminator: slicing?.discriminator ?? TYPE_SLICING.discriminator,
      ordered: slicing?.ordered ?? false,
      rules: slicing?.rules ?? 'open',
    };
  }
  push(w, row);
  for (const v of slices)
    writeVariant(v.node as Node, v.name, choiceId, choicePath, w, cardOf(v.name));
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
  w: Writer,
  card: Card,
): void {
  const { choiceOf: _c, ...rest } = variant;
  // A type slice row always states its min, as SUSHI writes it.
  const extra: Json = { sliceName: name, min: card.required ? 1 : (variant.min ?? 0) };
  if (card.excluded) extra.max = '0';
  writeElement(rest as Node, `${choiceId}:${name}`, choicePath, w, NO_CARD, extra);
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

function fields(node: Node, row: Json, w: Writer): void {
  const { source, fhirVersion } = w;
  if (node.type && !row.type) row.type = typeRows(node);
  for (const key of PLAIN) if (node[key] !== undefined) row[key] = node[key];
  for (const key of Object.keys(node)) {
    if (/^(minValue|maxValue)[A-Z]/.test(key)) row[key] = node[key];
  }
  for (const kind of ['fixed', 'pattern'] as const) {
    const v = node[kind] as { type?: string; value: unknown } | undefined;
    if (v) row[`${kind}${suffixOfType(v.type ?? String(node.type ?? 'string'))}`] = v.value;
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
