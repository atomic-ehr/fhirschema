// createContext (DESIGN.md §5.1): one context, built once, passed first. Every definition
// comes from ctx.fcm and is translated by ctx.fhirschema.
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import {
  type CreateContextOptions,
  createCache,
  createContext,
  provideValidator,
  resolveDeferred,
  validate,
} from '../../src/index.js';
import { sd } from '../support/sd.js';

const THING = sd(
  { type: 'Thing' },
  { 'Thing.name': { min: 1, max: '1', type: [{ code: 'string' }] } },
);
const STRING = sd({ type: 'string', kind: 'primitive-type' });

const contextOver = async (options: Omit<CreateContextOptions, 'fcm'> = {}) => {
  const fcm = createMemoryManager([THING, STRING] as unknown as Record<string, unknown>[]);
  await fcm.init();
  return createContext({ fcm, fhirpath: false, ...options });
};

describe('createContext', () => {
  it('needs fcm: there is no context without a source of definitions', () => {
    expect(() => createContext({} as CreateContextOptions)).toThrow('needs fcm');
  });

  it('a field it does not know is an error that names it', async () => {
    const fcm = createMemoryManager([THING] as unknown as Record<string, unknown>[]);
    expect(() =>
      createContext({ fcm, terminologi: {} } as unknown as CreateContextOptions),
    ).toThrow('does not know the field "terminologi"');
  });

  it('an option by its old name is an error that says the new one', async () => {
    const fcm = createMemoryManager([THING] as unknown as Record<string, unknown>[]);
    const resolver = { resolve: () => 'resolved' as const };
    expect(() =>
      createContext({ fcm, referenceResolver: resolver } as unknown as CreateContextOptions),
    ).toThrow(
      'fhirschema: createContext({ referenceResolver }) was renamed — it is createContext({ references })',
    );
    expect(() =>
      provideValidator({ referenceResolver: resolver } as unknown as Parameters<
        typeof provideValidator
      >[0]),
    ).toThrow(
      'fhirschema: provideValidator({ referenceResolver }) was renamed — it is provideValidator({ references })',
    );
    // A name every object has is not an old name.
    expect(() => createContext({ fcm, constructor: 1 } as unknown as CreateContextOptions)).toThrow(
      'does not know the field "constructor"',
    );
    expect(createContext({ fcm, references: resolver }).references).toBe(resolver);
    expect(() => provideValidator()).not.toThrow();
    expect(() => provideValidator({ references: resolver })).not.toThrow();
  });

  it('fhirschema is not taken from outside: it translates what fcm answers', async () => {
    const fcm = createMemoryManager([THING] as unknown as Record<string, unknown>[]);
    const fhirschema = { resolve: async () => undefined };
    expect(() => createContext({ fcm, fhirschema } as unknown as CreateContextOptions)).toThrow(
      'does not take fhirschema',
    );
  });

  it('cache: every context has one of its own; a given one is taken as it is', async () => {
    const a = await contextOver();
    const b = await contextOver();
    expect(typeof a.cache.namespace).toBe('function');
    expect(a.cache).not.toBe(b.cache);
    const shared = createCache();
    expect((await contextOver({ cache: shared })).cache).toBe(shared);
  });

  it('cache: the folder of files is fileCache — given as cache it is an error that says so', async () => {
    const fcm = createMemoryManager([THING] as unknown as Record<string, unknown>[]);
    expect(() =>
      createContext({
        fcm,
        cache: { dir: '/tmp/x', namespace: 'test' },
      } as unknown as CreateContextOptions),
    ).toThrow('fileCache: { dir, namespace }');
  });

  it('fileCache: the translated definitions are written to the folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-context-'));
    try {
      const ctx = await contextOver({ fileCache: { dir, namespace: 'test' } });
      const result = await validate(ctx, { resourceType: 'Thing' });
      expect(result.issues.map((i) => i.code)).toEqual(['fs301']);
      expect(readdirSync(dir).length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a profile named by validate that is not found is fs701, not passed silently', async () => {
    const ctx = await contextOver();
    const result = await validate(
      ctx,
      { resourceType: 'Thing', name: 'x' },
      { profiles: ['http://example.org/StructureDefinition/nowhere'] },
    );
    expect(result.issues.map((i) => i.code)).toEqual(['fs701']);
  });
});

