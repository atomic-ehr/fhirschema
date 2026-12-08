// Shared helpers for the measurement scripts (measure-roundtrip, measure-snapshot,
// measure-snapshot-steps). Packages are read from the local ndjson cache that the
// integration test and the compare-* scripts already use (.cache/ig-packages).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

export type PackageRef = { id: string; version: string };

export const CACHE_DIR = join(import.meta.dir, '..', '..', '.cache', 'ig-packages');

export const R4: PackageRef = { id: 'hl7.fhir.r4.core', version: '4.0.1' };
export const SDC: PackageRef = { id: 'hl7.fhir.uv.sdc', version: '3.0.0' };
export const US_CORE_8: PackageRef = { id: 'hl7.fhir.us.core', version: '8.0.0-ballot' };
export const US_CORE_6: PackageRef = { id: 'hl7.fhir.us.core', version: '6.1.0' };
// CDex pins `us-core-questionnaireresponse|7.0.0` as a base: that version has to be loaded.
export const US_CORE_7: PackageRef = { id: 'hl7.fhir.us.core', version: '7.0.0' };
export const R5: PackageRef = { id: 'hl7.fhir.r5.core', version: '5.0.0' };
export const HREX: PackageRef = { id: 'hl7.fhir.us.davinci-hrex', version: '1.1.0' };
export const CDEX: PackageRef = { id: 'hl7.fhir.us.davinci-cdex', version: '2.1.0' };
export const GENOMICS: PackageRef = { id: 'hl7.fhir.uv.genomics-reporting', version: '2.0.0' };
export const EXT_R4: PackageRef = { id: 'hl7.fhir.uv.extensions.r4', version: '5.2.0' };
export const MCODE: PackageRef = { id: 'hl7.fhir.us.mcode', version: '4.0.0' };

// Target package + the packages its base chains resolve into (first hit wins, so the
// order is the dependency precedence). Same sets as test/integration/ig-snapshot-packages.
export const TARGETS: Array<{ target: PackageRef; deps: PackageRef[] }> = [
  { target: R4, deps: [] },
  { target: US_CORE_8, deps: [R4, SDC] },
  { target: US_CORE_6, deps: [R4, SDC] },
  { target: MCODE, deps: [R4, US_CORE_6, GENOMICS, EXT_R4] },
  { target: HREX, deps: [R4, US_CORE_8, SDC, R5] },
  { target: CDEX, deps: [R4, US_CORE_8, US_CORE_7, HREX, SDC, R5] },
];

// Measured only with `--extra`. They are not part of the tables in
// docs/converter-status.md §2–§4, which were taken on TARGETS.
export const R4B: PackageRef = { id: 'hl7.fhir.r4b.core', version: '4.3.0' };
export const R6: PackageRef = { id: 'hl7.fhir.r6.core', version: '6.0.0-ballot4' };
export const EXTRA_TARGETS: Array<{ target: PackageRef; deps: PackageRef[] }> = [
  { target: R4B, deps: [] },
  { target: R5, deps: [] },
  { target: R6, deps: [] },
];

export function selectedTargets(argv: string[] = Bun.argv): typeof TARGETS {
  return argv.includes('--extra') ? [...TARGETS, ...EXTRA_TARGETS] : TARGETS;
}

export const refName = (ref: PackageRef): string => `${ref.id}@${ref.version}`;

export function packagePath(ref: PackageRef): string {
  return join(CACHE_DIR, `${ref.id}-${ref.version}.ndjson.gz`);
}

export function hasPackage(ref: PackageRef): boolean {
  return existsSync(packagePath(ref));
}

const sdCache = new Map<string, StructureDefinition[]>();

export function loadStructureDefinitions(ref: PackageRef): StructureDefinition[] {
  const key = refName(ref);
  const cached = sdCache.get(key);
  if (cached) return cached;
  const text = gunzipSync(readFileSync(packagePath(ref))).toString('utf8');
  const out: StructureDefinition[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.resourceType === 'StructureDefinition' && typeof row.url === 'string') out.push(row);
  }
  sdCache.set(key, out);
  return out;
}

export function buildResolver(refs: PackageRef[]): {
  resolve: (canonical: string, options?: { version?: string }) => StructureDefinition | undefined;
} {
  const map = new Map<string, StructureDefinition>();
  for (const ref of refs) {
    for (const sd of loadStructureDefinitions(ref)) {
      if (!map.has(sd.url)) map.set(sd.url, sd);
      if (sd.version && !map.has(`${sd.url}|${sd.version}`)) map.set(`${sd.url}|${sd.version}`, sd);
    }
  }
  return {
    resolve: (canonical, options) =>
      (options?.version ? map.get(`${canonical}|${options.version}`) : undefined) ??
      map.get(canonical),
  };
}

// Slice-aware element identity, derived from list ORDER the way any consumer reads an
// element list: a row with a sliceName opens that slice at its path, and following rows
// under that path belong to it until a sibling row at the same path replaces it.
// (`path|sliceName` is not enough: `Observation.component.code` under :systolic and under
// :diastolic share it.) On package content this reproduces ElementDefinition.id — see
// `idAgreement`.
export function orderIds(elements: StructureDefinitionElement[]): string[] {
  const stack: Array<{ path: string; sliceName?: string }> = [];
  const ids: string[] = [];
  for (const el of elements) {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (el.path.startsWith(`${top.path}.`)) break;
      stack.pop();
    }
    stack.push({ path: el.path, sliceName: el.sliceName });
    const segments = el.path.split('.');
    const parts = segments.map((segment, i) => {
      const prefix = segments.slice(0, i + 1).join('.');
      const entry = stack.find((s) => s.path === prefix);
      return entry?.sliceName ? `${segment}:${entry.sliceName}` : segment;
    });
    ids.push(parts.join('.'));
  }
  return ids;
}

export function idAgreement(elements: StructureDefinitionElement[]): { total: number; same: number } {
  const ids = orderIds(elements);
  let same = 0;
  elements.forEach((el, i) => {
    if ((el as { id?: string }).id === ids[i]) same += 1;
  });
  return { total: elements.length, same };
}

export function canon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canon(v);
    }
    return out;
  }
  return value;
}

export const deepEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// fixed[x] / pattern[x] / defaultValue[x] / minValue[x] / maxValue[x] are one logical field.
export function logicalField(key: string): string {
  for (const prefix of ['fixed', 'pattern', 'defaultValue', 'minValue', 'maxValue']) {
    if (key.startsWith(prefix) && key.length > prefix.length) return `${prefix}[x]`;
  }
  return key;
}

// ElementDefinition fields the forward converter drops by design (documentation /
// authoring metadata) and restores only under `preserveSource`.
export const DOC_FIELDS = new Set([
  'id',
  'definition',
  'comment',
  'requirements',
  'alias',
  'mapping',
  'example',
  'condition',
  'extension',
]);

export class Tally {
  counts = new Map<string, number>();
  samples = new Map<string, string[]>();
  add(key: string, sample?: string, n = 1): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + n);
    if (sample !== undefined) {
      const list = this.samples.get(key) ?? [];
      if (list.length < 3) list.push(sample);
      this.samples.set(key, list);
    }
  }
  get(key: string): number {
    return this.counts.get(key) ?? 0;
  }
  sorted(): Array<{ key: string; count: number; samples: string[] }> {
    return [...this.counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, count]) => ({ key, count, samples: this.samples.get(key) ?? [] }));
  }
}

export const short = (value: unknown, n = 140): string => {
  const text = JSON.stringify(value);
  return text === undefined ? 'undefined' : text.length > n ? `${text.slice(0, n)}…` : text;
};
