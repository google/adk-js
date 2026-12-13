/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  Context,
  type Event,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PluginManager,
  SaveFilesAsArtifactsPlugin,
  type SessionArtifactService,
  createEvent,
  createSession,
  isSessionArtifactService,
} from '@google/adk';
import type {Content, Part} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';
import {base64Encode} from '../../src/utils/env_aware_utils.js';
import {logger} from '../../src/utils/logger.js';

function createMockArtifactService(
  overrides: Partial<SessionArtifactService> = {},
): SessionArtifactService {
  return {
    saveArtifact: vi.fn(async () => 0),
    loadArtifact: vi.fn(async () => undefined),
    listArtifactKeys: vi.fn(async () => []),
    deleteArtifact: vi.fn(async () => undefined),
    listVersions: vi.fn(async () => [0]),
    listArtifactVersions: vi.fn(async () => []),
    getArtifactVersion: vi.fn(async ({filename, version}) => ({
      version: version ?? 0,
      canonicalUri: `gs://mock-bucket/${filename}/versions/${version ?? 0}`,
      mimeType: 'application/pdf',
      createTime: Date.now(),
      customMetadata: {},
    })),
    ...overrides,
  };
}

function createTestContext(options?: {
  artifactService?: SessionArtifactService;
  invocationId?: string;
  state?: Record<string, unknown>;
}): InvocationContext {
  const session = createSession({
    id: 'sess-artifacts',
    appName: 'artifacts-app',
    userId: 'user-1',
    state: options?.state ?? {},
  });
  return new InvocationContext({
    invocationId: options?.invocationId ?? 'inv-artifacts-1',
    session,
    artifactService: options?.artifactService,
    pluginManager: new PluginManager(),
  });
}

class StubAgent extends BaseAgent {
  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'done'}]},
    });
  }

  protected override async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    yield* [];
  }
}

class StaticReplyLlm extends BaseLlm {
  readonly capturedRequests: LlmRequest[] = [];

  constructor() {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.capturedRequests.push(structuredClone(llmRequest));
    yield {
      content: {role: 'model', parts: [{text: 'Acknowledged upload.'}]},
    };
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection not used in this test.');
  }
}

