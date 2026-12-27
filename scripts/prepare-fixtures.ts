// Download FHIR packages and translate every StructureDefinition into a
// FHIRSchema fixture for tests. Output goes to test/fixtures/<package>/.
//
// test/fixtures is a CACHE of translate() output. Every fixture dir records the
// CONVERTER_VERSION (src/converter/index.ts) it was built with, in `.cache-version`.
// A dir whose recorded version differs from the current one is rebuilt.
//
// - Changed what translate() emits? Bump CONVERTER_VERSION by hand; the fixtures
//   rebuild on the next `bun run test`.
// - Downloaded package tarballs are kept in .cache/fhir-packages/ and reused, so
//   a rebuild does not hit the network.
//
// Auto-runs on `bun run test` via the `pretest` hook. `--force` rebuilds everything.
// Both output dirs are gitignored.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONVERTER_VERSION, translate } from '../src/converter/index.ts';
import type { StructureDefinition } from '../src/converter/types.ts';
import { crossVersionPackageOf, type ValidatorConfig } from '../src/validator/config.ts';
import { readVersion, writeVersion } from './fixture-cache.ts';

export type Pkg = {
  id: string;
  version: string;
  /** Either a fetchable URL or a local .tgz path (relative to repo root). */
  url?: string;
  localTgz?: string;
  /**
   * Package folders copied into the fixture as they are, next to the schemas — for
   * packages whose content is not StructureDefinitions (the cross-version tables of
   * hl7.fhir.xver-extensions live in `other/`).
   */
  keep?: string[];
};

const ROOT = join(import.meta.dir, '..');
const FIXTURES_ROOT = join(ROOT, 'test', 'fixtures');
const TMP = join(ROOT, '.tmp-fhir-packages');
export const TARBALLS = join(ROOT, '.cache', 'fhir-packages');

