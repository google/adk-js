# Google API tool

## Overview

`CalendarToolset` wraps Google Calendar API operations in `GoogleApiTool` instances configured with Google OpenID Connect or service account authentication. This sample demonstrates toolset construction, tool filtering, tool name prefixing with `toolNamePrefix`, and credential configuration (including `configureSaAuth`) offline through a deterministic `BaseAgent` subclass.

## Sample Inputs

- `Show me the Google API toolset`

  _Any message works. The agent inspects `CalendarToolset` and replies with a report._

## Graph

```mermaid
graph TD
    Agent[google_api_showcase_agent] --> Toolset(CalendarToolset)
    Toolset --> GetCalendar(calendar_calendars_get)
    Toolset --> ClearCalendar(calendar_calendars_clear)
```

## Running the Sample

The sample runs offline and requires no API key, network access, or optional peer dependency. Build the workspace once, then run the exported `rootAgent` through the ADK CLI:

```bash
npm run build
npm run sample -- samples/tools/google_api_tool/agent.ts
```

`samples/` is not an npm workspace, so type-check it separately:

```bash
npm run ts:check:samples
```

## How To

**Construct a prebuilt toolset with authentication and tool filtering.** Passing `clientId`, `clientSecret`, and `toolFilter` to `new CalendarToolset({clientId, clientSecret, toolFilter})` configures credentials and narrows what `getTools()` exposes to an agent:

```ts
const toolset = new CalendarToolset({
  clientId: PLACEHOLDER_CLIENT_ID,
  clientSecret: PLACEHOLDER_CLIENT_SECRET,
  toolFilter: ['calendar_calendars_get'],
});
const tools = await toolset.getTools();
```

**Configure Google service account credentials.** Pass `serviceAccount` in the constructor options or call `configureSaAuth(serviceAccount)`:

```ts
const saToolset = new CalendarToolset({
  toolFilter: ['calendar_calendars_get'],
});
saToolset.configureSaAuth({
  useDefaultCredential: true,
  scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
});
const saTools = await saToolset.getTools();
```

**Prefix tool names.** Pass `toolNamePrefix` to give the tools of one toolset a distinct name. `getTools()` and `toolFilter` keep the unprefixed names, and `getToolsWithPrefix()`, which `LlmAgent` calls, returns the prefixed names:

```ts
const prefixedToolset = new CalendarToolset({
  toolFilter: ['calendar_calendars_get'],
  toolNamePrefix: 'work',
});
const prefixedTools = await prefixedToolset.getToolsWithPrefix();
prefixedTools.map((tool) => tool.name); // ['work_calendar_calendars_get']
```

**Attach additional HTTP headers.** Pass `additionalHeaders` to inject default headers into every tool request without overwriting operation or auth headers:

```ts
const headersToolset = new CalendarToolset({
  toolFilter: ['calendar_calendars_get'],
  additionalHeaders: {'X-Goog-User-Project': 'example-quota-project'},
});
```

## Related Guides

- [Google API tool](../../../docs/guides/tools/google_api_tool/index.md) - Converting Google Discovery specifications into `GoogleApiToolset` instances and configuring OpenID Connect or service account credentials.
- [OpenAPI tool](../../../docs/guides/tools/openapi_tool/index.md) - Turning an OpenAPI v3 document into `RestApiTool` instances with `OpenAPIToolset`.
