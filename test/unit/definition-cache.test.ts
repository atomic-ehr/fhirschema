// Where fhirschema keeps definitions (DESIGN.md §5.1): in the cache of the context — the
// answers by the question, the translations by the definition — and every key carries the
// revision of the package manager. Nothing is kept by a module or by a wrapper. No fixtures:
// the managers here are functions over a record.

import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chainManagers,
  createMemoryManager,
  createXverResolver,
  FcmError,
} from '@atomic-ehr/fhir-canonical-manager';
import type { StructureDefinition } from '../../src/converter/types';
import { createCache, createContext, dropTranslations, type PackageManager } from '../../src/index';

type Pkg = { name: string; version: string };
type Held = Record<string, { sd: StructureDefinition; pkg: Pkg }>;

const P = 'http://example.org/fhir/StructureDefinition/p';
const Q = 'http://example.org/fhir/StructureDefinition/q';
const MY = { name: 'my.ig', version: '1.0.0' };
const OTHER = { name: 'other.ig', version: '1.0.0' };

// A profile of Patient; `min` of gender is what an edit of the package changes.
const sd = (url: string, min: number): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url,
    name: url.split('/').pop(),
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    derivation: 'constraint',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    differential: {
      element: [
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.gender', path: 'Patient.gender', min },
      ],
    },
  }) as StructureDefinition;

function manager(held: Held, revision?: () => unknown) {
  let asked = 0;
  const fcm: PackageManager = {
    async resolveEntry(url) {
      asked++;
      const h = held[url];
      if (!h) throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
      return { id: url, resourceType: 'StructureDefinition', package: h.pkg };
    },
    async read(entry) {
      return held[entry.id]?.sd;
    },
    ...(revision ? { revision: revision as () => number } : {}),
  };
  return { fcm, asked: () => asked };
}

const both = (): Held => ({
  [P]: { sd: sd(P, 0), pkg: MY },
  [Q]: { sd: sd(Q, 0), pkg: OTHER },
});
const edit = (held: Held) => {
  held[P] = { sd: sd(P, 1), pkg: MY }; // the same package and version, another content
};

describe('the definitions a context keeps', () => {
  it('are in ctx.cache: the answers and the translations, two namespaces', async () => {
    const ctx = createContext({ fcm: manager(both()).fcm });
    await ctx.fhirschema.resolve(P);
    const kept = Object.fromEntries(ctx.cache.stats().map((s) => [s.name, s.size]));
    expect(kept).toEqual({ 'fhirschema.schemas': 1, 'fhirschema.translations': 1 });
  });

  it('a manager that says its revision: what was kept before a change does not answer after it', async () => {
    const held = both();
    let revision = 1;
    const { fcm, asked } = manager(held, () => revision);
    const ctx = createContext({ fcm });
    const before = await ctx.fhirschema.resolve(P);
    expect(await ctx.fhirschema.resolve(P)).toBe(before);
    expect(asked()).toBe(1);
    expect(before?.required).toBeUndefined();

    edit(held);
    // The manager did not say it changed: the answer kept is the answer.
    expect(await ctx.fhirschema.resolve(P)).toBe(before);
    revision = 2;
    const after = await ctx.fhirschema.resolve(P);
    expect(after).not.toBe(before);
    expect(after?.required).toEqual(['gender']);
    // And kept again, under the new revision.
    expect(await ctx.fhirschema.resolve(P)).toBe(after);
    expect(asked()).toBe(2);
  });

  it('a manager without a revision: kept until the cache of the context is cleared', async () => {
    const held = both();
    const ctx = createContext({ fcm: manager(held).fcm });
    const before = await ctx.fhirschema.resolve(P);
    edit(held);
    expect(await ctx.fhirschema.resolve(P)).toBe(before);
    await ctx.cache.clear();
    const after = await ctx.fhirschema.resolve(P);
    expect(after).not.toBe(before);
    expect(after?.required).toEqual(['gender']);
  });

  it('a revision that is not a number is an error, not revision 0', async () => {
    for (const wrong of ['2', Number.NaN, undefined, null]) {
      const ctx = createContext({ fcm: manager(both(), () => wrong).fcm });
      await expect(ctx.fhirschema.resolve(P)).rejects.toThrow('revision() answers a number');
    }
  });
});

