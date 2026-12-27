// A terminology engine that asks FHIR terminology servers, like the Java validator does
// (`-tx`, `-txCache`): `ValueSet/$batch-validate-code` — or `$validate-code` one by one — for
// the questions not answered yet, a chain of engines asked in order, an answer cache in memory
// and, when it is turned on, on disk, with a time to live.
// It answers what `validate` deferred — through `resolveDeferred`. DESIGN.md §5.20.

import { type Cache, createCache } from '@atomic-ehr/core/runtime';
import type { TerminologyEvaluator, TerminologyResult, TerminologyVerdict } from './index.js';

/** One terminology server of the chain. */
export interface TerminologyServer {
  /**
   * The base of the server for the FHIR version of the data, the operation is appended:
   * `https://tx.fhir.org/r4` → `https://tx.fhir.org/r4/ValueSet/$validate-code`.
   */
  url: string;
  /** How long one question may take, in milliseconds. Default `DEFAULT_TERMINOLOGY_TIMEOUT_MS`. */
  timeoutMs?: number;
  /**
   * Ask this server only about these value sets (canonical prefixes). With `systems` too —
   * either one is enough. Without both — every question.
   */
  valueSets?: string[];
  /** Ask this server only about codes of these systems (canonical prefixes). */
  systems?: string[];
  /** Headers sent with every request: authorization, for example. */
  headers?: Record<string, string>;
  /**
   * How many questions go in one request of `ValueSet/$batch-validate-code`. Default 100;
   * `1` — one `$validate-code` per question. A server that turns the batch operation down
   * (it is not in the FHIR specification: tx.fhir.org has it, other servers may not) is asked
   * one question at a time from then on.
   */
  batchSize?: number;
  /**
   * The ids this server names its messages by, where an answer is read by one (the
   * `operationoutcome-message-id` extension of an issue). Default
   * `DEFAULT_TERMINOLOGY_MESSAGE_IDS` — the ids of tx.fhir.org and of the Java validator. A
   * server with other ids names them here; an id it does not name is not read that way.
   */
  messageIds?: TerminologyMessageIds;
}

/** The message ids an answer of a terminology server is read by. */
export interface TerminologyMessageIds {
  /** An `invalid-data` issue with one of these: the `system` asked about is a value set. */
  systemIsValueSet: string[];
}

/** An answer that is kept: what the engine said, and which engine said it. */
export interface CachedAnswer {
  verdict: TerminologyVerdict;
  displayMismatch?: { provided: string; canonical: string };
  /** The system of the coding is the url of a value set (a question about a code system). */
  valueSetAsSystem?: string;
  /** The system of the coding is the url of a code system supplement. */
  supplementAsSystem?: string;
  /** The url of the server, or `engine` for an engine of the chain that is not a server. */
  by: string;
  /** When it was said, in milliseconds since 1970: what `ttlMs` is counted from. */
  at?: number;
}

/** Where answers are kept between runs: files (`fileTerminologyCache`, `jsonTerminologyCache`) or a store of your own. */
export interface TerminologyCache {
  get(key: string): CachedAnswer | undefined | Promise<CachedAnswer | undefined>;
  set(key: string, answer: CachedAnswer): void | Promise<void>;
}

export interface TerminologyOptions {
  /**
   * The chain, asked in order: a server, or an engine of your own (the value sets of a
   * package, say). The first definite answer — in the value set or not — is the answer;
   * an engine that cannot tell (`unknown`, no connection, a timeout, an error, a value set
   * it does not have) passes the question on. Required: no server is asked unless it is
   * named here — `DEFAULT_TERMINOLOGY_SERVER` is the address the Java validator uses.
   */
  servers: Array<TerminologyServer | TerminologyEvaluator>;
  /**
   * Where the answers are kept in memory: a cache of `@atomic-ehr/core/runtime` — the one of
   * the context (`ctx.cache`; `provideTerminology` gives it), or one of the engine's own when
   * none is given. Each engine keeps its own answers there: two engines over one cache ask
   * different servers and do not answer for each other. `false` — nothing is kept, every
   * question goes to the chain.
   */
  cache?: Cache | false;
  /**
   * Answers kept between runs too: `fileTerminologyCache(dir)`, `jsonTerminologyCache(file)`
   * or a store of your own. Asked when the memory has no answer; written with every answer.
   */
  fileCache?: TerminologyCache;
  /**
   * How long a kept answer holds, in milliseconds — in memory and in `fileCache` alike. An
   * older one is asked again and replaced. Default: an answer holds until it is cleared.
   */
  ttlMs?: number;
  /** How many requests are in flight at once. Default 8. */
  concurrency?: number;
  /** The clock `ttlMs` is counted by. Default `Date.now`. */
  now?: () => number;
  /** The `fetch` to use. Default: the global one. */
  fetch?: typeof fetch;
}

