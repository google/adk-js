/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  Content,
  Environment,
  FinishReason,
  GenerateContentConfig,
  GoogleGenAI,
  GroundingChunk,
  GroundingMetadata,
  GroundingSupport,
  Interactions,
  Language,
  Outcome,
  Part,
  SafetyPolicy,
  SearchEntryPoint,
  Tool,
} from '@google/genai';
import {toClosableAsyncIterable} from '../utils/async_generator_utils.js';
import {logger} from '../utils/logger.js';
import {LlmRequest} from './llm_request.js';
import {LlmResponse} from './llm_response.js';

// --- Helper Interfaces for Strong Typing ---

export interface ExtendedInteraction extends Interactions.Interaction {
  error?: {
    code: string;
    message: string;
  };
}

export interface ExtendedInteractionStatusUpdate extends Omit<
  Interactions.InteractionStatusUpdate,
  'error'
> {
  error?: {
    code: string;
    message: string;
  };
}

export interface ExtendedFunctionCallStep
  extends Interactions.FunctionCallStep {
  signature?: string;
}

/**
 * Accumulates grounding metadata across streamed Interactions API events.
 */
export interface InteractionStreamGroundingState {
  webSearchQueries: string[];
  groundingChunks: GroundingChunk[];
  groundingSupports: GroundingSupport[];
  searchEntryPoint?: SearchEntryPoint;
}

// Runtime event types can be more relaxed than compile-time
export interface ExtendedInteractionSSEEvent extends Omit<
  Interactions.InteractionSSEEvent,
  'error' | 'interaction_id' | 'status' | 'event_type'
> {
  event_type?: string;
  eventType?: string;
  delta?: {
    type: string;
    text?: string;
    name?: string;
    id?: string;
    arguments?: string | Record<string, unknown>;
    result?: string | Interactions.GoogleSearchResult[];
    is_error?: boolean;
    annotations?: Interactions.Annotation[];
    thought_signature?: string;
    signature?: string;
    data?: string;
    uri?: string;
    mime_type?: string;
  };
  status?: string;
  error?: {
    code: string;
    message: string;
  };
  code?: string;
  message?: string;
  interaction_id?: string;
  interactionId?: string;
  interaction?: {
    id: string;
  };
  id?: string;
}

// --- Helper Functions ---

/**
 * Helper to determine interaction media type from mimeType string.
 */
function getInteractionMediaType(
  mimeType: string,
): 'image' | 'audio' | 'video' | 'document' {
  switch (mimeType.split('/')[0]) {
    case 'image':
      return 'image';
    case 'audio':
      return 'audio';
    case 'video':
      return 'video';
    default:
      return 'document';
  }
}

/**
 * Extracts the latest turn contents for interactions API.
 */
export function getLatestUserContents(contents: Content[]): Content[] {
  if (!contents || contents.length === 0) {
    return [];
  }

  // Find the latest continuous user messages from the end
  const latestUserContents: Content[] = [];
  for (let i = contents.length - 1; i >= 0; i--) {
    const content = contents[i];
    if (content.role === 'user') {
      latestUserContents.unshift(content);
    } else {
      // Stop when we hit a non-user message
      break;
    }
  }

  // Check if the user contents contain a function_result
  let hasFunctionResult = false;
  for (const content of latestUserContents) {
    if (content.parts) {
      for (const part of content.parts) {
        if (
          part.functionResponse !== undefined &&
          part.functionResponse !== null
        ) {
          hasFunctionResult = true;
          break;
        }
      }
    }
    if (hasFunctionResult) {
      break;
    }
  }

  // If we have a function_result, we also need the preceding model content
  // with the function_call so the API can match the call_id
  if (hasFunctionResult && contents.length > latestUserContents.length) {
    const userStartIdx = contents.length - latestUserContents.length;
    if (userStartIdx > 0) {
      const precedingContent = contents[userStartIdx - 1];
      if (precedingContent.role === 'model' && precedingContent.parts) {
        for (const part of precedingContent.parts) {
          if (part.functionCall !== undefined && part.functionCall !== null) {
            return [precedingContent, ...latestUserContents];
          }
        }
      }
    }
  }

  return latestUserContents;
}

/**
 * Convert a Part to a media content object (Interactions.Content).
 */
function convertPartToMediaContent(part: Part): Interactions.Content | null {
  if (part.text !== undefined && part.text !== null) {
    return {type: 'text', text: part.text};
  }

  if (part.inlineData !== undefined && part.inlineData !== null) {
    const mimeType = part.inlineData.mimeType || '';
    return {
      type: getInteractionMediaType(mimeType),
      data: part.inlineData.data,
      mime_type: mimeType,
    } as Interactions.Content;
  }

  if (part.fileData !== undefined && part.fileData !== null) {
    const mimeType = part.fileData.mimeType || '';
    return {
      type: getInteractionMediaType(mimeType),
      uri: part.fileData.fileUri,
      mime_type: mimeType,
    } as Interactions.Content;
  }

  return null;
}

