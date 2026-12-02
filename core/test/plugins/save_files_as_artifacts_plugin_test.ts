/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content, Part} from '@google/genai';
import {beforeEach, describe, expect, it, type MockInstance, vi} from 'vitest';
import {BaseAgent} from '../../src/agents/base_agent.js';
import {Context} from '../../src/agents/context.js';
import {InvocationContext} from '../../src/agents/invocation_context.js';
import {LlmAgent} from '../../src/agents/llm_agent.js';
import {createRunConfig} from '../../src/agents/run_config.js';
import {ArtifactVersion} from '../../src/artifacts/base_artifact_service.js';
import {InMemoryArtifactService} from '../../src/artifacts/in_memory_artifact_service.js';
import {ScopedArtifactService} from '../../src/artifacts/scoped_artifact_service.js';
import {createEvent, type Event} from '../../src/events/event.js';
import {createEventActions} from '../../src/events/event_actions.js';
import {BasePlugin} from '../../src/plugins/base_plugin.js';
import {PluginManager} from '../../src/plugins/plugin_manager.js';
import {
  SaveFilesAsArtifactsPlugin,
  SaveFilesAsArtifactsPluginOptions,
} from '../../src/plugins/save_files_as_artifacts_plugin.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {createSession, Session} from '../../src/sessions/session.js';
import {logger} from '../../src/utils/logger.js';

class StubAgent extends BaseAgent {
  constructor(name = 'test_agent') {
    super({name});
  }

  protected override async *runAsyncImpl(): AsyncGenerator<Event, void, void> {
    yield* [];
  }

  protected override async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    yield* [];
  }
}

