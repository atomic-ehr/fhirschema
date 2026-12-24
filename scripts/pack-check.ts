// Checks the package as it will be published, not the sources: builds it, packs it, installs
// the tarball into an empty project and imports it in Node.
//
//   bun run pack-check
//
// Bun and the tests read `src` and forgive what Node does not (an import without its
// extension, a file missing from `files`, an entry of `exports` that points nowhere). This is
// the one place where the tarball itself is loaded. It fails with the reason when:
//   - the build or `npm pack` fails;
//   - a file named in `exports` is not in the installed package;
//   - Node cannot import an entry of `exports`, or an entry exports nothing;
//   - `npm ls` reports a problem, or a package of the same family (the package itself and its
//     `@atomic-ehr/*` dependencies) is installed in more than one version.
// Needs `npm`, `node` and the network (the dependencies are installed from the registry).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Manifest = {
  name: string;
  version: string;
  exports: Record<string, Record<string, string>>;
  dependencies?: Record<string, string>;
};
type Listed = { version?: string; dependencies?: Record<string, Listed> };

const root = resolve(import.meta.dir, '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest;

// A failure is thrown, not an exit: the folder the check works in is removed on the way out
// (`finally` below), whatever failed.
class CheckFailed extends Error {}
const fail = (reason: string): never => {
  throw new CheckFailed(reason);
};

/** Runs a command; a command that fails is the failure of the check, with its output. */
function run(command: string, args: string[], cwd: string, what: string): string {
  const done = spawnSync(command, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  if (done.error) fail(`${what}: ${command} could not be started — ${done.error.message}`);
  if (done.status !== 0) {
    fail(`${what}: \`${command} ${args.join(' ')}\` exited with ${done.status}\n${done.stdout}${done.stderr}`);
  }
  return done.stdout;
}

const work = mkdtempSync(join(tmpdir(), 'fhirschema-pack-'));
try {
  run('bun', ['run', 'build'], root, 'build');

  // The tarball goes to the temp folder: nothing is left in the repository.
  const packed = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', work], root, 'pack'),
  ) as { filename: string }[];
  const tarball = packed[0]?.filename;
  if (!tarball) fail('pack: npm pack named no tarball');
  const tarballPath = join(work, tarball as string);
  if (!existsSync(tarballPath)) fail(`pack: ${tarballPath} is not there`);

  // An empty project: only what the tarball and its dependencies bring.
  const app = join(work, 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'pack-check-app', private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', tarballPath], app, 'install');

  // Every file `exports` names is in the installed package.
  const installed = join(app, 'node_modules', ...manifest.name.split('/'));
  for (const [entry, conditions] of Object.entries(manifest.exports)) {
    for (const [condition, file] of Object.entries(conditions)) {
      if (!existsSync(join(installed, file))) {
        fail(`exports: "${entry}" (${condition}) names ${file}, which is not in the package`);
      }
    }
  }

  // Node imports every entry, and each exports something.
  for (const entry of Object.keys(manifest.exports)) {
    const specifier = entry === '.' ? manifest.name : `${manifest.name}/${entry.replace(/^\.\//, '')}`;
    const script = `const m = await import(${JSON.stringify(specifier)}); console.log(Object.keys(m).length);`;
    const names = Number(run('node', ['--input-type=module', '-e', script], app, `import ${specifier}`).trim());
    if (!(names > 0)) fail(`import ${specifier}: the module exports nothing`);
    console.log(`pack-check: node imports ${specifier} (${names} exports)`);
  }

  // `npm ls` exits with an error on a missing or mismatched dependency. One version of each
  // package of the family: two copies of one of them would not share a context.
  const tree = JSON.parse(run('npm', ['ls', '--all', '--json'], app, 'npm ls')) as Listed;
  const family = [manifest.name, ...Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith('@atomic-ehr/'))];
  const versions = new Map<string, Set<string>>(family.map((name) => [name, new Set<string>()]));
  const walk = (node: Listed): void => {
    for (const [name, child] of Object.entries(node.dependencies ?? {})) {
      if (child.version) versions.get(name)?.add(child.version);
      walk(child);
    }
  };
  walk(tree);
  for (const [name, found] of versions) {
    if (found.size === 0) fail(`npm ls: ${name} is not installed`);
    if (found.size > 1) fail(`npm ls: ${name} is installed in ${found.size} versions — ${[...found].join(', ')}`);
    console.log(`pack-check: ${name} ${[...found][0]}`);
  }
  console.log(`pack-check: ${manifest.name}@${manifest.version} packs, installs and loads in Node`);
} catch (error) {
  if (!(error instanceof CheckFailed)) throw error;
  console.error(`pack-check: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
