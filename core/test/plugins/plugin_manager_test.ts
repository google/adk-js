/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  BaseNode,
  BasePlugin,
  BaseTool,
  Context,
  Event,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  NodeContext,
  PluginManager,
  type BaseLlmConnection,
  type PluginCallbackName,
} from '@google/adk';
import {Content} from '@google/genai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from 'vitest';
import {ContextCompactionTrigger} from '../../src/plugins/base_plugin.js';
import {logger} from '../../src/utils/logger.js';

class TestPlugin extends BasePlugin {
  callLog: PluginCallbackName[] = [];
  returnValues: Partial<Record<PluginCallbackName, unknown>> = {};
  exceptionsToRaise: Partial<Record<PluginCallbackName, Error>> = {};

  constructor(name: string) {
    super(name);
  }

  private async handleCallback(
    name: PluginCallbackName,
  ): Promise<unknown | undefined> {
    this.callLog.push(name);
    if (this.exceptionsToRaise[name]) {
      throw this.exceptionsToRaise[name];
    }
    return this.returnValues[name];
  }

  override async onUserMessageCallback(_params: {
    invocationContext: InvocationContext;
    userMessage: Content;
  }): Promise<Content | undefined> {
    return (await this.handleCallback('onUserMessageCallback')) as
      Content | undefined;
  }

  override async beforeRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    return (await this.handleCallback('beforeRunCallback')) as
      Content | undefined;
  }

  override async afterRunCallback(_params: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    await this.handleCallback('afterRunCallback');
  }

  override async onEventCallback(_params: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    return (await this.handleCallback('onEventCallback')) as Event | undefined;
  }

  override async beforeAgentCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return (await this.handleCallback('beforeAgentCallback')) as
      Content | undefined;
  }

  override async afterAgentCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    return (await this.handleCallback('afterAgentCallback')) as
      Content | undefined;
  }

  override async beforeToolCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    return (await this.handleCallback('beforeToolCallback')) as
      Record<string, unknown> | undefined;
  }

  override async afterToolCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    return (await this.handleCallback('afterToolCallback')) as
      Record<string, unknown> | undefined;
  }

  override async onToolErrorCallback(_params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    error: Error;
  }): Promise<Record<string, unknown> | undefined> {
    return (await this.handleCallback('onToolErrorCallback')) as
      Record<string, unknown> | undefined;
  }

  override async beforeModelCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    return (await this.handleCallback('beforeModelCallback')) as
      LlmResponse | undefined;
  }

  override async afterModelCallback(_params: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    return (await this.handleCallback('afterModelCallback')) as
      LlmResponse | undefined;
  }

  override async onModelErrorCallback(_params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    return (await this.handleCallback('onModelErrorCallback')) as
      LlmResponse | undefined;
  }

  override async onAgentErrorCallback(_params: {
    agent: BaseAgent;
    callbackContext: Context;
    error: Error;
  }): Promise<void> {
    await this.handleCallback('onAgentErrorCallback');
  }

  override async onRunErrorCallback(_params: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    await this.handleCallback('onRunErrorCallback');
  }

  override async beforeNodeCallback(_params: {
    node: BaseNode;
    nodeContext: NodeContext;
    input: unknown;
  }): Promise<unknown> {
    return this.handleCallback('beforeNodeCallback');
  }

  override async afterNodeCallback(_params: {
    node: BaseNode;
    nodeContext: NodeContext;
    output: unknown;
  }): Promise<unknown> {
    return this.handleCallback('afterNodeCallback');
  }

  override async beforeToolSelection(_params: {
    callbackContext: Context;
    tools: Readonly<Record<string, BaseTool>>;
  }): Promise<Readonly<Record<string, BaseTool>> | undefined> {
    return (await this.handleCallback('beforeToolSelection')) as
      Readonly<Record<string, BaseTool>> | undefined;
  }

  override async beforeContextCompaction(_params: {
    invocationContext: InvocationContext;
    trigger: ContextCompactionTrigger;
  }): Promise<void> {
    await this.handleCallback('beforeContextCompaction');
  }

  override async afterContextCompaction(_params: {
    invocationContext: InvocationContext;
    trigger: ContextCompactionTrigger;
  }): Promise<void> {
    await this.handleCallback('afterContextCompaction');
  }

  override async resolveModelOverride(_params: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
  }): Promise<BaseLlm | undefined> {
    return (await this.handleCallback('resolveModelOverride')) as
      BaseLlm | undefined;
  }

  override async beforeModelCall(_params: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
    llmRequest: LlmRequest;
  }): Promise<void> {
    await this.handleCallback('beforeModelCall');
  }
}

