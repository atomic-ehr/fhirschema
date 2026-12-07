// Preload (bunfig.toml): in this repository `@atomic-ehr/fhirpath` is the source in the
// git submodule `vendor/fhirpath`, not the copy in node_modules. The submodule follows a
// branch of the engine with fixes that are not released to npm yet (README, Development).
//
// Only `bun run` / `bun test` here are affected. The published package depends on the npm
// release named in package.json: when the engine is released, bump that version — and
// this file, the submodule and bunfig.toml can go.
//
// The engine's own dependencies are found in this repository's node_modules, where the
// npm release of the engine brings them.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { plugin } from 'bun';

const entry = join(import.meta.dir, '..', 'vendor', 'fhirpath', 'src', 'index.node.ts');

if (!existsSync(entry)) {
  throw new Error(
    'vendor/fhirpath is empty: run `git submodule update --init` (or clone with --recurse-submodules)',
  );
}

// A virtual module, not `onResolve`: a runtime plugin is not asked to resolve a bare
// specifier that node_modules already answers.
plugin({
  name: 'vendored-fhirpath',
  setup(build) {
    build.module('@atomic-ehr/fhirpath', async () => ({
      exports: await import(entry),
      loader: 'object',
    }));
  },
});
