// A Bundle as a whole: its references among its entries.

import { FS } from './errors.js';
import type { BundleEntry } from './references.js';
import { indexOfBundle, resolveInBundle } from './references.js';
import type { Ctx } from './state.js';
import { addIssue } from './state.js';

// ─── pattern ─────────────────────────────────────────────────────────────

// ─── constraints (FHIRPath) ──────────────────────────────────────────────

/**
 * Evaluate `constraint` expressions via the pluggable FHIRPath engine.
 * One issue per failed constraint per node (union semantics — every
 * node's constraints apply).
 */
// ─── bundle integrity ────────────────────────────────────────────────────

// Checks of a Bundle as a whole. Run once for each Bundle, after its structure.
//
//  - fs1202: a `document` starts with a Composition, a `message` with a MessageHeader.
//  - fs1004, an error: a reference resolves — by the rules of the Bundle,
//    `resolveInBundle` — to more than one entry: several entries under one `fullUrl`,
//    and the reference names the version of none.
//  - fs1005, a warning: a relative reference resolves to no entry, yet there are entries
//    with that type and id — under a `fullUrl` the reference does not reach.
//
// Two entries with one `Type/id` under different `fullUrl`s are two resources of two
// servers: nothing to report by itself. DESIGN.md §5.14.
export function checkBundleIntegrity(
  ctx: Ctx,
  obj: Record<string, unknown>,
  path: (string | number)[],
): void {
  const entries = Array.isArray(obj.entry) ? (obj.entry as unknown[]) : [];
  if (entries.length === 0) return;
  const resourceIn = (entry: unknown): Record<string, unknown> | undefined => {
    const resource = (entry as { resource?: unknown } | null)?.resource;
    return resource && typeof resource === 'object' && !Array.isArray(resource)
      ? (resource as Record<string, unknown>)
      : undefined;
  };

  const expected =
    obj.type === 'document' ? 'Composition' : obj.type === 'message' ? 'MessageHeader' : undefined;
  const first = entries[0];
  if (expected !== undefined && first !== null && typeof first === 'object') {
    const type = resourceIn(first)?.resourceType;
    if (type !== expected) {
      addIssue(ctx, {
        code: FS.BUNDLE_TYPE_STRUCTURE,
        path: [...path, 'entry', 0, 'resource'],
        expected,
        got: typeof type === 'string' ? type : '<missing>',
      });
    }
  }

  const index = indexOfBundle(ctx, obj);
  const numbers = (list: BundleEntry[]) => list.map((e) => e.index).join(', ');
  for (let i = 0; i < entries.length; i++) {
    const resource = resourceIn(entries[i]);
    if (!resource) continue;
    const fullUrl = (entries[i] as { fullUrl?: unknown }).fullUrl;
    const holder = typeof fullUrl === 'string' ? fullUrl : undefined;
    forEachReference(resource, [...path, 'entry', i, 'resource'], (ref, refPath) => {
      const found = resolveInBundle(index, ref, holder);
      if (found.entries.length > 1) {
        addIssue(ctx, {
          code: FS.BUNDLE_REFERENCE_AMBIGUOUS,
          path: refPath,
          expected: found.target,
          got: ref,
          message: `entries ${numbers(found.entries)} all answer to ${ref}`,
        });
        return;
      }
      // Resolved, or to nothing in the Bundle at all: an absolute reference that is the
      // `fullUrl` of no entry points outside it.
      if (found.alike.length === 0) return;
      addIssue(ctx, {
        code: FS.BUNDLE_REFERENCE_FULLURL_MISMATCH,
        severity: 'warning',
        path: refPath,
        expected: found.target,
        got: ref,
        message:
          `${ref} resolves to no entry` +
          (found.target === undefined ? '' : ` (${found.target})`) +
          `, but entries ${numbers(found.alike)} have this type and id`,
      });
    });
  }
}

// Every string `reference` in a resource. A Bundle inside is left to its own check: its
// references are resolved among its own entries.
function forEachReference(
  node: unknown,
  path: (string | number)[],
  cb: (ref: string, path: (string | number)[]) => void,
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) forEachReference(node[i], [...path, i], cb);
    return;
  }
  if ((node as { resourceType?: unknown }).resourceType === 'Bundle') return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'reference' && typeof v === 'string') {
      cb(v, [...path, k]);
    } else {
      forEachReference(v, [...path, k], cb);
    }
  }
}
