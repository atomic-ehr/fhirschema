# Validating straight from FSH

FSH text goes in, the verdict on every `Instance` comes out. The FSH is compiled straight
to FHIRSchemas — no StructureDefinitions, no snapshots, no IG build, no files on disk — and
every Instance is validated against its `InstanceOf`.

Only the **parser** of SUSHI is used (`fsh-sushi`, an **optional peer dependency**: install
it next to the library when you want this, `bun add fsh-sushi`). Without it
`createFshValidator` throws a clear error; the rest of the library does not load it. How the
compiler reads each FSH rule, where it follows SUSHI and where it differs:
[fsh-corner-cases](fsh-corner-cases.md).

## The loop "edit FSH → result"

```ts
import { createFshValidator } from '@atomic-ehr/fhirschema/fsh';

// Once: the schemas of the core and the dependencies (from a cache after the first time).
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
schemas:
  - url: http://example.org/StructureDefinition/my-patient
    base: http://hl7.org/fhir/StructureDefinition/Patient
    derivation: constraint
    required: [birthDate]
    elements:
      name: { elements: { family: {} }, required: [family] }
      birthDate: {}
timings: { parse: 2, compile: 0.5, validate: 6, total: 9 }
```

## Options

| option | default | |
|---|---|---|
| `canonical` | `http://example.org` | canonical of the definitions in the FSH |
| `fhirVersion` | `4.0.1` | its `defaultPackages` of the configuration are loaded — by default the core, the HL7 extensions (`hl7.fhir.uv.extensions.rN#5.2.0`) and the HL7 terminology package (`hl7.terminology.rN#6.2.0`), as the Java validator; all three must be in `packagesDir`, or replace the list in `settings.defaultPackages` |
| `dependencies` | `[]` | `name#version` of the packages the FSH builds on; their own dependencies follow |
| `packagesDir` | `~/.fhir/packages` | unpacked packages, `<name>#<version>/package` |
| `cacheDir` | `~/.fhir/fhirschema-cache` | translated schemas of the dependencies, per package directory and converter version, checked against a hash of the package's definitions (an edited `#current` or local package is translated again); `false` — none |
| `settings` | | the validator settings (docs/validator-config.md) |
| `terminology` | | asked after the FSH's own value sets — e.g. `createTerminology()` for tx.fhir.org |

Packages are not downloaded: a package that is not in `packagesDir` is an error naming it
(a profile whose parent silently went missing would make every Instance look wrong).

## The result

- `errors` / `warnings` — of the FSH itself, with file and line: syntax, unknown names
  (`Parent NoSuchThing is not found`), rules that do not fit the parent — a path that does
  not exist, a cardinality wider than the parent's or with min > max, `only` with an unknown
  type or a type the element does not allow (messages as SUSHI words them). A syntax error is
  reported on every run, also for a file taken from the parse cache. `valid` is false when
  there are errors.
- `instances` — every Instance except `Usage: #inline` ones (they are checked inside the
  resource that holds them).
- `schemas`, `terminology` — what the profiles, extensions, value sets and code systems
  compiled to.
- `revalidated` — how many Instances were validated in this run. The validator keeps the
  verdict of every Instance and validates it again only when something it depends on
  changed: its own resource, any schema, value set or code system of the FSH reachable from
  it by url (parents, extensions, bindings, profiles of references), or what the Instances
  it refers to claim in `meta.profile`. The verdict is the same as of a fresh validator.

What is checked:

- the Instance against its `InstanceOf` — cardinality, types, slices, fixed and pattern
  values, invariants, everything the validator checks;
- bindings to the ValueSets and CodeSystems of the FSH — locally, by the rules of
  `localTerminology` (an `include` by system or by a list of codes; a filter or an
  `exclude` stays undecided). A value set from a package is undecided unless
  `terminology` is given;
- a reference to another Instance of the same FSH (`Reference(GoodPatient)`) is resolved,
  and its claimed profiles are compared with the profiles the element requires (`fs1007`).
  A reference to anything else stays undecided.

Unlike SUSHI the compiler does not check Instance cardinality itself — the validator does,
as `fs301`.

## Pieces

`compileFsh(docs, { canonical, resolve })` and `createFshParser()` are exported too: the
parser gives the SUSHI parse tree (RuleSets inserted), the compiler turns it into schemas,
value sets, code systems and resources, asking `resolve` for the schemas of the
dependencies.

## Speed

mCODE (57 files, 53 profiles, 192 instances, us.core 6.1.0 + genomics-reporting 2.0.0), an
M-series Mac under load:

| | |
|---|---|
| load (once, schema cache warm) | ~0.2 s |
| parse — first / unchanged files | ~1.2 s / ~0.06 s |
| compile | ~0.06 s |
| validate 192 instances | ~0.5–0.7 s |
| validate after an edit of one Instance | ~0.01–0.03 s (1 Instance) |
| validate after an edit of `CancerPatient` | ~0.3 s (17 Instances, most of them Bundles) |

A whole run after an edit: ~0.15 s for an Instance, ~0.5 s for a profile used by bundles.

Through SUSHI's own export (StructureDefinitions with snapshots, then `translate`) the
same loop took 4–4.5 s warm.

## Compared with SUSHI

`test/fsh/cases/*.fsh` are compiled by SUSHI (`bun test/fsh/make-expected.ts`, the result
in `test/fsh/expected/`) and by the compiler; `test/unit/fsh-compile.test.ts` requires the
same schemas, resources and verdicts. On real IGs, against SUSHI's own export:

| IG | instances | same verdict | same resource |
|---|---|---|---|
| mCODE (HL7/fhir-mCODE-ig) | 192 | 192 | 188 (the rest: order of extensions) |
| IPS (HL7/fhir-ips) | 49 | 49 | 46 (not compiled: 3 `ActorDefinition`, an R5 resource) |

"Same resource" ignores the order of keys and the text of the narrative: SUSHI re-serializes
`text.div` (collapses whitespace, `'` → `"`), the compiler keeps it as written. Open points:
[fsh-corner-cases](fsh-corner-cases.md#сверка-компилятора-с-sushi).
