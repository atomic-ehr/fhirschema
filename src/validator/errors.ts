// FHIRSchema validator error-code registry.
// Codes are stable identifiers; tests assert on `code` + `path`, never on `message`.
// Full registry and ranges: see DESIGN.md §13.

export const FS = {
  // fs1xx — primitive (JSON type)
  EXPECTED_STRING: 'fs101',
  EXPECTED_NUMBER: 'fs102',
  EXPECTED_BOOLEAN: 'fs103',

  // fs1xx — primitive (literal)
  INVALID_BASE64: 'fs104',
  INVALID_CANONICAL: 'fs105',
  INVALID_CODE: 'fs106',
  INVALID_DATE: 'fs107',
  INVALID_DATETIME: 'fs108',
  INVALID_DECIMAL: 'fs109',
  INVALID_ID: 'fs110',
  INVALID_INSTANT: 'fs111',
  INVALID_INTEGER: 'fs112',
  INVALID_INTEGER64: 'fs113',
  INVALID_MARKDOWN: 'fs114',
  INVALID_OID: 'fs115',
  INVALID_POSITIVE_INT: 'fs116',
  INVALID_STRING: 'fs117',
  INVALID_TIME: 'fs118',
  INVALID_UNSIGNED_INT: 'fs119',
  INVALID_URI: 'fs120',
  INVALID_URL: 'fs121',
  INVALID_UUID: 'fs122',
  // The narrative (`Narrative.div`) — rule `narrative`, DESIGN.md §5.19.
  // fs123: the text is not the XHTML FHIR asks for — not well-formed, an entity XML does
  // not have, a wrong namespace or root.
  INVALID_XHTML: 'fs123',
  // An element, an attribute or a nesting FHIR does not allow in a narrative.
  NARRATIVE_CONTENT: 'fs124',
  // An address in the narrative (href, src, cite, longdesc) that is not one, or runs a script.
  NARRATIVE_URL: 'fs125',
  // A link or an image of the narrative points to `#id`, and nothing has that id.
  NARRATIVE_LINK: 'fs126',
  // The narrative says nothing: no text and no image.
  NARRATIVE_EMPTY: 'fs127',

  // fs2xx — structure
  UNKNOWN_ELEMENT: 'fs201',
  EXPECTED_OBJECT: 'fs202',
  EXPECTED_ARRAY: 'fs203',
  EXPECTED_PRIMITIVE: 'fs204',
  PATTERN_MISMATCH: 'fs205',
  FIXED_MISMATCH: 'fs206',
  EXCLUDED_ELEMENT: 'fs207',
  UNEXPECTED_EMPTY_OBJECT: 'fs208',
  UNEXPECTED_EMPTY_ARRAY: 'fs209',
  STRING_TOO_LONG: 'fs210',
  VALUE_BELOW_MINIMUM: 'fs211',
  VALUE_ABOVE_MAXIMUM: 'fs212',
  UNEXPECTED_NULL: 'fs213',
  VALUE_TOO_SHORT: 'fs214',
  // `Attachment.size` / `Attachment.hash` are not those of `Attachment.data`.
  ATTACHMENT_SIZE_MISMATCH: 'fs215',
  ATTACHMENT_HASH_MISMATCH: 'fs216',
  // An `id` of an element, or of a contained resource, that another one in the same
  // resource already has.
  DUPLICATE_ID: 'fs217',

  // fs3xx — cardinality
  REQUIRED: 'fs301',
  TOO_MANY: 'fs302',
  TOO_FEW: 'fs303',

  // fs4xx — primitive extensions
  INVALID_PRIMITIVE_EXTENSION: 'fs401',
  EMPTY_PRIMITIVE_ELEMENT: 'fs402',
  EXTENSION_ON_SYSTEM_VALUE: 'fs403',
  // The element has to have a value (`mustHaveValue`) and has extensions only.
  VALUE_REQUIRED: 'fs404',
  // The element has no value and none of the extensions that may stand for one
  // (`valueAlternatives`).
  VALUE_ALTERNATIVE_MISSING: 'fs405',

  // fs5xx — terminology bindings
  INVALID_CODE_FOR_BINDING: 'fs501',
  CODE_NOT_IN_PREFERRED: 'fs502',
  CODE_NOT_IN_EXTENSIBLE: 'fs503',

  // fs6xx — constraints
  INVARIANT_VIOLATED: 'fs601',
  // The engine could not evaluate the expression (unsupported function, type
  // error). Not a verdict on the data, so it is a warning, never an error.
  INVARIANT_NOT_EVALUATED: 'fs602',

  // fs7xx — profiles / schema refs
  PROFILE_NOT_FOUND: 'fs701',
  // `elementReference.profile` or an entry of `profiles` with a `path` leads nowhere: the
  // profile is not found, the profile has no such element.
  ELEMENT_PROFILE_NOT_RESOLVED: 'fs703',
  // The element allows several profiles of its type, and the value conforms to none.
  NO_PROFILE_MATCHED: 'fs704',

  // fs8xx — choice types (value[x])
  INVALID_CHOICE_TYPE: 'fs801',
  MULTIPLE_CHOICE_VALUES: 'fs802',

  // fs9xx — slicing
  SLICE_NOT_MATCHED: 'fs901',
  SLICE_CARDINALITY: 'fs902',
  SLICE_OUT_OF_ORDER: 'fs903',
  UNMATCHED_NOT_AT_END: 'fs904',

  // fs5xx — terminology (continued)
  INVALID_DISPLAY: 'fs504',
  // The code system does not have the code (asked of a Coding no binding judges).
  UNKNOWN_CODE: 'fs505',
  // Coding.system is not an absolute reference (no http:, https:, urn:).
  RELATIVE_CODE_SYSTEM: 'fs506',
  // Coding.system is the url of a value set, not of a code system (the server says so).
  SYSTEM_IS_VALUE_SET: 'fs507',
  // Coding.system is the url of a code system supplement, not of a code system.
  SYSTEM_IS_SUPPLEMENT: 'fs508',

  // fs10xx — references
  INVALID_REFERENCE_TYPE: 'fs1001',
  UNRESOLVED_REFERENCE: 'fs1002',
  FULLURL_NOT_ABSOLUTE: 'fs1003',
  BUNDLE_REFERENCE_AMBIGUOUS: 'fs1004',
  BUNDLE_REFERENCE_FULLURL_MISMATCH: 'fs1005',
  REFERENCE_TARGET_NOT_RESOLVED: 'fs1006',
  REFERENCE_TARGET_PROFILE: 'fs1007',
  // A `fullUrl` that reads as the address of a resource on a REST server, and the
  // resource in the entry is not that one.
  FULLURL_NOT_OF_RESOURCE: 'fs1008',

  // fs12xx — Bundle integrity
  BUNDLE_DUPLICATE_ID: 'fs1201',
  BUNDLE_TYPE_STRUCTURE: 'fs1202',

  // fs11xx — extensions
  UNKNOWN_EXTENSION: 'fs1101',
  MODIFIER_EXTENSION_NOT_UNDERSTOOD: 'fs1102',
  // The definition of the extension does not allow it at this element (`context`).
  EXTENSION_NOT_ALLOWED_HERE: 'fs1103',
  // … allows it here only under a condition that does not hold (`contextInvariant`).
  EXTENSION_CONTEXT_INVARIANT: 'fs1104',
  // … is for other versions of FHIR than the one of the resource.
  EXTENSION_FHIR_VERSION: 'fs1105',
  // A slice of extension / modifierExtension with no url anywhere in the chain: a fault of
  // the profile. Skipped by default (DEFAULT_CONFIG.skip).
  EXTENSION_SLICE_WITHOUT_URL: 'fs1106',
  // A nested extension with a relative url that no slice of its definition names.
  SUB_EXTENSION_NOT_DEFINED: 'fs1107',
  // The definition of the extension is a modifier and it stands in `extension`, or it is not
  // one and it stands in `modifierExtension`.
  EXTENSION_MODIFIER_MISMATCH: 'fs1108',
} as const;

export type FSCode = (typeof FS)[keyof typeof FS];
