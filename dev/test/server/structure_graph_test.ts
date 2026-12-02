/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {parse} from 'ts-graphviz/ast';
import {describe, expect, it} from 'vitest';

import type {SerializedAgent} from '../../src/server/app_info.js';
import {renderStructureGraphAsDot} from '../../src/server/structure_graph.js';

describe('renderStructureGraphAsDot', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'falls back to a plain label when root agent type is %s',
    (prototypeKey) => {
      const level: SerializedAgent = {
        name: 'rootNode',
        type: prototypeKey,
      };

      const dot = renderStructureGraphAsDot(level);

      expect(() => parse(dot)).not.toThrow();
      expect(dot).not.toContain('<FONT COLOR="undefined"');
      expect(dot).toContain('label = "rootNode"');
    },
  );

  it.each(['constructor', 'toString', '__proto__'])(
    'falls back to a plain label when a workflow node type is %s',
    (prototypeKey) => {
      const level: SerializedAgent = {
        name: 'wfRoot',
        type: 'workflow',
        graph: {
          nodes: [
            {name: 'knownAgent', type: 'agent'},
            {name: 'protoNode', type: prototypeKey},
          ],
          edges: [
            {
              from_node: {name: '__START__', type: 'start'},
              to_node: {name: 'knownAgent', type: 'agent'},
            },
            {
              from_node: {name: 'knownAgent', type: 'agent'},
              to_node: {name: 'protoNode', type: prototypeKey},
            },
          ],
        },
      };

      const dot = renderStructureGraphAsDot(level);

      expect(() => parse(dot)).not.toThrow();
      expect(dot).not.toContain('<FONT COLOR="undefined"');
      expect(dot).toContain('label = "protoNode"');
      expect(dot).toContain(
        '<FONT COLOR="#42A5F5" POINT-SIZE="14">✦</FONT> knownAgent',
      );
    },
  );
});