const PACKAGES: Pkg[] = [
  {
    id: 'hl7.fhir.r4.core',
    version: '4.0.1',
    url: 'https://packages.simplifier.net/hl7.fhir.r4.core/4.0.1',
  },
  {
    id: 'hl7.fhir.us.core',
    version: '5.0.1',
    url: 'https://packages.simplifier.net/hl7.fhir.us.core/5.0.1',
  },
  {
    id: 'hl7.fhir.r5.core',
    version: '5.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.r5.core/5.0.0',
  },
  // The other two versions the official validator suite has cases for
  // (docs/official-test-suite.md).
  {
    id: 'hl7.fhir.r4b.core',
    version: '4.3.0',
    url: 'https://packages.simplifier.net/hl7.fhir.r4b.core/4.3.0',
  },
  {
    id: 'hl7.fhir.r3.core',
    version: '3.0.2',
    url: 'https://packages.simplifier.net/hl7.fhir.r3.core/3.0.2',
  },
  // Graham IG-package test bucket — packages needed to validate cases under
  // test/cases/validator/fhir-tests-ig-*.yaml. Local .tgz files are shipped
  // inside the fhir-test-cases repo; online ones come from simplifier.
  // Versions match the test manifest exactly.
  { id: 'hl7.fhir.test.verA', version: '1.0.0',
    localTgz: '../fhir-test-cases/validator/packages/hl7.fhir.test.verA#1.0.0.tgz' },
  { id: 'hl7.fhir.test.verA', version: '2.0.0',
    localTgz: '../fhir-test-cases/validator/packages/hl7.fhir.test.verA#2.0.0.tgz' },
  { id: 'hl7.fhir.test.verB', version: '1.0.0',
    localTgz: '../fhir-test-cases/validator/packages/hl7.fhir.test.verB#1.0.0.tgz' },
  { id: 'hl7.fhir.test.verB', version: '2.0.0',
    localTgz: '../fhir-test-cases/validator/packages/hl7.fhir.test.verB#2.0.0.tgz' },
  { id: 'hl7.fhir.test.verC', version: '1.0.0',
    localTgz: '../fhir-test-cases/validator/packages/hl7.fhir.test.verC#1.0.0.tgz' },
  { id: 'hl7.fhir.uv.ips', version: '1.1.0',
    url: 'https://packages.simplifier.net/hl7.fhir.uv.ips/1.1.0' },
  // The HL7 extensions packages DEFAULT_CONFIG.defaultPackages names (5.2.0, as the Java
  // validator CLI) and the version the official suite's manifest names (5.3.0-ballot).
  ...['r3', 'r4', 'r5'].flatMap((r) =>
    ['5.2.0', '5.3.0-ballot'].map((version) => ({
      id: `hl7.fhir.uv.extensions.${r}`,
      version,
      url: `https://packages.simplifier.net/hl7.fhir.uv.extensions.${r}/${version}`,
    })),
  ),
  // The HL7 terminology packages (THO) DEFAULT_CONFIG.defaultPackages names (6.2.0, as the
  // Java validator CLI) and the version the official suite's manifest names (7.4.0).
  ...['r3', 'r4', 'r5'].flatMap((r) =>
    ['6.2.0', '7.4.0'].map((version) => ({
      id: `hl7.terminology.${r}`,
      version,
      url: `https://packages.simplifier.net/hl7.terminology.${r}/${version}`,
    })),
  ),
  { id: 'hl7.fhir.us.core', version: '3.1.0',
    url: 'https://packages.simplifier.net/hl7.fhir.us.core/3.1.0' },
  { id: 'hl7.fhir.us.core', version: '3.1.1',
    url: 'https://packages.simplifier.net/hl7.fhir.us.core/3.1.1' },
  { id: 'hl7.fhir.uv.shc-vaccination', version: '0.6.2',
    url: 'https://packages.simplifier.net/hl7.fhir.uv.shc-vaccination/0.6.2' },
  { id: 'hl7.fhir.uv.cgm', version: '1.0.0-ballot',
    url: 'https://packages.simplifier.net/hl7.fhir.uv.cgm/1.0.0-ballot' },
  { id: 'hl7.fhir.us.core', version: '8.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.us.core/8.0.0' },
  { id: 'hl7.fhir.us.core', version: '8.0.0-ballot',
    url: 'https://packages.simplifier.net/hl7.fhir.us.core/8.0.0-ballot' },
  { id: 'hl7.fhir.uv.sdc', version: '4.0.0-ballot',
    url: 'https://packages.simplifier.net/hl7.fhir.uv.sdc/4.0.0-ballot' },
  { id: 'basisprofil.de', version: '0.2.40',
    url: 'https://packages.simplifier.net/basisprofil.de/0.2.40' },
  { id: 'de.basisprofil.r4', version: '0.9.13',
    url: 'https://packages.simplifier.net/de.basisprofil.r4/0.9.13' },
  { id: 'de.basisprofil.r4', version: '1.0.0',
    url: 'https://packages.simplifier.net/de.basisprofil.r4/1.0.0' },
  { id: 'de.gevko.emdaf', version: '1.2.0',
    url: 'https://packages.simplifier.net/de.gevko.emdaf/1.2.0' },
  { id: 'de.medizininformatikinitiative.kerndatensatz.diagnose', version: '1.0.4',
    url: 'https://packages.simplifier.net/de.medizininformatikinitiative.kerndatensatz.diagnose/1.0.4' },
  { id: 'de.medizininformatikinitiative.kerndatensatz.medikation', version: '2.0.0-ballot1',
    url: 'https://packages.simplifier.net/de.medizininformatikinitiative.kerndatensatz.medikation/2.0.0-ballot1' },
  { id: 'kbv.basis', version: '1.2.0',
    url: 'https://packages.simplifier.net/kbv.basis/1.2.0' },
  { id: 'kbv.mio.diga', version: '1.0.0-festlegung',
    url: 'https://packages.simplifier.net/kbv.mio.diga/1.0.0-festlegung' },
  { id: 'colonoscopyreport.no', version: '0.7.4',
    url: 'https://packages.simplifier.net/colonoscopyreport.no/0.7.4' },
  { id: 'mimic', version: '0.1.2',
    localTgz: '../fhir-test-cases/validator/mimic/mimic-0.1.2.tgz' },
  // Packages the cases of the official validator suite name (docs/official-test-suite.md).
  { id: 'hl7.fhir.uv.crmi', version: '1.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.uv.crmi/1.0.0' },
  { id: 'hl7.fhir.uv.cqm', version: '1.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.uv.cqm/1.0.0' },
  { id: 'hl7.fhir.us.davinci-pas', version: '2.1.0',
    url: 'https://packages.simplifier.net/hl7.fhir.us.davinci-pas/2.1.0' },
  { id: 'hl7.fhir.us.mcode', version: '1.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.us.mcode/1.0.0' },
  { id: 'hl7.fhir.us.core', version: '4.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.us.core/4.0.0' },
  { id: 'hl7.fhir.us.dental-data-exchange', version: '1.0.0',
    url: 'https://packages.simplifier.net/hl7.fhir.us.dental-data-exchange/1.0.0' },
  { id: 'hl7.fhir.uv.sql-on-fhir', version: '3.0.0-ballot',
    url: 'https://packages2.fhir.org/packages/hl7.fhir.uv.sql-on-fhir/3.0.0-ballot' },
  // The tables the official validator builds cross-version extensions from
  // (fcm createXverResolver reads other/xver-paths-*.json): the package
  // settings.crossVersionPackage names — DEFAULT_CONFIG, the one place it is written.
  crossVersionFixture(),
];