describe('cache: one definition is one object, whether read from a file or answered', () => {
  const THING_C = sd(
    { type: 'Thing' },
    {
      Thing: {
        constraint: [{ key: 'a', severity: 'error', human: 'bad', expression: 'false' }],
      } as never,
    },
  );
  const P = sd({ type: 'Thing', url: 'http://x/P', base: 'Thing' });
  const run = async (dir: string) => {
    const fcm = createMemoryManager([THING_C, P] as unknown as Record<string, unknown>[]);
    await fcm.init();
    const ctx = createContext({ fcm, fileCache: { dir, namespace: 'test' } });
    const result = await validate(ctx, { resourceType: 'Thing' }, { profiles: ['http://x/P'] });
    return result.issues.map((i) => `${i.code} ${(i.schemaPaths ?? []).length}`);
  };

  it('a cold cache and a warm one give the same findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-context-'));
    try {
      const cold = await run(dir);
      const warm = await run(dir);
      expect(cold).toEqual(['fs601 2']);
      expect(warm).toEqual(cold);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cache: a broken file is an error, not a miss', () => {
  it('a cache file that is not JSON fails the validation, with the file in the message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-context-'));
    try {
      await validate(await contextOver({ fileCache: { dir, namespace: 'test' } }), {
        resourceType: 'Thing',
      });
      const files = readdirSync(dir);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) writeFileSync(join(dir, file), '{ not json');
      const again = validate(await contextOver({ fileCache: { dir, namespace: 'test' } }), {
        resourceType: 'Thing',
      });
      await expect(again).rejects.toThrow('not JSON');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveDeferred: what no engine could tell', () => {
  const CODE = sd({ type: 'code', kind: 'primitive-type' });
  const TAGGED = sd(
    { type: 'Thing' },
    {
      'Thing.tag': {
        min: 0,
        max: '*',
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet: 'http://example.org/vs' },
      } as never,
    },
  );

  it('the same check left unanswered twice is one entry of notChecked, counted, with the reason', async () => {
    const fcm = createMemoryManager([TAGGED, CODE] as unknown as Record<string, unknown>[]);
    await fcm.init();
    const ctx = createContext({
      fcm,
      fhirpath: false,
      terminology: { validateCode: () => ({ verdict: 'unknown', reason: 'https://tx: HTTP 500' }) },
    });
    const result = await resolveDeferred(
      ctx,
      await validate(ctx, { resourceType: 'Thing', tag: ['a', 'b'] }),
    );
    expect(result.issues).toEqual([]);
    const unanswered = (result.notChecked ?? []).filter((n) => n.reason);
    expect(unanswered).toEqual([
      expect.objectContaining({ rule: 'binding', count: 2, reason: 'https://tx: HTTP 500' }),
    ]);
  });
});

describe('resolveDeferred: one result given twice', () => {
  const CODED = sd(
    { type: 'Thing' },
    {
      'Thing.code': {
        min: 0,
        max: '1',
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet: 'http://example.org/vs' },
      } as never,
    },
  );
  const CODE = sd({ type: 'code', kind: 'primitive-type' });
  const over = async (verdict: 'not-in' | 'unknown') => {
    const fcm = createMemoryManager([CODED, CODE] as unknown as Record<string, unknown>[]);
    await fcm.init();
    return createContext({
      fcm,
      fhirpath: false,
      terminology: {
        validateCode: async () =>
          verdict === 'unknown' ? { verdict, reason: 'https://tx: HTTP 500' } : verdict,
      },
    });
  };

  it('each copy gets what the check found', async () => {
    const ctx = await over('not-in');
    const r = await validate(ctx, { resourceType: 'Thing', code: 'z' });
    expect(r.deferred?.length).toBe(1);
    const both = await resolveDeferred(ctx, [r, r]);
    expect(both.map((x) => x.valid)).toEqual([false, false]);
  });

  it('each copy says what was not checked, and why', async () => {
    const ctx = await over('unknown');
    const r = await validate(ctx, { resourceType: 'Thing', code: 'z' });
    const both = await resolveDeferred(ctx, [r, r]);
    expect(both.map((x) => x.notChecked?.map((n) => n.reason))).toEqual([
      ['https://tx: HTTP 500'],
      ['https://tx: HTTP 500'],
    ]);
  });
});
