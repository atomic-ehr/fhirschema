import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { CONVERTER_VERSION, translate } from '../converter/index.js';
import type { FHIRSchema } from '../converter/types.js';
import type { RegistryPackage } from '../validator/registry.js';

type Json = Record<string, unknown>;

/**
 * The schemas of one unpacked FHIR package (`<dir>/package`): every StructureDefinition,
 * translated. With `cacheDir` the translation is kept on disk — the R4 core takes ~2 s to
 * translate and ~0.3 s to read back. The cache is per package directory and converter
 * version and holds a hash of the package's definitions: a package edited in place
 * (`#current`, a local build) is translated again, not served stale.
 */
export function loadPackageSchemas(dir: string, cacheDir?: string): RegistryPackage {
  const root = join(dir, 'package');
  const packageJson = readFileSync(join(root, 'package.json'), 'utf8');
  const meta = JSON.parse(packageJson) as Json;
  const name = String(meta.name);
  const version = String(meta.version);
  const dependencies = (meta.dependencies ?? {}) as Record<string, string>;
  const files = structureDefinitionFiles(root);
  const texts = files.map((file) => readFileSync(join(root, file), 'utf8'));
  const cache = cacheDir && join(cacheDir, cacheName(dir, name, version));
  let hash: string | undefined;
  if (cache) {
    const h = createHash('sha256').update(packageJson);
    for (const [i, file] of files.entries()) h.update(`\u0000${file}\u0000${texts[i]}`);
    hash = h.digest('hex');
    if (existsSync(cache)) {
      const kept = JSON.parse(readFileSync(cache, 'utf8')) as {
        hash?: string;
        schemas?: FHIRSchema[];
      };
      if (kept.hash === hash && kept.schemas) {
        return { name, version, dependencies, schemas: kept.schemas };
      }
    }
  }
  const schemas: FHIRSchema[] = [];
  for (const text of texts) {
    // A definition the converter cannot read is left out, as if the package lacked it:
    // data that needs it gets "unknown profile", not a crash of the whole run.
    try {
      schemas.push(translate(JSON.parse(text)));
    } catch {}
  }
  if (cache && cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    // Written aside and renamed: a reader never sees half a file.
    const tmp = `${cache}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ hash, schemas }));
    renameSync(tmp, cache);
  }
  return { name, version, dependencies, schemas };
}

// One cache file per package directory: two directories with the same name#version (a
// published package and a local build of it) do not share one.
function cacheName(dir: string, name: string, version: string): string {
  const where = createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 12);
  return `${name}#${version}.${where}.v${CONVERTER_VERSION}.json`;
}

// `.index.json` names the type of every file, so 4000 value sets of a terminology package
// are not opened to find its 30 profiles.
function structureDefinitionFiles(root: string): string[] {
  const index = join(root, '.index.json');
  if (existsSync(index)) {
    const files = (JSON.parse(readFileSync(index, 'utf8')) as { files?: Json[] }).files ?? [];
    return files
      .filter((f) => f.resourceType === 'StructureDefinition')
      .map((f) => String(f.filename));
  }
  return readdirSync(root).filter(
    (f) => f.startsWith('StructureDefinition-') && f.endsWith('.json'),
  );
}
