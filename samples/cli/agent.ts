/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CLI and Evaluation Utilities (`createEmptyState`, `convertSessionToEvalInvocations`, `runEvals`, `RecordingsPlugin`, `ReplayPlugin`)
 * ../../docs/guides/cli/index.md
 *
 * A deterministic `BaseAgent` with a child `LlmAgent` whose instruction
 * contains `{department}` and `{locale}` placeholders. The `main()` driver
 * builds initial state via `createEmptyState`, runs a two-turn conversation
 * with `InMemoryRunner` (including a simulated tool call), converts the
 * recorded session into `EvalInvocation` records via
 * `convertSessionToEvalInvocations`, evaluates the agent against the
 * captured `EvalCase` with `runEvals`, and records and replays an offline
 * `LlmAgent` turn with `RecordingsPlugin` and `ReplayPlugin`.
 *
 * This sample exports `rootAgent` for `adk web` and `npm run sample`, and
 * includes a self-contained `main()` driver because `scripts/run_sample.ts`
 * only runs a single agent turn and does not invoke `createEmptyState`,
 * `convertSessionToEvalInvocations`, `parseAndGetEvalsToRun`, or `runEvals`.
 *
 * Run (offline, no API key):
 *   npx tsx samples/cli/agent.ts
 *   npm run sample -- samples/cli/agent.ts
 */

import {
  Aclosing,
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  closeRunners,
  convertSessionToEvalInvocations,
  createEmptyState,
  createEvent,
  EvalCase,
  EvalResult,
  EvalStatus,
  Event,
  FunctionTool,
  getRegisteredEvalMetrics,
  InMemoryRunner,
  InvocationContext,
  type ListMetricsInfoResponse,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  parseAndGetEvalsToRun,
  runEvals,
  START,
  stringifyContent,
  Workflow,
} from '@google/adk';
import {
  isRecordingsPlugin,
  isReplayPlugin,
  RecordingsPlugin,
  ReplayPlugin,
} from '@google/adk-devtools';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';

class DemoRecordingLlm extends BaseLlm {
  private callIndex = 0;

  constructor() {
    super({model: 'demo-recording-model'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    if (this.callIndex === 0) {
      this.callIndex += 1;
      yield {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-demo-1',
                name: 'checkInventory',
                args: {itemCode: 'SKU-42'},
              },
            },
          ],
        },
      };
      return;
    }
    yield {
      content: {
        role: 'model',
        parts: [{text: 'SKU-42 is in stock (12 units).'}],
      },
    };
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this offline sample.');
  }
}

class DemoFailingLlm extends BaseLlm {
  constructor() {
    super({model: 'demo-recording-model'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    yield {
      errorCode: 'UNEXPECTED_MODEL_CALL',
      errorMessage: 'Expected ReplayPlugin to serve the recorded response.',
    };
    throw new Error('Live LLM should not be invoked during replay.');
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this offline sample.');
  }
}

class OrderSupportAgent extends BaseAgent {
  constructor() {
    super({
      name: 'order_support_agent',
      description:
        'Deterministic support agent that looks up order status and echoes state.',
      subAgents: [
        new LlmAgent({
          name: 'policy_sub_agent',
          model: 'gemini-flash-latest',
          instruction:
            'Answer policy questions for department {department} in locale {locale}.',
        }),
      ],
    });
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const query =
      ctx.userContent?.parts?.map((part) => part.text ?? '').join('') ?? '';

    if (query.toLowerCase().includes('order')) {
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        branch: ctx.branch,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'lookup_order',
                args: {orderId: 'ORD-100'},
              },
            },
          ],
        },
      });
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        branch: ctx.branch,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'lookup_order',
                response: {status: 'shipped'},
              },
            },
          ],
        },
      });
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        branch: ctx.branch,
        content: {
          role: 'model',
          parts: [{text: 'Order ORD-100 has shipped.'}],
        },
      });
      return;
    }

    const locale = String(ctx.session.state['locale'] || 'en-US');
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: {
        role: 'model',
        parts: [{text: `[${locale}] Received: ${query}`}],
      },
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

export const rootAgent = new OrderSupportAgent();

