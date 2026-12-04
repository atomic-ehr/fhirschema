# reason-healthcare/rh — import registry

Source: [github.com/reason-healthcare/rh](https://github.com/reason-healthcare/rh),
`crates/rh-validator/tests/*.rs` at commit
`974a5b159a979967d7013e3e71a1a8be646d4bbc` (2026-11-25). License: MIT OR Apache-2.0.

24 Rust test files, **234 tests**. Resources are inline (`json!`), profiles are
snapshot StructureDefinitions (or the US Core 6.1.0 / R4 core packages from
`~/.fhir`), and assertions match on message substrings. Ours are FHIRSchema
overlays and `fsNNN` codes, so a port carries the **scenario** — the data,
the constraint, valid or not and where — not the text. US Core cases run
against our `hl7.fhir.us.core` fixture (5.0.1), not 6.1.0.

Many rh tests filter known rh defects out before asserting (`ext-1`,
`us-core-6`, `dom-6`, "Cardinality violation at 'Patient.extension'"). A port
does not copy those filters: the expectation is what the profile says.

**Legend**: ✅ ported, passing · ⏸ ported with `skip: true` — the validator
answers differently, see `_skipReason` · 🟰 already covered by an existing
case (named in "where") · ➖ same check as another rh test that is ported ·
⛔ N/A

Ported cases are named `rh/<file>::<test>: …` in the YAML.

## Roll-up

30 YAML cases from 29 rh tests (21 passing, 9 `skip: true`):
28 validator cases + 2 translator cases.

| file | tests | ✅ | ⏸ | 🟰 | ➖ | ⛔ |
|---|---:|---:|---:|---:|---:|---:|
| `binding_extraction_test` | 4 | 0 | 0 | 0 | 0 | 4 |
| `binding_validation_test` | 10 | 0 | 0 | 2 | 0 | 8 |
| `conformance_quick_wins_test` | 72 | 5 | 4 | 17 | 2 | 44 |
| `contained_test` | 1 | 0 | 0 | 1 | 0 | 0 |
| `context_handling_test` | 7 | 0 | 0 | 5 | 0 | 2 |
| `enhanced_cardinality_test` | 5 | 1 | 0 | 3 | 1 | 0 |
| `ext1_fix_test` | 1 | 0 | 0 | 0 | 0 | 1 |
| `extension_test` | 13 | 3 | 1 | 8 | 0 | 1 |
| `fhir_test_cases_test` | 2 | 0 | 0 | 0 | 0 | 2 |
| `fhirpath_host` | 6 | 1 | 0 | 0 | 0 | 5 |
| `integration_test` | 12 | 0 | 1 | 1 | 1 | 9 |
| `invariant_extraction_test` | 6 | 0 | 0 | 0 | 0 | 6 |
| `invariant_scoping_test` | 8 | 1 | 1 | 1 | 2 | 3 |
| `invariant_validation_comprehensive_test` | 7 | 1 | 0 | 5 | 0 | 1 |
| `mr_covid_m_test` | 1 | 0 | 0 | 0 | 0 | 1 |
| `operation_outcome_test` | 10 | 0 | 0 | 0 | 0 | 10 |
| `path_resolution_test` | 8 | 1 | 0 | 7 | 0 | 0 |
| `profile_discovery_test` | 9 | 2 | 0 | 2 | 2 | 3 |
| `rule_compilation_test` | 6 | 0 | 0 | 0 | 0 | 6 |
| `slicing_test` | 14 | 4 | 1 | 6 | 2 | 1 |
| `terminology_tx_test` | 1 | 0 | 0 | 0 | 0 | 1 |
| `type_validation_test` | 9 | 0 | 0 | 9 | 0 | 0 |
| `validation_test` | 13 | 1 | 1 | 7 | 3 | 1 |
| `valueset_test` | 9 | 0 | 0 | 0 | 0 | 9 |
| **all** | **234** | **20** | **9** | **74** | **13** | **118** |

## Findings (the ⏸ rows)

- `extension_test::test_multiple_extensions` → `us-core.yaml`: FINDING: three different US Core extensions on one Patient are valid (each slice is 0..1), but we emit fs302 at [extension] (expected 1, got 3). The us-core-patient fixture carries `max: 1` and `url: …us-core-race` on the `extension` element itself (the first slice's cardinality is hoisted onto the whole array), so any Patient with more than one extension fails. The rh test itself filters out "Cardinality violation at 'Patient.extension'" before asserting, so rh does not check this point either (rh was not run).
- `invariant_scoping_test::test_multiple_extension_instances` → `constraints.yaml`: FINDING: an Extension with only `url` (no value[x], no nested extension) violates ext-1 (the rh test asserts it). ext-1 is in DROPPED_CONSTRAINTS and there is no structural replacement for an extension whose URL has no definition, so we return no error (only fs1101 warnings).
- `conformance_quick_wins_test::questionnaire_answer_valueset_satisfies_contained_dom3` → `constraints.yaml`: FINDING: we emit fs601 dom-3 at [] although the contained ValueSet is referenced. The R4 dom-3 expression uses `.as(canonical)`, which needs a FHIR model; the runner calls fhirpath.js without one, the engine throws, and the validator reports a throwing invariant as violated — so dom-3 fires for every resource with `contained` (same root cause as fhir-tests/hakan-se-2, which covers the Reference "#id" form).
- `conformance_quick_wins_test::questionnaire_multiple_enable_when_requires_enable_behavior` → `constraints.yaml`: FINDING: rh and the Java validator (fhir-test-cases questionnaire-enableWhen-dw) report que-12 for two enableWhen. The expression published in R4 4.0.1 is `enableWhen.count() > 2 implies enableBehavior.exists()` (off by one against its own text "more than one"); we evaluate it as published and return no error.
- `conformance_quick_wins_test::document_bundle_duplicate_fullurl_is_reported` → `constraints.yaml`: FINDING: all five expected issues are emitted, plus a sixth that is wrong: fs601 bdl-12 ("A message must have a MessageHeader as the first resource") on a document Bundle. bdl-12 and bdl-11 use `.is(<Type>)`, which throws in fhirpath.js without a FHIR model, and a throwing invariant is reported as violated — so both fire for every Bundle, whatever its type.
- `conformance_quick_wins_test::reference_target_profile_rejects_wrong_reference_type` → `references.yaml`: FINDING: a profile cannot narrow Reference targets. `refers` is collected as the UNION over all overlays, so the base DocumentReference.subject list (Patient|Practitioner|Group|Device) keeps Device allowed and no fs1001 is emitted — only fs301 for content. Second problem on the same path: a `refers` entry that is a profile URL is compared by its last path segment ("patient-target"), not by the type the profile constrains.
- `slicing_test::test_versioned_profile_url_resolves_unversioned_registered_profile` → `strict-mode.yaml`: FINDING: `meta.profile` = "<url>|1.0.0" is looked up verbatim, the registered profile "<url>" is not found, and (non-strict) the profile is silently not applied — we return valid. Without the "|1.0.0" suffix the same data gives fs301 at [subject]; with options.strict we emit fs701 instead of applying the profile.
- `validation_test::test_validate_with_profile_not_found` → `strict-mode.yaml`: FINDING (by-design divergence): rh — like the Java validator ("Profile reference … has not been checked because it could not be found") — reports a warning for an unresolvable profile. We are silent in non-strict mode (no issue at all) and emit fs701 as an ERROR with options.strict; there is no warning level. See DESIGN §5.1.
- `integration_test::test_basic_validation_missing_resource_type` → `strict-mode.yaml`: FINDING: rh rejects a resource that has no resourceType. With no input schema and no resourceType we have nothing to validate against and return valid with zero issues — even with options.strict (strict only reports a resourceType that is present but unknown). A non-object root with no schema behaves the same (rh/integration_test::test_basic_validation_not_json_object).

Not asserted anywhere, seen while porting: when `meta.profile` names the
canonical of the resource's own type (`StructureDefinition/Patient`), root
invariants are evaluated and reported twice.

## Per test

| file | test | status | where | note |
|---|---|---|---|---|
| `binding_extraction_test` | test_binding_rule_extraction_us_core_patient (L3) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `binding_extraction_test` | test_binding_rule_extraction_from_base_patient (L60) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `binding_extraction_test` | test_binding_strengths (L101) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `binding_extraction_test` | test_binding_rule_structure (L152) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `binding_validation_test` | test_required_binding_valid_code (L4) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `binding_validation_test` | test_required_binding_invalid_code (L48) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `binding_validation_test` | test_extensible_binding_generates_warning (L80) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `binding_validation_test` | test_preferred_binding_skipped (L106) | 🟰 | `terminology.yaml` | preferred binding miss is not an error (fs502 information) |
| `binding_validation_test` | test_extract_code_from_string (L133) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `binding_validation_test` | test_extract_code_from_coding (L160) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `binding_validation_test` | test_extract_codes_from_codeable_concept (L191) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `binding_validation_test` | test_system_only_valueset_with_complete_codesystem_reports_invalid_code (L230) | 🟰 | `terminology.yaml` | required binding rejects a code (fs501) — ours uses a stub evaluator; rh loads the R4 ValueSets |
| `binding_validation_test` | test_intensional_valueset_with_ts_reports_invalid_code (L267) | ⛔ | — | mock terminology server; the check itself is in `terminology-tx.yaml` |
| `binding_validation_test` | test_missing_valueset_handled_gracefully (L305) | ⛔ | — | test has no assertion (prints only); needs ValueSet/CodeSystem content or a terminology server |
| `conformance_quick_wins_test` | security_checks_disabled_reports_information (L6) | ⛔ | — | security checks |
| `conformance_quick_wins_test` | security_checks_enabled_reports_error (L24) | ⛔ | — | security checks |
| `conformance_quick_wins_test` | narrative_rejects_invalid_named_xhtml_entity (L48) | ⛔ | — | needs an XHTML parser |
| `conformance_quick_wins_test` | r4_rejects_fhir_comments_property (L75) | 🟰 | `fhir-tests-r4-bad.yaml` | same check as `fhir-tests/comments-4` (existing ⏸: fhir_comments is tolerated by us) |
| `conformance_quick_wins_test` | document_bundle_duplicate_fullurl_is_reported (L95) | ⏸ | `constraints.yaml` | FINDING: all five expected issues are emitted, plus a sixth that is wrong: fs601 bdl-12 ("A message must have a MessageHeader as the first resource") on a document Bundle. bdl-12 and bdl-11 use `.is(<Type>)`, which throws in fhirpath.js without a FHIR model, and a throwing invariant is reported as violated — so both fire for every Bundle, whatever its type. |
| `conformance_quick_wins_test` | document_bundle_versioned_reference_allows_duplicate_identity (L128) | 🟰 | `bundle-integrity.yaml` | two entries with identical fullUrl and identity → no duplicate error |
| `conformance_quick_wins_test` | bundle_signature_accepts_who_uri (L174) | ⛔ | — | signature checks |
| `conformance_quick_wins_test` | searchset_signature_payload_is_not_fatal (L210) | ⛔ | — | signature checks |
| `conformance_quick_wins_test` | valueset_system_extension_satisfies_contained_dom3 (L249) | ➖ | `constraints.yaml` | same check as `questionnaire_answer_valueset_satisfies_contained_dom3` (dom-3 satisfied through a canonical "#id"); same finding |
| `conformance_quick_wins_test` | questionnaire_response_questionnaire_satisfies_contained_dom3 (L294) | ➖ | `constraints.yaml` | same check as `questionnaire_answer_valueset_satisfies_contained_dom3` (dom-3 satisfied through a canonical "#id"); same finding |
| `conformance_quick_wins_test` | questionnaire_answer_valueset_satisfies_contained_dom3 (L316) | ⏸ | `constraints.yaml` | FINDING: we emit fs601 dom-3 at [] although the contained ValueSet is referenced. The R4 dom-3 expression uses `.as(canonical)`, which needs a FHIR model; the runner calls fhirpath.js without one, the engine throws, and the validator reports a throwing invariant as violated — so dom-3 fires for every resource with `contained` (same root cause as fhir-tests/hakan-se-2, which covers the Reference "#id" form). |
| `conformance_quick_wins_test` | bundle_fullurl_accepts_uin_uuid_scheme (L344) | 🟰 | `fhir-tests-r4-good.yaml` | same check as `fhir-tests/ref-policy-default-r4` (existing ⏸): rh/Java accept fullUrl `uin:uuid:…`, we emit fs1003 |
| `conformance_quick_wins_test` | bundle_duplicate_resource_identity_is_reported (L370) | 🟰 | `bundle-integrity.yaml` | same Type/id under two fullUrls → fs1201 ×2 |
| `conformance_quick_wins_test` | bundle_entry_immunization_rejects_invalid_status (L403) | ⛔ | — | needs ValueSet/CodeSystem content or a terminology server |
| `conformance_quick_wins_test` | bundle_entry_immunization_rejects_unsupported_cvx_code (L440) | ⛔ | — | needs ValueSet/CodeSystem content or a terminology server |
| `conformance_quick_wins_test` | transaction_bundle_relative_reference_requires_entry_fullurl (L478) | ⛔ | — | Bundle reference-resolution rule, no fsNNN code |
| `conformance_quick_wins_test` | narrative_href_fragment_must_resolve_within_div (L514) | ⛔ | — | needs an XHTML parser |
| `conformance_quick_wins_test` | narrative_href_fragment_accepts_local_anchor (L539) | ⛔ | — | needs an XHTML parser |
| `conformance_quick_wins_test` | contained_resource_id_rejects_invalid_characters (L563) | 🟰 | `fhir-tests-r4-bad.yaml` | same data as `fhir-tests/resource-invalid-id-3` (existing ⏸: R4 Resource.id typing gap) |
| `conformance_quick_wins_test` | contained_resource_id_length_remains_lenient (L591) | ⛔ | — | rh-specific leniency (65-char contained id accepted); contradicts the Java outcome imported as `fhir-tests/contained-resource-bad-id` |
| `conformance_quick_wins_test` | ucum_skip_note_present_without_terminology_service (L618) | ⛔ | — | UCUM |
| `conformance_quick_wins_test` | ucum_skip_note_not_present_with_terminology_service (L644) | ⛔ | — | UCUM |
| `conformance_quick_wins_test` | registered_codesystem_validates_coding_property_codes (L672) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | registered_codesystem_validates_valueset_coding_filter_values (L719) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | valueset_compose_concepts_validate_against_supported_terminology (L779) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | valueset_compose_concepts_accept_known_supported_terminology_code (L812) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | period_invariant_rejects_mixed_precision_start_end (L844) | 🟰 | `fhir-tests-fhirpath-r4.yaml` | same data as `fhir-tests/encounter-period` (⏸: per-1 passes in our engine) |
| `conformance_quick_wins_test` | period_invariant_accepts_ordered_same_precision_start_end (L875) | ✅ | `constraints.yaml` | Period with start < end at the same precision → per-1 satisfied |
| `conformance_quick_wins_test` | humanname_mothers_family_extension_rejects_name_level_usage (L901) | ⛔ | — | extension context rule — not implemented, no fsNNN code |
| `conformance_quick_wins_test` | humanname_mothers_family_extension_allows_family_usage (L931) | ⛔ | — | extension context rule — not implemented, no fsNNN code |
| `conformance_quick_wins_test` | known_missing_core_extension_definition_is_allowed (L962) | 🟰 | `modifier-extension.yaml` | extension with an unknown URL is not an error (fs1101 warning only) |
| `conformance_quick_wins_test` | questionnaire_multiple_enable_when_requires_enable_behavior (L997) | ⏸ | `constraints.yaml` | FINDING: rh and the Java validator (fhir-test-cases questionnaire-enableWhen-dw) report que-12 for two enableWhen. The expression published in R4 4.0.1 is `enableWhen.count() > 2 implies enableBehavior.exists()` (off by one against its own text "more than one"); we evaluate it as published and return no error. |
| `conformance_quick_wins_test` | questionnaire_multiple_enable_when_accepts_enable_behavior (L1042) | ✅ | `constraints.yaml` | two enableWhen with enableBehavior → valid |
| `conformance_quick_wins_test` | questionnaire_response_allows_questionnaire_without_status_for_answer_validation (L1087) | ⛔ | — | QuestionnaireResponse answer validation |
| `conformance_quick_wins_test` | questionnaire_response_validates_unit_value_set_extension (L1147) | ⛔ | — | QuestionnaireResponse answer validation |
| `conformance_quick_wins_test` | questionnaire_response_validates_answer_valueset_display_with_terminology (L1200) | ⛔ | — | QuestionnaireResponse answer validation |
| `conformance_quick_wins_test` | valueset_coding_filter_requires_system_hash_code_format (L1249) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | valueset_filter_code_is_allowed_when_defined_by_codesystem_filter (L1296) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | coding_filter_accepts_system_pipe_code_pattern (L1344) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | codesystem_supplement_requires_supplement_content (L1389) | ⛔ | — | CodeSystem authoring rule, no fsNNN code |
| `conformance_quick_wins_test` | valueset_parameter_expression_references_declared_parameters (L1414) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | valueset_parameter_expression_requires_fhirpath_language (L1474) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | valueset_rejects_invalid_known_filter_values (L1524) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | conceptmap_source_code_must_be_in_source_valueset_when_resolved (L1580) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | complete_registered_codesystem_rejects_unknown_code (L1638) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | structure_definition_pattern_rule_rejects_missing_required_coding (L1673) | 🟰 | `patterns.yaml` | "pattern requires the specific coding to be present" (same LOINC 85354-9 pattern) → fs205 |
| `conformance_quick_wins_test` | us_core_ethnicity_detailed_rejects_codes_outside_required_valueset (L1734) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | expression_datatype_requires_language_and_expression_or_reference (L1762) | ✅ | `constraints.yaml` | Expression with only a description → language required + exp-1, both under Measure.group.population.criteria |
| `conformance_quick_wins_test` | measure_population_requires_criteria_per_population (L1795) | 🟰 | `structure.yaml`, `real-resources.yaml` | required nested element missing → fs301 (rh uses a Measure) |
| `conformance_quick_wins_test` | coding_system_must_be_absolute_codesystem_uri (L1833) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `conformance_quick_wins_test` | cohort_measure_report_must_not_have_group_measure_score (L1871) | ⛔ | — | Measure/MeasureReport semantic rules |
| `conformance_quick_wins_test` | measure_report_stratifier_must_have_matching_measure_code (L1913) | ⛔ | — | Measure/MeasureReport semantic rules |
| `conformance_quick_wins_test` | hl7_published_codesystem_does_not_require_workgroup_without_publication_mode (L1968) | ⛔ | — | HL7 publication rules |
| `conformance_quick_wins_test` | hl7_published_codesystem_accepts_workgroup_extension (L1990) | ⛔ | — | HL7 publication rules |
| `conformance_quick_wins_test` | search_parameter_derived_from_checks_type_and_base (L2018) | ⛔ | — | SearchParameter / CapabilityStatement authoring rules |
| `conformance_quick_wins_test` | composite_search_parameter_requires_two_components (L2048) | ⛔ | — | SearchParameter / CapabilityStatement authoring rules |
| `conformance_quick_wins_test` | capability_statement_search_param_definition_type_must_match (L2072) | ⛔ | — | SearchParameter / CapabilityStatement authoring rules |
| `conformance_quick_wins_test` | dynamic_differential_profile_enforces_max_cardinality (L2107) | 🟰 | `excluded.yaml`, `translator/excluded.yaml` | profile max=0 → `excluded` → fs207 |
| `conformance_quick_wins_test` | dynamic_differential_profile_enforces_min_cardinality (L2147) | 🟰 | `inheritance.yaml`, `real-resources.yaml` | profile raises min → fs301 / fs303 |
| `conformance_quick_wins_test` | unknown_hl7_ig_extension_definition_is_rejected (L2184) | 🟰 | `fhir-tests-r4-bad.yaml` | same divergence as `fhir-tests/pat-dob-ext` (existing ⏸): unknown extension is an error for rh/Java, fs1101 warning for us |
| `conformance_quick_wins_test` | structure_definition_choice_path_must_use_base_choice_path (L2212) | ⛔ | — | StructureDefinition authoring / snapshot checks |
| `conformance_quick_wins_test` | structure_definition_derived_profile_cannot_change_base_fixed_value (L2242) | ⛔ | — | StructureDefinition authoring / snapshot checks |
| `conformance_quick_wins_test` | reference_target_profile_rejects_wrong_reference_type (L2286) | ⏸ | `references.yaml` | FINDING: a profile cannot narrow Reference targets. `refers` is collected as the UNION over all overlays, so the base DocumentReference.subject list (Patient\|Practitioner\|Group\|Device) keeps Device allowed and no fs1001 is emitted — only fs301 for content. Second problem on the same path: a `refers` entry that is a profile URL is compared by its last path segment ("patient-target"), not by the type the profile constrains. |
| `conformance_quick_wins_test` | reference_target_profile_resource_allows_any_resource_type (L2347) | ✅ | `references.yaml` | target profile is a profile on Resource → any reference type is accepted |
| `conformance_quick_wins_test` | base_profile_rejects_unknown_resource_property (L2405) | 🟰 | `fhir-tests-r4-bad.yaml` | same data as `fhir-tests/ai3` → fs201 |
| `conformance_quick_wins_test` | base_profile_rejects_invalid_concrete_choice_suffix (L2425) | 🟰 | `fhir-tests-misc.yaml`, `choice.yaml` | unknown value[x] spelling → fs201 (`group-choice-bad1`, `group-choice-bad2`) |
| `conformance_quick_wins_test` | base_profile_rejects_unknown_nested_backbone_property (L2454) | 🟰 | `structure.yaml`, `patient-name.yaml` | unknown nested key → fs201 |
| `conformance_quick_wins_test` | base_profile_rejects_unknown_deeply_nested_backbone_property (L2481) | ✅ | `recursive-schemas.yaml` | unknown property two levels down a contentReference recursion (PlanDefinition.action.action.relatedAction) → fs201 |
| `conformance_quick_wins_test` | base_profile_accepts_valid_nested_backbone_property (L2511) | 🟰 | `recursive-schemas.yaml` | valid nested backbone element |
| `conformance_quick_wins_test` | primitive_date_format_rejects_non_date_text (L2630) | 🟰 | `fhir-tests-r4-bad.yaml` | same data as `fhir-tests/ai4` → fs107 |
| `conformance_quick_wins_test` | no_html_in_markdown_rejects_embedded_tag_like_text (L2650) | ⛔ | — | `noHtmlInMarkdown` switch |
| `conformance_quick_wins_test` | terminology_rejects_unknown_code_in_supported_codesystem (L2682) | ⛔ | — | terminology: needs ValueSet/CodeSystem content or a terminology server / ValueSet-CodeSystem authoring rules |
| `contained_test` | test_contained_validation (L10) | 🟰 | `fhir-tests-r4-good.yaml` | same file as `fhir-tests/contained`; the rh test has no assertion |
| `context_handling_test` | test_resource_level_invariant_context (L21) | 🟰 | `constraints.yaml` | nested contained → dom-2 |
| `context_handling_test` | test_resource_level_invariant_with_resource_reference (L70) | 🟰 | `constraints.yaml` | unreferenced contained resource → dom-3 (rh test has no assertion). Side observation, not asserted anywhere: with meta.profile = the resource's own base canonical, root invariants are reported twice |
| `context_handling_test` | test_element_level_invariant_path_tracking (L114) | ⛔ | — | ext-1 is never evaluated by us (DROPPED_CONSTRAINTS), so it cannot over-fire; nothing to assert |
| `context_handling_test` | test_context_setup_for_valid_resource (L160) | 🟰 | `constraints.yaml` | valid Patient under FHIRPath → no errors |
| `context_handling_test` | test_invariant_path_information (L195) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `context_handling_test` | test_multiple_invariants_with_different_contexts (L256) | 🟰 | `fhir-tests-fhirpath-r4.yaml` | contained resource referenced as "#id" must not fail dom-3 — same check as `fhir-tests/hakan-se-2` (⏸: we emit a false dom-3) |
| `context_handling_test` | test_context_variables_accessibility (L305) | 🟰 | `fhir-tests-fhirpath-r4.yaml` | contained resource referenced as "#id" must not fail dom-3 — same check as `fhir-tests/hakan-se-2` (⏸: we emit a false dom-3) |
| `enhanced_cardinality_test` | test_per_item_cardinality_validation (L20) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `enhanced_cardinality_test` | test_missing_nested_required_field (L83) | ➖ | `us-core.yaml` | same check as `test_array_with_mixed_completeness` (identifier without system → fs301) |
| `enhanced_cardinality_test` | test_deeply_nested_paths (L134) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `enhanced_cardinality_test` | test_array_with_mixed_completeness (L198) | ✅ | `us-core.yaml` | two identifiers, only the second lacks system → fs301 on that item only |
| `enhanced_cardinality_test` | test_optional_nested_arrays (L249) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `ext1_fix_test` | test_ext1_not_over_applied (L5) | ⛔ | — | ext-1 is never evaluated by us (DROPPED_CONSTRAINTS), so it cannot over-fire; nothing to assert |
| `extension_test` | test_simple_extension_validation (L20) | ✅ | `us-core.yaml` | us-core-birthsex with valueCode → valid |
| `extension_test` | test_extension_url_mismatch (L75) | 🟰 | `modifier-extension.yaml` | unknown extension URL under a profile is not an error |
| `extension_test` | test_missing_extension_value (L136) | ✅ | `us-core.yaml` | us-core-birthsex with url only (no value[x]) → fs301 |
| `extension_test` | test_us_core_race_extension (L191) | 🟰 | `us-core.yaml` | us-core-race with ombCategory + text → valid |
| `extension_test` | test_us_core_ethnicity_extension (L259) | 🟰 | `us-core.yaml` | same shape as us-core-race (complex extension, ombCategory + text) |
| `extension_test` | test_multiple_extensions (L327) | ⏸ | `us-core.yaml` | FINDING: three different US Core extensions on one Patient are valid (each slice is 0..1), but we emit fs302 at [extension] (expected 1, got 3). The us-core-patient fixture carries `max: 1` and `url: …us-core-race` on the `extension` element itself (the first slice's cardinality is hoisted onto the whole array), so any Patient with more than one extension fails. The rh test itself filters out "Cardinality violation at 'Patient.extension'" before asserting, so rh does not check this point either (rh was not run). |
| `extension_test` | test_patient_without_extensions (L420) | 🟰 | `strict-mode.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `extension_test` | test_extension_missing_url (L469) | ✅ | `us-core.yaml` | extension without url → fs301 |
| `extension_test` | test_nested_extension_validation (L527) | ⛔ | — | rh expects us-core-race with only ombCategory to be valid; `text` is 1..1 in us-core-race, and the existing aidbox case (`us-core.yaml`, fs902) asserts the opposite. Not ported — rh expectation contradicts the profile |
| `extension_test` | test_extension_with_invalid_nested_structure (L591) | 🟰 | `structure.yaml`, `fhir-tests-r4-bad.yaml` | empty array (`extension: []`) → fs209 |
| `extension_test` | test_unknown_extension_generates_error (L647) | 🟰 | `fhir-tests-r4-bad.yaml` | same divergence as `fhir-tests/pat-dob-ext` (existing ⏸): unknown extension is an error for rh/Java, fs1101 warning for us |
| `extension_test` | test_unknown_extension_on_medication_request (L697) | 🟰 | `fhir-tests-r4-bad.yaml` | same divergence as `fhir-tests/pat-dob-ext` (existing ⏸): unknown extension is an error for rh/Java, fs1101 warning for us |
| `extension_test` | test_contained_resource_unknown_extension_generates_error (L757) | 🟰 | `fhir-tests-r4-bad.yaml` | same divergence as `fhir-tests/pat-dob-ext` (existing ⏸): unknown extension is an error for rh/Java, fs1101 warning for us; the path matches (contained[0].extension[0]) |
| `fhir_test_cases_test` | test_fhir_test_cases_setup (L5) | ⛔ | — | test-harness setup |
| `fhir_test_cases_test` | test_fhir_test_cases_disabled (L33) | ⛔ | — | test-harness setup |
| `fhirpath_host` | registered_profiles_and_value_sets_drive_fhirpath (L5) | ⛔ | — | rh FHIRPath host functions (conformsTo / memberOf) |
| `fhirpath_host` | invariants_receive_the_same_host_and_propagate_operational_failures (L38) | ⛔ | — | rh FHIRPath host functions (conformsTo / memberOf) |
| `fhirpath_host` | boolean_primitive_invariant_reports_false (L72) | ✅ | `constraints.yaml` | expression that evaluates to the boolean value false → fs601; (second iteration) boolean value true → satisfied |
| `fhirpath_host` | source_decimals_retain_precision_in_root_and_element_invariants (L93) | ⛔ | — | decimal precision (1.2300 vs 1.23) — we validate parsed JSON numbers, the lexical form is gone |
| `fhirpath_host` | slice_matches_the_source_path_when_names_repeat (L159) | ⛔ | — | FHIRPath `slice()` function |
| `fhirpath_host` | slice_matches_a_qualified_reslice (L224) | ⛔ | — | FHIRPath `slice()` function |
| `integration_test` | test_profile_registry_creation (L4) | ⛔ | — | rh API / helpers |
| `integration_test` | test_validator_creation (L10) | ⛔ | — | rh API / helpers |
| `integration_test` | test_basic_validation_missing_resource_type (L16) | ⏸ | `strict-mode.yaml` | FINDING: rh rejects a resource that has no resourceType. With no input schema and no resourceType we have nothing to validate against and return valid with zero issues — even with options.strict (strict only reports a resourceType that is present but unknown). A non-object root with no schema behaves the same (rh/integration_test::test_basic_validation_not_json_object). |
| `integration_test` | test_basic_validation_valid_structure (L29) | 🟰 | `real-resources.yaml` | minimal valid resource |
| `integration_test` | test_basic_validation_rejects_oversized_strings (L42) | ⛔ | — | 1 MB string limit — not implemented, input too large to inline |
| `integration_test` | test_basic_validation_not_json_object (L60) | ➖ | `strict-mode.yaml`, `structure.yaml` | with a schema: `structure.yaml` "scalar at root is rejected" (fs202). Without one we return valid — same finding as `test_basic_validation_missing_resource_type` |
| `integration_test` | test_profile_url_extraction (L71) | ⛔ | — | rh API / helpers |
| `integration_test` | test_profile_url_extraction_multiple (L90) | ⛔ | — | rh API / helpers |
| `integration_test` | test_profile_url_extraction_no_meta (L106) | ⛔ | — | rh API / helpers |
| `integration_test` | test_validation_result_helpers (L117) | ⛔ | — | rh API / helpers |
| `integration_test` | test_validation_issue_builder (L139) | ⛔ | — | rh API / helpers |
| `integration_test` | test_cache_stats (L151) | ⛔ | — | rh API / helpers |
| `invariant_extraction_test` | test_invariant_extraction_us_core_patient (L3) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_extraction_test` | test_invariant_structure_validation (L46) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_extraction_test` | test_invariant_severities (L93) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_extraction_test` | test_invariant_keys_unique (L141) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_extraction_test` | test_base_patient_invariants (L186) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_extraction_test` | test_fhirpath_expression_format (L228) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_scoping_test` | test_ext1_only_applies_to_extensions (L133) | ⛔ | — | ext-1 is never evaluated by us (DROPPED_CONSTRAINTS), so it cannot over-fire; nothing to assert |
| `invariant_scoping_test` | test_ext1_applies_to_extension_elements (L166) | ➖ | `constraints.yaml` | same check as `test_multiple_extension_instances` (extension with url only → ext-1); same finding |
| `invariant_scoping_test` | test_ext1_applies_to_valid_extension (L198) | ⛔ | — | ext-1 is never evaluated by us (DROPPED_CONSTRAINTS), so it cannot over-fire; nothing to assert |
| `invariant_scoping_test` | test_multiple_extension_instances (L231) | ⏸ | `constraints.yaml` | FINDING: an Extension with only `url` (no value[x], no nested extension) violates ext-1 (the rh test asserts it). ext-1 is in DROPPED_CONSTRAINTS and there is no structural replacement for an extension whose URL has no definition, so we return no error (only fs1101 warnings). |
| `invariant_scoping_test` | test_resource_level_invariant (L281) | ✅ | `constraints.yaml` | duplicate Questionnaire linkId → que-2 at the resource |
| `invariant_scoping_test` | test_element_level_invariant_on_nested_element (L352) | ➖ | `constraints.yaml` | same check as `test_multiple_extension_instances` (extension with url only → ext-1); same finding |
| `invariant_scoping_test` | test_contained_resource_validation (L395) | ⛔ | — | ext-1 is never evaluated by us (DROPPED_CONSTRAINTS), so it cannot over-fire; nothing to assert |
| `invariant_scoping_test` | test_no_false_positives_on_simple_patient (L431) | 🟰 | `constraints.yaml` | plain valid Patient under FHIRPath → no errors |
| `invariant_validation_comprehensive_test` | test_simple_invariant_dom_2 (L21) | 🟰 | `constraints.yaml` | nested contained → dom-2 |
| `invariant_validation_comprehensive_test` | test_complex_invariant_dom_3 (L62) | 🟰 | `fhir-tests-fhirpath-r4.yaml` | referenced contained resource — same check as `fhir-tests/hakan-se-2` (⏸) |
| `invariant_validation_comprehensive_test` | test_error_severity_invariant (L106) | ✅ | `constraints.yaml` | contained resource with meta.versionId → dom-4 (plus dom-3: it is not referenced, and org-1 on the contained Organization) |
| `invariant_validation_comprehensive_test` | test_warning_severity_invariant (L154) | 🟰 | `constraints.yaml` | warning-severity invariant is reported as a warning |
| `invariant_validation_comprehensive_test` | test_all_patient_invariants_execute (L196) | 🟰 | `constraints.yaml` | valid Patient under FHIRPath → no errors |
| `invariant_validation_comprehensive_test` | test_invariant_execution_statistics (L244) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `invariant_validation_comprehensive_test` | test_multiple_invariant_violations (L320) | 🟰 | `constraints.yaml` | dom-2 and dom-4 together — each is asserted separately |
| `mr_covid_m_test` | test_mr_covid_m_validation (L3) | ⛔ | — | Measure fixture from fhir-test-cases (terminology + CQL) |
| `operation_outcome_test` | test_operation_outcome_structure (L3) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_severity_mapping (L23) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_code_mapping (L45) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_with_path (L65) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_without_path (L84) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_multiple_issues (L98) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_json_serialization (L127) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_empty_issues (L149) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_camel_case (L158) | ⛔ | — | OperationOutcome serialization |
| `operation_outcome_test` | test_operation_outcome_all_issue_codes (L170) | ⛔ | — | OperationOutcome serialization |
| `path_resolution_test` | test_simple_path_resolution (L20) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `path_resolution_test` | test_nested_path_resolution (L74) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `path_resolution_test` | test_array_path_resolution (L129) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `path_resolution_test` | test_deeply_nested_array_path (L189) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `path_resolution_test` | test_missing_intermediate_path (L253) | 🟰 | `us-core.yaml` | asserts only "no crash, < 100 issues"; data is a valid us-core Patient |
| `path_resolution_test` | test_empty_arrays_in_path (L301) | 🟰 | `structure.yaml` | asserts only "no crash"; data has `coding: []` → fs209 |
| `path_resolution_test` | test_mixed_arrays_and_objects (L343) | ✅ | `us-core.yaml` | two identifiers (use/period), two names, address with two lines → valid |
| `path_resolution_test` | test_resource_type_prefix_handling (L425) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `profile_discovery_test` | test_auto_detect_from_meta_profile (L37) | 🟰 | `strict-mode.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `profile_discovery_test` | test_auto_detect_no_profile_uses_base (L97) | 🟰 | `real-resources.yaml` | no meta.profile → base type is used (test has no assertion) |
| `profile_discovery_test` | test_auto_detect_no_resource_type (L124) | ➖ | `strict-mode.yaml` | same check as `integration_test::test_basic_validation_missing_resource_type`; same finding |
| `profile_discovery_test` | test_validate_with_multiple_profiles (L152) | ⛔ | — | no assertion on the verdict (API shape) |
| `profile_discovery_test` | test_validate_with_unknown_profile (L191) | ➖ | `strict-mode.yaml` | same check as `validation_test::test_validate_with_profile_not_found`; same finding (the "still valid" half is `strict-mode.yaml` "unknown profile, no strict mode") |
| `profile_discovery_test` | test_unknown_profile_still_reports_base_profile_errors (L231) | ✅ | `strict-mode.yaml` | unknown profiles in meta.profile do not switch off base validation: status missing, statusX unknown (rh also asserts the not-checked warning — see test_validate_with_profile_not_found) |
| `profile_discovery_test` | test_multiple_profiles_merge_results (L298) | ✅ | `us-core.yaml` | meta.profile lists the base Patient and us-core-patient → us-core rules still apply: identifier is missing (rh only checks that at least one profile is applied) |
| `profile_discovery_test` | test_profile_annotation_in_messages (L352) | ⛔ | — | asserts message text ("[Profile: …]") |
| `profile_discovery_test` | test_base_resource_profile_format (L388) | ⛔ | — | no assertion on the verdict (API shape) |
| `rule_compilation_test` | test_load_us_core_patient_profile (L3) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `rule_compilation_test` | test_compile_us_core_patient_rules (L31) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `rule_compilation_test` | test_rule_compilation_caching (L83) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `rule_compilation_test` | test_snapshot_caching (L124) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `rule_compilation_test` | test_profile_search (L162) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `rule_compilation_test` | test_load_profile_from_file (L193) | ⛔ | — | rh internals (rule/invariant/binding extraction, caches) — no validation verdict |
| `slicing_test` | same_named_slices_in_sibling_branches_have_separate_constraints (L20) | ✅ | `translator/slicing.yaml` | a slice named `work` under two sibling parent slices keeps its own discriminator value in each branch |
| `slicing_test` | slice_name_fallback_supports_missing_element_ids (L59) | ✅ | `translator/slicing.yaml` | slices are built from path + sliceName when ElementDefinition.id is missing |
| `slicing_test` | test_us_core_patient_identifier_slicing (L82) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `slicing_test` | test_patient_without_identifier (L131) | ➖ | `us-core.yaml` | same check as `validation_test::test_validation_result_aggregation` (fs301 identifier) |
| `slicing_test` | test_multiple_identifiers_same_system (L172) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `slicing_test` | test_identifier_with_different_systems (L225) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `slicing_test` | test_telecom_slicing (L278) | ✅ | `us-core.yaml` | phone + email telecom (system/value present) → valid |
| `slicing_test` | test_address_slicing (L338) | 🟰 | `us-core.yaml` | valid address / two names — both are in the ported `path_resolution_test::test_mixed_arrays_and_objects` |
| `slicing_test` | test_name_slicing (L396) | 🟰 | `us-core.yaml` | valid address / two names — both are in the ported `path_resolution_test::test_mixed_arrays_and_objects` |
| `slicing_test` | test_comprehensive_patient_with_all_slices (L450) | ➖ | `us-core.yaml` | carries three extensions → same finding as `extension_test::test_multiple_extensions` (fs302 at [extension]) |
| `slicing_test` | test_slicing_validation_basic (L570) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `slicing_test` | test_versioned_profile_url_resolves_unversioned_registered_profile (L620) | ⏸ | `strict-mode.yaml` | FINDING: `meta.profile` = "<url>\|1.0.0" is looked up verbatim, the registered profile "<url>" is not found, and (non-strict) the profile is silently not applied — we return valid. Without the "\|1.0.0" suffix the same data gives fs301 at [subject]; with options.strict we emit fs701 instead of applying the profile. |
| `slicing_test` | test_closed_value_slicing_uses_slice_patterns (L666) | ✅ | `slicing.yaml` | closed slicing discriminated by a CodeableConcept pattern: two components land in two distinct slices → valid |
| `slicing_test` | test_closed_profile_slicing_accepts_declared_meta_profile_with_version (L750) | ⛔ | — | `profile` discriminator — the translator only builds `match` for value/pattern discriminators, not expressible in our IR |
| `terminology_tx_test` | validates_code_against_tx_fhir_org (L3) | ⛔ | — | live tx.fhir.org (ignored in rh too) |
| `type_validation_test` | test_primitive_type_string_valid (L20) | 🟰 | `us-core.yaml`, `patient-name.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `type_validation_test` | test_primitive_type_string_invalid (L71) | 🟰 | `patient-name.yaml`, `primitives.yaml` | number where a string/code is expected → fs101 |
| `type_validation_test` | test_primitive_type_boolean_valid (L117) | 🟰 | `us-core.yaml`, `patient-name.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `type_validation_test` | test_complex_type_humanname (L168) | 🟰 | `us-core.yaml`, `patient-name.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `type_validation_test` | test_complex_type_invalid_structure (L221) | 🟰 | `structure.yaml` | scalar where an object is expected → fs202 |
| `type_validation_test` | test_array_of_strings (L262) | 🟰 | `us-core.yaml`, `patient-name.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `type_validation_test` | test_array_of_strings_invalid_element (L316) | 🟰 | `real-resources.yaml` | "Patient.name[0].given expects array of strings" → fs101 at the item |
| `type_validation_test` | test_reference_type (L360) | 🟰 | `references.yaml` | allowed Reference target |
| `type_validation_test` | test_multiple_types_accepted (L414) | 🟰 | `choice.yaml` | one value[x] variant → valid |
| `validation_test` | test_validate_with_profile_not_found (L20) | ⏸ | `strict-mode.yaml` | FINDING (by-design divergence): rh — like the Java validator ("Profile reference … has not been checked because it could not be found") — reports a warning for an unresolvable profile. We are silent in non-strict mode (no issue at all) and emit fs701 as an ERROR with options.strict; there is no warning level. See DESIGN §5.1. |
| `validation_test` | test_validate_with_us_core_patient_valid (L44) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `validation_test` | test_validate_with_us_core_patient_missing_name (L94) | ➖ | `us-core.yaml` | same check as `test_validation_result_aggregation`, which asserts all three fs301 at once |
| `validation_test` | test_validate_with_us_core_patient_missing_gender (L133) | ➖ | `us-core.yaml` | same check as `test_validation_result_aggregation`, which asserts all three fs301 at once |
| `validation_test` | test_validate_with_us_core_patient_missing_identifier (L177) | ➖ | `us-core.yaml` | same check as `test_validation_result_aggregation`, which asserts all three fs301 at once |
| `validation_test` | test_cardinality_validation_array (L221) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `validation_test` | test_path_traversal_nested (L261) | 🟰 | `patient-name.yaml` | valid HumanName with two given names |
| `validation_test` | test_validation_result_aggregation (L278) | ✅ | `us-core.yaml` | bare Patient under us-core-patient → identifier, name, gender all reported |
| `validation_test` | test_validate_auto_detect_profile (L315) | 🟰 | `strict-mode.yaml` | meta.profile is picked up (test has no assertion) |
| `validation_test` | test_validate_with_empty_arrays (L349) | 🟰 | `structure.yaml`, `fhir-tests-r4-bad.yaml` | empty arrays → fs209 |
| `validation_test` | test_validate_performance_with_caching (L387) | ⛔ | — | performance / cache statistics |
| `validation_test` | test_validate_complex_nested_structure (L442) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `validation_test` | test_validate_multiple_resources_different_types (L515) | 🟰 | `us-core.yaml` | valid us-core Patient — `us-core.yaml`, `strict-mode.yaml` (known profile → valid) |
| `valueset_test` | test_load_extensional_valueset (L4) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_contains_code_valid (L47) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_contains_code_invalid (L77) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_system_only_compose_rejects_wrong_system (L107) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_valueset_with_version_suffix (L136) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_caching (L161) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_is_extensional (L194) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_multiple_package_directories (L225) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
| `valueset_test` | test_missing_valueset (L271) | ⛔ | — | rh ValueSet loader — needs ValueSet/CodeSystem content or a terminology server |
