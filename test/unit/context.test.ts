// createContext (DESIGN.md §5.1): one context, built once, passed first. Every definition
// comes from ctx.fcm and is translated by ctx.fhirschema.
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import { type CreateContextOptions, createContext, validate } from '../../src/index.js';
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

  it('cache: the translated definitions are written to the folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-context-'));
    try {
      const ctx = await contextOver({ cache: { dir, namespace: 'test' } });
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
    const ctx = createContext({ fcm, cache: { dir, namespace: 'test' } });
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