export const DEFAULT_TERMINOLOGY_SERVER = 'https://tx.fhir.org/r4';
/** The message ids of tx.fhir.org (the Java validator's): what `messageIds` of a server defaults to. */
export const DEFAULT_TERMINOLOGY_MESSAGE_IDS: TerminologyMessageIds = {
  systemIsValueSet: ['Terminology_TX_System_ValueSet2'],
};
/**
 * The code system of the types a terminology server gives its issues (`not-in-vs`,
 * `invalid-display`, `invalid-code`, …). A coding of another system in `details` is the
 * server's own remark and is not read as one of them.
 */
export const TX_ISSUE_TYPE_SYSTEM = 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type';
/** How long a server may take over one question (or one batch of them) when its `timeoutMs` is not given. */
export const DEFAULT_TERMINOLOGY_TIMEOUT_MS = 10_000;
/** How many answers the engines of one cache keep in memory; the least recently used goes first. */
export const TERMINOLOGY_ANSWERS_KEPT = 100_000;
const ANSWERS_NAMESPACE = 'fhirschema.terminology';
const DEFAULT_BATCH_SIZE = 100;

type CodeRequest = { valueSet?: string; value: unknown; type?: string; strength: string };

type Coding = { system?: string; code?: string; display?: string; version?: string };
type Json = Record<string, unknown>;

const isEngine = (s: TerminologyServer | TerminologyEvaluator): s is TerminologyEvaluator =>
  typeof (s as TerminologyEvaluator).validateCode === 'function';

/**
 * The key of one question about a code — the value set, the type of the value and the
 * value: what an answer is kept by, and what the deferred checks of a validation are
 * joined by. The strength of a binding is not in it: an answer does not depend on it.
 */
export function terminologyKey(
  valueSet: string | undefined,
  type: string | undefined,
  value: unknown,
): string {
  // No value set: the question is about the code system of the value.
  return `${valueSet ?? '\u0000code'}\u0000${type ?? ''}\u0000${JSON.stringify(value)}`;
}

/**
 * The terminology engine. Pass it to `resolveDeferred(result, { terminology })`.
 */
