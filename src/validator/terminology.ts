// A terminology engine that asks FHIR terminology servers, like the Java validator does
// (`-tx`, `-txCache`): `ValueSet/$validate-code` for each distinct question, a chain of
// engines asked in order, an answer cache in memory and, when it is turned on, on disk.
// It answers what `validate` deferred — through `resolveDeferred`. DESIGN.md §5.20.

import type { TerminologyEvaluator, TerminologyResult, TerminologyVerdict } from './index.js';

/** One terminology server of the chain. */
export interface TerminologyServer {
  /**
   * The base of the server for the FHIR version of the data, the operation is appended:
   * `https://tx.fhir.org/r4` → `https://tx.fhir.org/r4/ValueSet/$validate-code`.
   */
  url: string;
  /** How long one question may take, in milliseconds. Default 10 000. */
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
}

/** An answer that is kept: what the engine said, and which engine said it. */
export interface CachedAnswer {
  verdict: TerminologyVerdict;
  displayMismatch?: { provided: string; canonical: string };
  /** The url of the server, or `engine` for an engine of the chain that is not a server. */
  by: string;
}

/** Where answers are kept between questions — and, on disk, between runs. */
export interface TerminologyCache {
  get(key: string): CachedAnswer | undefined | Promise<CachedAnswer | undefined>;
  set(key: string, answer: CachedAnswer): void | Promise<void>;
}

export interface TerminologyOptions {
  /**
   * The chain, asked in order: a server, or an engine of your own (the value sets of a
   * package, say). The first definite answer — in the value set or not — is the answer;
   * an engine that cannot tell (`unknown`, no connection, a timeout, an error, a value set
   * it does not have) passes the question on. Default: `[{ url: 'https://tx.fhir.org/r4' }]`.
   */
  servers?: Array<TerminologyServer | TerminologyEvaluator>;
  /**
   * Answers kept: in memory always; pass `fileTerminologyCache(dir)` to keep them on disk,
   * or a cache of your own. `false` — nothing is kept, every question goes to the chain.
   */
  cache?: TerminologyCache | false;
  /** How many questions are in flight at once. Default 8. */
  concurrency?: number;
  /** The `fetch` to use. Default: the global one. */
  fetch?: typeof fetch;
}

export const DEFAULT_TERMINOLOGY_SERVER = 'https://tx.fhir.org/r4';

type Coding = { system?: string; code?: string; display?: string; version?: string };
type Json = Record<string, unknown>;

const isEngine = (s: TerminologyServer | TerminologyEvaluator): s is TerminologyEvaluator =>
  typeof (s as TerminologyEvaluator).validateCode === 'function';

/** The key an answer is kept by: the value set, the type of the value and the value. */
export function terminologyKey(valueSet: string, type: string | undefined, value: unknown): string {
  return `${valueSet}\u0000${type ?? ''}\u0000${JSON.stringify(value)}`;
}

/**
 * The terminology engine. Pass it to `resolveDeferred(result, { terminology })`.
 */
export function createTerminology(options: TerminologyOptions = {}): TerminologyEvaluator {
  const chain = options.servers ?? [{ url: DEFAULT_TERMINOLOGY_SERVER }];
  const memory = new Map<string, CachedAnswer>();
  const store = options.cache === false ? undefined : options.cache;
  const doFetch = options.fetch ?? globalThis.fetch;
  const limit = Math.max(1, options.concurrency ?? 8);

  async function ask(
    valueSet: string,
    value: unknown,
    ctx: { type?: string; strength: string },
  ): Promise<TerminologyResult> {
    const key = terminologyKey(valueSet, ctx.type, value);
    // With \`cache: false\` nothing is ever kept, so there is nothing to find here.
    const kept = memory.get(key) ?? (await store?.get(key));
    if (kept) {
      memory.set(key, kept);
      return withoutSource(kept);
    }
    for (const engine of chain) {
      let answer: TerminologyResult;
      let by: string;
      if (isEngine(engine)) {
        try {
          answer = await engine.validateCode(valueSet, value, ctx);
        } catch {
          continue;
        }
        by = 'engine';
      } else {
        if (!asks(engine, valueSet, value)) continue;
        answer = await askServer(engine, valueSet, ctx.type, value, doFetch);
        by = engine.url;
      }
      const result = typeof answer === 'string' ? { verdict: answer } : answer;
      if (result.verdict === 'unknown') continue;
      // Only a definite answer is kept: an engine that could not tell today may tomorrow.
      const kept: CachedAnswer = { ...result, by };
      if (options.cache !== false) {
        memory.set(key, kept);
        await store?.set(key, kept);
      }
      return withoutSource(kept);
    }
    return 'unknown';
  }

  return {
    validateCode: ask,
    async validateCodes(requests) {
      const answers: TerminologyResult[] = new Array(requests.length);
      let next = 0;
      const worker = async () => {
        while (next < requests.length) {
          const i = next++;
          const r = requests[i];
          if (!r) continue;
          answers[i] = await ask(r.valueSet, r.value, { type: r.type, strength: r.strength });
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, requests.length) }, worker));
      return answers;
    },
  };
}