/**
 * Convert a Content to a list of Steps.
 */
export function convertContentToSteps(content: Content): Interactions.Step[] {
  const steps: Interactions.Step[] = [];
  const role = content.role || 'user';

  if (role === 'user') {
    const mediaContents: Interactions.Content[] = [];
    if (content.parts) {
      for (const part of content.parts) {
        if (part.functionResponse) {
          steps.push({
            type: 'function_result',
            call_id: part.functionResponse.id || '',
            name: part.functionResponse.name || '',
            result: part.functionResponse.response,
          } as Interactions.FunctionResultStep);
        } else if (part.codeExecutionResult) {
          const isError =
            part.codeExecutionResult.outcome === Outcome.OUTCOME_FAILED ||
            part.codeExecutionResult.outcome ===
              Outcome.OUTCOME_DEADLINE_EXCEEDED;
          steps.push({
            type: 'code_execution_result',
            call_id: part.codeExecutionResult.id ?? '',
            result: part.codeExecutionResult.output || '',
            is_error: isError,
          } as Interactions.CodeExecutionResultStep);
        } else {
          const mediaContent = convertPartToMediaContent(part);
          if (mediaContent) {
            mediaContents.push(mediaContent);
          }
        }
      }
    }
    if (mediaContents.length > 0) {
      steps.push({
        type: 'user_input',
        content: mediaContents,
      } as Interactions.UserInputStep);
    }
  } else if (role === 'model') {
    const mediaContents: Interactions.Content[] = [];
    if (content.parts) {
      for (const part of content.parts) {
        if (part.functionCall) {
          const step: ExtendedFunctionCallStep = {
            type: 'function_call',
            id: part.functionCall.id || '',
            name: part.functionCall.name || '',
            arguments:
              (part.functionCall.args as Record<string, unknown>) || {},
          };
          if (part.thoughtSignature) {
            step.signature = part.thoughtSignature;
          }
          steps.push(step);
        } else if (part.executableCode) {
          const step: Interactions.CodeExecutionCallStep = {
            type: 'code_execution_call',
            id: part.executableCode.id ?? '',
            arguments: {
              code: part.executableCode.code || '',
              language: 'python',
            },
          };
          if (part.thoughtSignature) {
            step.signature = part.thoughtSignature;
          }
          steps.push(step);
        } else if (part.codeExecutionResult) {
          const isError =
            part.codeExecutionResult.outcome === Outcome.OUTCOME_FAILED ||
            part.codeExecutionResult.outcome ===
              Outcome.OUTCOME_DEADLINE_EXCEEDED;
          const step: Interactions.CodeExecutionResultStep = {
            type: 'code_execution_result',
            call_id: part.codeExecutionResult.id ?? '',
            result: part.codeExecutionResult.output || '',
            is_error: isError,
          };
          if (part.thoughtSignature) {
            step.signature = part.thoughtSignature;
          }
          steps.push(step);
        } else if (part.thought) {
          const step: Interactions.ThoughtStep = {
            type: 'thought',
          };
          if (part.thoughtSignature) {
            step.signature = part.thoughtSignature;
          }
          steps.push(step);
        } else {
          const mediaContent = convertPartToMediaContent(part);
          if (mediaContent) {
            mediaContents.push(mediaContent);
          }
        }
      }
    }
    if (mediaContents.length > 0) {
      steps.push({
        type: 'model_output',
        content: mediaContents,
      } as Interactions.ModelOutputStep);
    }
  }

  return steps;
}

/**
 * Convert a media content (Interactions.Content) to a Part.
 */
function convertMediaContentToPart(content: Interactions.Content): Part | null {
  if (content.type === 'text') {
    return {text: content.text || ''};
  }

  if (
    content.type === 'image' ||
    content.type === 'audio' ||
    content.type === 'video' ||
    content.type === 'document'
  ) {
    const media = content as {
      data?: string;
      uri?: string;
      mime_type?: string;
    };
    if (media.data) {
      return {
        inlineData: {
          data: media.data,
          mimeType: media.mime_type || '',
        },
      };
    } else if (media.uri) {
      return {
        fileData: {
          fileUri: media.uri,
          mimeType: media.mime_type || '',
        },
      };
    }
  }
  return null;
}

/**
 * Convert a Step to a list of Parts.
 */