export function createTerminology(options: TerminologyOptions): TerminologyEvaluator {
  // Values are sent only where the caller says: there is no server by default.
  if (!Array.isArray(options?.servers) || options.servers.length === 0) {
    throw new Error(
      'fhirschema: createTerminology needs servers — e.g. [{ url: DEFAULT_TERMINOLOGY_SERVER }]',
    );
  }
  const chain = options.servers;
  // The ids a server names its messages by are read on every answer: a wrong shape would be
  // an answer never read that way, without a word.
  chain.forEach((server, i) => {
    if (isEngine(server) || server.messageIds === undefined) return;
    const ids = (server.messageIds as Partial<TerminologyMessageIds> | null)?.systemIsValueSet;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id === '')) {
      throw new Error(
        `fhirschema: createTerminology — servers[${i}].messageIds.systemIsValueSet is a list of message ids, e.g. DEFAULT_TERMINOLOGY_MESSAGE_IDS.systemIsValueSet`,
      );
    }
  });
  const given = options.cache;
  // `cache` used to be the store of the files: taken for a cache it would fail at the first
  // question, far from here.
  if (
    given !== undefined &&
    given !== false &&
    typeof (given as Partial<Cache>).namespace !== 'function'
  ) {
    throw new Error(
      'fhirschema: createTerminology({ cache }) takes a cache (createCache(), ctx.cache) or false; answers kept in files are fileCache: fileTerminologyCache(dir)',
    );
  }
  if (given === false && options.fileCache !== undefined) {
    throw new Error(
      'fhirschema: createTerminology({ cache: false, fileCache }) — nothing is kept, so there is nothing to keep in files: leave one of them out',
    );
  }
  // The answers of this engine among those of the others in the cache: a key of its own.
  const answers =
    given === false
      ? undefined
      : (given ?? createCache()).namespace<CachedAnswer>(ANSWERS_NAMESPACE, {
          max: TERMINOLOGY_ANSWERS_KEPT,
        });
  const engineId = crypto.randomUUID();
  const mine = (key: string) => `${engineId}:${key}`;
  const store = options.fileCache;
  const doFetch = options.fetch ?? globalThis.fetch;
  const limit = Math.max(1, options.concurrency ?? 8);
  const now = options.now ?? Date.now;
  // Servers that turned the batch operation down: asked one question at a time from then on.
  const oneByOne = new Set<TerminologyServer>();

  // An answer older than `ttlMs` is not an answer any more: the question is asked again.
  const fresh = (kept: CachedAnswer | undefined): CachedAnswer | undefined => {
    if (!kept) return undefined;
    if (options.ttlMs === undefined) return kept;
    return kept.at !== undefined && now() - kept.at <= options.ttlMs ? kept : undefined;
  };

  async function lookup(key: string): Promise<CachedAnswer | undefined> {
    // With `cache: false` nothing is ever kept, so there is nothing to find here.
    if (!answers) return undefined;
    const inMemory = fresh(await answers.get(mine(key)));
    if (inMemory) return inMemory;
    const onDisk = fresh(await store?.get(key));
    if (onDisk) await answers.set(mine(key), onDisk);
    return onDisk;
  }

  async function keep(
    key: string,
    result: Exclude<TerminologyResult, TerminologyVerdict>,
    by: string,
  ) {
    // Only a definite answer is kept: an engine that could not tell today may tomorrow.
    const kept: CachedAnswer = { ...result, by, at: now() };
    if (answers) {
      // The files first: an answer they refused (a save that failed) is not kept in memory
      // either, so the question is asked again and its answer gets to the files then.
      await store?.set(key, kept);
      await answers.set(mine(key), kept);
    }
    return kept;
  }

  async function answerAll(requests: CodeRequest[]): Promise<TerminologyResult[]> {
    const answers: TerminologyResult[] = new Array(requests.length).fill('unknown');
    // Why a question is still without an answer, from each in the chain that was asked.
    const reasons = new Map<string, string[]>();
    // The same question asked twice is one question.
    const open = new Map<string, number[]>();
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i] as CodeRequest;
      const key = terminologyKey(r.valueSet, r.type, r.value);
      const waiting = open.get(key);
      if (waiting) {
        waiting.push(i);
        continue;
      }
      const kept = await lookup(key);
      if (kept) answers[i] = withoutSource(kept);
      else open.set(key, [i]);
    }

    for (const engine of chain) {
      if (open.size === 0) break;
      const keys = [...open.keys()].filter((key) => {
        const r = requests[(open.get(key) as number[])[0] as number] as CodeRequest;
        return isEngine(engine) || asks(engine, r.valueSet, r.value);
      });
      const asked = keys.map(
        (key) => requests[(open.get(key) as number[])[0] as number] as CodeRequest,
      );
      const said = isEngine(engine)
        ? await inParallel(asked, limit, async (r) => {
            try {
              return await engine.validateCode(r.valueSet, r.value, {
                type: r.type,
                strength: r.strength,
              });
            } catch (e) {
              return unknown(`engine: ${messageOf(e)}`);
            }
          })
        : await askServerAll(engine, asked);
      for (let k = 0; k < keys.length; k++) {
        const raw = said[k] ?? 'unknown';
        const result = typeof raw === 'string' ? { verdict: raw } : raw;
        if (result.verdict === 'unknown') {
          // No answer here: why is kept, and the next in the chain is asked. An engine that
          // gives no reason is named, so the reason never gets lost.
          const key = keys[k] as string;
          const why = result.reason ?? `${isEngine(engine) ? 'engine' : engine.url}: cannot tell`;
          reasons.set(key, [...(reasons.get(key) ?? []), why]);
          continue;
        }
        const key = keys[k] as string;
        const kept = await keep(key, result, isEngine(engine) ? 'engine' : engine.url);
        for (const i of open.get(key) as number[]) answers[i] = withoutSource(kept);
        open.delete(key);
      }
    }
    for (const [key, waiting] of open) {
      const why = reasons.get(key);
      const reason = why
        ? why.join('; ')
        : 'no server in the chain is asked about this value set or code system';
      for (const i of waiting) answers[i] = unknown(reason);
    }
    return answers;
  }

  // The questions a server is asked: in batches of `batchSize` through
  // `ValueSet/$batch-validate-code`, or one at a time.
  async function askServerAll(
    server: TerminologyServer,
    asked: CodeRequest[],
  ): Promise<TerminologyResult[]> {
    const size = server.batchSize ?? DEFAULT_BATCH_SIZE;
    const single = (r: CodeRequest) => askServer(server, r.valueSet, r.type, r.value, doFetch);
    if (size <= 1 || asked.length <= 1 || oneByOne.has(server)) {
      return inParallel(asked, limit, single);
    }
    const batches: CodeRequest[][] = [];
    for (let i = 0; i < asked.length; i += size) batches.push(asked.slice(i, i + size));
    const answered = await inParallel(batches, limit, async (batch) => {
      if (!oneByOne.has(server)) {
        const said = await askServerBatch(server, batch, doFetch);
        if (said !== 'not supported') return said;
        oneByOne.add(server);
      }
      return inParallel(batch, limit, single);
    });
    return answered.flat();
  }

  return {
    validateCode: async (valueSet, value, ctx) =>
      (await answerAll([{ valueSet, value, type: ctx.type, strength: ctx.strength }]))[0] ??
      unknown('no answer'),
    validateCodes: answerAll,
  };
}

