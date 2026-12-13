// The parser of FSH: a syntax error is reported on every run, also when the file is taken
// from the parse cache; SUSHI's own classes and logger are left as they were.
import { beforeAll, describe, expect, test } from 'bun:test';
import { createFshParser, type FshParser } from '../../src/fsh/parse';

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
