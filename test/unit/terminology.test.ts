import { packageAvailable, packageContext } from '../support/sd';
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CachedAnswer,
  createCache,
  createTerminology,
  DEFAULT_TERMINOLOGY_SERVER,
  DEFAULT_TERMINOLOGY_TIMEOUT_MS,
  fileTerminologyCache,
  jsonTerminologyCache,
  readValidateCode,
  TERMINOLOGY_ANSWERS_KEPT,
  type TerminologyCache,
  terminologyKey,
  type ValidateSettings,
  validate,
  validateCodeParameters,
} from '../../src/index';
import { lockIsHeld, lockedHint } from '../../src/validator/terminology';

// The terminology engine that asks servers (`ValueSet/$validate-code`), like the Java
// validator's `-tx` / `-txCache`. No network here: `fetch` is a stand-in that answers the way
// tx.fhir.org answers. DESIGN.md §5.20.

const VS = 'http://hl7.org/fhir/ValueSet/administrative-gender';
const G = 'http://hl7.org/fhir/administrative-gender';
const ISSUE_TYPE = 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type';

const parameters = (...parameter: unknown[]) => ({ resourceType: 'Parameters', parameter });
const result = (value: boolean) => ({ name: 'result', valueBoolean: value });
const issues = (...types: Array<string | [string, string]>) => ({
  name: 'issues',
  resource: {
    resourceType: 'OperationOutcome',
    issue: types.map((t) => {
      const [type, severity] = Array.isArray(t) ? t : [t, 'error'];
      return { severity, details: { coding: [{ system: ISSUE_TYPE, code: type }] } };
    }),
  },
});
const notFound = {
  resourceType: 'OperationOutcome',
  issue: [{ severity: 'error', code: 'not-found' }],
};

type Call = {
  url: string;
  body: { parameter: Array<{ name: string; [k: string]: unknown }> };
  headers: Record<string, string>;
};

// A stand-in for `fetch`: the answer is chosen by the request; every call is recorded.
function server(answer: (call: Call) => unknown, status = 200) {
  const calls: Call[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    const call: Call = {
      url,
      body: JSON.parse(String(init.body)),
      headers: init.headers as Record<string, string>,
    };
    calls.push(call);
    const out = answer(call);
    if (out instanceof Error) throw out;
    return new Response(JSON.stringify(out), {
      status:
        typeof out === 'object' &&
        (out as { resourceType?: string }).resourceType === 'OperationOutcome'
          ? 404
          : status,
      headers: { 'Content-Type': 'application/fhir+json' },
    });
  }) as unknown as typeof fetch;
  return { calls, fetch: doFetch };
}

const param = (call: Call, name: string) => call.body.parameter.find((p) => p.name === name);
const ask = (
  engine: ReturnType<typeof createTerminology>,
  value: unknown,
  type?: string,
  vs = VS,
) => engine.validateCode(vs, value, { type, strength: 'required' });

describe('readValidateCode: the answer of $validate-code', () => {
  // A server may put codings of its own beside the type of the issue. Only a code of the
  // tx-issue-type system is a type we read: the same code in another system says nothing.
  const typed = (...codings: Array<[string, string]>) => ({
    name: 'issues',
    resource: {
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          details: { coding: codings.map(([system, code]) => ({ system, code })) },
        },
      ],
    },
  });
  const OWN = 'http://my-tx/codes';

  it('a coding of another system in details is not the type of the issue', () => {
    const coding = { system: G, code: 'male', display: 'Mail' };
    const display = [{ name: 'display', valueString: 'Male' }];
    // invalid-display of the server's own system: the display is not said to be wrong.
    expect(
      readValidateCode(
        parameters(result(true), ...display, typed([OWN, 'invalid-display'])),
        coding,
      ),
    ).toBe('in');
    expect(
      readValidateCode(
        parameters(result(true), ...display, typed([ISSUE_TYPE, 'invalid-display'])),
        coding,
      ),
    ).toEqual({ verdict: 'in', displayMismatch: { provided: 'Mail', canonical: 'Male' } });
    // not-in-vs of another system is no verdict on the value set…
    expect(
      readValidateCode(parameters(result(false), typed([OWN, 'not-in-vs'])), 'foo'),
    ).toMatchObject({
      verdict: 'unknown',
    });
    // …and beside the real type it changes nothing.
    expect(
      readValidateCode(
        parameters(result(false), typed([OWN, 'remark'], [ISSUE_TYPE, 'not-in-vs'])),
        'foo',
      ),
    ).toBe('not-in');
    // A coding without a system is not of that system either.
    expect(
      readValidateCode(
        parameters(result(false), {
          name: 'issues',
          resource: {
            resourceType: 'OperationOutcome',
            issue: [{ severity: 'error', details: { coding: [{ code: 'not-in-vs' }] } }],
          },
        }),
        'foo',
      ),
    ).toMatchObject({ verdict: 'unknown' });
  });

  it('result true — in', () => {
    expect(readValidateCode(parameters(result(true)), 'male')).toBe('in');
  });

  it('result false — not in', () => {
    expect(readValidateCode(parameters(result(false), issues('not-in-vs')), 'foo')).toBe('not-in');
  });

  it('a wrong display: false with only invalid-display issues — the code is in, the display is wrong', () => {
    const out = parameters(
      result(false),
      { name: 'display', valueString: 'Male' },
      { name: 'system', valueUri: G },
      { name: 'code', valueCode: 'male' },
      issues('invalid-display'),
    );
    expect(readValidateCode(out, { system: G, code: 'male', display: 'Mail' })).toEqual({
      verdict: 'in',
      displayMismatch: { provided: 'Mail', canonical: 'Male' },
    });
  });

  it('another spelling the server accepts (true, no issue) is not a wrong display', () => {
    const out = parameters(result(true), { name: 'display', valueString: 'Male' });
    expect(readValidateCode(out, { system: G, code: 'male', display: 'male' })).toBe('in');
  });

  it('invalid-display as a warning is not a wrong display', () => {
    const out = parameters(
      result(true),
      { name: 'display', valueString: 'Male' },
      issues(['invalid-display', 'warning']),
    );
    expect(readValidateCode(out, { system: G, code: 'male', display: 'Mail' })).toBe('in');
  });

  it('false with invalid-display and another error — not in', () => {
    const out = parameters(result(false), issues('invalid-display', 'not-in-vs'));
    expect(readValidateCode(out, { system: G, code: 'x', display: 'X' })).toBe('not-in');
  });

  it('false without issues — not in', () => {
    expect(readValidateCode(parameters(result(false)), 'foo')).toBe('not-in');
  });

  it('false for another reason than the value set (an unknown code in one coding) — unknown', () => {
    // tx.fhir.org on a CodeableConcept with one unknown code and one code in the value set.
    const out = parameters(
      result(false),
      issues('invalid-code', ['this-code-not-in-vs', 'information']),
    );
    expect(
      readValidateCode(out, {
        coding: [
          { system: G, code: 'xxx' },
          { system: G, code: 'other' },
        ],
      }),
    ).toMatchObject({ verdict: 'unknown' });
  });

  it('false with not-in-vs among other errors — not in', () => {
    const out = parameters(result(false), issues('invalid-code', 'not-in-vs'));
    expect(readValidateCode(out, { system: G, code: 'xxx' })).toBe('not-in');
  });

  it('invalid-display without a display given says nothing about the display', () => {
    expect(
      readValidateCode(parameters(result(true), issues('invalid-display')), {
        system: G,
        code: 'male',
      }),
    ).toBe('in');
  });

  it('the display is matched to the coding the server names (CodeableConcept)', () => {
    const out = parameters(
      result(false),
      { name: 'display', valueString: 'Male' },
      { name: 'system', valueUri: G },
      { name: 'code', valueCode: 'male' },
      issues('invalid-display'),
    );
    const cc = {
      coding: [
        { system: 'http://snomed.info/sct', code: '1', display: 'One' },
        { system: G, code: 'male', display: 'Mail' },
      ],
    };
    expect(readValidateCode(out, cc)).toEqual({
      verdict: 'in',
      displayMismatch: { provided: 'Mail', canonical: 'Male' },
    });
  });

  it('not Parameters, or no result — unknown, with the reason', () => {
    expect(readValidateCode(notFound, 'male')).toMatchObject({
      verdict: 'unknown',
      reason: expect.stringContaining('OperationOutcome'),
    });
    expect(readValidateCode(parameters(), 'male')).toMatchObject({
      verdict: 'unknown',
      reason: expect.stringContaining('no result'),
    });
    expect(readValidateCode(null, 'male')).toMatchObject({ verdict: 'unknown' });
  });
});

