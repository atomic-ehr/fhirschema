# Where definitions come from: the context

The validator needs definitions while it walks a resource: the type of the resource, the
profiles in `meta.profile`, the `base` of a profile, the profile of a type, an extension, a
contained resource. All of them come from **one package manager**, `ctx.fcm`, as
StructureDefinitions, and are translated by `ctx.fhirschema`. Nothing else is read: no
schemas handed to `validate`, no registry, no mode without a package manager. Design:
DESIGN.md §5.1, §11.2.

## The context

Every public function takes the context first, then only the data of the call:

```ts
import { createCanonicalManager } from '@atomic-ehr/fhir-canonical-manager';
import { createContext, createTerminology, resolveDeferred, validate } from '@atomic-ehr/fhirschema';

const fcm = createCanonicalManager({
  packages: ['hl7.fhir.r4.core@4.0.1', 'hl7.fhir.uv.extensions.r4@5.2.0', 'hl7.terminology.r4@6.2.0'],
  workingDir: '.fhir',
  resources: [myProfile],      // StructureDefinitions of your own, found before the packages
  // off unless written: on a miss, find the package in the catalog and install it.
  // List the packages of the specification itself (hl7.fhir.r4.core, …) explicitly:
  // resolveMissing skips them unless allowCore is true
  resolveMissing: { catalog: 'https://packages2.fhir.org/packages', fhirVersion: '4.0.1' },
});
await fcm.init();

const ctx = createContext({
  fcm,
  fileCache: { dir: '.fhir/fhirschema-cache', namespace: 'r4 app#1' },   // optional
  terminology: createTerminology({ servers: [{ url: 'https://tx.fhir.org/r4' }] }),
  settings: { skip: [{ rule: 'constraint', key: 'dom-6' }] },
});

let result = await validate(ctx, resource, { profiles: [myProfile.url] });
result = await resolveDeferred(ctx, result);
```

```yaml
fcm:                the package manager — fcm's CanonicalManager, or anything with
                    resolveEntry (→ an entry { id, resourceType, package }) and
                    read(entry) of the same shape
cache:              translated schemas in files too: { dir, namespace }; in memory always
fhirpath:           an engine of your own, or false; default — ours, over ctx.fhirschema
terminology:        answers the terminology checks of resolveDeferred
referenceResolver:  answers the reference checks of resolveDeferred
resolveReference:   what resolve() in an invariant finds beyond the resource
settings:           skip / severity / replace / versions … (docs/validator-config.md)
```

One context serves many validations, also at once: it does not change while a validation
runs, and what belongs to one call (its findings, the questions it asked) lives in that call.

## One walk

The walk goes through the resource once. Where it needs a definition, it asks for it and
waits for the answer:

```mermaid
flowchart LR
  W[walk the resource] -->|needs a definition| F[ctx.fhirschema]
  F -->|known: memory or files| W
  F -->|new question| M[ctx.fcm: resolveEntry, then read(entry)]
  M -->|StructureDefinition| T[translate, keep]
  T --> W
  M -->|NOT_FOUND / NO_MATCH| N[not found: fs701]
  N --> W
  M -->|any other error| E[validate throws]
```

The questions go one after another, in the order of the walk, so the findings come in the
same order whatever the timing.

## What `ctx.fhirschema` does with a question

A question is `(url, { version?, sourceContext? })`: the canonical without `|version`, the
version when the reference names one, the package the reference is written in.

```yaml
asks fcm:          resolveEntry once (which entry, in which package — with the version
                   and sourceContext of the reference), then read(entry) — the
                   StructureDefinition of that very entry, not a second search
translates:        translate(sd) with package_name / package_version of the entry
not found:         fcm's NOT_FOUND / NO_MATCH (FcmError code) — undefined, fs701
any other error:   thrown; validate fails with it, also when it happens inside an
                   invariant (the FHIRPath engine would have made it fs602)
no definition:     an answer that is not a StructureDefinition, or does not translate —
                   undefined
keeps:             in ctx.cache, two namespaces — fhirschema.schemas: answers by the exact
                   question; fhirschema.translations: schemas by the definition they are
                   (package, url, version), so two questions for one definition get one
                   object. A question being asked is shared — validations at once wait for
                   one answer; misses and errors are not kept (the next validation asks again)
revision:          every key carries ctx.fcm.revision() (0 for a manager that has none):
                   what was kept before fcm changed does not answer after it. Read before
                   fcm is asked; an answer fcm changed under is given and not kept
forgets:           await ctx.cache.clear() — everything; dropTranslations(cache, pkg) — the
                   translations of one package in a cache shared by several contexts
in files too:      createContext({ fileCache: { dir, namespace } }) — one file per question;
                   namespace names the packages behind fcm (the same question without a
                   version means different things over R4 and R5). Once fcm's revision
                   moves the files are neither read nor written: another set of packages
                   is another namespace
key of a file:     [namespace, url, version, package, package version, CONVERTER_VERSION]
                   — a schema of another converter version is never read
```

## Tests: the same path, the package manager in memory

```ts
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';

const fcm = createMemoryManager([thingSd, thingProfileSd]);
await fcm.init();
const ctx = createContext({ fcm });
expect((await validate(ctx, { resourceType: 'Thing' }, { profiles: [thingProfileSd.url] })).valid)
  .toBe(false);
```

A test writes StructureDefinitions, never schemas: it checks the path the validator takes in
production, and it does not break when the inner form of a schema changes.

## Versions and packages

- **`P|2.0.0`** is asked as `(P, { version: '2.0.0' })`, once, and only that version is used.
  The version of a definition is its own `version`, else the version of its package — the rule
  of fcm; a definition with neither is of no version and does not answer `P|2.0.0`. If another
  version is loaded instead (or one of no version), the validator reports `fs701` — `got`
  names what is loaded — and does not apply it. `P` alone is asked a second time only to
  write that `got`.
- **`P` without a version, written in a package**, is asked with `sourceContext: { package }`.
  Which definition answers is the rule of fcm (0.1.0, its README "Which entry answers"; the
  HL7 guidance on canonical versions it follows is kept there as `docs/pinning.md`): the
  package the reference is written in, else every package it depends on — all the way down —
  else everything loaded; among those, the most recent version of the *definition* (its own
  `version`, or the version of its package). The same url and version in two packages is
  answered by the first package of the list the manager was given, and said in
  `ctx.fcm.report()`. fhirschema adds nothing to this rule and has no setting for it: a
  stricter answer (an error for a url outside the dependencies, or for several candidates) is
  `choice` in the configuration of the manager. Within one validation an answer is kept under
  the exact question, so `P|2` never answers `P`.
- **`P` without a version, written in data** (`meta.profile`, `resourceType`) has no package:
  it is answered from everything loaded, by the same order of versions.
- The references inside an answer (its `base`, extensions and type profiles) are asked in the
  **package of the answer**.

## What is not asked

The addresses in `skip` and `severity` (and the types along their paths) are asked when the
settings are compiled, at the start of a validation: an address is checked against them. The
addresses in `replace` and `versions` are checked against a schema when it is answered, never
asked for themselves: they name invariants of many versions of many packages, and asking would
make fcm install a package for each one.
