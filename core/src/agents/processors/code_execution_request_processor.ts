/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content, Part} from '@google/genai';
import {cloneDeep} from 'lodash-es';

import {
  type BaseCodeExecutor,
  isBaseCodeExecutor,
} from '../../code_executors/base_code_executor.js';
import {isBuiltInCodeExecutor} from '../../code_executors/built_in_code_executor.js';
import {
  buildCodeExecutionResultPart,
  buildExecutableCodePart,
  CodeExecutionLanguage,
  CodeExecutionResult,
  convertCodeExecutionParts,
  extractCodeBlockAndTruncateContent,
  File,
  FileContentEncoding,
} from '../../code_executors/code_execution_utils.js';
import {CodeExecutorContext} from '../../code_executors/code_executor_context.js';
import {createEvent, Event} from '../../events/event.js';
import {createEventActions} from '../../events/event_actions.js';
import {LlmRequest} from '../../models/llm_request.js';
import {LlmResponse} from '../../models/llm_response.js';
import {State} from '../../sessions/state.js';
import {Aclosing} from '../../utils/context_utils.js';
import {base64Decode, base64Encode} from '../../utils/env_aware_utils.js';
import {formatError} from '../../utils/error_utils.js';
import {logger} from '../../utils/logger.js';
import {isSafeSessionArtifactFilename} from '../../utils/resource_name_validation.js';
import {InvocationContext, requireAgent} from '../invocation_context.js';
import {isLlmAgent, type LlmAgent} from '../llm_agent.js';
import {
  BaseLlmRequestProcessor,
  BaseLlmResponseProcessor,
} from './base_llm_processor.js';

function resolveCodeExecutor(
  invocationContext: InvocationContext,
  agent: LlmAgent,
): BaseCodeExecutor | undefined {
  return invocationContext.codeExecutor ?? agent.codeExecutor;
}

/**
 * Processes code execution requests.
 */
export class CodeExecutionRequestProcessor extends BaseLlmRequestProcessor {
  override async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!isLlmAgent(agent)) {
      return;
    }

    const codeExecutor = resolveCodeExecutor(invocationContext, agent);
    if (!codeExecutor) {
      return;
    }

    for await (const event of new Aclosing(
      runPreProcessor(invocationContext, llmRequest),
    )) {
      yield event;
    }

    if (!isBaseCodeExecutor(codeExecutor)) {
      return;
    }

    for (const content of llmRequest.contents) {
      const delimiters: [string, string] = codeExecutor.codeBlockDelimiters
        .length
        ? codeExecutor.codeBlockDelimiters[0]
        : ['', ''];

      convertCodeExecutionParts(
        content,
        delimiters,
        codeExecutor.executionResultDelimiters,
      );
    }
  }
}

interface DataFileUtil {
  extension: string;
  loaderCodeTemplate: string;
}

/**
 * Map of MIME types to data file utilities
 */
const DATA_FILE_UTIL_MAP: ReadonlyMap<string, DataFileUtil> = new Map([
  [
    'text/csv',
    {
      extension: '.csv',
      loaderCodeTemplate: 'pd.read_csv({filename})',
    },
  ],
]);

/**
 * Python keywords that cannot be used directly as dataframe variable names.
 */
const PYTHON_KEYWORDS: ReadonlySet<string> = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

/**
 * Helper symbols defined by `DATA_FILE_HELPER_LIB` and Python builtins it
 * calls, which dataframe variable names must not shadow.
 */
const RESERVED_DATA_FILE_SYMBOLS: ReadonlySet<string> = new Set([
  'pd',
  'crop',
  'explore_df',
  'len',
  'str',
  'list',
  'print',
]);

/**
 * Helper library for data file exploration
 */
const DATA_FILE_HELPER_LIB = `
import pandas as pd

def crop(s: str, max_chars: int = 64) -> str:
  """Crops a string to max_chars characters."""
  if len(s) <= max_chars:
    return s
  if max_chars >= 3:
    return s[:max_chars - 3] + '...'
  return s[:max_chars]

def explore_df(df: pd.DataFrame) -> None:
  """Prints some information about a pandas DataFrame."""

  with pd.option_context(
      'display.max_columns', None, 'display.expand_frame_repr', False
  ):
    # Print the column names to never encounter KeyError when selecting one.
    df_dtypes = df.dtypes

    # Obtain information about data types and missing values.
    df_nulls = (len(df) - df.isnull().sum()).apply(
        lambda x: f'{x} / {df.shape[0]} non-null'
    )

    # Explore unique total values in columns using \`.unique()\`.
    df_unique_count = df.apply(lambda x: len(x.unique()))

    # Explore unique values in columns using \`.unique()\`.
    df_unique = df.apply(lambda x: crop(str(list(x.unique()))))

    df_info = pd.concat(
        (
            df_dtypes.rename('Dtype'),
            df_nulls.rename('Non-Null Count'),
            df_unique_count.rename('Unique Values Count'),
            df_unique.rename('Unique Values'),
        ),
        axis=1,
    )
    df_info.index.name = 'Columns'
    print(f"""Total rows: {df.shape[0]}
Total columns: {df.shape[1]}

{df_info}""")
`;