// Run `work` over `items`, at most `limit` at once; the answers keep the order of the items.
async function inParallel<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function withoutSource(kept: CachedAnswer): TerminologyResult {
  const out: Exclude<TerminologyResult, string> = { verdict: kept.verdict };
  if (kept.displayMismatch) out.displayMismatch = kept.displayMismatch;
  if (kept.valueSetAsSystem) out.valueSetAsSystem = kept.valueSetAsSystem;
  if (kept.supplementAsSystem) out.supplementAsSystem = kept.supplementAsSystem;
  return out;
}

function codingsOf(value: unknown): Coding[] {
  if (typeof value === 'string') return [{ code: value }];
  if (value === null || typeof value !== 'object') return [];
  const obj = value as Json;
  if (Array.isArray(obj.coding)) {
    return (obj.coding as unknown[]).filter((c): c is Coding => !!c && typeof c === 'object');
  }
  return [obj as Coding];
}

// Is this server one to ask about this question?
function asks(server: TerminologyServer, valueSet: string | undefined, value: unknown): boolean {
  if (!server.valueSets && !server.systems) return true;
  if (valueSet && server.valueSets?.some((prefix) => valueSet.startsWith(prefix))) return true;
  const systems = codingsOf(value)
    .map((c) => c.system)
    .filter((s) => typeof s === 'string');
  return !!server.systems?.some((prefix) => systems.some((s) => s?.startsWith(prefix)));
}

/**
 * The `Parameters` of `$validate-code` for one value: of `ValueSet/$validate-code` with the
 * url of the value set, of `CodeSystem/$validate-code` without one.
 */
export function validateCodeParameters(
  valueSet: string | undefined,
  type: string | undefined,
  value: unknown,
): Json | undefined {
  const parameter: Json[] = valueSet === undefined ? [] : [{ name: 'url', valueUri: valueSet }];
  if (typeof value === 'string') {
    // A bare code says nothing about its system without a value set to find it in.
    if (valueSet === undefined) return undefined;
    // A bare code: the server finds the system in the value set (Java does the same).
    parameter.push({ name: 'code', valueCode: value }, { name: 'inferSystem', valueBoolean: true });
  } else if (value && typeof value === 'object') {
    const obj = value as Json;
    if (type === 'CodeableConcept' || Array.isArray(obj.coding)) {
      parameter.push({ name: 'codeableConcept', valueCodeableConcept: value });
    } else if (typeof obj.code === 'string' && typeof obj.system === 'string') {
      // A Coding without a system has no defined meaning: there is nothing to ask.
      parameter.push({ name: 'coding', valueCoding: value });
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }
  return { resourceType: 'Parameters', parameter };
}

// The time one request of a server is given: its `timeoutMs`, or the default. A request that
// takes longer is aborted with the reason that says how long was waited.
function timeLimit(server: TerminologyServer): { signal: AbortSignal; done: () => void } {
  const ms = server.timeoutMs ?? DEFAULT_TERMINOLOGY_TIMEOUT_MS;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`no answer in ${ms} ms`)), ms);
  return { signal: abort.signal, done: () => clearTimeout(timer) };
}