describe('validateCodeParameters: the question', () => {
  it('a code: the system is found in the value set (inferSystem)', () => {
    expect(validateCodeParameters(VS, 'code', 'male')).toEqual(
      parameters(
        { name: 'url', valueUri: VS },
        { name: 'code', valueCode: 'male' },
        { name: 'inferSystem', valueBoolean: true },
      ),
    );
  });

  it('a Coding', () => {
    const coding = { system: G, code: 'male', display: 'Male' };
    expect(validateCodeParameters(VS, 'Coding', coding)).toEqual(
      parameters({ name: 'url', valueUri: VS }, { name: 'coding', valueCoding: coding }),
    );
  });

  it('a CodeableConcept — by its type, or by its coding list', () => {
    const cc = { coding: [{ system: G, code: 'male' }], text: 'm' };
    const asked = parameters(
      { name: 'url', valueUri: VS },
      { name: 'codeableConcept', valueCodeableConcept: cc },
    );
    expect(validateCodeParameters(VS, 'CodeableConcept', cc)).toEqual(asked);
    expect(validateCodeParameters(VS, undefined, cc)).toEqual(asked);
    const textOnly = { text: 'male' };
    expect(validateCodeParameters(VS, 'CodeableConcept', textOnly)).toEqual(
      parameters(
        { name: 'url', valueUri: VS },
        { name: 'codeableConcept', valueCodeableConcept: textOnly },
      ),
    );
  });

  it('nothing to ask about — no question', () => {
    expect(validateCodeParameters(VS, 'Coding', { system: G })).toBeUndefined();
    // A Coding without a system has no defined meaning (tx.fhir.org: "cannot be validated").
    expect(validateCodeParameters(VS, 'Coding', { code: 'male' })).toBeUndefined();
    expect(validateCodeParameters(VS, undefined, 42)).toBeUndefined();
    expect(validateCodeParameters(VS, undefined, null)).toBeUndefined();
  });
});

describe('createTerminology: asking a server', () => {
  it('the address of tx.fhir.org for R4 is exported, never used unless named', () => {
    expect(DEFAULT_TERMINOLOGY_SERVER).toBe('https://tx.fhir.org/r4');
  });

  it('without servers there is no engine: no value is sent anywhere by default', () => {
    expect(() => createTerminology({} as never)).toThrow('needs servers');
    expect(() => createTerminology({ servers: [] })).toThrow('needs servers');
  });

  it('POSTs Parameters to <url>/ValueSet/$validate-code with the headers of the server', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx.example.org/r4/', headers: { Authorization: 'Bearer t' } }],
      fetch: s.fetch,
    });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0] as Call;
    expect(call.url).toBe('https://tx.example.org/r4/ValueSet/$validate-code');
    expect(call.headers['Content-Type']).toBe('application/fhir+json');
    expect(call.headers.Authorization).toBe('Bearer t');
    expect(param(call, 'code')?.valueCode).toBe('male');
  });

  it('the type of the value shapes the question', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    await ask(engine, { text: 'male' }, 'CodeableConcept');
    expect(param(s.calls[0] as Call, 'codeableConcept')).toBeDefined();
  });

  it('not in the value set', async () => {
    const s = server(() => parameters(result(false), issues('not-in-vs')));
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    expect(await ask(engine, 'foo', 'code')).toEqual({ verdict: 'not-in' });
  });

  it('a value set the server does not have (404), a broken answer, no connection, a timeout — unknown, with the reason', async () => {
    const cases: [() => unknown, RegExp][] = [
      [() => notFound, /HTTP 404/],
      [() => 'not json at all', /./],
      [() => new Error('offline'), /offline/],
    ];
    for (const [answer, reason] of cases) {
      const s = server(answer as never);
      const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
      const got = (await ask(engine, 'male', 'code')) as { verdict: string; reason?: string };
      expect(got.verdict).toBe('unknown');
      expect(got.reason).toMatch(reason);
    }
    // A server that never answers: `fetch` rejects with the reason its signal was aborted with.
    const slow = (async (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    for (const [batchSize, operation] of [
      [1, '$validate-code'],
      [100, '$batch-validate-code'],
    ] as const) {
      const engine = createTerminology({
        servers: [{ url: 'https://tx', timeoutMs: 20, batchSize }],
        fetch: slow,
      });
      const answers = await engine.validateCodes?.(
        ['male', 'female'].map((value) => ({
          valueSet: VS,
          value,
          type: 'code',
          strength: 'required' as const,
        })),
      );
      const unanswered = {
        verdict: 'unknown',
        reason: `https://tx/ValueSet/${operation}: no answer in 20 ms`,
      };
      expect(answers).toEqual([unanswered, unanswered]);
    }
  });

  it('a server without `timeoutMs` is given DEFAULT_TERMINOLOGY_TIMEOUT_MS, one question or a batch; its own number wins', async () => {
    expect(DEFAULT_TERMINOLOGY_TIMEOUT_MS).toBe(10_000);
    // The time each request is given: what the engine arms its abort with.
    const given = async (options: { timeoutMs?: number; batchSize?: number }) => {
      const s = server(() => parameters(result(true)));
      const engine = createTerminology({
        servers: [{ url: 'https://tx', ...options }],
        fetch: s.fetch,
      });
      const armed: number[] = [];
      const timers: unknown[] = [];
      const cleared: unknown[] = [];
      const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        armed.push(ms ?? 0);
        const timer = real.set(fn, 1000);
        timers.push(timer);
        return timer;
      }) as unknown as typeof setTimeout;
      globalThis.clearTimeout = ((timer: unknown) => {
        cleared.push(timer);
        real.clear(timer as never);
      }) as unknown as typeof clearTimeout;
      try {
        await engine.validateCodes?.([
          { valueSet: VS, value: 'male', type: 'code', strength: 'required' },
          { valueSet: VS, value: 'female', type: 'code', strength: 'required' },
        ]);
      } finally {
        globalThis.setTimeout = real.set;
        globalThis.clearTimeout = real.clear;
        for (const timer of timers) real.clear(timer as never);
      }
      // A request that was answered leaves no timer behind.
      expect(cleared).toEqual(timers);
      return { armed, urls: s.calls.map((c) => c.url.slice(c.url.lastIndexOf('$'))) };
    };
    expect(await given({ batchSize: 1 })).toEqual({
      armed: [DEFAULT_TERMINOLOGY_TIMEOUT_MS, DEFAULT_TERMINOLOGY_TIMEOUT_MS],
      urls: ['$validate-code', '$validate-code'],
    });
    expect(await given({ batchSize: 1, timeoutMs: 70 })).toMatchObject({ armed: [70, 70] });
    const batch = await given({});
    expect(batch.urls[0]).toBe('$batch-validate-code');
    expect(batch.armed[0]).toBe(DEFAULT_TERMINOLOGY_TIMEOUT_MS);
    expect((await given({ timeoutMs: 70 })).armed[0]).toBe(70);
  });

  it('an answer with an error status is not read, whatever its body; the status is the reason', async () => {
    const s = server(() => parameters(result(true)), 500);
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    expect(await ask(engine, 'male', 'code')).toMatchObject({
      verdict: 'unknown',
      reason: expect.stringContaining('HTTP 500'),
    });
  });

  it('a value it cannot ask about is unknown, and the server is not asked', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    expect(await ask(engine, 42)).toMatchObject({ verdict: 'unknown', reason: expect.any(String) });
    expect(s.calls).toHaveLength(0);
  });
});