/** The fixture of the cross-version tables: the package `crossVersionPackageOf(settings)` names. */
export function crossVersionFixture(settings?: ValidatorConfig): Pkg {
  const [id, version] = crossVersionPackageOf(settings).split('#') as [string, string];
  return { id, version, keep: ['other'], url: `https://packages.simplifier.net/${id}/${version}` };
}

/**
 * The package tarball, from the local store when present. Remote packages are
 * downloaded once into .cache/fhir-packages/; local ones are read in place.
 */
async function tarballFor(pkg: Pkg): Promise<string> {
  if (pkg.localTgz) {
    const src = join(ROOT, pkg.localTgz);
    if (!existsSync(src)) throw new Error(`local tgz not found: ${src}`);
    return src;
  }
  if (!pkg.url) throw new Error(`${pkg.id}: neither url nor localTgz`);

  const stored = join(TARBALLS, `${pkg.id}@${pkg.version}.tgz`);
  if (existsSync(stored)) return stored;

  console.log(`[prepare-fixtures] downloading ${pkg.id}@${pkg.version} ...`);
  const res = await fetch(pkg.url);
  if (!res.ok) throw new Error(`fetch ${pkg.url} → ${res.status} ${res.statusText}`);
  mkdirSync(TARBALLS, { recursive: true });
  // Write under a temp name first: an interrupted download must not be mistaken
  // for a complete tarball on the next run.
  const partial = `${stored}.partial`;
  await Bun.write(partial, await res.arrayBuffer());
  const mv = Bun.spawnSync(['mv', partial, stored]);
  if (mv.exitCode !== 0) throw new Error(`could not store ${stored}`);
  return stored;
}

async function extractPackage(pkg: Pkg, dest: string): Promise<void> {
  const tgz = await tarballFor(pkg);
  mkdirSync(dest, { recursive: true });
  const tar = Bun.spawnSync(['tar', 'xzf', tgz, '-C', dest]);
  if (tar.exitCode !== 0) {
    throw new Error(`tar failed: ${new TextDecoder().decode(tar.stderr)}`);
  }
}

// The package's own `package.json` (name, version, dependencies) is kept next to the
// schemas: a registry of packages is built from it (docs/canonical-versions.md).
async function ensurePackageJson(pkg: Pkg, out: string): Promise<void> {
  const file = join(out, 'package.json');
  if (existsSync(file)) return;
  try {
    const tar = Bun.spawnSync(['tar', 'xzOf', await tarballFor(pkg), 'package/package.json']);
    if (tar.exitCode === 0) writeFileSync(file, new TextDecoder().decode(tar.stdout));
  } catch {
    // The tarball is gone (a local one from fhir-test-cases) and the schemas are up to
    // date: tests that need the package.json are skipped.
  }
}

