/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  Context,
  type Event,
  InMemoryArtifactService,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  Runner,
  SaveFilesAsArtifactsPlugin,
  ScopedArtifactService,
} from '@google/adk';
import type {Content, Part} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';
import {resetLogger, setLogger} from '../../src/utils/logger.js';

function createBase64OfByteLength(byteLength: number): string {
  return Buffer.alloc(byteLength, 0x61).toString('base64');
}

function makeInvocationContext({
  withArtifactService = true,
  plugins = [],
}: {
  withArtifactService?: boolean;
  plugins?: BasePlugin[];
} = {}) {
  const sessionService = new InMemorySessionService();
  const baseArtifactService = withArtifactService
    ? new InMemoryArtifactService()
    : undefined;
  return {sessionService, baseArtifactService, plugins};
}

async function createTestInvocationContext({
  withArtifactService = true,
  plugins = [],
}: {
  withArtifactService?: boolean;
  plugins?: BasePlugin[];
} = {}) {
  const {sessionService, baseArtifactService} = makeInvocationContext({
    withArtifactService,
    plugins,
  });
  const session = await sessionService.createSession({
    appName: 'saveFilesApp',
    userId: 'user-1',
    sessionId: 'session-1',
  });
  const artifactService = baseArtifactService
    ? new ScopedArtifactService(
        baseArtifactService,
        'saveFilesApp',
        'user-1',
        'session-1',
      )
    : undefined;
  const agent = new LlmAgent({
    name: 'fileAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-1',
    session,
    agent,
    sessionService,
    artifactService,
    pluginManager: new PluginManager(plugins),
  });
  return {invocationContext, sessionService, artifactService};
}

class CapturingLlm extends BaseLlm {
  readonly requests: LlmRequest[] = [];

