// FHIR XML → FHIR JSON, driven by the schemas of the core.
//
// XML does not say what JSON needs to know: whether an element repeats (`type` with one
// item is still an array), whether a value is a number, a boolean or a string
// (`<min value="0"/>`), where a resource starts (`contained`). The FHIRSchema of the
// type says all of it, so the converter walks the XML with the schema in hand —
// nothing is guessed from element names.
//
// For tests only: profiles and resources that fhir-test-cases ships as XML.

import { XMLParser } from 'fast-xml-parser';
import type { FHIRSchema, FHIRSchemaElement } from '../../src/converter/types';

export type Resolve = (ref: string) => FHIRSchema | undefined;

type XmlNode = Record<string, unknown>;
type Attributes = Record<string, string>;
type Json = Record<string, unknown>;
// What may hold the definition of a child element: a schema, or a nested element.
type Scope = Array<{ elements?: Record<string, FHIRSchemaElement> }>;

const ATTRIBUTES = ':@';
const TEXT = '#text';

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  htmlEntities: true,
  // Narrative: kept as written, it is a string in JSON.
  stopNodes: ['*.div'],
});

const NUMBERS = new Set(['integer', 'unsignedInt', 'positiveInt', 'decimal', 'Integer', 'Decimal']);
const BOOLEANS = new Set(['boolean', 'Boolean']);

