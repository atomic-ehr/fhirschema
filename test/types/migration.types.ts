// Checked by the compiler, never run (`bun run typecheck`, tsconfig.types.json): the code of
// docs/migrating-to-ctx.md marked "now" — a guide whose examples do not compile is worse
// than none.

import { CanonicalManager, createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';
import {
  type Context,
  createCache,
  createContext,
  createTerminology,
  DEFAULT_TERMINOLOGY_SERVER,
  dropTranslations,
  type FHIRPathEvaluator,
  fileTerminologyCache,
  provideFhirpath,
  provideSchemas,
  provideValidator,
  resolveDeferred,
  system,
  toOperationOutcome,
  validate,
} from '../../src/index';

declare const structureDefinitions: Record<string, unknown>[];
declare const patientStructureDefinition: Record<string, unknown>;
declare const humanNameStructureDefinition: Record<string, unknown>;
declare const thingStructureDefinition: Record<string, unknown>;
declare const resource: unknown;
declare const profileUrl: string;

export async function theShapeNow(): Promise<void> {
  const fcm = createMemoryManager(structureDefinitions); // or CanonicalManager({ packages, workingDir })
  await fcm.init();

  const ctx = createContext({ fcm });
  const result = await validate(ctx, resource, { profiles: [profileUrl] });
  const final = await resolveDeferred(ctx, result); // bindings and references, when engines are given
  void final;
}

export async function fromZeroZero(): Promise<void> {
  const fcm = createMemoryManager([patientStructureDefinition, humanNameStructureDefinition]);
  await fcm.init();
  const ctx = createContext({ fcm });
  const result = await validate(ctx, resource);
  const valid: boolean = result.valid;
  for (const issue of result.issues) {
    const line: string = `${issue.code} ${issue.path.join('.')} ${issue.message}`;
    void line;
  }
  const outcome = toOperationOutcome(result);
  void [valid, outcome];
}

export async function fromEarlierV2(fcm: Context['fcm']): Promise<void> {
  const terminologyCache = createCache();
  const ctx = createContext({
    fcm,
    fileCache: { dir: '.fhir/fhirschema-cache', namespace: 'r4' },
    terminology: createTerminology({
      servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }],
      cache: terminologyCache,
      fileCache: fileTerminologyCache('.fhir/tx'),
    }),
    // biome-ignore lint/suspicious/noConsole: the example of the guide, as it is written there
    onTrace: (event) => console.log(event.name, event.values),
    settings: { skip: [{ rule: 'constraint', key: 'dom-6' }] },
  });
  await validate(ctx, resource, { profiles: [profileUrl], now: new Date(), strict: true });

  // Translations are a cache; forgetting those of one package is awaited.
  const translations = createCache();
  createContext({ fcm, translations });
  await dropTranslations(translations, { name: 'my.ig', version: '1.0.0' });

  // No answers kept at all.
  createTerminology({ servers: [{ url: DEFAULT_TERMINOLOGY_SERVER }], cache: false });

  // An engine of one's own: the fifth argument is what belongs to this validation.
  const engine: FHIRPathEvaluator = {
    evaluate: (_expression, _root, _variables, _node, call) => {
      void call?.resolveReference;
      void call?.schemas;
      return [];
    },
  };
  createContext({ fcm, fhirpath: engine });

  // A manager of one's own: two methods, and a revision when its answers can change.
  const own: Context['fcm'] = {
    resolveEntry: (url, options) => fcm.resolveEntry(url, options),
    read: (entry) => fcm.read(entry),
    revision: () => 0,
  };
  createContext({ fcm: own });

  // To forget in place.
  await ctx.cache.clear();
}

export async function tests(): Promise<void> {
  const fcm = createMemoryManager([thingStructureDefinition]);
  await fcm.init();
  const ctx = createContext({ fcm, fhirpath: false }); // false: invariants are not evaluated
  const result = await validate(ctx, { resourceType: 'Thing' });
  void result;
}

export async function oneContextForSeveralLibraries(): Promise<void> {
  const { ctx, destroy } = await system()
    .use(() => ({ cache: createCache() }))
    .use(
      async (ctx) => {
        const fcm = CanonicalManager({
          packages: ['hl7.fhir.r4.core@4.0.1'],
          workingDir: '.fhir',
          cache: ctx.cache,
        });
        await fcm.init();
        return { fcm };
      },
      { destroy: ({ fcm }) => fcm.destroy() },
    )
    .use(provideSchemas())
    .use(provideFhirpath())
    .use(provideValidator())
    .start();

  const outcome = await ctx.validator.validate(resource, { profiles: [profileUrl] }); // final: deferred checks answered
  await validate(ctx, resource);
  await destroy();
  void outcome;
}