async function main() {
  const appName = 'cli_sample_app';
  const userId = 'user-1';

  const initialState = createEmptyState(rootAgent, {locale: 'en-GB'});
  process.stdout.write(
    `Initialized state from instruction placeholders: ${JSON.stringify(initialState)}\n`,
  );

  const triageWorkflow = new Workflow({
    name: 'triageWorkflow',
    edges: [
      [
        START,
        new LlmAgent({
          name: 'triageStep',
          model: 'gemini-flash-latest',
          instruction:
            'Classify ticket {ticketId} with priority {priorityLevel}.',
        }),
      ],
    ],
  });
  const workflowState = createEmptyState(triageWorkflow, {
    priorityLevel: 'high',
  });
  process.stdout.write(
    `Initialized workflow state placeholders: ${JSON.stringify(workflowState)}\n`,
  );

  const runner = new InMemoryRunner({agent: rootAgent, appName});
  const session = await runner.sessionService.createSession({
    appName,
    userId,
    state: initialState,
  });

  const queries = ['Check my order status', 'Thank you'];
  for (const text of queries) {
    for await (const event of new Aclosing(
      runner.runAsync({
        userId,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text}]},
      }),
    )) {
      const rendered = stringifyContent(event);
      if (rendered) {
        process.stdout.write(`[${event.author}]: ${rendered}\n`);
      }
    }
  }

  const storedSession = await runner.sessionService.getSession({
    appName,
    userId,
    sessionId: session.id,
  });
  const evalInvocations = convertSessionToEvalInvocations(storedSession);
  process.stdout.write(
    `Converted session turns: ${evalInvocations.length} (first tool: ${evalInvocations[0]?.intermediateData?.toolUses[0]?.name})\n`,
  );
  const orderFlowCase: EvalCase = {
    evalId: 'order_flow',
    conversation: evalInvocations,
    sessionInput: {
      appName,
      userId,
      state: initialState,
    },
  };

  const parsedSpecs = parseAndGetEvalsToRun([
    'support.evalset.json:order_flow',
    'support:order_flow',
  ]);
  process.stdout.write(`Parsed eval spec: ${JSON.stringify(parsedSpecs)}\n`);

  const metricsResponse: ListMetricsInfoResponse = {
    metricsInfo: getRegisteredEvalMetrics(),
  };
  process.stdout.write(
    `Registered eval metrics: ${metricsResponse.metricsInfo.map((m) => m.metricName).join(', ')}\n`,
  );

  const evalResults: EvalResult[] = [];
  for await (const result of new Aclosing(
    runEvals({
      evalCasesByEvalSetId: {
        'support.evalset.json': [orderFlowCase],
      },
      rootAgent,
    }),
  )) {
    evalResults.push(result);
    process.stdout.write(
      `Eval ${result.eval_id}: ${EvalStatus[result.final_eval_status]}\n`,
    );
    for (const metric of result.overall_eval_metric_results) {
      process.stdout.write(
        `  ${metric.metric_name}: score=${metric.score} status=${EvalStatus[metric.eval_status]}\n`,
      );
    }
  }

  const tempAgentsDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'adk-cli-sample-'),
  );
  let recordRunner: InMemoryRunner | undefined;
  let replayRunner: InMemoryRunner | undefined;
  try {
    const setsManager = new LocalEvalSetsManager(tempAgentsDir);
    setsManager.createEvalSet(appName, 'support');
    setsManager.addEvalCase(appName, 'support', orderFlowCase);
    const storedCase = setsManager.getEvalCase(
      appName,
      'support',
      'order_flow',
    );
    if (storedCase) {
      setsManager.updateEvalCase(appName, 'support', {
        ...storedCase,
        creationTimestamp: 1,
      });
    }
    setsManager.deleteEvalCase(appName, 'support', 'order_flow');

    const resultsManager = new LocalEvalSetResultsManager(tempAgentsDir);
    const savedSetResult = resultsManager.saveEvalSetResult({
      appName,
      evalSetId: 'support',
      evalCaseResults: evalResults,
    });
    const listedIds = resultsManager.listEvalSetResults(appName);
    const loadedSetResult = resultsManager.getEvalSetResult(
      appName,
      savedSetResult.evalSetResultName,
    );
    process.stdout.write(
      `Saved eval set result: ${loadedSetResult.evalSetResultName} (total stored: ${listedIds.length})\n`,
    );

    const recordingsDir = path.join(tempAgentsDir, 'recordings');
    const recordingsPlugin = new RecordingsPlugin();
    const replayPlugin = new ReplayPlugin();
    const checkInventory = new FunctionTool({
      name: 'checkInventory',
      description: 'Checks available inventory for an item code.',
      parameters: z.object({itemCode: z.string()}),
      execute: ({itemCode}) => ({itemCode, available: 12}),
    });

    recordRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'inventoryAgent',
        model: new DemoRecordingLlm(),
        tools: [checkInventory],
      }),
      appName: 'cliRecordingDemo',
      plugins: [recordingsPlugin],
    });
    const recordSession = await recordRunner.sessionService.createSession({
      appName: 'cliRecordingDemo',
      userId,
      state: {
        _adk_recordings_config: {
          dir: recordingsDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    for await (const _ of new Aclosing(
      recordRunner.runAsync({
        userId,
        sessionId: recordSession.id,
        newMessage: {role: 'user', parts: [{text: 'Check SKU-42'}]},
      }),
    )) {
      // Consume recorded events.
    }

    replayRunner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'inventoryAgent',
        model: new DemoFailingLlm(),
        tools: [checkInventory],
      }),
      appName: 'cliRecordingDemo',
      plugins: [replayPlugin],
    });
    const replaySession = await replayRunner.sessionService.createSession({
      appName: 'cliRecordingDemo',
      userId,
      state: {
        _adk_replay_config: {
          dir: recordingsDir,
          user_message_index: 0,
          streaming_mode: 'none',
        },
      },
    });
    const replayedLines: string[] = [];
    for await (const event of new Aclosing(
      replayRunner.runAsync({
        userId,
        sessionId: replaySession.id,
        newMessage: {role: 'user', parts: [{text: 'Check SKU-42'}]},
      }),
    )) {
      const text = stringifyContent(event);
      if (text) {
        replayedLines.push(text);
      }
    }
    process.stdout.write(
      `Record/replay demo (${isRecordingsPlugin(recordingsPlugin)}/${isReplayPlugin(replayPlugin)}): ${replayedLines.join(' | ')}\n`,
    );
  } finally {
    fs.rmSync(tempAgentsDir, {recursive: true, force: true});
    const runnersToClose = [runner, recordRunner, replayRunner].filter(
      (item): item is InMemoryRunner => item !== undefined,
    );
    await closeRunners(runnersToClose);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  });
}