describe('createTerminology: a chain', () => {
  it('the first definite answer wins; the rest are not asked', async () => {
    const a = server(() => parameters(result(false), issues('not-in-vs')));
    const b = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://a' }, { url: 'https://b' }],
      fetch: (async (url: string, init: RequestInit) =>
        (url.startsWith('https://a') ? a.fetch : b.fetch)(url, init)) as unknown as typeof fetch,
    });
    expect(await ask(engine, 'foo', 'code')).toEqual({ verdict: 'not-in' });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
  });

  it('a server that cannot tell passes the question on', async () => {
    const a = server(() => notFound);
    const b = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://a' }, { url: 'https://b' }],
      fetch: (async (url: string, init: RequestInit) =>
        (url.startsWith('https://a') ? a.fetch : b.fetch)(url, init)) as unknown as typeof fetch,
    });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });

  it('an engine of your own can stand in the chain — first, or after a server', async () => {
    const own = {
      validateCode: (vs: string) =>
        vs.startsWith('http://example.org/') ? ('in' as const) : ('unknown' as const),
    };
    const s = server(() => parameters(result(false), issues('not-in-vs')));
    const engine = createTerminology({ servers: [own, { url: 'https://tx' }], fetch: s.fetch });
    expect(await ask(engine, 'x', 'code', 'http://example.org/ValueSet/local')).toEqual({
      verdict: 'in',
    });
    expect(s.calls).toHaveLength(0);
    expect(await ask(engine, 'x', 'code')).toEqual({ verdict: 'not-in' });
    expect(s.calls).toHaveLength(1);
  });

  it('an engine that throws is passed over', async () => {
    const broken = {
      validateCode: () => {
        throw new Error('boom');
      },
    };
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({ servers: [broken, { url: 'https://tx' }], fetch: s.fetch });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
  });

  it('an engine that throws, with no one after it: unknown, and the reason says what it threw', async () => {
    const broken = {
      validateCode: () => {
        throw new Error('boom');
      },
    };
    const engine = createTerminology({ servers: [broken] });
    const answer = (await ask(engine, 'male', 'code')) as { verdict: string; reason?: string };
    expect(answer.verdict).toBe('unknown');
    expect(answer.reason).toContain('boom');
  });

  it('an engine may answer with a display mismatch', async () => {
    const own = {
      validateCode: () => ({
        verdict: 'in' as const,
        displayMismatch: { provided: 'Mail', canonical: 'Male' },
      }),
    };
    const engine = createTerminology({ servers: [own] });
    expect(await ask(engine, { system: G, code: 'male', display: 'Mail' }, 'Coding')).toEqual({
      verdict: 'in',
      displayMismatch: { provided: 'Mail', canonical: 'Male' },
    });
  });

  it('nobody can tell — unknown', async () => {
    const engine = createTerminology({ servers: [{ validateCode: () => 'unknown' as const }] });
    // An engine that gives no reason is named in the reason: it is never lost.
    expect(await ask(engine, 'male', 'code')).toEqual({
      verdict: 'unknown',
      reason: 'engine: cannot tell',
    });
  });

  it('a value that cannot be asked keeps its reason in a batch too', async () => {
    const s = server((call) =>
      parameters(
        ...call.body.parameter.map(() => ({
          name: 'validation',
          resource: parameters(result(true)),
        })),
      ),
    );
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    const [bad, good] = await engine.validateCodes([
      { valueSet: VS, value: { code: 'x' }, type: 'Coding', strength: 'required' },
      { valueSet: VS, value: 'male', type: 'code', strength: 'required' },
    ]);
    expect(s.calls[0]?.url).toEndWith('/ValueSet/$batch-validate-code');
    expect(bad).toEqual({
      verdict: 'unknown',
      reason: 'the value is not a code, Coding or CodeableConcept that can be asked about',
    });
    expect(good).toEqual({ verdict: 'in' });
  });

  it('valueSets: a server is asked only about value sets with these prefixes', async () => {
    const local = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://local', valueSets: ['http://example.org/'] }],
      fetch: local.fetch,
    });
    expect(await ask(engine, 'male', 'code')).toEqual({
      verdict: 'unknown',
      reason: 'no server in the chain is asked about this value set or code system',
    });
    expect(local.calls).toHaveLength(0);
    expect(await ask(engine, 'x', 'code', 'http://example.org/ValueSet/a')).toEqual({
      verdict: 'in',
    });
    expect(local.calls).toHaveLength(1);
  });

  it('systems: a server is asked only about codes of these systems — any coding will do', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://snomed', systems: ['http://snomed.info/sct'] }],
      fetch: s.fetch,
    });
    expect(await ask(engine, { system: G, code: 'male' }, 'Coding')).toEqual({
      verdict: 'unknown',
      reason: 'no server in the chain is asked about this value set or code system',
    });
    expect(await ask(engine, 'male', 'code')).toEqual({
      verdict: 'unknown',
      reason: 'no server in the chain is asked about this value set or code system',
    });
    expect(s.calls).toHaveLength(0);
    const cc = {
      coding: [
        { system: G, code: 'male' },
        { system: 'http://snomed.info/sct', code: '248153007' },
      ],
    };
    expect(await ask(engine, cc, 'CodeableConcept')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(1);
  });

  it('valueSets or systems: either one is enough', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx', valueSets: ['http://example.org/'], systems: [G] }],
      fetch: s.fetch,
    });
    expect(await ask(engine, { system: G, code: 'male' }, 'Coding')).toEqual({ verdict: 'in' });
    expect(await ask(engine, 'x', 'code', 'http://example.org/ValueSet/a')).toEqual({
      verdict: 'in',
    });
    expect(s.calls).toHaveLength(2);
  });
});

