/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  injectSessionState,
  InvocationContext,
  ReadonlyContext,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';

/**
 * Builds a minimal ReadonlyContext backed by a plain-object invocation context.
 * Only the fields accessed by injectSessionState are populated.
 */
function makeContext(
  state: Record<string, unknown> = {},
  artifactService?: unknown,
  workflowInstructionScope?: unknown,
): ReadonlyContext {
  const fakeInvocationContext = {
    session: {
      id: 'sess-1',
      appName: 'app',
      userId: 'user-1',
      state,
    },
    artifactService,
    workflowInstructionScope,
  } as unknown as InvocationContext;

  return new ReadonlyContext(fakeInvocationContext);
}

describe('injectSessionState', () => {
  it('returns plain string unchanged when no placeholders present', async () => {
    const ctx = makeContext();
    expect(await injectSessionState('Hello world', ctx)).toBe('Hello world');
  });

  it('replaces {key} with matching value from session state', async () => {
    const ctx = makeContext({name: 'Alice'});
    expect(await injectSessionState('Hello {name}!', ctx)).toBe('Hello Alice!');
  });

  it('replaces multiple distinct keys in one template', async () => {
    const ctx = makeContext({greeting: 'Hi', user: 'Bob'});
    expect(await injectSessionState('{greeting}, {user}!', ctx)).toBe(
      'Hi, Bob!',
    );
  });

  it('deduplicates state variable lookups', async () => {
    let accessCount = 0;
    const state = {
      get name() {
        accessCount++;
        return 'Alice';
      },
    };
    const ctx = makeContext(state);
    const result = await injectSessionState('Hello {name} and {name}!', ctx);
    expect(result).toBe('Hello Alice and Alice!');
    expect(accessCount).toBe(1);
  });

  it('coerces numeric state values to string', async () => {
    const ctx = makeContext({count: 42});
    expect(await injectSessionState('count={count}', ctx)).toBe('count=42');
  });

  it('replaces {key} with empty string when session state value is null or undefined', async () => {
    const ctx = makeContext({nullKey: null, undefinedKey: undefined});
    expect(await injectSessionState('Value: {nullKey}', ctx)).toBe('Value: ');
    expect(await injectSessionState('Value: {undefinedKey}', ctx)).toBe(
      'Value: ',
    );
  });

  it('replaces optional {key?} with value when key exists', async () => {
    const ctx = makeContext({title: 'Dr.'});
    expect(await injectSessionState('Hello {title?} Smith', ctx)).toBe(
      'Hello Dr. Smith',
    );
  });

  it('replaces optional {key?} with empty string when key is absent', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('Hello {title?}Smith', ctx)).toBe(
      'Hello Smith',
    );
  });

  it('throws when required {key} is absent from state', async () => {
    const ctx = makeContext({});
    await expect(injectSessionState('Hello {missing}', ctx)).rejects.toThrow(
      'Context variable not found: `missing`',
    );
  });

  // In-memory and database sessions hand over state as a plain object, so it
  // inherits these names from Object.prototype.
  it.each(['toString', 'constructor', 'valueOf', 'hasOwnProperty'])(
    'throws for {%s} when state has no such key',
    async (key) => {
      const ctx = makeContext({});
      await expect(injectSessionState(`A {${key}} B`, ctx)).rejects.toThrow(
        `Context variable not found: \`${key}\``,
      );
    },
  );

  it('replaces optional {toString?} with empty string when not in state', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('A {toString?} B', ctx)).toBe('A  B');
  });

  it('replaces {toString} when state has its own toString key', async () => {
    const ctx = makeContext({toString: 'mine'});
    expect(await injectSessionState('A {toString} B', ctx)).toBe('A mine B');
  });

  it('treats {{double_brace}} as a placeholder, replacing inner key from state', async () => {
    const ctx = makeContext({double_brace: 'replaced'});
    // Pattern /\{+[^{}]*}+/ matches {{double_brace}} and extracts key "double_brace"
    expect(await injectSessionState('escape {{double_brace}}', ctx)).toBe(
      'escape replaced',
    );
  });

  it('leaves a literal ${expression} untouched when the key is absent', async () => {
    const ctx = makeContext({});
    const template = 'formatString supports ${expression} interpolation.';
    expect(await injectSessionState(template, ctx)).toBe(template);
  });

  it('leaves ${expression} untouched when the key is in state', async () => {
    const ctx = makeContext({user_name: 'Foo', expression: 'bar'});
    expect(
      await injectSessionState('Hello {user_name}! Uses ${expression}.', ctx),
    ).toBe('Hello Foo! Uses ${expression}.');
  });

  it('leaves ${{expression}} untouched', async () => {
    expect(
      await injectSessionState(
        'Workflow syntax: ${{expression}}.',
        makeContext(),
      ),
    ).toBe('Workflow syntax: ${{expression}}.');
    const ctx = makeContext({expression: 'foo', user_name: 'bar'});
    expect(
      await injectSessionState(
        'Workflow syntax: ${{expression}} and {user_name}.',
        ctx,
      ),
    ).toBe('Workflow syntax: ${{expression}} and bar.');
  });

  it('leaves a backslash-escaped \\{expression} untouched', async () => {
    const ctx = makeContext({expression: 'foo'});
    expect(await injectSessionState('Literal \\{expression}.', ctx)).toBe(
      'Literal \\{expression}.',
    );
  });

  it('passes through keys containing spaces (not valid identifiers)', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('value={invalid key}', ctx)).toBe(
      'value={invalid key}',
    );
  });

  it('passes through keys with too many colons', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('value={a:b:c}', ctx)).toBe(
      'value={a:b:c}',
    );
  });

  it('passes through keys with invalid prefixes', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('value={invalid:key}', ctx)).toBe(
      'value={invalid:key}',
    );
  });

  it('passes through keys with valid prefix but invalid identifier', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('value={app:invalid key}', ctx)).toBe(
      'value={app:invalid key}',
    );
  });

  it('passes through empty placeholders', async () => {
    const ctx = makeContext({});
    expect(await injectSessionState('value={}', ctx)).toBe('value={}');
  });

  it('replaces app: prefixed keys', async () => {
    const ctx = makeContext({'app:theme': 'dark'});
    expect(await injectSessionState('theme={app:theme}', ctx)).toBe(
      'theme=dark',
    );
  });

  it('replaces user: prefixed keys', async () => {
    const ctx = makeContext({'user:lang': 'en'});
    expect(await injectSessionState('lang={user:lang}', ctx)).toBe('lang=en');
  });

  it('replaces temp: prefixed keys', async () => {
    const ctx = makeContext({'temp:scratch': 'value'});
    expect(await injectSessionState('scratch={temp:scratch}', ctx)).toBe(
      'scratch=value',
    );
  });

  describe('artifact injection', () => {
    it('loads artifact when {artifact.filename} pattern used', async () => {
      const fakeArtifact = 'artifact content here';
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(fakeArtifact),
      };

      const ctx = makeContext({}, mockArtifactService);
      const result = await injectSessionState(
        'data={artifact.report.txt}',
        ctx,
      );
      expect(result).toBe('data=artifact content here');
      expect(mockArtifactService.loadArtifact).toHaveBeenCalledWith({
        filename: 'report.txt',
      });
    });

    it('throws when artifact service is not initialised', async () => {
      const ctx = makeContext({}, undefined);
      await expect(
        injectSessionState('{artifact.report.txt}', ctx),
      ).rejects.toThrow('Artifact service is not initialized.');
    });

    it('throws when artifact is not found', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(null),
      };

      const ctx = makeContext({}, mockArtifactService);
      await expect(
        injectSessionState('{artifact.missing.txt}', ctx),
      ).rejects.toThrow('Artifact missing.txt not found.');
    });

    it('throws when artifact name is empty', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(null),
      };

      const ctx = makeContext({}, mockArtifactService);
      await expect(
        injectSessionState('The artifact content is: {artifact.}', ctx),
      ).rejects.toThrow('Artifact  not found.');
      expect(mockArtifactService.loadArtifact).toHaveBeenCalledWith({
        filename: '',
      });
    });

    it('resolves missing optional artifact to empty string', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(null),
      };

      const ctx = makeContext({}, mockArtifactService);
      const result = await injectSessionState('{artifact.missing.txt?}', ctx);
      expect(result).toBe('');
    });

    it('deduplicates artifact loads', async () => {
      const fakeArtifact = 'artifact content';
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(fakeArtifact),
      };

      const ctx = makeContext({}, mockArtifactService);
      const result = await injectSessionState(
        'data={artifact.report.txt} and {artifact.report.txt}',
        ctx,
      );
      expect(result).toBe('data=artifact content and artifact content');
      expect(mockArtifactService.loadArtifact).toHaveBeenCalledTimes(1);
    });

    it('resolves artifacts concurrently', async () => {
      const delays: Record<string, number> = {
        'r1.txt': 50,
        'r2.txt': 50,
      };
      const callOrder: string[] = [];
      const mockArtifactService = {
        loadArtifact: vi.fn().mockImplementation(async ({filename}) => {
          callOrder.push(`start:${filename}`);
          await new Promise((resolve) => setTimeout(resolve, delays[filename]));
          callOrder.push(`end:${filename}`);
          return `content:${filename}`;
        }),
      };

      const ctx = makeContext({}, mockArtifactService);
      const result = await injectSessionState(
        '{artifact.r1.txt} and {artifact.r2.txt}',
        ctx,
      );
      expect(result).toBe('content:r1.txt and content:r2.txt');
      expect(callOrder[0]).toBe('start:r1.txt');
      expect(callOrder[1]).toBe('start:r2.txt');
    });
  });

  it('resolves mixed required and optional placeholders for the same key', async () => {
    const ctx = makeContext({'user:name': 'Alice'});
    expect(
      await injectSessionState('Hello {user:name} and {user:name?}!', ctx),
    ).toBe('Hello Alice and Alice!');
  });

  it('throws when mixed required and optional placeholders are missing the key', async () => {
    const ctx = makeContext({});
    await expect(
      injectSessionState('Hello {user:name} and {user:name?}!', ctx),
    ).rejects.toThrow('Context variable not found: `user:name`');
  });

  it('keeps invalid placeholders as-is even when mixed', async () => {
    const ctx = makeContext({});
    expect(
      await injectSessionState('Hello {invalid key?} and {invalid key}!', ctx),
    ).toBe('Hello {invalid key?} and {invalid key}!');
  });

  it('serializes object state values to JSON string', async () => {
    const ctx = makeContext({fruits: {apple: 'red', banana: 'yellow'}});
    expect(
      await injectSessionState(
        'Please tell me all of the keys in `{fruits}`.',
        ctx,
      ),
    ).toBe(
      'Please tell me all of the keys in `{"apple":"red","banana":"yellow"}`.',
    );
  });

  it('serializes array state values to JSON string', async () => {
    const ctx = makeContext({list: ['apple', 'banana']});
    expect(await injectSessionState('Fruits: {list}', ctx)).toBe(
      'Fruits: ["apple","banana"]',
    );
  });

  it('throws an error if object state value cannot be serialized', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const ctx = makeContext({circular});
    await expect(injectSessionState('Data: {circular}', ctx)).rejects.toThrow(
      /Failed to serialize value for instruction template: Converting circular structure to JSON/,
    );
  });

  it('extracts text property when artifact resolves to a Part object', async () => {
    const mockArtifactService = {
      loadArtifact: vi.fn().mockResolvedValue({text: 'report text content'}),
    };
    const ctx = makeContext({}, mockArtifactService);
    expect(await injectSessionState('Data: {artifact.report.txt}', ctx)).toBe(
      'Data: report text content',
    );
  });

  it('formats supported inline media artifacts as binary placeholders', async () => {
    const mockArtifactService = {
      loadArtifact: vi.fn().mockResolvedValue({
        inlineData: {mimeType: 'image/png', data: 'abc'},
      }),
    };
    const ctx = makeContext({}, mockArtifactService);
    expect(await injectSessionState('Data: {artifact.chart.png}', ctx)).toBe(
      'Data: [Binary artifact: chart.png, type: image/png, size: 0.0 KB. Content cannot be displayed inline.]',
    );
  });

  it('formats inline PDF artifacts as binary placeholders', async () => {
    const mockArtifactService = {
      loadArtifact: vi.fn().mockResolvedValue({
        inlineData: {mimeType: 'application/pdf', data: 'JVBERi0xLjQ='},
      }),
    };
    const ctx = makeContext({}, mockArtifactService);
    expect(await injectSessionState('Document: {artifact.doc.pdf}', ctx)).toBe(
      'Document: [Binary artifact: doc.pdf, type: application/pdf, size: 0.0 KB. Content cannot be displayed inline.]',
    );
  });

  it('formats fileData artifacts as text placeholders', async () => {
    const mockArtifactService = {
      loadArtifact: vi.fn().mockResolvedValue({
        fileData: {
          fileUri: 'gs://bucket/contract.pdf',
          mimeType: 'application/pdf',
        },
      }),
    };
    const ctx = makeContext({}, mockArtifactService);
    expect(
      await injectSessionState('Document: {artifact.contract.pdf}', ctx),
    ).toBe(
      'Document: [Artifact: contract.pdf, uri: gs://bucket/contract.pdf, type: application/pdf.]',
    );
  });

  it('serializes custom non-text Part artifact object to JSON string', async () => {
    const mockArtifactService = {
      loadArtifact: vi.fn().mockResolvedValue({
        executableCode: {code: 'print(42)', language: 'PYTHON'},
      }),
    };
    const ctx = makeContext({}, mockArtifactService);
    expect(await injectSessionState('Data: {artifact.code}', ctx)).toBe(
      'Data: {"executableCode":{"code":"print(42)","language":"PYTHON"}}',
    );
  });

  describe('inlineData artifacts', () => {
    // Base64 of 'Buy milk.' and of the bytes 00 01 02 03.
    const textArtifact = {
      inlineData: {mimeType: 'text/plain', data: 'QnV5IG1pbGsu'},
    };
    const binaryArtifact = {
      inlineData: {mimeType: 'application/octet-stream', data: 'AAECAw=='},
    };
    const binaryPlaceholder =
      '[Binary artifact: notes, type: application/octet-stream, size: 0.0 KB. Content cannot be displayed inline.]';

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('injects the decoded text of a text artifact', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(textArtifact),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(await injectSessionState('Notes: {artifact.notes}', ctx)).toBe(
        'Notes: Buy milk.',
      );
    });

    it('injects a placeholder for a binary artifact', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue(binaryArtifact),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(await injectSessionState('Notes: {artifact.notes}', ctx)).toBe(
        `Notes: ${binaryPlaceholder}`,
      );
    });

    // 1484 bytes encode to 1980 base64 characters, the last one padding.
    // Counting the padding as data gives 1485 bytes, which rounds to 1.5 KB.
    it('reports the decoded size of a binary artifact', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue({
          inlineData: {
            mimeType: 'application/octet-stream',
            data: Buffer.alloc(1484).toString('base64'),
          },
        }),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(
        await injectSessionState('Notes: {artifact.notes}', ctx),
      ).toContain('size: 1.4 KB');
    });

    it('does not need Buffer in a browser', async () => {
      vi.stubGlobal('window', {atob: globalThis.atob.bind(globalThis)});
      vi.stubGlobal('Buffer', undefined);
      const mockArtifactService = {
        loadArtifact: vi
          .fn()
          .mockResolvedValueOnce(textArtifact)
          .mockResolvedValueOnce(binaryArtifact),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(await injectSessionState('Notes: {artifact.notes}', ctx)).toBe(
        'Notes: Buy milk.',
      );
      expect(await injectSessionState('Notes: {artifact.notes}', ctx)).toBe(
        `Notes: ${binaryPlaceholder}`,
      );
    });

    // 'Pz8_' is '???' in URL-safe base64. Node's Buffer reads it, atob does not.
    it('reads URL-safe base64 in a browser', async () => {
      vi.stubGlobal('window', {atob: globalThis.atob.bind(globalThis)});
      vi.stubGlobal('Buffer', undefined);
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue({
          inlineData: {mimeType: 'text/plain', data: 'Pz8_'},
        }),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(await injectSessionState('Notes: {artifact.notes}', ctx)).toBe(
        'Notes: ???',
      );
    });

    it('injects empty string for 0-byte text artifact', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue({
          inlineData: {mimeType: 'text/plain', data: ''},
        }),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(await injectSessionState('Notes: {artifact.empty.txt}', ctx)).toBe(
        'Notes: ',
      );
    });

    it('normalizes mixed-case text MIME types with parameters', async () => {
      const mockArtifactService = {
        loadArtifact: vi.fn().mockResolvedValue({
          inlineData: {
            mimeType: 'Text/Plain; charset=UTF-8',
            data: 'QnV5IG1pbGsu',
          },
        }),
      };
      const ctx = makeContext({}, mockArtifactService);
      expect(await injectSessionState('Notes: {artifact.notes}', ctx)).toBe(
        'Notes: Buy milk.',
      );
    });
  });

  describe('workflow field placeholders', () => {
    it('resolves {Class.field} from the node input', async () => {
      const ctx = makeContext({}, undefined, {
        input: {time_info: '10:10 AM', city: 'Paris'},
      });
      expect(
        await injectSessionState(
          'It is {CityTime.time_info} in {CityTime.city} right now.',
          ctx,
        ),
      ).toBe('It is 10:10 AM in Paris right now.');
    });

    it('resolves <Class.field from source_node> from predecessor outputs', async () => {
      const ctx = makeContext({}, undefined, {
        outputsByNode: {
          lookup_time_function: {time_info: '9:00 AM', city: 'Rome'},
        },
      });
      expect(
        await injectSessionState(
          'It is <CityTime.time_info from lookup_time_function> in ' +
            '<CityTime.city from lookup_time_function>.',
          ctx,
        ),
      ).toBe('It is 9:00 AM in Rome.');
    });

    it('resolves workflow fields alongside normal state keys', async () => {
      const ctx = makeContext({tone: 'formal'}, undefined, {
        input: {city: 'Paris'},
      });
      expect(await injectSessionState('{tone}: {City.city}', ctx)).toBe(
        'formal: Paris',
      );
    });

    it('leaves {Class.field} untouched when there is no workflow scope', async () => {
      const ctx = makeContext();
      expect(await injectSessionState('It is {CityTime.time_info}.', ctx)).toBe(
        'It is {CityTime.time_info}.',
      );
    });

    it('leaves <field from node> untouched when there is no workflow scope', async () => {
      const ctx = makeContext();
      expect(await injectSessionState('X <A.b from n> Y', ctx)).toBe(
        'X <A.b from n> Y',
      );
    });

    it('leaves an unknown {Class.field} untouched when the field is absent', async () => {
      const ctx = makeContext({}, undefined, {input: {city: 'Paris'}});
      expect(await injectSessionState('{CityTime.missing}', ctx)).toBe(
        '{CityTime.missing}',
      );
    });

    it('does not rescan an injected source-node value for {placeholders}', async () => {
      const ctx = makeContext({}, undefined, {
        outputsByNode: {city_generator: {city: '{my_city}'}},
      });
      expect(
        await injectSessionState(
          'The city is <City.city from city_generator>.',
          ctx,
        ),
      ).toBe('The city is {my_city}.');
    });

    it('does not rescan an injected {Class.field} value for {placeholders}', async () => {
      const ctx = makeContext({}, undefined, {input: {city: '{my_city}'}});
      expect(await injectSessionState('The city is {City.city}.', ctx)).toBe(
        'The city is {my_city}.',
      );
    });

    it('does not rescan an injected state value for {placeholders}', async () => {
      const ctx = makeContext({city: '{my_city}'});
      expect(await injectSessionState('The city is {city}.', ctx)).toBe(
        'The city is {my_city}.',
      );
    });

    it('resolves source-node and state placeholders in one pass', async () => {
      const ctx = makeContext({tone: 'formal'}, undefined, {
        outputsByNode: {lookup: {city: 'Rome'}},
      });
      expect(
        await injectSessionState('{tone}: <City.city from lookup> now', ctx),
      ).toBe('formal: Rome now');
    });

    it('does not resolve inherited Object.prototype properties on workflow input or outputsByNode', async () => {
      const ctx = makeContext({}, undefined, {
        input: {city: 'Paris'},
        outputsByNode: {node: {city: 'Rome'}},
      });

      expect(await injectSessionState('A {Class.toString} B', ctx)).toBe(
        'A {Class.toString} B',
      );
      expect(
        await injectSessionState('A <Class.toString from node> B', ctx),
      ).toBe('A <Class.toString from node> B');
      expect(
        await injectSessionState('A <Class.name from constructor> B', ctx),
      ).toBe('A <Class.name from constructor> B');
    });
  });

  describe('internal state key isolation', () => {
    it.each([
      '{__adk_internal_secret}',
      '{__adk_internal_secret?}',
      '{app:__adk_internal_secret}',
      '{user:__adk_internal_secret}',
      '{temp:__adk_internal_secret}',
    ])(
      'leaves internal state placeholder %s untouched even when present in state',
      async (placeholder) => {
        const ctx = makeContext({
          __adk_internal_secret: 'top-secret',
          'app:__adk_internal_secret': 'top-secret',
          'user:__adk_internal_secret': 'top-secret',
          'temp:__adk_internal_secret': 'top-secret',
        });

        expect(await injectSessionState(`Value: ${placeholder}`, ctx)).toBe(
          `Value: ${placeholder}`,
        );
      },
    );
  });
});
