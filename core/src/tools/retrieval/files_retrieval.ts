/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {logger} from '../../utils/logger.js';
import {
  LlamaIndexRetrieval,
  LlamaIndexRetriever,
} from './llama_index_retrieval.js';

/**
 * Structural placeholder for a LlamaIndexTS `BaseEmbedding` instance accepted
 * by {@link FilesRetrieval.create}.
 *
 * Declared structurally so that `llamaindex` stays an optional dependency.
 * Pass a real LlamaIndexTS `BaseEmbedding` instance (such as `GeminiEmbedding`
 * or `OpenAIEmbedding`) rather than a minimal hand-rolled object, because
 * LlamaIndexTS invokes additional `BaseEmbedding` methods during indexing and
 * retrieval.
 */
export interface LlamaIndexEmbeddingModel {
  /** Maximum number of texts to embed in one batch request. */
  embedBatchSize?: number;
  /** Computes an embedding vector for a single text string. */
  getTextEmbedding(text: string): Promise<number[]>;
}

interface LlamaIndexSettings {
  embedModel?: LlamaIndexEmbeddingModel;
  withEmbedModel?<T>(embedModel: LlamaIndexEmbeddingModel, fn: () => T): T;
}

interface ScopedLlamaIndexSettings extends LlamaIndexSettings {
  withEmbedModel<T>(embedModel: LlamaIndexEmbeddingModel, fn: () => T): T;
}

/**
 * The `llamaindex` surface `FilesRetrieval.create` uses.
 *
 * Declared structurally and imported through a non-literal specifier so that
 * `llamaindex` stays optional: a project that never builds a `FilesRetrieval`
 * neither installs it nor compiles against it.
 */
interface LlamaIndexModule {
  Settings?: LlamaIndexSettings;
  VectorStoreIndex: {
    fromDocuments(documents: unknown[]): Promise<{
      asRetriever(): LlamaIndexRetriever;
    }>;
  };
}

/** The `@llamaindex/readers/directory` surface `FilesRetrieval.create` uses. */
interface DirectoryReaderModule {
  SimpleDirectoryReader: new () => {
    loadData(params: {directoryPath: string}): Promise<unknown[]>;
  };
}

/** The `@llamaindex/google` surface used for the default embedding model. */
interface GoogleEmbeddingModule {
  GeminiEmbedding: new (options?: {model?: string}) => LlamaIndexEmbeddingModel;
}

const LLAMA_INDEX_MODULE = 'llamaindex';
const DIRECTORY_READER_MODULE = '@llamaindex/readers/directory';
const GOOGLE_EMBEDDING_MODULE = '@llamaindex/google';
const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-2-preview';
const DEFAULT_EMBEDDING_BATCH_SIZE = 1;

type OptionalModuleLoader = <T>(specifier: string) => Promise<T>;

async function defaultModuleLoader<T>(specifier: string): Promise<T> {
  return (await import(specifier)) as T;
}

async function importOptional<T>(
  specifier: string,
  loadModule: OptionalModuleLoader,
): Promise<T> {
  try {
    return await loadModule<T>(specifier);
  } catch (cause) {
    throw new Error(
      `FilesRetrieval needs the optional package '${specifier}', which is ` +
        `not installed. Install '${LLAMA_INDEX_MODULE}' and ` +
        `'@llamaindex/readers', or build the retriever yourself and pass it ` +
        'to LlamaIndexRetrieval.',
      {cause},
    );
  }
}

/**
 * Loads the default Google Gemini embedding model from `@llamaindex/google`.
 *
 * @internal Module-internal helper; not re-exported from the package barrel.
 */
export async function getDefaultEmbeddingModel(
  loadModule: OptionalModuleLoader = defaultModuleLoader,
): Promise<LlamaIndexEmbeddingModel> {
  let googleModule: GoogleEmbeddingModule;
  try {
    googleModule = await loadModule<GoogleEmbeddingModule>(
      GOOGLE_EMBEDDING_MODULE,
    );
  } catch (cause) {
    throw new Error(
      `FilesRetrieval needs the optional package '${GOOGLE_EMBEDDING_MODULE}' ` +
        `for the default '${DEFAULT_EMBEDDING_MODEL}' embedding model, ` +
        `which is not installed. Run \`npm install ${GOOGLE_EMBEDDING_MODULE}\` ` +
        'or pass a custom `embeddingModel` to FilesRetrieval.create().',
      {cause},
    );
  }
  const model = new googleModule.GeminiEmbedding({
    model: DEFAULT_EMBEDDING_MODEL,
  });
  // Gemini Embedding 2 is multimodal and batched requests can combine multiple
  // inputs into one embedding, whereas BaseEmbedding defaults embedBatchSize to 10.
  model.embedBatchSize = DEFAULT_EMBEDDING_BATCH_SIZE;
  return model;
}

function hasScopedEmbedModelSupport(
  settings: LlamaIndexSettings | undefined,
): settings is ScopedLlamaIndexSettings {
  return typeof settings?.withEmbedModel === 'function';
}

function getConfiguredEmbedModel(
  settings: LlamaIndexSettings | undefined,
): LlamaIndexEmbeddingModel | undefined {
  if (!settings || !('embedModel' in settings)) {
    return undefined;
  }
  try {
    return settings.embedModel ?? undefined;
  } catch {
    return undefined;
  }
}

function assertScopedEmbedModelSupport(
  settings: LlamaIndexSettings | undefined,
): asserts settings is ScopedLlamaIndexSettings {
  if (!hasScopedEmbedModelSupport(settings)) {
    throw new Error(
      `FilesRetrieval requires '${LLAMA_INDEX_MODULE}' to expose ` +
        '`Settings.withEmbedModel` so the configured embedding model is ' +
        'applied. Upgrade `llamaindex`, or build the retriever yourself and ' +
        'pass it to `new FilesRetrieval(...)`.',
    );
  }
}