/**
 * Processor for code execution responses.
 */
export class CodeExecutionResponseProcessor implements BaseLlmResponseProcessor {
  /**
   * Processes the LLM response asynchronously.
   *
   * @param invocationContext The invocation context
   * @param llmResponse The LLM response to process
   * @returns An async generator yielding events
   */
  async *runAsync(
    invocationContext: InvocationContext,
    llmResponse: LlmResponse,
  ): AsyncGenerator<Event, void, unknown> {
    // Skip if the response is partial (streaming)
    if (llmResponse.partial) {
      return;
    }

    // Run the post-processor with standard generator approach
    for await (const event of new Aclosing(
      runPostProcessor(invocationContext, llmResponse),
    )) {
      yield event;
    }
  }
}

/**
 * The exported response processor instance.
 */
export const responseProcessor = new CodeExecutionResponseProcessor();

/**
 * Pre-processes the user message by adding the user message to the execution
 * environment.
 *
 * @param invocationContext The invocation context
 * @param llmRequest The LLM request to process
 * @returns An async generator yielding events
 */
async function* runPreProcessor(
  invocationContext: InvocationContext,
  llmRequest: LlmRequest,
): AsyncGenerator<Event, void, unknown> {
  const agent = invocationContext.agent;

  if (!isLlmAgent(agent)) {
    return;
  }

  const codeExecutor = resolveCodeExecutor(invocationContext, agent);

  if (!codeExecutor || !isBaseCodeExecutor(codeExecutor)) {
    return;
  }

  if (isBuiltInCodeExecutor(codeExecutor)) {
    codeExecutor.processLlmRequest(llmRequest);
    return;
  }

  if (!codeExecutor.optimizeDataFile) {
    return;
  }

  const codeExecutorContext = new CodeExecutorContext(
    new State(invocationContext.session.state),
  );

  // Skip if the error count exceeds the max retry attempts
  if (
    codeExecutorContext.getErrorCount(invocationContext.invocationId) >=
    codeExecutor.errorRetryAttempts
  ) {
    return;
  }

  // [Step 1] Extract data files from the session_history and store them in
  // memory Meanwhile, mutate the inline data file to text part in session
  // history from all turns
  const allInputFiles = extractAndReplaceInlineFiles(
    codeExecutorContext,
    llmRequest,
  );

  // [Step 2] Run explore_df code on the data files from the current turn
  // We only need to explore the new data files because the previous data files
  // should already be explored and cached in the code execution runtime
  const processedFileNames = new Set(
    codeExecutorContext.getProcessedFileNames(),
  );
  const filesToProcess = allInputFiles.filter(
    (f) => !processedFileNames.has(f.name),
  );

  for (const file of filesToProcess) {
    const codeStr = getDataFilePreprocessingCode(file);

    // Skip for unsupported file or executor types
    if (!codeStr) {
      return;
    }

    // Emit the code to execute, and add it to the LLM request
    const codeContent: Content = {
      role: 'model',
      parts: [
        {text: `Processing input file: \`${file.name}\``},
        buildExecutableCodePart(codeStr),
      ],
    };

    llmRequest.contents.push(cloneDeep(codeContent)!);

    yield createEvent({
      invocationId: invocationContext.invocationId,
      author: agent.name,
      branch: invocationContext.branch,
      content: codeContent,
    });

    // Re-bind after yielding because persistent session services replace
    // `session.state` when committing the yielded event.
    const activeContext = new CodeExecutorContext(
      new State(invocationContext.session.state),
    );
    const executionId = getOrSetExecutionId(invocationContext, activeContext);
    const codeExecutionResult = await codeExecutor.executeCode({
      invocationContext,
      codeExecutionInput: {
        code: codeStr,
        language: CodeExecutionLanguage.PYTHON,
        inputFiles: [file],
        executionId,
      },
    });
    logger.debug(`Executed code:\n\`\`\`\n${codeStr}\n\`\`\``);

    // Update the processing results to code executor context
    activeContext.updateCodeExecutionResult({
      invocationId: invocationContext.invocationId,
      code: codeStr,
      resultStdout: codeExecutionResult.stdout,
      resultStderr: codeExecutionResult.stderr,
    });

    activeContext.addProcessedFileNames([file.name]);

    // Emit the execution result, and add it to the LLM request
    const executionResultEvent = await postProcessCodeExecutionResult(
      invocationContext,
      activeContext,
      codeExecutionResult,
    );

    yield executionResultEvent;
    llmRequest.contents.push(cloneDeep(executionResultEvent.content)!);
  }
}

