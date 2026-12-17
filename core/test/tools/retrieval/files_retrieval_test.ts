/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  FilesRetrieval,
  InvocationContext,
  type LlamaIndexEmbeddingModel,
  type LlamaIndexNodeWithScore,
  LlamaIndexRetrieval,
  type LlamaIndexRetriever,
  PluginManager,
} from '@google/adk';
import {AsyncLocalStorage} from 'node:async_hooks';
import {describe, expect, it, vi} from 'vitest';
import {
  createFilesRetrieval,
  getDefaultEmbeddingModel,
} from '../../../src/tools/retrieval/files_retrieval.js';

function createToolContext(): Context {
  return new Context({
    invocationContext: new InvocationContext({
      invocationId: 'inv-retrieval',
      session: createSession({
        id: 'sess-retrieval',
        appName: 'retrieval-app',
        userId: 'user-1',
      }),
      pluginManager: new PluginManager([]),
    }),
  });
}

class FakeRetriever implements LlamaIndexRetriever {
  async retrieve(query: string): Promise<LlamaIndexNodeWithScore[]> {
    return [{node: {text: `answer to ${query}`}}];
  }
}

class FakeEmbeddingModel implements LlamaIndexEmbeddingModel {
  embedBatchSize = 10;

  constructor(readonly label: string) {}

  async getTextEmbedding(_text: string): Promise<number[]> {
    return [0.1, 0.2, 0.3];
  }
}

function makeTool(): FilesRetrieval {
  return new FilesRetrieval({
    name: 'docs',
    description: 'Company documentation.',
    inputDir: './docs',
    retriever: new FakeRetriever(),
  });
}