describe('SaveFilesAsArtifactsPlugin', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the default plugin name and supports a custom name', () => {
    expect(new SaveFilesAsArtifactsPlugin().name).toBe(
      'save_files_as_artifacts_plugin',
    );
    expect(
      new SaveFilesAsArtifactsPlugin({name: 'customUploadPlugin'}).name,
    ).toBe('customUploadPlugin');
  });

  it('saves inlineData with displayName and attaches a model-accessible fileData reference', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const artifactService = createMockArtifactService();
    const ctx = createTestContext({artifactService});

    const originalPart: Part = {
      inlineData: {
        displayName: 'report.pdf',
        data: base64Encode('test data'),
        mimeType: 'application/pdf',
      },
    };
    const userMessage: Content = {role: 'user', parts: [originalPart]};

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage,
    });

    expect(artifactService.saveArtifact).toHaveBeenCalledOnce();
    const saveCall = vi.mocked(artifactService.saveArtifact).mock.calls[0]?.[0];
    expect(saveCall?.filename).toBe('report.pdf');
    expect(saveCall?.artifact).toEqual(originalPart);
    expect(saveCall?.artifact).not.toBe(originalPart);
    expect(saveCall?.artifact.inlineData).not.toBe(originalPart.inlineData);

    expect(result?.parts).toEqual([
      {text: '[Uploaded Artifact: "report.pdf"]'},
      {
        fileData: {
          fileUri: 'gs://mock-bucket/report.pdf/versions/0',
          mimeType: 'application/pdf',
          displayName: 'report.pdf',
        },
      },
    ]);
    // Input userMessage must not be mutated in place.
    expect(userMessage.parts).toEqual([originalPart]);
  });

  it('omits fileData reference when attachFileReference is false', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });
    const artifactService = createMockArtifactService();
    const ctx = createTestContext({artifactService});

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'report.pdf',
              data: base64Encode('test data'),
              mimeType: 'application/pdf',
            },
          },
        ],
      },
    });

    expect(artifactService.getArtifactVersion).not.toHaveBeenCalled();
    expect(result?.parts).toEqual([
      {text: '[Uploaded Artifact: "report.pdf"]'},
    ]);
  });

  it('generates a filename when displayName is missing or whitespace-only', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });
    const artifactService = createMockArtifactService();
    const ctx = createTestContext({
      artifactService,
      invocationId: 'inv-gen-123',
    });

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: base64Encode('first'),
              mimeType: 'application/pdf',
            },
          },
          {
            inlineData: {
              displayName: '   \t  ',
              data: base64Encode('second'),
              mimeType: 'text/plain',
            },
          },
        ],
      },
    });

    expect(artifactService.saveArtifact).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(artifactService.saveArtifact).mock.calls[0]?.[0].filename,
    ).toBe('artifact_inv-gen-123_0');
    expect(
      vi.mocked(artifactService.saveArtifact).mock.calls[1]?.[0].filename,
    ).toBe('artifact_inv-gen-123_1');
    expect(result?.parts).toEqual([
      {text: '[Uploaded Artifact: "artifact_inv-gen-123_0"]'},
      {text: '[Uploaded Artifact: "artifact_inv-gen-123_1"]'},
    ]);
  });

  it('handles multiple files interleaved with text parts', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const artifactService = createMockArtifactService({
      getArtifactVersion: vi.fn(async ({filename, version}) => ({
        version: version ?? 0,
        canonicalUri: `https://storage.example.com/${filename}`,
        mimeType: 'application/octet-stream',
        createTime: Date.now(),
        customMetadata: {},
      })),
    });
    const ctx = createTestContext({artifactService});

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'file1.txt',
              data: base64Encode('file1 content'),
              mimeType: 'text/plain',
            },
          },
          {text: 'Some text between files'},
          {
            inlineData: {
              displayName: 'file2.jpg',
              data: base64Encode('file2 content'),
              mimeType: 'image/jpeg',
            },
          },
        ],
      },
    });

    expect(artifactService.saveArtifact).toHaveBeenCalledTimes(2);
    expect(result?.parts).toEqual([
      {text: '[Uploaded Artifact: "file1.txt"]'},
      {
        fileData: {
          fileUri: 'https://storage.example.com/file1.txt',
          mimeType: 'text/plain',
          displayName: 'file1.txt',
        },
      },
      {text: 'Some text between files'},
      {text: '[Uploaded Artifact: "file2.jpg"]'},
      {
        fileData: {
          fileUri: 'https://storage.example.com/file2.jpg',
          mimeType: 'image/jpeg',
          displayName: 'file2.jpg',
        },
      },
    ]);
  });

  it('formats placeholder text with spaces and allows user: and nested relative paths', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });
    const artifactService = createMockArtifactService();
    const ctx = createTestContext({artifactService});

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'test file with spaces.docx',
              data: base64Encode('doc'),
              mimeType:
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            },
          },
          {
            inlineData: {
              displayName: 'user:docs/summary.txt',
              data: base64Encode('summary'),
              mimeType: 'text/plain',
            },
          },
        ],
      },
    });

    expect(result?.parts).toEqual([
      {text: '[Uploaded Artifact: "test file with spaces.docx"]'},
      {text: '[Uploaded Artifact: "user:docs/summary.txt"]'},
    ]);
  });

  it('returns undefined and warns when artifactService is not set', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const plugin = new SaveFilesAsArtifactsPlugin();
    const ctx = createTestContext({artifactService: undefined});

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'report.pdf',
              data: base64Encode('data'),
              mimeType: 'application/pdf',
            },
          },
        ],
      },
    });

    expect(result).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('returns undefined when userMessage has no parts or no inlineData parts', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const artifactService = createMockArtifactService();
    const ctx = createTestContext({artifactService});

    const emptyResult = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {role: 'user', parts: []},
    });
    expect(emptyResult).toBeUndefined();

    const textOnlyResult = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [{text: 'Hello world'}, {text: 'No files here'}],
      },
    });
    expect(textOnlyResult).toBeUndefined();
    expect(artifactService.saveArtifact).not.toHaveBeenCalled();
  });

  it('omits fileData for non-accessible URIs or when getArtifactVersion throws', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const plugin = new SaveFilesAsArtifactsPlugin();

    const fileUriService = createMockArtifactService({
      getArtifactVersion: vi.fn(async () => ({
        version: 0,
        canonicalUri: 'file:///tmp/local.pdf',
        mimeType: 'application/pdf',
        createTime: Date.now(),
        customMetadata: {},
      })),
    });
    const fileUriResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService: fileUriService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'local.pdf',
              data: base64Encode('abc'),
              mimeType: 'application/pdf',
            },
          },
        ],
      },
    });
    expect(fileUriResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "local.pdf"]'},
    ]);

    const throwingVersionService = createMockArtifactService({
      getArtifactVersion: vi.fn(async () => {
        throw new Error('Metadata lookup failed');
      }),
    });
    const throwingResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({
        artifactService: throwingVersionService,
      }),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'fallback.pdf',
              data: base64Encode('abc'),
              mimeType: 'application/pdf',
            },
          },
        ],
      },
    });
    expect(throwingResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "fallback.pdf"]'},
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Metadata lookup failed'),
    );
  });

  it('keeps the original part on unexpected saveArtifact failure and handles mixed success and failure', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const plugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });

    const failingService = createMockArtifactService({
      saveArtifact: vi.fn(async () => {
        throw new Error('Storage error');
      }),
    });
    const failOnlyResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService: failingService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'broken.pdf',
              data: base64Encode('data'),
              mimeType: 'application/pdf',
            },
          },
        ],
      },
    });
    expect(failOnlyResult).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Storage error'),
    );

    let callIndex = 0;
    const mixedService = createMockArtifactService({
      saveArtifact: vi.fn(async () => {
        callIndex += 1;
        if (callIndex === 2) {
          throw new Error('Second file failed');
        }
        return 0;
      }),
    });
    const failingPart: Part = {
      inlineData: {
        displayName: 'failure.pdf',
        data: base64Encode('failure data'),
        mimeType: 'application/pdf',
      },
    };
    const mixedResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService: mixedService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'success.pdf',
              data: base64Encode('success data'),
              mimeType: 'application/pdf',
            },
          },
          failingPart,
        ],
      },
    });

    expect(mixedResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "success.pdf"]'},
      failingPart,
    ]);
  });

  it.each([
    'user:',
    'user:   ',
    ' ../secret.txt',
    'user: ../secret.txt',
    ' /etc/passwd',
    ' metadata.json',
    ' .',
    'report.pdf ',
    'bad\x00name.txt',
    'bad\nname.txt',
    'folder\\file.txt',
    '/leading-slash.txt',
    'trailing-slash/',
    'user:/leading.txt',
    'a//b.txt',
    'sub/   /file.txt',
    '.',
    '..',
    'nested/../secret.txt',
    'sub/ . /file.txt',
    'sub/ .. /secret.txt',
    'metadata.json',
    'METADATA.JSON',
    'METADATA.JSON ',
    'sub/ metadata.json',
    'sub/metadata.json..',
    'C:foo.txt',
    'C:/Windows/win.ini',
    'user:C:/foo.txt',
  ])('rejects unsafe displayName %j with an upload error', async (badName) => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const plugin = new SaveFilesAsArtifactsPlugin();
    const artifactService = createMockArtifactService();
    const ctx = createTestContext({artifactService});

    const result = await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: badName,
              data: base64Encode('payload'),
              mimeType: 'text/plain',
            },
          },
        ],
      },
    });

    expect(artifactService.saveArtifact).not.toHaveBeenCalled();
    expect(result?.parts).toHaveLength(1);
    expect(result?.parts?.[0]?.text).toMatch(/^\[Upload Error:/);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('enforces the 20 MB decoded size boundary and the raw encoded-length ceiling', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const plugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });
    const artifactService = createMockArtifactService();

    // Exactly 20 MB: 20,971,520 bytes = 6,990,506 * 3 + 2 -> 27,962,027 base64 digits + '='.
    const exactLimitBytes = 20 * 1024 * 1024;
    const exactLimitBase64 = 'A'.repeat(27_962_027) + '=';
    const exactResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'exact20mb.bin',
              data: exactLimitBase64,
              mimeType: 'application/octet-stream',
            },
          },
        ],
      },
    });
    expect(artifactService.saveArtifact).toHaveBeenCalledOnce();
    expect(exactResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "exact20mb.bin"]'},
    ]);

    // 20 MB + 1 byte (27,962,028 base64 digits, under raw ceiling): rejected.
    vi.mocked(artifactService.saveArtifact).mockClear();
    const justOverBase64 = 'A'.repeat(27_962_028);
    const justOverResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'overByOne.bin',
              data: justOverBase64,
              mimeType: 'application/octet-stream',
            },
          },
        ],
      },
    });
    expect(artifactService.saveArtifact).not.toHaveBeenCalled();
    expect(justOverResult?.parts?.[0]?.text).toContain('[Upload Error:');
    expect(justOverResult?.parts?.[0]?.text).toContain('overByOne.bin');
    expect(justOverResult?.parts?.[0]?.text).toContain(
      'exceeds the maximum supported size of 20MB',
    );

    // MIME-wrapped (76-char CRLF) 19.5 MB payload (~27.98M raw chars) fits under the 5% slack ceiling.
    vi.mocked(artifactService.saveArtifact).mockClear();
    const mimeLine = 'A'.repeat(76) + '\r\n';
    const mimeWrapped19_5Mb = mimeLine.repeat(358_723);
    const mimeResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'wrapped19_5mb.bin',
              data: mimeWrapped19_5Mb,
              mimeType: 'application/octet-stream',
            },
          },
        ],
      },
    });
    expect(artifactService.saveArtifact).toHaveBeenCalledOnce();
    expect(mimeResult?.parts).toEqual([
      {text: '[Uploaded Artifact: "wrapped19_5mb.bin"]'},
    ]);

    // Padded whitespace exceeding raw encoded ceiling even with small decoded size: rejected.
    vi.mocked(artifactService.saveArtifact).mockClear();
    const rawCeiling = Math.ceil(((exactLimitBytes * 4) / 3) * 1.05);
    const paddedPayload = ' '.repeat(rawCeiling + 1);
    const rawCeilingResult = await plugin.onUserMessageCallback({
      invocationContext: createTestContext({artifactService}),
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'padded.bin',
              data: paddedPayload,
              mimeType: 'application/octet-stream',
            },
          },
        ],
      },
    });
    expect(artifactService.saveArtifact).not.toHaveBeenCalled();
    expect(rawCeilingResult?.parts?.[0]?.text).toContain('[Upload Error:');
    expect(rawCeilingResult?.parts?.[0]?.text).toContain('padded.bin');
    expect(rawCeilingResult?.parts?.[0]?.text).toContain(
      'encoded payload length',
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('stages pending deltas scoped to invocationId, flushes in beforeAgentCallback, and ignores stale or malformed entries without emitting empty metadata events', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const plugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });
    const pendingKey = tempInternalStateKey(`${plugin.name}_pending_delta`);
    const artifactService = createMockArtifactService({
      saveArtifact: vi.fn(async () => 2),
    });

    const ctx = createTestContext({
      artifactService,
      invocationId: 'inv-stage-1',
    });
    await plugin.onUserMessageCallback({
      invocationContext: ctx,
      userMessage: {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'doc.pdf',
              data: base64Encode('content'),
              mimeType: 'application/pdf',
            },
          },
        ],
      },
    });
    expect(ctx.session.state[pendingKey]).toEqual({
      invocationId: 'inv-stage-1',
      delta: {'doc.pdf': 2},
    });

    // Matching invocationId flushes into actions.artifactDelta and clears state.
    const agent = new StubAgent({name: 'stubAgent'});
    const callbackContext = new Context({invocationContext: ctx});
    await plugin.beforeAgentCallback({agent, callbackContext});
    expect(callbackContext.actions.artifactDelta).toEqual({'doc.pdf': 2});
    expect(Object.hasOwn(ctx.session.state, pendingKey)).toBe(false);
    expect(callbackContext.state.hasDelta()).toBe(false);

    // Mismatched invocationId is cleared without writing artifactDelta or stateDelta.
    ctx.session.state[pendingKey] = {
      invocationId: 'inv-stale-old',
      delta: {'stale.pdf': 9},
    };
    const staleCallbackCtx = new Context({invocationContext: ctx});
    await plugin.beforeAgentCallback({
      agent,
      callbackContext: staleCallbackCtx,
    });
    expect(staleCallbackCtx.actions.artifactDelta).toEqual({});
    expect(staleCallbackCtx.state.hasDelta()).toBe(false);
    expect(Object.hasOwn(ctx.session.state, pendingKey)).toBe(false);

    // Malformed entry logs a warning and clears without writing artifactDelta or stateDelta.
    ctx.session.state[pendingKey] = 'corrupted-value';
    const malformedCallbackCtx = new Context({invocationContext: ctx});
    await plugin.beforeAgentCallback({
      agent,
      callbackContext: malformedCallbackCtx,
    });
    expect(malformedCallbackCtx.actions.artifactDelta).toEqual({});
    expect(malformedCallbackCtx.state.hasDelta()).toBe(false);
    expect(Object.hasOwn(ctx.session.state, pendingKey)).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('malformed pending artifact delta'),
    );
  });

  it('cleans up un-flushed pending deltas in afterRunCallback and onRunErrorCallback', async () => {
    const plugin = new SaveFilesAsArtifactsPlugin();
    const pendingKey = tempInternalStateKey(`${plugin.name}_pending_delta`);

    const afterRunCtx = createTestContext({
      state: {
        [pendingKey]: {invocationId: 'inv-1', delta: {'a.txt': 0}},
      },
    });
    await plugin.afterRunCallback({invocationContext: afterRunCtx});
    expect(Object.hasOwn(afterRunCtx.session.state, pendingKey)).toBe(false);

    const onErrorCtx = createTestContext({
      state: {
        [pendingKey]: {invocationId: 'inv-2', delta: {'b.txt': 1}},
      },
    });
    await plugin.onRunErrorCallback({
      invocationContext: onErrorCtx,
      error: new Error('run failed'),
    });
    expect(Object.hasOwn(onErrorCtx.session.state, pendingKey)).toBe(false);
  });

  it('saves uploaded files and emits actions.artifactDelta end-to-end through InMemoryRunner', async () => {
    const llm = new StaticReplyLlm();
    const agent = new LlmAgent({
      name: 'uploadAgent',
      model: llm,
      instruction: 'Acknowledge uploaded files.',
    });
    const plugin = new SaveFilesAsArtifactsPlugin();
    const runner = new InMemoryRunner({
      appName: 'upload-e2e-app',
      agent,
      plugins: [plugin],
    });
    const session = await runner.sessionService.createSession({
      appName: 'upload-e2e-app',
      userId: 'user-1',
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {
        role: 'user',
        parts: [
          {text: 'Please review this file:'},
          {
            inlineData: {
              displayName: 'notes.txt',
              data: base64Encode('hello artifact'),
              mimeType: 'text/plain',
            },
          },
        ],
      },
    })) {
      events.push(event);
    }

    // Artifact was saved to the runner's artifact service.
    const artifactService = runner.artifactService;
    expect(artifactService).toBeDefined();
    if (artifactService && !isSessionArtifactService(artifactService)) {
      const saved = await artifactService.loadArtifact({
        appName: 'upload-e2e-app',
        userId: 'user-1',
        sessionId: session.id,
        filename: 'notes.txt',
      });
      expect(saved?.inlineData?.data).toBe(base64Encode('hello artifact'));
    }

    // Model saw the placeholder text instead of raw inlineData.
    const sentUserParts =
      llm.capturedRequests[0]?.contents.flatMap((c) => c.parts ?? []) ?? [];
    expect(
      sentUserParts.some((p) => p.text === '[Uploaded Artifact: "notes.txt"]'),
    ).toBe(true);
    expect(sentUserParts.some((p) => p.inlineData !== undefined)).toBe(false);

    // BaseAgent.handleBeforeAgentCallback emitted an event carrying artifactDelta.
    const artifactDeltaEvents = events.filter(
      (e) => Object.keys(e.actions.artifactDelta).length > 0,
    );
    expect(artifactDeltaEvents).toHaveLength(1);
    expect(artifactDeltaEvents[0]?.actions.artifactDelta).toEqual({
      'notes.txt': 0,
    });

    // Staged temp key was cleared from session state.
    const persisted = await runner.sessionService.getSession({
      appName: 'upload-e2e-app',
      userId: 'user-1',
      sessionId: session.id,
    });
    const pendingKey = tempInternalStateKey(`${plugin.name}_pending_delta`);
    expect(persisted && Object.hasOwn(persisted.state, pendingKey)).toBe(false);
  });
});