const XHTML_PREFIX = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*(["'])http:\/\/www\.w3\.org\/1999\/xhtml\2/g;

// The narrative may be written with a prefix for the XHTML namespace
// (`<n:div xmlns:n="http://www.w3.org/1999/xhtml"><n:p>…`). In JSON the narrative is a
// string in the default namespace: the prefix is taken off before parsing.
function withoutXhtmlPrefix(xml: string): string {
  let out = xml;
  for (const [, prefix] of xml.matchAll(XHTML_PREFIX)) {
    const name = (prefix as string).replace(/[.\-]/g, '\\$&');
    out = out
      .replace(new RegExp(`<(/?)${name}:`, 'g'), '<$1')
      .replace(new RegExp(`xmlns:${name}(\\s*=)`, 'g'), 'xmlns$1');
  }
  return out;
}

export function fhirXmlToJson(xml: string, resolve: Resolve): Json {
  const root = (parser.parse(withoutXhtmlPrefix(xml)) as XmlNode[]).find((node) => {
    const tag = tagOf(node);
    return tag !== undefined && !tag.startsWith('?');
  });
  if (!root) throw new Error('fhirXmlToJson: no root element');
  return resource(root, resolve);
}

function tagOf(node: XmlNode): string | undefined {
  return Object.keys(node).find((key) => key !== ATTRIBUTES);
}

function attributesOf(node: XmlNode): Attributes {
  return (node[ATTRIBUTES] as Attributes | undefined) ?? {};
}

// Child elements; the text between them is whitespace.
function childrenOf(node: XmlNode): XmlNode[] {
  const tag = tagOf(node);
  const children = tag === undefined ? [] : ((node[tag] as XmlNode[] | undefined) ?? []);
  return children.filter((child) => tagOf(child) !== TEXT);
}

function resource(node: XmlNode, resolve: Resolve): Json {
  const type = tagOf(node) as string;
  return { resourceType: type, ...object(node, scopeOfType(type, resolve), resolve) };
}

// A type and everything it inherits: `Patient` → DomainResource → Resource.
function scopeOfType(type: string | undefined, resolve: Resolve): Scope {
  const scope: Scope = [];
  const seen = new Set<string>();
  let schema = type === undefined ? undefined : resolve(type);
  while (schema && !seen.has(schema.url)) {
    seen.add(schema.url);
    scope.push(schema);
    schema = schema.base ? resolve(schema.base) : undefined;
  }
  return scope;
}

// Where the children of an element are defined: in the element itself (a backbone
// element), in the element it refers to (`Questionnaire.item.item`), and in its type.
function scopeOfElement(el: FHIRSchemaElement, resolve: Resolve): Scope {
  const reference = (el as { elementReference?: { schema?: string; path?: string } })
    .elementReference;
  if (reference?.schema !== undefined && reference.path) {
    let target: unknown = resolve(reference.schema);
    for (const segment of reference.path.split('.')) {
      const name = segment.split(':')[0] as string;
      target = (target as { elements?: Record<string, unknown> } | undefined)?.elements?.[name];
    }
    if (target && typeof target === 'object') {
      return scopeOfElement(target as FHIRSchemaElement, resolve);
    }
  }
  return [el, ...scopeOfType(el.type, resolve)];
}

function find(scope: Scope, name: string): FHIRSchemaElement | undefined {
  for (const holder of scope) {
    const el = holder.elements?.[name];
    // `value` of `value[x]` is not an element of the JSON: only its variants are.
    if (el && !Array.isArray((el as { choices?: unknown }).choices)) return el;
  }
  return undefined;
}

// The name of the type in the terms of this file: `System.String` → `String`.
function typeName(el: FHIRSchemaElement | undefined): string | undefined {
  const type = (el as { fhirType?: string } | undefined)?.fhirType ?? el?.type;
  if (typeof type !== 'string') return undefined;
  return type.replace(/^http:\/\/hl7\.org\/fhirpath\//, '').replace(/^System\./, '');
}

function isPrimitive(el: FHIRSchemaElement | undefined): boolean {
  const type = el?.type;
  if (typeof type !== 'string') return false;
  if (type.includes('System.')) return true;
  return /^[a-z]/.test(type) && type !== 'xhtml';
}

function isResource(el: FHIRSchemaElement | undefined, resolve: Resolve): boolean {
  const type = el?.type;
  if (typeof type !== 'string') return false;
  return type === 'Resource' || type === 'DomainResource' || resolve(type)?.kind === 'resource';
}

function primitiveValue(text: string, el: FHIRSchemaElement | undefined): unknown {
  const type = typeName(el) ?? '';
  if (BOOLEANS.has(type)) return text === 'true' ? true : text === 'false' ? false : text;
  if (NUMBERS.has(type)) {
    const number = Number(text);
    return text.trim() !== '' && Number.isFinite(number) ? number : text;
  }
  return text;
}

// An element with children: its attributes (`id`, `url`) and its child elements.
function object(node: XmlNode, scope: Scope, resolve: Resolve): Json {
  const out: Json = {};
  for (const [name, value] of Object.entries(attributesOf(node))) {
    if (name === 'value' || name.startsWith('xmlns')) continue;
    out[name] = value;
  }
  // Repeats of one element are siblings; they need not be adjacent in bad data.
  const groups = new Map<string, XmlNode[]>();
  for (const child of childrenOf(node)) {
    const name = tagOf(child) as string;
    const group = groups.get(name);
    if (group) group.push(child);
    else groups.set(name, [child]);
  }
  for (const [name, nodes] of groups) {
    const el = find(scope, name);
    if (el === undefined) unknown(out, name, nodes, resolve);
    else if (el.type === 'xhtml') out[name] = xhtml(nodes[0] as XmlNode);
    else if (isPrimitive(el)) primitive(out, name, nodes, el, resolve);
    else {
      const values = nodes.map((child) => complex(child, el, resolve));
      out[name] = el.array === true ? values : values.length === 1 ? values[0] : values;
    }
  }
  return out;
}

function complex(node: XmlNode, el: FHIRSchemaElement, resolve: Resolve): unknown {
  if (isResource(el, resolve)) {
    const inner = childrenOf(node)[0];
    return inner ? resource(inner, resolve) : {};
  }
  return object(node, scopeOfElement(el, resolve), resolve);
}

// A primitive is two JSON properties: the value in `name`, the id and the extensions in
// `_name`. A repeating one is two arrays, `null` where an item has no such half.
function primitive(
  out: Json,
  name: string,
  nodes: XmlNode[],
  el: FHIRSchemaElement,
  resolve: Resolve,
): void {
  const elementScope = scopeOfType('Element', resolve);
  const values: unknown[] = [];
  const shadows: unknown[] = [];
  for (const node of nodes) {
    const text = attributesOf(node).value;
    values.push(text === undefined ? null : primitiveValue(text, el));
    const shadow = object(node, elementScope, resolve);
    shadows.push(Object.keys(shadow).length > 0 ? shadow : null);
  }
  const hasValue = values.some((value) => value !== null);
  const hasShadow = shadows.some((shadow) => shadow !== null);
  const many = el.array === true || nodes.length > 1;
  if (hasValue) out[name] = many ? values : values[0];
  if (hasShadow) out[`_${name}`] = many ? shadows : shadows[0];
}

// An element the schema does not define (bad data, or another FHIR version): the shape
// is taken from the XML itself.
function unknown(out: Json, name: string, nodes: XmlNode[], resolve: Resolve): void {
  const values = nodes.map((node) => {
    const text = attributesOf(node).value;
    return text !== undefined && childrenOf(node).length === 0 ? text : object(node, [], resolve);
  });
  out[name] = values.length === 1 ? values[0] : values;
}

function xhtml(node: XmlNode): string {
  const tag = tagOf(node) as string;
  const attributes = Object.entries(attributesOf(node))
    .map(([name, value]) => ` ${name}="${value}"`)
    .join('');
  const inner = ((node[tag] as XmlNode[] | undefined) ?? [])
    .map((child) => (child[TEXT] as string | undefined) ?? '')
    .join('');
  return `<${tag}${attributes}>${inner}</${tag}>`;
}
