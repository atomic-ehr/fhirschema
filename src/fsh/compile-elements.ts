// The element a path names: choices, slices, cardinalities.

import { extensionSlices } from '../converter/apply-actions.js';
import { buildSliceMatch } from '../converter/slice-match.js';
import type { FHIRValue } from '../converter/types.js';
import type { Rule } from './ast.js';
import type { Compilation } from './compile-state.js';
import { EXTENSION_SLOTS, key, unique } from './compile-tree.js';
import type { Build, Card, Node, Slice, Slicing } from './compile-types.js';
import { slicesOf } from './compile-types.js';
import type { PathPart } from './paths.js';

// The node of the profile at `parts`, made on the way. A slice part goes into the
// slice's schema; a choice variant (`valueQuantity`) is a node of its own, typed.
export function nodeAt(
  run: Compilation,
  b: Build,
  parts: PathPart[],
  rule?: Rule,
): Node | undefined {
  let node: Node = b.root;
  const baseChoices = (i: number): string[] | undefined => {
    const choiceOf = b.base(parts.slice(0, i + 1))?.choiceOf;
    return choiceOf ? b.base([...parts.slice(0, i), { name: choiceOf }])?.choices : undefined;
  };
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as PathPart;
    const soFar = parts.slice(0, i + 1);
    const base = b.base(soFar);
    const name = part.name;
    const elements = (node.elements ?? {}) as Record<string, Node>;
    node.elements = elements;
    if (!elements[name]) {
      if (!base && !isVariantOfOwnChoice(node, name)) {
        run.error(run.missing(rule?.path, b.base(parts.slice(0, i))), rule);
        if (Object.keys(elements).length === 0) delete node.elements;
        return undefined;
      }
      const fresh: Node = {};
      if (base?.choiceOf) {
        fresh.type = base.type;
        fresh.choiceOf = base.choiceOf;
        // Naming a variant in a path (`valueQuantity.system`) makes SUSHI slice the
        // choice by type and write the variant as a slice of at most one.
        if (!run.variantByOnly) typeSliceChoice(elements, base.choiceOf, fresh, baseChoices(i));
      }
      elements[name] = fresh;
    } else if (!run.variantByOnly && base?.choiceOf && !elements[name]?.max) {
      typeSliceChoice(elements, base.choiceOf, elements[name] as Node, baseChoices(i));
    }
    let child = elements[name] as Node;
    if (part.slice) {
      // The sliced element of the base, not the slice: its slices are what can be named.
      const sliced = b.base([...parts.slice(0, i), { ...part, slice: undefined }]);
      part.slice = sliceName(run, child, sliced, part.slice);
      const slice = slicesOf(child)?.[part.slice];
      if (slice) child = slice.schema as Node;
      else if (slicesOf(sliced)?.[part.slice]) {
        // A slice of the parent profile constrained further: it is restated here.
        const slicing = (child.slicing ?? {}) as Slicing;
        slicing.slices = slicing.slices ?? {};
        const restated: Slice = { match: {}, schema: {} };
        slicing.slices[part.slice] = restated;
        child.slicing = slicing;
        child = restated.schema as Node;
      } else {
        run.error(`No slice ${part.slice} at ${rule?.path}`, rule);
        return undefined;
      }
    }
    node = child;
  }
  return node;
}

function typeSliceChoice(
  elements: Record<string, Node>,
  choice: string,
  variant: Node,
  inherited?: string[],
) {
  // A choice narrowed to one type (here or in a base): SUSHI treats `valueCode` as
  // `value[x]` itself.
  if ((elements[choice]?.choices ?? inherited)?.length === 1) return;
  elements[choice] = elements[choice] ?? {};
  const owner = elements[choice];
  owner.slicing ??= {
    discriminator: [{ type: 'type', path: '$this' }],
    ordered: false,
    rules: 'open',
  } as Slicing;
  variant.max = 1;
}