describe('createTerminology: answers kept', () => {
  it('in memory: one question is asked once', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    await ask(engine, 'male', 'code');
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(1);
    await ask(engine, 'female', 'code');
    await ask(engine, 'male', 'code', 'http://example.org/ValueSet/other');
    expect(s.calls).toHaveLength(3);
  });

  it('only a definite answer is kept: unknown is asked again', async () => {
    let n = 0;
    const s = server(() => (n++ === 0 ? notFound : parameters(result(true))));
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    expect(await ask(engine, 'male', 'code')).toMatchObject({ verdict: 'unknown' });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(2);
  });

  it('cache: false — every question goes to the chain', async () => {
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      cache: false,
    });
    await ask(engine, 'male', 'code');
    await ask(engine, 'male', 'code');
    expect(s.calls).toHaveLength(2);
  });

  it('the answers kept in memory are in the cache given — the one of a context', async () => {
    const cache = createCache();
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch, cache });
    await ask(engine, 'male', 'code');
    await ask(engine, 'male', 'code');
    expect(s.calls).toHaveLength(1);
    expect(cache.stats().map((n) => [n.name, n.size])).toEqual([['fhirschema.terminology', 1]]);
    // What is in a cache can be asked again: cleared, the question goes to the server.
    await cache.clear();
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(2);
    // The size of the namespace is a named constant: taken with it, it is the same namespace.
    expect(() =>
      cache.namespace('fhirschema.terminology', { max: TERMINOLOGY_ANSWERS_KEPT }),
    ).not.toThrow();
    expect(() =>
      cache.namespace('fhirschema.terminology', { max: TERMINOLOGY_ANSWERS_KEPT + 1 }),
    ).toThrow('other options');
  });

  it('two engines over one cache do not answer for each other', async () => {
    const cache = createCache();
    const yes = server(() => parameters(result(true)));
    const no = server(() => parameters(result(false)));
    const one = createTerminology({ servers: [{ url: 'https://a' }], fetch: yes.fetch, cache });
    const two = createTerminology({ servers: [{ url: 'https://b' }], fetch: no.fetch, cache });
    expect(await ask(one, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(await ask(two, 'male', 'code')).toEqual({ verdict: 'not-in' });
    expect(await ask(one, 'male', 'code')).toEqual({ verdict: 'in' });
    expect([yes.calls.length, no.calls.length]).toEqual([1, 1]);
    expect(cache.stats().map((n) => [n.name, n.size])).toEqual([['fhirschema.terminology', 2]]);
  });

  it('a store of files under `cache`, and files with nothing kept, are errors that say what to write', async () => {
    const kept = new Map<string, CachedAnswer>();
    const files: TerminologyCache = { get: (k) => kept.get(k), set: (k, a) => void kept.set(k, a) };
    expect(() =>
      createTerminology({ servers: [{ url: 'https://tx' }], cache: files as never }),
    ).toThrow('fileCache: fileTerminologyCache(dir)');
    expect(() =>
      createTerminology({ servers: [{ url: 'https://tx' }], cache: false, fileCache: files }),
    ).toThrow('leave one of them out');
  });

  it('an answer read from the files is kept in memory: the files are read once', async () => {
    const kept = new Map<string, CachedAnswer>([
      [terminologyKey(VS, 'code', 'male'), { verdict: 'in', by: 'https://tx' }],
    ]);
    let reads = 0;
    const files: TerminologyCache = {
      get: (k) => {
        reads++;
        return kept.get(k);
      },
      set: (k, a) => void kept.set(k, a),
    };
    const s = server(() => parameters(result(false)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: files,
    });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect([reads, s.calls.length]).toEqual([1, 0]);
  });

  it('a store of your own: asked first, written with the server that answered', async () => {
    const kept = new Map<string, CachedAnswer>();
    const cache: TerminologyCache = { get: (k) => kept.get(k), set: (k, a) => void kept.set(k, a) };
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: cache,
      now: () => 1000,
    });
    await ask(engine, 'male', 'code');
    expect(kept.get(terminologyKey(VS, 'code', 'male'))).toEqual({
      verdict: 'in',
      by: 'https://tx',
      at: 1000,
    });
    // Another engine with the same cache: no question to the server.
    const again = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: cache,
    });
    expect(await ask(again, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(1);
  });

  it('an answer of an engine is kept as by: engine; a display mismatch is kept too', async () => {
    const kept = new Map<string, CachedAnswer>();
    const cache: TerminologyCache = { get: (k) => kept.get(k), set: (k, a) => void kept.set(k, a) };
    const own = {
      validateCode: () => ({
        verdict: 'in' as const,
        displayMismatch: { provided: 'a', canonical: 'b' },
      }),
    };
    await ask(createTerminology({ servers: [own], fileCache: cache, now: () => 7 }), 'x', 'code');
    expect([...kept.values()]).toEqual([
      { verdict: 'in', displayMismatch: { provided: 'a', canonical: 'b' }, by: 'engine', at: 7 },
    ]);
  });

  it('the key: value set, type and value', () => {
    expect(terminologyKey(VS, 'code', 'male')).not.toBe(terminologyKey(VS, 'Coding', 'male'));
    expect(terminologyKey(VS, 'code', 'male')).not.toBe(
      terminologyKey(`${VS}|4.0.1`, 'code', 'male'),
    );
    expect(terminologyKey(VS, 'Coding', { system: G, code: 'male' })).not.toBe(
      terminologyKey(VS, 'Coding', { system: G, code: 'male', display: 'Male' }),
    );
  });
});