const SAFE_IMAGE_EXTENSION_PATTERN =
  /^(?!.*\.\.)[A-Za-z0-9](?:[A-Za-z0-9.+-]{0,62}[A-Za-z0-9])?$/;

function formatLocalTimestamp(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}${month}${day}_${hours}${minutes}${seconds}`;
}

function extractImageExtension(mimeType: string): string {
  const subtype = mimeType.slice('image/'.length).split(';', 1)[0].trim();
  return SAFE_IMAGE_EXTENSION_PATTERN.test(subtype) ? subtype : 'bin';
}

function splitFileExtension(fileName: string): [string, string] {
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0) {
    return [fileName, ''];
  }
  return [fileName.slice(0, lastDot), fileName.slice(lastDot)];
}

function uniqueFileName(fileName: string, taken: ReadonlySet<string>): string {
  if (!taken.has(fileName)) {
    return fileName;
  }
  const [stem, ext] = splitFileExtension(fileName);
  let n = 1;
  while (taken.has(`${stem}_${n}${ext}`)) {
    n++;
  }
  return `${stem}_${n}${ext}`;
}

async function saveBuiltInCodeExecutorImages({
  invocationContext,
  agentName,
  parts,
}: {
  invocationContext: InvocationContext;
  agentName: string;
  parts: Part[];
}): Promise<Event | undefined> {
  const imageParts: Array<{
    index: number;
    inlineData: NonNullable<Part['inlineData']>;
    mimeType: string;
  }> = [];

  for (let i = 0; i < parts.length; i++) {
    const inlineData = parts[i].inlineData;
    const mimeType = inlineData?.mimeType;
    if (
      inlineData &&
      typeof mimeType === 'string' &&
      mimeType.toLowerCase().startsWith('image/')
    ) {
      imageParts.push({index: i, inlineData, mimeType});
    }
  }

  if (imageParts.length === 0) {
    return undefined;
  }

  const artifactService = invocationContext.artifactService;
  if (!artifactService) {
    throw new Error('Artifact service is not initialized.');
  }

  for (const {inlineData} of imageParts) {
    if (typeof inlineData.data !== 'string') {
      throw new TypeError(
        'Generated image artifact data must be a base64 string.',
      );
    }
  }

  const eventActions = createEventActions();
  const savedNames = new Set<string>();
  const replacements: Array<{index: number; fileName: string}> = [];

  for (const {index, inlineData, mimeType} of imageParts) {
    const baseName = isSafeSessionArtifactFilename(inlineData.displayName)
      ? inlineData.displayName
      : `${formatLocalTimestamp(new Date())}.${extractImageExtension(mimeType)}`;
    const fileName = uniqueFileName(baseName, savedNames);

    const version = await artifactService.saveArtifact({
      filename: fileName,
      artifact: {
        inlineData: {
          data: inlineData.data,
          mimeType,
        },
      },
    });

    savedNames.add(fileName);
    Object.defineProperty(eventActions.artifactDelta, fileName, {
      value: version,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    replacements.push({index, fileName});
  }

  // Replace slots with new Part objects instead of mutating in place so
  // previously yielded partial events retain their original inlineData.
  for (const {index, fileName} of replacements) {
    const {inlineData: _removed, ...rest} = parts[index];
    parts[index] = {
      ...rest,
      text: `Saved as artifact: ${fileName}. `,
    };
  }

  return createEvent({
    invocationId: invocationContext.invocationId,
    author: agentName,
    branch: invocationContext.branch,
    actions: eventActions,
  });
}

/**
 * Post-processes the model response by saving built-in executor images as
 * artifacts or extracting and executing the first code block.
 *
 * @param invocationContext The invocation context
 * @param llmResponse The LLM response to process
 * @returns An async generator yielding events
 */
async function* runPostProcessor(
  invocationContext: InvocationContext,
  llmResponse: LlmResponse,
): AsyncGenerator<Event, void, unknown> {
  const agent = invocationContext.agent;

  if (!isLlmAgent(agent)) {
    return;
  }

  const codeExecutor = resolveCodeExecutor(invocationContext, agent);

  if (!codeExecutor || !isBaseCodeExecutor(codeExecutor)) {
    return;
  }

  if (!llmResponse || !llmResponse.content) {
    return;
  }

  if (isBuiltInCodeExecutor(codeExecutor)) {
    const artifactEvent = await saveBuiltInCodeExecutorImages({
      invocationContext,
      agentName: agent.name,
      parts: llmResponse.content.parts ?? [],
    });
    if (artifactEvent) {
      yield artifactEvent;
    }
    return;
  }

  const codeExecutorContext = new CodeExecutorContext(
    new State(invocationContext.session.state),
  );

  // Skip if the error count exceeds the max retry attempts
  if (
    codeExecutorContext.getErrorCount(invocationContext.invocationId) >=
    codeExecutor.errorRetryAttempts
  ) {
    return;
  }

  // [Step 1] Extract code from the model predict response and truncate the
  // content to the part with the first code block
  const responseContent = llmResponse.content;
  const {code: codeStr, language} = extractCodeBlockAndTruncateContent(
    responseContent,
    codeExecutor.codeBlockDelimiters,
  );

  // Terminal state: no code to execute
  if (!codeStr) {
    return;
  }

  // [Step 2] Executes the code and emit 2 Events for code and execution result
  yield createEvent({
    invocationId: invocationContext.invocationId,
    author: agent.name,
    branch: invocationContext.branch,
    content: responseContent,
  });

  // Re-bind after yielding because persistent session services replace
  // `session.state` when committing the yielded event.
  const activeContext = new CodeExecutorContext(
    new State(invocationContext.session.state),
  );
  const executionId = getOrSetExecutionId(invocationContext, activeContext);
  const codeExecutionResult = await codeExecutor.executeCode({
    invocationContext,
    codeExecutionInput: {
      code: codeStr,
      language,
      inputFiles: activeContext.getInputFiles(),
      executionId,
    },
  });
  logger.debug(`Executed code:\n\`\`\`\n${codeStr}\n\`\`\``);

  activeContext.updateCodeExecutionResult({
    invocationId: invocationContext.invocationId,
    code: codeStr,
    resultStdout: codeExecutionResult.stdout,
    resultStderr: codeExecutionResult.stderr,
  });

  yield await postProcessCodeExecutionResult(
    invocationContext,
    activeContext,
    codeExecutionResult,
  );

  // [Step 3] Skip processing the original model response
  // to continue code generation loop
  llmResponse.content = undefined;
}