// `extension[us-core-birthsex]`: an extension slice may be named by the name, id or
// url of its extension, not only by the slice name.
export function sliceName(
  run: Compilation,
  own: Node,
  base: Node | undefined,
  name: string,
): string {
  const slices = { ...(slicesOf(base) ?? {}), ...(slicesOf(own) ?? {}) };
  if (slices[name]) return name;
  // An alias in brackets (`extension[USCoreRace]`) is not resolved by the parser.
  const ref = run.aliases.get(name) ?? name;
  const url = run.byName.get(ref)?.url ?? run.schemaOf(ref)?.url ?? ref;
  for (const [sliceName, slice] of Object.entries(slices)) {
    if ((slice.schema as Node | undefined)?.url === url) return sliceName;
  }
  return name;
}

// `value[x]` narrowed to one type (here or in a base): SUSHI writes the rule on that
// type, and translate() puts it on the variant (`valueCodeableConcept`).
export function singleVariant(b: Build, parts: PathPart[]): PathPart[] {
  const last = parts[parts.length - 1];
  if (!last?.choice) return parts;
  const own = parts.length === 1 ? b.root : undefined;
  const choices =
    (own?.elements?.[last.name]?.choices as string[] | undefined) ?? b.base(parts)?.choices;
  if (choices?.length !== 1) return parts;
  return [...parts.slice(0, -1), { name: choices[0] as string }];
}

const cardMax = (max: string) => (max === '*' ? Number.POSITIVE_INFINITY : Number(max));

function isVariantOfOwnChoice(node: Node, name: string): boolean {
  return Object.values(node.elements ?? {}).some((e) => e.choices?.includes(name));
}

export function setCard(
  run: Compilation,
  b: Build,
  parts: PathPart[],
  min?: number,
  max?: string,
  rule?: Rule,
) {
  const last = parts[parts.length - 1];
  if (!last) return;
  // A variant of a choice with one type is the choice itself (SUSHI: value[x]).
  const parentParts = parts.slice(0, -1);
  const parentNode = parentParts.length ? nodeAt(run, b, parentParts, rule) : b.root;
  if (!parentNode) return;
  const choiceOwner = Object.entries(parentNode.elements ?? {}).find(
    ([, e]) => e.choices?.length === 1 && e.choices[0] === last.name,
  );
  const target = choiceOwner ? [...parentParts, { name: choiceOwner[0], choice: true }] : parts;
  const k = key(target);
  let card = b.cards.get(k);
  if (!card) {
    const lastPart = target[target.length - 1] as PathPart;
    const base = b.base(target);
    const baseParent = b.base(target.slice(0, -1));
    const required = baseParent?.required?.includes(lastPart.name);
    const excluded = baseParent?.excluded?.includes(lastPart.name);
    const baseMin = required ? (base?.min ?? 1) : 0;
    const baseMax = excluded ? '0' : base?.array ? String(base?.max ?? '*') : '1';
    if (max === '0') {
      // nodeAt is not asked here, so whether the element exists is checked here.
      if (!base && !parentNode.elements?.[lastPart.name]) {
        run.error(run.missing(rule?.path, baseParent), rule);
        return;
      }
      card = {
        parent: parentNode,
        name: lastPart.name,
        node: {},
        base: { min: baseMin, max: baseMax },
      };
    } else {
      const node = nodeAt(run, b, target, rule);
      if (!node) return;
      card = {
        parent: parentNode,
        name: lastPart.name,
        node,
        base: { min: baseMin, max: baseMax },
      };
    }
    b.cards.set(k, card);
  }
  // A profile only narrows: the new cardinality must fit in what the parent and the
  // earlier rules of this profile allow (SUSHI's messages).
  const curMin = card.min ?? card.base.min;
  const curMax = card.max ?? card.base.max;
  const newMin = min === undefined ? curMin : Number(min);
  const newMax = max === undefined ? curMax : max;
  if (cardMax(newMax) < newMin) {
    run.error(`The min must be <= max, but min ${newMin} is > max ${newMax}.`, rule);
    return;
  }
  if (newMin < curMin || cardMax(newMax) > cardMax(curMax)) {
    run.error(
      `Cannot constrain cardinality to ${newMin}..${newMax}, as it does not fit within the original ${curMin}..${curMax} cardinality.`,
      rule,
    );
    return;
  }
  if (min !== undefined) card.min = Number(min);
  if (max !== undefined) card.max = max;
}

