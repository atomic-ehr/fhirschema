# Where the validator gets definitions: `resolve`

`validate()` needs definitions: the type of the resource, the profiles in `meta.profile`, their
`base`, the profiles of element types, extensions. It asks for every one of them through **one
async function**, `ctx.resolve`. Whatever sits behind that function — a package manager,
schemas in memory, a cache, several sources in turn — is the caller's choice. The design and
its reasons are in DESIGN.md §11.2. This page shows how to use it.

```ts
type DefinitionResolver = (
  url: string,                         // canonical, without |version
  options?: {
    version?: string;                  // when the reference names one: P|2.0.0
    sourceContext?: { package?: { name: string; version: string } }; // where it is written
  },
) => Promise<FHIRSchema | undefined>;  // a schema, with package_name / package_version
```

- An answer is a translated schema.
- `undefined` means there is no such definition. The validator reports it as `fs701`.
- If `resolve` throws, that is an error, not a miss: `validate()` fails with it — also when
  the question was asked by the FHIRPath engine in the middle of an invariant (the engine
  would report it as `fs602` and go on; validate throws the first such error instead).

## How a validation runs

```mermaid
sequenceDiagram
  participant V as validate() — the walk
  participant R as ctx.resolve
  V->>R: Patient has meta.profile us-core-patient|6.1.0 — ask it here
  R-->>V: us-core-patient (us.core#6.1.0)
  V->>R: its base, in us.core#6.1.0
  R-->>V: Patient (hl7.fhir.r4.core#4.0.1)
  V->>R: extension us-core-race, in us.core#6.1.0
  R-->>V: us-core-race
  Note over V: one walk → the result
```

The walk is async and asks `resolve` where it needs a definition — the profile in
`meta.profile`, its base, the profile of a type, the definition of an extension, the target
of a reference — and goes on with the answer. There is one walk. Within one call each
question (url, version, the package the reference is written in) is asked once and its
promise is shared, so a reference met many times is one call of `resolve`. The questions go
one after another in the order of the walk, so the findings come in the same order whatever
the timing. If one question throws, `validate()` fails with that error.

`validate()` keeps nothing between calls. Answers and the questions it asked belong to that
one call. Anything that should last longer belongs in a cache wrapper.

## The wrappers

Every wrapper has the same shape, `DefinitionResolver`, so wrappers stack.

| wrapper | what it does |
|---|---|
| `fromFcm(manager)` | Asks the package manager `@atomic-ehr/fhir-canonical-manager`: `resolveEntry` gives the package, `resolve` gives the StructureDefinition, which is translated here. fcm's "not found" becomes `undefined`; any other error is thrown. |
| `fromSchemas(input)` | Answers from schemas in memory: a list, a Map, a registry of packages, or a lookup function. |
| `withMemoryCache(r)` | Keeps answers in memory, keyed by the exact question. A question already in flight is shared, so validations running at once wait for one answer. |
| `withFileCache(r, { dir, namespace })` | Keeps one file per question. `namespace` names the set of packages behind `r`. |
| `firstOf(a, b, …)` | Asks each in turn and moves to the next only when the one before answered `undefined`. Errors are thrown. |

No wrapper keeps misses or errors: the next question asks again. A question's key is
`[namespace, url, version, package, package version, CONVERTER_VERSION]`, so a schema from
another converter version is never read back.

## Examples

### A package manager, with caches

```ts
import { createCanonicalManager } from '@atomic-ehr/fhir-canonical-manager';
import { fromFcm, validate, withFileCache, withMemoryCache } from '@atomic-ehr/fhirschema';

const fcm = createCanonicalManager({
  packages: ['hl7.fhir.r4.core@4.0.1', 'hl7.fhir.us.core@6.1.0'],
  workingDir: '.fhir',
  // network only when written: on a miss, find the package in the catalog and install it
  resolveMissing: { catalog: 'https://packages2.fhir.org/packages', fhirVersion: '4.0.1' },
});
await fcm.init();

const resolve = withMemoryCache(
  withFileCache(fromFcm(fcm), { dir: '.fhir/fhirschema-cache', namespace: 'r4 us.core#6.1.0' }),
);
const ctx = { resolve }; // build once, use for many validations
const result = await validate(ctx, [], patient);
```

### Schemas you already have (tests, FSH)

```ts
import { createRegistry, fromSchemas, validate } from '@atomic-ehr/fhirschema';

await validate({ resolve: fromSchemas(schemas) }, [], resource);           // a list
await validate({ resolve: fromSchemas(new Map([[url, schema]])) }, [], r); // url → schema

const registry = createRegistry({
  packages: [
    { name: 'hl7.fhir.r4.core', version: '4.0.1', schemas: r4 },
    { name: 'my.ig', version: '1.0.0', dependencies: { 'hl7.fhir.r4.core': '4.0.1' }, schemas: mine },
  ],
  root: ['my.ig#1.0.0'],
});
await validate({ resolve: fromSchemas(registry) }, [], resource);
```

### Your own definitions first, then the package manager

This is how the official test-suite runner (`scripts/official-suite.ts`) handles a case that
lets Java fetch missing profiles:

```ts
const resolve = firstOf(fromSchemas(lookupInTheCasePackages), fromFcm(fcm));
await validate({ resolve, settings }, [profile], resource);
```

### Your own function

Any function of that shape works: a database, an HTTP service, a test double that counts
questions.

```ts
const asked: string[] = [];
const resolve: DefinitionResolver = async (url, options) => {
  asked.push(options?.version ? `${url}|${options.version}` : url);
  return mySchemas.get(url);
};
```

## Versions and packages

- **`P|2.0.0`** is asked as `resolve(P, { version: '2.0.0' })`, and only that version is
  used. If another version is loaded instead, the validator reports `fs701` and does not
  apply that version.
- **`P` without a version, written in a package**, is asked with
  `sourceContext: { package }`. `fromSchemas(registry)` answers as the registry resolves
  it: in that package, then by the package's dependencies and the registry's fallback.
  fcm 0.0.31 does not follow dependencies: it prefers the entry of that package itself,
  otherwise the first entry it has for the url. Within one call, an answer is kept under
  that exact question, so `P|2` never answers `P`.
- The references inside an answer (its `base`, extensions and type profiles) are asked in
  the **package of the answer**.

## What is not asked

The addresses in `skip` and `severity` (and the types along their paths) are asked before the
first walk, because an address must be checked against them. The addresses in `replace` and
`versions` are checked only against what is already loaded and are never asked. They name
invariants of many versions of many packages, and asking would make fcm install a package for
each one.