async function askServer(
  server: TerminologyServer,
  valueSet: string | undefined,
  type: string | undefined,
  value: unknown,
  doFetch: typeof fetch,
): Promise<TerminologyResult> {
  const body = validateCodeParameters(valueSet, type, value);
  if (!body) return unknown(NOT_ASKABLE);
  const limit = timeLimit(server);
  const resource = valueSet === undefined ? 'CodeSystem' : 'ValueSet';
  const url = `${server.url.replace(/\/$/, '')}/${resource}/$validate-code`;
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        ...(server.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: limit.signal,
    });
    // A value set the server does not have is an OperationOutcome with 4xx: not an answer.
    if (!response.ok) return unknown(`${url}: HTTP ${response.status}`);
    return readValidateCode(
      await response.json(),
      value,
      valueSet === undefined,
      server.messageIds,
    );
  } catch (e) {
    return unknown(`${url}: ${messageOf(e)}`);
  } finally {
    limit.done();
  }
}

// Several questions in one request: `ValueSet/$batch-validate-code` takes `Parameters` with one
// `validation` per question — the `Parameters` of `$validate-code` — and answers with one
// `validation` per question, in order: the `Parameters` of the answer, or an `OperationOutcome`
// for a question it has no answer to. `not supported` — the server does not have the operation.
async function askServerBatch(
  server: TerminologyServer,
  asked: CodeRequest[],
  doFetch: typeof fetch,
): Promise<TerminologyResult[] | 'not supported'> {
  const answers: TerminologyResult[] = asked.map(() => 'unknown');
  const sent: number[] = [];
  const parameter: Json[] = [];
  asked.forEach((r, i) => {
    const body = validateCodeParameters(r.valueSet, r.type, r.value);
    if (!body) {
      answers[i] = unknown(NOT_ASKABLE);
      return;
    }
    sent.push(i);
    parameter.push({ name: 'validation', resource: body });
  });
  if (sent.length === 0) return answers;
  const limit = timeLimit(server);
  const url = `${server.url.replace(/\/$/, '')}/ValueSet/$batch-validate-code`;
  // Every question of the batch is without an answer, for one reason.
  const allUnknown = (reason: string) => {
    for (const i of sent) answers[i] = unknown(reason);
    return answers;
  };
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        ...(server.headers ?? {}),
      },
      body: JSON.stringify({ resourceType: 'Parameters', parameter }),
      signal: limit.signal,
    });
    // Only a server that does not have the operation is asked one question at a time; any
    // other failure is no answer this time, with its reason.
    if (!response.ok) {
      return NOT_SUPPORTED.has(response.status)
        ? 'not supported'
        : allUnknown(`${url}: HTTP ${response.status}`);
    }
    const out = (await response.json()) as { resourceType?: string; parameter?: Json[] } | null;
    const said =
      out?.resourceType === 'Parameters'
        ? (out.parameter ?? []).filter((p) => p.name === 'validation')
        : undefined;
    if (!said) return allUnknown(`${url}: the answer is not Parameters`);
    if (said.length !== sent.length) {
      return allUnknown(`${url}: ${said.length} answers to ${sent.length} questions`);
    }
    sent.forEach((i, k) => {
      const r = asked[i] as CodeRequest;
      answers[i] = readValidateCode(
        (said[k] as Json).resource,
        r.value,
        r.valueSet === undefined,
        server.messageIds,
      );
    });
    return answers;
  } catch (e) {
    // No connection, a timeout: no answer this time, the operation is not to blame.
    return allUnknown(`${url}: ${messageOf(e)}`);
  } finally {
    limit.done();
  }
}

