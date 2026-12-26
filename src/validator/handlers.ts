// Checks by resource type and by data type: Attachment, Bundle.entry.fullUrl.

import { isAbsoluteUri } from '../converter/core-url.js';
import { base64Bytes, base64Size, packBase64, sha1, toBase64 } from './attachment.js';
import { checkBundleIntegrity } from './bundle.js';
import { findChildSchemas, pickType } from './element-types.js';
import { FS } from './errors.js';
import { handleExtension } from './extensions.js';
import { checkPrimitive, isBase64 } from './primitives.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, ruleOff } from './state.js';

// ─── corner-case dispatchers ────────────────────────────────────────────────
//
// Resource-type and data-type specific rules live here, out of the generic
// walkObject flow. Add an entry to register a new corner case.

export const RESOURCE_HANDLERS: Record<
  string,
  (ctx: Ctx, obj: Record<string, unknown>, path: (string | number)[]) => Promise<void>
> = {
  Bundle: handleBundle,
};

export const DATATYPE_HANDLERS: Record<
  string,
  (
    ctx: Ctx,
    expanded: SchemaNode[],
    obj: Record<string, unknown>,
    path: (string | number)[],
  ) => SchemaNode[] | Promise<SchemaNode[]>
> = {
  Attachment: handleAttachment,
  Extension: handleExtension,
};

// `Attachment.size` is the number of bytes of the content and `Attachment.hash` its
// SHA-1. With the content at hand — `data` — both are compared with it. Content behind
// `url` is not fetched. DESIGN.md §5.17.
//
//  - fs215 at `size`: not the size of `data`; or below zero, with or without `data`
//    (`integer64` from R5 on — an `unsignedInt` below zero is fs119 already).
//  - fs216 at `hash`: not the SHA-1 of `data`.
//
// A value that is not well-formed (`data` or `hash` not base64, `size` not a number) is
// reported as that and compared with nothing.
async function handleAttachment(
  ctx: Ctx,
  expanded: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<SchemaNode[]> {
  const { data, size, hash } = obj;
  if (size === undefined && hash === undefined) return expanded;

  // `size` is a number up to R4B and a string (integer64) from R5 on.
  const asText = pickType(await findChildSchemas(ctx, expanded, 'size')) === 'integer64';
  let stated: string | undefined;
  if (asText) {
    if (typeof size === 'string' && checkPrimitive('integer64', size).ok) stated = size;
  } else if (typeof size === 'number' && Number.isInteger(size) && size >= 0) {
    stated = String(size);
  }
  const content = typeof data === 'string' && isBase64(data) ? packBase64(data) : undefined;
  const digest = typeof hash === 'string' && isBase64(hash) ? packBase64(hash) : undefined;
  const negative = stated?.startsWith('-') === true;
  if (!negative && (content === undefined || (stated === undefined && digest === undefined))) {
    return expanded;
  }
  // Skipped: the content is not measured and not hashed.
  if (ruleOff(ctx, { rule: 'attachment' })) return expanded;

  if (negative) {
    addIssue(ctx, {
      code: FS.ATTACHMENT_SIZE_MISMATCH,
      path: [...path, 'size'],
      expected: 'a size of 0 or more',
      got: size,
    });
  } else if (stated !== undefined && content !== undefined) {
    const actual = base64Size(content);
    if (stated !== String(actual)) {
      addIssue(ctx, {
        code: FS.ATTACHMENT_SIZE_MISMATCH,
        path: [...path, 'size'],
        expected: actual,
        got: size,
      });
    }
  }
  if (digest !== undefined && content !== undefined) {
    const actual = toBase64(sha1(base64Bytes(content)));
    // Compared as bytes: the stated hash may be folded, or end in bits base64 ignores.
    if (toBase64(base64Bytes(digest)) !== actual) {
      addIssue(ctx, {
        code: FS.ATTACHMENT_HASH_MISMATCH,
        path: [...path, 'hash'],
        expected: actual,
        got: hash,
      });
    }
  }
  return expanded;
}

export function resourceTypeOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rt = (data as { resourceType?: unknown }).resourceType;
    if (typeof rt === 'string') return rt;
  }
  return undefined;
}

