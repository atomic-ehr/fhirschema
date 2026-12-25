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

// The last parse of one file: the tree and what the parser reported about it. A tree taken
// from here brings its messages back, so a syntax error is reported on every run.
interface Parsed {
  content: string;
  tree: unknown;
  errors: unknown[];
  warnings: unknown[];
}

const DOC_KINDS = [
  'profiles',
  'extensions',
  'logicals',
  'resources',
  'instances',
  'valueSets',
  'codeSystems',
] as const;

/** The canonical of FSH definitions that name none — one place, used by the parser and the validator. */
export const DEFAULT_FSH_CANONICAL = 'http://example.org';

/**
 * What the FSH tools do when their options do not say: read from here, nowhere else.
 * `fhirVersion` — the version of FHIR the FSH is written for.
 * `r5DefinitionsForR4` — an R4 / R4B project gets the definitions SUSHI takes from R5.
 */
export const DEFAULT_FSH_OPTIONS = { fhirVersion: '4.0.1', r5DefinitionsForR4: true } as const;

/** Loads a module of SUSHI by its specifier; tests give their own. */
export type SushiLoader = (specifier: string) => Promise<unknown>;

const SUSHI_MODULES = ['fsh-sushi', 'fsh-sushi/dist/fhirtypes/common.js'] as const;

// What this code takes from SUSHI when it parses, module by module. SUSHI promises none of
// these names: a version without one of them is told by that name when SUSHI is loaded, not
// met as a TypeError in the middle of a parse.
const SUSHI_NAMES: Record<(typeof SUSHI_MODULES)[number], readonly string[]> = {
  'fsh-sushi': [
    'utils.errorsAndWarnings',
    'utils.switchToSecretLogger',
    'utils.restoreMainLogger',
    'utils.getFHIRVersionInfo',
    'sushiImport.FSHImporter',
    // The two methods of the importer this code calls; `parseDoc` it also wraps.
    'sushiImport.FSHImporter.prototype.parseDoc',
    'sushiImport.FSHImporter.prototype.import',
    'sushiImport.RawFSH',
    'sushiImport.FSHTank',
  ],
  'fsh-sushi/dist/fhirtypes/common.js': ['applyInsertRules'],
};

// The version SUSHI says it is, for an error about it; a SUSHI that does not say is "of an
// unknown version".
const sushiVersion = (sushi: Sushi): string => {
  try {
    const version = sushi?.utils?.getLocalSushiVersion?.();
    if (typeof version === 'string' && version) return version;
  } catch {
    // What is being told is the missing name; a SUSHI that cannot say its version has none to add.
  }
  return 'of an unknown version';
};

/**
 * A name of a SUSHI module (`utils.getFHIRVersionInfo`), or an error that says which name
 * this SUSHI does not have.
 */
export function sushiName(sushi: Sushi, specifier: string, path: string, main: Sushi = sushi) {
  let value: Sushi = sushi;
  for (const key of path.split('.')) value = value?.[key];
  if (value === undefined || value === null) {
    throw new Error(
      `Reading FSH: SUSHI ${sushiVersion(main)} has no ${path} in ${specifier} — fhirschema cannot read FSH with this version of SUSHI`,
    );
  }
  return value;
}

// The import failed because this very module is not installed — not a module SUSHI itself
// imports, and not an error while SUSHI loads. Bun names the module in `specifier`, Node
// in the message.
const notInstalled = (error: unknown, specifier: string): boolean => {
  const e = error as { code?: unknown; specifier?: unknown; message?: unknown } | null;
  if (e?.code !== 'ERR_MODULE_NOT_FOUND') return false;
  if (typeof e.specifier === 'string') return e.specifier === specifier;
  return typeof e.message === 'string' && e.message.includes(`'${specifier}'`);
};

/**
 * SUSHI's main module and `fhirtypes/common`. Not installed — the error says to install it;
 * installed but failing to load — an error that says so, with the failure as the cause;
 * loaded without a name this code takes from it — an error that says which.
 */