// The statuses of a server that does not have the operation: not found, not allowed, not
// implemented. A 400 is a request the server could not take — no answer, not "no operation".
const NOT_SUPPORTED = new Set([404, 405, 501]);

// The extension an OperationOutcome issue names its message by (the Java validator's ids).
const MESSAGE_ID = 'http://hl7.org/fhir/StructureDefinition/operationoutcome-message-id';

function unknown(reason: string): TerminologyResult {
  return { verdict: 'unknown', reason };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// A file that is not there is an empty cache; a file that cannot be read or is not JSON is
// an error — a cache that silently forgets is no cache.
const NOT_ASKABLE = 'the value is not a code, Coding or CodeableConcept that can be asked about';

// A file is written whole or not at all: to a temp file beside it, then renamed — a reader
// never sees half of it.
async function writeWhole(file: string, text: string): Promise<void> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(temp, text);
  await fs.rename(temp, file);
}

/** How long a save waits for the lock of its file, when `lockWaitMs` is not given. */
export const TERMINOLOGY_FILE_LOCK_WAIT_MS = 10_000;
// How often a save that waits looks at the lock again.
const FILE_LOCK_RETRY_MS = 20;

// One read → merge → write at a time per file: two caches over one file do not lose each
// other's answers — in one process or in several. The lock is a file beside it (`<file>.lock`),
// created exclusively and removed when the step is done; nothing is kept by the module. A
// lock that stays longer than `waitMs` is an error that names it: a process that died while
// saving leaves its lock, and whether it is dead is for a person to say.
/**
 * Whether the error of creating the lock file says "held by someone" — wait and try again —
 * and not "cannot be created". Everywhere that is EEXIST. On Windows it is EPERM / EACCES
 * too: a lock file its holder is removing at that moment is still there (delete pending) and
 * can be neither opened nor created until the removal is done.
 */
export function lockIsHeld(error: unknown, platform: string = process.platform): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'EEXIST') return true;
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

/**
 * What to do about a lock that was waited for too long. EEXIST is a lock file that is there.
 * Anything else that was waited for (Windows: EPERM, EACCES) may also be a folder that cannot
 * be written to at all — the hint says so.
 */
export function lockedHint(error: unknown, lock: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'EEXIST'
    ? `another save holds ${lock}, or one died and left it: remove the lock file when nothing is saving`
    : `${lock} could not be created (${String(code)}): another save holds it, or the folder cannot be written to — check its permissions`;
}

async function withFileLock(
  file: string,
  waitMs: number,
  step: () => Promise<void>,
): Promise<void> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const started = Date.now();
  let held: Awaited<ReturnType<typeof fs.open>>;
  for (;;) {
    try {
      held = await fs.open(lock, 'wx');
      break;
    } catch (e) {
      if (!lockIsHeld(e)) {
        throw new Error(`fhirschema: the terminology cache ${file} cannot be locked (${lock})`, {
          cause: e,
        });
      }
      if (Date.now() - started >= waitMs) {
        throw new Error(
          `fhirschema: the terminology cache ${file} is locked for more than ${waitMs} ms — ${lockedHint(e, lock)}`,
          { cause: e },
        );
      }
      await new Promise<void>((done) => setTimeout(done, FILE_LOCK_RETRY_MS));
    }
  }
  try {
    await held.writeFile(`${process.pid}\n`);
    await step();
  } finally {
    await held.close();
    await fs.rm(lock, { force: true });
  }
}

async function readAnswers(file: string): Promise<Map<string, CachedAnswer>> {
  const fs = await import('node:fs/promises');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (isMissingFile(e)) return new Map<string, CachedAnswer>();
    throw new Error(`fhirschema: the terminology cache ${file} cannot be read`, { cause: e });
  }
  try {
    return new Map(Object.entries(JSON.parse(text) as Record<string, CachedAnswer>));
  } catch (e) {
    throw new Error(`fhirschema: the terminology cache ${file} is not JSON`, { cause: e });
  }
}

function isMissingFile(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === 'ENOENT';
}