function withoutSource(kept: CachedAnswer): TerminologyResult {
  return kept.displayMismatch
    ? { verdict: kept.verdict, displayMismatch: kept.displayMismatch }
    : { verdict: kept.verdict };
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
function asks(server: TerminologyServer, valueSet: string, value: unknown): boolean {
  if (!server.valueSets && !server.systems) return true;
  if (server.valueSets?.some((prefix) => valueSet.startsWith(prefix))) return true;
  const systems = codingsOf(value)
    .map((c) => c.system)
    .filter((s) => typeof s === 'string');
  return !!server.systems?.some((prefix) => systems.some((s) => s?.startsWith(prefix)));
}

/** The `Parameters` of `ValueSet/$validate-code` for one value. */
export function validateCodeParameters(
  valueSet: string,
  type: string | undefined,
  value: unknown,
): Json | undefined {
  const parameter: Json[] = [{ name: 'url', valueUri: valueSet }];
  if (typeof value === 'string') {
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

async function askServer(
  server: TerminologyServer,
  valueSet: string,
  type: string | undefined,
  value: unknown,
  doFetch: typeof fetch,
): Promise<TerminologyResult> {
  const body = validateCodeParameters(valueSet, type, value);
  if (!body) return 'unknown';
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), server.timeoutMs ?? 10_000);
  try {
    const response = await doFetch(`${server.url.replace(/\/$/, '')}/ValueSet/$validate-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        ...(server.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    // A value set the server does not have is an OperationOutcome with 4xx: not an answer.
    if (!response.ok) return 'unknown';
    return readValidateCode(await response.json(), value);
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/** The answer of `ValueSet/$validate-code`, read the way the Java validator reads it. */
export function readValidateCode(out: unknown, value: unknown): TerminologyResult {
  const parameters = (out as { resourceType?: string; parameter?: Json[] } | null) ?? {};
  if (parameters.resourceType !== 'Parameters') return 'unknown';
  const param = (name: string) => parameters.parameter?.find((p) => p.name === name);
  const result = param('result')?.valueBoolean;
  if (typeof result !== 'boolean') return 'unknown';
  const issues = (
    (param('issues')?.resource as { issue?: Json[] } | undefined)?.issue ?? []
  ).filter((i) => i.severity === 'error' || i.severity === 'fatal');
  const typesOf = (issue: Json) =>
    ((issue.details as { coding?: Coding[] } | undefined)?.coding ?? []).map((c) => c.code);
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
  // `false` only because of the display: the code is in the value set.
  if (displayMismatch && issues.every((i) => typesOf(i).includes('invalid-display'))) {
    return { verdict: 'in', displayMismatch };
  }
  // Not in the value set is said with a not-in-vs error. `false` for another reason — an
  // unknown code in one coding of a CodeableConcept whose other coding is in, a code system
  // the server does not have — is not a verdict on the value set.
  if (issues.length === 0 || issues.some((i) => typesOf(i).includes('not-in-vs'))) return 'not-in';
  return 'unknown';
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
      try {
        const kept = JSON.parse(await fs.readFile(await fileOf(key), 'utf8')) as {
          key: string;
          answer: CachedAnswer;
        };
        return kept.key === key ? kept.answer : undefined;
      } catch {
        return undefined;
      }
    },
    async set(key, answer) {
      const fs = await import('node:fs/promises');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(await fileOf(key), `${JSON.stringify({ key, answer }, null, 2)}\n`);
    },
  };
}