// A manager whose content is its revision: the entry is stamped with the revision it was
// found at, and the definition read from it requires gender from revision 2 on. `onRead`
// runs while the definition is being read — the place a package arrives in the middle of a
// question.
function stamped(revision: () => number, onRead?: () => void, onFind?: () => void) {
  const read: string[] = [];
  const fcm: PackageManager = {
    async resolveEntry(url) {
      onFind?.();
      return {
        id: String(revision()),
        resourceType: 'StructureDefinition',
        package: MY,
        url,
      };
    },
    async read(entry) {
      read.push(entry.id);
      onRead?.();
      return sd(P, Number(entry.id) - 1);
    },
    revision,
  };
  return { fcm, read };
}

describe('a manager that changes while a question is asked', () => {
  it('the answer is given to who asked and not kept: the next question asks the manager again', async () => {
    let revision = 1;
    const { fcm, read } = stamped(() => revision);
    const ctx = createContext({ fcm });
    const asking = ctx.fhirschema.resolve(P); // the entry is found at revision 1
    revision = 2;
    expect((await asking)?.required).toBeUndefined();
    const after = await ctx.fhirschema.resolve(P);
    expect(after?.required).toEqual(['gender']);
    expect(read).toEqual(['1', '2']);
    // What is kept is the answer of revision 2 only.
    expect(await ctx.fhirschema.resolve(P)).toBe(after);
    expect(read).toEqual(['1', '2']);
  });

  it('a package that arrives while the definition is read: nothing is kept under either revision', async () => {
    let revision = 1;
    const { fcm, read } = stamped(
      () => revision,
      () => {
        if (revision === 1) revision = 2;
      },
    );
    const ctx = createContext({ fcm });
    await ctx.fhirschema.resolve(P);
    expect(ctx.cache.stats().map((s) => s.size)).toEqual([0, 0]);
    expect((await ctx.fhirschema.resolve(P))?.required).toEqual(['gender']);
    expect(read).toEqual(['1', '2']);
  });

  it('a package fetched to answer: the translation kept before it does not answer for the new entry', async () => {
    let revision = 1;
    let fetch = false;
    const { fcm, read } = stamped(
      () => revision,
      undefined,
      () => {
        if (fetch) revision = 2; // the manager installs a package to answer
      },
    );
    const ctx = createContext({ fcm });
    expect((await ctx.fhirschema.resolve(P))?.required).toBeUndefined();
    fetch = true;
    // Another question for the same definition: its entry is of revision 2.
    expect((await ctx.fhirschema.resolve(P, { version: '9' }))?.required).toEqual(['gender']);
    expect(read).toEqual(['1', '2']);
  });

  it('files are of the packages of the first question: after a change they are neither read nor written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-definition-cache-'));
    try {
      let revision = 1;
      const { fcm, read } = stamped(() => revision);
      const ctx = createContext({ fcm, fileCache: { dir, namespace: 'test' } });
      expect((await ctx.fhirschema.resolve(P))?.required).toBeUndefined();
      expect(readdirSync(dir).length).toBe(1);
      revision = 2;
      // The file says what revision 1 held; the manager is asked.
      const after = await ctx.fhirschema.resolve(P);
      expect(after?.required).toEqual(['gender']);
      expect(read).toEqual(['1', '2']);
      // Another question at revision 2 is not written either: the namespace names revision 1.
      await ctx.fhirschema.resolve(P, { version: '9' });
      expect(readdirSync(dir).length).toBe(1);
      // A new context over the same folder reads the file of revision 1 only at its own
      // first revision — the namespace is the caller's word for the set of packages.
      expect(await ctx.fhirschema.resolve(P)).toBe(after);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('files: a set that changes while it answers is not written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-definition-cache-'));
    try {
      let revision = 1;
      const { fcm } = stamped(
        () => revision,
        () => {
          revision = 2;
        },
      );
      const ctx = createContext({ fcm, fileCache: { dir, namespace: 'test' } });
      await ctx.fhirschema.resolve(P);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('one cache of translations for contexts over the same packages', () => {
  it('a definition is translated once for all of them; the answers are each context its own', async () => {
    const translations = createCache();
    const first = manager(both());
    const second = manager(both());
    const a = createContext({ fcm: first.fcm, translations });
    const b = createContext({ fcm: second.fcm, translations });
    const p = await a.fhirschema.resolve(P);
    expect(p?.url).toBe(P);
    expect(await b.fhirschema.resolve(P)).toBe(p);
    // b asked its own manager: an answer is of one context, a translation of all.
    expect(second.asked()).toBe(1);
    expect(a.cache).not.toBe(b.cache);
    expect(translations.stats().map((s) => [s.name, s.size])).toEqual([
      ['fhirschema.translations', 1],
    ]);
  });

  it('dropTranslations forgets one package: it is translated again, the others are not', async () => {
    const translations = createCache();
    const held = both();
    const a = createContext({ fcm: manager(held).fcm, translations });
    const p = await a.fhirschema.resolve(P);
    const q = await a.fhirschema.resolve(Q);

    edit(held);
    await dropTranslations(translations, MY);
    const b = createContext({ fcm: manager(held).fcm, translations });
    const edited = await b.fhirschema.resolve(P);
    expect(edited).not.toBe(p);
    expect(edited?.required).toEqual(['gender']);
    expect(await b.fhirschema.resolve(Q)).toBe(q);
    // A package whose name starts the same is another package.
    held[P] = { sd: sd(P, 0), pkg: { name: 'my.ig.more', version: '1.0.0' } };
    const c = createContext({ fcm: manager(held).fcm, translations });
    const more = await c.fhirschema.resolve(P);
    await dropTranslations(translations, MY);
    expect(
      await createContext({ fcm: manager(held).fcm, translations }).fhirschema.resolve(P),
    ).toBe(more);
    // The context made before the edit answers what it answered: its answers are its own.
    expect(await a.fhirschema.resolve(P)).toBe(p);
  });

  it('translations is a cache: a Map, as it used to be, is an error', () => {
    expect(() =>
      createContext({ fcm: manager(both()).fcm, translations: new Map() as never }),
    ).toThrow('translations }) takes a cache');
  });
});

describe('one cache for the package manager and fhirschema (fcm 0.1.1)', () => {
  it('fcm keeps what it computes and fhirschema keeps its schemas in the cache given to both, each under its own names', async () => {
    const cache = createCache();
    const thing = {
      ...sd('http://example.org/fhir/StructureDefinition/Thing', 0),
      id: 'Thing',
      version: '1.0.0',
    };
    const EXT = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.test';
    const fcm = chainManagers(
      createMemoryManager({ packages: [{ ...MY, resources: [thing] }] }),
      createXverResolver({
        tables: { '5.0': { 'Patient.test': { types: ['string'] } } },
        fhirVersion: '4.0.1',
        targetTypes: () => 'type',
        cache,
      }),
    );
    await fcm.init();
    const ctx = createContext({ fcm, cache });
    expect(ctx.cache).toBe(cache);
    expect((await ctx.fhirschema.resolve(thing.url as string))?.url).toBe(thing.url);
    expect((await ctx.fhirschema.resolve(EXT))?.url).toBe(EXT);

    const kept = Object.fromEntries(cache.stats().map((s) => [s.name, s.size]));
    expect(kept['fhirschema.schemas']).toBe(2);
    expect(kept['fhirschema.translations']).toBe(2);
    expect(kept['fcm.xver.definitions']).toBe(1);
    // Emptying the cache changes no answer: what is in it can be computed again.
    await cache.clear();
    expect((await ctx.fhirschema.resolve(EXT))?.url).toBe(EXT);
    await fcm.destroy();
  });
});