export async function loadSushi(
  load: SushiLoader = (specifier) => import(specifier),
): Promise<[Sushi, Sushi]> {
  const loaded: Sushi[] = [];
  for (const specifier of SUSHI_MODULES) {
    try {
      loaded.push(await load(specifier));
    } catch (error) {
      if (notInstalled(error, specifier)) {
        throw new Error('Reading FSH needs SUSHI: install the optional dependency `fsh-sushi`', {
          cause: error,
        });
      }
      throw new Error(
        `Reading FSH: SUSHI is installed, but ${specifier} failed to load: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  SUSHI_MODULES.forEach((specifier, i) => {
    for (const path of SUSHI_NAMES[specifier]) sushiName(loaded[i], specifier, path, loaded[0]);
  });
  return [loaded[0], loaded[1]];
}

export async function createFshParser(options: { canonical?: string } = {}): Promise<FshParser> {
  const canonical = options.canonical ?? DEFAULT_FSH_CANONICAL;
  const [sushi, common] = await loadSushi();
  const utils = sushi.utils;
  // Parsing is the slow part (ANTLR, ~40 ms per file): the last revision of each file is
  // kept, by this parser only — SUSHI's own classes are not changed.
  const lastParse = new Map<string, Parsed>();
  // A RuleSet with parameters is parsed again for every insert, from text SUSHI generates
  // (mCODE: ~700 parses, ~0.35 s). Those parses are kept by their text — only the ones the
  // last run used, so the map does not grow with every edit.
  let generated = new Map<string, Parsed>();
  let usedGenerated = new Map<string, Parsed>();

  const remembered = (kept: Parsed) => {
    const log = utils.errorsAndWarnings;
    log.errors.push(...kept.errors);
    log.warnings.push(...kept.warnings);
    return kept.tree;
  };
  const parseLogged = (
    parseDoc: (input: string, file?: string) => unknown,
    input: string,
    file?: string,
  ): Parsed => {
    const log = utils.errorsAndWarnings;
    const errorsBefore = log.errors.length;
    const warningsBefore = log.warnings.length;
    const tree = parseDoc(input, file);
    return {
      content: input,
      tree,
      errors: log.errors.slice(errorsBefore),
      warnings: log.warnings.slice(warningsBefore),
    };
  };

  const importer = () => {
    const importer = new sushi.sushiImport.FSHImporter();
    const parseDoc = importer.parseDoc.bind(importer);
    importer.parseDoc = (input: string, file?: string) => {
      // `file` is absent when SUSHI parses text it generated (a RuleSet with parameters).
      if (file === undefined) {
        const kept = usedGenerated.get(input) ?? generated.get(input);
        if (kept) {
          usedGenerated.set(input, kept);
          return remembered(kept);
        }
        const parsed = parseLogged(parseDoc, input);
        usedGenerated.set(input, parsed);
        return parsed.tree;
      }
      const kept = lastParse.get(file);
      if (kept && kept.content === input) return remembered(kept);
      const parsed = parseLogged(parseDoc, input, file);
      lastParse.set(file, parsed);
      return parsed.tree;
    };
    return importer;
  };

  return {
    parse(files) {
      // SUSHI logs through a global logger: its messages are collected, nothing is printed,
      // and the logger is given back as it was — also to SUSHI used elsewhere in the process.
      const saved = utils.switchToSecretLogger();
      usedGenerated = new Map();
      let log: Sushi;
      let docs: Sushi[];
      try {
        const raw = files.map((f) => new sushi.sushiImport.RawFSH(f.content, f.path));
        docs = importer().import(raw);
        const tank = new sushi.sushiImport.FSHTank(docs, { canonical });
        for (const doc of docs) {
          for (const kind of DOC_KINDS) {
            for (const entity of doc[kind].values()) common.applyInsertRules(entity, tank);
          }
        }
      } finally {
        log = utils.restoreMainLogger(saved);
        generated = usedGenerated;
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