describe('fileTerminologyCache: on disk, between runs', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });
  const folder = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fs-tx-'));
    dirs.push(dir);
    return join(dir, 'cache');
  };

  it('one file per question; a new engine reads it without the server', async () => {
    const dir = await folder();
    const s = server(() => parameters(result(true)));
    const first = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: fileTerminologyCache(dir),
    });
    await ask(first, 'male', 'code');
    await ask(first, 'female', 'code');
    expect((await readdir(dir)).filter((f) => f.endsWith('.json'))).toHaveLength(2);
    const offline = server(() => new Error('offline'));
    const second = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: offline.fetch,
      fileCache: fileTerminologyCache(dir),
    });
    expect(await ask(second, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(offline.calls).toHaveLength(0);
  });

  it('an answer read from the cache is kept in memory: the cache is read once', async () => {
    let reads = 0;
    const cache = {
      get: async (_key: string) => {
        reads++;
        return { verdict: 'in' as const, by: 'https://tx' };
      },
      set: async () => {},
    };
    const s = server(() => parameters(result(true)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: cache,
    });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(reads).toBe(1);
    expect(s.calls).toHaveLength(0);
  });

  it('nothing kept — undefined; a missing folder is not an error', async () => {
    const cache = fileTerminologyCache(await folder());
    expect(await cache.get('nothing')).toBeUndefined();
  });

  it('a file whose key is another one is not taken (a renamed or copied file)', async () => {
    const dir = await folder();
    const cache = fileTerminologyCache(dir);
    await cache.set('a', { verdict: 'in', by: 'https://tx' });
    await cache.set('b', { verdict: 'not-in', by: 'https://tx' });
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    const read = async (f: string) =>
      JSON.parse(await readFile(join(dir, f), 'utf8')) as { key: string };
    let fileA = '';
    let fileB = '';
    for (const f of files) {
      if ((await read(f)).key === 'a') fileA = f;
      else fileB = f;
    }
    expect(fileA && fileB).toBeTruthy();
    await writeFile(join(dir, fileB), await readFile(join(dir, fileA), 'utf8'));
    expect(await cache.get('b')).toBeUndefined();
    expect(await cache.get('a')).toEqual({ verdict: 'in', by: 'https://tx' });
  });

  it('the file holds the key: another key is not read from it', async () => {
    const dir = await folder();
    const cache = fileTerminologyCache(dir);
    await cache.set('a', { verdict: 'in', by: 'https://tx' });
    expect(await cache.get('a')).toEqual({ verdict: 'in', by: 'https://tx' });
    expect(await cache.get('b')).toBeUndefined();
  });
});

describe('validateCodes: a batch', () => {
  it('answers in the order asked, no more than `concurrency` at once', async () => {
    let inFlight = 0;
    let most = 0;
    const doFetch = (async (_url: string, init: RequestInit) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const code = JSON.parse(String(init.body)).parameter.find(
        (p: { name: string }) => p.name === 'code',
      ).valueCode;
      return new Response(JSON.stringify(parameters(result(code !== 'foo'))), { status: 200 });
    }) as unknown as typeof fetch;
    const engine = createTerminology({
      servers: [{ url: 'https://tx', batchSize: 1 }],
      fetch: doFetch,
      concurrency: 2,
    });
    const codes = ['male', 'foo', 'female', 'other', 'foo2', 'unknown'];
    const answers = await engine.validateCodes?.(
      codes.map((value) => ({ valueSet: VS, value, type: 'code', strength: 'required' })),
    );
    expect(answers?.map((a) => (typeof a === 'string' ? a : a.verdict))).toEqual([
      'in',
      'not-in',
      'in',
      'in',
      'in',
      'in',
    ]);
    expect(most).toBe(2);
  });
});

// Up to R5 `CapabilityStatement.format` may say xml | json | ttl, yet it is bound to mimetypes,
// which holds none of the three. The Java validator does not ask about them there
// (isFormatShortcut); a mime type in the same list, and the same word elsewhere, are asked.
describe('CapabilityStatement.format: xml | json | ttl are not asked about', async () => {
  const pkg = 'hl7.fhir.r4.core';
  const available = packageAvailable(pkg);
  const MIME = 'http://hl7.org/fhir/ValueSet/mimetypes';
  const run = async (resource: unknown, settings?: ValidateSettings) =>
    validate(await packageContext([pkg], [], settings ? { settings } : {}), resource);
  const asked = async (resource: unknown) => {
    const result = await run(resource);
    return (result.deferred ?? [])
      .filter((d) => d.type === 'terminology' && d.valueSet.split('|')[0] === MIME)
      .map((d) => `${d.path.join('.')} ${String((d as { value?: unknown }).value)}`);
  };

  it.skipIf(!available)('the three words are not asked, a mime type in the list is', async () => {
    const cs = {
      resourceType: 'CapabilityStatement',
      status: 'active',
      date: '2024-01-01',
      kind: 'instance',
      fhirVersion: '4.0.1',
      format: ['xml', 'json', 'ttl', 'application/fhir+json'],
    };
    expect(await asked(cs)).toEqual(['format.3 application/fhir+json']);
  });

  it.skipIf(!available)('bindingExceptions: [] — the three words are asked as well', async () => {
    const cs = {
      resourceType: 'CapabilityStatement',
      status: 'active',
      date: '2024-01-01',
      kind: 'instance',
      fhirVersion: '4.0.1',
      format: ['xml', 'json'],
    };
    const result = await run(cs, { bindingExceptions: [] });
    const paths = (result.deferred ?? [])
      .filter((d) => d.type === 'terminology' && d.valueSet.split('|')[0] === MIME)
      .map((d) => d.path.join('.'));
    expect(paths).toEqual(['format.0', 'format.1']);
  });

  it.skipIf(!available)(
    'the entry names one element: patchFormat, bound to mimetypes too, is asked',
    async () => {
      const cs = {
        resourceType: 'CapabilityStatement',
        status: 'active',
        date: '2024-01-01',
        kind: 'instance',
        fhirVersion: '4.0.1',
        format: ['json'],
        patchFormat: ['json'],
      };
      expect(await asked(cs)).toEqual(['patchFormat.0 json']);
    },
  );

  it.skipIf(!available)(
    'beforeFhirVersion is read: an entry that ends before R4 does not apply in R4',
    async () => {
      const cs = {
        resourceType: 'CapabilityStatement',
        status: 'active',
        date: '2024-01-01',
        kind: 'instance',
        fhirVersion: '4.0.1',
        format: ['json'],
      };
      const bindingExceptions = [
        {
          valueSet: MIME,
          type: 'CapabilityStatement',
          path: 'format',
          values: ['json'],
          beforeFhirVersion: '4',
        },
      ];
      const result = await run(cs, { bindingExceptions });
      const paths = (result.deferred ?? [])
        .filter((d) => d.type === 'terminology' && d.valueSet.split('|')[0] === MIME)
        .map((d) => d.path.join('.'));
      expect(paths).toEqual(['format.0']);
    },
  );

  it.skipIf(!available)('the same word elsewhere under mimetypes is asked', async () => {
    const doc = {
      resourceType: 'DocumentReference',
      status: 'current',
      content: [{ attachment: { contentType: 'json' } }],
    };
    expect(await asked(doc)).toEqual(['content.0.attachment.contentType json']);
  });
});

