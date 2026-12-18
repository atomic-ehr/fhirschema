// StructureDefinitions for tests, written short, and a context over them (FHIR-98).
//
// Tests give the validator what it is given in use: StructureDefinitions in a package
// manager (fcm in memory). A row is keyed by its path; the root row is added when absent.
//
//   const thing = sd({ type: 'Thing', base: 'DomainResource' }, {
//     'Thing.code': { min: 1, max: '1', type: [{ code: 'code' }] },
//   });
//   const ctx = await testContext([thing], { fhirpath: false });
//   await validate(ctx, { resourceType: 'Thing' });

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types.js';
import { type Context, type CreateContextOptions, createContext } from '../../src/index.js';

export const CORE = 'http://hl7.org/fhir/StructureDefinition/';

export interface SdHead {
  /** The type the definition describes (and, for a new type, its name). */
  type: string;
  /** Default: the core url of the type — how the validator asks for a type by its code. */
  url?: string;
  name?: string;
  version?: string;
  kind?: StructureDefinition['kind'];
  abstract?: boolean;
  /** A core type name or a url. Absent: a type with no base (Element, a test's own root). */
  base?: string;
  /** Default: `constraint` when `url` is not the core url of `type`, else `specialization`. */
  derivation?: 'constraint' | 'specialization';
  fhirVersion?: string;
  /** The path of the root row when it is not `type`: a logical model whose type is a url. */
  root?: string;
  /** Any other field of the StructureDefinition (context, extension, …). */
  extra?: Record<string, unknown>;
}

export type SdRows = Record<string, Partial<StructureDefinitionElement>>;

export function sd(head: SdHead, rows: SdRows = {}): StructureDefinition {
  const url = head.url ?? `${CORE}${head.type}`;
  const derivation =
    head.derivation ?? (url === `${CORE}${head.type}` ? 'specialization' : 'constraint');
  const name = head.name ?? (url.split('/').pop() as string).replace(/[^A-Za-z0-9]/g, '');
  const element: StructureDefinitionElement[] = Object.entries(rows).map(
    // The key is the element id; its path is the id without slice names (`a.b:s.c` → `a.b.c`).
    ([id, row]) => ({ id, path: id.replace(/:[^.]+/g, ''), ...row }) as StructureDefinitionElement,
  );
  const root = head.root ?? head.type;
  if (!element.some((e) => e.path === root)) {
    element.unshift({ id: root, path: root } as StructureDefinitionElement);
  }
  return {
    resourceType: 'StructureDefinition',
    url,
    name,
    status: 'active',
    kind: head.kind ?? 'resource',
    abstract: head.abstract ?? false,
    type: head.type,
    ...(head.version ? { version: head.version } : {}),
    ...(head.fhirVersion ? { fhirVersion: head.fhirVersion } : {}),
    ...(head.base
      ? { baseDefinition: head.base.includes('/') ? head.base : `${CORE}${head.base}` }
      : {}),
    derivation,
    differential: { element },
    ...head.extra,
  } as StructureDefinition;
}

/** A context whose package manager holds `definitions` in memory, initialised. */
export async function testContext(
  definitions: StructureDefinition[],
  options: Omit<CreateContextOptions, 'fcm'> = {},
): Promise<Context> {
  const fcm = createMemoryManager(definitions as unknown as Record<string, unknown>[]);
  await fcm.init();
  return createContext({ fcm, ...options });
}

const FIXTURES = join(import.meta.dir, '..', 'fixtures');
const definitionsOf = new Map<string, Record<string, unknown>[]>();
const managers = new Map<string, ReturnType<typeof createMemoryManager>>();

/** The StructureDefinitions of a fixture package as written (prepare-fixtures: sd.ndjson). */
export function packageDefinitions(fixture: string): Record<string, unknown>[] {
  let list = definitionsOf.get(fixture);
  if (!list) {
    const file = join(FIXTURES, fixture, 'sd.ndjson');
    if (!existsSync(file)) {
      throw new Error(`No StructureDefinitions for ${fixture}. Run: bun run prepare-fixtures`);
    }
    list = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    definitionsOf.set(fixture, list);
  }
  return list;
}

/** Whether a fixture package has its StructureDefinitions (CI runs without fixtures). */
export function packageAvailable(fixture: string): boolean {
  return existsSync(join(FIXTURES, fixture, 'sd.ndjson'));
}

/**
 * A context over fixture packages (`hl7.fhir.r4.core`, `hl7.fhir.us.core@8.0.0` …) and
 * the test's own definitions: one package manager in memory, every package with its own
 * name, version and dependencies (as its package.json says); the test's definitions are
 * the package `test#0`, which depends on all of them.
 */
export async function packageContext(
  fixtures: string[],
  definitions: StructureDefinition[] = [],
  options: Omit<CreateContextOptions, 'fcm'> = {},
): Promise<Context> {
  const packages = fixtures.map((fixture) => {
    const json = JSON.parse(readFileSync(join(FIXTURES, fixture, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
    };
    return {
      name: json.name,
      version: json.version,
      ...(json.dependencies ? { dependencies: json.dependencies } : {}),
      resources: packageDefinitions(fixture),
    };
  });
  const own = {
    name: 'test',
    version: '0',
    dependencies: Object.fromEntries(packages.map((p) => [p.name, p.version])),
    resources: definitions as unknown as Record<string, unknown>[],
  };
  // Without definitions of its own the manager is the same for every call over the same
  // packages: built and initialised once.
  const key = fixtures.join(' ');
  let fcm = definitions.length === 0 ? managers.get(key) : undefined;
  if (!fcm) {
    fcm = createMemoryManager({ packages: definitions.length > 0 ? [own, ...packages] : packages });
    await fcm.init();
    if (definitions.length === 0) managers.set(key, fcm);
  }
  return createContext({ fcm, ...options });
}
