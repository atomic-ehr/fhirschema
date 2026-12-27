// Which of the profiles of a type a value conforms to.

import type { FHIRSchema, FHIRSchemaElementRef } from '../converter/types.js';
import type { RuleAddress } from './config.js';
import { isSkipped } from './config.js';
import {
  fhirTypeOf,
  nodesOfProfileElement,
  placeOf,
  refKey,
  resolveElementReferences,
} from './element-types.js';
import { FS } from './errors.js';
import { collectChain, notFound } from './profiles.js';
import type { SchemaStep } from './schema-path.js';
import type { Ctx, SchemaNode } from './state.js';
import { addIssue, addNode, addressOf, noteNotChecked, resourceState, ruleOff } from './state.js';
import type { ValidationIssue } from './types.js';
import { walkObject } from './walk.js';

// ─── one of several profiles of a type ───────────────────────────────────────

// An element may allow several profiles of its type (`profiles` with more than one
// entry, from several `ElementDefinition.type.profile`): the value has to conform to at
// least one of them. Which ones it conforms to is found by walking the value on the
// side — once without any of them, once with each — and comparing: a candidate the
// value conforms to brings no error of its own. Those candidates are then applied in
// the walk like a single profile. When there is none, that is fs704 at the value,
// followed by what each candidate found. DESIGN.md §5.3.
//
// By the definition of the element that lists the profiles → the schemas to apply.
export type ProfileChoice = Map<object, FHIRSchemaElementRef[]>;

// What makes two findings the same one: the place, the rule and the code. The code is
// there to err on the side of counting a finding as the candidate's own.
const issueKey = (issue: ValidationIssue): string =>
  [
    issue.code,
    issue.path.join('\u0001'),
    issue.rule?.rule ?? '',
    issue.rule?.schema ?? '',
    issue.rule?.path ?? '',
    issue.rule?.key ?? '',
  ].join('\u0000');

// What a trial walk learns about the values it walks is its own. It reads what the walk
// around it has written — the nodes of an ancestor of where it starts — and writes over it
// without changing it: a candidate that does not fit leaves nothing behind.
class Over<K extends object, V> extends WeakMap<K, V> {
  private readonly under: WeakMap<K, V>;
  constructor(under: WeakMap<K, V>) {
    super();
    this.under = under;
  }
  override get(key: K): V | undefined {
    return super.has(key) ? super.get(key) : this.under.get(key);
  }
  override has(key: K): boolean {
    return super.has(key) || this.under.has(key);
  }
}

// The state a trial does not share with the walk around it. (A place a binding of the trial
// judged is not judged for the walk either — what the trial deferred is dropped, so the
// walk would leave the code unasked: that is in `own`, which a trial has of its own.)
export const trialState = (ctx: Ctx) => ({
  nodesOf: new Over(ctx.nodesOf),
  shadowOf: new Over(ctx.shadowOf),
});

async function trialErrors(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
  atRoot: boolean,
  decided: ProfileChoice,
): Promise<ValidationIssue[]> {
  const trial: Ctx = {
    ...ctx,
    issues: [],
    deferred: [],
    notChecked: new Map(),
    replaced: new Map(),
    notEvaluated: new Set(),
    targetsNotResolved: new Set(),
    elementProfilesNotResolved: new Set(),
    own: resourceState(),
    ...trialState(ctx),
  };
  await walkObject(trial, schemaSet, obj, path, atRoot, decided);
  // What the trial deferred (bindings, targets elsewhere) is not part of the verdict:
  // the walk asks no engine, and the choice has to be made now.
  return trial.issues.filter((issue) => (issue.severity ?? 'error') === 'error');
}