class StubOverrideLlm extends BaseLlm {
  constructor(model = 'stub-override-llm') {
    super({model});
  }

  override async *generateContentAsync(): AsyncGenerator<
    LlmResponse,
    void,
    void
  > {}

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connect is not used in StubOverrideLlm.');
  }
}

describe('PluginManager', () => {
  let service: PluginManager;
  let plugin1: TestPlugin;
  let plugin2: TestPlugin;
  const mockInvocationContext = {} as InvocationContext;
  const mockUserMessage = {} as Content;
  const mockCallbackContext = {} as Context;
  const mockAgent = {} as BaseAgent;
  const mockTool = {} as BaseTool;
  const mockToolContext = {} as Context;
  const mockLlmRequest = {} as LlmRequest;
  const mockLlmResponse = {} as LlmResponse;
  const mockEvent = {} as Event;
  const mockNode = {} as BaseNode;
  const mockNodeContext = {} as NodeContext;
  const mockError = new Error('mock error');

  beforeEach(() => {
    service = new PluginManager();
    plugin1 = new TestPlugin('plugin1');
    plugin2 = new TestPlugin('plugin2');
  });

  afterEach(() => vi.restoreAllMocks());

  it('should register and get a plugin', () => {
    service.registerPlugin(plugin1);
    expect(service.getPlugin('plugin1')).toBe(plugin1);
  });

  it('returns registered plugins in registration order without exposing internal storage', () => {
    expect(service.getPlugins()).toEqual([]);

    service.registerPlugin(plugin1);
    service.registerPlugin(plugin2);

    const firstSnapshot = service.getPlugins();
    const secondSnapshot = service.getPlugins();
    expect(firstSnapshot).toEqual([plugin1, plugin2]);
    expect(firstSnapshot).not.toBe(secondSnapshot);

    const plugin3 = new TestPlugin('plugin3');
    service.registerPlugin(plugin3);
    expect(firstSnapshot).toEqual([plugin1, plugin2]);
    expect(service.getPlugins()).toEqual([plugin1, plugin2, plugin3]);
  });

  it('should throw an error when registering a duplicate plugin object', () => {
    service.registerPlugin(plugin1);
    expect(() => service.registerPlugin(plugin1)).toThrowError(
      /Plugin 'plugin1' already registered/,
    );
  });

  it('should throw an error when registering a duplicate plugin name', () => {
    service.registerPlugin(plugin1);
    const plugin1Duplicate = new TestPlugin('plugin1');
    expect(() => service.registerPlugin(plugin1Duplicate)).toThrowError(
      /Plugin with name 'plugin1' already registered/,
    );
  });

  it('should stop subsequent plugins if early exit occurs', async () => {
    const mockResponse = {} as Content;
    plugin1.returnValues['beforeRunCallback'] = mockResponse;
    service.registerPlugin(plugin1);
    service.registerPlugin(plugin2);

    const result = await service.runBeforeRunCallback({
      invocationContext: mockInvocationContext,
    });

    expect(result).toBe(mockResponse);
    expect(plugin1.callLog).toContain('beforeRunCallback');
    expect(plugin2.callLog).not.toContain('beforeRunCallback');
  });

  it('should call all plugins if no plugin returns a value', async () => {
    service.registerPlugin(plugin1);
    service.registerPlugin(plugin2);

    const result = await service.runBeforeRunCallback({
      invocationContext: mockInvocationContext,
    });

    expect(result).toBeUndefined();
    expect(plugin1.callLog).toContain('beforeRunCallback');
    expect(plugin2.callLog).toContain('beforeRunCallback');
  });

  it('should wrap plugin exception in a runtime error', async () => {
    const originalException = new Error(
      'Something went wrong inside the plugin!',
    );
    plugin1.exceptionsToRaise['beforeRunCallback'] = originalException;
    service.registerPlugin(plugin1);

    try {
      await service.runBeforeRunCallback({
        invocationContext: mockInvocationContext,
      });
    } catch (e) {
      expect((e as Error).message).toContain(
        "Error in plugin 'plugin1' during 'beforeRunCallback' callback",
      );
    }
  });

  it('keeps the plugin exception as the cause of the wrapping error', async () => {
    const originalException = new Error('original');
    plugin1.exceptionsToRaise['beforeRunCallback'] = originalException;
    service.registerPlugin(plugin1);

    const error = await service
      .runBeforeRunCallback({invocationContext: mockInvocationContext})
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );

    expect(error?.cause).toBe(originalException);
  });

  it.each([
    ['onAgentErrorCallback', 'runOnAgentErrorCallback'],
    ['onRunErrorCallback', 'runOnRunErrorCallback'],
  ] as const)(
    '%s notifies every plugin in order despite exceptions or return values',
    async (callback, dispatch) => {
      const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const order: string[] = [];
      const plugin3 = new TestPlugin('plugin3');
      for (const plugin of [plugin1, plugin2, plugin3]) {
        service.registerPlugin(plugin);
      }
      // Deliberately return a runtime value despite the notification-only API.
      vi.spyOn(plugin1, callback).mockImplementation(async () => {
        order.push('first');
        return 'ignored' as never;
      });
      vi.spyOn(plugin2, callback).mockImplementation(async () => {
        order.push('second');
        throw undefined;
      });
      const last = vi.spyOn(plugin3, callback).mockImplementation(async () => {
        order.push('third');
      });
      const params = {
        agent: mockAgent,
        callbackContext: mockCallbackContext,
        invocationContext: mockInvocationContext,
        error: mockError,
      };
      await expect(service[dispatch](params)).resolves.toBeUndefined();
      expect(order).toEqual(['first', 'second', 'third']);
      expect(last).toHaveBeenCalledExactlyOnceWith(params);
      expect(log).toHaveBeenCalledOnce();
    },
  );

  it('should support all callbacks', async () => {
    service.registerPlugin(plugin1);

    const realAgent = new LlmAgent({
      name: 'testLlmAgent',
      model: 'gemini-flash-latest',
    });

    await service.runOnUserMessageCallback({
      userMessage: mockUserMessage,
      invocationContext: mockInvocationContext,
    });
    await service.runBeforeRunCallback({
      invocationContext: mockInvocationContext,
    });
    await service.runAfterRunCallback({
      invocationContext: mockInvocationContext,
    });
    await service.runOnEventCallback({
      invocationContext: mockInvocationContext,
      event: mockEvent,
    });
    await service.runBeforeAgentCallback({
      agent: mockAgent,
      callbackContext: mockCallbackContext,
    });
    await service.runAfterAgentCallback({
      agent: mockAgent,
      callbackContext: mockCallbackContext,
    });
    await service.runBeforeToolCallback({
      tool: mockTool,
      toolArgs: {},
      toolContext: mockToolContext,
    });
    await service.runAfterToolCallback({
      tool: mockTool,
      toolArgs: {},
      toolContext: mockToolContext,
      result: {},
    });
    await service.runOnToolErrorCallback({
      tool: mockTool,
      toolArgs: {},
      toolContext: mockToolContext,
      error: mockError,
    });
    await service.runBeforeModelCallback({
      callbackContext: mockCallbackContext,
      llmRequest: mockLlmRequest,
    });
    await service.runResolveModelOverride({
      invocationContext: mockInvocationContext,
      agent: realAgent,
    });
    await service.runBeforeModelCall({
      invocationContext: mockInvocationContext,
      agent: realAgent,
      llmRequest: mockLlmRequest,
    });
    await service.runAfterModelCallback({
      callbackContext: mockCallbackContext,
      llmResponse: mockLlmResponse,
    });
    await service.runOnModelErrorCallback({
      callbackContext: mockCallbackContext,
      llmRequest: mockLlmRequest,
      error: mockError,
    });
    await service.runOnAgentErrorCallback({
      agent: mockAgent,
      callbackContext: mockCallbackContext,
      error: mockError,
    });
    await service.runOnRunErrorCallback({
      invocationContext: mockInvocationContext,
      error: mockError,
    });
    await service.runBeforeNodeCallback({
      node: mockNode,
      nodeContext: mockNodeContext,
      input: {},
    });
    await service.runAfterNodeCallback({
      node: mockNode,
      nodeContext: mockNodeContext,
      output: {},
    });
    await service.runBeforeToolSelection({
      callbackContext: mockCallbackContext,
      tools: {},
    });
    await service.runBeforeContextCompaction({
      invocationContext: mockInvocationContext,
      trigger: ContextCompactionTrigger.Auto,
    });
    await service.runAfterContextCompaction({
      invocationContext: mockInvocationContext,
      trigger: ContextCompactionTrigger.Auto,
    });

    const expectedCallbacks: PluginCallbackName[] = [
      'onUserMessageCallback',
      'beforeRunCallback',
      'afterRunCallback',
      'onEventCallback',
      'beforeAgentCallback',
      'afterAgentCallback',
      'beforeToolCallback',
      'afterToolCallback',
      'onToolErrorCallback',
      'beforeModelCallback',
      'resolveModelOverride',
      'beforeModelCall',
      'afterModelCallback',
      'onModelErrorCallback',
      'onAgentErrorCallback',
      'onRunErrorCallback',
      'beforeNodeCallback',
      'afterNodeCallback',
      'beforeToolSelection',
      'beforeContextCompaction',
      'afterContextCompaction',
    ];
    expect(plugin1.callLog.sort()).toEqual(expectedCallbacks.sort());
  });

  it('names only BasePlugin callback methods', () => {
    expectTypeOf<PluginCallbackName>().toEqualTypeOf<
      Exclude<keyof BasePlugin, 'name' | 'close'>
    >();
  });

  it('runs resolveModelOverride in registration order, skips unimplemented hooks, validates BaseLlm, and wraps errors with cause', async () => {
    class MinimalPlugin extends BasePlugin {}
    const minimal = new MinimalPlugin('minimal');
    const overrideLlm = new StubOverrideLlm();
    const realAgent = new LlmAgent({
      name: 'overrideAgent',
      model: 'gemini-flash-latest',
    });

    plugin1.returnValues['resolveModelOverride'] = overrideLlm;
    service.registerPlugin(minimal);
    service.registerPlugin(plugin1);
    service.registerPlugin(plugin2);

    const resolved = await service.runResolveModelOverride({
      invocationContext: mockInvocationContext,
      agent: realAgent,
    });
    expect(resolved).toBe(overrideLlm);
    expect(plugin1.callLog).toEqual(['resolveModelOverride']);
    expect(plugin2.callLog).toEqual([]);

    const badService = new PluginManager();
    const badPlugin = new TestPlugin('badOverridePlugin');
    badPlugin.returnValues['resolveModelOverride'] = {notALlm: true};
    badService.registerPlugin(badPlugin);
    await expect(
      badService.runResolveModelOverride({
        invocationContext: mockInvocationContext,
        agent: realAgent,
      }),
    ).rejects.toThrow(TypeError);

    const failingService = new PluginManager();
    const failingPlugin = new TestPlugin('failingOverridePlugin');
    const cause = new Error('override failure');
    failingPlugin.exceptionsToRaise['resolveModelOverride'] = cause;
    failingService.registerPlugin(failingPlugin);
    const caught = await failingService
      .runResolveModelOverride({
        invocationContext: mockInvocationContext,
        agent: realAgent,
      })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toContain(
        "Error in plugin 'failingOverridePlugin' during 'resolveModelOverride' callback",
      );
      expect(caught.cause).toBe(cause);
    }
  });

  it('runs beforeModelCall for every plugin in order and short-circuits on abortSignal', async () => {
    class MinimalPlugin extends BasePlugin {}
    const minimal = new MinimalPlugin('minimal');
    const realAgent = new LlmAgent({
      name: 'beforeCallAgent',
      model: 'gemini-flash-latest',
    });
    service.registerPlugin(minimal);
    service.registerPlugin(plugin1);
    service.registerPlugin(plugin2);

    await service.runBeforeModelCall({
      invocationContext: mockInvocationContext,
      agent: realAgent,
      llmRequest: mockLlmRequest,
    });
    expect(plugin1.callLog).toEqual(['beforeModelCall']);
    expect(plugin2.callLog).toEqual(['beforeModelCall']);

    const abortController = new AbortController();
    abortController.abort();
    await service.runBeforeModelCall({
      invocationContext: {
        abortSignal: abortController.signal,
      } as InvocationContext,
      agent: realAgent,
      llmRequest: mockLlmRequest,
    });
    expect(plugin1.callLog).toEqual(['beforeModelCall']);
    expect(plugin2.callLog).toEqual(['beforeModelCall']);
  });

  describe('close and shutdown configuration', () => {
    const hang = () => new Promise<void>(() => {});

    it('calls close on all registered plugins and clears close timers', async () => {
      const close1 = vi.spyOn(plugin1, 'close').mockResolvedValue(undefined);
      const close2 = vi.spyOn(plugin2, 'close').mockResolvedValue(undefined);
      service.registerPlugin(plugin1);
      service.registerPlugin(plugin2);
      vi.useFakeTimers();
      try {
        await service.close();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(close1).toHaveBeenCalledOnce();
      expect(close2).toHaveBeenCalledOnce();
    });

    it('closes remaining plugins, logs errors, and aggregates failures in order', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const err1 = new TypeError('Shutdown error');
      const err3 = new RangeError('third failure');
      vi.spyOn(plugin1, 'close').mockRejectedValue(err1);
      const close2 = vi.spyOn(plugin2, 'close').mockResolvedValue(undefined);
      const plugin3 = new TestPlugin('plugin3');
      const close3 = vi.spyOn(plugin3, 'close').mockRejectedValue(err3);

      service.registerPlugin(plugin1);
      const sMsg = "Failed to close plugins: 'plugin1': TypeError";
      const sErr = await service.close().catch((e: unknown) => e);
      expect(sErr).toMatchObject({message: sMsg, cause: err1});
      const multi = await new PluginManager([plugin1, plugin2, plugin3])
        .close()
        .catch((e: unknown) => e);
      const mMsg =
        "Failed to close plugins: 'plugin1': TypeError, 'plugin3': RangeError";
      expect(close2).toHaveBeenCalledOnce();
      expect(close3).toHaveBeenCalledOnce();
      expect(errorSpy).toHaveBeenCalledTimes(3);
      expect(errorSpy.mock.calls[0]?.[0]).toContain('Shutdown error');
      expect(multi).toMatchObject({
        message: mMsg,
        cause: expect.any(AggregateError),
      });
      expect(multi).toMatchObject({cause: {errors: [err1, err3]}});
    });

    it('logs serialized details and uses value type for non-Error close rejections', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const rejection = {detail: 'boom'};
      vi.spyOn(plugin1, 'close').mockRejectedValue(rejection);
      service.registerPlugin(plugin1);

      const caught = await service.close().catch((e: unknown) => e);
      expect(caught).toMatchObject({
        message: "Failed to close plugins: 'plugin1': Object",
        cause: rejection,
      });
      expect(errorSpy).toHaveBeenCalledOnce();
      const loggedMessage = errorSpy.mock.calls[0]?.[0];
      expect(loggedMessage).toContain('{"detail":"boom"}');
      expect(loggedMessage).not.toContain('[object Object]');
    });

    it('times out hanging plugins concurrently within one closeTimeoutMs window', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      vi.spyOn(plugin1, 'close').mockImplementation(hang);
      vi.spyOn(plugin2, 'close').mockImplementation(hang);
      const cfg = {plugins: [plugin1, plugin2], closeTimeoutMs: 50};
      const manager = new PluginManager(cfg);
      vi.useFakeTimers();
      try {
        const promise = manager.close().catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(50);
        const tMsg =
          "Failed to close plugins: 'plugin1': TimeoutError, 'plugin2': TimeoutError";
        expect(await promise).toMatchObject({message: tMsg});
        expect(vi.getTimerCount()).toBe(0);
        expect(warnSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('accepts options or positional arguments, rejects invalid closeTimeoutMs, and honors setSkipClosingPlugins', async () => {
      const maxCfg = {plugins: [plugin1], closeTimeoutMs: 2_147_483_647};
      const optMgr = new PluginManager(maxCfg);
      const posMgr = new PluginManager([plugin2], {closeTimeoutMs: 250});
      expect(optMgr.getPlugin('plugin1')).toBe(plugin1);
      expect(posMgr.getPlugin('plugin2')).toBe(plugin2);
      await expect(optMgr.close()).resolves.toBeUndefined();
      await expect(posMgr.close()).resolves.toBeUndefined();
      const badOpt = (ms: number) => () =>
        new PluginManager({closeTimeoutMs: ms});
      for (const bad of [0, -1, NaN, Infinity, 2_147_483_648]) {
        expect(badOpt(bad)).toThrow(RangeError);
      }
      const badPos = () => new PluginManager([plugin1], {closeTimeoutMs: 0});
      expect(badPos).toThrow(RangeError);
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const closeSpy = vi.spyOn(plugin1, 'close').mockImplementation(hang);
      const skipMgr = new PluginManager([plugin1], {closeTimeoutMs: 10});
      skipMgr.setSkipClosingPlugins(true);
      await expect(skipMgr.close()).resolves.toBeUndefined();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(debugSpy.mock.calls[0]?.[0]).toContain('Skipping plugin close');
      closeSpy.mockResolvedValue(undefined);
      skipMgr.setSkipClosingPlugins(false);
      await expect(skipMgr.close()).resolves.toBeUndefined();
      expect(closeSpy).toHaveBeenCalledOnce();
    });
  });
});