export function convertStepToParts(step: Interactions.Step): Part[] {
  if (!step || !step.type) {
    return [];
  }

  switch (step.type) {
    case 'model_output': {
      const modelOutputStep = step as Interactions.ModelOutputStep;
      const parts: Part[] = [];
      if (modelOutputStep.content) {
        for (const content of modelOutputStep.content) {
          const part = convertMediaContentToPart(content);
          if (part) {
            parts.push(part);
          }
        }
      }
      return parts;
    }
    case 'user_input': {
      const userInputStep = step as Interactions.UserInputStep;
      const parts: Part[] = [];
      if (userInputStep.content) {
        for (const content of userInputStep.content) {
          const part = convertMediaContentToPart(content);
          if (part) {
            parts.push(part);
          }
        }
      }
      return parts;
    }
    case 'function_call': {
      const functionCallStep = step as ExtendedFunctionCallStep;
      const part: Part = {
        functionCall: {
          id: functionCallStep.id,
          name: functionCallStep.name,
          args: functionCallStep.arguments || {},
        },
      };
      if (functionCallStep.signature) {
        part.thoughtSignature = functionCallStep.signature;
      }
      return [part];
    }
    case 'function_result': {
      const functionResultStep = step as Interactions.FunctionResultStep;
      const result = functionResultStep.result;
      return [
        {
          functionResponse: {
            id: functionResultStep.call_id,
            name: functionResultStep.name || '',
            response:
              typeof result === 'object' && result !== null
                ? (result as Record<string, unknown>)
                : {output: result},
          },
        },
      ];
    }
    case 'code_execution_call': {
      const codeExecutionCallStep = step as Interactions.CodeExecutionCallStep;
      const args = codeExecutionCallStep.arguments || {};
      const part: Part = {
        executableCode: {
          ...(codeExecutionCallStep.id ? {id: codeExecutionCallStep.id} : {}),
          code: args.code || '',
          language: (args.language || 'PYTHON').toUpperCase() as Language,
        },
      };
      if (codeExecutionCallStep.signature) {
        part.thoughtSignature = codeExecutionCallStep.signature;
      }
      return [part];
    }
    case 'code_execution_result': {
      const codeExecutionResultStep =
        step as Interactions.CodeExecutionResultStep;
      const part: Part = {
        codeExecutionResult: {
          ...(codeExecutionResultStep.call_id
            ? {id: codeExecutionResultStep.call_id}
            : {}),
          output: codeExecutionResultStep.result || '',
          outcome: codeExecutionResultStep.is_error
            ? Outcome.OUTCOME_FAILED
            : Outcome.OUTCOME_OK,
        },
      };
      if (codeExecutionResultStep.signature) {
        part.thoughtSignature = codeExecutionResultStep.signature;
      }
      return [part];
    }
    case 'thought': {
      const thoughtStep = step as Interactions.ThoughtStep;
      const part: Part = {
        thought: true,
      };
      if (thoughtStep.signature) {
        part.thoughtSignature = thoughtStep.signature;
      }
      return [part];
    }
    default:
      return [];
  }
}

type InteractionsComputerUseEnvironment = NonNullable<
  Interactions.Tool.ComputerUse['environment']
>;
type InteractionsDisabledSafetyPolicy = NonNullable<
  Interactions.Tool.ComputerUse['disabled_safety_policies']
>[number];

const INTERACTIONS_COMPUTER_USE_ENVIRONMENT_MAP: Record<
  Environment,
  InteractionsComputerUseEnvironment | undefined
> = {
  [Environment.ENVIRONMENT_UNSPECIFIED]: undefined,
  [Environment.ENVIRONMENT_BROWSER]: 'browser',
  [Environment.ENVIRONMENT_MOBILE]: 'mobile',
  [Environment.ENVIRONMENT_DESKTOP]: 'desktop',
};

const INTERACTIONS_SAFETY_POLICY_MAP: Record<
  SafetyPolicy,
  InteractionsDisabledSafetyPolicy | undefined
> = {
  [SafetyPolicy.SAFETY_POLICY_UNSPECIFIED]: undefined,
  [SafetyPolicy.FINANCIAL_TRANSACTIONS]: 'financial_transactions',
  [SafetyPolicy.SENSITIVE_DATA_MODIFICATION]: 'sensitive_data_modification',
  [SafetyPolicy.COMMUNICATION_TOOL]: 'communication_tool',
  [SafetyPolicy.ACCOUNT_CREATION]: 'account_creation',
  [SafetyPolicy.DATA_MODIFICATION]: 'data_modification',
  [SafetyPolicy.USER_CONSENT_MANAGEMENT]: 'user_consent_management',
  [SafetyPolicy.LEGAL_TERMS_AND_AGREEMENTS]: 'legal_terms_and_agreements',
};

/**
 * Convert tools config to interactions format.
 */
