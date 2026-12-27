# Validating straight from FSH

FSH text goes in, the verdict on every `Instance` comes out. The FSH is compiled to
StructureDefinitions with a differential only — no snapshots, no IG build, no files on
disk — which go to the validator the way every definition does: through the package manager
of the context (`createContext({ fcm })`), translated by `ctx.fhirschema`. Every Instance is
validated against its `InstanceOf`.

Only the **parser** of SUSHI is used (`fsh-sushi`, an **optional peer dependency**: install
it next to the library when you want this, `bun add fsh-sushi`). Without it
`createFshValidator` throws a clear error; the rest of the library does not load it. How the
compiler reads each FSH rule, where it follows SUSHI and where it differs:
[fsh-corner-cases](fsh-corner-cases.md).

## The loop "edit FSH → result"

```ts
import { createFshValidator } from '@atomic-ehr/fhirschema/fsh';

// Once: the packages of the core and the dependencies (their translations are cached).
const validator = await createFshValidator({
  canonical: 'http://hl7.org/fhir/us/mcode',
  dependencies: ['hl7.fhir.us.core#6.1.0'],
});

// Every time: parse (a file whose text did not change is not parsed again), compile, validate.
const result = await validator.validate([{ path: 'patient.fsh', content: fsh }]);
for (const i of result.instances) console.log(i.id, i.result.valid, i.result.issues);
```

`validateFsh(fsh, options)` does both at once — for a single run.

```fsh
Profile: MyPatient
Parent: Patient
Id: my-patient
* name.family 1..1
* birthDate 1..1

Instance: BadPatient
InstanceOf: MyPatient
* name.given = "John"
```

```yaml
valid: false
errors: []
instances:
  - id: Patient/BadPatient
    instanceOf: http://example.org/StructureDefinition/my-patient
    file: input.fsh
    line: 7
    result:
      valid: false
      issues:
        - { severity: warning, code: fs601, path: [], message: "A resource should have narrative for robust management" }
        - { code: fs301, path: [birthDate], rule: { rule: required, schema: http://example.org/StructureDefinition/my-patient } }
        - { code: fs301, path: [name, 0, family], rule: { rule: required, schema: http://example.org/StructureDefinition/my-patient } }
structureDefinitions:
  - resourceType: StructureDefinition
    id: my-patient
    url: http://example.org/StructureDefinition/my-patient
    name: MyPatient
    kind: resource
    type: Patient
    baseDefinition: http://hl7.org/fhir/StructureDefinition/Patient
    derivation: constraint
    differential:
      element:
        - { id: Patient.name.family, path: Patient.name.family, min: 1 }
        - { id: Patient.birthDate, path: Patient.birthDate, min: 1 }
timings: { parse: 2, compile: 0.5, validate: 6, total: 9 }
```

## Options

| option | default | |
|---|---|---|
| `canonical` | `DEFAULT_FSH_CANONICAL` (`http://example.org`) | canonical of the definitions in the FSH; the parser and the compiler use the same one |
| `fhirVersion` | `DEFAULT_FSH_OPTIONS.fhirVersion` (`4.0.1`) | its `defaultPackages` of the configuration are loaded — by default the core, the HL7 extensions (`hl7.fhir.uv.extensions.rN#5.2.0`) and the HL7 terminology package (`hl7.terminology.rN#6.2.0`), as the Java validator; all three must be in `packagesDir`, or replace the list in `settings.defaultPackages` |
| `dependencies` | `[]` | `name#version` of the packages the FSH builds on; their own dependencies follow |
| `packagesDir` | `~/.fhir/packages` | unpacked packages, `<name>#<version>/package` |
| `cacheDir` | `~/.fhir/fhirschema-cache` | the file cache of `createContext` for the translations of the packages' definitions; its namespace is a hash of the package list, their directories, the dependencies of every package and the FSH's own (the roots), in their order, and the size and time of every definition file (an edited `#current` or local package is translated again); `false` — none |
| `r5DefinitionsForR4` | `true` | for R4 and R4B: the definitions SUSHI takes from R5 (`Base` of a logical model and six more) are loaded as the package `sushi-r5forR4`, after every other one; `false` — only the packages asked for |
| `settings` | | the validator settings (docs/validator-config.md) |
| `terminology` | | asked after the FSH's own value sets — e.g. `createTerminology({ servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }] })` for tx.fhir.org |

