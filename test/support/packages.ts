// FHIR packages for the package-level converter tests, read from the same cache the
// snapshot parity test uses (`.cache/ig-packages`, gitignored). A missing package is
// downloaded once from get-ig.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { StructureDefinition } from '../../src/converter/types';

export type PackageRef = { id: string; version: string };

const CACHE_DIR = join(import.meta.dir, '..', '..', '.cache', 'ig-packages');

const R4: PackageRef = { id: 'hl7.fhir.r4.core', version: '4.0.1' };
const R5: PackageRef = { id: 'hl7.fhir.r5.core', version: '5.0.0' };
const SDC: PackageRef = { id: 'hl7.fhir.uv.sdc', version: '3.0.0' };
const US_CORE_8: PackageRef = { id: 'hl7.fhir.us.core', version: '8.0.0-ballot' };
const US_CORE_6: PackageRef = { id: 'hl7.fhir.us.core', version: '6.1.0' };
// CDex pins `us-core-questionnaireresponse|7.0.0` as a base: that version has to be loaded.
const US_CORE_7: PackageRef = { id: 'hl7.fhir.us.core', version: '7.0.0' };
const GENOMICS: PackageRef = { id: 'hl7.fhir.uv.genomics-reporting', version: '2.0.0' };
const EXTENSIONS_R4: PackageRef = { id: 'hl7.fhir.uv.extensions.r4', version: '5.2.0' };
const MCODE: PackageRef = { id: 'hl7.fhir.us.mcode', version: '4.0.0' };
const HREX: PackageRef = { id: 'hl7.fhir.us.davinci-hrex', version: '1.1.0' };
const CDEX: PackageRef = { id: 'hl7.fhir.us.davinci-cdex', version: '2.1.0' };

/** The packages under test, each with the packages its base chains resolve into. */
export const TARGETS: Array<{ target: PackageRef; deps: PackageRef[] }> = [
  { target: R4, deps: [] },
  { target: US_CORE_8, deps: [R4, SDC] },
  { target: US_CORE_6, deps: [R4, SDC] },
  { target: MCODE, deps: [R4, US_CORE_6, GENOMICS, EXTENSIONS_R4] },
  { target: HREX, deps: [R4, US_CORE_8, SDC, R5] },
  { target: CDEX, deps: [R4, US_CORE_8, US_CORE_7, HREX, SDC, R5] },
];

export const refName = (ref: PackageRef): string => `${ref.id}@${ref.version}`;

const loaded = new Map<string, StructureDefinition[]>();

export async function loadStructureDefinitions(ref: PackageRef): Promise<StructureDefinition[]> {
  const name = refName(ref);
  const cached = loaded.get(name);
  if (cached) return cached;
  const file = `${ref.id}-${ref.version}.ndjson.gz`;
  const path = join(CACHE_DIR, file);
  if (!existsSync(path)) {
    const response = await fetch(`https://fs.get-ig.org/rs/${file}`);
    if (!response.ok) throw new Error(`cannot download ${file}: ${response.status}`);
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  }
  const out: StructureDefinition[] = [];
  for (const line of gunzipSync(readFileSync(path)).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const resource = JSON.parse(line);
    if (resource.resourceType === 'StructureDefinition' && typeof resource.url === 'string') {
      out.push(resource);
    }
  }
  loaded.set(name, out);
  return out;
}

/** canonical (optionally `|version`) → StructureDefinition, first package wins. */
export async function resolverFor(
  refs: PackageRef[],
): Promise<(canonical: string, options?: { version?: string }) => StructureDefinition | undefined> {
  const map = new Map<string, StructureDefinition>();
  for (const ref of refs) {
    for (const sd of await loadStructureDefinitions(ref)) {
      if (!map.has(sd.url)) map.set(sd.url, sd);
      const versioned = `${sd.url}|${sd.version}`;
      if (sd.version && !map.has(versioned)) map.set(versioned, sd);
    }
  }
  return (canonical, options) =>
    (options?.version ? map.get(`${canonical}|${options.version}`) : undefined) ??
    map.get(canonical);
}