/** The answer of `ValueSet/$validate-code`, read the way the Java validator reads it. */
export function readValidateCode(
  out: unknown,
  value: unknown,
  // The question was about the code system of the value, not a value set.
  ofCodeSystem = false,
  // The ids the server that answered names its messages by.
  messageIds: TerminologyMessageIds = DEFAULT_TERMINOLOGY_MESSAGE_IDS,
): TerminologyResult {
  const parameters = (out as { resourceType?: string; parameter?: Json[] } | null) ?? {};
  if (parameters.resourceType !== 'Parameters') {
    return unknown(`the answer is ${parameters.resourceType ?? 'not a resource'}, not Parameters`);
  }
  const param = (name: string) => parameters.parameter?.find((p) => p.name === name);
  const result = param('result')?.valueBoolean;
  if (typeof result !== 'boolean') return unknown('the answer has no result');
  const issues = (
    (param('issues')?.resource as { issue?: Json[] } | undefined)?.issue ?? []
  ).filter((i) => i.severity === 'error' || i.severity === 'fatal');
  // The type of an issue is a code of the tx-issue-type system only: a coding of another
  // system with the same code is the server's own and says nothing we know.
  const typesOf = (issue: Json) =>
    ((issue.details as { coding?: Coding[] } | undefined)?.coding ?? [])
      .filter((c) => c.system === TX_ISSUE_TYPE_SYSTEM)
      .map((c) => c.code);
  const canonical = param('display')?.valueString as string | undefined;
  const system = param('system')?.valueUri as string | undefined;
  const code = param('code')?.valueCode as string | undefined;
  const given = codingsOf(value).find(
    (c) => (system === undefined || c.system === system) && (code === undefined || c.code === code),
  );
  // The server judges the display, not us: it accepts what the code system allows (another
  // case, a designation, a language). Only an issue of type invalid-display is a wrong display.
  const wrongDisplay = issues.some((i) => typesOf(i).includes('invalid-display'));
  const displayMismatch =
    wrongDisplay && given?.display !== undefined
      ? { provided: given.display, canonical: canonical ?? '' }
      : undefined;
  if (result) return displayMismatch ? { verdict: 'in', displayMismatch } : 'in';
  // Of a code system: the system named is a value set — an invalid-data issue the server
  // names by one of its ids for that (`messageIds.systemIsValueSet`).
  if (ofCodeSystem && system !== undefined) {
    const asValueSet = issues.some(
      (i) =>
        typesOf(i).includes('invalid-data') &&
        ((i.extension as Json[] | undefined) ?? []).some(
          (e) =>
            e.url === MESSAGE_ID &&
            typeof e.valueString === 'string' &&
            messageIds.systemIsValueSet.includes(e.valueString),
        ),
    );
    if (asValueSet) return { verdict: 'not-in', valueSetAsSystem: system };
  }
  // `false` only because of the display: the code is in the value set.
  if (displayMismatch && issues.every((i) => typesOf(i).includes('invalid-display'))) {
    return { verdict: 'in', displayMismatch };
  }
  // Not in the value set is said with a not-in-vs error. `false` for another reason — an
  // unknown code in one coding of a CodeableConcept whose other coding is in, a code system
  // the server does not have — is not a verdict on the value set.
  if (issues.length === 0 || issues.some((i) => typesOf(i).includes('not-in-vs'))) return 'not-in';
  // Of a code system: a code it does not have is an invalid-code error. A code system the
  // server does not know (not-found) is no verdict on the code.
  if (
    ofCodeSystem &&
    issues.some((i) => typesOf(i).includes('invalid-code')) &&
    !issues.some((i) => typesOf(i).includes('not-found'))
  ) {
    return 'not-in';
  }
  return unknown(
    `result false with errors that are no verdict: ${issues.flatMap(typesOf).join(', ')}`,
  );
}

/**
 * Answers kept in one JSON file, read into memory as a whole on the first question —
 * for answers that live next to tests, in the repository. `record: true` writes the file
 * back (sorted by question, so that a diff reads) after answers were added; `save()`
 * waits for that. Without `record` the file is only read: a question it does not hold
 * goes to the server, and the answer is kept in memory only.
 *
 * A save reads the file, merges its answers in and writes it back under a lock — the file
 * `<file>.lock` beside it — so caches over one file, in one process or in several, lose
 * nothing. `lockWaitMs` is how long a save waits for the lock (default
 * `TERMINOLOGY_FILE_LOCK_WAIT_MS`); after that it is an error, and the answers stay to be
 * saved by the next `save()`. The error of a write nobody waited for is thrown by the next
 * `set` or `save()`.
 */