function wrapRetrieverWithEmbedModel(
  retriever: LlamaIndexRetriever,
  settings: ScopedLlamaIndexSettings,
  embedModel: LlamaIndexEmbeddingModel,
): LlamaIndexRetriever {
  const scopedRetrieve = (
    ...args: Parameters<LlamaIndexRetriever['retrieve']>
  ) => settings.withEmbedModel(embedModel, () => retriever.retrieve(...args));
  return new Proxy(retriever, {
    get(target, prop) {
      if (prop === 'retrieve') {
        const desc = Reflect.getOwnPropertyDescriptor(target, prop);
        if (desc && !desc.configurable && !desc.writable) {
          return Reflect.get(target, prop, target);
        }
        return scopedRetrieve;
      }
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value === 'function' && prop !== 'constructor') {
        const desc = Reflect.getOwnPropertyDescriptor(target, prop);
        if (desc && !desc.configurable && !desc.writable) {
          return value;
        }
        return value.bind(target);
      }
      return value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

/** Parameters for {@link FilesRetrieval.create}. */
export interface FilesRetrievalParams {
  name: string;
  description: string;
  /** The directory whose files are indexed. */
  inputDir: string;
  /**
   * Optional LlamaIndexTS `BaseEmbedding` instance (such as `GeminiEmbedding`
   * or `OpenAIEmbedding`). When omitted, preserves a pre-configured
   * `Settings.embedModel` if set, and otherwise defaults to Google's
   * `gemini-embedding-2-preview` model from `@llamaindex/google` with
   * `embedBatchSize` set to `1`.
   */
  embeddingModel?: LlamaIndexEmbeddingModel;
}

/** Parameters for the {@link FilesRetrieval} constructor. */
export interface FilesRetrievalConstructorParams extends Omit<
  FilesRetrievalParams,
  'embeddingModel'
> {
  /** A retriever already built over `inputDir`. */
  retriever: LlamaIndexRetriever;
}

/**
 * Indexes every file under `params.inputDir` and returns a {@link FilesRetrieval}
 * tool using an optional module loader.
 *
 * @internal Module-internal helper; not re-exported from the package barrel.
 */
export async function createFilesRetrieval(
  params: FilesRetrievalParams,
  loadModule: OptionalModuleLoader = defaultModuleLoader,
): Promise<FilesRetrieval> {
  logger.info(`Loading data from ${params.inputDir}`);

  const {SimpleDirectoryReader} = await importOptional<DirectoryReaderModule>(
    DIRECTORY_READER_MODULE,
    loadModule,
  );
  const {Settings, VectorStoreIndex} = await importOptional<LlamaIndexModule>(
    LLAMA_INDEX_MODULE,
    loadModule,
  );

  let scopedConfig:
    | {settings: ScopedLlamaIndexSettings; embedModel: LlamaIndexEmbeddingModel}
    | undefined;

  if (params.embeddingModel !== undefined) {
    assertScopedEmbedModelSupport(Settings);
    scopedConfig = {settings: Settings, embedModel: params.embeddingModel};
  } else {
    const configuredEmbedModel = getConfiguredEmbedModel(Settings);
    if (configuredEmbedModel !== undefined) {
      if (hasScopedEmbedModelSupport(Settings)) {
        scopedConfig = {settings: Settings, embedModel: configuredEmbedModel};
      }
    } else {
      assertScopedEmbedModelSupport(Settings);
      scopedConfig = {
        settings: Settings,
        embedModel: await getDefaultEmbeddingModel(loadModule),
      };
    }
  }

  const documents = await new SimpleDirectoryReader().loadData({
    directoryPath: params.inputDir,
  });

  let retriever: LlamaIndexRetriever;
  if (scopedConfig) {
    const {settings, embedModel} = scopedConfig;
    const rawRetriever = await settings.withEmbedModel(embedModel, async () => {
      const index = await VectorStoreIndex.fromDocuments(documents);
      return index.asRetriever();
    });
    retriever = wrapRetrieverWithEmbedModel(rawRetriever, settings, embedModel);
  } else {
    const index = await VectorStoreIndex.fromDocuments(documents);
    retriever = index.asRetriever();
  }

  return new FilesRetrieval({
    name: params.name,
    description: params.description,
    inputDir: params.inputDir,
    retriever,
  });
}

/**
 * A retrieval tool over the files in a local directory.
 *
 * Directory reading and index construction are asynchronous in LlamaIndexTS,
 * so they live in {@link FilesRetrieval.create}; the constructor takes a
 * finished retriever so callers can also supply one built another way.
 *
 * @example
 * ```ts
 * const tool = await FilesRetrieval.create({
 *   name: 'docs',
 *   description: 'Company documentation.',
 *   inputDir: './docs',
 * });
 * ```
 */
export class FilesRetrieval extends LlamaIndexRetrieval {
  readonly inputDir: string;

  constructor(params: FilesRetrievalConstructorParams) {
    super({
      name: params.name,
      description: params.description,
      retriever: params.retriever,
    });
    this.inputDir = params.inputDir;
  }

  /**
   * Indexes every file under `inputDir` and returns a tool that retrieves
   * from it.
   *
   * Requires the optional `llamaindex` and `@llamaindex/readers` packages.
   * When `embeddingModel` is omitted and no global `Settings.embedModel` is
   * configured, also requires `@llamaindex/google` for the default
   * `gemini-embedding-2-preview` embedding model.
   */
  static create(params: FilesRetrievalParams): Promise<FilesRetrieval> {
    return createFilesRetrieval(params);
  }
}