Packages are not downloaded: a package that is not in `packagesDir` is an error naming it
(a profile whose parent silently went missing would make every Instance look wrong).

## The result

- `errors` / `warnings` — of the FSH itself, with file and line: syntax, unknown names
  (`Parent NoSuchThing is not found`), a definition that is there but cannot be used, with
  the reason (see below), rules that do not fit the parent — a path that does
  not exist, a cardinality wider than the parent's or with min > max, `only` with an unknown
  type or a type the element does not allow (messages as SUSHI words them). A syntax error is
  reported on every run, also for a file taken from the parse cache. `valid` is false when
  there are errors.
- `instances` — every Instance except `Usage: #inline` ones (they are checked inside the
  resource that holds them).
- `structureDefinitions` — the profiles, extensions, logical models and resources of the
  FSH as StructureDefinitions (differential only); `terminology` — its ValueSets and
  CodeSystems.
- `revalidated` — how many Instances were walked in this run. The validator keeps the walk
  of every Instance and walks it again only when something it depends on changed: its own
  resource, any StructureDefinition, value set or code system of the FSH reachable from it by
  url (parents, extensions, bindings, profiles of references), or what the Instances it
  refers to claim in `meta.profile`. What a walk leaves for an engine — the codes a
  terminology server judges, the references — is not kept: it is answered in every run, for
  every Instance, so a server that was down in one run (`notChecked`) is asked again in the
  next. The verdict is the same as of a fresh validator. The `settings` are read once, when
  the validator is created: a change of that object later changes no run — create another
  validator for other settings.

What is checked:

- the Instance against its `InstanceOf` — cardinality, types, slices, fixed and pattern
  values, invariants, everything the validator checks;
- bindings to the ValueSets and CodeSystems of the FSH — locally, by the rules of
  `localTerminology` (an `include` by a list of codes, or by a system whose CodeSystem is
  given with content `complete`; a filter or an `exclude` stays undecided; a value set with
  `compose.inactive: false` leaves out the codes its CodeSystem marks inactive — the
  property `inactive` = `true`, or `status` = `inactive` / `retired`). A Coding no binding
  asks about is checked against the CodeSystem of the FSH under its `system`, when that
  is given with content `complete`: a code it does not have is `fs505`, and a supplement
  as the system is `fs508`. A whole system
  whose codes were not given — LOINC, SNOMED CT: they are on a server, not in a package —
  accepts no code on its word alone: the binding is in `result.notChecked` with the system
  named as the reason, unless `terminology` is given and answers. Versions are part of the
  question: a value set or a code
  system given in several versions is that version when the reference names one, and
  undecided when it names none — the order of the definitions decides nothing. A coding
  that names a version is not judged by the concepts of a CodeSystem that states none. A
  value set from a package is undecided unless `terminology` is given;
- a reference to another Instance of the same FSH (`Reference(GoodPatient)`) is resolved,
  and its claimed profiles are compared with the profiles the element requires (`fs1007`).
  A reference to anything else stays undecided. The compiler itself refuses an Instance
  whose type no target of the element allows; a target that is an abstract type
  (`Resource`, `DomainResource`) allows the types based on it, by their definitions. A type
  whose bases cannot be walked to the end (one is not found, they go in a circle) is not
  refused by such a target: the Instance already has its own error.

Unlike SUSHI the compiler does not check Instance cardinality itself — the validator does,
as `fs301`.


### A definition that is there but cannot be used

"is not found" is only for a name nobody has. A definition that was found and cannot be used
is told with the reason, on the line of the rule that needs it:

| The FSH | The error |
| --- | --- |
| `Parent: Thing`, and a base of Thing is not found, is of another version, or its bases go in a circle | `P: Parent Thing cannot be built on: Unable to resolve base: <url>` (`… (the resolver has version 1.0.0)`, `Circular base chain detected at <url>`) |
| `InstanceOf: Thing`, the same | `InstanceOf Thing cannot be built on: <reason>` |
| `Parent: Bad` / `InstanceOf: Bad`, where Bad is a structure of the same FSH that has errors | `P: Parent Bad cannot be built on: it did not compile` — the errors of Bad are told once, on Bad |
| `Parent:` of the same FSH that go in a circle | `B: Parent A cannot be built on: its Parents go in a circle`, on the one that closes the circle |
| `* part.name 1..1`, and the type of `part` cannot be used | `part.name: Part cannot be used: <reason>` on the line of the rule, instead of "The element or path you referenced does not exist" — whether the element exists is not known |

