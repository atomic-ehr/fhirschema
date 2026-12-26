# Migrating to the context (`ctx`)

Everything the validator needs is in one object, the context, built once and passed first:
`validate(ctx, resource, options)`. This page is for code written against an earlier shape —
the published `0.0.x`, a commit of the `v2` branch before `0.1.0`, or `0.1.0` — and says what
to write instead. The reasons are in DESIGN.md §5.1 and §11.2; every change is in CHANGELOG.md.

The code blocks marked *now* are compiled by `bun run typecheck`
(`test/types/migration.types.ts`), so they do not go stale.

## The shape now

```ts
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { createContext, resolveDeferred, validate } from '@atomic-ehr/fhirschema';

const fcm = createMemoryManager(structureDefinitions); // or createCanonicalManager({ packages, workingDir })
await fcm.init();

const ctx = createContext({ fcm });
const result = await validate(ctx, resource, { profiles: [profileUrl] });
const final = await resolveDeferred(ctx, result); // bindings and references, when engines are given
```

Three rules explain every row below:

1. **One source of definitions: the package manager `ctx.fcm`.** fhirschema translates what it
   answers (`ctx.fhirschema.resolve`). Schemas are not handed in.
2. **`ctx` first, everywhere.** Engines and settings are fields of the context, not arguments
   of a call.
3. **Nothing is kept by a module.** What can be computed again is in `ctx.cache`; the state of
   one validation lives and dies with it. Two contexts share nothing unless you give them the
   same cache.

## From `0.0.x`

`0.0.x` validated synchronously against schemas the caller held:

```ts
// before (0.0.x)
import { translate, validate } from '@atomic-ehr/fhirschema';

const patient = translate(patientStructureDefinition);
const { outcome, deferred } = validate(resource, patient, { HumanName: humanName /* … */ });
```

```ts
// now
const fcm = createMemoryManager([patientStructureDefinition, humanNameStructureDefinition]);
await fcm.init();
const ctx = createContext({ fcm });
const result = await validate(ctx, resource);
```

- `validate` is **async** and returns `{ valid, issues, deferred?, notChecked? }`. An issue is
  `{ code, path, message, … }` with a stable `fsNNN` code (DESIGN.md §13). For the old
  `outcome`, call `toOperationOutcome(result)`.
- You give **StructureDefinitions**, not translated schemas: to fcm in memory
  (`createMemoryManager`) or as installed packages (`createCanonicalManager`). `translate` is still
  exported for converting one definition; the validator calls it itself.
- The type is read from `resourceType`; profiles are named by url in `options.profiles` (and
  read from `meta.profile`). Base types, datatypes and extensions are asked of fcm when the
  walk meets them — a definition fcm does not have is `fs701`, not a silent pass.
- `translate` output changed (`CONVERTER_VERSION`; CHANGELOG "Breaking: `translate()` output").
  Do not keep schemas translated by `0.0.x`: translate again.

## From a commit of `v2` before `0.1.0`