/**
 * Extracts and replaces inline files with file names in the LLM request.
 *
 * @param codeExecutorContext The code executor context
 * @param llmRequest The LLM request to process
 * @returns A list of input files
 */
function extractAndReplaceInlineFiles(
  codeExecutorContext: CodeExecutorContext,
  llmRequest: LlmRequest,
): File[] {
  const allInputFiles = codeExecutorContext.getInputFiles();
  const savedFileNames = new Set(allInputFiles.map((f) => f.name));

  // [Step 1] Process input files from LlmRequest and cache them in CodeExecutor
  for (let i = 0; i < llmRequest.contents.length; i++) {
    const content = llmRequest.contents[i];

    // Only process the user message
    if (content.role !== 'user' || !content.parts) {
      continue;
    }

    for (let j = 0; j < content.parts.length; j++) {
      const part = content.parts[j] as Part;
      const inlineData = part.inlineData;
      const mimeType = inlineData?.mimeType;
      const dataFileUtil = mimeType
        ? DATA_FILE_UTIL_MAP.get(mimeType)
        : undefined;

      // Skip if the inline data is missing, unsupported, or not a base64 string.
      if (
        !inlineData ||
        !mimeType ||
        !dataFileUtil ||
        typeof inlineData.data !== 'string'
      ) {
        continue;
      }

      let decodedContent: string;
      try {
        decodedContent = base64Decode(inlineData.data);
      } catch (error: unknown) {
        logger.debug(
          `Skipping inline data part with invalid base64 payload: ${formatError(error)}`,
        );
        continue;
      }

      const fileName = `data_${i + 1}_${j + 1}${dataFileUtil.extension}`;

      // Add the inline data as input file to the code executor context
      const file: File = {
        name: fileName,
        content: decodedContent,
        mimeType,
      };

      // Replace the inline data file with a file name placeholder. The inline
      // data is removed so that the file bytes are not sent to the model.
      part.text = `\nAvailable file: \`${fileName}\`\n`;
      delete part.inlineData;

      if (!savedFileNames.has(fileName)) {
        codeExecutorContext.addInputFiles([file]);
        allInputFiles.push(file);
      }
    }
  }

  return allInputFiles;
}

