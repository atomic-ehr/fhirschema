// The parser of FSH: a syntax error is reported on every run, also when the file is taken
// from the parse cache; SUSHI's own classes and logger are left as they were.
import { beforeAll, describe, expect, test } from 'bun:test';
import { sushiR5ForR4 } from '../../src/fsh/packages';
import { createFshParser, type FshParser, loadSushi } from '../../src/fsh/parse';

const BROKEN = 'Profile: P\nParent: Patient\n* name 0..1 ???\n\nInstance: I\nInstanceOf: P\n';

describe('FSH parser', () => {
  // biome-ignore lint/suspicious/noExplicitAny: SUSHI is untyped
  let sushi: any;
  let parser: FshParser;
  beforeAll(async () => {
    sushi = await import('fsh-sushi');
    parser = await createFshParser();
  });

  test('a syntax error comes back when the same text is parsed again', () => {
    const files = [{ path: 'broken.fsh', content: BROKEN }];
    const first = parser.parse(files).errors;
    expect(first).toEqual([
      { message: expect.stringContaining("extraneous input '???'"), file: 'broken.fsh', line: 3 },
    ]);
    expect(parser.parse(files).errors).toEqual(first);
  });

  test('an error in a RuleSet with parameters comes back on every run', () => {
    const files = [
      {
        path: 'params.fsh',
        content:
          'RuleSet: Card(path, card)\n* {path} {card} ???\n\nProfile: P\nParent: Patient\n* insert Card(name, 1..1)\n',
      },
    ];
    const first = parser.parse(files).errors;
    expect(first.length).toBeGreaterThan(0);
    expect(first.some((e) => e.message.includes('parameterized RuleSet Card'))).toBe(true);
    expect(parser.parse(files).errors).toEqual(first);
  });

  test('a RuleSet with parameters inserts the same rules from the kept parse', () => {
    const content =
      'RuleSet: Card(path, card)\n* {path} {card}\n\nProfile: P\nParent: Patient\n* insert Card(name, 1..1)\n* insert Card(gender, 1..1)\n';
    const rules = () =>
      [...parser.parse([{ path: 'ok.fsh', content }]).docs[0].profiles.values()][0].rules.map(
        (r: { path?: string; min?: unknown; max?: unknown }) => `${r.path} ${r.min}..${r.max}`,
      );
    const first = rules();
    expect(first).toEqual(['name 1..1', 'gender 1..1']);
    expect(rules()).toEqual(first);
  });

  test('a fixed file is parsed again and has no errors', () => {
    parser.parse([{ path: 'fixed.fsh', content: BROKEN }]);
    const fixed = BROKEN.replace(' ???', '');
    expect(parser.parse([{ path: 'fixed.fsh', content: fixed }]).errors).toEqual([]);
  });

  test("SUSHI's importer and logger are left as they were", () => {
    const parseDoc = sushi.sushiImport.FSHImporter.prototype.parseDoc;
    const level = sushi.utils.logger.level;
    const silent = sushi.utils.logger.transports.map((t: { silent?: boolean }) => t.silent);
    sushi.utils.errorsAndWarnings.reset();
    parser.parse([{ path: 'other.fsh', content: BROKEN }]);
    expect(sushi.sushiImport.FSHImporter.prototype.parseDoc).toBe(parseDoc);
    expect(sushi.utils.logger.level).toBe(level);
    expect(sushi.utils.logger.transports.map((t: { silent?: boolean }) => t.silent)).toEqual(
      silent,
    );
    expect(sushi.utils.errorsAndWarnings.errors).toEqual([]);
  });

  test('two parsers do not share their cache', async () => {
    const other = await createFshParser();
    parser.parse([{ path: 'shared.fsh', content: BROKEN }]);
    expect(other.parse([{ path: 'shared.fsh', content: BROKEN }]).errors).toHaveLength(1);
  });
});