export function dataTypesOf(schemaSet: SchemaNode[]): Set<string> {
  const out = new Set<string>();
  for (const o of schemaSet) {
    const t = (o.el as { type?: string }).type;
    if (t) out.add(t);
  }
  return out;
}

// Bundle integrity + every entry's `fullUrl` must be an absolute URI. Runs once at the
// Bundle root. An empty `fullUrl` is a wrong uri already (fs120): not reported twice.
async function handleBundle(
  ctx: Ctx,
  obj: Record<string, unknown>,
  path: (string | number)[],
): Promise<void> {
  if (ruleOff(ctx, { rule: 'bundle' })) return;
  checkBundleIntegrity(ctx, obj, path);

  const entries = Array.isArray(obj.entry) ? obj.entry : [];
  for (let i = 0; i < entries.length; i++) {
    const fullUrl = (entries[i] as { fullUrl?: unknown } | null)?.fullUrl;
    if (typeof fullUrl !== 'string' || fullUrl === '') continue;
    if (!isAbsoluteUri(fullUrl)) {
      addIssue(ctx, {
        code: FS.FULLURL_NOT_ABSOLUTE,
        path: [...path, 'entry', i, 'fullUrl'],
        got: fullUrl,
      });
    }
    await checkRestFullUrl(ctx, entries[i], fullUrl, [...path, 'entry', i, 'fullUrl']);
  }
}

// A `fullUrl` that reads as the address of a resource on a REST server —
// `http(s)://…/<resource type>/<id>`, with or without `/_history/<version>` — has to be
// the address of the resource in the entry: it ends with that resource's type and id.
// The shape is the one the reference validator tests (`BaseValidator.URI_REGEX_XVER`):
// the whole value has to fit, so a query, a trailing slash, an id with `_` or longer
// than 64 characters make it some other address, about which nothing is said.
// DESIGN.md §5.14.
const REST_FULL_URL =
  /^https?:\/\/(?:[A-Za-z0-9\\.:%$_-]*\/)*([A-Za-z0-9]+)\/[A-Za-z0-9.-]{1,64}(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/;

async function checkRestFullUrl(
  ctx: Ctx,
  entry: unknown,
  fullUrl: string,
  path: (string | number)[],
): Promise<void> {
  const resource = (entry as { resource?: unknown } | null)?.resource;
  const type = resourceTypeOf(resource);
  if (type === undefined) return;
  const named = REST_FULL_URL.exec(fullUrl)?.[1];
  if (named === undefined || !(await isNameOfResource(ctx, named))) return;
  const id = (resource as { id?: unknown }).id;
  // An id that is not a string is reported as that; an empty one is no id (fs120).
  if (id !== undefined && typeof id !== 'string') return;
  if (id === undefined || id === '') {
    addIssue(ctx, {
      code: FS.FULLURL_NOT_OF_RESOURCE,
      path,
      expected: `${type}/<id>`,
      got: fullUrl,
      message: `fullUrl is the address of a resource on a server, but the ${type} in the entry has no id`,
    });
    return;
  }
  const end = `/${type}/${id}`;
  if (fullUrl.endsWith(end)) return;
  addIssue(ctx, {
    code: FS.FULLURL_NOT_OF_RESOURCE,
    path,
    expected: end.slice(1),
    got: fullUrl,
    message: `fullUrl is the address of a resource on a server, so it has to end with ${end}`,
  });
}

// The name of a resource type, as a server uses it in an address: the registry knows a
// resource of this type by this name (a profile has a name of its own, and its type is
// another). `Resource` is one only where it has a base — from R5 on — as in the
// reference validator.
async function isNameOfResource(ctx: Ctx, name: string): Promise<boolean> {
  const schema = await ctx.resolve(name);
  return (
    schema !== undefined &&
    schema.kind === 'resource' &&
    schema.type === name &&
    schema.base !== undefined
  );
}