  constructor() {
    super({model: 'capturing-llm'});
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.requests.push({
      ...llmRequest,
      contents: [...llmRequest.contents],
    });
    yield {
      content: {
        role: 'model',
        parts: [{text: 'acknowledged'}],
      },
    };
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

describe('SaveFilesAsArtifactsPlugin', () => {
  afterEach(() => {
    resetLogger();
    vi.restoreAllMocks();
  });

  it('uses default options when instantiated without arguments', () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    expect(plugin.name).toBe('save_files_as_artifacts_plugin');
  });

  it('returns undefined, warns, and allows downstream plugins to run when artifactService is unset', async () => {
    const warnings: string[] = [];
    setLogger({
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnings.push(args.map((a) => String(a)).join(' '));
      },
      error: () => {},
    });
    let downstreamRan = false;
    class DownstreamPlugin extends BasePlugin {
      override async onUserMessageCallback(): Promise<Content | undefined> {
        downstreamRan = true;
        return undefined;
      }
    }
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext} = await createTestInvocationContext({
      withArtifactService: false,
      plugins: [plugin, new DownstreamPlugin('downstream')],
    });
    const userMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            data: createBase64OfByteLength(4),
            mimeType: 'text/plain',
          },
        },
      ],
    };

    const result =
      await invocationContext.pluginManager.runOnUserMessageCallback({
        invocationContext,
        userMessage,
      });

    expect(result).toBeUndefined();
    expect(downstreamRan).toBe(true);
    expect(
      warnings.some((line) => line.includes('Artifact service is not set')),
    ).toBe(true);
  });

  it('returns undefined for messages without parts or inline data', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext} = await createTestInvocationContext();

    expect(
      await plugin.onUserMessageCallback({
        invocationContext,
        userMessage: {role: 'user', parts: []},
      }),
    ).toBeUndefined();

    expect(
      await plugin.onUserMessageCallback({
        invocationContext,
        userMessage: {role: 'user', parts: [{text: 'plain text'}]},
      }),
    ).toBeUndefined();
  });

  it('saves inline files using displayName and replaces them with placeholders', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();
    const inlineData = {
      data: Buffer.from('hello artifact').toString('base64'),
      mimeType: 'text/plain',
      displayName: 'notes.txt',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{text: 'Please read this:'}, {inlineData}],
    };

    const updated = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    // Mutate input blob afterwards to prove saved artifact holds a copy.
    inlineData.data = Buffer.from('mutated').toString('base64');

    expect(updated).toEqual({
      role: 'user',
      parts: [
        {text: 'Please read this:'},
        {text: '[Uploaded Artifact: "notes.txt"]'},
      ],
    });

    const loaded = await artifactService?.loadArtifact({filename: 'notes.txt'});
    expect(loaded?.inlineData?.data).toBe(
      Buffer.from('hello artifact').toString('base64'),
    );
  });

  it('generates fallback filenames when displayName is missing and preserves user: prefix', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();
    const userMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            data: createBase64OfByteLength(5),
            mimeType: 'application/octet-stream',
          },
        },
        {
          inlineData: {
            data: createBase64OfByteLength(5),
            mimeType: 'text/plain',
            displayName: 'user:shared.txt',
          },
        },
      ],
    };

    const updated = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(updated?.parts).toEqual([
      {text: '[Uploaded Artifact: "artifact_inv-1_0"]'},
      {text: '[Uploaded Artifact: "user:shared.txt"]'},
    ]);
    expect(
      await artifactService?.loadArtifact({filename: 'artifact_inv-1_0'}),
    ).toBeDefined();
    expect(
      await artifactService?.loadArtifact({filename: 'user:shared.txt'}),
    ).toBeDefined();
  });

  it('treats whitespace-only displayName as absent and falls back to generated filename', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();

    const updated = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: createBase64OfByteLength(4),
              mimeType: 'text/plain',
              displayName: '   ',
            },
          },
        ],
      },
    });

    expect(updated?.parts).toEqual([
      {text: '[Uploaded Artifact: "artifact_inv-1_0"]'},
    ]);
    expect(
      await artifactService?.loadArtifact({filename: 'artifact_inv-1_0'}),
    ).toBeDefined();
    expect(
      await artifactService?.loadArtifact({filename: '   '}),
    ).toBeUndefined();
  });

  it.each([
    {label: 'empty user-scoped name', displayName: 'user:'},
    {label: 'whitespace-only user-scoped name', displayName: 'user:   '},
    {label: 'NUL control byte', displayName: 'bad\x00name.txt'},
    {label: 'carriage return', displayName: 'bad\rname.txt'},
    {label: 'newline', displayName: 'bad\nname.txt'},
    {label: 'user-scoped control character', displayName: 'user:bad\nname.txt'},
    {label: 'backslash', displayName: 'dir\\file.txt'},
    {label: 'leading slash', displayName: '/etc/passwd'},
    {label: 'user-scoped leading slash', displayName: 'user:/secret.txt'},
    {label: 'trailing slash', displayName: 'dir/'},
    {label: 'empty path segment', displayName: 'a//b.txt'},
    {label: 'whitespace path segment', displayName: 'a/   /b.txt'},
    {label: 'current-directory segment', displayName: '.'},
    {label: 'parent-directory segment', displayName: '..'},
    {label: 'nested traversal segment', displayName: 'a/../b.txt'},
    {label: 'user-scoped traversal segment', displayName: 'user:../secret.txt'},
    {label: 'reserved metadata.json', displayName: 'metadata.json'},
    {
      label: 'case-insensitive reserved METADATA.JSON',
      displayName: 'METADATA.JSON',
    },
    {
      label: 'user-scoped reserved metadata.json',
      displayName: 'user:Metadata.Json',
    },
    {
      label: 'nested reserved metadata.json',
      displayName: 'nested/metadata.json',
    },
  ])(
    'rejects unsafe displayName ($label) with an upload error without saving',
    async ({displayName}) => {
      const plugin = new SaveFilesAsArtifactsPlugin();
      const {invocationContext, artifactService} =
        await createTestInvocationContext();
      if (!artifactService) {
        throw new Error('Expected artifactService in test setup.');
      }
      const saveSpy = vi.spyOn(artifactService, 'saveArtifact');
      const pendingKey = tempInternalStateKey(`${plugin.name}_pending_delta`);

      const updated = await plugin.onUserMessageCallback({
        invocationContext,
        userMessage: {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: createBase64OfByteLength(4),
                mimeType: 'text/plain',
                displayName,
              },
            },
          ],
        },
      });

      expect(updated?.parts).toHaveLength(1);
      expect(updated?.parts?.[0]?.text).toMatch(/^\[Upload Error: /);
      expect(updated?.parts?.[0]?.inlineData).toBeUndefined();
      expect(saveSpy).not.toHaveBeenCalled();
      expect(Object.hasOwn(invocationContext.session.state, pendingKey)).toBe(
        false,
      );
    },
  );

  it('allows nested valid displayName paths including user namespace', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();

    const updated = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: createBase64OfByteLength(4),
              mimeType: 'text/plain',
              displayName: 'reports/q1.txt',
            },
          },
          {
            inlineData: {
              data: createBase64OfByteLength(4),
              mimeType: 'text/plain',
              displayName: 'user:reports/q2.txt',
            },
          },
        ],
      },
    });

    expect(updated?.parts).toEqual([
      {text: '[Uploaded Artifact: "reports/q1.txt"]'},
      {text: '[Uploaded Artifact: "user:reports/q2.txt"]'},
    ]);
    expect(
      await artifactService?.loadArtifact({filename: 'reports/q1.txt'}),
    ).toBeDefined();
    expect(
      await artifactService?.loadArtifact({filename: 'user:reports/q2.txt'}),
    ).toBeDefined();
  });

  it('attaches fileData part only when attachFileReference is true and canonicalUri has a supported scheme', async () => {
    const {invocationContext, artifactService} =
      await createTestInvocationContext();
    if (!artifactService) {
      throw new Error('Expected artifactService in test setup.');
    }

    const versionSpy = vi
      .spyOn(artifactService, 'getArtifactVersion')
      .mockResolvedValue({
        version: 0,
        canonicalUri: 'gs://bucket/path/report.pdf',
        mimeType: 'application/pdf',
      });

    const withRefPlugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: true,
    });
    const message: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            data: createBase64OfByteLength(8),
            mimeType: 'application/pdf',
            displayName: 'report.pdf',
          },
        },
      ],
    };

    const withRefResult = await withRefPlugin.onUserMessageCallback({
      invocationContext,
      userMessage: message,
    });
    expect(withRefResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "report.pdf"]'},
      {
        fileData: {
          fileUri: 'gs://bucket/path/report.pdf',
          mimeType: 'application/pdf',
          displayName: 'report.pdf',
        },
      },
    ]);

    // Unsupported URI scheme should not produce a fileData part.
    versionSpy.mockResolvedValueOnce({
      version: 1,
      canonicalUri: 'file:///local/path/report.pdf',
      mimeType: 'application/pdf',
    });
    const unsupportedUriResult = await withRefPlugin.onUserMessageCallback({
      invocationContext,
      userMessage: message,
    });
    expect(unsupportedUriResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "report.pdf"]'},
    ]);

    // attachFileReference: false skips resolving canonicalUri.
    const withoutRefPlugin = new SaveFilesAsArtifactsPlugin({
      name: 'noRefPlugin',
      attachFileReference: false,
    });
    const withoutRefResult = await withoutRefPlugin.onUserMessageCallback({
      invocationContext,
      userMessage: message,
    });
    expect(withoutRefResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "report.pdf"]'},
    ]);
  });

  it('warns and omits fileData when getArtifactVersion throws', async () => {
    const warnings: string[] = [];
    setLogger({
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnings.push(args.map((a) => String(a)).join(' '));
      },
      error: () => {},
    });
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();
    if (!artifactService) {
      throw new Error('Expected artifactService in test setup.');
    }
    vi.spyOn(artifactService, 'getArtifactVersion').mockRejectedValue(
      new Error('version lookup failed'),
    );

    const updated = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: createBase64OfByteLength(4),
              mimeType: 'text/plain',
              displayName: 'file.txt',
            },
          },
        ],
      },
    });

    expect(updated?.parts).toEqual([{text: '[Uploaded Artifact: "file.txt"]'}]);
    expect(
      warnings.some((line) =>
        line.includes('Failed to resolve artifact version'),
      ),
    ).toBe(true);
  });

  it('enforces the 20MB limit using decoded base64 byte length', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();
    if (!artifactService) {
      throw new Error('Expected artifactService in test setup.');
    }
    const saveSpy = vi.spyOn(artifactService, 'saveArtifact');

    // Exact 20 MB decoded payload (27,962,028 base64 chars) should be allowed.
    const exactLimitPart: Part = {
      inlineData: {
        data: createBase64OfByteLength(20 * 1024 * 1024),
        mimeType: 'application/octet-stream',
        displayName: 'twenty-mb.bin',
      },
    };
    const allowedResult = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {role: 'user', parts: [exactLimitPart]},
    });
    expect(allowedResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "twenty-mb.bin"]'},
    ]);
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // 20 MB + 1 byte decoded should be rejected without saving.
    const oversizedPart: Part = {
      inlineData: {
        data: createBase64OfByteLength(20 * 1024 * 1024 + 1),
        mimeType: 'application/octet-stream',
        displayName: 'too-big.bin',
      },
    };
    const rejectedResult = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {role: 'user', parts: [oversizedPart]},
    });
    expect(rejectedResult?.parts).toHaveLength(1);
    expect(rejectedResult?.parts?.[0]?.text).toMatch(
      /\[Upload Error: File too-big\.bin .* exceeds the maximum supported size of 20MB/,
    );
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Whitespace- or padding-stuffed string exceeding encoded-length ceiling
    // must be rejected before copying or saving.
    const stuffedPart: Part = {
      inlineData: {
        data: ' '.repeat(28_000_000) + 'AAAA',
        mimeType: 'application/octet-stream',
        displayName: 'stuffed.bin',
      },
    };
    const stuffedResult = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {role: 'user', parts: [stuffedPart]},
    });
    expect(stuffedResult?.parts).toHaveLength(1);
    expect(stuffedResult?.parts?.[0]?.text).toMatch(
      /\[Upload Error: File stuffed\.bin encoded payload .* exceeds the maximum supported size of 20MB/,
    );
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps the original inline part when saveArtifact throws for that part', async () => {
    const errors: string[] = [];
    setLogger({
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(' '));
      },
    });
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext, artifactService} =
      await createTestInvocationContext();
    if (!artifactService) {
      throw new Error('Expected artifactService in test setup.');
    }
    vi.spyOn(artifactService, 'saveArtifact')
      .mockRejectedValueOnce(new Error('storage offline'))
      .mockResolvedValueOnce(0);

    const failedPart: Part = {
      inlineData: {
        data: createBase64OfByteLength(4),
        mimeType: 'text/plain',
        displayName: 'broken.txt',
      },
    };
    const okPart: Part = {
      inlineData: {
        data: createBase64OfByteLength(4),
        mimeType: 'text/plain',
        displayName: 'good.txt',
      },
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: {role: 'user', parts: [failedPart, okPart]},
    });

    expect(result?.parts).toEqual([
      failedPart,
      {text: '[Uploaded Artifact: "good.txt"]'},
    ]);
    expect(errors.some((line) => line.includes('storage offline'))).toBe(true);
  });

  it('flushes artifactDelta through InMemoryRunner on agent start and avoids re-emitting on later agents', async () => {
    const llm = new CapturingLlm();
    const agent = new LlmAgent({
      name: 'uploadHandler',
      model: llm,
    });
    const plugin = new SaveFilesAsArtifactsPlugin();
    const runner = new InMemoryRunner({
      agent,
      appName: 'saveFilesRunnerApp',
      plugins: [plugin],
    });
    const session = await runner.sessionService.createSession({
      appName: 'saveFilesRunnerApp',
      userId: 'user-1',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {text: 'Summarize this upload.'},
          {
            inlineData: {
              data: Buffer.from('file body').toString('base64'),
              mimeType: 'text/plain',
              displayName: 'summary.txt',
            },
          },
        ],
      },
    })) {
      events.push(event);
    }

    // Callback artifactDelta event emitted before model response event.
    expect(events[0]?.actions?.artifactDelta).toEqual({'summary.txt': 0});
    expect(llm.requests[0]?.contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'Summarize this upload.'},
          {text: '[Uploaded Artifact: "summary.txt"]'},
        ],
      },
    ]);

    // Second turn with plain text does not re-emit prior artifact deltas.
    const secondTurnEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'follow up'}]},
    })) {
      secondTurnEvents.push(event);
    }
    expect(
      secondTurnEvents.every(
        (ev) => Object.keys(ev.actions?.artifactDelta ?? {}).length === 0,
      ),
    ).toBe(true);
  });

  it('warns and clears internal state key when beforeAgentCallback sees malformed pending delta', async () => {
    const warnings: string[] = [];
    setLogger({
      setLogLevel: () => {},
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        warnings.push(args.map((a) => String(a)).join(' '));
      },
      error: () => {},
    });
    const plugin = new SaveFilesAsArtifactsPlugin();
    const {invocationContext} = await createTestInvocationContext();
    const pendingKey = tempInternalStateKey(`${plugin.name}_pending_delta`);
    invocationContext.session.state[pendingKey] = 'corrupt-value';
    const callbackContext = new Context({invocationContext});

    const agent = invocationContext.agent;
    if (!agent) {
      throw new Error('Expected agent on invocationContext.');
    }

    await plugin.beforeAgentCallback({agent, callbackContext});

    expect(
      warnings.some((line) => line.includes('Incompatible pending delta type')),
    ).toBe(true);
    expect(callbackContext.actions.artifactDelta).toEqual({});
    expect(callbackContext.state.get(pendingKey)).toEqual({});

    // Non-plain object with zero enumerable own keys (e.g. Date) is also rejected and cleared.
    warnings.length = 0;
    invocationContext.session.state[pendingKey] = new Date();
    const dateCallbackContext = new Context({invocationContext});
    await plugin.beforeAgentCallback({
      agent,
      callbackContext: dateCallbackContext,
    });

    expect(
      warnings.some((line) => line.includes('Incompatible pending delta type')),
    ).toBe(true);
    expect(dateCallbackContext.actions.artifactDelta).toEqual({});
    expect(dateCallbackContext.state.get(pendingKey)).toEqual({});
  });

  it('clears pendingDeltaKey in afterRunCallback when beforeRunCallback short-circuits on a reused session', async () => {
    const llm = new CapturingLlm();
    const agent = new LlmAgent({
      name: 'shortCircuitHandler',
      model: llm,
    });
    const savePlugin = new SaveFilesAsArtifactsPlugin();
    const pendingKey = tempInternalStateKey(`${savePlugin.name}_pending_delta`);
    let shortCircuit = true;
    class ShortCircuitBeforeRunPlugin extends BasePlugin {
      override async beforeRunCallback(): Promise<Content | undefined> {
        if (shortCircuit) {
          return {role: 'model', parts: [{text: 'stopped early'}]};
        }
        return undefined;
      }
    }

    const baseSessionService = new InMemorySessionService();
    const sharedSession = await baseSessionService.createSession({
      appName: 'reusedSessionApp',
      userId: 'user-1',
    });
    vi.spyOn(baseSessionService, 'getSession').mockResolvedValue(sharedSession);

    const runner = new Runner({
      agent,
      appName: 'reusedSessionApp',
      sessionService: baseSessionService,
      artifactService: new InMemoryArtifactService(),
      plugins: [new ShortCircuitBeforeRunPlugin('shortCircuit'), savePlugin],
    });

    const firstTurnEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: sharedSession.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: Buffer.from('stale upload').toString('base64'),
              mimeType: 'text/plain',
              displayName: 'stale.txt',
            },
          },
        ],
      },
    })) {
      firstTurnEvents.push(event);
    }

    expect(firstTurnEvents).toHaveLength(1);
    expect(firstTurnEvents[0]?.content?.parts?.[0]?.text).toBe('stopped early');
    expect(Object.hasOwn(sharedSession.state, pendingKey)).toBe(false);

    shortCircuit = false;
    const secondTurnEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: sharedSession.id,
      newMessage: {role: 'user', parts: [{text: 'follow up'}]},
    })) {
      secondTurnEvents.push(event);
    }

    expect(
      secondTurnEvents.every(
        (ev) => Object.keys(ev.actions?.artifactDelta ?? {}).length === 0,
      ),
    ).toBe(true);
  });

  it('clears pendingDeltaKey in afterRunCallback when an earlier plugin skips beforeAgentCallback', async () => {
    const llm = new CapturingLlm();
    const agent = new LlmAgent({
      name: 'agentCallbackSkipHandler',
      model: llm,
    });
    const savePlugin = new SaveFilesAsArtifactsPlugin();
    const pendingKey = tempInternalStateKey(`${savePlugin.name}_pending_delta`);
    let skipAgent = true;
    class SkipBeforeAgentPlugin extends BasePlugin {
      override async beforeAgentCallback(): Promise<Content | undefined> {
        if (skipAgent) {
          return {role: 'model', parts: [{text: 'agent skipped'}]};
        }
        return undefined;
      }
    }

    const baseSessionService = new InMemorySessionService();
    const sharedSession = await baseSessionService.createSession({
      appName: 'skipAgentSessionApp',
      userId: 'user-1',
    });
    vi.spyOn(baseSessionService, 'getSession').mockResolvedValue(sharedSession);

    const runner = new Runner({
      agent,
      appName: 'skipAgentSessionApp',
      sessionService: baseSessionService,
      artifactService: new InMemoryArtifactService(),
      plugins: [new SkipBeforeAgentPlugin('skipBeforeAgent'), savePlugin],
    });

    for await (const _ of runner.runAsync({
      userId: 'user-1',
      sessionId: sharedSession.id,
      newMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: Buffer.from('skipped upload').toString('base64'),
              mimeType: 'text/plain',
              displayName: 'skipped.txt',
            },
          },
        ],
      },
    })) {
      // Consume turn events.
    }

    expect(Object.hasOwn(sharedSession.state, pendingKey)).toBe(false);

    skipAgent = false;
    const secondTurnEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: sharedSession.id,
      newMessage: {role: 'user', parts: [{text: 'follow up'}]},
    })) {
      secondTurnEvents.push(event);
    }

    expect(
      secondTurnEvents.every(
        (ev) => Object.keys(ev.actions?.artifactDelta ?? {}).length === 0,
      ),
    ).toBe(true);
  });

  it('clears pendingDeltaKey in onRunErrorCallback when the run fails before beforeAgentCallback', async () => {
    const llm = new CapturingLlm();
    const agent = new LlmAgent({
      name: 'errorRunHandler',
      model: llm,
    });
    const savePlugin = new SaveFilesAsArtifactsPlugin();
    const pendingKey = tempInternalStateKey(`${savePlugin.name}_pending_delta`);
    let shouldThrow = true;
    class FailingBeforeRunPlugin extends BasePlugin {
      override async beforeRunCallback(): Promise<Content | undefined> {
        if (shouldThrow) {
          throw new Error('run setup failed');
        }
        return undefined;
      }
    }

    const baseSessionService = new InMemorySessionService();
    const sharedSession = await baseSessionService.createSession({
      appName: 'errorSessionApp',
      userId: 'user-1',
    });
    vi.spyOn(baseSessionService, 'getSession').mockResolvedValue(sharedSession);

    const runner = new Runner({
      agent,
      appName: 'errorSessionApp',
      sessionService: baseSessionService,
      artifactService: new InMemoryArtifactService(),
      plugins: [new FailingBeforeRunPlugin('failingBeforeRun'), savePlugin],
    });

    const consumeFailingRun = async () => {
      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: sharedSession.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: Buffer.from('failed run upload').toString('base64'),
                mimeType: 'text/plain',
                displayName: 'failed.txt',
              },
            },
          ],
        },
      })) {
        // Consume until error.
      }
    };

    await expect(consumeFailingRun()).rejects.toThrow(/run setup failed/);
    expect(Object.hasOwn(sharedSession.state, pendingKey)).toBe(false);

    shouldThrow = false;
    const secondTurnEvents: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: sharedSession.id,
      newMessage: {role: 'user', parts: [{text: 'follow up'}]},
    })) {
      secondTurnEvents.push(event);
    }

    expect(
      secondTurnEvents.every(
        (ev) => Object.keys(ev.actions?.artifactDelta ?? {}).length === 0,
      ),
    ).toBe(true);
  });
});