export function convertToolsConfigToInteractionsFormat(
  config: GenerateContentConfig,
): Interactions.Tool[] {
  if (!config.tools) {
    return [];
  }

  const interactionTools: Interactions.Tool[] = [];
  for (const tool of config.tools) {
    const t = tool as Tool;
    if (t.functionDeclarations) {
      for (const funcDecl of t.functionDeclarations) {
        const funcTool: {
          type: 'function';
          name: string;
          description?: string;
          parameters?: unknown;
        } = {
          type: 'function',
          name: funcDecl.name!,
        };
        if (funcDecl.description) {
          funcTool.description = funcDecl.description;
        }
        if (funcDecl.parameters) {
          if (funcDecl.parameters.properties) {
            const props: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(
              funcDecl.parameters.properties,
            )) {
              Object.defineProperty(props, k, {
                value: JSON.parse(JSON.stringify(v)),
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            funcTool.parameters = {
              type: 'object',
              properties: props,
              required: funcDecl.parameters.required
                ? [...funcDecl.parameters.required]
                : undefined,
            };
          }
        } else if (funcDecl.parametersJsonSchema) {
          funcTool.parameters = funcDecl.parametersJsonSchema;
        }
        interactionTools.push(funcTool as Interactions.Tool);
      }
    }

    if (t.googleSearch) {
      interactionTools.push({type: 'google_search'} as Interactions.Tool);
    }

    if (t.codeExecution) {
      interactionTools.push({type: 'code_execution'} as Interactions.Tool);
    }

    if (t.urlContext) {
      interactionTools.push({type: 'url_context'} as Interactions.Tool);
    }

    if (t.computerUse) {
      const computerUseTool: Interactions.Tool.ComputerUse = {
        type: 'computer_use',
      };
      if (
        t.computerUse.environment !== undefined &&
        Object.hasOwn(
          INTERACTIONS_COMPUTER_USE_ENVIRONMENT_MAP,
          t.computerUse.environment,
        )
      ) {
        const mappedEnv =
          INTERACTIONS_COMPUTER_USE_ENVIRONMENT_MAP[t.computerUse.environment];
        if (mappedEnv !== undefined) {
          computerUseTool.environment = mappedEnv;
        }
      }
      if (t.computerUse.excludedPredefinedFunctions !== undefined) {
        computerUseTool.excluded_predefined_functions = [
          ...t.computerUse.excludedPredefinedFunctions,
        ];
      }
      if (t.computerUse.enablePromptInjectionDetection !== undefined) {
        computerUseTool.enable_prompt_injection_detection =
          t.computerUse.enablePromptInjectionDetection;
      }
      if (t.computerUse.disabledSafetyPolicies !== undefined) {
        computerUseTool.disabled_safety_policies =
          t.computerUse.disabledSafetyPolicies
            .map((policy) =>
              Object.hasOwn(INTERACTIONS_SAFETY_POLICY_MAP, policy)
                ? INTERACTIONS_SAFETY_POLICY_MAP[policy]
                : undefined,
            )
            .filter(
              (policy): policy is InteractionsDisabledSafetyPolicy =>
                policy !== undefined,
            );
      }
      interactionTools.push(computerUseTool);
    }
  }

  return interactionTools;
}

/**
 * Helper to find the last element in an array matching a predicate.
 */
function findLastPart(
  parts: Part[],
  predicate: (p: Part) => boolean,
): Part | undefined {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (predicate(parts[i])) {
      return parts[i];
    }
  }
  return undefined;
}

function createInteractionStreamGroundingState(): InteractionStreamGroundingState {
  return {
    webSearchQueries: [],
    groundingChunks: [],
    groundingSupports: [],
  };
}

function buildGroundingMetadata(
  state?: InteractionStreamGroundingState,
): GroundingMetadata | undefined {
  if (!state) {
    return undefined;
  }
  const hasQueries = state.webSearchQueries.length > 0;
  const hasChunks = state.groundingChunks.length > 0;
  const hasSupports = state.groundingSupports.length > 0;
  const hasEntryPoint = state.searchEntryPoint !== undefined;
  if (!hasQueries && !hasChunks && !hasSupports && !hasEntryPoint) {
    return undefined;
  }
  const metadata: GroundingMetadata = {};
  if (hasQueries) {
    metadata.webSearchQueries = [...state.webSearchQueries];
  }
  if (hasChunks) {
    metadata.groundingChunks = [...state.groundingChunks];
  }
  if (hasSupports) {
    metadata.groundingSupports = [...state.groundingSupports];
  }
  if (hasEntryPoint) {
    metadata.searchEntryPoint = state.searchEntryPoint;
  }
  return metadata;
}

function extractSearchEntryPoint(
  results?: Interactions.GoogleSearchResult[],
): SearchEntryPoint | undefined {
  if (!Array.isArray(results)) {
    return undefined;
  }
  for (const item of results) {
    if (item?.search_suggestions) {
      return {renderedContent: item.search_suggestions};
    }
  }
  return undefined;
}

function extractUrlCitationGrounding(
  annotations: Interactions.Annotation[] | undefined,
  chunkIndexOffset: number,
): {groundingChunks: GroundingChunk[]; groundingSupports: GroundingSupport[]} {
  const groundingChunks: GroundingChunk[] = [];
  const groundingSupports: GroundingSupport[] = [];
  if (!Array.isArray(annotations)) {
    return {groundingChunks, groundingSupports};
  }
  for (const annotation of annotations) {
    if (!annotation || annotation.type !== 'url_citation') {
      continue;
    }
    const chunkIndex = chunkIndexOffset + groundingChunks.length;
    groundingChunks.push({
      web: {
        uri: annotation.url,
        title: annotation.title,
      },
    });
    groundingSupports.push({
      segment: {
        startIndex: annotation.start_index,
        endIndex: annotation.end_index,
      },
      groundingChunkIndices: [chunkIndex],
    });
  }
  return {groundingChunks, groundingSupports};
}

function getLatestModelSteps(steps: Interactions.Step[]): Interactions.Step[] {
  if (!steps || steps.length === 0) {
    return [];
  }

  const latestSteps: Interactions.Step[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type === 'user_input' || step.type === 'function_result') {
      break;
    }
    latestSteps.unshift(step);
  }
  return latestSteps;
}

