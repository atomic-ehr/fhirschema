# Validator configuration

Which rules the validator runs, and how loud each one is.

- [Model](#model)
- [Where it goes](#where-it-goes)
- [Rule address](#rule-address)
- [`skip`](#skip)
- [`severity`](#severity)
- [`path`: nested elements, slices, types](#path-nested-elements-slices-types)
- [Rule types](#rule-types)
- [Default configuration](#default-configuration)
- [What the result reports](#what-the-result-reports)
- [Errors in the configuration](#errors-in-the-configuration)
- [`metaProfiles`](#metaprofiles)
- [Unknown extensions: a warning or an error](#unknown-extensions-a-warning-or-an-error)
- [`versions`](#versions)
- [`replace`: another expression for an invariant](#replace-another-expression-for-an-invariant)
- [Recipes](#recipes)
- [Limits](#limits)

Implementation: [`src/validator/config.ts`](../src/validator/config.ts).
Tests: [`test/unit/validator-config.test.ts`](../test/unit/validator-config.test.ts).

## Model

Every check the validator makes is a **rule**. A rule has a **type** (`binding`,
`constraint`, `required`, …) and an **address**: the schema it is written in and
the place inside that schema.

The configuration is two lists of addresses:

```jsonc
{
  "skip":     [ /* these rules are not run */ ],
  "severity": [ /* these run, but report at another level */ ]
}
```

There is no way to switch a rule back on. A configuration only removes rules or
re-grades them; to get a different set, write a different configuration.

## Where it goes

The configuration is plain JSON and lives in `settings` of the context
(`createContext({ fcm, settings })`), next to the package manager and the engines
(FHIRPath, terminology, reference resolver), which are functions.

```ts
import { createContext, DEFAULT_CONFIG, validate } from '@atomic-ehr/fhirschema';

const ctx = createContext({
  fcm,
  settings: {
    skip: [
      ...DEFAULT_CONFIG.skip,
      { rule: 'binding', schema: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient' },
    ],
    severity: [{ rule: 'unknown-element', level: 'warning' }],
  },
});

const result = await validate(ctx, resource);
```

Settings are compiled into lookup tables for each validation and kept nowhere
(about 15 µs; a validation takes about 1.5 ms): a wrong entry is the error of
every validation that meets it, and a failure of the source while an address is
checked is not remembered. They are part of the immutable system context: build
a new object to change them, do not mutate the old one.

## Rule address

| Field | Meaning | When omitted |
|---|---|---|
| `rule` | rule type, one of the 19 in [Rule types](#rule-types) | required |
| `schema` | canonical URL of the schema the rule is **written in** | any schema |
| `path` | place inside that schema — see [`path`](#path-nested-elements-slices-types) | any place |
| `key` | name inside the rule: invariant key, slice name, extension or profile URL | any |

- An entry selects a rule when the type matches and every field the entry fills
  matches. Any of `schema`, `path`, `key` may be a list — "any of these".
- `path` matches **exactly**. An entry for `address` does not cover
  `address.state`.
- "Written in" is literal. A rule a profile inherits from its base is addressed
  by the base schema, not by the profile.
- Not every rule type has every field; the [Rule types](#rule-types) table says
  which. Using a field a type does not have is an error.

## `skip`

```json
{ "rule": "binding", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "path": "address.state" }
```

- A skipped rule is not run. For the expensive rules the work itself is not
  done: FHIRPath is not called, a binding and a reference are not deferred
  ([deferred-checks.md](deferred-checks.md)) — so the terminology service and
  the reference resolver are not asked — the Bundle pass does not run.
- `skip` is a set: the order of entries does not matter.
- A rule written in several schemas of the set is several rules. `gender` is
  bound in both `Patient` and `us-core-patient`; skipping one leaves the other.
  To drop it everywhere, omit `schema`: `{ "rule": "binding", "path": "gender" }`.
- An entry with only `rule` skips the whole type: `{ "rule": "reference" }`.

What "not run" means for each type:

| Rule | Effect of skipping |
|---|---|
| `constraint` | the expression is not evaluated |
| `binding` | the check is not deferred: the terminology service is not asked |
| `code` | a `Coding` no binding asks about is not deferred: its code system is not asked |
| `reference` | the target type is not checked against that schema's list of targets; with every list of the element skipped the reference is not deferred: the resolver is not asked |
| `reference-target` | a list with a target whose schema is not found is not judged: no `fs1006` |
| `format` | the lexical form is not checked; the JSON type (`type`) still is |
| `pattern`, `fixed` | the comparison is not made |
| `cardinality` | that schema's `min` / `max` takes no part in the tightest bound |
| `required` | the element is not required by that schema |
| `choice` | that schema's `choices` list does not narrow the allowed variants |
| `excluded` | the element is an ordinary element again and is validated |
| `extension-slice` | a slice of `extension` without `url` is not reported (the default) |
| `extension` | the extension definition is not looked up — so where it may be used is not checked either; the element is still checked as a base `Extension` |
| `bundle` | the Bundle integrity pass is not run |
| `attachment` | the data of an attachment is not measured and not hashed |
| `narrative` | the text is not read; with a `key` (`syntax`, `content`, `url`, `link`, `empty`) only that kind of finding is not made |
| `unique-id` | an `id` held twice in a resource is not reported |
| `type`, `empty`, `value-limit`, `slicing`, `primitive-extension`, `unknown-element`, `profile` | the check is cheap and still runs; its issue is not reported |

## `severity`

```json
{ "rule": "constraint", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "key": "us-core-6", "level": "warning" }
```

- The rule runs; a violation is reported at `level` (`error`, `warning`,
  `information`) instead of its own level. It can lower or raise.
- `valid` is computed after re-grading: an error turned into a warning no longer
  makes the resource invalid.
- `skip` wins over `severity`.
- Two entries on one rule: the entry that fills more of `schema` / `path` / `key`
  wins; on a tie, the stricter level. Order does not matter.
- `fs602` (the engine could not evaluate an invariant) is never re-graded: it is
  not a verdict on the data.

## `path`: nested elements, slices, types

`path` is a place in the **schema**, not in the data. It has no array indexes.

| Nesting | Written as | Example |
|---|---|---|
| inside one schema | element names joined by `.` | `ImplementationGuide`, `definition.resource.reference` |
| inside a slice | `:` + slice name, as in a FHIR element id | `us-core-pulse-oximetry`, `component:FlowRate.code` |
| a profile's extension | a slice of `extension` | `us-core-patient`, `extension:race` |
| through a type | the path **ends at the type boundary**; the rest is in the type's schema | `HumanName`, `use` |
| a recursive element | the path of the element it refers to | `Questionnaire`, `item.type` (not `item.item.type`) |
| a choice variant | the variant's own name | `Observation`, `valueQuantity` |
| a row under the choice itself | as the profile wrote it, with `[x]` | `Variant`, `component:sample-allelic-frequency.value[x].system` |

The type boundary is the one to remember. The binding of `Patient.name.use` is
written in `HumanName`, so its address is schema `HumanName`, path `use`:

```json
{ "rule": "binding", "schema": "http://hl7.org/fhir/StructureDefinition/HumanName", "path": "use" }
```

It follows that this entry skips the binding wherever `HumanName` is used, not
only in `Patient.name`.

Where the rule sits relative to the path depends on the type:

- `binding`, `pattern`, `fixed`, `format`, `type`, `value-limit`, `cardinality`,
  `reference`, `reference-target`, `empty` — the path of the element that carries the rule.
- `required`, `excluded` — the path of the **required / excluded element**
  (`identifier`), not of the parent that lists it.
- `choice` — the path of the choice parent (`value`), not of a variant.
- `constraint` — the path of the element the invariant is declared on, plus
  `key`. An invariant declared on the root of a schema has no path.
- `slicing` — the path of the sliced element, plus `key` = slice name.

## Rule types

Every issue code belongs to exactly one type.

| `rule` | Codes | Checks | Addressed by |
|---|---|---|---|
| `type` | fs101–fs103, fs202–fs204 | JSON type; object / array / primitive shape | schema, path |
| `format` | fs104–fs122 | lexical form of a primitive: date, id, code, non-empty string | schema, path |
| `unknown-element` | fs201 | key that no schema knows | — |
| `pattern` | fs205 | `pattern[x]` | schema, path |
| `fixed` | fs206 | `fixed[x]` | schema, path |
| `excluded` | fs207 | forbidden element (`max = 0`) | schema, path |
| `empty` | fs208, fs209, fs213 | empty object or array; `null` where a value or an object is expected | schema, path |
| `value-limit` | fs210–fs212, fs214 | `maxLength`, `minLength` (fs214; of a decimal it is not measured and the rule is listed in `notChecked`); `minValue[x]`, `maxValue[x]` of a number, integer64, date, dateTime, instant, time, Quantity | schema, path |
| `required` | fs301 | required element | schema, path |
| `cardinality` | fs302, fs303 | array `min` / `max` | schema, path |
| `primitive-extension` | fs401, fs402, fs404, fs405 | `_field` shape; an element of a repeating primitive with neither a value nor a `_field` item; an element without a value whose definition says `mustHaveValue` (fs404) or lists `valueAlternatives` none of which is there (fs405) | schema, path |
| `system-value` | fs403 | `_field` on a value of a system type (`_id`, `_url`); skipped by default — [system-types.md](system-types.md) | schema, path |
| `binding` | fs501–fs504 | value set binding, display | schema, path |
| `code` | fs504, fs505, fs506, fs507, fs508 | a `Coding` no binding asks about, against its code system: the display, the code exists; the `system` is absolute, not a value set and not a supplement (DESIGN.md §5.21) | — (no address) |
| `constraint` | fs601, fs602 | FHIRPath invariant | schema, path, key (invariant key) |
| `profile` | fs701, fs703, fs704 | profile, base, type or profile of a type not found (fs701); an `elementReference.profile`, or an entry of `profiles` that names an element (`{ schema, path }`), that leads nowhere (fs703); a value that conforms to none of the several profiles its element allows (fs704 — addressed by schema and path, the element that lists them; skipping it turns the choice off, see DESIGN.md §5.3). Skipping the key of an `elementReference.profile` also keeps the rules it names from being applied | key (canonical, as written: `…/p\|1.0.0` keeps its version; for `elementReference.profile` and for an entry of `profiles` that names an element, `<schema>#<path>` — `…/p#section:codeA`, the path without the type — except fs701, where the key is the profile that is not found) |
| `choice` | fs801, fs802 | `value[x]` variants; the types of a resource slot | schema, path |
| `slicing` | fs901–fs904 | slice matching, order, cardinality | schema, path, key (slice name) |
| `reference` | fs1001, fs1002, fs1007 | reference target type and profile — one rule per list of targets (`refers`); resolver | schema, path |
| `reference-target` | fs1006 | the schema of a target is not found, so the list cannot be judged; once per target and validation | schema, path |
| `bundle` | fs1003–fs1005, fs1008, fs1202 | Bundle integrity: `fullUrl` (absolute; the address of the resource in the entry when it reads as one on a server), references between entries, the first entry of a document or message | — |
| `attachment` | fs215, fs216 | `Attachment.size` and `Attachment.hash` against `Attachment.data` (DESIGN.md §5.17) | — |
| `narrative` | fs123–fs127 | the XHTML of a narrative: read as XML (fs123), what HTML may be in it (fs124), its addresses (fs125), its links into the resource (fs126), not empty (fs127) — DESIGN.md §5.19 | key: `syntax`, `content`, `url`, `link`, `empty` |
| `unique-id` | fs217 | an `id` held twice in one resource: its elements and its contained resources are one set (DESIGN.md §5.22) | — |
| `extension-slice` | fs1106 | a slice of `extension` / `modifierExtension` whose `url` no layer states — skipped by default (DESIGN.md §3.8) | schema, path, key (slice name) |
| `extension` | fs1101–fs1105, fs1107, fs1108 | a nested extension whose relative `url` no slice of the definition around it names (fs1107, as Java; DESIGN.md §3.8); extension definition (fs1101 — a warning; an error with `errorOnUnknownExtension`, DESIGN.md §5.18), understood modifiers; where the extension may be used — the `context`, `contextInvariant` and FHIR versions of its definition (fs1103, fs1104, fs1105; DESIGN.md §5.18) | key (extension URL) |

## Default configuration

```ts
DEFAULT_CONFIG = {
  skip: [
    { rule: 'constraint', key: ['ele-1', 'txt-1', 'txt-2'] },
    { rule: 'system-value' },
    { rule: 'extension-slice' },
  ],
  severity: [],
  replace: [ /* the table below */ ],
  defaultPackages: {
    '3.0': ['hl7.fhir.r3.core#3.0.2', 'hl7.fhir.uv.extensions.r3#5.2.0', 'hl7.terminology.r3#6.2.0'],
    '4.0': ['hl7.fhir.r4.core#4.0.1', 'hl7.fhir.uv.extensions.r4#5.2.0', 'hl7.terminology.r4#6.2.0'],
    '4.3': ['hl7.fhir.r4b.core#4.3.0', 'hl7.fhir.uv.extensions.r4#5.2.0', 'hl7.terminology.r4#6.2.0'],
    '5.0': ['hl7.fhir.r5.core#5.0.0', 'hl7.fhir.uv.extensions.r5#5.2.0', 'hl7.terminology.r5#6.2.0'],
  },
  extensionsWithoutDefinition: [
    { prefix: 'http://hl7.org/fhir/tools/StructureDefinition/' },
    { host: 'nema.org' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-expression' },
    // Java's SpecialExtensions.KNOWN_EXTENSIONS
    { url: 'http://hl7.org/fhir/build/StructureDefinition/binding-definition' },
    { url: 'http://hl7.org/fhir/build/StructureDefinition/definition' },
    { url: 'http://hl7.org/fhir/StructureDefinition/codesystem-properties-mode' },
    { url: 'http://hl7.org/fhir/StructureDefinition/definition' },
    { url: 'http://hl7.org/fhir/StructureDefinition/elementdefinition-type-must-support' },
    { url: 'http://hl7.org/fhir/StructureDefinition/instance-description' },
    { url: 'http://hl7.org/fhir/StructureDefinition/instance-name' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-conformance-derivedFrom' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-fmm-support' },
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-rdf-type' },
  ],
  exampleExtensionUrls: [{ host: 'example.org' }, { host: 'acme.com' }],
  crossVersionExtensions: [
    { prefix: 'http://hl7.org/fhir/1.0/StructureDefinition/extension-' },
    // … 1.4, 3.0, 4.0, 4.3, 5.0
    { prefix: 'http://hl7.org/fhir/6.0/StructureDefinition/extension-' },
  ],
  bindingExceptions: [
    {
      valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes',
      type: 'CapabilityStatement',
      path: 'format',
      values: ['xml', 'json', 'ttl'],
      beforeFhirVersion: '6',
    },
  ],
  extensionContexts: [
    { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-fhir-type',
      contexts: [{ type: 'element', expression: 'ElementDefinition.type' }] },
    // … regex, structuredefinition-normative-version
    { url: 'http://hl7.org/fhir/StructureDefinition/capabilitystatement-prohibited',
      contexts: [{ type: 'element', expression: 'Element' }], beforeFhirVersion: '4.6' },
  ],
  formatOverrides: [
    { type: 'http://hl7.org/fhir/StructureDefinition/Resource', path: 'id',
      declared: 'string', format: 'id' },
    { type: 'http://hl7.org/fhir/StructureDefinition/ElementDefinition', path: 'id',
      declared: 'id', format: 'string' },
  ],
  codeChecks: [
    { schema: 'http://hl7.org/fhir/StructureDefinition/DomainResource', key: 'dom-3',
      check: 'contained-referenced' },
  ],
}
```

**Nothing is assumed in code.** Everything the validator loads or lets through by default
is one of these entries; a setting of the same name replaces it whole (DESIGN.md §14,
rule 17). Only an absent key means "the default": `null` in place of a list is an error of
the settings, and a list is a list — a string where a list is expected (`values: json`,
`'4.0': abc#1`) is refused, not read letter by letter; `beforeFhirVersion` is a string
(`"6"`).

- `defaultPackages` — the packages a registry for a FHIR version is built from: its
  core and the HL7 extensions package, the versions the Java validator 7.0.10 loads.
  `validate()` loads nothing itself; `defaultPackagesFor(fhirVersion, settings)` names the
  list, the package manager installs it. An extension of HL7 is then
  checked against its definition, not let through by its address.
- `extensionsWithoutDefinition` — urls that stay `fs1101` warnings with
  `errorOnUnknownExtension` (as Java's `allowUnknownExtension`). An entry is
  `{ url }` (the whole url), `{ prefix }` (its start, with something after it) or
  `{ host }` — the server the url names: `{ host: 'example.org' }` is `http://example.org/…`
  and `https://fhir.example.org:8080/…`, and is not `http://notexample.org/…`,
  `http://example.org.evil.com/…` or `http://hl7.org/x?ref=example.org`. A host is a name
  (`example.org`: no scheme, no port, no path), compared without regard to case; a text that
  is not an url, or an url without a host (`urn:…`), is of no host.
- `exampleExtensionUrls` — urls let through only with `allowExampleExtensions: true`.
- `crossVersionExtensions` — urls of the extensions that name an element of another FHIR
  version. Their definitions come from the resolver (fcm `createXverResolver`, built from
  the tables of `crossVersionPackage`); without one such an extension is `fs1101`, as any
  unknown extension. With one, its context and required-binding findings are warnings, as
  in Java; this list says which urls.
- `crossVersionPackage` — the package with the cross-version tables
  (`hl7.fhir.xver-extensions#0.1.0`, as Java loads). The validator does not read it: it
  tells the caller which package to install and give to fcm `createXverResolver`
  (`crossVersionPackageOf(settings)`), as the official-suite runner does.
- `bindingExceptions` — values a binding does not ask about: `xml` / `json` / `ttl` in
  `CapabilityStatement.format`, bound to `mimetypes` that holds none of them, up to R5.
- `extensionContexts` — places an extension may stand besides the contexts its definition
  states, as the Java validator reads five core definitions (fhir-type and regex on
  `ElementDefinition.type`, normative-version on any element, capabilitystatement
  expectation / prohibited on any element before 4.6). The stated contexts stay; these are
  added. `beforeFhirVersion` — only for resources of an earlier FHIR version; versions are
  compared by major and minor, so `"5"` is read as `"5.0"`.
- `freeExtensionPlaces` — places where any extension may stand, whatever its contexts: the
  value there is data of another place (`ElementDefinition.example.value`, `.pattern`,
  `.fixed`). Written as a context writes a place, without `[x]`; only the value itself — an
  extension deeper inside it is checked like any other.
- `interfaces` — types a resource "is" by a list its definition does not carry
  (`CanonicalResource`, `MetadataResource`): a context that names one is not judged and is
  listed in `notChecked`. Add the interface of a newer FHIR version or of your own model
  here; `[]` judges such a context like any other type.
- `idScopes` — places whose content has ids of its own, apart from the rest of the resource
  (rule `unique-id`): `StructureDefinition.snapshot`, which repeats the ids of the
  differential. Written as a context writes a place — the type of the resource, then the
  names; `[]` holds the whole resource to one set of ids.
- `formatOverrides` — an element checked by another format than its definition states:
  `Resource.id` as an `id` where it is declared a `string` (R4), `ElementDefinition.id` as
  a `string` where it is declared an `id` (R4B). The entry holds only where the declared
  type is `declared` and the node belongs to `type` (or a type derived from it). Both
  `declared` and `format` are primitive types of FHIR of the same JSON type (a string read
  as another string, a number as another number): an entry that would let a value of
  another JSON type through is refused when the settings are read.
- `codeChecks` — invariants checked by a named check of the validator instead of their
  expression: `dom-3` of `DomainResource` by `contained-referenced` (DESIGN.md §5.12), as
  the Java validator does. An entry is `{ schema, key, check }`; `check` is one of the
  checks the validator has (`contained-referenced`). Without the entry the invariant's own
  expression is evaluated by the engine; `replace` for the same invariant wins over it.

```yaml
# a system that lets nothing through and asks about every value
extensionsWithoutDefinition: []
exampleExtensionUrls: []
crossVersionExtensions: []
bindingExceptions: []
extensionContexts: []      # every extension definition read as written
freeExtensionPlaces: []    # an extension on an example, a pattern or a fixed value is checked too
interfaces: []             # a context that names an interface is judged like any other type
idScopes: []               # a snapshot and its differential may not repeat an id either
formatOverrides: []        # every element checked by the format it is declared with
codeChecks: []             # every invariant evaluated by its own expression
defaultPackages:
  "4.0": [hl7.fhir.r4.core#4.0.1, hl7.fhir.uv.extensions.r4#5.3.0-ballot]
```

`ele-1` restates a JSON-shape rule the walk enforces in code, and FHIR inherits
it into every element, so it would cost a FHIRPath call per node.
`ext-1` (an extension has a value or nested extensions, not both) is **not**
skipped: nothing else checks an extension whose definition is not loaded.
`txt-1` and `txt-2` (on `Narrative.div`) call `htmlChecks()`, which the default
FHIRPath engine does not have: evaluated, each is an `fs602` warning on every
resource with a narrative. What they say is checked in code by the rule
`narrative` (DESIGN.md §5.19).
`system-value` (`fs403`: `_id` / `_url`) follows from the type but is not what
implementations do — [system-types.md](system-types.md).
`extension-slice` (`fs1106`: a slice of `extension` whose `url` no layer of the profile
states) is a fault of the profile, not of the data; it is listed in `notChecked`. To
report it, give a `skip` list without it, and a level if an error is too much:

```yaml
skip:
  - { rule: constraint, key: [ele-1, txt-1, txt-2] }
  - { rule: system-value }
severity:
  - { rule: extension-slice, level: warning }
```

- With no settings, the default configuration is in effect.
- **A caller's list replaces the default list — it is not added to it.**
  `skip: []` runs `ele-1` on every node, and `txt-1` / `txt-2` on every
  narrative.
- To keep the defaults, spread them: `skip: [...DEFAULT_CONFIG.skip, …]`.
- The lists are independent: settings that give only `severity` keep the
  default `skip` and the default `replace`.

**Default replacements.** Each of these invariants, as published, comes out
*empty* — neither true nor false — on valid data, and an empty result is a
violation. On 583 published examples of US Core and mCODE they were false
errors in 98 resources.

Three of the 583 still have an error, and each is a real one. Two Bundles of US Core
6.1.0 carry an entry whose `fullUrl` is not the address of its resource (`fs1008`):
`Bundle-docref-example-2` (`…/DocumentReference/discharge-summary789`, the resource
is `discharge`) and `Bundle-66c8856b-…` (`…/Endpoint/Endpoint-71`, the resource is
`71`) — the Java validator reports both. The third is `Patient-example` of
US Core 8.0.0-ballot. Its `patient-sexParameterForClinicalUse` extension carries
the `supportingInfo` part as nested extensions (`_datatype`, `concept`,
`reference` — the R5 type CodeableReference written the cross-version way),
where the definition requires a `value[x]` and forbids extensions: `fs301` and
`fs207`. The Java validator reports the same two errors, with the extensions
package US Core depends on (5.1.0) and with the latest one.

| Invariant | Schema, versions | Published expression is empty when | Evaluated instead |
|---|---|---|---|
| `ref-1` | `Reference` of STU3 (no version) | the reference has no `reference` | `reference.exists() implies (reference = '#' or (…))` — what the Java validator evaluates for STU3 |
| `bdl-8` | `Bundle` of STU3, at `entry` | the entry has no `fullUrl` | `fullUrl.exists() implies fullUrl.contains('/_history/').not()` |
| `opd-2` | `OperationDefinition` of STU3, at `parameter` | the parameter has no `searchType`: written `searchType implies type = 'string'` | `searchType.exists() implies type = 'string'` |
| `con-4` | `Condition` of STU3 | the abatement is a date, an age or a period and the condition is still active: `(abatement as boolean).not()` of a value that is not a boolean is empty | `abatement.empty() or (abatement is boolean).not() or (abatement as boolean).not() or (clinicalStatus = 'resolved') or …` |
| `ref-1` | `Reference` 4.0.1, 4.3.0 | the reference has no `reference` (only `display` or `identifier`) | `reference.exists() implies (…)` — the text of R5 |
| `bdl-8` | `Bundle` 4.0.1, at `entry` | the entry has no `fullUrl` | `fullUrl.exists() implies …` — the text of R4B |
| `per-1` | `Period` 4.0.1, 4.3.0 | `start` or `end` is absent: `hasValue()` of nothing is empty | `start.where(hasValue()).empty() or end.where(hasValue()).empty() or (start <= end)` |
| `que-12` | `Questionnaire` 4.0.1, at `item` | an item has exactly two `enableWhen` and no `enableBehavior`: the text says `enableWhen.count() > 2`, the definition of `enableBehavior` says "when there is more than one" — the error is missed | `enableWhen.count() > 1 implies enableBehavior.exists()` — the text of R4B, R5 and R6 |
| `per-1` | `Period` with the text of R5 (5.0.0 and every R6 prerelease) | `start` or `end` is absent; or one is a date and the other a date-time of the same day (boundaries of different precision: `<=` is empty) | `… or (start.lowBoundary() <= end.highBoundary()).allTrue()` — an empty comparison is "cannot tell", not a violation |
| `pd-1` | `us-core-practitionerrole` with the text `telecom or endpoint` (US Core before 7.0.0) | written `telecom or endpoint`: not a boolean, and with two telecoms the engine cannot evaluate it (`fs602`, a warning) | `telecom.exists() or endpoint.exists()` — the text of US Core 7.0.0 |
| `sdf-24`, `sdf-25` | `StructureDefinition` 4.3.0, at `snapshot` | never empty — the engine refuses it: `$this.length()` where `$this` is an ElementDefinition (`fs602`, a warning, on every StructureDefinition) | `… path.substring(0,$this.path.length()-10) in …` — the text of R5 |
| `exp-2` | `Expression` with the text of R5 (5.0.0 and every R6 prerelease) | the expression has no `name`: `hasValue()` of nothing is empty — an error on every such Expression. With a name the engine refuses the text: its regular expression escapes `_` (`fs602`) | `name.where(hasValue()).empty() or name.matches('[A-Za-z][A-Za-z0-9_]{0,63}')` |
| `ratrng-2` | `RatioRange` with the text of R5 (5.0.0 and every R6 prerelease) | with one numerator or none: `hasValue()` of a Quantity is empty — an error on every such RatioRange | `lowNumerator.empty() or highNumerator.empty() or (lowNumerator.lowBoundary() <= highNumerator.highBoundary()).allTrue()` |
| `mdd-1` | `MedicationDispense` with the text R6 has from 6.0.0-ballot3 on | `whenHandedOver` or `whenPrepared` is absent — an error on every such dispense | `whenHandedOver.empty() or whenPrepared.empty() or whenHandedOver >= whenPrepared` — the text of R5 |
| `eld-16`, `eld-19`, `eld-20` | `ElementDefinition` with one of the texts of 4.0.1, 4.3.0 and 5.0.0 (every R6 prerelease repeats the last) | never empty — the engine refuses it: the regular expression has escapes that mean nothing (`\/`, `\:`, `\@`, `\.` inside a class), an error in Unicode mode (`fs602`, a warning, on every StructureDefinition) | the same regular expressions without those escapes; `eld-19` / `eld-20` of 4.0.1, published without `^…$`, get the anchors of the later versions |

`ref-1`, `bdl-8`, `pd-1`, `que-12`, `sdf-24`, `sdf-25` and `mdd-1` take the text another
version of the same specification published. `per-1`, `exp-2` and `ratrng-2` are
not fixed in any version: the HL7 Java validator passes them because its
`hasValue()` answers false for nothing, where the FHIRPath text says empty.
`replace: []` evaluates everything as published.

**A released version is named by its version, a text that later versions repeat by the
text.** The entries for STU3, 4.0.1 and 4.3.0 name the schema and its version
(`…/Reference|4.0.1`): those packages do not change. The others — `per-1` of R5, `exp-2`,
`ratrng-2`, `mdd-1`, `eld-16`, `eld-19`, `eld-20` and `pd-1` — name the schema without a
version and the text the invariant is published with (`published`,
[below](#replace-another-expression-for-an-invariant)): the replacement is used wherever the
invariant reads exactly that text. So a prerelease of R6 or a version of US Core published
tomorrow with the same text is repaired without being listed, and one with a corrected text
is evaluated as its authors wrote it. No list of prereleases or of the versions of an
implementation guide is kept.

Which versions the entries that name a text apply to — every `hl7.fhir.r6.core` and
`hl7.fhir.us.core` the registry had on 2026-12-24, with the released cores for comparison
(`bun run scripts/default-replacements.ts <unpacked package> …` prints this for any package):

| Package | Replaced |
|---|---|
| `hl7.fhir.r3.core` 3.0.2 | `bdl-8`, `con-4`, `opd-2`, `ref-1` |
| `hl7.fhir.r4.core` 4.0.1 | `bdl-8`, `eld-16`, `eld-19`, `eld-20`, `per-1`, `que-12`, `ref-1` |
| `hl7.fhir.r4b.core` 4.3.0 | `eld-16`, `eld-19`, `eld-20`, `per-1`, `ref-1`, `sdf-24`, `sdf-25` |
| `hl7.fhir.r5.core` 5.0.0 | `eld-16`, `eld-19`, `eld-20`, `exp-2`, `per-1`, `ratrng-2` |
| `hl7.fhir.r6.core` 6.0.0-ballot1, 6.0.0-ballot2 | the same as 5.0.0 (`mdd-1` still has the text of R5) |
| `hl7.fhir.r6.core` 6.0.0-ballot3, 6.0.0-ballot4, 6.0.0-ballot5, 6.0.0-snapshot1 | the same and `mdd-1` |
| `hl7.fhir.us.core` 1.1.0, 2.0.0, 2.1.0, 3.0.0, 3.0.1, 3.1.0, 3.1.1, 3.2.0, 4.0.0, 4.1.0, 5.0.0, 5.0.1, 6.0.0-ballot, 6.0.0, 6.1.0-snapshot1, 6.1.0 | `pd-1` |
| `hl7.fhir.us.core` 7.0.0-ballot, 7.0.0, 8.0.0-ballot, 8.0.0, 8.0.1, 9.0.0-ballot, 9.0.0, 10.0.0-ballot | nothing: `pd-1` is published corrected |
| `hl7.fhir.us.core` 0.0.0, 1.0.0, 1.0.1 | nothing: no `us-core-practitionerrole` |

The four of STU3 are the Java validator's own replacements for that version, and the
answers were compared by running it (`-version 3.0`): a reference with only a `display`,
an entry with and without `fullUrl`, a parameter with and without `searchType`, a
condition with an abatement of each type — the same verdict in each. Three more of its
STU3 replacements (`mny-1`, `age-1`, `sdf-3`: a bare value used as a condition) are not
needed: the engine reads one value that is not a Boolean as true, and the published
text answers right.

What the replacements were checked against:

| Invariant | Checked |
|---|---|
| `eld-16`, `eld-19`, `eld-20` | 13239 distinct element paths and 706 slice names of the 3176 StructureDefinitions in 17 packages: no violation. Against the Java validator (R4, R5): a path with a comma — `eld-19` error and `eld-20` warning; `Patient.Name` — `eld-20` warning; a path step of 70 characters — `eld-19`, in R5 also `eld-20`; a slice name with a space or a dot — `eld-16` error. The same here |
| `exp-2` | Java: `???` is an error; `1abc` and `a b c` pass (the published expression has no `^…$`, a part of the name is enough). The same here |
| `mdd-1` | Java (R6): no dates, one date, dates in order — valid; reversed — error. The same here |
| `ratrng-2` | Java (R5): one numerator, both, `5 mg … 2 mg` — no error in any. Here one numerator and both pass too, and `5 mg … 2 mg` is `fs601` — **a difference from Java**: since engine 0.2.1 the boundaries of a Quantity are computed, so the comparison the invariant states is made (units are converted: `1 g … 2 mg` is an error; `mg` against `mL` cannot be compared and is not a violation) |

`per-1` on dates of different precision, measured against the Java validator
(6.x, 20 periods):

| `start` … `end` | R4 | R5 | Java R5 |
|---|---|---|---|
| `2023-06-21` … `2023-06-21T06:20:00Z` (same day) | `fs601`, as Java R4 | valid | valid |
| `2023` … `2023-06-21`, `2023-06` … `2023-06-21T06:20:00Z` | — | valid | valid |
| `2023-06-23` … `2023-06-21T23:00:00Z` (two days apart) | `fs601` | `fs601` | error |
| `2023-06-22` … `2023-06-21` (two dates, a day apart) | `fs601` | `fs601` | valid |
| `2023-06-22` … `2023-06-21T23:00:00-12:00`, `2023-06-21` … `2023-06-20T23:00:00Z` (next day, a time zone could close the gap) | `fs601` | `fs601` | valid |

The last two rows differ from Java on purpose: its boundary of a date is a
date-time at the edge of all time zones (+14:00 / −12:00), 26 hours of slack,
so it passes even two plain dates in the wrong order.

## What the result reports

Every issue carries the address of the rule it broke, in `issue.rule`. It is the
same object that goes into `skip` or `severity`.

```jsonc
{
  "code": "fs503",
  "severity": "warning",
  "path": ["address", 0, "state"],                 // where in the data
  "rule": {                                        // which rule, where in the schema
    "rule": "binding",
    "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient",
    "path": "address.state"
  },
  "expected": "http://hl7.org/fhir/us/core/ValueSet/us-core-usps-state",
  "got": "XX"
}
```

Note the two paths: `issue.path` is a place in the data, `issue.rule.path` is a
place in the schema. A third field, `issue.schemaPaths`, says how the validation
reached that rule — see [validator-schema-paths.md](validator-schema-paths.md).

Skipped rules are listed in `result.notChecked`, grouped by address with a count:

```json
[
  { "rule": "constraint", "schema": "http://hl7.org/fhir/StructureDefinition/Element", "key": "ele-1", "count": 4 },
  { "rule": "binding", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "path": "address.state", "count": 1 }
]
```

Invariants evaluated with a replaced expression are listed in `result.replaced`
the same way — `{ "rule": "constraint", "schema": "…/Reference", "key": "ref-1",
"count": 3 }` — so a result says which invariants were not evaluated as
published. Absent when there were none.

- An entry may carry a `reason`: a check the engines could not answer — a terminology
  server down, an engine that threw, a reference resolver that cannot tell — is listed
  as `{ "rule": "binding", …, "count": 1, "reason": "https://tx…: HTTP 500" }`. It is
  not a finding and does not change `valid`; it says what is not known and why.
- `notChecked` is absent when nothing was skipped for this resource. With the
  default configuration it is present for almost every FHIR resource, because
  `ele-1` is skipped on every element.
- `valid` does not account for it. `valid: true` speaks only for the rules that
  ran.
- The count means "times the rule was passed over" for the rules whose work is
  skipped, and "issues not reported" for the cheap ones (last row of the table
  in [`skip`](#skip)).
- One entry is there without any configuration: `{ rule: 'profile', key }`
  for a profile of a primitive type, which the validator does not apply. See
  DESIGN.md §5.3. The candidates of an element with several profiles on its type
  are listed the same way when the choice between them is skipped. The same entry, with the whole value as the key, stands for an
  `elementReference.profile` that names the root of a profile or goes through a
  choice: it is not followed (DESIGN.md §5.15). So does an entry of `profiles` that
  names such an element, and a profile of a resource put on a backbone element
  without naming the element it means (DESIGN.md §5.3).
- `{ rule: 'extension', key }` without any `skip`: where the extension may be used could
  not be judged — the FHIR version is not known, a context names an interface, a
  profile or a type that is not loaded, or an expression could not be evaluated for
  this element. Nothing is reported for it. DESIGN.md §5.18.
- `{ rule: 'required', schema, path }` without any `skip`: the profile requires a
  child its type does not have. The row is a mistake of the profile and is not
  applied (DESIGN.md §5.16).
- So is `{ rule: 'value-limit', schema, path }`: a `minValue[x]` /
  `maxValue[x]` is written there and could not be compared with the value — a
  year against a day of that year, a Quantity in a unit that cannot be
  converted, a limit counted from now that cannot be counted (`1.5 a`, a unit
  that is not a length of time). See DESIGN.md §5.11.
- So is `{ rule: 'slicing', schema, path, key: <slice name> }`: the validator
  cannot tell which items belong to the slice — it is discriminated by
  `exists`, by a required binding, or by nothing it can find — so the
  cardinality of the slice is not checked. The same entry stands for a slice
  told apart by the target of a reference (`item.resolve()`) when an item
  refers to a resource that is not part of what is validated: that item is not
  placed, and the minimum of the slice is not checked. See DESIGN.md §10.1.
- So is `{ rule: 'choice', schema, path: 'value[x]' }`: the profile has rows
  under a choice (`value[x].system`) that allows several types, so they do not
  say which type they are about and are not applied. See DESIGN.md §9.4.

## Errors in the configuration

A wrong configuration throws from `validate()` — it is never silently ignored.

Shape errors:

| Settings | Message |
|---|---|
| `{ "aspects": {} }` | `unknown setting "aspects"` |
| `{ "skip": [{ "rule": "bindings" }] }` | `skip[0].rule "bindings" is not a rule type (known: …)` |
| `{ "skip": [{ "rule": "binding", "element": "gender" }] }` | `skip[0] has an unknown field "element"` |
| `{ "skip": [{ "rule": "bundle", "schema": "…/Bundle" }] }` | `skip[0]: rule "bundle" has no address, remove "schema"` |
| `{ "severity": [{ "rule": "binding", "level": "off" }] }` | `severity[0].level must be one of error, warning, information` |
| `{ "replace": [{ "rule": "constraint", "key": "ref-1", "expression": "…" }] }` | `replace[0].schema is required: the schema the invariant is written in` |
| `{ "replace": [{ "rule": "binding", … }] }` | `replace[0].rule must be "constraint": only an invariant has an expression` |
| `{ "exampleExtensionUrls": [{ "contains": "example.org" }] }` | `exampleExtensionUrls[0] must have exactly one of url, prefix, host` |
| `{ "exampleExtensionUrls": [{ "host": "http://example.org" }] }` | `exampleExtensionUrls[0].host must be a host name ("example.org"), got "http://example.org"` |
| `{ "versions": ["…/us-core-patient"] }` | `versions[0] must be "url\|version", got "…/us-core-patient"` |
| `{ "versions": ["…/p\|1.0.0", "…/p\|2.0.0"] }` | `versions pins …/p to both 1.0.0 and 2.0.0` |

**An entry that names a `schema` is checked against that schema**: the schema
must resolve, the path must exist, and a rule of that type must be written
there. An entry that can select nothing is an error, so a typo in a path cannot
quietly leave a rule on.

| Entry | Message |
|---|---|
| `binding`, schema `…/us-core-pacient` | `schema not found: …/us-core-pacient` |
| `binding`, schema `us-core-patient`, path `adress.state` | `schema USCorePatientProfile has no element "adress"` |
| `binding`, schema `Patient`, path `name.use` | `schema Patient has no element "name.use": "name" is of type HumanName, so its rules are written in schema http://hl7.org/fhir/StructureDefinition/HumanName, path "use"` |
| `pattern`, schema `us-core-pulse-oximetry`, path `component:Flow.code` | `element "component" of schema USCorePulseOximetryProfile has no slice "Flow"` |
| `binding`, schema `us-core-pulse-oximetry`, path `component:FlowRate.code` | `no binding at "component:FlowRate.code" in schema USCorePulseOximetryProfile` |
| `constraint`, schema `us-core-patient`, key `dom-6` | `schema USCorePatientProfile has no constraint "dom-6"` |

An entry **without** `schema` cannot be checked — there is nothing to check it
against — and is accepted as written.

## `metaProfiles`

```json
{ "metaProfiles": false }
```

Profiles the data claims in `meta.profile` are not applied. This is a choice of
input schemas, not a rule, so it is a setting of its own and not part of `skip`.
Each profile left out is listed in `notChecked` as
`{ "rule": "profile", "key": "<canonical>" }`.

## Unknown extensions: a warning or an error

An extension whose definition is not found is `fs1101`. Its content cannot be checked,
and by default that is a **warning**: a missing part of the schemas, not a fault of the
data. A system that must know every extension it receives turns it into an error:

```json
{
  "errorOnUnknownExtension": true,
  "allowedExtensionDomains": ["https://fhir.nhs.uk/"],
  "allowExampleExtensions": true
}
```

| Setting | Default | Effect |
|---|---|---|
| `errorOnUnknownExtension` | `false` | `true`: `fs1101` is an error |
| `allowedExtensionDomains` | `[]` | url prefixes under which an unknown extension stays a warning; `"any"` — every url |
| `allowExampleExtensions` | `false` | `true`: the urls of `exampleExtensionUrls` stay warnings |
| `extensionsWithoutDefinition` | Java's list | urls that stay warnings whatever the flag; `{ url }`, `{ prefix }`, `{ host }` |
| `exampleExtensionUrls` | the hosts `example.org`, `acme.com` | what `allowExampleExtensions` lets through |
| `crossVersionExtensions` | `http://hl7.org/fhir/<version>/StructureDefinition/extension-` for 1.0 … 6.0 | context and required-binding findings are warnings |
| `crossVersionPackage` | `hl7.fhir.xver-extensions#0.1.0` | the tables for fcm `createXverResolver` |

By default these stay warnings, as in the Java validator: the host `nema.org` (DICOM),
`http://hl7.org/fhir/tools/StructureDefinition/…`,
`http://hl7.org/fhir/StructureDefinition/structuredefinition-expression` and the ten urls
Java knows without a definition (`instance-name`, `instance-description`, …) — the list
`extensionsWithoutDefinition` of `DEFAULT_CONFIG`; the hosts `example.org` / `acme.com` are
the list `exampleExtensionUrls`. A host is the server of the url, with the names under it
(`dicom.nema.org`), not a piece of text anywhere in it: Java looks for the text
(`url.contains("example.org")`), so `http://notexample.org/…` is let through there and not
here. Either list is replaced by a setting of the same name
(`extensionsWithoutDefinition: []` lets nothing through). An extension of HL7 itself is
not let through by its address: load the extensions package
(`defaultPackages`, see [Default configuration](#default-configuration)).

`fs1101` is rule `extension`, addressed by the url of the extension, so `severity` and
`skip` still work per extension and win over the flag:

```json
{
  "errorOnUnknownExtension": true,
  "severity": [{ "rule": "extension", "key": "http://acme.org/ext/legacy", "level": "information" }],
  "skip": [{ "rule": "extension", "key": "http://acme.org/ext/internal" }]
}
```

| Data | Default | `errorOnUnknownExtension: true` |
|---|---|---|
| `extension: [{ url: "http://other.org/x" }]` | `fs1101` warning | `fs1101` **error** |
| `url: "https://fhir.nhs.uk/x"`, domain allowed | warning | warning |
| `url: "http://example.org/x"` | warning | **error**; warning with `allowExampleExtensions` |
| `url: "http://nema.org/x"` | warning | warning |
| the definition is loaded | — | — (validated against it) |

The Java validator: `fs1101` with the flag is its "The extension … could not be found
so is not allowed here"; `allowedExtensionDomains` is its `-extension <domain>` (or
`any`), `allowExampleExtensions` its `-allow-example-urls`. Checked by running it
7.0.10.

A **modifier** extension is a separate matter: not knowing what a `modifierExtension`
means is not about its definition being loaded. `errorOnUnknownModifierExtension: true`
with `understoodModifierExtensions: [url, …]` reports every modifier extension not in
the list as `fs1102`.

Tests: [`test/cases/validator/unknown-extension.yaml`](../test/cases/validator/unknown-extension.yaml),
[`test/cases/validator/modifier-extension.yaml`](../test/cases/validator/modifier-extension.yaml).
DESIGN.md §5.18.

## `versions`

```json
{ "versions": ["http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|6.1.0"] }
```

The version manifest: which version a reference **without** a version means. A
reference that states its own version keeps it. A pinned version that is not
loaded is `fs701`, as for a version written in the reference. This is a choice
of schemas, not a rule, so it is a setting of its own. `versionsFromParameters`
reads the list out of a FHIR `Parameters` manifest.
See [canonical-versions.md](canonical-versions.md#the-manifest-settingsversions).

## `replace`: another expression for an invariant

```ts
settings: {
  replace: [
    ...DEFAULT_CONFIG.replace,
    {
      rule: 'constraint',
      schema: 'http://example.org/StructureDefinition/my-profile|1.2.0',
      key: 'my-1',
      expression: 'code.exists() implies value.exists()',
    },
  ],
}
```

An entry names **one invariant** by where it is written and gives the
expression to evaluate instead of the published one.

| Field | Meaning |
|---|---|
| `rule` | always `'constraint'` |
| `schema` | the schema the invariant is written in: `url` for any version of it, `url\|version` for one version, `url\|` for the schema that states **no** version (the core definitions of STU3). A list names several |
| `key` | the key of the invariant |
| `path` | optional: the place inside the schema, for an invariant on a nested element (`entry`) |
| `published` | optional: the text the invariant is published with (a list: any of them). The entry is used only where the invariant reads exactly that text |
| `expression` | the FHIRPath to evaluate |

- **The version matters**: `Reference` has one url in R4 and R5 and two texts
  of `ref-1`. `…/Reference|4.0.1` replaces the R4 text and leaves R5 alone. An
  entry for a version wins over one without a version.
- The schema is the one the invariant is **written in** — the same as
  `issue.rule.schema` — not a profile that inherits it.
- **A schema that is not loaded leaves the entry without effect**, and that is
  not an error: the default entries cover several FHIR versions, of which a
  registry holds one. A schema that is used is checked — answered by `resolve`
  or given to `validate()` as an argument: the invariant has to be written there
  (`schema Thing has no constraint "thing-9"`). Nothing is asked of `resolve` for
  the address of a replacement, not even the type on its path for the hint of
  the message.
- **`url|` — an empty version — is the schema that states no version.** The
  core definitions of STU3 have none, so `…/Reference|` is the `Reference` of
  STU3 and nothing else. It is a weak address — a schema written by hand often
  states no version either — so it is not checked against what is loaded: where
  the invariant is not written the entry has no effect. It wins over an entry
  for `url`.
- **`published` names a text, not a place.** With it the entry is for the invariant that
  reads exactly this text — character for character, spaces included — in whatever version
  of the schema: a version with another text is evaluated as published. Such an entry is
  not checked against the schemas that are loaded — a version where the invariant is
  corrected, or absent, is not a mistake of the settings. Use it for a text several
  versions repeat (prereleases, the releases of an implementation guide) instead of listing
  them; name a version (`url|version`) when you mean one package. An entry for the version
  wins over one for any version, then one that names the text over one for any text.
- One invariant replaced twice with different expressions throws; two entries for the same
  invariant with different `published` texts are two entries.
- The severity and the message of the invariant stay. `skip` wins: a skipped
  invariant is not evaluated at all.
- A caller's list replaces the default one; spread `DEFAULT_CONFIG.replace` to
  keep it.
- `result.replaced` lists what was evaluated this way.

## Recipes

Skip one invariant, wherever it is declared:

```json
{ "rule": "constraint", "key": "dom-6" }
```

Skip one invariant of one schema:

```json
{ "rule": "constraint", "schema": "http://hl7.org/fhir/StructureDefinition/DomainResource", "key": "dom-6" }
```

Skip every binding written in a profile:

```json
{ "rule": "binding", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient" }
```

Skip one nested binding:

```json
{ "rule": "binding", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "path": "address.state" }
```

Stop checking a field against its value set in any schema:

```json
{ "rule": "binding", "path": "gender" }
```

Skip a rule inside a slice:

```json
{ "rule": "pattern", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-pulse-oximetry", "path": "component:FlowRate.code" }
```

Drop one required element of a profile:

```json
{ "rule": "required", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "path": "identifier" }
```

No terminology, no references, no Bundle pass:

```json
{ "skip": [{ "rule": "constraint", "key": ["ele-1", "txt-1", "txt-2"] }, { "rule": "binding" }, { "rule": "reference" }, { "rule": "bundle" }] }
```

Unknown elements as warnings; one invariant as a warning:

```json
{
  "severity": [
    { "rule": "unknown-element", "level": "warning" },
    { "rule": "constraint", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "key": "us-core-6", "level": "warning" }
  ]
}
```

All bindings informational, except one that stays an error (the more specific
entry wins):

```json
{
  "severity": [
    { "rule": "binding", "level": "information" },
    { "rule": "binding", "schema": "http://hl7.org/fhir/StructureDefinition/Patient", "path": "gender", "level": "error" }
  ]
}
```

A full example. On a `us-core-patient` with six problems this turns 10 issues
and 5 terminology calls into 5 issues and 2 calls (see the "real schemas" tests):

```json
{
  "skip": [
    { "rule": "constraint", "key": ["ele-1", "txt-1", "txt-2"] },
    { "rule": "constraint", "schema": "http://hl7.org/fhir/StructureDefinition/DomainResource", "key": "dom-6" },
    { "rule": "binding", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient" },
    { "rule": "binding", "schema": "http://hl7.org/fhir/StructureDefinition/Patient", "path": "maritalStatus" },
    { "rule": "reference" }
  ],
  "severity": [
    { "rule": "constraint", "schema": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient", "key": "us-core-6", "level": "warning" },
    { "rule": "unknown-element", "level": "warning" }
  ]
}
```

## Limits

What this configuration cannot express:

- **A place in the data.** "Only inside a Bundle", "only under `contact`". The
  address is a place in a schema; that is what makes a lookup a single table
  hit and lets an entry be checked against the schema.
- **"Everything that came through profile X".** An address names where a rule is
  written, not the profile that brought it in. So a binding written in
  `HumanName` cannot be skipped for `Patient.name` only.
- **One code of a type.** The type is the smallest unit: `fs502` cannot be
  skipped apart from the other `binding` codes.
- **Loading the FHIRPath engine.** Skipping every `constraint` stops all
  evaluation, but the engine is still created. Pass `{ fhirpath: false }` in
  `ValidateOptions` to not load it at all.

Known gaps in what is reported:

- **`dom-3` is checked by a named check**, not evaluated — the entry of
  `DEFAULT_CONFIG.codeChecks`: a contained resource that nobody
  refers to and that does not refer to its container is `fs601`, key `dom-3`, at
  `contained.N`. `skip` and `severity` address it as the invariant of
  `DomainResource`; `codeChecks: []` or `replace` with an expression of your own brings
  the evaluation back (at the root). What counts as a reference, and where the Java
  validator differs: DESIGN.md §5.12. `test/unit/contained-references.test.ts`.

- **`ext-1` is evaluated on every extension** (one FHIRPath call each): an
  extension with neither a value nor nested extensions, or with both, is
  `fs601`. A value given only as `_valueString: { … }` is a value. Compared with
  the Java validator on sixteen shapes (a modifier extension, an extension of a
  primitive, of a datatype, in a contained resource, a part of a complex
  extension): the same answer in all. With the definition of the extension
  loaded the shape is reported as well (`fs301` / `fs207`), so such an
  extension gets two errors. `test/unit/extension-in-invariants.test.ts`.

- `notChecked` lists what the configuration skipped, and what the validator
  cannot check: the profiles of a type that were not applied, a slice it cannot
  tell apart, a limit it cannot compare, a rule written under the `value` of a
  primitive element (`item.required.value.extension:requiredExpression`), a
  profile named for one of several types of a resource slot
  (`parameter.resourcePractitioner`, DESIGN.md §9.5). A
  binding or a reference no engine was given for is not there: it is in
  `deferred` ([deferred-checks.md](deferred-checks.md)).
- A `_field` payload is checked against the definition of `Element` the context
  resolves (in the package of the schema asking). Without one the rules the profile
  writes on `id` / `extension` of the element are still checked (a required extension,
  slices, `fs701` when `Extension` is missing); what only `Element` describes is not,
  and `notChecked` says so: rule `primitive-extension`, with the reason.
- `resolve()` in an invariant finds a contained resource and an entry of the same
  Bundle. Any other target takes `createContext({ resolveReference })`; without it
  the invariant is decided as if the reference pointed to nothing
  (us-core `provenance-1` passes whatever `agent.who` is).
- An issue names the rule it broke, not the route to it. For that, see
  `issue.schemaPaths` — [validator-schema-paths.md](validator-schema-paths.md).
