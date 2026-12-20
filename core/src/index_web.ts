/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createGoogleSearchAgent,
  GoogleSearchAgentTool,
} from './tools/google_search_agent_tool.js';
import {registerGoogleSearchAgentToolFactory} from './tools/google_search_tool.js';
import {installBrowserLogger} from './utils/logger_browser.js';

// The browser entry point installs the colour-aware browser logger, in the same
// manner as the Node entry point installs the winston-backed logger. Keeping
// this out of `utils/logger.ts` lets that module stay free of any environment
// assumptions; see https://github.com/google/adk-js/issues/611.
installBrowserLogger();
// Register the GoogleSearchAgentTool factory so bundled browser runtimes
// resolve it without a dynamic import or a static `LlmAgent` <-> `AgentTool`
// cycle.
registerGoogleSearchAgentToolFactory(
  (model) =>
    new GoogleSearchAgentTool({
      agent: createGoogleSearchAgent(model),
    }),
);

export * from './common.js';