describe('SaveFilesAsArtifactsPlugin', () => {
  let plugin: SaveFilesAsArtifactsPlugin;
  let artifactService: ScopedArtifactService;
  let saveArtifactSpy: MockInstance<ScopedArtifactService['saveArtifact']>;
  let getArtifactVersionSpy: MockInstance<
    ScopedArtifactService['getArtifactVersion']
  >;
  let session: Session;
  let stubAgent: StubAgent;
  let invocationContext: InvocationContext;

  beforeEach(() => {
    plugin = new SaveFilesAsArtifactsPlugin();
    stubAgent = new StubAgent();

    session = createSession({
      id: 'test_session',
      appName: 'test_app',
      userId: 'test_user',
      state: {},
      events: [],
    });

    artifactService = new ScopedArtifactService(
      new InMemoryArtifactService(),
      'test_app',
      'test_user',
      'test_session',
    );
    saveArtifactSpy = vi.spyOn(artifactService, 'saveArtifact');
    getArtifactVersionSpy = vi
      .spyOn(artifactService, 'getArtifactVersion')
      .mockImplementation(
        async ({
          filename,
          version,
        }: {
          filename: string;
          version?: number;
        }): Promise<ArtifactVersion> => ({
          version: version ?? 0,
          canonicalUri: `gs://mock-bucket/${filename}/versions/${version ?? 0}`,
          mimeType: 'application/pdf',
        }),
      );

    invocationContext = new InvocationContext({
      invocationId: 'test_invocation_123',
      agent: stubAgent,
      session,
      artifactService,
      pluginManager: new PluginManager(),
    });
  });

  it('saves files with a display name', async () => {
    const originalPart: Part = {
      inlineData: {
        displayName: 'test_document.pdf',
        data: 'test data',
        mimeType: 'application/pdf',
      },
    };
    const userMessage: Content = {
      role: 'user',
      parts: [originalPart],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(saveArtifactSpy).toHaveBeenCalledTimes(1);
    expect(saveArtifactSpy).toHaveBeenCalledWith({
      filename: 'test_document.pdf',
      artifact: originalPart,
    });

    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(2);
    expect(result?.parts?.[0]?.text).toBe(
      '[Uploaded Artifact: "test_document.pdf"]',
    );
    expect(result?.parts?.[1]?.fileData).toBeDefined();
    expect(result?.parts?.[1]?.fileData?.fileUri).toBe(
      'gs://mock-bucket/test_document.pdf/versions/0',
    );
    expect(result?.parts?.[1]?.fileData?.displayName).toBe('test_document.pdf');
    expect(result?.parts?.[1]?.fileData?.mimeType).toBe('application/pdf');
  });

  it('does not attach file references when attachFileReference is false', async () => {
    const customPlugin = new SaveFilesAsArtifactsPlugin({
      attachFileReference: false,
    });

    const originalPart: Part = {
      inlineData: {
        displayName: 'test_document.pdf',
        data: 'test data',
        mimeType: 'application/pdf',
      },
    };
    const userMessage: Content = {
      role: 'user',
      parts: [originalPart],
    };

    const result = await customPlugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(saveArtifactSpy).toHaveBeenCalledTimes(1);
    expect(saveArtifactSpy).toHaveBeenCalledWith({
      filename: 'test_document.pdf',
      artifact: originalPart,
    });

    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(1);
    expect(result?.parts?.[0]?.text).toBe(
      '[Uploaded Artifact: "test_document.pdf"]',
    );
  });

  it('saves files without a display name and generates a fallback', async () => {
    const originalPart: Part = {
      inlineData: {
        displayName: undefined,
        data: 'test data',
        mimeType: 'application/pdf',
      },
    };
    const userMessage: Content = {
      role: 'user',
      parts: [originalPart],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    const expectedFilename = 'artifact_test_invocation_123_0';
    expect(saveArtifactSpy).toHaveBeenCalledTimes(1);
    expect(saveArtifactSpy).toHaveBeenCalledWith({
      filename: expectedFilename,
      artifact: originalPart,
    });

    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(2);
    expect(result?.parts?.[0]?.text).toBe(
      `[Uploaded Artifact: "${expectedFilename}"]`,
    );
    expect(result?.parts?.[1]?.fileData).toBeDefined();
    expect(result?.parts?.[1]?.fileData?.fileUri).toBe(
      `gs://mock-bucket/${expectedFilename}/versions/0`,
    );
    expect(result?.parts?.[1]?.fileData?.displayName).toBe(expectedFilename);
  });

  it('handles multiple files in a single message', async () => {
    const inlineData1 = {
      displayName: 'file1.txt',
      data: 'file1 content',
      mimeType: 'text/plain',
    };
    const inlineData2 = {
      displayName: 'file2.jpg',
      data: 'file2 content',
      mimeType: 'image/jpeg',
    };

    getArtifactVersionSpy.mockImplementation(async ({filename, version}) => ({
      version: version ?? 0,
      canonicalUri: `gs://mock-bucket/${filename}/versions/${version ?? 0}`,
      mimeType: filename.endsWith('.txt') ? 'text/plain' : 'image/jpeg',
    }));

    const userMessage: Content = {
      role: 'user',
      parts: [
        {inlineData: inlineData1},
        {text: 'Some text between files'},
        {inlineData: inlineData2},
      ],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(saveArtifactSpy).toHaveBeenCalledTimes(2);
    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(5);
    expect(result?.parts?.[0]?.text).toBe('[Uploaded Artifact: "file1.txt"]');
    expect(result?.parts?.[1]?.fileData?.fileUri).toBe(
      'gs://mock-bucket/file1.txt/versions/0',
    );
    expect(result?.parts?.[1]?.fileData?.displayName).toBe('file1.txt');
    expect(result?.parts?.[2]?.text).toBe('Some text between files');
    expect(result?.parts?.[3]?.text).toBe('[Uploaded Artifact: "file2.jpg"]');
    expect(result?.parts?.[4]?.fileData?.fileUri).toBe(
      'gs://mock-bucket/file2.jpg/versions/0',
    );
    expect(result?.parts?.[4]?.fileData?.displayName).toBe('file2.jpg');
  });

  it('returns undefined when artifact service is not configured without short-circuiting downstream plugins', async () => {
    let downstreamCalled = false;
    class DownstreamPlugin extends BasePlugin {
      override async onUserMessageCallback({
        userMessage,
      }: {
        userMessage: Content;
        invocationContext: InvocationContext;
      }): Promise<Content | undefined> {
        downstreamCalled = true;
        return {
          role: userMessage.role,
          parts: [...(userMessage.parts ?? []), {text: 'downstream-ran'}],
        };
      }
    }

    const pluginManager = new PluginManager([
      plugin,
      new DownstreamPlugin('downstream_plugin'),
    ]);
    const contextWithoutArtifactService = new InvocationContext({
      invocationId: 'test_invocation_123',
      agent: stubAgent,
      session,
      pluginManager,
    });

    const inlineData = {
      displayName: 'test.pdf',
      data: 'test data',
      mimeType: 'application/pdf',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData}],
    };

    const directResult = await plugin.onUserMessageCallback({
      invocationContext: contextWithoutArtifactService,
      userMessage,
    });
    expect(directResult).toBeUndefined();
    expect(saveArtifactSpy).not.toHaveBeenCalled();

    const managedResult = await pluginManager.runOnUserMessageCallback({
      invocationContext: contextWithoutArtifactService,
      userMessage,
    });
    expect(downstreamCalled).toBe(true);
    expect(managedResult?.parts?.[0]?.inlineData).toEqual(inlineData);
    expect(managedResult?.parts?.[1]?.text).toBe('downstream-ran');
  });

  it('returns undefined when message contains no parts', async () => {
    const userMessage: Content = {
      role: 'user',
      parts: [],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(result).toBeUndefined();
    expect(saveArtifactSpy).not.toHaveBeenCalled();
  });

  it('ignores parts without inline data', async () => {
    const userMessage: Content = {
      role: 'user',
      parts: [{text: 'Hello world'}, {text: 'No files here'}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(result).toBeUndefined();
    expect(saveArtifactSpy).not.toHaveBeenCalled();
  });

  it('returns undefined when save artifact fails', async () => {
    saveArtifactSpy.mockRejectedValueOnce(new Error('Storage error'));

    const inlineData = {
      displayName: 'test.pdf',
      data: 'test data',
      mimeType: 'application/pdf',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(result).toBeUndefined();
  });

  it('handles mixed success and failure across multiple files', async () => {
    let callCount = 0;
    saveArtifactSpy.mockImplementation(async () => {
      callCount++;
      if (callCount === 2) {
        throw new Error('Storage error on second file');
      }
      return 0;
    });

    const inlineData1 = {
      displayName: 'success.pdf',
      data: 'success data',
      mimeType: 'application/pdf',
    };
    const inlineData2 = {
      displayName: 'failure.pdf',
      data: 'failure data',
      mimeType: 'application/pdf',
    };

    const originalPart2: Part = {inlineData: inlineData2};
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData: inlineData1}, originalPart2],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(3);
    expect(result?.parts?.[0]?.text).toBe('[Uploaded Artifact: "success.pdf"]');
    expect(result?.parts?.[1]?.fileData).toBeDefined();
    expect(result?.parts?.[2]).toEqual(originalPart2);
    expect(result?.parts?.[2]?.inlineData).toEqual(inlineData2);
  });

  it('formats replacement placeholder text correctly', async () => {
    const inlineData = {
      displayName: 'test file with spaces.docx',
      data: 'document data',
      mimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(result?.parts?.[0]?.text).toBe(
      '[Uploaded Artifact: "test file with spaces.docx"]',
    );
    expect(result?.parts?.[1]?.fileData).toBeDefined();
  });

  it('initializes with default or custom plugin name', () => {
    const defaultPlugin = new SaveFilesAsArtifactsPlugin();
    expect(defaultPlugin.name).toBe('save_files_as_artifacts_plugin');

    const customStringPlugin = new SaveFilesAsArtifactsPlugin('custom_saver');
    expect(customStringPlugin.name).toBe('custom_saver');

    const options: SaveFilesAsArtifactsPluginOptions = {
      name: 'options_saver',
      attachFileReference: false,
    };
    const customOptionsPlugin = new SaveFilesAsArtifactsPlugin(options);
    expect(customOptionsPlugin.name).toBe('options_saver');
  });

  it('skips files exceeding the size limit without writing an empty pending delta state entry', async () => {
    // Create a file larger than 20MB (21 MB)
    const largeFileData = Buffer.alloc(21 * 1024 * 1024).toString('base64');
    const inlineData = {
      displayName: 'large_file.pdf',
      data: largeFileData,
      mimeType: 'application/pdf',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(saveArtifactSpy).not.toHaveBeenCalled();
    expect(
      invocationContext.session.state[
        'save_files_as_artifacts_plugin:pending_delta'
      ],
    ).toBeUndefined();
    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(1);
    expect(result?.parts?.[0]?.text).toContain('[Upload Error:');
    expect(result?.parts?.[0]?.text).toContain('large_file.pdf');
    expect(result?.parts?.[0]?.text).toContain(
      'exceeds the maximum supported size of 20MB',
    );
  });

  it('saves files exactly at the 20MB limit', async () => {
    // Exactly 20MB
    const fileData = Buffer.alloc(20 * 1024 * 1024).toString('base64');
    const inlineData = {
      displayName: 'max_size_file.pdf',
      data: fileData,
      mimeType: 'application/pdf',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(saveArtifactSpy).toHaveBeenCalledTimes(1);
    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(2);
    expect(result?.parts?.[0]?.text).toBe(
      '[Uploaded Artifact: "max_size_file.pdf"]',
    );
    expect(result?.parts?.[1]?.fileData).toBeDefined();
  });

  it('rejects files just over the 20MB limit', async () => {
    // 20MB + 1 byte
    const largeFileData = Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64');
    const inlineData = {
      displayName: 'slightly_too_large.pdf',
      data: largeFileData,
      mimeType: 'application/pdf',
    };
    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(saveArtifactSpy).not.toHaveBeenCalled();
    expect(
      invocationContext.session.state[
        'save_files_as_artifacts_plugin:pending_delta'
      ],
    ).toBeUndefined();
    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(1);
    expect(result?.parts?.[0]?.text).toContain('[Upload Error:');
    expect(result?.parts?.[0]?.text).toContain('slightly_too_large.pdf');
    expect(result?.parts?.[0]?.text).toContain(
      'exceeds the maximum supported size of 20MB',
    );
  });

  it('handles mixed file sizes around the limit', async () => {
    const smallFileData = Buffer.alloc(5 * 1024 * 1024).toString('base64'); // 5 MB
    const largeFileData = Buffer.alloc(25 * 1024 * 1024).toString('base64'); // 25 MB

    const smallInlineData = {
      displayName: 'small.pdf',
      data: smallFileData,
      mimeType: 'application/pdf',
    };
    const largeInlineData = {
      displayName: 'large.pdf',
      data: largeFileData,
      mimeType: 'application/pdf',
    };

    const userMessage: Content = {
      role: 'user',
      parts: [{inlineData: smallInlineData}, {inlineData: largeInlineData}],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    // Should only save the small file
    expect(saveArtifactSpy).toHaveBeenCalledTimes(1);
    expect(saveArtifactSpy).toHaveBeenCalledWith({
      filename: 'small.pdf',
      artifact: {inlineData: smallInlineData},
    });

    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(3); // [small placeholder, small file_data, large error]
    expect(result?.parts?.[0]?.text).toBe('[Uploaded Artifact: "small.pdf"]');
    expect(result?.parts?.[1]?.fileData).toBeDefined();
    expect(result?.parts?.[2]?.text).toContain('[Upload Error:');
    expect(result?.parts?.[2]?.text).toContain('large.pdf');
  });

  it('does not attach file data for non-model accessible URIs', async () => {
    getArtifactVersionSpy.mockResolvedValueOnce({
      version: 0,
      canonicalUri: 'file:///tmp/artifacts/local_file.pdf',
      mimeType: 'application/pdf',
    });

    const originalPart: Part = {
      inlineData: {
        displayName: 'local_file.pdf',
        data: 'test data',
        mimeType: 'application/pdf',
      },
    };
    const userMessage: Content = {
      role: 'user',
      parts: [originalPart],
    };

    const result = await plugin.onUserMessageCallback({
      invocationContext,
      userMessage,
    });

    expect(result).toBeDefined();
    expect(result?.parts).toHaveLength(1);
    expect(result?.parts?.[0]?.text).toBe(
      '[Uploaded Artifact: "local_file.pdf"]',
    );
  });

  it('reports artifact deltas across multiple turns', async () => {
    // 1. First Turn - Trigger user message callback
    const blob1 = {
      displayName: 'blob1.pdf',
      data: 'test data 1',
      mimeType: 'application/pdf',
    };
    const userMessage1: Content = {
      role: 'user',
      parts: [{inlineData: blob1}],
    };

    await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: userMessage1,
    });

    // Verify state is updated
    const key = 'save_files_as_artifacts_plugin:pending_delta';
    expect(invocationContext.session.state[key]).toEqual({'blob1.pdf': 0});

    // 2. First Turn - Trigger before agent callback
    const eventActions1 = createEventActions();
    const callbackContext1 = new Context({
      invocationContext,
      eventActions: eventActions1,
    });

    await plugin.beforeAgentCallback({
      agent: stubAgent,
      callbackContext: callbackContext1,
    });

    // Verify artifactDelta is updated and pending delta state is cleared
    expect(callbackContext1.actions.artifactDelta).toEqual({'blob1.pdf': 0});
    expect(invocationContext.session.state[key]).toEqual({});

    // 3. Second Turn - Trigger user message callback
    const blob2 = {
      displayName: 'blob2.pdf',
      data: 'test data 2',
      mimeType: 'application/pdf',
    };
    const userMessage2: Content = {
      role: 'user',
      parts: [{inlineData: blob2}],
    };

    await plugin.onUserMessageCallback({
      invocationContext,
      userMessage: userMessage2,
    });

    // Verify state is updated for turn 2
    expect(invocationContext.session.state[key]).toEqual({'blob2.pdf': 0});

    // 4. Second Turn - Trigger before agent callback
    const eventActions2 = createEventActions();
    const callbackContext2 = new Context({
      invocationContext,
      eventActions: eventActions2,
    });

    await plugin.beforeAgentCallback({
      agent: stubAgent,
      callbackContext: callbackContext2,
    });

    // Verify artifactDelta is updated for turn 2 and state is cleared
    expect(callbackContext2.actions.artifactDelta).toEqual({'blob2.pdf': 0});
    expect(invocationContext.session.state[key]).toEqual({});
  });

  it('integrates end-to-end with runner and agent callbacks', async () => {
    const sessionService = new InMemorySessionService();
    const runnerArtifactService = new InMemoryArtifactService();

    class TestAgent extends LlmAgent {
      constructor() {
        super({
          name: 'test_agent',
          model: 'gemini-2.5-flash',
        });
      }

      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'Done processing file'}]},
        });
      }
    }

    const testAgent = new TestAgent();
    const saveFilesPlugin = new SaveFilesAsArtifactsPlugin();

    const runner = new Runner({
      appName: 'test_app',
      agent: testAgent,
      sessionService,
      artifactService: runnerArtifactService,
      plugins: [saveFilesPlugin],
    });

    const runnerSession = await sessionService.createSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });

    const newMessage: Content = {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'JVBERi0xLjQ...',
            displayName: 'upload.pdf',
          },
        },
      ],
    };

    for await (const _ of runner.runAsync({
      userId: runnerSession.userId,
      sessionId: runnerSession.id,
      newMessage,
    })) {
      // Consume stream
    }

    const updatedSession = await sessionService.getSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session',
    });

    expect(updatedSession).toBeDefined();
    // User event was transformed by plugin
    const userEvent = updatedSession?.events[0];
    expect(userEvent?.content?.parts?.[0]?.text).toBe(
      '[Uploaded Artifact: "upload.pdf"]',
    );
    // Agent event carries the artifactDelta flushed via beforeAgentCallback
    const agentDeltaEvent = updatedSession?.events.find(
      (e) =>
        e.actions?.artifactDelta &&
        Object.keys(e.actions.artifactDelta).length > 0,
    );
    expect(agentDeltaEvent).toBeDefined();
    expect(agentDeltaEvent?.actions?.artifactDelta).toEqual({'upload.pdf': 0});
  });

  it('computes inline data byte length from base64 string without Buffer.from allocation', async () => {
    const bufferFromSpy = vi.spyOn(Buffer, 'from');
    try {
      const userMessage: Content = {
        role: 'user',
        parts: [
          {
            inlineData: {
              displayName: 'no_buffer_alloc.txt',
              data: 'aGVsbG8=',
              mimeType: 'text/plain',
            },
          },
        ],
      };

      const result = await plugin.onUserMessageCallback({
        invocationContext,
        userMessage,
      });

      expect(result).toBeDefined();
      expect(bufferFromSpy).not.toHaveBeenCalled();
    } finally {
      bufferFromSpy.mockRestore();
    }
  });

  it('logs saveInputBlobsAsArtifacts deprecation warning at most once per process', async () => {
    const sessionService = new InMemorySessionService();
    const runnerArtifactService = new InMemoryArtifactService();

    class TestAgent extends BaseAgent {
      constructor() {
        super({name: 'test_agent'});
      }

      protected override async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield createEvent({
          invocationId: context.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'done'}]},
        });
      }

      protected override async *runLiveImpl(): AsyncGenerator<
        Event,
        void,
        void
      > {
        yield* [];
      }
    }

    const runner = new Runner({
      appName: 'test_app',
      agent: new TestAgent(),
      sessionService,
      artifactService: runnerArtifactService,
    });

    const runnerSession = await sessionService.createSession({
      appName: 'test_app',
      userId: 'test_user',
      sessionId: 'test_session_depr',
    });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const runConfig = createRunConfig({saveInputBlobsAsArtifacts: true});
      const newMessage: Content = {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: 'text/plain',
              data: 'aGVsbG8=',
            },
          },
        ],
      };

      for (let i = 0; i < 2; i++) {
        for await (const _ of runner.runAsync({
          userId: runnerSession.userId,
          sessionId: runnerSession.id,
          newMessage,
          runConfig,
        })) {
          // Consume stream
        }
      }

      const deprecationCalls = warnSpy.mock.calls.filter((call) =>
        String(call[0]).includes('saveInputBlobsAsArtifacts'),
      );
      expect(deprecationCalls).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