// `ValueSet/$batch-validate-code` as tx.fhir.org answers it (run 12 Dec 2026): Parameters with one
// `validation` per question — the Parameters of the answer, or an OperationOutcome.
describe('createTerminology: questions in batches', () => {
  type Validation = {
    name: string;
    resource: { parameter: Array<{ name: string; [k: string]: unknown }> };
  };
  const codeOf = (v: Validation) =>
    (v.resource.parameter.find((p) => p.name === 'code')?.valueCode as string | undefined) ??
    (
      v.resource.parameter.find((p) => p.name === 'coding')?.valueCoding as
        | { code?: string }
        | undefined
    )?.code;
  const answerFor = (code: string | undefined) =>
    code === 'nope'
      ? notFound
      : code === 'foo'
        ? parameters(result(false), issues('not-in-vs'))
        : parameters(result(true));
  // The batch endpoint answers each validation; $validate-code answers one question.
  function batchServer(opts: { batch?: 'ok' | 404 | 400 | 'short' | 'throw' } = {}) {
    const calls: Array<{ url: string; size: number }> = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { parameter: Validation[] };
      if (url.endsWith('$batch-validate-code')) {
        calls.push({ url, size: body.parameter.length });
        if (opts.batch === 'throw') throw new Error('no connection');
        if (opts.batch === 404) return new Response(JSON.stringify(notFound), { status: 404 });
        if (opts.batch === 400) return new Response(JSON.stringify(notFound), { status: 400 });
        const said = body.parameter.map((v) => ({
          name: 'validation',
          resource: answerFor(codeOf(v)),
        }));
        if (opts.batch === 'short') said.pop();
        return new Response(JSON.stringify(parameters(...said)), { status: 200 });
      }
      calls.push({ url, size: 1 });
      const code = (body.parameter as unknown as Array<{ name: string; valueCode?: string }>).find(
        (p) => p.name === 'code',
      )?.valueCode;
      const out = answerFor(code);
      return new Response(JSON.stringify(out), { status: out === notFound ? 404 : 200 });
    }) as unknown as typeof fetch;
    return { calls, fetch: doFetch };
  }
  const requests = (...codes: string[]) =>
    codes.map((value) => ({ valueSet: VS, value, type: 'code', strength: 'required' }));
  const verdicts = (answers: unknown[] | undefined) =>
    answers?.map((a) => (typeof a === 'string' ? a : (a as { verdict: string }).verdict));

  it('several questions go in one request, each answered in order', async () => {
    const s = batchServer();
    const engine = createTerminology({ servers: [{ url: 'https://tx/r4/' }], fetch: s.fetch });
    const answers = await engine.validateCodes?.(requests('male', 'foo', 'female', 'nope'));
    expect(verdicts(answers)).toEqual(['in', 'not-in', 'in', 'unknown']);
    expect(s.calls).toEqual([{ url: 'https://tx/r4/ValueSet/$batch-validate-code', size: 4 }]);
  });

  it('a batch carries the headers of the server', async () => {
    const seen: Array<Record<string, string>> = [];
    const doFetch = (async (_url: string, init: RequestInit) => {
      seen.push(init.headers as Record<string, string>);
      const body = JSON.parse(String(init.body)) as { parameter: unknown[] };
      const said = body.parameter.map(() => ({
        name: 'validation',
        resource: parameters(result(true)),
      }));
      return new Response(JSON.stringify(parameters(...said)), { status: 200 });
    }) as unknown as typeof fetch;
    const engine = createTerminology({
      servers: [{ url: 'https://tx', headers: { Authorization: 'Bearer t' } }],
      fetch: doFetch,
    });
    await engine.validateCodes?.(requests('male', 'female'));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.Authorization).toBe('Bearer t');
    expect(seen[0]?.['Content-Type']).toBe('application/fhir+json');
  });

  it('batchSize splits the questions; 1 — one $validate-code each', async () => {
    const s = batchServer();
    const engine = createTerminology({
      servers: [{ url: 'https://tx', batchSize: 2 }],
      fetch: s.fetch,
    });
    await engine.validateCodes?.(requests('a', 'b', 'c', 'd', 'e'));
    expect(s.calls.map((c) => c.size).sort()).toEqual([1, 2, 2]);
    const one = batchServer();
    const single = createTerminology({
      servers: [{ url: 'https://tx', batchSize: 1 }],
      fetch: one.fetch,
    });
    await single.validateCodes?.(requests('a', 'b'));
    expect(one.calls.map((c) => c.url)).toEqual([
      'https://tx/ValueSet/$validate-code',
      'https://tx/ValueSet/$validate-code',
    ]);
  });

  it('only what is not kept is asked; the same question twice is asked once', async () => {
    const s = batchServer();
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    await ask(engine, 'male', 'code');
    const answers = await engine.validateCodes?.(requests('male', 'female', 'female', 'foo'));
    expect(verdicts(answers)).toEqual(['in', 'in', 'in', 'not-in']);
    expect(s.calls.map((c) => c.size)).toEqual([1, 2]);
  });

  it('each answer of a batch is kept on its own', async () => {
    const kept = new Map<string, CachedAnswer>();
    const cache: TerminologyCache = { get: (k) => kept.get(k), set: (k, a) => void kept.set(k, a) };
    const s = batchServer();
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: cache,
      now: () => 5,
    });
    await engine.validateCodes?.(requests('male', 'foo', 'nope'));
    expect(kept.get(terminologyKey(VS, 'code', 'male'))).toEqual({
      verdict: 'in',
      by: 'https://tx',
      at: 5,
    });
    expect(kept.get(terminologyKey(VS, 'code', 'foo'))).toEqual({
      verdict: 'not-in',
      by: 'https://tx',
      at: 5,
    });
    // No answer is not kept.
    expect(kept.has(terminologyKey(VS, 'code', 'nope'))).toBe(false);
  });

  it('a server without the operation is asked one by one from then on', async () => {
    const s = batchServer({ batch: 404 });
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    expect(verdicts(await engine.validateCodes?.(requests('male', 'foo')))).toEqual([
      'in',
      'not-in',
    ]);
    expect(verdicts(await engine.validateCodes?.(requests('a', 'b')))).toEqual(['in', 'in']);
    expect(s.calls.filter((c) => c.url.endsWith('$batch-validate-code'))).toHaveLength(1);
    expect(s.calls.filter((c) => c.url.endsWith('/$validate-code'))).toHaveLength(4);
  });

  it('an answer that does not match the questions is no answer, with the reason; it does not turn the batch operation off', async () => {
    const s = batchServer({ batch: 'short' });
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    const answers = (await engine.validateCodes?.(requests('male', 'foo'))) as {
      verdict: string;
      reason?: string;
    }[];
    expect(verdicts(answers)).toEqual(['unknown', 'unknown']);
    expect(answers[0]?.reason).toBeTruthy();
    expect(s.calls.filter((c) => c.url.endsWith('/$validate-code'))).toHaveLength(0);
    await engine.validateCodes?.(requests('a', 'b'));
    expect(s.calls.filter((c) => c.url.endsWith('$batch-validate-code'))).toHaveLength(2);
  });

  it('a 400 is no answer for that batch, with the status; the batch operation stays on', async () => {
    const s = batchServer({ batch: 400 });
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    const answers = (await engine.validateCodes?.(requests('male', 'foo'))) as {
      verdict: string;
      reason?: string;
    }[];
    expect(verdicts(answers)).toEqual(['unknown', 'unknown']);
    expect(answers[0]?.reason).toContain('HTTP 400');
    expect(s.calls.filter((c) => c.url.endsWith('/$validate-code'))).toHaveLength(0);
    await engine.validateCodes?.(requests('a', 'b'));
    expect(s.calls.filter((c) => c.url.endsWith('$batch-validate-code'))).toHaveLength(2);
  });

  it('no connection: no answer, and the batch operation is still tried next time', async () => {
    const s = batchServer({ batch: 'throw' });
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    expect(verdicts(await engine.validateCodes?.(requests('male', 'foo')))).toEqual([
      'unknown',
      'unknown',
    ]);
    await engine.validateCodes?.(requests('male', 'foo'));
    expect(s.calls.filter((c) => c.url.endsWith('$batch-validate-code'))).toHaveLength(2);
    expect(s.calls.filter((c) => c.url.endsWith('/$validate-code'))).toHaveLength(0);
  });

  it('what the first server could not tell goes, in a batch, to the next', async () => {
    const first = batchServer();
    const second = batchServer();
    const doFetch = ((url: string, init: RequestInit) =>
      url.startsWith('https://one')
        ? first.fetch(url, init)
        : second.fetch(url, init)) as unknown as typeof fetch;
    const engine = createTerminology({
      servers: [{ url: 'https://one', valueSets: ['http://other'] }, { url: 'https://two' }],
      fetch: doFetch,
    });
    await engine.validateCodes?.(requests('male', 'foo'));
    expect(first.calls).toHaveLength(0);
    expect(second.calls).toEqual([{ url: 'https://two/ValueSet/$batch-validate-code', size: 2 }]);
    const both = createTerminology({
      servers: [{ url: 'https://one' }, { url: 'https://two' }],
      fetch: doFetch,
    });
    const answers = await both.validateCodes?.(requests('nope', 'male'));
    expect(verdicts(answers)).toEqual(['unknown', 'in']);
    expect(second.calls.at(-1)).toEqual({
      url: 'https://two/ValueSet/$validate-code',
      size: 1,
    });
  });

  it('a value with nothing to ask is not sent', async () => {
    const s = batchServer();
    const engine = createTerminology({ servers: [{ url: 'https://tx' }], fetch: s.fetch });
    const answers = await engine.validateCodes?.([
      { valueSet: VS, value: 'male', type: 'code', strength: 'required' },
      { valueSet: VS, value: { code: 'male' }, type: 'Coding', strength: 'required' },
      { valueSet: VS, value: 'female', type: 'code', strength: 'required' },
    ]);
    expect(verdicts(answers)).toEqual(['in', 'unknown', 'in']);
    expect(s.calls).toEqual([{ url: 'https://tx/ValueSet/$batch-validate-code', size: 2 }]);
  });
});