/** A short, unique-within-the-package name for an SD: the tail of its canonical. */
export function shortNames(sds: StructureDefinition[]): Map<StructureDefinition, string> {
  const tails = new Map<string, number>();
  const tail = (sd: StructureDefinition) => sd.url.slice(sd.url.lastIndexOf('/') + 1);
  for (const sd of sds) tails.set(tail(sd), (tails.get(tail(sd)) ?? 0) + 1);
  return new Map(sds.map((sd) => [sd, tails.get(tail(sd)) === 1 ? tail(sd) : sd.url]));
}

// ─── baselines ─────────────────────────────────────────────────────────────

type Measured = Record<string, number | string[]>;

/**
 * What differs between a baseline and a measurement, one line per field, or `null`.
 * For a list the lines name the entries that are new and the entries that are gone.
 */
export function differenceFromBaseline(
  baseline: Record<string, unknown>,
  measured: Measured,
): string[] | null {
  const problems: string[] = [];
  for (const [field, value] of Object.entries(measured)) {
    const before = baseline[field];
    if (Array.isArray(value)) {
      const was = new Set(Array.isArray(before) ? (before as string[]) : []);
      const now = new Set(value);
      const added = value.filter((x) => !was.has(x));
      const gone = [...was].filter((x) => !now.has(x));
      if (added.length > 0) problems.push(`${field}: NEW (${added.length}): ${added.join(', ')}`);
      if (gone.length > 0)
        problems.push(`${field}: no longer (${gone.length}): ${gone.join(', ')}`);
    } else if (value !== before) {
      problems.push(`${field}: ${before} -> ${value}`);
    }
  }
  return problems.length > 0 ? problems : null;
}

// The baseline file as the project formatter (biome) leaves it, so that regenerating a
// baseline changes only the lines whose content changed: a list goes on one line when
// it fits in 100 columns, otherwise one entry per line.
function baselineText(all: Record<string, Measured>): string {
  const lines = ['{'];
  const packages = Object.entries(all);
  packages.forEach(([name, measured], p) => {
    lines.push(`  ${JSON.stringify(name)}: {`);
    const fields = Object.entries(measured);
    fields.forEach(([field, value], f) => {
      const comma = f < fields.length - 1 ? ',' : '';
      const key = `    ${JSON.stringify(field)}: `;
      if (!Array.isArray(value)) {
        lines.push(`${key}${JSON.stringify(value)}${comma}`);
        return;
      }
      const inline = `${key}[${value.map((v) => JSON.stringify(v)).join(', ')}]${comma}`;
      if (inline.length <= 100) {
        lines.push(inline);
        return;
      }
      lines.push(`${key}[`);
      value.forEach((v, i) => {
        lines.push(`      ${JSON.stringify(v)}${i < value.length - 1 ? ',' : ''}`);
      });
      lines.push(`    ]${comma}`);
    });
    lines.push(`  }${p < packages.length - 1 ? ',' : ''}`);
  });
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/**
 * Compare a measured result with the committed baseline file, or rewrite the file when
 * `UPDATE_BASELINE=1`. Returns a message that says what differs, or `null`.
 */
export function againstBaseline(file: string, key: string, measured: Measured): string | null {
  const path = join(import.meta.dir, '..', 'integration', 'baselines', file);
  const all = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  if (process.env.UPDATE_BASELINE === '1') {
    all[key] = measured;
    writeFileSync(path, baselineText(all));
    return null;
  }
  if (!all[key]) return `no baseline for ${key} in test/integration/baselines/${file}`;
  const problems = differenceFromBaseline(all[key], measured);
  if (!problems) return null;
  return (
    `${key} differs from test/integration/baselines/${file}:\n  ${problems.join('\n  ')}\n` +
    'If the change is intended, run the test with UPDATE_BASELINE=1 and commit the file.'
  );
}