/**
 * Gets or sets the execution ID for stateful code execution.
 *
 * @param invocationContext The invocation context
 * @param codeExecutorContext The code executor context
 * @returns The execution ID or undefined if not stateful
 */
function getOrSetExecutionId(
  invocationContext: InvocationContext,
  codeExecutorContext: CodeExecutorContext,
): string | undefined {
  const agent = invocationContext.agent;

  if (
    !isLlmAgent(agent) ||
    !resolveCodeExecutor(invocationContext, agent)?.stateful
  ) {
    return undefined;
  }

  let executionId = codeExecutorContext.getExecutionId();

  if (!executionId) {
    executionId = invocationContext.session.id;
    codeExecutorContext.setExecutionId(executionId);
  }

  return executionId;
}

/**
 * Post-processes the code execution result and emits an Event.
 *
 * @param invocationContext The invocation context
 * @param codeExecutorContext The code executor context
 * @param codeExecutionResult The code execution result
 * @returns The event with the code execution result
 */
async function postProcessCodeExecutionResult(
  invocationContext: InvocationContext,
  codeExecutorContext: CodeExecutorContext,
  codeExecutionResult: CodeExecutionResult,
): Promise<Event> {
  const resultContent: Content = {
    role: 'model',
    parts: [buildCodeExecutionResultPart(codeExecutionResult)],
  };

  const eventActions = createEventActions({
    stateDelta: codeExecutorContext.getStateDelta(),
  });

  // Handle code execution error retry
  if (codeExecutionResult.stderr) {
    codeExecutorContext.incrementErrorCount(invocationContext.invocationId);
  } else {
    codeExecutorContext.resetErrorCount(invocationContext.invocationId);
  }

  // Handle output files
  for (const outputFile of codeExecutionResult.outputFiles) {
    if (!invocationContext.artifactService) {
      throw new Error('Artifact service is not initialized.');
    }
    const version = await invocationContext.artifactService.saveArtifact({
      filename: outputFile.name,
      artifact: {
        inlineData: {
          data:
            outputFile.contentEncoding === FileContentEncoding.UTF8
              ? base64Encode(outputFile.content)
              : outputFile.content,
          mimeType: outputFile.mimeType,
        },
      },
    });

    Object.defineProperty(eventActions.artifactDelta, outputFile.name, {
      value: version,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  return createEvent({
    invocationId: invocationContext.invocationId,
    author: requireAgent(invocationContext).name,
    branch: invocationContext.branch,
    content: resultContent,
    actions: eventActions,
  });
}

/**
 * Gets a normalized Python identifier for a data file name.
 *
 * @param fileName The file name to normalize
 * @returns The normalized identifier
 */
function getNormalizedFileName(fileName: string): string {
  const [varName] = fileName.split('.');

  // Replace non-alphanumeric characters with underscores
  let normalizedName = varName.replace(/[^a-zA-Z0-9_]/g, '_');

  // Prepend an underscore when empty, starting with a digit or `__` (such as
  // `__builtins__`), a Python keyword, or a helper or builtin symbol used by
  // `DATA_FILE_HELPER_LIB` so the normalized name is always a valid Python
  // identifier that does not shadow helpers or dunder globals.
  if (
    normalizedName.length === 0 ||
    /^\d/.test(normalizedName) ||
    normalizedName.startsWith('__') ||
    PYTHON_KEYWORDS.has(normalizedName) ||
    RESERVED_DATA_FILE_SYMBOLS.has(normalizedName)
  ) {
    normalizedName = '_' + normalizedName;
  }

  return normalizedName;
}

/**
 * Returns the code to explore the data file.
 *
 * @param file The file to explore
 * @returns The code to explore the data file or undefined if not supported
 */
function getDataFilePreprocessingCode(file: File): string | undefined {
  const dataFileUtil = DATA_FILE_UTIL_MAP.get(file.mimeType);
  if (!dataFileUtil) {
    return undefined;
  }

  const varName = getNormalizedFileName(file.name);
  const loaderCode = dataFileUtil.loaderCodeTemplate.replace('{filename}', () =>
    JSON.stringify(file.name),
  );

  return `
${DATA_FILE_HELPER_LIB}

# Load the dataframe.
${varName} = ${loaderCode}

# Use \`explore_df\` to guide my analysis.
explore_df(${varName})
`;
}

export const CODE_EXECUTION_REQUEST_PROCESSOR =
  new CodeExecutionRequestProcessor();