describe('createTerminology: ttlMs', () => {
  it('an answer older than ttlMs is asked again and replaced', async () => {
    let clock = 0;
    let said = true;
    const kept = new Map<string, CachedAnswer>();
    const cache: TerminologyCache = { get: (k) => kept.get(k), set: (k, a) => void kept.set(k, a) };
    const s = server(() => parameters(result(said)));
    const engine = createTerminology({
      servers: [{ url: 'https://tx', batchSize: 1 }],
      fetch: s.fetch,
      fileCache: cache,
      ttlMs: 100,
      now: () => clock,
    });
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    clock = 100;
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(1);
    clock = 101;
    said = false;
    expect(await ask(engine, 'male', 'code')).toEqual({ verdict: 'not-in' });
    expect(s.calls).toHaveLength(2);
    expect(kept.get(terminologyKey(VS, 'code', 'male'))).toEqual({
      verdict: 'not-in',
      by: 'https://tx',
      at: 101,
    });
  });

  it('it holds for a cache on disk too — and for an answer kept without a time', async () => {
    const kept = new Map<string, CachedAnswer>([
      [terminologyKey(VS, 'code', 'male'), { verdict: 'not-in', by: 'old' }],
    ]);
    const cache: TerminologyCache = { get: (k) => kept.get(k), set: (k, a) => void kept.set(k, a) };
    const s = server(() => parameters(result(true)));
    const withTtl = createTerminology({
      servers: [{ url: 'https://tx', batchSize: 1 }],
      fetch: s.fetch,
      fileCache: cache,
      ttlMs: 1000,
      now: () => 50,
    });
    expect(await ask(withTtl, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(1);
    kept.set(terminologyKey(VS, 'code', 'female'), { verdict: 'not-in', by: 'old' });
    const without = createTerminology({
      servers: [{ url: 'https://tx', batchSize: 1 }],
      fetch: s.fetch,
      fileCache: cache,
    });
    expect(await ask(without, 'female', 'code')).toEqual({ verdict: 'not-in' });
    expect(s.calls).toHaveLength(1);
  });
});

describe('jsonTerminologyCache: one file, read into memory', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });
  const folder = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fs-tx-json-'));
    dirs.push(dir);
    return dir;
  };
  it('answers from the file without the server; the file is read once', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const s = server(() => parameters(result(true)));
    const recording = jsonTerminologyCache(file, { record: true });
    const first = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: recording,
    });
    await ask(first, 'male', 'code');
    await ask(first, 'female', 'code');
    await recording.save();
    const kept = JSON.parse(await readFile(file, 'utf8'));
    expect(Object.keys(kept)).toHaveLength(2);
    expect(Object.keys(kept)).toEqual([...Object.keys(kept)].sort());
    const offline = server(() => new Error('offline'));
    const second = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: offline.fetch,
      fileCache: jsonTerminologyCache(file),
    });
    expect(await ask(second, 'male', 'code')).toEqual({ verdict: 'in' });
    expect(await ask(second, 'female', 'code')).toEqual({ verdict: 'in' });
    expect(offline.calls).toHaveLength(0);
  });

  it('without record the file is not written', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const s = server(() => parameters(result(true)));
    const cache = jsonTerminologyCache(file);
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache: cache,
    });
    await ask(engine, 'male', 'code');
    await cache.save();
    expect(await readdir(dir)).toEqual([]);
    expect(await cache.get(terminologyKey(VS, 'code', 'male'))).toMatchObject({ verdict: 'in' });
  });

  it('two recording caches over one file: each keeps its answers — what the other saved is not lost', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const a = jsonTerminologyCache(file, { record: true });
    const b = jsonTerminologyCache(file, { record: true });
    await a.get('x');
    await b.get('x');
    await a.set('a', { verdict: 'in', by: 'https://tx', at: 1 } as never);
    await a.save();
    await b.set('b', { verdict: 'in', by: 'https://tx', at: 1 } as never);
    await b.save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a', 'b']);
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('two recording caches saving at once over one file: no answer is lost', async () => {
    for (let round = 0; round < 10; round++) {
      const dir = await folder();
      const file = join(dir, 'answers.json');
      const a = jsonTerminologyCache(file, { record: true });
      const b = jsonTerminologyCache(file, { record: true });
      await Promise.all([a.get('x'), b.get('x')]);
      await Promise.all([
        a.set('a', { verdict: 'in', by: 'https://tx', at: 1 } as never),
        b.set('b', { verdict: 'in', by: 'https://tx', at: 1 } as never),
      ]);
      await Promise.all([a.save(), b.save()]);
      expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a', 'b']);
    }
  });

  it('an older answer of one cache does not overwrite a newer one another cache saved', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const a = jsonTerminologyCache(file, { record: true });
    const b = jsonTerminologyCache(file, { record: true });
    await a.set('x', { verdict: 'in', by: 'https://tx', at: 1 } as never);
    await a.save();
    await b.set('x', { verdict: 'in', by: 'https://tx', at: 2 } as never);
    await b.save();
    await a.set('y', { verdict: 'in', by: 'https://tx', at: 3 } as never);
    await a.save();
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved.x.at).toBe(2);
    expect(saved.y.at).toBe(3);
  });

  it('a missing file is an empty cache; a broken one is an error, not an empty cache', async () => {
    const dir = await folder();
    expect(await jsonTerminologyCache(join(dir, 'none.json')).get('k')).toBeUndefined();
    await writeFile(join(dir, 'bad.json'), '{ not json');
    await expect(jsonTerminologyCache(join(dir, 'bad.json')).get('k')).rejects.toThrow();
    // A file that is there and cannot be read (a folder in its place) is an error too.
    await expect(jsonTerminologyCache(dir).get('k')).rejects.toThrow('cannot be read');
  });

  it('several processes recording into one file at once lose nothing', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const probe = join(import.meta.dir, '../support/save-probe.ts');
    const each = 15;
    const exits = await Promise.all(
      ['a', 'b', 'c', 'd'].map(
        (prefix) =>
          Bun.spawn(['bun', probe, file, prefix, String(each)], { stderr: 'inherit' }).exited,
      ),
    );
    expect(exits).toEqual([0, 0, 0, 0]);
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8'))).length).toBe(4 * each);
    expect(await readdir(dir)).toEqual(['answers.json']);
  }, 60_000);

  it('a save waits for the lock of the file; a lock that stays is an error that names it, and nothing is lost', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const lock = `${file}.lock`;
    const answer = { verdict: 'in', by: 'https://tx', at: 1 } as never;

    // Another save holds the file and lets it go: this one waits and then writes.
    await writeFile(lock, 'other');
    const waiting = jsonTerminologyCache(file, { record: true, lockWaitMs: 5_000 });
    await waiting.set('a', answer);
    setTimeout(() => void rm(lock), 60);
    await waiting.save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a']);

    // A lock nobody removes: an error, by its file — also for the write nobody waited for.
    await writeFile(lock, 'dead');
    const stuck = jsonTerminologyCache(file, { record: true, lockWaitMs: 30 });
    await stuck.set('b', answer);
    await expect(stuck.save()).rejects.toThrow(
      `is locked for more than 30 ms — another save holds ${lock}`,
    );
    expect(await readFile(lock, 'utf8')).toBe('dead');
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a']);
    // The lock gone, the same answers are saved: nothing was dropped with the error.
    await rm(lock);
    await stuck.save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a', 'b']);
  });

  it('the error of a write nobody waited for is the error of the next set', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    await writeFile(`${file}.lock`, 'dead');
    const cache = jsonTerminologyCache(file, { record: true, lockWaitMs: 0 });
    const answer = { verdict: 'in', by: 'https://tx', at: 1 } as never;
    await cache.set('a', answer);
    await new Promise((done) => setTimeout(done, 50));
    await expect(cache.set('b', answer)).rejects.toThrow('is locked');
    await rm(`${file}.lock`);
    await cache.set('b', answer);
    await cache.save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a', 'b']);
  });

  it('an answer whose write was refused is asked again and reaches the file', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const s = server(() => parameters(result(true)));
    const fileCache = jsonTerminologyCache(file, { record: true, lockWaitMs: 0 });
    const engine = createTerminology({
      servers: [{ url: 'https://tx' }],
      fetch: s.fetch,
      fileCache,
    });
    await writeFile(`${file}.lock`, 'dead');
    await ask(engine, 'male', 'code');
    await new Promise((done) => setTimeout(done, 100));
    // The write of the first answer failed behind the lock: the next answer is told so.
    await expect(ask(engine, 'female', 'code')).rejects.toThrow('is locked');
    await rm(`${file}.lock`);
    // Not kept anywhere: the question goes to the server again, and both are saved.
    expect(await ask(engine, 'female', 'code')).toEqual({ verdict: 'in' });
    expect(s.calls).toHaveLength(3);
    await fileCache.save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toHaveLength(2);
    // And the cache itself: a set that throws keeps nothing.
    const cache = jsonTerminologyCache(join(dir, 'other.json'), { record: true, lockWaitMs: 0 });
    const answer = { verdict: 'in', by: 'https://tx', at: 1 } as never;
    await writeFile(`${join(dir, 'other.json')}.lock`, 'dead');
    await cache.set('a', answer);
    await new Promise((done) => setTimeout(done, 100));
    await expect(cache.set('b', answer)).rejects.toThrow('is locked');
    expect(await cache.get('b')).toBeUndefined();
  });

  it('the lock is gone after a save, also one that failed; a wrong lockWaitMs is an error', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const cache = jsonTerminologyCache(file, { record: true });
    await cache.get('x');
    await writeFile(file, '{ not json');
    await cache.set('a', { verdict: 'in', by: 'https://tx', at: 1 } as never);
    await expect(cache.save()).rejects.toThrow('is not JSON');
    expect(await readdir(dir)).toEqual(['answers.json']);
    for (const lockWaitMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => jsonTerminologyCache(file, { lockWaitMs })).toThrow('lockWaitMs');
    }
  });

  it('a lock that cannot be created because it is held is waited for — on Windows that is EPERM too', () => {
    const coded = (code: string) => Object.assign(new Error(code), { code });
    for (const platform of ['linux', 'darwin', 'win32']) {
      expect(lockIsHeld(coded('EEXIST'), platform)).toBe(true);
      expect(lockIsHeld(coded('ENOSPC'), platform)).toBe(false);
      expect(lockIsHeld(new Error('no code'), platform)).toBe(false);
    }
    // A lock file its holder is removing is still there on Windows and answers EPERM / EACCES.
    expect(lockIsHeld(coded('EPERM'), 'win32')).toBe(true);
    expect(lockIsHeld(coded('EACCES'), 'win32')).toBe(true);
    // Elsewhere the same codes say the folder cannot be written: an error at once.
    expect(lockIsHeld(coded('EPERM'), 'linux')).toBe(false);
    expect(lockIsHeld(coded('EACCES'), 'darwin')).toBe(false);
  });

  it('a lock waited for too long: a lock file that is there, or a folder that cannot be written', () => {
    const coded = (code: string) => Object.assign(new Error(code), { code });
    expect(lockedHint(coded('EEXIST'), 'a.lock')).toBe(
      'another save holds a.lock, or one died and left it: remove the lock file when nothing is saving',
    );
    for (const code of ['EPERM', 'EACCES']) {
      const hint = lockedHint(coded(code), 'a.lock');
      expect(hint).toContain(`a.lock could not be created (${code})`);
      expect(hint).toContain('check its permissions');
      expect(hint).not.toContain('remove the lock file');
    }
  });

  it('a burst of answers is one write; save waits for it', async () => {
    const dir = await folder();
    const file = join(dir, 'answers.json');
    const cache = jsonTerminologyCache(file, { record: true });
    for (const code of ['a', 'b', 'c']) await cache.set(code, { verdict: 'in', by: 'x' });
    await cache.save();
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['a', 'b', 'c']);
  });
});