export async function chooseTypeProfiles(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  obj: Record<string, unknown>,
  path: (string | number)[],
  atRoot: boolean,
): Promise<ProfileChoice | undefined> {
  const lists = schemaSet.filter((o) => o.el.profiles !== undefined && o.el.profiles.length > 1);
  if (lists.length === 0) return undefined;

  const choice: ProfileChoice = new Map();
  // A list without an entry is not applied: the walk with no candidate at all.
  const none: ProfileChoice = new Map();
  let without: Set<string> | undefined;

  for (const o of lists) {
    const rule = addressOf(ctx, 'profile', o);
    // Skipped: no candidate is applied, and addTypeProfiles lists them as not checked.
    if (isSkipped(ctx.config, rule)) continue;

    const entries = o.el.profiles ?? [];
    const candidates: Array<{ entry: FHIRSchemaElementRef; sch: FHIRSchema; whole: boolean }> = [];
    let unresolved = false;
    for (const entry of entries) {
      const url = entry.schema;
      // A candidate skipped by its entry is not tried: the value may conform to it.
      if (ruleOff(ctx, { rule: 'profile', key: refKey(entry) })) {
        unresolved = true;
        continue;
      }
      // What is not found is the profile.
      const missing: RuleAddress = { rule: 'profile', key: url };
      const sch = await ctx.resolve(url, o.owner);
      if (sch) {
        candidates.push({ entry, sch, whole: entry.path === undefined });
        continue;
      }
      // Like a single profile that is not found: a missing part of the schemas.
      unresolved = true;
      ctx.ruleNodes.set(missing, [o]);
      const what = await notFound(ctx, url, o.owner);
      addIssue(ctx, {
        code: FS.PROFILE_NOT_FOUND,
        severity: ctx.opts.strict === true || what.got !== undefined ? 'error' : 'warning',
        path,
        schema: o.source,
        rule: missing,
        ...what,
      });
    }

    if (candidates.length > 0 && without === undefined) {
      without = new Set((await trialErrors(ctx, schemaSet, obj, path, atRoot, none)).map(issueKey));
    }
    const conforming: FHIRSchemaElementRef[] = [];
    // By issueKey: one rule broken at one place is one finding, whichever candidates
    // led to it — it is kept once, with the schema paths of each.
    const found = new Map<string, ValidationIssue>();
    for (const { entry, sch, whole } of candidates) {
      // A profile of another resource type says nothing about this resource.
      if (whole && typeof obj.resourceType === 'string' && sch.type !== obj.resourceType) continue;
      const decided: ProfileChoice = new Map(none);
      decided.set(o.def, [entry]);
      const own = (await trialErrors(ctx, schemaSet, obj, path, atRoot, decided)).filter(
        (issue) => !without?.has(issueKey(issue)),
      );
      if (own.length === 0) {
        conforming.push(entry);
        continue;
      }
      for (const issue of own) {
        const key = issueKey(issue);
        const known = found.get(key);
        if (!known) {
          found.set(key, issue);
          continue;
        }
        // The routes of two candidates never coincide: each goes through its own profile.
        known.schemaPaths = [...(known.schemaPaths ?? []), ...(issue.schemaPaths ?? [])];
      }
    }
    choice.set(o.def, conforming);
    // It may conform to the one whose schema is not found.
    if (conforming.length > 0 || unresolved) continue;

    const before = ctx.issues.length;
    addIssue(ctx, {
      code: FS.NO_PROFILE_MATCHED,
      path,
      schema: o.source,
      rule,
      expected: entries.map(refKey),
    });
    // Why: what each candidate found, once. Pushed directly — skip and severity were
    // applied in the trial. Left out when fs704 itself is not an error any more.
    const reported = ctx.issues[before];
    if (reported && (reported.severity ?? 'error') === 'error') ctx.issues.push(...found.values());
  }
  return choice;
}

// A primitive value is validated in code, without a node set, so a profile of a primitive
// type is not applied. The result says so — unless the "profile" is the type's own
// definition (logical models write `code` with profile `…/StructureDefinition/code`).
export async function notePrimitiveTypeProfiles(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  type: string,
): Promise<void> {
  for (const o of schemaSet) {
    for (const entry of o.el.profiles ?? []) {
      const sch = entry.path === undefined ? await ctx.resolve(entry.schema, o.owner) : undefined;
      if (sch && sch.type === type && sch.derivation !== 'constraint') continue;
      noteNotChecked(ctx, { rule: 'profile', key: refKey(entry) });
    }
  }
}