export function finishCards(b: Build) {
  // A required slice raises the minimum of the sliced element (SUSHI does the same).
  const sliceMins = new Map<Node, number>();
  for (const card of b.cards.values()) {
    if (!card.slice) continue;
    const sliced = card.parent.elements?.[sliceOwnerName(card)] ?? card.parent;
    sliceMins.set(sliced, (sliceMins.get(sliced) ?? 0) + (card.min ?? 0));
  }
  for (const [k, card] of b.cards) {
    if (card.slice) {
      if (card.min) card.slice.min = card.min;
      if (card.max !== undefined && card.max !== '*') card.slice.max = Number(card.max);
      if (card.max === '*' || (card.max && Number(card.max) >= 2)) card.node.array = true;
      if (card.node.url) {
        card.node.min = card.min ?? 0;
        if (card.max !== undefined && card.max !== '*') card.node.max = Number(card.max);
      }
      continue;
    }
    const sum = sliceMins.get(card.node);
    if (sum && sum > (card.min ?? card.base.min)) card.min = sum;
    sliceMins.delete(card.node);
    writeCard(card);
    void k;
  }
  // Sliced elements without a card rule of their own.
  for (const [node, sum] of sliceMins) {
    const owner = findOwner(b.root, node);
    if (!owner || sum <= 0) continue;
    writeCard({ ...owner, node, base: { min: 0, max: '*' }, min: sum });
  }
}

function sliceOwnerName(card: Card): string {
  for (const [name, e] of Object.entries(card.parent.elements ?? {})) {
    if (Object.values(slicesOf(e) ?? {}).includes(card.slice as Slice)) return name;
  }
  return '';
}

function findOwner(root: Node, target: Node): { parent: Node; name: string } | undefined {
  for (const [name, e] of Object.entries(root.elements ?? {})) {
    if (e === target) return { parent: root, name };
    const inner = findOwner(e, target);
    if (inner) return inner;
    for (const s of Object.values(slicesOf(e) ?? {})) {
      const inSlice = findOwner(s.schema as Node, target);
      if (inSlice) return inSlice;
    }
  }
  return undefined;
}

// The cardinality of one element as `translate()` reads a differential row: only
// what differs from the base is stated.
function writeCard(card: Card) {
  const min = card.min !== undefined && card.min !== card.base.min ? card.min : undefined;
  const max = card.max !== undefined && card.max !== card.base.max ? card.max : undefined;
  const { parent, name, node } = card;
  if (min !== undefined && min > 0) parent.required = unique([...(parent.required ?? []), name]);
  if (max === '0') {
    parent.excluded = unique([...(parent.excluded ?? []), name]);
    return;
  }
  const isArray = max === '*' || (min ?? 0) >= 2 || (max !== undefined && Number(max) >= 2);
  if (isArray) {
    node.array = true;
    if (min !== undefined && min > 0) node.min = min;
    if (max !== undefined && max !== '*') node.max = Number(max);
  } else if (max !== undefined) {
    node.max = Number(max);
  }
  if (node.slicing?.discriminator && min !== undefined && min > 0) {
    (node.slicing as Slicing & { min?: number }).min = min;
  }
}

// Matches of the slices, from the discriminators and what the slices state; the slices of
// `extension` / `modifierExtension` in their own form (DESIGN.md §3.8), as translate()
// writes them.
export function finishSlices(node: Node) {
  for (const [name, child] of Object.entries(node.elements ?? {})) {
    finishSlices(child);
    const slicing = child.slicing as Slicing | undefined;
    if (!slicing?.slices) continue;
    for (const slice of Object.values(slicing.slices)) {
      finishSlices(slice.schema as Node);
      slice.match = buildSliceMatch(
        slicing.discriminator,
        slice.schema as Record<string, unknown>,
      ) as FHIRValue;
    }
    if (EXTENSION_SLOTS.has(name) && node.elements) {
      node.elements[name] = extensionSlices(child as Record<string, unknown>) as Node;
    }
  }
}
