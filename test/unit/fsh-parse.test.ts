// The parser of FSH: a syntax error is reported on every run, also when the file is taken
// from the parse cache; SUSHI's own classes and logger are left as they were.
import { beforeAll, describe, expect, test } from 'bun:test';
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
});