| `* kept.name = "x"` in an Instance, where the parent restates `name` under `kept` without saying whether it repeats, and the type of `kept` cannot be used | `kept.name: Part cannot be used: <reason>` on the line of the rule, and the rule sets nothing: the type is what says whether `name` is a list. `* kept.name[0] = "x"` says it itself and has no error |

A rule that does not go into the type (`* part 1..1`) asks nothing of it and has no error, and
neither has a path the parent restates itself. The type is asked only for what is used: an
element beside the one a rule sets, which nothing is filled into, asks nothing, and neither
does an element a rule with an index already made a list of. A definition
that was needed and that no rule could be told about — the type that says whether an element
repeats, for a value the profile fixes and the Instance gets with no rule of its own — is one
error at the end, without a line: `Part cannot be used: <reason>`.

## Pieces

`compileFsh(docs, { canonical, fhirVersion, resolve })` and `createFshParser()` are
exported too: the parser gives the SUSHI parse tree (RuleSets inserted), the compiler turns
it into StructureDefinitions (differential), ValueSets, CodeSystems and resources. It reads
its own definitions back with `translate`, so a profile built on another one of the same
FSH sees exactly what the validator will see; `resolve` answers, synchronously, the
FHIRSchema of a dependency by url or name. `createFshValidator` fills it from the
context: a run asks for what it lacks, fetches it through `ctx.fhirschema` and compiles
again.

Every definition comes from one fcm in memory (`createMemoryManager` of
`@atomic-ehr/fhir-canonical-manager`): `loadPackages(roots, core, dir)` reads the
StructureDefinitions of the dependency packages (with their `dependencies`),
`packageNames` maps a name, id or core type to a url (see "A name that more than one
definition answers" below). Each run builds the manager from the
packages plus one package of its own — the FSH's compiled StructureDefinitions, depending on
the packages the FSH names — so a url without `|version` is picked by fcm's rule (the asking
package, then its dependencies, then the first) and a miss is fcm's `FcmError`
(`NOT_FOUND`, `NO_MATCH`, `INVALID_REFERENCE`). The translations of the packages are kept
across runs, in one cache every run's context is given (`createContext({ translations })`);
the FSH's own are dropped before each run (`await dropTranslations(cache, pkg)`), so an
edited profile is translated again and nothing else is.
The compiler asks the same fcm the same question as the validator: a base or a type is
asked in the package of the schema that names it (the FSH's own package when the FSH names
it), and its answers are kept by url, version and that package — a profile of a dependency
is compiled against the version of its base the dependency depends on, the one it is
validated against.

For FHIR R4 and R4B the definitions SUSHI takes from R5 (`Base`, `DataType`,
`CodeableReference`, `ActorDefinition`, `Requirements`, `SubscriptionTopic`, `TestPlan`) are
a package as well, `sushi-r5forR4#1.0.0` from `fsh-sushi`, last in the order —
`sushiR5ForR4(fhirVersion)`. A logical model's default parent `Base` comes from there; for a
version without it a parent that is not found is a compile error
(`MyModel: Parent Base is not found`).

That package is an option, `r5DefinitionsForR4` — `true` by default (`DEFAULT_FSH_OPTIONS`),
which is what SUSHI does. With `false` only the packages that were asked for are loaded: an
R4 project then has no `Base` either, and names it itself or gets the compile error. The
translations kept in files (`cacheDir`) are keyed by the packages that were loaded, so a
validator with the package and one without it do not read each other's.

SUSHI is loaded in one place (`loadSushi`), and what is taken from it is named there: the
parser, its logger and `applyInsertRules`. None of these names is promised by SUSHI, so
they are checked when it is loaded. `fsh-sushi` not installed is told as that; installed but
failing to load — as that failure; loaded without one of the names — by the name and the
version of SUSHI (`SUSHI 3.21.1 has no utils.switchToSecretLogger in fsh-sushi`). The R5
definitions (`fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4`) are asked for only for R4 and R4B, and a
SUSHI that has none there is an error, not an R4 project without `Base`.