// The package's StructureDefinitions as they are written, one per line: tests give them to
// a package manager in memory (fcm `createMemoryManager`), the way the validator gets them
// in use (FHIR-98). The schemas next to them are the cache of translate() for the tests
// that read schemas themselves.
const SD_FILE = 'sd.ndjson';

function translatePackage(srcDir: string, outDir: string): { written: number; skipped: number } {
  mkdirSync(outDir, { recursive: true });
  let written = 0;
  let skipped = 0;
  const definitions: string[] = [];

  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith('.json')) continue;
    if (f === 'package.json' || f.startsWith('.')) continue;

    let sd: StructureDefinition;
    try {
      sd = JSON.parse(readFileSync(join(srcDir, f), 'utf8')) as StructureDefinition;
    } catch {
      continue;
    }
    if (sd.resourceType !== 'StructureDefinition') continue;
    definitions.push(JSON.stringify(sd));
    if (sd.kind === 'primitive-type') {
      skipped++;
      continue; // primitives are hardcoded in the validator
    }

    try {
      const fs = translate(sd);
      const name = sd.id ?? sd.name ?? sd.type;
      writeFileSync(join(outDir, `${name}.fs.json`), `${JSON.stringify(fs, null, 2)}\n`);
      written++;
    } catch (e) {
      console.warn(`[prepare-fixtures] skipped ${sd.id ?? f}: ${(e as Error).message}`);
      skipped++;
    }
  }

  writeFileSync(join(outDir, SD_FILE), `${definitions.join('\n')}\n`);
  return { written, skipped };
}

/**
 * Pick a per-fixture directory name. For core packages (single version) we
 * keep the bare `pkg.id` for backwards compatibility with existing tests
 * that ask for `loadPackageFixtures('hl7.fhir.r4.core')`. For others,
 * suffix with `@version` so multiple versions can coexist.
 */
function fixtureDirName(pkg: Pkg): string {
  const isCore = [
    'hl7.fhir.r4.core@4.0.1',
    'hl7.fhir.r5.core@5.0.0',
    'hl7.fhir.us.core@5.0.1',
  ].includes(`${pkg.id}@${pkg.version}`);
  return isCore ? pkg.id : `${pkg.id}@${pkg.version}`;
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  let fresh = 0;
  let rebuilt = 0;

  for (const pkg of PACKAGES) {
    const dirName = fixtureDirName(pkg);
    const out = join(FIXTURES_ROOT, dirName);
    const found = readVersion(out);

    const kept = (pkg.keep ?? []).every((d) => existsSync(join(out, d)));
    if (!force && found === CONVERTER_VERSION && existsSync(join(out, SD_FILE)) && kept) {
      await ensurePackageJson(pkg, out);
      fresh++;
      continue;
    }

    const why = force
      ? 'forced'
      : found === undefined
        ? existsSync(out)
          ? 'no recorded version'
          : 'missing'
        : found !== CONVERTER_VERSION
          ? `built with converter v${found}`
          : !kept
            ? `no ${pkg.keep?.join(', ')}`
            : `no ${SD_FILE}`;

    const tmp = join(TMP, dirName);
    rmSync(tmp, { recursive: true, force: true });
    await extractPackage(pkg, tmp);

    const srcDir = join(tmp, 'package');
    if (!existsSync(srcDir)) {
      throw new Error(`expected ${srcDir} after extract`);
    }

    // Drop the old output first: a schema the translator no longer emits must not
    // linger. The version is written LAST, so an interrupted run leaves a dir
    // without one and it is rebuilt next time.
    rmSync(out, { recursive: true, force: true });
    const { written, skipped } = translatePackage(srcDir, out);
    for (const d of pkg.keep ?? []) cpSync(join(srcDir, d), join(out, d), { recursive: true });
    await ensurePackageJson(pkg, out);
    writeVersion(out);
    rebuilt++;
    console.log(
      `[prepare-fixtures] ${dirName}: rebuilt (${why}) — ${written} schemas, ${skipped} skipped`,
    );
  }

  rmSync(TMP, { recursive: true, force: true });
  console.log(
    `[prepare-fixtures] ${fresh} up to date, ${rebuilt} rebuilt (converter v${CONVERTER_VERSION})`,
  );
}

if (import.meta.main) await main();
