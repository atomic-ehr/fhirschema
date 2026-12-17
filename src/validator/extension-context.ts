// Where an extension may be used — the parts that need no walk: the contexts as the
// validator reads them, and the FHIR versions a definition or a context is for.
// DESIGN.md §5.18.

import type { FHIRSchemaExtensionContext } from '../converter/types.js';
import type { ExtensionContextAddition } from './config.js';

type Range = { startFhirVersion?: string; endFhirVersion?: string };

// On these values of an ElementDefinition any extension may stand: they are data of some
// other place, written down as an example or as a fixed value. Places are written without
// `[x]` here (`placesOf`).
const FREE_PLACES = new Set([
  'ElementDefinition.example.value',
  'ElementDefinition.pattern',
  'ElementDefinition.fixed',
]);

export function isFreePlace(place: string): boolean {
  return FREE_PLACES.has(place);
}

// Interfaces: a resource "is" one by a list the definitions do not carry.
const INTERFACES = new Set(['CanonicalResource', 'MetadataResource']);

export function isInterface(name: string): boolean {
  return INTERFACES.has(name);
}

/** `Observation.value[x]` → `Observation.value`: how a place is compared. */
export function withoutChoiceMark(expression: string): string {
  return expression.replaceAll('[x]', '');
}

// `4.0.1` → [4, 0]; `5.0` → [5, 0]. Only major and minor take part.
function majorMinor(version: string): [number, number] | undefined {
  const m = /^(\d+)\.(\d+)/.exec(version);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

function compare(a: [number, number], b: [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

/** Is FHIR `version` within the range? A bound that cannot be read does not limit. */
export function inVersionRange(version: string, range: Range): boolean {
  const v = majorMinor(version);
  if (!v) return true;
  const start =
    range.startFhirVersion === undefined ? undefined : majorMinor(range.startFhirVersion);
  const end = range.endFhirVersion === undefined ? undefined : majorMinor(range.endFhirVersion);
  if (start && compare(v, start) < 0) return false;
  if (end && compare(v, end) > 0) return false;
  return true;
}

export function hasVersionRange(range: Range): boolean {
  return range.startFhirVersion !== undefined || range.endFhirVersion !== undefined;
}

export function versionRangeText(range: Range): string {
  return `${range.startFhirVersion ?? '…'} – ${range.endFhirVersion ?? '…'}`;
}

/**
 * The contexts in force for an extension: those its definition states, then those the
 * configuration adds for its url (`extensionContexts` of the settings). An addition with
 * `beforeFhirVersion` holds only in data of an earlier FHIR version, known.
 */
export function contextsAsUsed(
  url: string,
  contexts: FHIRSchemaExtensionContext[],
  version: string | undefined,
  additions: readonly ExtensionContextAddition[],
): FHIRSchemaExtensionContext[] {
  const added = additions
    .filter((a) => a.url === url)
    .filter(
      (a) =>
        a.beforeFhirVersion === undefined ||
        (version !== undefined &&
          !inVersionRange(version, { startFhirVersion: a.beforeFhirVersion })),
    )
    .flatMap((a) => a.contexts);
  return added.length === 0 ? contexts : [...contexts, ...added];
}

export function contextText(context: FHIRSchemaExtensionContext): string {
  return `${context.type} ${context.expression}`;
}