// Loading SUSHI (FHIR-108): only "the module is not installed" is told as "install SUSHI";
// any other failure comes out as itself, as the cause.
describe('loading SUSHI', () => {
  const missing = (specifier: string) =>
    Object.assign(new Error(`Cannot find package '${specifier}'`), {
      code: 'ERR_MODULE_NOT_FOUND',
      specifier,
    });

  test('not installed: the error says to install it', async () => {
    const error = await loadSushi(async (s) => {
      throw missing(s);
    }).catch((e: Error) => e);
    expect((error as Error).message).toBe(
      'Reading FSH needs SUSHI: install the optional dependency `fsh-sushi`',
    );
    expect(((error as Error).cause as { specifier?: string }).specifier).toBe('fsh-sushi');
  });

  test('installed, but failing to load: that failure, as the cause', async () => {
    const broken = new SyntaxError('Unexpected token in fsh-sushi/dist/index.js');
    const error = (await loadSushi(async () => {
      throw broken;
    }).catch((e: Error) => e)) as Error;
    expect(error.message).toContain('SUSHI is installed, but fsh-sushi failed to load');
    expect(error.message).toContain('Unexpected token');
    expect(error.cause).toBe(broken);
  });

  test('a module SUSHI imports is missing: not told as "install SUSHI"', async () => {
    const inner = missing('antlr4');
    const error = (await loadSushi(async () => {
      throw inner;
    }).catch((e: Error) => e)) as Error;
    expect(error.message).not.toContain('install the optional dependency');
    expect(error.cause).toBe(inner);
  });

  test('installed: both modules come back', async () => {
    const [sushi, common] = await loadSushi();
    expect(sushi).toHaveProperty('utils');
    expect(common).toBeDefined();
  });

  // What this code takes from SUSHI is not promised by SUSHI: a version without one of the
  // names is told by that name when SUSHI is loaded (FHIR-111, hack 43).
  describe('a SUSHI without a name this code takes from it', () => {
    // biome-ignore lint/suspicious/noExplicitAny: SUSHI is untyped at this boundary on purpose
    type Mod = any;
    let main: Mod;
    let common: Mod;
    beforeAll(async () => {
      main = await import('fsh-sushi');
      common = await import('fsh-sushi/dist/fhirtypes/common.js');
    });
    const loader =
      (change: { main?: (m: Mod) => Mod; common?: (m: Mod) => Mod }) => async (s: string) =>
        s === 'fsh-sushi'
          ? (change.main?.({ ...main }) ?? main)
          : (change.common?.({ ...common }) ?? common);
    const message = (act: Promise<unknown>) =>
      act.then(
        () => 'no error',
        (e: Error) => e.message,
      );

    test('a name of the main module: the error names it and the version of SUSHI', async () => {
      const without = loader({
        main: (m) => ({ ...m, utils: { ...m.utils, switchToSecretLogger: undefined } }),
      });
      expect(await message(loadSushi(without))).toBe(
        `Reading FSH: SUSHI ${main.utils.getLocalSushiVersion()} has no utils.switchToSecretLogger in fsh-sushi — fhirschema cannot read FSH with this version of SUSHI`,
      );
    });

    test('a name of fhirtypes/common, and a SUSHI that does not say its version', async () => {
      const without = loader({
        main: (m) => ({ ...m, utils: { ...m.utils, getLocalSushiVersion: undefined } }),
        common: (m) => ({ ...m, applyInsertRules: undefined }),
      });
      expect(await message(loadSushi(without))).toBe(
        'Reading FSH: SUSHI of an unknown version has no applyInsertRules in fsh-sushi/dist/fhirtypes/common.js — fhirschema cannot read FSH with this version of SUSHI',
      );
    });

    test('a method of the importer this code calls or wraps: told when SUSHI is loaded', async () => {
      // A SUSHI whose importer has no `parseDoc` (this code wraps it) or no `import`.
      const without = (method: string) =>
        loader({
          main: (m) => {
            class Importer extends m.sushiImport.FSHImporter {}
            Object.defineProperty(Importer.prototype, method, { value: undefined });
            return { ...m, sushiImport: { ...m.sushiImport, FSHImporter: Importer } };
          },
        });
      for (const method of ['parseDoc', 'import']) {
        expect(await message(loadSushi(without(method)))).toBe(
          `Reading FSH: SUSHI ${main.utils.getLocalSushiVersion()} has no sushiImport.FSHImporter.prototype.${method} in fsh-sushi — fhirschema cannot read FSH with this version of SUSHI`,
        );
      }
    });

    test('the R5 definitions for R4 are asked for only when they are needed, and never taken for granted', async () => {
      const none = loader({ main: (m) => ({ ...m, fhirdefs: {} }) });
      // An R5 project does not need them: a SUSHI without them reads it.
      expect(await sushiR5ForR4('5.0.0', none)).toBeUndefined();
      expect(await message(sushiR5ForR4('4.0.1', none))).toContain(
        'has no fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4 in fsh-sushi',
      );
      for (const given of [[], 'Base']) {
        const odd = loader({
          main: (m) => ({ ...m, fhirdefs: { R5_DEFINITIONS_NEEDED_IN_R4: given } }),
        });
        expect(await message(sushiR5ForR4('4.0.1', odd))).toContain(
          'fhirdefs.R5_DEFINITIONS_NEEDED_IN_R4 of SUSHI is not a list of definitions',
        );
      }
    });

    test('the R5 definitions come the one way SUSHI is loaded: a failure is told as itself', async () => {
      const broken = new SyntaxError('Unexpected token in fsh-sushi/dist/index.js');
      const failing = async () => {
        throw broken;
      };
      const text = await message(sushiR5ForR4('4.0.1', failing));
      expect(text).toContain('SUSHI is installed, but fsh-sushi failed to load');
      expect(text).not.toContain('install the optional dependency');
      const absent = async (s: string) => {
        throw missing(s);
      };
      expect(await message(sushiR5ForR4('4.0.1', absent))).toBe(
        'Reading FSH needs SUSHI: install the optional dependency `fsh-sushi`',
      );
    });
  });
});