function extractGroundingMetadataFromSteps(
  steps: Interactions.Step[],
): GroundingMetadata | undefined {
  const state = createInteractionStreamGroundingState();
  for (const step of steps) {
    if (step.type === 'google_search_call') {
      const queries = step.arguments?.queries;
      if (queries && queries.length > 0) {
        state.webSearchQueries.push(...queries);
      }
    } else if (step.type === 'google_search_result') {
      const entryPoint = extractSearchEntryPoint(step.result);
      if (entryPoint) {
        state.searchEntryPoint = entryPoint;
      }
    } else if (step.type === 'model_output' && step.content) {
      for (const content of step.content) {
        if (content.type === 'text' && content.annotations) {
          const {groundingChunks, groundingSupports} =
            extractUrlCitationGrounding(
              content.annotations,
              state.groundingChunks.length,
            );
          state.groundingChunks.push(...groundingChunks);
          state.groundingSupports.push(...groundingSupports);
        }
      }
    }
  }
  return buildGroundingMetadata(state);
}

/**
 * Extract the latest model generated parts from a list of steps.
 */
export function getLatestModelParts(steps: Interactions.Step[]): Part[] {
  const latestParts: Part[] = [];
  for (const step of getLatestModelSteps(steps)) {
    const parts = convertStepToParts(step);
    latestParts.push(...parts);
  }
  return latestParts;
}

/**
 * Convert Interaction response to an LlmResponse.
 */
export function convertInteractionToLlmResponse(
  interaction: ExtendedInteraction,
): LlmResponse {
  if (interaction.status === 'failed') {
    let errorMsg = 'Unknown error';
    let errorCode = 'UNKNOWN_ERROR';
    const firstError = interaction.errors?.[0] ?? interaction.error;
    if (firstError) {
      errorMsg = firstError.message || errorMsg;
      errorCode = firstError.code || errorCode;
    }
    return {
      errorCode: errorCode,
      errorMessage: errorMsg,
      interactionId: interaction.id,
    };
  }

  const latestSteps = getLatestModelSteps(interaction.steps || []);
  const parts: Part[] = [];
  for (const step of latestSteps) {
    parts.push(...convertStepToParts(step));
  }
  const groundingMetadata = extractGroundingMetadataFromSteps(latestSteps);

  let content: Content | undefined = undefined;
  if (parts.length > 0) {
    content = {role: 'model', parts: parts};
  }

  let usageMetadata: LlmResponse['usageMetadata'] = undefined;
  if (interaction.usage) {
    const inputTokens = interaction.usage.total_input_tokens || 0;
    const outputTokens = interaction.usage.total_output_tokens || 0;
    usageMetadata = {
      promptTokenCount: inputTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: inputTokens + outputTokens,
    };
  }

  let finishReason: FinishReason | undefined = undefined;
  if (
    interaction.status === 'completed' ||
    interaction.status === 'requires_action'
  ) {
    finishReason = FinishReason.STOP;
  }

  return {
    content: content,
    ...(groundingMetadata ? {groundingMetadata} : {}),
    usageMetadata: usageMetadata,
    finishReason: finishReason,
    turnComplete:
      interaction.status === 'completed' ||
      interaction.status === 'requires_action',
    interactionId: interaction.id,
  };
}

/**
 * Convert InteractionSSEEvent to LlmResponse.
 */
