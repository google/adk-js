/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AppDetails,
  buildAppDetailsFromAgent,
  FunctionTool,
  getDeveloperInstructionsByAgentName,
  getToolsByAgentName,
  LlmAgent,
  SequentialAgent,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {z} from 'zod';

const APP_DETAILS: AppDetails = {
  agentDetails: {
    root: {name: 'root', instructions: 'Be helpful.', toolDeclarations: []},
    helper: {
      name: 'helper',
      instructions: '',
      toolDeclarations: [{functionDeclarations: [{name: 'lookup'}]}],
    },
  },
};

describe('evaluation/app_details', () => {
  describe('getDeveloperInstructionsByAgentName', () => {
    it('returns the instructions of the named agent', () => {
      expect(getDeveloperInstructionsByAgentName(APP_DETAILS, 'root')).toBe(
        'Be helpful.',
      );
    });

    it('throws for an agent that is not in the app', () => {
      expect(() =>
        getDeveloperInstructionsByAgentName(APP_DETAILS, 'missing'),
      ).toThrow('`missing` not found in the agentic system.');
    });

    it('throws for inherited Object.prototype property names', () => {
      expect(() =>
        getDeveloperInstructionsByAgentName(APP_DETAILS, 'toString'),
      ).toThrow('`toString` not found in the agentic system.');
      expect(() =>
        getDeveloperInstructionsByAgentName(APP_DETAILS, 'constructor'),
      ).toThrow('`constructor` not found in the agentic system.');
    });
  });

  describe('getToolsByAgentName', () => {
    it('returns the tool declarations keyed by agent name', () => {
      expect(getToolsByAgentName(APP_DETAILS)).toEqual({
        root: [],
        helper: [{functionDeclarations: [{name: 'lookup'}]}],
      });
    });
  });

  describe('buildAppDetailsFromAgent', () => {
    it('collects every agent with static instructions and tool declarations', async () => {
      const lookup = new FunctionTool({
        name: 'lookup',
        description: 'Looks something up.',
        parameters: z.object({id: z.string()}),
        execute: () => 'found',
      });
      const root = new SequentialAgent({
        name: 'pipeline',
        subAgents: [
          new LlmAgent({
            name: 'staticAgent',
            model: 'gemini-flash-latest',
            instruction: 'Use lookup.',
            tools: [lookup],
          }),
          new LlmAgent({
            name: 'dynamicAgent',
            model: 'gemini-flash-latest',
            instruction: async () => 'Resolved at run time.',
          }),
        ],
      });

      const appDetails = await buildAppDetailsFromAgent(root);

      expect(Object.keys(appDetails.agentDetails)).toEqual([
        'pipeline',
        'staticAgent',
        'dynamicAgent',
      ]);
      expect(appDetails.agentDetails['pipeline']).toEqual({
        name: 'pipeline',
        instructions: '',
        toolDeclarations: [],
      });
      expect(appDetails.agentDetails['staticAgent']).toMatchObject({
        name: 'staticAgent',
        instructions: 'Use lookup.',
        toolDeclarations: [
          {
            functionDeclarations: [
              {name: 'lookup', description: 'Looks something up.'},
            ],
          },
        ],
      });
      expect(appDetails.agentDetails['dynamicAgent']).toEqual({
        name: 'dynamicAgent',
        instructions: '',
        toolDeclarations: [],
      });
    });

    it('collects agents whose names match Object.prototype properties including __proto__', async () => {
      const root = new SequentialAgent({
        name: 'constructor',
        subAgents: [
          new LlmAgent({
            name: 'toString',
            model: 'gemini-flash-latest',
            instruction: 'Format output.',
          }),
          new LlmAgent({
            name: '__proto__',
            model: 'gemini-flash-latest',
            instruction: 'Be helpful.',
          }),
        ],
      });

      const appDetails = await buildAppDetailsFromAgent(root);

      expect(Object.getPrototypeOf(appDetails.agentDetails)).toBe(
        Object.prototype,
      );
      expect(Object.hasOwn(appDetails.agentDetails, 'constructor')).toBe(true);
      expect(Object.hasOwn(appDetails.agentDetails, 'toString')).toBe(true);
      expect(Object.hasOwn(appDetails.agentDetails, '__proto__')).toBe(true);
      expect(Object.keys(appDetails.agentDetails)).toEqual([
        'constructor',
        'toString',
        '__proto__',
      ]);
      expect(appDetails.agentDetails['constructor']).toEqual({
        name: 'constructor',
        instructions: '',
        toolDeclarations: [],
      });
      expect(appDetails.agentDetails['toString']).toEqual({
        name: 'toString',
        instructions: 'Format output.',
        toolDeclarations: [],
      });
      expect(appDetails.agentDetails['__proto__']).toEqual({
        name: '__proto__',
        instructions: 'Be helpful.',
        toolDeclarations: [],
      });
      expect(getDeveloperInstructionsByAgentName(appDetails, '__proto__')).toBe(
        'Be helpful.',
      );
      expect(Object.hasOwn(getToolsByAgentName(appDetails), '__proto__')).toBe(
        true,
      );
    });

    it('terminates when the agent tree contains a cycle', async () => {
      const child = new SequentialAgent({name: 'childAgent'});
      const root = new SequentialAgent({
        name: 'rootAgent',
        subAgents: [child],
      });
      child.subAgents.push(root);

      const appDetails = await buildAppDetailsFromAgent(root);

      expect(Object.keys(appDetails.agentDetails)).toEqual([
        'rootAgent',
        'childAgent',
      ]);
    });
  });
});