// `profiles`: profiles of the element's type (`Quantity` that must be a SimpleQuantity).
// The profile's schema joins the set like any other; through `base` it leads to the
// type, which is in the set once however it was reached.
export async function addTypeProfiles(
  ctx: Ctx,
  schemaSet: SchemaNode[],
  out: SchemaNode[],
  path: (string | number)[],
  choice?: ProfileChoice,
): Promise<void> {
  for (const o of schemaSet) {
    const profiles = o.el.profiles;
    if (!profiles || profiles.length === 0) continue;
    if (profiles.length > 1) {
      // Several profiles mean "at least one of them" (`chooseTypeProfiles`): the ones
      // the value conforms to are applied. Where no choice was made — the rule is
      // skipped — none is, and the result says so.
      const taken = choice?.get(o.def);
      if (!taken) {
        for (const entry of profiles) noteNotChecked(ctx, { rule: 'profile', key: refKey(entry) });
        continue;
      }
      for (const entry of taken) await addTypeProfile(ctx, o, entry, out, path);
      continue;
    }
    await addTypeProfile(ctx, o, profiles[0] as FHIRSchemaElementRef, out, path);
  }
}

// One entry of `profiles`, applied. `{ schema: …/SimpleQuantity }` — the profile joins the
// set. `{ schema: …/library, path: section:codeA }` — the element of that profile does: what the
// profile and its bases say the element holds (DESIGN.md §5.3). The value is not a
// resource of that profile, so nothing else of the profile applies.
async function addTypeProfile(
  ctx: Ctx,
  o: SchemaNode,
  entry: FHIRSchemaElementRef,
  out: SchemaNode[],
  path: (string | number)[],
): Promise<void> {
  const url = entry.schema;
  const key = refKey(entry);
  const sch = await ctx.resolve(url, o.owner);
  if (!sch) {
    // The node is still validated against its type. A missing profile is a missing
    // part of the schemas, not a fault of the data: a warning unless `strict`.
    const rule: RuleAddress = { rule: 'profile', key: url };
    ctx.ruleNodes.set(rule, [o]);
    const what = await notFound(ctx, url, o.owner);
    addIssue(ctx, {
      code: FS.PROFILE_NOT_FOUND,
      severity: ctx.opts.strict === true || what.got !== undefined ? 'error' : 'warning',
      path,
      schema: o.source,
      rule,
      ...what,
    });
    return;
  }
  const segments = placeOf(entry.path);
  if (segments === undefined) {
    noteNotChecked(ctx, { rule: 'profile', key });
    return;
  }
  if (segments.length === 0) {
    // A profile of a resource says nothing about an element inside one: without the
    // element it means, it is not applied (the reference validator refuses such a profile).
    const type = fhirTypeOf(o.el);
    if ((type === 'BackboneElement' || type === 'Element') && sch.kind === 'resource') {
      noteNotChecked(ctx, { rule: 'profile', key });
      return;
    }
    const step: SchemaStep = { step: 'typeProfile', schema: sch.url ?? url };
    await collectChain(ctx, sch, o.source, out, new Set(), { parent: o, step });
    return;
  }
  const nodes = await nodesOfProfileElement(ctx, o, sch, segments, 'typeProfile');
  if (nodes.length === 0) {
    // A fault of the schema that names the element, reported on the data it left
    // unjudged — once per validation for each such row, like `elementReference.profile`.
    const seen = `${o.declared ?? ''}\u0000${o.at ?? ''}\u0000${key}`;
    if (ctx.elementProfilesNotResolved.has(seen)) return;
    ctx.elementProfilesNotResolved.add(seen);
    const rule: RuleAddress = { rule: 'profile', key };
    ctx.ruleNodes.set(rule, [o]);
    addIssue(ctx, {
      code: FS.ELEMENT_PROFILE_NOT_RESOLVED,
      path,
      schema: o.source,
      rule,
      expected: key,
      message: `the profile ${sch.url ?? url} has no element ${entry.path}`,
    });
    return;
  }
  // The element may itself be defined through another one.
  for (const node of await resolveElementReferences(ctx, nodes, path)) addNode(out, node);
}