| you wrote | write now |
| --- | --- |
| `validate(ctx, schemas, data, options)` — the schemas as an argument, `options.fhirpath`, `options.resolveReference` | `validate(ctx, resource, { profiles?, now?, strict? })`; the engine and `resolveReference` are fields of `createContext` |
| a `resolve` function built from `fromFcm`, `fromSchemas`, `withMemoryCache`, `withFileCache`, `firstOf`; `createRegistry` | `createContext({ fcm })`. Schemas in memory → StructureDefinitions in `createMemoryManager`. Several sources → `chainManagers(...)` of fcm |
| `resolveDeferred(result, { terminology, referenceResolver, resolve })` | `resolveDeferred(ctx, result)`; the engines are those of the context |
| `meta.profile: ['…/p\|1.0.0']` (or a `base`, a type profile) answered by a definition that states no version | give the definition its `version`, or ask without one. A definition is of its own `version`, else of the version of its package; one of another version, or of none, is not applied — `fs701` with `got` naming what is loaded. A package in memory is `#memory@0`, so its definitions without a version are `…\|0` |
| `createContext({ cache: { dir, namespace } })` (translations in files) | `createContext({ fileCache: { dir, namespace } })`. `cache` is now the cache of the context (`createCache()`), and the old form throws with this hint |
| `createContext({ translations: new Map() })`, `dropTranslations(map, pkg)` | `translations` is a `Cache`; `await dropTranslations(cache, pkg)` |
| `createTerminology({ cache: fileTerminologyCache(dir) })` (or `jsonTerminologyCache`, or a store of your own) | `createTerminology({ fileCache: fileTerminologyCache(dir) })`. `cache` is the cache the answers are kept in (`Cache`, or `false` to keep none); the old form throws with this hint |
| `FHIRPATH_TRACE=1` to see `trace()` of an invariant | `createContext({ onTrace: (event) => … })`. The process environment is not read |
| a FHIRPath engine of your own: `evaluate(expression, root, variables, node)` | the same, plus a fifth argument `call: { resolveReference?, schemas? }` — where `resolve()` looks in this validation and the schemas of this validation. An engine may ignore it |
| `settings.crossVersionExtensions` to let cross-version extensions through | give fcm the definitions: `createXverResolver` over the package `crossVersionPackageOf(settings)` (docs/validator-config.md) |
| `@atomic-ehr/fhirpath` 0.2.x called by your own code beside fhirschema | `0.3.0`, the version fhirschema pins: its own guide, [migrating-to-0.3.md](https://github.com/atomic-ehr/fhirpath/blob/main/docs/migrating-to-0.3.md). Code that only validates changes nothing — the validator builds the engine itself |
| a manager of your own behind `ctx.fcm` (`resolveEntry`, `read`) | still enough. Add `revision(): number` when what it answers can change: the keys of `ctx.cache` carry it, so a package replaced is translated again |
| module-level caches you cleared between tests (or could not) | nothing to clear: a new context has a new cache. To forget in place: `await ctx.cache.clear()` — it forgets what was kept in that cache, so give the terminology engine the same one (below) when one call should forget both |

```ts
// now: everything a validation uses is on the context
// One cache for the context and its terminology engine: `cache.clear()` forgets both. A cache
// belongs to one set of definitions — one `fcm`; another `fcm` takes another cache.
const cache = createCache();
const ctx = createContext({
  fcm,
  cache,
  fileCache: { dir: '.fhir/fhirschema-cache', namespace: 'r4' },
  terminology: createTerminology({
    servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }],
    cache,
    fileCache: fileTerminologyCache('.fhir/tx'),
  }),
  onTrace: (event) => console.log(event.name, event.values),
  settings: { skip: [{ rule: 'constraint', key: 'dom-6' }] },
});
```

## From `0.1.0`

| you wrote | write now |
| --- | --- |
| `createContext({ fcm, referenceResolver })`, `provideValidator({ referenceResolver })` | `createContext({ fcm, references })`, `provideValidator({ references })` — the same engine (`ReferenceResolver`) under the name of its pair `terminology`. The old option throws and says the new one. `resolveReference` keeps its name |
| `ctx.referenceResolver`, `DeferredEngines.referenceResolver` (what `settle` takes) | `ctx.references`, `DeferredEngines.references`. Nothing throws here: TypeScript names the field that is gone, JavaScript reads `undefined` |
| `validate(ctx, resource, { referenceResolver })` — already refused in `0.1.0` | `createContext({ fcm, references })`. Do not rename the key in the options of `validate`: `references` is not an option there and is not read — the engine belongs to the context |
| TypeScript that reads a `StructureDefinitionElement` key without a type — `const s: string = el.patternCodeableConcept`, `el.fixedCode`, an item of `el.mapping`, `el.example` or `sd.context` — or a key of `PathComponent.slicing` / `.slice` that is not named | Say the type or check it first: `const p = el.patternCodeableConcept as CodeableConcept`, `typeof el.fixedCode === 'string'`. These are `unknown` now (they were `any`); `PathComponent.slicing` is `PathSlicing`, `.slice` is `PathSlice`. Nothing changes at run time, and JavaScript is not affected |

## Tests

Tests give the validator what it is given in use — StructureDefinitions in a package manager:

```ts
// now
const fcm = createMemoryManager([thingStructureDefinition]);
await fcm.init();
const ctx = createContext({ fcm, fhirpath: false }); // false: invariants are not evaluated
const result = await validate(ctx, { resourceType: 'Thing' });
```

A handwritten schema is no longer an input. If a test needs a shape a StructureDefinition
cannot say, that is a finding about the converter, not a reason for a second way in.

## One context for several libraries

When the package manager, fhirschema and the FHIRPath engine should share one cache, build the
context with `system()` of `@atomic-ehr/core` instead of `createContext` (README, "One context
for several libraries"):

```ts
// now
import { closeCanonicals, provideCanonicals } from '@atomic-ehr/fhir-canonical-manager';
import {
  createCache,
  provideFhirpath,
  provideSchemas,
  provideValidator,
  system,
} from '@atomic-ehr/fhirschema';

const { ctx, destroy } = await system()
  .use(() => ({ cache: createCache() }))
  // fcm 0.1.2: the manager as a step — made over ctx.cache, initialized, closed with the system
  .use(provideCanonicals({ packages: ['hl7.fhir.r4.core@4.0.1'], workingDir: '.fhir' }), closeCanonicals)
  .use(provideSchemas())
  .use(provideFhirpath())
  .use(provideValidator())
  .start();

// One call: the walk, then the deferred checks. A check whose engine is not in the system
// (no `terminology` step, no `references`) stays in `outcome.deferred`.
// `profileUrl` names a definition of a package the manager holds — one that no package has is
// fs701, not a check.
const outcome = await ctx.validator.validate(resource, { profiles: [profileUrl] });
```

What it builds is a `Context`: `validate(ctx, resource)` takes it as it is, so code can move
one call at a time. A package manager of your own takes the place of the step —
`.use(() => ({ fcm }))`.

## Checklist

- [ ] No schema is passed to `validate` or kept in a map of your own; definitions are in fcm.
- [ ] `validate` and `resolveDeferred` are awaited and take `ctx` first.
- [ ] Engines (`fhirpath`, `terminology`, `references`, `resolveReference`) and
      `settings` are given to `createContext`, once.
- [ ] `cache` means a `Cache` of `@atomic-ehr/core`; files are `fileCache` — in `createContext`
      and in `createTerminology`.
- [ ] No environment variable changes what the validator does.
- [ ] fcm is `0.1.1` or later (it has `revision()` and takes the cache of the context).
- [ ] `@atomic-ehr/fhirpath`, if your code names it, is `0.3.0` — one engine in the install, not two.
