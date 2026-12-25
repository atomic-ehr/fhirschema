// The dependency packages of FSH, read from an unpacked package directory as packages fcm
// takes in memory; the key of the translation cache follows their files.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { createFshValidator, DEFAULT_FSH_OPTIONS, toDifferential } from '../../src/fsh/index';
import { loadPackages, packageNames, packagesKey, sushiR5ForR4 } from '../../src/fsh/packages';

const sd = (url: string, name = 'A') => ({
  resourceType: 'StructureDefinition',
  url,
  name,
  id: name.toLowerCase(),
  type: name,
  kind: 'logical',
  abstract: false,
  derivation: 'specialization',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
  differential: { element: [{ id: name, path: name }] },
});

describe('FSH dependency packages', () => {
  let home: string;
  const write = (id: string, json: object, deps: Record<string, string> = {}) => {
    const [name, version] = id.split('#');
    const root = join(home, id, 'package');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name, version, dependencies: deps }),
    );
    writeFileSync(join(root, 'StructureDefinition-A.json'), JSON.stringify(json));
  };
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fsh-packages-'));
    write('core.local#1.0.0', sd('http://core.local/StructureDefinition/Patient', 'Patient'));
    write('example.local#current', sd('http://example.local/A', 'MyThing'), {
      'core.local': '1.0.0',
    });
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('dependencies are followed; a missing one is an error naming it', () => {
    const packages = loadPackages(['example.local#current'], 'core.local', home);
    expect(packages.map((p) => `${p.name}#${p.version}`)).toEqual(['example.local#current']);
    expect(() => loadPackages(['no.such#1.0.0'], 'core.local', home)).toThrow('no.such#1.0.0');
    const both = loadPackages(['core.local#1.0.0', 'example.local#current'], 'x', home);
    expect(both.map((p) => p.name)).toEqual(['core.local', 'example.local']);
  });

  test('a package is what fcm takes in memory: found by url, with its package', async () => {
    const fcm = createMemoryManager({
      packages: loadPackages(['example.local#current'], 'core.local', home),
    });
    const entry = await fcm.resolveEntry('http://example.local/A');
    expect(entry).toMatchObject({
      resourceType: 'StructureDefinition',
      package: { name: 'example.local', version: 'current' },
    });
    expect(((await fcm.read(entry)) as { name: string }).name).toBe('MyThing');
    // The errors are fcm's own, by code.
    await expect(fcm.read({ ...entry, id: 'elsewhere' })).rejects.toMatchObject({
      code: 'INVALID_REFERENCE',
    });
    await expect(fcm.resolveEntry('http://example.local/Z')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('a bare name is found by name, id or the tail of the url', () => {
    const urlOf = packageNames(loadPackages(['example.local#current'], 'core.local', home), 'x');
    expect(urlOf('MyThing')?.url).toBe('http://example.local/A');
    expect(urlOf('mything')?.url).toBe('http://example.local/A');
    expect(urlOf('http://other/Z')).toEqual({ url: 'http://other/Z', others: [] });
    expect(urlOf('Nothing')).toBeUndefined();
  });

  test('a name defined more than once: the nearest to the FSH is taken, and those as near are told', () => {
    const pkg = (id: string, urls: string[], dependencies: Record<string, string> = {}) => {
      const [name, version] = id.split('#');
      return {
        name,
        version,
        dependencies,
        root: `virtual:${name}`,
        files: [],
        resources: urls.map((url) => ({ url, name: 'Thing', id: `thing-of-${name}` })),
      };
    };
    const top = pkg('top#1.0.0', ['http://top/Thing'], { deep: '1.0.0' });
    const deep = pkg('deep#1.0.0', ['http://deep/Thing']);
    const side = pkg('side#1.0.0', ['http://side/Thing']);
    const std = pkg('std#1.0.0', ['http://std/Thing']);
    const all = [std, deep, side, top] as never;

    // What the FSH names itself is nearer than what that depends on, whatever the order of
    // the packages; a package loaded by default is the farthest.
    const direct = packageNames(all, 'core', ['std#1.0.0'], ['top#1.0.0']);
    expect(direct('Thing')).toEqual({ url: 'http://top/Thing', package: 'top#1.0.0', others: [] });
    const below = packageNames(all, 'core', ['std#1.0.0'], ['side#1.0.0']);
    expect(below('Thing')?.url).toBe('http://side/Thing');
    const onlyStd = packageNames([std] as never, 'core', ['std#1.0.0'], []);
    expect(onlyStd('Thing')).toEqual({ url: 'http://std/Thing', package: 'std#1.0.0', others: [] });
    // A default package that is a dependency of a dependency too is still the farthest.
    const stdBelow = pkg('top#1.0.0', [], { std: '1.0.0', deep: '1.0.0' });
    expect(
      packageNames([std, deep, stdBelow] as never, 'core', ['std#1.0.0'], ['top#1.0.0'])('Thing'),
    ).toEqual({
      url: 'http://deep/Thing',
      package: 'deep#1.0.0',
      others: [],
    });

    // Two as near: the first in the order the FSH names them — not the order of the packages
    // (`side` stands before `top` there) — and the other is told.
    const two = packageNames(all, 'core', ['std#1.0.0'], ['top#1.0.0', 'side#1.0.0']);
    expect(two('Thing')).toEqual({
      url: 'http://top/Thing',
      package: 'top#1.0.0',
      others: [{ url: 'http://side/Thing', package: 'side#1.0.0' }],
    });
    const twoBack = packageNames(all, 'core', ['std#1.0.0'], ['side#1.0.0', 'top#1.0.0']);
    expect(twoBack('Thing')?.url).toBe('http://side/Thing');
    // One package that defines the name twice is two definitions too; the same url is one.
    const twice = pkg('twice#1.0.0', ['http://twice/A', 'http://twice/B', 'http://twice/A']);
    expect(packageNames([twice] as never, 'core', [], ['twice#1.0.0'])('Thing')).toEqual({
      url: 'http://twice/A',
      package: 'twice#1.0.0',
      others: [{ url: 'http://twice/B', package: 'twice#1.0.0' }],
    });
    // The id and the tail of the url find the same definition: one, not three.
    expect(direct('thing-of-top')?.others).toEqual([]);
  });

  test('a url held by a nearer and a farther package is the url of the nearer one', () => {
    const pkg = (id: string, urls: string[], dependencies: Record<string, string> = {}) => {
      const [name, version] = id.split('#');
      return {
        name,
        version,
        dependencies,
        root: `virtual:${name}`,
        files: [],
        resources: urls.map((url) => ({ url, name: 'Thing', id: `thing-of-${name}` })),
      };
    };
    // The same definition A in a default package and in the one the FSH names; B below it.
    const std = pkg('std#1.0.0', ['http://a/Thing']);
    const top = pkg('top#1.0.0', ['http://a/Thing'], { deep: '1.0.0' });
    const deep = pkg('deep#1.0.0', ['http://b/Thing']);
    for (const order of [
      [std, top, deep],
      [deep, top, std],
    ]) {
      expect(packageNames(order as never, 'core', ['std#1.0.0'], ['top#1.0.0'])('Thing')).toEqual({
        url: 'http://a/Thing',
        package: 'top#1.0.0',
        others: [],
      });
    }
  });

  test('a default package the FSH names itself is as near as any other it names', () => {
    const pkg = (id: string, url: string, dependencies: Record<string, string> = {}) => {
      const [name, version] = id.split('#');
      return {
        name,
        version,
        dependencies,
        root: `virtual:${name}`,
        files: [],
        resources: [{ url, name: 'Thing', id: `thing-of-${name}` }],
      };
    };
    const std = pkg('std#1.0.0', 'http://std/Thing');
    const top = pkg('top#1.0.0', 'http://top/Thing', { deep: '1.0.0' });
    const deep = pkg('deep#1.0.0', 'http://deep/Thing');
    const all = [std, deep, top] as never;
    // Named by the FSH beside `top`: the two are as near, and what `top` depends on is not
    // nearer than the package the FSH asked for.
    expect(packageNames(all, 'core', ['std#1.0.0'], ['std#1.0.0', 'top#1.0.0'])('Thing')).toEqual({
      url: 'http://std/Thing',
      package: 'std#1.0.0',
      others: [{ url: 'http://top/Thing', package: 'top#1.0.0' }],
    });
    // Named alone: it answers, not the packages nobody named.
    expect(packageNames(all, 'core', ['std#1.0.0'], ['std#1.0.0'])('Thing')?.url).toBe(
      'http://std/Thing',
    );
  });

  test('among packages equally near the order is the one the FSH names them in, not the one they are loaded in', () => {
    const pkg = (id: string, url: string) => {
      const [name, version] = id.split('#');
      return {
        name,
        version,
        dependencies: {},
        root: `virtual:${name}`,
        files: [],
        resources: [{ url, name: 'Thing', id: `thing-of-${name}` }],
      };
    };
    const std = pkg('std#1.0.0', 'http://std/Thing');
    const top = pkg('top#1.0.0', 'http://top/Thing');
    // A default package is loaded before the dependencies, also when the FSH names it last.
    const loaded = [std, top] as never;
    expect(
      packageNames(loaded, 'core', ['std#1.0.0'], ['top#1.0.0', 'std#1.0.0'])('Thing'),
    ).toEqual({
      url: 'http://top/Thing',
      package: 'top#1.0.0',
      others: [{ url: 'http://std/Thing', package: 'std#1.0.0' }],
    });
    expect(
      packageNames(loaded, 'core', ['std#1.0.0'], ['std#1.0.0', 'top#1.0.0'])('Thing')?.url,
    ).toBe('http://std/Thing');
    // Without the list of what the FSH names, the order of the packages is all there is.
    expect(packageNames([top, std] as never, 'core')('Thing')?.url).toBe('http://top/Thing');
    expect(packageNames([std, top] as never, 'core')('Thing')?.url).toBe('http://std/Thing');
  });

  test('a type of the core is a definition of the core packages, not of a dependency under its address', () => {
    const CORE = 'http://hl7.org/fhir/StructureDefinition/';
    const pkg = (name: string, resources: { url: string; name: string; id: string }[]) => ({
      name,
      version: '1.0.0',
      dependencies: {},
      root: `virtual:${name}`,
      files: [],
      resources,
    });
    const core = pkg('core', [{ url: `${CORE}Patient`, name: 'Patient', id: 'Patient' }]);
    const r5 = pkg('r5like', [{ url: `${CORE}Base`, name: 'Base', id: 'Base' }]);
    // `top` puts its own definition under the address of the core; `side` names another.
    const top = pkg('top', [{ url: `${CORE}Thing`, name: 'Thing', id: 'Thing' }]);
    const side = pkg('side', [{ url: 'http://side/Thing', name: 'Thing', id: 'thing' }]);
    const names = packageNames(
      [core, r5, top, side] as never,
      ['core', 'r5like'],
      ['core#1.0.0', 'r5like#1.0.0'],
      ['top#1.0.0', 'side#1.0.0'],
    );
    expect(names('Patient')).toEqual({ url: `${CORE}Patient`, others: [] });
    // What stands in for the core (the R5 definitions of SUSHI) is the core too.
    expect(names('Base')).toEqual({ url: `${CORE}Base`, others: [] });
    // Not a type of the core: two definitions as near, one taken and the other told.
    expect(names('Thing')).toEqual({
      url: `${CORE}Thing`,
      package: 'top#1.0.0',
      others: [{ url: 'http://side/Thing', package: 'side#1.0.0' }],
    });
  });

  test('SUSHI gives an R4 project Base from R5, as a package of its own; R5 has its own', async () => {
    const r4 = await sushiR5ForR4('4.0.1');
    expect(r4 && `${r4.name}#${r4.version}`).toBe('sushi-r5forR4#1.0.0');
    expect(r4?.resources.map((sd) => sd.id)).toContain('Base');
    expect(r4?.resources.some((sd) => '_timeTraveler' in sd)).toBe(false);
    expect(await sushiR5ForR4('4.3.0')).toBeDefined();
    expect(await sushiR5ForR4('5.0.0')).toBeUndefined();
  });
  test('an edited package or another directory gets another cache key', () => {
    const key = () => packagesKey(loadPackages(['example.local#current'], 'core.local', home));
    const before = key();
    expect(key()).toBe(before);
    write('example.local#current', sd('http://example.local/B', 'MyThingWithALongerName'), {
      'core.local': '1.0.0',
    });
    expect(key()).not.toBe(before);
    const other = join(home, 'copy');
    mkdirSync(join(other, 'example.local#current', 'package'), { recursive: true });
    writeFileSync(
      join(other, 'example.local#current', 'package', 'package.json'),
      JSON.stringify({ name: 'example.local', version: 'current' }),
    );
    expect(packagesKey(loadPackages(['example.local#current'], 'x', other))).not.toBe(key());
  });
});

// The FSH over a small set of packages: a core of its own, configured as the default package.
describe('FSH: definitions come from fcm', () => {
  const C = 'http://hl7.org/fhir/StructureDefinition/';
  let home: string;
  const def = (url: string, type: string, rows: object[], extra: object = {}) => ({
    resourceType: 'StructureDefinition',
    url,
    name: type,
    id: type.toLowerCase(),
    type,
    kind: 'resource',
    abstract: false,
    derivation: 'specialization',
    status: 'active',
    differential: { element: [{ id: type, path: type }, ...rows] },
    ...extra,
  });
  const row = (path: string, min: number) => ({
    id: path,
    path,
    min,
    max: '1',
    type: [{ code: 'string' }],
  });
  const write = (id: string, sds: object[], deps: Record<string, string> = {}) => {
    const [name, version] = id.split('#');
    const root = join(home, id, 'package');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name, version, dependencies: deps }),
    );
    sds.forEach((sd, i) => {
      writeFileSync(join(root, `StructureDefinition-${i}.json`), JSON.stringify(sd));
    });
  };
  const validator = (fhirVersion: string, dependencies: string[] = []) =>
    createFshValidator({
      packagesDir: home,
      cacheDir: false,
      fhirVersion,
      dependencies,
      settings: {
        defaultPackages: { '4.0': ['core.local#1.0.0'], '5.0': ['core.local#1.0.0'] },
      },
    });
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fsh-fcm-'));
    write('core.local#1.0.0', [def(`${C}string`, 'string', [], { kind: 'primitive-type' })]);
    // X in two versions: `a` is required in 1.0.0 only.
    // `c` is in 2.0.0 only.
    const x = (version: string, min: number, more: object[] = []) =>
      def('http://lib/X', 'X', [row('X.id', 0), row('X.a', min), row('X.b', 0), ...more], {
        version,
      });
    write('lib.a#1.0.0', [x('1.0.0', 1)]);
    write('lib.a#2.0.0', [x('2.0.0', 0, [row('X.c', 0)])]);
    write('other#1.0.0', [], { 'lib.a': '1.0.0' });
    write(
      'dep.b#1.0.0',
      [def('http://dep.b/Thing', 'Thing', [], { baseDefinition: 'http://lib/X' })],
      { 'lib.a': '2.0.0' },
    );
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('a base without a version is the one its package depends on, not the first loaded', async () => {
    const v = await validator('4.0.1', ['other#1.0.0', 'dep.b#1.0.0']);
    // lib.a#1.0.0 comes first (through `other`), dep.b depends on 2.0.0.
    expect(v.packages.indexOf('lib.a#1.0.0')).toBeLessThan(v.packages.indexOf('lib.a#2.0.0'));
    const r = await v.validate('Instance: t\nInstanceOf: http://dep.b/Thing\n* b = "x"\n');
    expect(r.errors).toEqual([]);
    expect(r.instances[0]?.result.issues).toEqual([]);
  });

  test('the compiler takes the base its package depends on too, as the validator does', async () => {
    const v = await validator('4.0.1', ['other#1.0.0', 'dep.b#1.0.0']);
    // `c` is only in lib.a#2.0.0, the version dep.b depends on.
    const r = await v.validate('Instance: t\nInstanceOf: http://dep.b/Thing\n* c = "x"\n');
    expect(r.errors).toEqual([]);
    expect(r.instances[0]?.resource).toEqual({ resourceType: 'Thing', id: 't', c: 'x' });
    expect(r.instances[0]?.result.issues).toEqual([]);
  });

  test('a name that two dependencies define equally near: one is taken and the run says so', async () => {
    // Two types of their own that share a name: the type of a definition is asked by name
    // too, so two definitions of one type would be ambiguous whatever the FSH writes.
    const thing = (url: string, type: string) =>
      def(url, type, [row(`${type}.id`, 0), row(`${type}.b`, 0)], { name: 'Thing' });
    write('one#1.0.0', [thing('http://one/Thing', 'ThingOne')]);
    write('two#1.0.0', [thing('http://two/Thing', 'ThingTwo')]);
    const fsh = 'Instance: t\nInstanceOf: Thing\n* b = "x"\n';

    const both = await (await validator('4.0.1', ['one#1.0.0', 'two#1.0.0'])).validate(fsh);
    expect(both.errors).toEqual([]);
    expect(both.warnings.map((w) => w.message)).toEqual([
      'Thing names 2 definitions: http://one/Thing (one#1.0.0) is taken; also http://two/Thing (two#1.0.0) — write the url, or an Alias for it, to choose',
    ]);
    // The order of the dependencies is the order of the choice, and it is said either way.
    const turned = await (await validator('4.0.1', ['two#1.0.0', 'one#1.0.0'])).validate(fsh);
    expect(turned.warnings.map((w) => w.message.split(';')[0])).toEqual([
      'Thing names 2 definitions: http://two/Thing (two#1.0.0) is taken',
    ]);
    // What the FSH names itself is nearer than what that depends on: taken, and nothing to say.
    write('deep#1.0.0', [thing('http://deep/Thing', 'ThingDeep')]);
    write('top#1.0.0', [thing('http://top/Thing', 'ThingTop')], { deep: '1.0.0' });
    const nearest = await (await validator('4.0.1', ['top#1.0.0'])).validate(fsh);
    expect(nearest.warnings).toEqual([]);
    expect(nearest.instances[0]?.resource).toMatchObject({ resourceType: 'ThingTop' });
    // A name one definition answers, and a url, say nothing.
    const one = await (await validator('4.0.1', ['one#1.0.0'])).validate(fsh);
    expect(one.warnings).toEqual([]);
    const byUrl = await (await validator('4.0.1', ['one#1.0.0', 'two#1.0.0'])).validate(
      'Instance: t\nInstanceOf: http://two/Thing\n* b = "x"\n',
    );
    expect(byUrl.warnings).toEqual([]);
  });

  test('the file cache is keyed by the dependencies of the packages too', async () => {
    // A home of its own: dep.b changes its dependency between the runs.
    const dir = mkdtempSync(join(tmpdir(), 'fsh-fcm-cache-'));
    cpSync(home, dir, { recursive: true });
    const cacheDir = join(dir, '.cache');
    const both = join(dir, 'both#1.0.0', 'package');
    mkdirSync(both, { recursive: true });
    writeFileSync(
      join(both, 'package.json'),
      JSON.stringify({ name: 'both', version: '1.0.0', dependencies: { 'lib.a': '2.0.0' } }),
    );
    const run = () =>
      createFshValidator({
        packagesDir: dir,
        cacheDir,
        fhirVersion: '4.0.1',
        dependencies: ['other#1.0.0', 'dep.b#1.0.0', 'both#1.0.0'],
        settings: { defaultPackages: { '4.0': ['core.local#1.0.0'] } },
      }).then((v) => v.validate('Instance: t\nInstanceOf: http://dep.b/Thing\n* c = "x"\n'));
    try {
      const first = await run();
      expect(first.errors).toEqual([]);
      expect(first.instances[0]?.result.issues).toEqual([]);
      // Only the dependency of dep.b changes: the same packages, in the same order.
      writeFileSync(
        join(dir, 'dep.b#1.0.0', 'package', 'package.json'),
        JSON.stringify({ name: 'dep.b', version: '1.0.0', dependencies: { 'lib.a': '1.0.0' } }),
      );
      const second = await run();
      // lib.a#1.0.0 has no `c` and requires `a`: the compiler and the validator both see it.
      expect(second.errors).toEqual([
        {
          message: 'The element or path you referenced does not exist: c',
          file: 'input.fsh',
          line: 3,
        },
      ]);
      expect(second.instances[0]?.result.issues.map((i) => i.code)).toEqual(['fs301']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a Logical needs Base: R4 has it from SUSHI, without it the FSH has an error', async () => {
    const fsh = 'Logical: MyModel\n* name 0..1 string "Name"\n';
    expect((await (await validator('4.0.1')).validate(fsh)).errors).toEqual([]);
    expect((await (await validator('5.0.0')).validate(fsh)).errors).toEqual([
      { message: 'MyModel: Parent Base is not found', file: 'input.fsh', line: 1 },
    ]);
  });

  test('the version of FHIR is an option: without it the one of DEFAULT_FSH_OPTIONS', async () => {
    expect(DEFAULT_FSH_OPTIONS).toEqual({ fhirVersion: '4.0.1', r5DefinitionsForR4: true });
    const over = (defaultPackages: Record<string, string[]>, fhirVersion?: string) =>
      createFshValidator({
        packagesDir: home,
        cacheDir: false,
        settings: { defaultPackages },
        ...(fhirVersion === undefined ? {} : { fhirVersion }),
      });
    const fsh = 'Logical: MyModel\n* name 0..1 string "Name"\n';
    // Only an R4 project gets `Base` from SUSHI: the FSH compiles, so the project is R4.
    expect((await (await over({ '4.0': ['core.local#1.0.0'] })).validate(fsh)).errors).toEqual([]);
    // The packages of another version are not the ones asked for.
    await expect(over({ '5.0': ['core.local#1.0.0'] })).rejects.toThrow(
      'No default packages for FHIR 4.0.1 in the configuration',
    );
    await expect(over({ '4.0': ['core.local#1.0.0'] }, '5.0.0')).rejects.toThrow(
      'No default packages for FHIR 5.0.0 in the configuration',
    );
    // What the compiler writes into a StructureDefinition is the same default.
    const schema = {
      url: 'http://x/StructureDefinition/T',
      name: 'T',
      type: 'T',
      kind: 'resource',
    };
    expect(toDifferential(schema as never).fhirVersion).toBe('4.0.1');
    expect(toDifferential(schema as never, { fhirVersion: '5.0.0' }).fhirVersion).toBe('5.0.0');
  });

  test('the R5 definitions of SUSHI are an option: on by default, off — only the packages asked for', async () => {
    const fsh = 'Logical: MyModel\n* name 0..1 string "Name"\n';
    const over = (r5DefinitionsForR4?: unknown) =>
      createFshValidator({
        packagesDir: home,
        cacheDir: false,
        fhirVersion: '4.0.1',
        settings: { defaultPackages: { '4.0': ['core.local#1.0.0'] } },
        ...(r5DefinitionsForR4 === undefined
          ? {}
          : { r5DefinitionsForR4: r5DefinitionsForR4 as boolean }),
      });
    expect(DEFAULT_FSH_OPTIONS.r5DefinitionsForR4).toBe(true);
    expect((await (await over()).validate(fsh)).errors).toEqual([]);
    expect((await (await over(true)).validate(fsh)).errors).toEqual([]);
    // Without them an R4 project has no `Base`, as an R5 project over these packages has none.
    expect((await (await over(false)).validate(fsh)).errors).toEqual([
      { message: 'MyModel: Parent Base is not found', file: 'input.fsh', line: 1 },
    ]);
    // Not a guess for a value that is neither.
    await expect(over('no')).rejects.toThrow('r5DefinitionsForR4 }) is true or false, got "no"');
    await expect(over(0)).rejects.toThrow('is true or false, got 0');
    // The default is for an option that is not given: `null` is given, and is neither.
    await expect(over(null)).rejects.toThrow('is true or false, got null');
  });

  test('translations kept in files are of the packages that were loaded: with and without the R5 definitions', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'fsh-r5-cache-'));
    const fsh = 'Profile: MyThing\nParent: X\n';
    const over = (r5DefinitionsForR4: boolean) =>
      createFshValidator({
        packagesDir: home,
        cacheDir,
        fhirVersion: '4.0.1',
        dependencies: ['lib.a#1.0.0'],
        settings: { defaultPackages: { '4.0': ['core.local#1.0.0'] } },
        r5DefinitionsForR4,
      });
    const keys = () =>
      new Set(
        readdirSync(cacheDir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => (JSON.parse(readFileSync(join(cacheDir, f), 'utf8')) as { key: string }).key)
          .map((key) => (JSON.parse(key) as unknown[])[0]),
      );
    await (await over(true)).validate(fsh);
    const withR5 = keys();
    expect(withR5.size).toBe(1);
    await (await over(false)).validate(fsh);
    // Another set of packages is another namespace: nothing of one answers for the other.
    expect(keys().size).toBe(2);
    rmSync(cacheDir, { recursive: true, force: true });
  });
});
