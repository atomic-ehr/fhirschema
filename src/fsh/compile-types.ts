// The types of the compiler: its options and result, the working tree of a definition.

import { CORE_STRUCTURE_DEFINITION } from '../converter/core-url.js';
import type { FHIRSchema, FHIRSchemaElement, FHIRValue } from '../converter/types.js';
import type { PathPart } from './paths.js';

export type Json = Record<string, unknown>;

export type Node = FHIRSchemaElement;

// A slice as the converter writes it (`match` + `schema`); the element type still describes
// the older shape of `slicing.slices`.
export type Slice = { match?: FHIRValue; schema?: Node; min?: number; max?: number };

export type Slicing = Omit<NonNullable<Node['slicing']>, 'slices'> & {
  slices?: Record<string, Slice>;
};

export const slicesOf = (node: Node | undefined): Record<string, Slice> | undefined =>
  (node?.slicing as Slicing | undefined)?.slices;

// What this profile already wrote at `parts`, without creating anything on the way.
export function ownNode(root: Node, parts: PathPart[]): Node | undefined {
  let node: Node | undefined = root;
  for (const part of parts) {
    node = (node?.elements as Record<string, Node> | undefined)?.[part.name];
    if (node && part.slice) node = slicesOf(node)?.[part.slice]?.schema as Node | undefined;
    if (!node) return undefined;
  }
  return node;
}

export interface CompileOptions {
  /** Canonical of the definitions, e.g. `http://example.org`. */
  canonical: string;
  /**
   * Schemas of the packages the FSH builds on, by url (`url|version`), name or type. `from`
   * is the schema the reference is written in: its package is the context the version is
   * chosen in (a base of a dependency is the one that dependency depends on). Without it the
   * reference is the FSH's own.
   */
  resolve: (ref: string, from?: FHIRSchema) => FHIRSchema | undefined;
  /** Default `DEFAULT_FSH_OPTIONS.fhirVersion` (`4.0.1`). */
  fhirVersion?: string;
}

export interface CompileMessage {
  message: string;
  file?: string;
  line?: number;
}

export interface CompiledInstance {
  name: string;
  usage: string;
  /** The url of the profile or the type the Instance is an instance of. */
  instanceOf?: string;
  file?: string;
  line?: number;
  resource: Json;
}

export interface CompileResult {
  /** Profiles, extensions, logical models and resources: differential only. */
  structureDefinitions: Json[];
  /** ValueSets and CodeSystems. */
  terminology: Json[];
  instances: CompiledInstance[];
  errors: CompileMessage[];
  warnings: CompileMessage[];
}

export const SD = CORE_STRUCTURE_DEFINITION;

// Fields of an ElementDefinition that only document it (translate() keeps `short` alone).
export const DOC_CARETS = new Set([
  'short',
  'definition',
  'comment',
  'requirements',
  'alias',
  'meaningWhenMissing',
  'orderMeaning',
  'label',
  'code',
  'example',
  'mapping',
  'isModifierReason',
]);

// Bookkeeping of one profile while its rules are applied: cardinalities are written at
// the end, compared with the base the way SUSHI writes only what changed.
export interface Card {
  parent: Node;
  name: string;
  node: Node;
  slice?: Slice;
  base: { min: number; max: string };
  min?: number;
  max?: string;
}

export interface Build {
  root: Node & { constraint?: FHIRSchema['constraint'] };
  base: (parts: PathPart[]) => Node | undefined;
  cards: Map<string, Card>;
  nodes: Map<string, Node>;
}
