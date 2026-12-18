# Which version a reference means

A schema refers to other schemas by canonical url: in `base`, in the `type` and
`profiles` of an element, in a reference target (`refers`). Data does the same in
`resourceType` and `meta.profile`. A registry may hold several versions of one
url — two releases of US Core, the R4 and the R5 core. This page says which one
a reference gets.

- [The rule](#the-rule)
- [What FHIR says](#what-fhir-says)
- [The manifest: `settings.versions`](#the-manifest-settingsversions)
- [A registry of packages: `createRegistry`](#a-registry-of-packages-createregistry)
- [Where the package of a reference comes from](#where-the-package-of-a-reference-comes-from)
- [The converter](#the-converter)
- [The latest version](#the-latest-version)
- [A registry of your own](#a-registry-of-your-own)
- [Measured](#measured)
- [Not done](#not-done)

## The rule

| # | The reference | The version used |
|---|---|---|
| 1 | pins a version: `…/us-core-patient\|7.0.0` | that version. Not loaded — an error (`fs701`, `fs1006` for a reference target), never another version |
| 2 | no version, the url is in the manifest (`settings.versions`) | the version the manifest names, then as in 1 |
| 3 | no version, written in a schema of a package | the latest version found in that package and its dependencies, all the way down |
| 4 | no version, nothing found by 3, or the package is not known | the latest version of everything that is loaded |

Steps 1 and 2 are the validator's (DESIGN.md §5.1) and work with any registry.
Steps 3 and 4 need to know packages, so they live in the registry:
`createRegistry`.

## What FHIR says

R6, [references.html — Version Matching for Canonical Resources](https://build.fhir.org/references.html#matching)
and [Choosing the right Canonical Reference](https://build.fhir.org/references.html#canonical-matching):

> If there is no stated version for the reference, or the version is a wildcard,
> and if the reference is found in a resource in an NPM Package, then any
> application looking for the correct version SHALL first look through the
> package and its dependencies when resolving the reference. If no matching
> version is found in the package or its dependencies, the application can then
> look through any other resources it has available.

> Some contexts of use require that applications consult a manifest that
> provides a default or mandatory version to use for each canonical resource.
> In these contexts, the application SHALL use the version specified in the
> manifest […] Typically, these manifests must be consulted before looking
> through the package dependencies.

> In general, the correct version to use is the latest version approved for
> production use. This specification does not define the algorithm for servers
> to use to determine the latest version.

[packages.html](https://build.fhir.org/packages.html): "A dependency on a core
package is required, and this dependency defines the FHIR version used to
resolve the contents of this dependency tree."

## The manifest: `settings.versions`

```ts
const ctx = {
  resolve,
  settings: {
    versions: [
      'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|6.1.0',
      'http://hl7.org/fhir/StructureDefinition/Quantity|4.0.1',
    ],
  },
};
```

A list of `url|version`, next to `skip` and `severity`. A reference to that url
without a version then behaves as if it were written with the version: in
`meta.profile`, `base`, `profiles`, a reference target, the `type` of an
element, an extension url.

| Case | Result |
|---|---|
| the reference states its own version | it keeps it: the manifest gives a default, it does not override |
| the pinned version is loaded | that schema |
| the url is loaded in another version only | the error of rule 1: `fs701`, `expected: 'url\|1.0.0'`, `got: 'url\|2.0.0'` |
| the url is not loaded at all | as without a manifest (a manifest of an IG lists value sets and code systems too) |
| `binding.valueSet` without a version | the terminology engine is asked for `url\|version`; the address of the `binding` rule does not change |
| a type name (`Quantity`) | pinned through `http://hl7.org/fhir/StructureDefinition/Quantity` |
| one url pinned to two versions, an entry that is not `url\|version` | the configuration throws |

The manifest works with any `resolve`: the validator adds the version before it
asks the registry. It is asked before the packages of `createRegistry`.

**From a FHIR manifest.** The IG publisher (`pin-manifest`) and CRMI keep such
pins in a `Parameters` resource. `versionsFromParameters` reads it:

```ts
import { versionsFromParameters } from '@atomic-ehr/fhirschema';

const settings = { versions: versionsFromParameters(manifest) };
```

| Parameter | Read |
|---|---|
| `default-canonical-version`, `default-valueset-version` | yes |
| `system-version` (a code system) | no: the terminology engine's |
| `force-*`, `check-*` | no (see [Not done](#not-done)) |

The address of the rule stays the reference as written, so
`skip: [{ rule: 'profile', key: '…/us-core-patient' }]` still selects it.

## A registry of packages: `createRegistry`

The validator gets every definition from the package manager fcm (`createContext({ fcm })`,
DESIGN.md §11.2); it asks with `sourceContext` — the package the reference is written in.
fcm 0.0.33 prefers the entry of that package itself, otherwise the first entry it has for
the url: it does not follow the dependencies of the package. `createRegistry` does: it is
a registry of schemas for the converter (`snapshotSchema`, `generateSnapshot`), and it
picks the version a package depends on.

`createRegistry` is not exported by the package: the public way in is `createContext({ fcm })`,
and a second source of schemas next to fcm is what the context forbids. It lives in
`src/validator/registry.ts`, for the tests and the scripts of this repository.

```ts
import { createRegistry } from './src/validator/registry';

const registry = createRegistry({
  packages: [
    { name: 'hl7.fhir.r4.core', version: '4.0.1', schemas: r4 },
    { name: 'hl7.fhir.r5.core', version: '5.0.0', schemas: r5 },
    { name: 'hl7.fhir.us.core', version: '6.1.0',
      dependencies: { 'hl7.fhir.r4.core': '4.0.1' }, schemas: usCore6 },
    { name: 'hl7.fhir.us.core', version: '8.0.0',
      dependencies: { 'hl7.fhir.r4.core': '4.0.1' }, schemas: usCore8 },
    { name: 'hl7.fhir.us.mcode', version: '4.0.0',
      dependencies: { 'hl7.fhir.r4.core': '4.0.1', 'hl7.fhir.us.core': '6.1.0' },
      schemas: mcode },
  ],
  root: ['hl7.fhir.us.mcode#4.0.0'],
});

registry.resolve('http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient');
```

| Field | Meaning |
|---|---|
| `packages[].dependencies` | as in the `package.json` of the package: name → version. `4.0.x` is the highest patch version that is loaded |
| `packages[].schemas` | the FHIRSchemas of the package (`translate(sd)` of each StructureDefinition) |
| `root` | packages (`name#version`) that references written in **data** are resolved from |
| `fallback` | `false`: a reference without a version written in a schema of a package is answered by that package and its dependencies or not at all (rule 4 is off for it); a pinned `url\|version` is that version wherever it is loaded. Default `true` |

What the registry answers:

| Call | Answer |
|---|---|
| `resolve('…/us-core-patient', mcodeCancerPatient)` | 6.1.0 — mCODE depends on US Core 6.1.0 |
| `resolve('CodeableConcept', mcodeCancerPatient)` | the R4 one — the core mCODE depends on |
| `resolve('…/us-core-patient\|8.0.0', anything)` | 8.0.0; `undefined` when that version is not loaded |
| `resolve('…/us-core-patient')` with `root` | 6.1.0 — as if the data were in mCODE |
| `resolve('…/us-core-patient')` without `root` | 8.0.0 — the latest that is loaded |
| `versions('…/us-core-patient')` | every loaded version, the latest first |
| `missing` | dependencies a package names that are not loaded |

More:

- A type name (`Patient`, `Quantity`) is resolved like a canonical. A profile
  answers to its url only, so a profile named `Observation` cannot stand in for
  the resource.
- The same url and version in two packages is a publishing error the registry
  lives with: the package closest by dependencies wins, then the one listed
  first.
- Package names are compared without case: real packages name a dependency
  `KBV.Basis` while the package is `kbv.basis`.
- A dependency that is not loaded is not an error — real packages depend on
  terminology packages that hold no schemas. Rule 4 then answers, which can
  hide a package you meant to load: an R3 guide without its core gets the R5
  core. Two ways to see it: read `registry.missing`, or pass `fallback: false`
  — the reference is then not found, and the validator reports it (`fs701`).
- A package listed twice, or a `root` that is not among the packages, throws.

## Where the package of a reference comes from

The validator passes the schema a reference is written in as the second
argument of `resolve`. The registry knows the package of every schema it was
given; a schema that is not one of its objects is placed by its `package_name`
and `package_version` fields.

| The reference | Written in | `from` |
|---|---|---|
| `base` | a schema | that schema |
| `type` of an element, `profiles`, `refers`, `elementReference`, `elementReference.profile` | a schema | that schema |
| `resourceType`, `meta.profile` | data | none: `root`, else the latest |
| `profiles` of `validate(ctx, resource, { profiles })` | the call | none |
| an extension url | data | none; looked up as written |
| `binding.valueSet` | a schema | not resolved by the validator: goes to the terminology engine, with the version of the manifest when it names one |
| a type the FHIRPath engine asks for | an expression | none: `root`, else the latest |

## The converter

The same second argument, so one registry serves both:

| Function | Resolver | Gets |
|---|---|---|
| `snapshotSchema(schema, { resolve })` | `resolve(ref, from?)` | `from`: the schema whose `base` is being resolved |
| `generateSnapshot(sd, { resolver })` | `resolver({ canonical, version, from? })`, `resolver.resolve(canonical, { version, from? })` | `from`: the definition whose `baseDefinition` it is; for the type of an element — the definition the snapshot is generated for |

`createRegistry().resolve` goes into `snapshotSchema` as it is. The manifest
is a setting of the validator: the converter does not read it.

## The latest version

FHIR does not define the order. `compareVersions` follows the working rule of
the [IG guidance](https://build.fhir.org/ig/FHIR/ig-guidance/en/pinning.html):

| Both versions look like | Order |
|---|---|
| SemVer | SemVer: `8.0.0-ballot` < `8.0.0` < `8.0.1` < `10.0.0` |
| a date (`2024-03-01`, `20240301`) | by date |
| anything else, or the two disagree | alphabetical |

A schema with no version is before any version. `status` is not looked at.

## A registry of your own

Any implementation of the package-manager interface fcm has (`resolveEntry`, `resolve`)
can stand in the context: `createContext({ fcm: myManager })`. A manager that ignores
`sourceContext` keeps working, and gets rules 1 and 2 from the validator. It does not get
rules 3 and 4: it answers with whatever it holds for the url.

## Measured

Eleven packages loaded into one registry (R4 and R5 core, US Core 6.1.0, 7.0.0
and 8.0.0-ballot, SDC, extensions, genomics-reporting, mCODE, HRex, CDex).
References without a version in a package, and how many of them get another
schema by rule 3 than by "the latest of everything":

| Package | References | Answer differs | Of them |
|---|---|---|---|
| mCODE 4.0.0 | 254 | 198 | 168 to the core (R4, not R5), 30 to US Core (6.1.0, not 8.0.0-ballot) |
| HRex 1.1.0 | 72 | 52 | 47 to the core, 5 to US Core (7.0.0) |
| CDex 2.1.0 | 72 | 53 | 53 to the core |
| US Core 6.1.0 | 386 | 383 | 251 to the core, 132 to itself (6.1.0, not 8.0.0-ballot) |
| US Core 8.0.0-ballot | 593 | 371 | 371 to the core |

583 published examples (US Core 6.1.0, 8.0.0-ballot, mCODE 4.0.0), all eleven
packages in one registry, `root` = the package of the example: 98 examples with
an error — the same 98 as with a separate registry per package.

In the 17 cached packages: `base` 3155 without a version and 6 with one; a
reference target 11843 and 28; a profile of a type 790 and 0.

**With the packages' own `package.json`** — the 20 packages of the test
fixtures in one registry, dependencies as published:

| What | Number |
|---|---|
| dependencies that are not loaded | 37 — terminology and example packages mostly, 4 named in another case (`KBV.Basis`) |
| references without a version | 17293 |
| answered by rule 4, "the latest of everything" | 531 |

The 531 are in packages whose own dependency is not loaded: basisprofil.de
0.2.40 (196; depends on the R3 core, got the R5 one), the MII medication module
(208) and colonoscopyreport.no (102), whose core comes through a package that
is not loaded. With `fallback: false` these are "not found".

**Published manifests.** hl7.fhir.uv.crmi 1.0.0 and hl7.fhir.us.cqfmeasures
5.0.0 ship four: each is a `Library` with a contained `Parameters`, and each
holds `system-version` only (15, 15, 2 and 1 entries) — code systems, nothing
for the validator to pin. No published manifest with
`default-canonical-version` was found to run against.

## A definition that is not loaded at all

The validator asks `resolve` for every definition where the walk needs it (DESIGN.md §11.2):
a reference written in a found definition is asked with the package of that definition
(`sourceContext`), so the package manager answers in the version that package depends on —
once per package, so two profiles on two versions of one base get both; the answer for a
reference without a version becomes a dependency of that package. `url|version` is asked
for that version and is not a dependency: it does not choose what the package's unversioned
references to the url mean. Installing a package that holds a missing profile is the
package manager's (fcm: `resolveMissing`, off by default). The addresses in the settings
(`replace`, `versions`) are checked against what is loaded and are never asked of the
source.

## Not done

| What | Why |
|---|---|
| Version wildcards (`\|7.0.x`) | none in the 17 packages |
| `status` ("approved for production use") | not in the schema |
| The extension `version-resolution-method` (`package` / `manifest` / `latest`) | not in the 17 packages |
| `force-canonical-version` | overrides what an author pinned |
| `from` for the FHIRPath engine | it asks for a type by name while it evaluates; it gets `root`, else the latest |
| A CRMI manifest as a whole (`Library` + contained `Parameters`) | pass the contained `Parameters` to `versionsFromParameters` |
