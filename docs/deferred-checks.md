# Deferred checks: terminology and references

Two kinds of check need something outside the schemas and the resource:

- **a binding** — is this code in that value set? A terminology service knows.
- **a reference** — does the referenced resource exist? A store of resources knows.

The walk does not make them. It **collects** them, and they are answered after
it by `resolveDeferred()` — for one result or for a thousand at once.
`validate()` itself takes no engine.

- [How to use it](#how-to-use-it)
- [What a deferred check holds](#what-a-deferred-check-holds)
- [What is and is not deferred](#what-is-and-is-not-deferred)
- [The engines](#the-engines)
- [Findings](#findings)
- [`skip`, `severity`, `versions`](#skip-severity-versions)
- [Limits](#limits)

Implementation: [`src/validator/deferred.ts`](../src/validator/deferred.ts).
Tests: [`test/unit/deferred-checks.test.ts`](../test/unit/deferred-checks.test.ts).

## How to use it

**1. Validate — get the issues and the list of what is left to ask.**

```ts
const result = await validate(ctx, patient);
result.issues;    // everything the schemas alone can tell
result.deferred;  // what is left to ask: bindings and references
```

**2. Answer the list — now or later, for one result or a whole batch.**

```ts
// ctx = createContext({ fcm, terminology, references })
const done = await resolveDeferred(ctx, result);
done.issues;      // …with fs501–fs508, fs1002, fs1007
done.deferred;    // absent

const results = await Promise.all(resources.map((r) => validate(ctx, r)));
const all = await resolveDeferred(ctx, results);
```

The engines live in the context: `validate(…, { terminology })` and
`validate(…, { referenceResolver })` throw, so that a caller who still passes
them there does not get a result with the bindings silently unchecked.

`resolveDeferred` takes one result or a list and returns new ones: `issues`
grows, `deferred` keeps only the checks no engine was given for, `valid` is
counted again. The input is not changed. A result stored as JSON and read back
is answered the same way.

With a list, every distinct question is asked once **across all results**, and
an engine that takes a batch is called once — twice when the codings of a
concept had to wait for its binding (see below).

## What a deferred check holds

```ts
// a binding
{
  type: 'terminology',
  path: ['address', 0, 'state'],
  value: 'ZZ',                      // as in the resource: a code, a Coding, a CodeableConcept
  valueType: 'code',
  valueSet: 'http://hl7.org/fhir/us/core/ValueSet/us-core-usps-state',
  strength: 'extensible',           // required | extensible | preferred
  schema: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
  rule: { rule: 'binding', schema: '…/us-core-patient', path: 'address.state' },
}

// a code against its code system (no binding asks about it)
{
  type: 'code',
  path: ['component', 0, 'code', 'coding', 0],
  value: { system: 'http://loinc.org', code: '44250-9', display: 'Little interest…' },
  rule: { rule: 'code' },
}

// a coding of a CodeableConcept a binding asks about: it waits for that binding
{
  type: 'code',
  path: ['category', 0, 'coding', 0],
  value: { system: 'http://snomed.info/sct', code: '275711006', display: 'Chemistry' },
  rule: { rule: 'code' },
  within: ['category', 0],          // the concept; asked only when no binding of it says `in`
}

// a reference
{
  type: 'reference',
  path: ['subject', 'reference'],
  reference: 'Patient/123',
  targetProfiles: [['http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient']],
  rule: { rule: 'reference', schema: '…/us-core-observation-lab', path: 'subject' },
}
```

| Field | Meaning |
|---|---|
| `path` | where in the resource, from its root — also for a contained resource and a Bundle entry |
| `valueSet` | the bound value set, with the version `settings.versions` gives it |
| `targetProfiles` | the profiles required of the target: one list per rule that allows its type **only through profiles** (`us-core-patient`, not `Patient`), and the target needs one profile of every list. Absent — any resource of the type will do |
| `rule` | the address of the rule, the same as on an issue |
| `severity` | present when `settings.severity` changed the level of the rule |
| `schemaPaths`, `schemaPathsOmitted` | why the rule applied here, as on an issue ([validator-schema-paths.md](validator-schema-paths.md)); the finding of the check gets them from here, so a result stored as JSON and answered later keeps them |

## What is and is not deferred

| Check | Where it is made |
|---|---|
| a code against a `required`, `extensible` or `preferred` binding | deferred |
| a `CodeableConcept` with no `coding` under a `required` binding (the main one, or an additional `required` / `maximum`) | during the walk: `fs501`, no engine needed — text is not a substitute for the required code (DESIGN.md §5.23) |
| an `example` binding | not as a binding; the `Coding` is asked against its code system, as one without a binding |
| a `Coding` that no `required` / `extensible` / `preferred` binding asks about | deferred as a check of its code system (`type: 'code'`): does the code exist, is the display right — DESIGN.md §5.21 |
| a `coding` of a `CodeableConcept` that a binding asks about | deferred as a check of its code system with `within` — the path of the concept. `resolveDeferred` asks the bindings first: when one of them finds the concept in its value set the coding is not asked and leaves nothing; otherwise (`not-in`, or the engine cannot tell) the coding is asked — `fs504`, `fs505` at the coding. DESIGN.md §5.21 |
| a `Quantity` (or a type based on it) with a `system` and a `code` that no binding of the element asks about | deferred the same way (`type: 'code'`, `{ system, code }`): does the code exist — the `unit` is not asked as a display. DESIGN.md §5.21 |
| the referenced resource exists (`fs1002`) | deferred |
| the **type** of the referenced resource against the allowed targets (`fs1001`, `fs1006`) | by the walk — from the target itself when it is at hand, else from the text of the reference |
| the referenced resource conforms to a **profile** required of it (`fs1007`) | at hand (contained, carried by the same resource, an entry of the same Bundle) — by the walk, which validates it against the profile; elsewhere — deferred, with `targetProfiles` |
| a reference to a fragment (`#id`) or a URN | not deferred: nothing to look up |
| a relative reference (`Patient/1`) to a resource the same resource carries — in `Parameters`, the resource of another parameter | not deferred: the target is here, found by its type and id (DESIGN.md §5.10) |
| a reference to an entry of the Bundle being validated | not deferred: the target is here. An entry is found by its `fullUrl`; a relative reference takes the base of the `fullUrl` of the entry it is written in |
| a slice told apart only by a required binding | not recognised; listed in `notChecked` (the answer would be needed during the walk) |

## The engines

```ts
interface TerminologyEvaluator {
  validateCode(valueSet, value, { type, strength }): TerminologyResult | Promise<…>;
  validateCodes?(requests: CodeRequest[]): TerminologyResult[] | Promise<…>;
}
interface ReferenceResolver {
  resolve(reference, { from }): ReferenceAnswer | Promise<…>;
  resolveMany?(references: string[]): ReferenceAnswer[] | Promise<…>;
}
type ReferenceAnswer = ReferenceVerdict | { verdict: ReferenceVerdict; profiles?: string[] };
```

**The profile of a target.** A resolver that knows what the target claims says
so — `{ verdict: 'resolved', profiles: [...meta.profile] }` — and the profiles
required of the target are checked:

```ts
const references = {
  async resolveMany(asked) {
    const rows = await db.query('select ref, profiles from resources where ref = any($1)', [asked]);
    return asked.map((ref) => {
      const row = rows.find((r) => r.ref === ref);
      return row ? { verdict: 'resolved', profiles: row.profiles ?? [] } : 'unresolved';
    });
  },
};
const ctx = createContext({ fcm, references });
await resolveDeferred(ctx, results);
```

| The target claims | Result |
|---|---|
| a required profile, or one derived from it (`base`) | nothing |
| the required url in another version, both sides stating one | not the required one itself; its bases tell, as those of any other profile (`P\|2` with the base `P\|1` has `P\|1`) |
| none of the required profiles, and each claimed profile is told not to be based on one: its bases were walked to the definition that has no base | `fs1007`, error; `expected` — the list |
| none of the required profiles, and for a claimed one it cannot be told: it has no definition here, a base of it is not found, its bases go in a circle | no finding; listed in `notChecked` — `whether the target has a required profile is not known: <why>` |
| the resolver answers with a bare verdict, or without `profiles` | not checked |

`resolve` is the schema registry: it is what follows `base`. `validate` passes
its own; `resolveDeferred` needs it among the engines. Without it a claimed
profile that is not a required one cannot be told to be based on none: the check
is listed in `notChecked`, not reported as `fs1007`. This is a check of the
**claim** — the resolver does not hand over the resource. A target that is at
hand is validated instead (DESIGN.md §5.10).

- The same question is asked **once**: a code in a value set however many
  elements hold it, a reference however many times it is written.
- A question about a code is its value set, the type of the value and the value
  (`terminologyKey`) — **not the strength** of the binding. The strength says how
  an answer is read (which finding, at which level), not what is asked: the same
  code in the same value set under a `required` and a `preferred` binding is one
  question, asked with the strength of the binding met first, and each binding
  reads the answer at its own level. An engine must not answer differently by
  `strength`.
- An **additional binding** of an element (`binding.additional`) is one more check of
  the same shape, with the value set of the entry and the strength its `purpose` says:
  `maximum` and `required` are asked as `required`, `extensible` and `preferred` as
  themselves; the other purposes are not rules for an instance. An entry with a `usage`
  context is not asked — nothing tells the validator the context. DESIGN.md §5.23.
- `validateCodes` / `resolveMany` are optional. When an engine has one, it gets
  every distinct question in **one call** and answers in the same order; an
  answer of another length throws. Without it the questions are asked one at a
  time, in the order of the resource. `validateCodes` is called a second time
  for the codings of bound concepts that no binding answered for, when there
  are any.

## A ready terminology engine

`createTerminology` asks FHIR terminology servers, like the Java validator's `-tx`:
the questions the cache cannot answer go out in batches (`ValueSet/$batch-validate-code`,
`batchSize` per request), one at a time (`ValueSet/$validate-code`) to a server without
that operation. Servers are a chain: the first definite answer counts; a server that
cannot tell passes the question on. Answers are kept in memory — in a cache of
`@atomic-ehr/core` (`cache`: the one of your context, or one of the engine's own; `false` —
nothing is kept) — and in files with `fileCache: fileTerminologyCache(dir)` — a later run
needs no network; `ttlMs` makes an older answer be asked again. DESIGN.md §5.20.

An answer is read by the types the server gives its issues — codings of the
`tx-issue-type` code system only (`TX_ISSUE_TYPE_SYSTEM`); a coding of another system in
`details` is the server's own and decides nothing. One answer is read by a message id
("the system is a value set", `fs507`): the ids are `messageIds` of the server, by default
those of tx.fhir.org (`DEFAULT_TERMINOLOGY_MESSAGE_IDS`). A server that names the message
otherwise lists its ids: `{ url, messageIds: { systemIsValueSet: ['MY_ID'] } }`.

A request — one question or one batch of them — is given `timeoutMs` of its server, by default
`DEFAULT_TERMINOLOGY_TIMEOUT_MS` (10 s); a server that takes longer has not answered — every
question of the request is `unknown` with the reason `<url>: no answer in <timeoutMs> ms`.

```ts
import {
  createTerminology,
  DEFAULT_TERMINOLOGY_SERVER,
  fileTerminologyCache,
  resolveDeferred,
} from '@atomic-ehr/fhirschema';

const terminology = createTerminology({
  servers: [
    { url: 'https://tx.my.org/fhir', systems: ['http://my.org/cs'], batchSize: 1 },
    { url: DEFAULT_TERMINOLOGY_SERVER },              // tx.fhir.org/r4 — named, never assumed
  ],
  fileCache: fileTerminologyCache('.cache/tx'),       // optional: answers kept between runs
  ttlMs: 24 * 60 * 60 * 1000,                         // optional: ask again after a day
});
const done = await resolveDeferred(createContext({ fcm, terminology }), results);
```

An element of `servers` may also be an engine of your own (`{ validateCode }`).

For tests, `jsonTerminologyCache(file, { record })` keeps the answers in one JSON file
that is read into memory on the first question: commit the file and the tests run
without the network; with `record: true` new answers are written back, sorted. Only the
answers set since the last save are written, merged into what is on disk, one save per file
at a time: caches over one file lose nothing, in one process or in several. The lock is a
file beside it, `<file>.lock`, created exclusively and removed when the save is done. A save
waits for it `lockWaitMs` (default `TERMINOLOGY_FILE_LOCK_WAIT_MS`, 10 s); a lock that stays
longer is an error that names it — a process that died while saving leaves its lock, and
whether it is dead is for a person to say: remove the file when nothing is saving. The
answers stay and are saved by the next `save()`. On Windows a lock its holder is removing
at that moment answers `EPERM` / `EACCES` instead of "exists": there those codes are waited
for like a held lock, so a folder that cannot be written is said after `lockWaitMs`, not at
once — and the error then says both: another save holds the lock, or the folder cannot be
written to (check its permissions).

## Findings

| Answer | Finding |
|---|---|
| `'not-in'`, `required` | `fs501`, error |
| `'not-in'`, `extensible` | `fs503`, warning |
| `'not-in'`, `preferred` | `fs502`, information |
| `{ verdict: 'in', displayMismatch }` | `fs504`, error |
| `'not-in'` to a `code` check | `fs505`, error — the code is not in its system |
| `{ verdict: 'not-in', valueSetAsSystem }` to a `code` check | `fs507`, error at `….system` — the system is a value set |
| `{ verdict: 'not-in', supplementAsSystem }` to a `code` check | `fs508`, error at `….system` — the system is a code system supplement |
| `'unresolved'` | `fs1002`, warning |
| `'resolved'` with `profiles` that hold none of the required ones, each told not to be based on one | `fs1007`, error |
| `'resolved'` with `profiles` of which one cannot be told (no definition, a base not found, bases in a circle) | none — listed in `notChecked` with the reason |
| `'in'`, `'resolved'` | none |
| `'unknown'` (with its `reason`) | none — listed in `notChecked` with the `reason` |

They are added after the issues of the walk, bindings first, then references. A wrong
display is added once per value, however many bindings asked about it.

## `skip`, `severity`, `versions`

Applied when a check is **collected**, whenever it is answered:

- a rule in `skip` is not deferred, and is counted in `notChecked`;
- the level `severity` gives a rule travels with the check and is the level of
  its finding;
- `versions` names the version of the value set that is asked.

## Limits

- `valid` of a result with `deferred` checks says nothing about them.
- `resolveDeferred` does not read the target of a reference: for a target that
  is elsewhere it compares the profiles the resolver says the target **claims**,
  not the content of the target.
- A trial validation — of an entry against the profile of a slice (`Bundle.entry`
  sliced by profile), of a reference target at hand against the profile required
  of it (`fs1007`) — passes on what the schemas alone tell: the bindings and
  references inside it are not part of the verdict. The walk asks no engine, and
  the verdict is needed during the walk.
- A `CodeableReference` and a `canonical` are not deferred as references.
