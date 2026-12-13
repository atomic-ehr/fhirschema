// FSH text → the SUSHI parse tree, RuleSets inserted. Only the parser of SUSHI is used:
// no FHIR definitions, no export. A file whose text did not change is not parsed again.
import type { FshDoc } from './ast.js';

// biome-ignore lint/suspicious/noExplicitAny: SUSHI is untyped at this boundary on purpose
type Sushi = any;

export interface FshFile {
  path: string;
  content: string;
}

export interface FshParser {
  parse(files: FshFile[]): {
    docs: FshDoc[];
    errors: Array<{ message: string; file?: string; line?: number }>;
  };
}

export async function createFshParser(): Promise<FshParser> {
  let sushi: Sushi;
  let common: Sushi;
  try {
    sushi = await import('fsh-sushi');
    common = await import('fsh-sushi/dist/fhirtypes/common.js');
  } catch {
    throw new Error('Reading FSH needs SUSHI: install the optional dependency `fsh-sushi`');
  }
  for (const transport of sushi.utils.logger.transports) transport.silent = true;
  // Parsing is the slow part (ANTLR, ~40 ms per file): kept per file and text.
  const parsed = new Map<string, unknown>();
  const proto = sushi.sushiImport.FSHImporter.prototype;
  const parseDoc = proto.parseDoc;
  if (!proto.__memo) {
    proto.__memo = true;
    proto.parseDoc = function (input: string, file: string) {
      const k = `${file}\u0000${input}`;
      let ctx = parsed.get(k);
      if (!ctx) {
        ctx = parseDoc.call(this, input, file);
        parsed.set(k, ctx);
      }
      return ctx;
    };
  }

  return {
    parse(files) {
      const log = sushi.utils.errorsAndWarnings;
      log.reset();
      log.shouldTrack = true;
      const raw = files.map((f) => new sushi.sushiImport.RawFSH(f.content, f.path));
      const docs = sushi.sushiImport.importText(raw) as Sushi[];
      const tank = new sushi.sushiImport.FSHTank(docs, { canonical: 'http://example.org' });
      for (const doc of docs) {
        for (const kind of [
          'profiles',
          'extensions',
          'logicals',
          'resources',
          'instances',
          'valueSets',
          'codeSystems',
        ]) {
          for (const entity of doc[kind].values()) common.applyInsertRules(entity, tank);
        }
      }
      const errors = log.errors.map((e: Sushi) => ({
        message: e.message,
        file: e.input,
        line: e.location?.startLine,
      }));
      return { docs: docs as FshDoc[], errors };
    },
  };
}