export function convertInteractionEventToLlmResponse(
  event: ExtendedInteractionSSEEvent,
  aggregatedParts: Part[],
  interactionId?: string,
  groundingState?: InteractionStreamGroundingState,
): LlmResponse | null {
  const eventType = event.event_type || event.eventType;

  if (eventType === 'step.start') {
    const stepStart = event as unknown as Interactions.StepStart;
    const step = stepStart.step;
    if (step.type === 'function_call') {
      const fcStep = step as ExtendedFunctionCallStep;
      const part: Part = {
        functionCall: {
          id: fcStep.id,
          name: fcStep.name,
          args: {},
        },
        partMetadata: {
          accumulatedArgs: '',
          isComplete: false,
        },
      };
      if (fcStep.signature) {
        part.thoughtSignature = fcStep.signature;
      }
      aggregatedParts.push(part);
      return null;
    }
    if (step.type === 'thought') {
      const part: Part = {
        thought: true,
        partMetadata: {
          isComplete: false,
        },
      };
      if (step.signature) {
        part.thoughtSignature = step.signature;
      }
      aggregatedParts.push(part);
      return null;
    }
    if (step.type === 'code_execution_call' && step.arguments?.code) {
      const part: Part = {
        executableCode: {
          ...(step.id ? {id: step.id} : {}),
          code: step.arguments.code,
          language: (
            step.arguments.language || 'PYTHON'
          ).toUpperCase() as Language,
        },
      };
      if (step.signature) {
        part.thoughtSignature = step.signature;
      }
      aggregatedParts.push(part);
      return {
        content: {role: 'model', parts: [part]},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    }
    if (
      step.type === 'code_execution_result' &&
      typeof step.result === 'string' &&
      step.result.length > 0
    ) {
      const part: Part = {
        codeExecutionResult: {
          ...(step.call_id ? {id: step.call_id} : {}),
          output: step.result,
          outcome: step.is_error ? Outcome.OUTCOME_FAILED : Outcome.OUTCOME_OK,
        },
      };
      if (step.signature) {
        part.thoughtSignature = step.signature;
      }
      aggregatedParts.push(part);
      return {
        content: {role: 'model', parts: [part]},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    }
    if (
      step.type === 'google_search_call' &&
      step.arguments?.queries &&
      step.arguments.queries.length > 0
    ) {
      const queries = [...step.arguments.queries];
      groundingState?.webSearchQueries.push(...queries);
      return {
        groundingMetadata: {webSearchQueries: queries},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    }
    if (step.type === 'google_search_result') {
      const searchEntryPoint = extractSearchEntryPoint(step.result);
      if (searchEntryPoint) {
        if (groundingState) {
          groundingState.searchEntryPoint = searchEntryPoint;
        }
        return {
          groundingMetadata: {searchEntryPoint},
          partial: true,
          turnComplete: false,
          interactionId: interactionId,
        };
      }
    }
  } else if (eventType === 'step.delta') {
    const stepDelta = event as unknown as Interactions.StepDelta;
    const delta = stepDelta.delta;
    if (!delta) {
      return null;
    }

    if (delta.type === 'text') {
      const text = delta.text || '';
      if (text) {
        const part: Part = {text: text};
        aggregatedParts.push(part);
        return {
          content: {role: 'model', parts: [part]},
          partial: true,
          turnComplete: false,
          interactionId: interactionId,
        };
      }
    } else if (delta.type === 'code_execution_call') {
      const code = delta.arguments?.code;
      if (!code) {
        return null;
      }
      const part: Part = {
        executableCode: {
          code,
          language: (
            delta.arguments.language || 'PYTHON'
          ).toUpperCase() as Language,
        },
      };
      if (delta.signature) {
        part.thoughtSignature = delta.signature;
      }
      aggregatedParts.push(part);
      return {
        content: {role: 'model', parts: [part]},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    } else if (delta.type === 'code_execution_result') {
      const part: Part = {
        codeExecutionResult: {
          output: typeof delta.result === 'string' ? delta.result : '',
          outcome: delta.is_error ? Outcome.OUTCOME_FAILED : Outcome.OUTCOME_OK,
        },
      };
      if (delta.signature) {
        part.thoughtSignature = delta.signature;
      }
      aggregatedParts.push(part);
      return {
        content: {role: 'model', parts: [part]},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    } else if (delta.type === 'google_search_call') {
      const queries = delta.arguments?.queries;
      if (!queries || queries.length === 0) {
        return null;
      }
      const queryList = [...queries];
      groundingState?.webSearchQueries.push(...queryList);
      return {
        groundingMetadata: {webSearchQueries: queryList},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    } else if (delta.type === 'google_search_result') {
      const searchEntryPoint = extractSearchEntryPoint(delta.result);
      if (!searchEntryPoint) {
        return null;
      }
      if (groundingState) {
        groundingState.searchEntryPoint = searchEntryPoint;
      }
      return {
        groundingMetadata: {searchEntryPoint},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    } else if (delta.type === 'text_annotation_delta') {
      const {groundingChunks, groundingSupports} = extractUrlCitationGrounding(
        delta.annotations,
        groundingState?.groundingChunks.length ?? 0,
      );
      if (groundingChunks.length === 0) {
        return null;
      }
      if (groundingState) {
        groundingState.groundingChunks.push(...groundingChunks);
        groundingState.groundingSupports.push(...groundingSupports);
      }
      return {
        groundingMetadata: {groundingChunks, groundingSupports},
        partial: true,
        turnComplete: false,
        interactionId: interactionId,
      };
    } else if (delta.type === 'arguments_delta') {
      const activePart = findLastPart(
        aggregatedParts,
        (p) =>
          !!(p.functionCall && p.partMetadata && !p.partMetadata.isComplete),
      );
      if (activePart && activePart.partMetadata && delta.arguments) {
        const chunk =
          typeof delta.arguments === 'string'
            ? delta.arguments
            : JSON.stringify(delta.arguments);
        activePart.partMetadata.accumulatedArgs =
          (activePart.partMetadata.accumulatedArgs as string) + chunk;
      }
      return null;
    } else if (delta.type === 'thought_signature') {
      const activePart = findLastPart(
        aggregatedParts,
        (p) =>
          !!(
            (p.thought || p.functionCall) &&
            p.partMetadata &&
            !p.partMetadata.isComplete
          ),
      );
      if (activePart && delta.signature) {
        activePart.thoughtSignature = delta.signature;
      }
      return null;
    } else if (
      delta.type === 'image' ||
      delta.type === 'audio' ||
      delta.type === 'video' ||
      delta.type === 'document'
    ) {
      const part = convertMediaContentToPart(delta as Interactions.Content);
      if (part) {
        aggregatedParts.push(part);
        return {
          content: {role: 'model', parts: [part]},
          partial: false,
          turnComplete: false,
          interactionId: interactionId,
        };
      }
    }
  } else if (eventType === 'step.stop') {
    const activePart = findLastPart(
      aggregatedParts,
      (p) => !!(p.partMetadata && !p.partMetadata.isComplete),
    );
    if (activePart && activePart.partMetadata) {
      activePart.partMetadata.isComplete = true;
      if (activePart.functionCall) {
        const accumulatedArgs = activePart.partMetadata
          .accumulatedArgs as string;
        try {
          activePart.functionCall.args = accumulatedArgs
            ? JSON.parse(accumulatedArgs)
            : {};
        } catch (e) {
          logger.error(
            `Failed to parse accumulated arguments: ${accumulatedArgs}`,
            e,
          );
          activePart.functionCall.args = {};
        }
        delete activePart.partMetadata;

        return {
          content: {role: 'model', parts: [activePart]},
          partial: false,
          turnComplete: false,
          interactionId: interactionId,
        };
      }
      if (activePart.thought) {
        delete activePart.partMetadata;
        return null;
      }
    }
  } else if (eventType === 'interaction.completed') {
    const groundingMetadata = buildGroundingMetadata(groundingState);
    return {
      content:
        aggregatedParts.length > 0
          ? {role: 'model', parts: [...aggregatedParts]}
          : undefined,
      ...(groundingMetadata ? {groundingMetadata} : {}),
      partial: false,
      turnComplete: true,
      finishReason: FinishReason.STOP,
      interactionId: interactionId,
    };
  } else if (eventType === 'interaction.status_update') {
    const statusUpdate = event as unknown as ExtendedInteractionStatusUpdate;
    const status = statusUpdate.status;
    if (status === 'completed' || status === 'requires_action') {
      const groundingMetadata = buildGroundingMetadata(groundingState);
      return {
        content:
          aggregatedParts.length > 0
            ? {role: 'model', parts: [...aggregatedParts]}
            : undefined,
        ...(groundingMetadata ? {groundingMetadata} : {}),
        partial: false,
        turnComplete: true,
        finishReason: FinishReason.STOP,
        interactionId: interactionId,
      };
    } else if (status === 'failed') {
      const error = statusUpdate.error;
      return {
        errorCode: error ? error.code : 'UNKNOWN_ERROR',
        errorMessage: error ? error.message : 'Unknown error',
        turnComplete: true,
        interactionId: interactionId,
      };
    }
  } else if (eventType === 'error') {
    return {
      errorCode: event.error?.code || event.code || 'UNKNOWN_ERROR',
      errorMessage: event.error?.message || event.message || 'Unknown error',
      turnComplete: true,
      interactionId: interactionId,
    };
  }

  return null;
}

/**
 * Build generation config.
 */
export function buildGenerationConfig(
  config: GenerateContentConfig,
): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {};
  if (config.temperature !== undefined && config.temperature !== null) {
    generationConfig['temperature'] = config.temperature;
  }
  if (config.topP !== undefined && config.topP !== null) {
    generationConfig['top_p'] = config.topP;
  }
  if (config.topK !== undefined && config.topK !== null) {
    generationConfig['top_k'] = config.topK;
  }
  if (config.maxOutputTokens !== undefined && config.maxOutputTokens !== null) {
    generationConfig['max_output_tokens'] = config.maxOutputTokens;
  }
  if (config.stopSequences) {
    generationConfig['stop_sequences'] = config.stopSequences;
  }
  if (config.presencePenalty !== undefined && config.presencePenalty !== null) {
    generationConfig['presence_penalty'] = config.presencePenalty;
  }
  if (
    config.frequencyPenalty !== undefined &&
    config.frequencyPenalty !== null
  ) {
    generationConfig['frequency_penalty'] = config.frequencyPenalty;
  }
  return generationConfig;
}

/**
 * Extract system instruction.
 */
export function extractSystemInstruction(
  config: GenerateContentConfig,
): string | undefined {
  const systemInstruction = config.systemInstruction;
  if (!systemInstruction) {
    return undefined;
  }

  if (typeof systemInstruction === 'string') {
    return systemInstruction;
  }

  if (
    typeof systemInstruction === 'object' &&
    'parts' in systemInstruction &&
    Array.isArray(systemInstruction.parts)
  ) {
    const texts: string[] = [];
    for (const part of systemInstruction.parts) {
      const p = part as Part;
      if (p.text) {
        texts.push(p.text);
      }
    }
    return texts.length > 0 ? texts.join('\n') : undefined;
  }

  return undefined;
}

/**
 * Extract stream interaction ID helper.
 */
function extractStreamInteractionId(
  event: ExtendedInteractionSSEEvent,
): string | undefined {
  if (event.interaction_id || event.interactionId) {
    return event.interaction_id || event.interactionId;
  }

  if (event.interaction && event.interaction.id) {
    return event.interaction.id;
  }

  if (event.event_type === 'interaction' || event.eventType === 'interaction') {
    return event.id;
  }

  return undefined;
}

/**
 * Generate content using the interactions API.
 */
export async function* generateContentViaInteractions(
  apiClient: GoogleGenAI,
  llmRequest: LlmRequest,
  stream: boolean,
): AsyncGenerator<LlmResponse, void, void> {
  let contents = llmRequest.contents;
  if (llmRequest.previousInteractionId && contents) {
    contents = getLatestUserContents(contents);
  }

  const inputSteps: Interactions.Step[] = [];
  if (contents) {
    for (const content of contents) {
      inputSteps.push(...convertContentToSteps(content));
    }
  }
  const interactionTools = convertToolsConfigToInteractionsFormat(
    llmRequest.config || {},
  );
  const systemInstruction = extractSystemInstruction(llmRequest.config || {});
  const generationConfig = buildGenerationConfig(llmRequest.config || {});
  const previousInteractionId = llmRequest.previousInteractionId;
  // Interactions.Model enumerates known model literals while BaseLlm.model accepts arbitrary/custom endpoint model strings.
  const resolvedModel = (llmRequest.model ||
    'gemini-2.5-flash') as Interactions.Model;

  logger.info(
    `Sending request via interactions API, model: ${resolvedModel}, stream: ${stream}, previousInteractionId: ${previousInteractionId}`,
  );

  let currentInteractionId = previousInteractionId;

  if (stream) {
    const responses = (await apiClient.interactions.create({
      model: resolvedModel,
      input: inputSteps,
      stream: true,
      system_instruction: systemInstruction,
      tools: interactionTools.length > 0 ? interactionTools : undefined,
      generation_config:
        Object.keys(generationConfig).length > 0 ? generationConfig : undefined,
      previous_interaction_id: previousInteractionId,
    })) as AsyncIterable<ExtendedInteractionSSEEvent>;

    const aggregatedParts: Part[] = [];
    const groundingState = createInteractionStreamGroundingState();
    for await (const event of toClosableAsyncIterable(responses)) {
      const interactionId = extractStreamInteractionId(event);
      if (interactionId) {
        currentInteractionId = interactionId;
      }
      const llmResponse = convertInteractionEventToLlmResponse(
        event,
        aggregatedParts,
        currentInteractionId,
        groundingState,
      );
      if (llmResponse) {
        yield llmResponse;
      }
    }

    const finalGroundingMetadata = buildGroundingMetadata(groundingState);
    if (aggregatedParts.length > 0 || finalGroundingMetadata) {
      yield {
        content:
          aggregatedParts.length > 0
            ? {role: 'model', parts: aggregatedParts}
            : undefined,
        ...(finalGroundingMetadata
          ? {groundingMetadata: finalGroundingMetadata}
          : {}),
        partial: false,
        turnComplete: true,
        finishReason: FinishReason.STOP,
        interactionId: currentInteractionId,
      };
    }
  } else {
    const interaction = (await apiClient.interactions.create({
      model: resolvedModel,
      input: inputSteps,
      stream: false,
      system_instruction: systemInstruction,
      tools: interactionTools.length > 0 ? interactionTools : undefined,
      generation_config:
        Object.keys(generationConfig).length > 0 ? generationConfig : undefined,
      previous_interaction_id: previousInteractionId,
    })) as ExtendedInteraction;

    logger.info('Interaction response received from the model.');
    yield convertInteractionToLlmResponse(interaction);
  }
}