describe('FilesRetrieval', () => {
  it('is a LlamaIndexRetrieval that remembers its input directory', () => {
    const tool = makeTool();

    expect(tool).toBeInstanceOf(LlamaIndexRetrieval);
    expect(tool.inputDir).toBe('./docs');
    expect(tool.name).toBe('docs');
    expect(tool.description).toBe('Company documentation.');
  });

  it('retrieves through the retriever it was given', async () => {
    const result = await makeTool().runAsync({
      args: {query: 'the policy'},
      toolContext: {} as Context,
    });

    expect(result).toBe('answer to the policy');
  });

  // `llamaindex` and `@llamaindex/readers` are optional and not installed in
  // this repo, so `create` reaches its missing-dependency branch here. The
  // message has to name what to install, since the underlying resolver error
  // says only that a bare specifier could not be found.
  it('explains which optional package to install when one is missing', async () => {
    await expect(
      FilesRetrieval.create({
        name: 'docs',
        description: 'Company documentation.',
        inputDir: './docs',
      }),
    ).rejects.toThrow(/@llamaindex\/readers.*not installed/s);
  });

  describe('embedding model configuration', () => {
    function buildFakeLlamaIndexLoader(options: {
      googleModule?: {
        GeminiEmbedding: new (opts?: {
          model?: string;
        }) => LlamaIndexEmbeddingModel;
      };
      withEmbedModelSupported?: boolean;
      configuredEmbedModel?:
        LlamaIndexEmbeddingModel | (() => LlamaIndexEmbeddingModel);
      createRetriever?: (
        recordRetrieveModel: () => void,
      ) => LlamaIndexRetriever;
    }) {
      const requestedModules: string[] = [];
      const activeModelsDuringIndexing: Array<
        LlamaIndexEmbeddingModel | undefined
      > = [];
      const activeModelsDuringAsRetriever: Array<
        LlamaIndexEmbeddingModel | undefined
      > = [];
      const activeModelsDuringRetrieve: Array<
        LlamaIndexEmbeddingModel | undefined
      > = [];
      const embedModelStorage =
        new AsyncLocalStorage<LlamaIndexEmbeddingModel>();

      const withEmbedModel = vi.fn(
        <T>(embedModel: LlamaIndexEmbeddingModel, fn: () => T): T =>
          embedModelStorage.run(embedModel, fn),
      );

      const settings: {
        embedModel?: LlamaIndexEmbeddingModel;
        withEmbedModel?: typeof withEmbedModel;
      } = {};
      if (typeof options.configuredEmbedModel === 'function') {
        const getter = options.configuredEmbedModel;
        Object.defineProperty(settings, 'embedModel', {
          get: getter,
          enumerable: true,
          configurable: true,
        });
      } else if (options.configuredEmbedModel !== undefined) {
        settings.embedModel = options.configuredEmbedModel;
      }
      if (options.withEmbedModelSupported !== false) {
        settings.withEmbedModel = withEmbedModel;
      }

      const loadData = vi.fn().mockResolvedValue([{text: 'doc-1'}]);
      const fromDocuments = vi.fn(async () => {
        activeModelsDuringIndexing.push(embedModelStorage.getStore());
        return {
          asRetriever: () => {
            activeModelsDuringAsRetriever.push(embedModelStorage.getStore());
            if (options.createRetriever) {
              return options.createRetriever(() => {
                activeModelsDuringRetrieve.push(embedModelStorage.getStore());
              });
            }
            return {
              retrieve: async (query: string) => {
                activeModelsDuringRetrieve.push(embedModelStorage.getStore());
                return [{node: {text: `indexed:${query}`}}];
              },
            };
          },
        };
      });

      const loadModule = async <T>(specifier: string): Promise<T> => {
        requestedModules.push(specifier);
        if (specifier === '@llamaindex/readers/directory') {
          return {
            SimpleDirectoryReader: class {
              loadData = loadData;
            },
          } as T;
        }
        if (specifier === 'llamaindex') {
          return {
            Settings: settings,
            VectorStoreIndex: {fromDocuments},
          } as T;
        }
        if (specifier === '@llamaindex/google') {
          if (options.googleModule) {
            return options.googleModule as T;
          }
          throw new Error("Cannot find package '@llamaindex/google'");
        }
        throw new Error(`Unexpected module specifier: ${specifier}`);
      };

      return {
        loadModule,
        requestedModules,
        loadData,
        fromDocuments,
        withEmbedModel,
        activeModelsDuringIndexing,
        activeModelsDuringAsRetriever,
        activeModelsDuringRetrieve,
        getCurrentScopedModel: () => embedModelStorage.getStore(),
      };
    }

    it('uses a custom embeddingModel without loading @llamaindex/google and scopes indexing, retriever creation, and retrieval', async () => {
      const customEmbedding = new FakeEmbeddingModel('custom');
      const harness = buildFakeLlamaIndexLoader({});

      const tool = await createFilesRetrieval(
        {
          name: 'customRetrieval',
          description: 'Custom retrieval tool.',
          inputDir: './docs',
          embeddingModel: customEmbedding,
        },
        harness.loadModule,
      );

      expect(tool.name).toBe('customRetrieval');
      expect(tool.inputDir).toBe('./docs');
      expect(customEmbedding.embedBatchSize).toBe(10);
      expect(harness.requestedModules).not.toContain('@llamaindex/google');
      expect(harness.activeModelsDuringIndexing).toEqual([customEmbedding]);
      expect(harness.activeModelsDuringAsRetriever).toEqual([customEmbedding]);
      expect(harness.getCurrentScopedModel()).toBeUndefined();

      const answer = await tool.runAsync({
        args: {query: 'policy'},
        toolContext: createToolContext(),
      });
      expect(answer).toBe('indexed:policy');
      expect(harness.activeModelsDuringRetrieve).toEqual([customEmbedding]);
      expect(harness.getCurrentScopedModel()).toBeUndefined();
    });

    it('loads the default Gemini embedding model when embeddingModel is omitted', async () => {
      const defaultEmbedding = new FakeEmbeddingModel('default-gemini');
      const receivedOptions: Array<{model?: string} | undefined> = [];
      const harness = buildFakeLlamaIndexLoader({
        googleModule: {
          GeminiEmbedding: class {
            constructor(opts?: {model?: string}) {
              receivedOptions.push(opts);
              return defaultEmbedding;
            }
            getTextEmbedding =
              defaultEmbedding.getTextEmbedding.bind(defaultEmbedding);
          },
        },
      });

      const tool = await createFilesRetrieval(
        {
          name: 'defaultRetrieval',
          description: 'Default retrieval tool.',
          inputDir: './docs',
        },
        harness.loadModule,
      );

      expect(tool.name).toBe('defaultRetrieval');
      expect(tool.inputDir).toBe('./docs');
      expect(harness.requestedModules).toContain('@llamaindex/google');
      expect(receivedOptions).toEqual([{model: 'gemini-embedding-2-preview'}]);
      expect(defaultEmbedding.embedBatchSize).toBe(1);
      expect(harness.activeModelsDuringIndexing).toEqual([defaultEmbedding]);
      expect(harness.activeModelsDuringAsRetriever).toEqual([defaultEmbedding]);
    });

    it('falls back to @llamaindex/google when Settings.embedModel getter throws as unconfigured', async () => {
      const defaultEmbedding = new FakeEmbeddingModel('default-on-throw');
      const harness = buildFakeLlamaIndexLoader({
        configuredEmbedModel: () => {
          throw new Error(
            'Cannot find Embedding, please set Settings.embedModel',
          );
        },
        googleModule: {
          GeminiEmbedding: class {
            constructor() {
              return defaultEmbedding;
            }
            getTextEmbedding =
              defaultEmbedding.getTextEmbedding.bind(defaultEmbedding);
          },
        },
      });

      await createFilesRetrieval(
        {
          name: 'unconfiguredGetterRetrieval',
          description: 'Uses default when getter throws.',
          inputDir: './docs',
        },
        harness.loadModule,
      );

      expect(harness.requestedModules).toContain('@llamaindex/google');
      expect(harness.activeModelsDuringIndexing).toEqual([defaultEmbedding]);
    });

    it('preserves pre-configured Settings.embedModel when embeddingModel is omitted without loading @llamaindex/google', async () => {
      const globalEmbedding = new FakeEmbeddingModel('global-openai');
      const defaultEmbedding = new FakeEmbeddingModel('unused-google');
      const harness = buildFakeLlamaIndexLoader({
        configuredEmbedModel: globalEmbedding,
        googleModule: {
          GeminiEmbedding: class {
            constructor() {
              return defaultEmbedding;
            }
            getTextEmbedding =
              defaultEmbedding.getTextEmbedding.bind(defaultEmbedding);
          },
        },
      });

      const tool = await createFilesRetrieval(
        {
          name: 'globalSettingsRetrieval',
          description: 'Preserves pre-configured Settings.embedModel.',
          inputDir: './docs',
        },
        harness.loadModule,
      );

      expect(harness.requestedModules).not.toContain('@llamaindex/google');
      expect(harness.activeModelsDuringIndexing).toEqual([globalEmbedding]);
      expect(harness.activeModelsDuringAsRetriever).toEqual([globalEmbedding]);

      const answer = await tool.runAsync({
        args: {query: 'policy'},
        toolContext: createToolContext(),
      });
      expect(answer).toBe('indexed:policy');
      expect(harness.activeModelsDuringRetrieve).toEqual([globalEmbedding]);
    });

    it('preserves pre-configured Settings.embedModel without requiring Settings.withEmbedModel or @llamaindex/google', async () => {
      const globalEmbedding = new FakeEmbeddingModel('legacy-global');
      const harness = buildFakeLlamaIndexLoader({
        configuredEmbedModel: globalEmbedding,
        withEmbedModelSupported: false,
      });

      const tool = await createFilesRetrieval(
        {
          name: 'legacyGlobalSettingsRetrieval',
          description: 'Compatible with Settings.embedModel without scoping.',
          inputDir: './docs',
        },
        harness.loadModule,
      );

      expect(harness.requestedModules).not.toContain('@llamaindex/google');
      expect(harness.fromDocuments).toHaveBeenCalledTimes(1);
      const answer = await tool.runAsync({
        args: {query: 'legacy'},
        toolContext: createToolContext(),
      });
      expect(answer).toBe('indexed:legacy');
    });

    it('throws an actionable install error when @llamaindex/google is missing', async () => {
      const harness = buildFakeLlamaIndexLoader({});

      await expect(
        getDefaultEmbeddingModel(harness.loadModule),
      ).rejects.toThrow(
        /@llamaindex\/google.*npm install @llamaindex\/google/s,
      );

      await expect(
        createFilesRetrieval(
          {
            name: 'missingGoogle',
            description: 'Missing default embedding package.',
            inputDir: './docs',
          },
          harness.loadModule,
        ),
      ).rejects.toThrow(
        /@llamaindex\/google.*npm install @llamaindex\/google/s,
      );
    });

    it('constructs GeminiEmbedding with gemini-embedding-2-preview when @llamaindex/google is available', async () => {
      const createdOptions: Array<{model?: string} | undefined> = [];
      const instance = new FakeEmbeddingModel('gemini');
      const harness = buildFakeLlamaIndexLoader({
        googleModule: {
          GeminiEmbedding: class {
            constructor(opts?: {model?: string}) {
              createdOptions.push(opts);
              return instance;
            }
            getTextEmbedding = instance.getTextEmbedding.bind(instance);
          },
        },
      });

      const result = await getDefaultEmbeddingModel(harness.loadModule);

      expect(harness.requestedModules).toEqual(['@llamaindex/google']);
      expect(createdOptions).toEqual([{model: 'gemini-embedding-2-preview'}]);
      expect(result).toBe(instance);
      expect(result.embedBatchSize).toBe(1);
    });

    it('fails fast before importing @llamaindex/google when Settings.withEmbedModel is unavailable', async () => {
      const customEmbedding = new FakeEmbeddingModel('custom');
      const explicitHarness = buildFakeLlamaIndexLoader({
        withEmbedModelSupported: false,
      });

      await expect(
        createFilesRetrieval(
          {
            name: 'explicitWithoutScope',
            description: 'Explicit embedding without scoping support.',
            inputDir: './docs',
            embeddingModel: customEmbedding,
          },
          explicitHarness.loadModule,
        ),
      ).rejects.toThrow(/Settings\.withEmbedModel/);
      expect(explicitHarness.requestedModules).not.toContain(
        '@llamaindex/google',
      );
      expect(explicitHarness.fromDocuments).not.toHaveBeenCalled();

      // Even when @llamaindex/google is missing, an incompatible llamaindex
      // must fail on Settings.withEmbedModel before importing @llamaindex/google.
      const defaultHarness = buildFakeLlamaIndexLoader({
        withEmbedModelSupported: false,
      });

      await expect(
        createFilesRetrieval(
          {
            name: 'defaultWithoutScope',
            description: 'Default embedding without scoping support.',
            inputDir: './docs',
          },
          defaultHarness.loadModule,
        ),
      ).rejects.toThrow(/Settings\.withEmbedModel/);
      expect(defaultHarness.requestedModules).not.toContain(
        '@llamaindex/google',
      );
      expect(defaultHarness.fromDocuments).not.toHaveBeenCalled();
    });

    it('preserves underlying retriever properties, methods, and extra retrieve arguments while scoping retrieve', async () => {
      const receivedRetrieveArgs: unknown[][] = [];

      class TunableRetriever implements LlamaIndexRetriever {
        similarityTopK = 2;

        constructor(private readonly onRetrieve: () => void) {}

        getTopK(): number {
          return this.similarityTopK;
        }

        async retrieve(
          query: string,
          ...extraArgs: unknown[]
        ): Promise<LlamaIndexNodeWithScore[]> {
          receivedRetrieveArgs.push([query, ...extraArgs]);
          this.onRetrieve();
          return [{node: {text: `topK=${this.similarityTopK}:${query}`}}];
        }
      }

      function isTunableRetriever(
        retriever: LlamaIndexRetriever,
      ): retriever is TunableRetriever {
        return (
          'similarityTopK' in retriever &&
          typeof retriever.similarityTopK === 'number' &&
          'getTopK' in retriever &&
          typeof retriever.getTopK === 'function'
        );
      }

      const customEmbedding = new FakeEmbeddingModel('custom-proxy');
      const harness = buildFakeLlamaIndexLoader({
        createRetriever: (recordRetrieveModel) =>
          new TunableRetriever(recordRetrieveModel),
      });

      const tool = await createFilesRetrieval(
        {
          name: 'tunableRetrieval',
          description: 'Tunable retrieval tool.',
          inputDir: './docs',
          embeddingModel: customEmbedding,
        },
        harness.loadModule,
      );

      expect(tool.retriever).toBeInstanceOf(TunableRetriever);
      if (!isTunableRetriever(tool.retriever)) {
        throw new Error('Expected tool.retriever to preserve TunableRetriever');
      }
      expect(tool.retriever.similarityTopK).toBe(2);
      expect(tool.retriever.getTopK()).toBe(2);

      tool.retriever.similarityTopK = 5;
      expect(tool.retriever.similarityTopK).toBe(5);
      expect(tool.retriever.getTopK()).toBe(5);

      const directResult = await tool.retriever.retrieve(
        'direct',
        {topK: 3},
        'extra-arg',
      );
      expect(directResult).toEqual([{node: {text: 'topK=5:direct'}}]);
      expect(receivedRetrieveArgs).toEqual([
        ['direct', {topK: 3}, 'extra-arg'],
      ]);

      const answer = await tool.runAsync({
        args: {query: 'policy'},
        toolContext: createToolContext(),
      });
      expect(answer).toBe('topK=5:policy');
      expect(harness.activeModelsDuringRetrieve).toEqual([
        customEmbedding,
        customEmbedding,
      ]);
      expect(harness.getCurrentScopedModel()).toBeUndefined();
    });
  });
});