## Speed

mCODE (57 files, 53 profiles, 192 instances, us.core 6.1.0 + genomics-reporting 2.0.0), an
M-series Mac under load:

| | |
|---|---|
| load (once) | ~0.2 s |
| first run: parse / compile / validate 192 instances | ~0.66 s / ~0.4 s / ~0.8 s |
| next run, unchanged: parse / compile / validate | ~0.06 s / ~0.07 s / ~0.005 s |
| validate after an edit of one Instance | ~0.01–0.03 s (1 Instance) |
| validate after an edit of `CancerPatient` | ~0.3 s (17 Instances, most of them Bundles) |

A whole run without an edit: ~0.13 s; after an edit of an Instance ~0.15 s, of a profile
used by bundles ~0.5 s. Compiling the first time includes fetching and translating the
definitions of the dependencies it names.

Through SUSHI's own export (StructureDefinitions with snapshots, then `translate`) the
same loop took 4–4.5 s warm.

## Compared with SUSHI

`test/fsh/cases/*.fsh` are compiled by SUSHI (`bun test/fsh/make-expected.ts`, the result
in `test/fsh/expected/`, SUSHI's StructureDefinitions without snapshots) and by the
compiler; `test/unit/fsh-compile.test.ts` requires StructureDefinitions that `translate`
reads the same as SUSHI's, the same resources and verdicts. On real IGs, against SUSHI's own export (its StructureDefinitions validated the same way):

| IG | instances | same verdict | same resource |
|---|---|---|---|
| mCODE (HL7/fhir-mCODE-ig) | 192 | 192 | 190 (the rest: order of extensions) |
| IPS (HL7/fhir-ips) | 49 | 49 | 48 (3 `ActorDefinition`, an R5 resource, valid against SUSHI's R5-for-R4 definition) |

"Same resource" ignores the order of keys and the text of the narrative: SUSHI re-serializes
`text.div` (collapses whitespace, `'` → `"`), the compiler keeps it as written. Open points:
[fsh-corner-cases](fsh-corner-cases.md#сверка-компилятора-с-sushi).

## A name that more than one definition answers

FSH may name a parent, a type or an extension by a bare name (`Parent: Variant`). The name is
looked up among the dependency packages by the `name` of a StructureDefinition, its `id` and
the tail of its `url`. A url is taken as it is, and a type of the core (`Patient`) is the core's —
a definition of the core package (and of the R5 definitions SUSHI gives an R4 project), not of a
dependency that puts its own under the address of the core.

A name may be defined more than once — in real packages it often is (36 of the 2196 names
under `hl7.fhir.us.core#6.1.0`, most of them inside `hl7.fhir.r4.examples` and
`hl7.fhir.uv.extensions.r4`). The rule of `packageNames(packages, core, defaults, dependencies)`:

1. **The nearest wins.** What the FSH names itself (`dependencies`) is nearer than what those
   packages depend on, level by level; a package loaded by default (`defaultPackages` of the
   settings, and the R5 definitions of SUSHI) is the farthest, whatever else depends on it —
   unless the FSH names it itself, then it is as near as any other it names.
2. **Among definitions equally near, the first in the order the FSH names them is taken** — the
   order of `dependencies`, then the order their own dependencies are reached in. Not the
   order the packages are loaded in: a default package is loaded first, also when the FSH
   names it after another.
3. **And the run says so.** `FshResult.warnings` gets one warning for each such name the FSH
   asked for: which url was taken, from which package, and what else the name could have
   meant. Write the url, or an `Alias` for it, to choose.

It is a warning and not an error because SUSHI takes one too — by its order of loading, the
last loaded first (`FHIRDefinitions`, `byLoadOrder`) — and FSH that SUSHI accepts is not
refused here. The two orders are not the same order: where a name is ambiguous this validator
and SUSHI may take different definitions, which is what the warning is for.

The names live in the FSH part and not in the package manager: fcm finds a definition by its
url, not by its name.

