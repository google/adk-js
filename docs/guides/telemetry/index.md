# Telemetry

ADK opens an OpenTelemetry span for each step of a run, writes what the
framework knows about that step onto it as attributes, and emits one log record
for each model call. `maybeSetOtelProviders` is the call that sends those
spans, log records and metrics to an exporter you choose.

## Introduction

A run reaches a trace backend as a tree of spans: the turn, each agent and
workflow in it, each model call, and each tool call. The OpenTelemetry SDK
records timing and parentage on its own. It cannot know the framework context
around each step, so ADK adds it: which session and invocation the span belongs
to, which agent, model and tool, and how many tokens the model used.

The span and attribute names follow the OpenTelemetry semantic conventions for
Generative AI (version 1.44). A backend that understands those conventions can
show an ADK trace without configuration, and the `adk web` dev server reads the
same attributes to render its Trace view.

Everything a caller imports is in `@google/adk`: `maybeSetOtelProviders`, the
`OTelHooks` and `OtelExportersConfig` types, `getGcpExporters`,
`getGcpResource`, and the `TelemetryConfig` and `ContentCapturingMode` types.
The functions that write the attributes are called by the framework, and
[Limitations](#limitations) explains why they are not exported.

## Get started

Install a span processor and a log record processor once, before the agent
runs, and everything ADK emits afterwards goes through them. This example
prints each span and log record to the console, which shows the full attribute
set without a backend.

```ts
import {FunctionTool, LlmAgent, maybeSetOtelProviders} from '@google/adk';
import {
  ConsoleLogRecordExporter,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import {
  ConsoleSpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {z} from 'zod';

maybeSetOtelProviders([
  {
    spanProcessors: [new SimpleSpanProcessor(new ConsoleSpanExporter())],
    logRecordProcessors: [
      new SimpleLogRecordProcessor({exporter: new ConsoleLogRecordExporter()}),
    ],
  },
]);

const getOrderStatus = new FunctionTool({
  name: 'get_order_status',
  description: 'Looks up the delivery status of one order by its identifier.',
  parameters: z.object({orderId: z.string()}),
  execute: ({orderId}) => ({orderId, status: 'shipped'}),
});

export const rootAgent = new LlmAgent({
  name: 'order_assistant',
  model: 'gemini-flash-latest',
  instruction: 'Call get_order_status for every question that names an order.',
  tools: [getOrderStatus],
});
```

`SimpleSpanProcessor` exports each span as it ends, which suits a console or a
test. `BatchSpanProcessor` buffers spans and sends them together, which is what
a network exporter wants. The same holds for the log record processors.

## How it works

ADK names each span after the step it covers. A prompt that triggers one tool
call produces this tree:

```text
invoke_workflow order_assistant
└── invoke_agent order_assistant
    ├── generate_content gemini-flash-latest   (one log record)
    ├── execute_tool get_order_status
    └── generate_content gemini-flash-latest   (one log record)
```

The first model call returns the tool call, and the second turns the tool
response into the answer. The tool span is a sibling of the model calls, not a
child: a `generate_content` span ends at the response that reports why the model
stopped, before the agent acts on that response.

| Span                                 | Opened for                                                                                                                                                         |
| :----------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoke_workflow <name>`             | One turn, opened by the `Runner` and named after its root agent or workflow. Also each nested `Workflow` run, and the turn of an agent called through `AgentTool`. |
| `invoke_agent <name>`                | One agent's part of the turn.                                                                                                                                      |
| `generate_content <model>`           | One call to the model. None is opened when a `beforeModelCallback` answers instead.                                                                                |
| `execute_tool <name>`                | One tool call and its response.                                                                                                                                    |
| `execute_tool <name> <skill> [path]` | A skill tool call, named after the skill and the resource or script it touched.                                                                                    |
| `execute_tool (merged)`              | Parallel tool calls whose responses are merged into one event.                                                                                                     |
| `invoke_node <name>`                 | One plain node in a workflow. An agent or workflow node is traced by its own span instead.                                                                         |
| `compact_events <trigger>`           | One context compaction.                                                                                                                                            |
| `send_data`                          | Replaying session history to a live model connection in `runLive`.                                                                                                 |
| `handle_context_caching`             | Explicit context-cache lookup, reuse, or creation in `Gemini.generateContentAsync`.                                                                                |
| `create_cache`                       | Explicit Gemini cache creation in `GeminiContextCacheManager`, nested under `handle_context_caching`.                                                              |

A workflow passed to the `Runner` as its root runs inside the turn's
`invoke_workflow` span rather than opening a second one. Any other workflow
span below it carries `gen_ai.workflow.nested = true`.

### Span attributes

| Span                       | Attributes                                                                                                                                                                                                                                                                                                                                                                                                 |
| :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoke_workflow <name>`   | `gen_ai.operation.name`, `gen_ai.conversation.id` (the session id), `gen_ai.workflow.name`, and `gen_ai.workflow.nested` on a nested workflow.                                                                                                                                                                                                                                                             |
| `invoke_agent <name>`      | `gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.agent.description`, `gen_ai.conversation.id`.                                                                                                                                                                                                                                                                                                        |
| `generate_content <model>` | `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.agent.name`, `gen_ai.conversation.id`, `gen_ai.provider.name`, `gcp.vertex.agent.event_id`, `gcp.vertex.agent.invocation_id`, `gen_ai.tool.definitions`, and when known `gen_ai.request.top_p`, `gen_ai.request.max_tokens`, `gen_ai.response.finish_reasons` and the `gen_ai.usage.*` token counts. Message content is described below.          |
| `execute_tool <name>`      | `gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.tool.description`, `gen_ai.tool.type`, `gen_ai.agent.name`, `gen_ai.tool.call.id`, `gcp.vertex.agent.event_id`, and `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` when content capture includes spans. A skill tool adds `gen_ai.skill.name`, `gen_ai.skill.description`, `gen_ai.skill.resource.name` and `adk.skill.additional_tools`. |
| `execute_tool (merged)`    | `gen_ai.operation.name`, `gen_ai.tool.name` and `gen_ai.tool.description` set to `'(merged tools)'`, and `gen_ai.tool.call.id` and `gcp.vertex.agent.event_id` set to the merged event id.                                                                                                                                                                                                                 |
| `invoke_node <name>`       | `gen_ai.operation.name`, `gen_ai.conversation.id`, and `gcp.vertex.agent.associated_event_ids`, the ids of the events the node emitted.                                                                                                                                                                                                                                                                    |
| `compact_events <trigger>` | `gen_ai.operation.name`, `gen_ai.conversation.id`, `gen_ai.compaction.trigger`, and for a compaction that added a summary `gen_ai.compaction.result_event_id`, `gen_ai.compaction.event_count`, `gen_ai.compaction.start_timestamp` and `gen_ai.compaction.end_timestamp`.                                                                                                                                 |
| `send_data`                | `gcp.vertex.agent.invocation_id`, `gcp.vertex.agent.event_id`, and `gcp.vertex.agent.data`, the replayed `Content[]` as JSON (or `'{}'` when suppressed via `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` or `RunConfig.telemetry.captureMessageContent`).                                                                                                                                                        |
| `handle_context_caching`   | `cache_action` (`'active_cache'` or `'fingerprint_only'`), and `cache_name` when an active cache is reused or created.                                                                                                                                                                                                                                                                                    |
| `create_cache`             | `cache_contents_count`, `model`, `ttl_seconds`, and `cache_name` when explicit cache creation succeeds with a validated cache name.                                                                                                                                                                                                                                                                         |

A few values follow rules worth knowing when you query them:

- `gen_ai.provider.name` is `gcp.gemini`, or `gcp.vertex_ai` when
  `GOOGLE_GENAI_USE_ENTERPRISE` (or the older `GOOGLE_GENAI_USE_VERTEXAI`) is
  set. A model id of the form `<provider>/<model>` reports its provider.
- `gen_ai.usage.input_tokens` adds the prompt tokens and the tokens of
  server-side tool results. `gen_ai.usage.output_tokens` adds the candidate and
  reasoning tokens. A count the model did not report is left out.
- `gen_ai.response.finish_reasons` is a one-element array holding the finish
  reason in lower case, such as `['stop']`.
- `gen_ai.tool.type` is the tool's class name, such as `FunctionTool`.
- A failure sets the span status to ERROR. A tool span also gets `error.type`,
  for an error the tool throws and for one it reports in its response through
  an `errorType` or `error_code` field. The status message is the error type,
  never the error text.

### The model call log record

Each model call emits one log record with the event name
`gen_ai.client.inference.operation.details`, while its `generate_content` span
is still open, so the record carries that span's trace and span ids. Its body is
empty; the details are attributes:

- the span's `gen_ai.agent.name`, `gen_ai.conversation.id`,
  `gen_ai.provider.name`, `gcp.vertex.agent.event_id` and
  `gcp.vertex.agent.invocation_id`;
- `gen_ai.response.finish_reasons` and the `gen_ai.usage.*` token counts;
- `gen_ai.tool.definitions`;
- when content capture includes events, `gen_ai.input.messages`,
  `gen_ai.system_instructions`, `gen_ai.output.messages` and `user.id`.

Exactly one record is emitted per call, also when the call fails or the caller
stops reading the response stream early.

### Capturing message content

`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` decides where message
content goes. The value is read case-insensitively when each step starts.

| Value                         | Content on the log record | Content on spans |
| :---------------------------- | :------------------------ | :--------------- |
| unset, `NO_CONTENT`, or other | no                        | no               |
| `EVENT_ONLY`, `true`, `1`     | yes                       | no               |
| `SPAN_ONLY`                   | no                        | yes              |
| `SPAN_AND_EVENT`              | yes                       | yes              |

For live-mode `send_data` spans, `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`
controls `gcp.vertex.agent.data`. Unlike
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`, it defaults to on for
backward compatibility: setting it to `'false'` or `'0'` (ignoring case and
surrounding whitespace) records `'{}'` instead of the serialized `Content[]`.
When `RunConfig.telemetry.captureMessageContent` is set and
`ADK_TELEMETRY_IGNORE_RUN_CONFIG` is not enabled, that per-run mode overrides
`ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` (`'SPAN_ONLY'` and `'SPAN_AND_EVENT'`
capture content; `'NO_CONTENT'` and `'EVENT_ONLY'` record `'{}'`).

Message content is the user's prompt, the system instruction, the model's
answer, the tool parameter schemas inside `gen_ai.tool.definitions`, and the
arguments and result of each tool call. Without content capture
`gen_ai.tool.definitions` still lists each tool's name and description. The
`user.id` of the session is personal data too, so it goes only on the log record
and only when content capture includes events; it is never set on a span.

ADK keeps a few things out even when content is captured: the bytes of inline
data parts (only the MIME type is recorded), and the secret fields of anything
shaped like an auth credential in a tool result.

A trace or log backend usually sits behind a different trust boundary from the
application, with different retention and a wider audience, so exporting the
content there is a decision to make rather than a default to accept.

### Experimental telemetry

Some attributes are experimental and may change. `ADK_EXPERIMENTAL_TELEMETRY`
set to `true` or `1` turns all of them on, and
`ADK_EXPERIMENTAL_TELEMETRY_FEATURES` turns on the features it names, as a
comma-separated list of `skills`, `workflow`, `context_cache`, `grounding`,
`mcp`, `token_usage` and `compaction`. In this release the `grounding` feature
adds `adk.experimental.grounding.*` attributes to a `generate_content` span
whose response used a built-in grounding tool.

### The MCP HTTP exchange record

With the experimental `mcp` feature on, each HTTP response that a streamable
HTTP or SSE MCP transport receives emits one DEBUG log record with the event
name `adk.experimental.mcp.http.client.response.end`. The record carries the
span that was active when the request was sent: `execute_tool` for a tool
call, and `invoke_agent` for tool listing. Only the environment turns it on,
because the transport does not know which run sent the request; the per-run
overrides below do not apply to it.

The attributes are `http.request.method`, `url.full`,
`http.response.status_code`, `server.address`, `server.port` (when the URL names
a port), `mcp.session.id`, `mcp.protocol.version`, and `error.type` (the status
code) for a status of 400 or higher.

| Variable                                                    | Effect                                                                       |
| :---------------------------------------------------------- | :--------------------------------------------------------------------------- |
| `ADK_CAPTURE_MCP_HTTP_BODIES`                               | `true` or `1` records the request and response bodies. Otherwise `<elided>`. |
| `OTEL_INSTRUMENTATION_HTTP_CAPTURE_HEADERS_CLIENT_REQUEST`  | Request headers to record, as comma-separated regular expressions.           |
| `OTEL_INSTRUMENTATION_HTTP_CAPTURE_HEADERS_CLIENT_RESPONSE` | Response headers to record, in the same form.                                |

A header pattern must match the whole header name, ignoring case, and a header
is recorded as `http.request.header.<name>` or `http.response.header.<name>`.
No header is recorded unless a pattern names it.

MCP payloads often carry user data and tool results, so bodies are off by
default and are a separate decision from GenAI content capture. Even when they
are on, ADK keeps these out of the record:

- the values of `authorization`, `cookie`, `set-cookie`, `proxy-authorization`,
  `api-key`, `x-api-key` and `x-goog-api-key`, which are recorded as
  `<redacted>` even when a pattern names them;
- user name and password in the URL, and every query value, which becomes
  `REDACTED`;
- the body of an event stream response, recorded as `<SSE stream>`, because the
  stream does not end;
- anything after the first 1000 characters of a body, which ends in
  `... [truncated]`.

The transport receives each response as soon as it arrives. ADK reads a copy of
the body in the background, and a failure to write the record is logged, never
thrown. A `fetch` you set in `transportOptions.fetch` still sends the requests.
A `fetch` set in the SSE transport's `eventSourceInit` opens the event stream
without passing through ADK, so that request is not reported.

### Per-run overrides

`RunConfig.telemetry` changes the telemetry of one run without changing the
environment, for example to capture content for a single tenant. It is
experimental. Each field overrides its corresponding environment variable(s),
and a field left unset falls back to the environment.

| Field                           | Overrides                                                                                                        |
| :------------------------------ | :--------------------------------------------------------------------------------------------------------------- |
| `captureMessageContent`         | `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` (and `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` on `send_data`) |
| `adkExperimentalTelemetryOptIn` | `ADK_EXPERIMENTAL_TELEMETRY`                                                                                     |
| `experimentalFeaturesOptIn`     | `ADK_EXPERIMENTAL_TELEMETRY_FEATURES`                                                                            |

`adkExperimentalTelemetryOptIn: false` turns every experimental feature off for
the run, also the ones the environment names. `experimentalFeaturesOptIn`
enables exactly the features it lists; a list with no recognized feature falls
back to the environment.

```ts
for await (const event of runner.runAsync({
  userId,
  sessionId,
  newMessage,
  runConfig: {
    telemetry: {
      captureMessageContent: 'SPAN_ONLY',
      experimentalFeaturesOptIn: ['workflow', 'token_usage'],
    },
  },
})) {
  // ...
}
```

An operator who must keep the environment in charge sets
`ADK_TELEMETRY_IGNORE_RUN_CONFIG` to `true` or `1`. Every `RunConfig.telemetry`
field is then ignored.

## Configuration options

`maybeSetOtelProviders(otelHooksToSetup, otelResource)` takes a list of hooks
and an optional resource.

| Option                          | Type                   | Default                    | Description                          |
| :------------------------------ | :--------------------- | :------------------------- | :----------------------------------- |
| `otelHooksToSetup`              | `OTelHooks[]`          | `[]`                       | Processors and readers to install.   |
| `otelResource`                  | `Resource`             | an empty detected resource | Resource attributes on every signal. |
| `OTelHooks.spanProcessors`      | `SpanProcessor[]`      | none                       | Where spans go.                      |
| `OTelHooks.metricReaders`       | `MetricReader[]`       | none                       | Where metrics go.                    |
| `OTelHooks.logRecordProcessors` | `LogRecordProcessor[]` | none                       | Where log records go.                |

A provider is created only for a signal that ends up with at least one
processor or reader, so passing span processors alone leaves metrics and logs
alone.

The function does not replace a provider that is already registered globally,
because OpenTelemetry refuses a second global registration. That makes it safe
to call from a library, and it has one consequence worth knowing before you
debug a silent exporter: under `adk web` the dev server registers its own
provider before it loads your agent, so a processor your agent file installs
never receives a span. Read the Trace view in that case.

`maybeSetOtelProviders` also adds an OTLP HTTP exporter per signal when the
matching environment variable is set, so a deployment can turn on export
without a code change.

| Variable                              | Adds                               |
| :------------------------------------ | :--------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`         | An exporter for all three signals. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`  | A span exporter.                   |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | A metric reader.                   |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`    | A log record exporter.             |

`@google/adk` declares `@opentelemetry/api` and `@opentelemetry/api-logs` as
peer dependencies, and `@google/adk-integrations` declares `@opentelemetry/api`
as a peer dependency, so the application and ADK share one global OpenTelemetry
API registry. npm 7+ installs these peer dependencies automatically; package
managers that do not auto-install peers require installing them directly.

When `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, or
span content capture (`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` set
to `SPAN_ONLY` or `SPAN_AND_EVENT`) is configured with no active
`TracerProvider` registered, ADK logs a one-time warning suggesting
`maybeSetOtelProviders()` or checking that only one copy of
`@opentelemetry/api` is installed.

### Sending log records

ADK writes its log records through the global `LoggerProvider` of the
OpenTelemetry Logs API. The application owns that provider: ADK never creates
one, and it looks the provider up when it emits each record, so a provider
registered after ADK is imported still receives every record. A run with no
provider registered emits nothing.

One way to register the provider is `maybeSetOtelProviders`, with log record
processors in its hooks or with `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (or
`OTEL_EXPORTER_OTLP_ENDPOINT`) set:

```ts
import {maybeSetOtelProviders} from '@google/adk';
import {OTLPLogExporter} from '@opentelemetry/exporter-logs-otlp-http';
import {BatchLogRecordProcessor} from '@opentelemetry/sdk-logs';

maybeSetOtelProviders([
  {
    logRecordProcessors: [
      new BatchLogRecordProcessor({exporter: new OTLPLogExporter()}),
    ],
  },
]);
```

The other is to create the provider yourself and register it with the Logs
API:

```ts
import {logs} from '@opentelemetry/api-logs';
import {
  ConsoleLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';

const loggerProvider = new LoggerProvider({
  processors: [
    new SimpleLogRecordProcessor({exporter: new ConsoleLogRecordExporter()}),
  ],
});
logs.setGlobalLoggerProvider(loggerProvider);
```

ADK's records use the instrumentation scope `gcp.vertex.agent`, with the ADK
version and the schema URL `https://opentelemetry.io/schemas/1.44.0`.

## Advanced applications

`getGcpExporters` exports traces, metrics, and logs to Google Cloud via
`https://telemetry.googleapis.com/v1/{traces,metrics,logs}` using OTLP over
HTTP. `getGcpResource` detects Google Cloud resource labels for the deployment.

```ts
import {
  getGcpExporters,
  getGcpResource,
  maybeSetOtelProviders,
} from '@google/adk';

const gcpHooks = await getGcpExporters({
  enableTracing: true,
  enableMetrics: true,
  enableLogging: true,
});
const gcpResource = await getGcpResource();
maybeSetOtelProviders([gcpHooks], gcpResource);
```

| `OtelExportersConfig` field | Default     | Effect in `getGcpExporters`                                                                    |
| :-------------------------- | :---------- | :--------------------------------------------------------------------------------------------- |
| `enableTracing`             | `false`     | Sends traces via OTLP to `telemetry.googleapis.com`.                                           |
| `enableMetrics`             | `false`     | Sends metrics via OTLP every 5 seconds, or from the request path on Vertex AI Agent Engine.    |
| `enableLogging`             | `false`     | Sends logs via `GCPBatchLogRecordProcessor`.                                                   |
| `projectId`                 | `undefined` | Project ID override for export.                                                                |

`getGcpExporters` authenticates requests using `google-auth-library` with the
`https://www.googleapis.com/auth/cloud-platform` scope. When project resolution
fails, it logs a warning and returns empty hooks.

### Request-driven export on Agent Runtime

On Vertex AI Agent Engine (`GOOGLE_CLOUD_AGENT_ENGINE_ID` set), CPU is throttled
between requests, so background export timers can be delayed or dropped. When no
SDK `MeterProvider` is already installed, `getGcpExporters({enableMetrics: true})`
returns a request-driven metric reader with no background timer (respecting a
minimum spacing floor from
`GOOGLE_CLOUD_AGENT_ENGINE_METRICS_COLLECTION_INTERVAL_FLOOR_MS`, default
`5000` ms, and a guidepost interval from `OTEL_METRIC_EXPORT_INTERVAL`, default
`60000` ms).

The ADK API server installs request hooks automatically when cloud export is
enabled on Agent Engine. Custom servers using `getGcpExporters` and
`maybeSetOtelProviders` on Agent Engine must wrap each request with
`agentRuntimeRequestHooks(gcpHooks)`—calling `onRequestStart()` when a request
arrives and awaiting `onRequestEnd()` before completing the response—to drive
metric collection and flush span and log processors while the request holds CPU:

```ts
import {
  agentRuntimeRequestHooks,
  getGcpExporters,
  getGcpResource,
  maybeSetOtelProviders,
} from '@google/adk';

const gcpHooks = await getGcpExporters({
  enableTracing: true,
  enableMetrics: true,
  enableLogging: true,
});
const gcpResource = await getGcpResource();
maybeSetOtelProviders([gcpHooks], gcpResource);
const requestHooks = agentRuntimeRequestHooks(gcpHooks);
```

### Cloud Logging and log names

`GCPBatchLogRecordProcessor` keeps log names stable in Google Cloud Logging. By
default, records write to the `adk-otel` log. You can override this name with a
non-empty `GCP_DEFAULT_LOG_NAME` environment variable.

On Vertex AI Agent Engine, records write to the single stdout log:
`aiplatform.googleapis.com/reasoning_engine_stdout`. The processor sets the
`event.name` attribute from the record event name, and clears `eventName` on
Agent Engine. Monitored resource attributes are attached to the log record, and
`service.version` is copied to record labels.

### Endpoints and mTLS

OTLP exporters send requests to `https://telemetry.googleapis.com`. You can
configure mutual TLS (mTLS) endpoints with these environment variables:

| Variable                            | Values                    | Description                                |
| :---------------------------------- | :------------------------ | :----------------------------------------- |
| `GOOGLE_API_USE_CLIENT_CERTIFICATE` | `true`, `false`           | Enables client certificate authentication. |
| `GOOGLE_API_USE_MTLS_ENDPOINT`      | `auto`, `always`, `never` | Controls whether to use mTLS endpoints.    |

When `GOOGLE_CLOUD_AGENT_ENGINE_ENABLE_TELEMETRY` is set, exporters add the
`Vertex-Agent-Engine` User-Agent header.

### Resource detection

`getGcpResource(projectId?)` constructs an OpenTelemetry `Resource` by merging
attributes in precedence order:

1. Common deployment attributes: `service.instance.id`, `gcp.project_id`, and
   `cloud.account.id`.
2. Agent Engine attributes: `cloud.platform` (`gcp.agent_engine`),
   `service.name`, and `cloud.resource_id`.
3. OpenTelemetry environment detector attributes from `OTEL_SERVICE_NAME` and
   `OTEL_RESOURCE_ATTRIBUTES`.
4. Platform detector attributes for GKE and Cloud Run.
5. Agent Registry Uniform Resource Name (URN) enrichment on `gen_ai.main_agent.id`.

When resolving project numbers for URN reconstruction, ADK queries the Cloud
Resource Manager API. This lookup requires the `resourcemanager.projects.get`
permission. Successful lookups are cached in memory.

## Limitations

`core/src/telemetry/api/instrumentation.ts` is not exported from `@google/adk`,
so `recordInference`, `recordToolExecution` and other scope functions cannot be
imported. The framework calls them when opening spans, and the resulting
attributes form the contract.

Google Cloud export uses built-in OTLP HTTP exporters. You do not need separate
Cloud Trace or Cloud Monitoring exporter packages.

A trace call never throws. Serialized tool call arguments and payloads use
`JSON.stringify`, which preserves non-ASCII Unicode characters directly without
`\uXXXX` escaping. A payload that `JSON.stringify` rejects, such as one holding
a cycle, is recorded as `'<not serializable>'`. An unserializable tool result
costs one attribute rather than the run. A `BigInt` value does not reject the
payload: it is replaced inline with `'<not serializable>'` and the rest of the
payload is kept. A trace call made with no active span does nothing.

`maybeSetOtelProviders` and `agentRuntimeRequestHooks` are marked experimental
in their documentation, so their signatures may change.

## Related samples

- [`samples/telemetry/`](../../../samples/telemetry/README.md) - One traced tool call, with its spans and log records printed to the console.
