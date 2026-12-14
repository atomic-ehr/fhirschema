// What a resource and a schema refer to (DESIGN.md §11.2): the canonicals a walk of the
// data will look up, and the closure of a definition — asked of the source in one round.

import type { FHIRSchema } from '../converter/types.js';

const isAbsolute = (url: string) => /^(https?|urn):/i.test(url);

/** `meta.profile` and the url of every extension, in the resource and every resource in it. */
export function refsOfData(resource: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (ref: unknown) => {
    if (typeof ref === 'string' && isAbsolute(ref) && !seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const meta = obj.meta as { profile?: unknown } | undefined;
    if (typeof obj.resourceType === 'string' && Array.isArray(meta?.profile)) {
      for (const p of meta.profile) add(p);
    }
    for (const [key, value] of Object.entries(obj)) {
      if ((key === 'extension' || key === 'modifierExtension') && Array.isArray(value)) {
        for (const ext of value) add((ext as { url?: unknown } | null)?.url);
      }
      walk(value);
    }
  };
  walk(resource);
  return out;
}

/** `base`, `profiles`, `elementReference.profile` and the url of extension slices. */
export function refsOfSchema(schema: FHIRSchema): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (ref: unknown) => {
    if (typeof ref === 'string' && isAbsolute(ref) && !seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  };
  add(schema.base);
  const walk = (node: unknown, key: string | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, undefined);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.profiles)) {
      for (const p of obj.profiles) add((p as { schema?: unknown } | null)?.schema);
    }
    const er = obj.elementReference as { profile?: { schema?: unknown } } | undefined;
    if (er?.profile) add(er.profile.schema);
    if ((key === 'extension' || key === 'modifierExtension') && obj.slices) {
      for (const slice of Object.values(obj.slices as Record<string, unknown>)) {
        add((slice as { url?: unknown } | null)?.url);
      }
    }
    for (const [k, v] of Object.entries(obj)) walk(v, k);
  };
  walk(schema.elements, undefined);
  return out;
}