export function jsonTerminologyCache(
  file: string,
  options: { record?: boolean; lockWaitMs?: number } = {},
): TerminologyCache & { save(): Promise<void> } {
  const lockWaitMs = options.lockWaitMs ?? TERMINOLOGY_FILE_LOCK_WAIT_MS;
  if (!Number.isFinite(lockWaitMs) || lockWaitMs < 0) {
    throw new Error(
      `fhirschema: jsonTerminologyCache({ lockWaitMs }) is milliseconds, 0 or more — got ${String(options.lockWaitMs)}`,
    );
  }
  let loaded: Promise<Map<string, CachedAnswer>> | undefined;
  let pending: Promise<void> | undefined;
  // The answers set since the last write: only these are written over what is on disk, so
  // an older answer of this cache never overwrites a newer one another cache saved.
  const dirty = new Map<string, CachedAnswer>();
  const load = () => {
    loaded ??= readAnswers(file);
    return loaded;
  };
  const write = async () => {
    const snapshot = new Map(dirty);
    await withFileLock(file, lockWaitMs, async () => {
      const answers = await readAnswers(file);
      for (const [key, answer] of snapshot) answers.set(key, answer);
      const sorted = Object.fromEntries(
        [...answers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      await writeWhole(file, `${JSON.stringify(sorted, null, 1)}\n`);
    });
    // Written: what was not set again meanwhile is clean.
    for (const [key, answer] of snapshot) if (dirty.get(key) === answer) dirty.delete(key);
  };
  // The error of a write nobody waited for (the one a burst of answers starts): it is the
  // error of the next `set` or `save()`, never dropped and never an unhandled rejection.
  let failed: { error: unknown } | undefined;
  const thrown = () => {
    if (!failed) return;
    const { error } = failed;
    failed = undefined;
    throw error;
  };
  const save = async () => {
    for (;;) {
      if (pending) await pending;
      thrown();
      if (dirty.size === 0) return;
      pending = write().finally(() => {
        pending = undefined;
      });
    }
  };
  return {
    async get(key) {
      return (await load()).get(key);
    },
    async set(key, answer) {
      const held = await load();
      // Before anything is kept: an answer whose `set` throws is in neither place — kept in
      // memory and not marked to be written, it would never reach the file.
      if (options.record) thrown();
      held.set(key, answer);
      if (!options.record) return;
      dirty.set(key, answer);
      // One write for a burst of answers: the batch of a run, say.
      if (!pending) {
        pending = new Promise<void>((done) => setTimeout(done, 0))
          .then(async () => {
            pending = undefined;
            await save();
          })
          .catch((error) => {
            failed = { error };
          });
      }
    },
    save,
  };
}

/**
 * Answers kept on disk, one file per question in `dir` — like the Java validator's
 * `-txCache`. Delete the folder to ask again. Needs a file system (Bun, Node, Deno).
 */
export function fileTerminologyCache(dir: string): TerminologyCache {
  const fileOf = async (key: string) => {
    const bytes = new TextEncoder().encode(key);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const name = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${dir.replace(/\/$/, '')}/${name}.json`;
  };
  return {
    async get(key) {
      const fs = await import('node:fs/promises');
      const file = await fileOf(key);
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch (e) {
        if (isMissingFile(e)) return undefined;
        throw new Error(`fhirschema: the terminology cache ${file} cannot be read`, { cause: e });
      }
      let kept: { key: string; answer: CachedAnswer };
      try {
        kept = JSON.parse(text) as { key: string; answer: CachedAnswer };
      } catch (e) {
        throw new Error(`fhirschema: the terminology cache ${file} is not JSON`, { cause: e });
      }
      return kept.key === key ? kept.answer : undefined;
    },
    async set(key, answer) {
      await writeWhole(await fileOf(key), `${JSON.stringify({ key, answer }, null, 2)}\n`);
    },
  };
}
