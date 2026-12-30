# Changelog

## [2.8.0](https://github.com/google/adk-js/compare/integrations-v2.7.0...integrations-v2.8.0) (2026-12-30)


### Features

* add TransferToAgentTool and fix VertexAiSearchTool debug logging ([#1706](https://github.com/google/adk-js/issues/1706)) ([7458edb](https://github.com/google/adk-js/commit/7458edb7e61a273856c1d672793cdddcb5cb5eee))
* **bigquery:** add jobLabels support to BigQueryToolConfig ([#1700](https://github.com/google/adk-js/issues/1700)) ([03c28a6](https://github.com/google/adk-js/commit/03c28a6a7219d8a69a37066d8378ff02e82a3e37))
* **integrations:** add Spanner vector store similarity search ([#1703](https://github.com/google/adk-js/issues/1703)) ([7b00320](https://github.com/google/adk-js/commit/7b003209455d511c2a0fb86d670ddb9a13e9c9a7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.7.0 to ^2.8.0

## [2.7.0](https://github.com/google/adk-js/compare/integrations-v2.6.0...integrations-v2.7.0) (2026-12-18)


### Features

* **integrations:** add BigQuery maximumBytesBilled config and job labels ([#1650](https://github.com/google/adk-js/issues/1650)) ([31929d7](https://github.com/google/adk-js/commit/31929d70795a8f03c2419e47f784d1ee791af06d))
* **integrations:** add get_job_info and detect_anomalies tools ([#1638](https://github.com/google/adk-js/issues/1638)) ([c66d157](https://github.com/google/adk-js/commit/c66d157715e999cc3be7886013d7376ccc6d59af))
* **models:** add 429 guidance, Anthropic content extraction, and live logging ([#1659](https://github.com/google/adk-js/issues/1659)) ([550ea4c](https://github.com/google/adk-js/commit/550ea4cea7fdc8973f15dbc291bd370fa25a58fd))
* **plugins:** forward BigQuery analytics close timeout and require AGENT_STARTING in eval views ([#1663](https://github.com/google/adk-js/issues/1663)) ([82f8ebb](https://github.com/google/adk-js/commit/82f8ebba08320b5ddc0c812f5d2d355b148bc3ab))


### Bug Fixes

* eliminate Windows NTFS fs.rm and Date.now races ([#1678](https://github.com/google/adk-js/issues/1678)) ([91d87e8](https://github.com/google/adk-js/commit/91d87e8c95c99f91978228609953b89bd638a856))
* **integrations:** harden BigQuery, Spanner, and Bigtable resource and model validation ([#1606](https://github.com/google/adk-js/issues/1606)) ([5e2ecd0](https://github.com/google/adk-js/commit/5e2ecd0d287022092804e287acc82775a9b29d20))
* **telemetry:** move @opentelemetry/api to peerDependencies and warn on missing TracerProvider ([#1676](https://github.com/google/adk-js/issues/1676)) ([bf99b44](https://github.com/google/adk-js/commit/bf99b440348ddbfb33bc8708fbbae22f361ca17e))
* **tools:** align Gemini 1.x error wording and add tool schema and CrewAI tests ([#1636](https://github.com/google/adk-js/issues/1636)) ([a36e2bb](https://github.com/google/adk-js/commit/a36e2bb3ff35394cc829e3a29e393c19a3c046f1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.6.0 to ^2.7.0

## [2.6.0](https://github.com/google/adk-js/compare/integrations-v2.5.0...integrations-v2.6.0) (2026-12-10)


### Features

* add realtime caches, RestApiTool User-Agent, McpTool exports, and AgentTool fix ([#1471](https://github.com/google/adk-js/issues/1471)) ([f5f2d2a](https://github.com/google/adk-js/commit/f5f2d2a7f38146239d87ae9fb762b11ef1aafda0))
* **bigquery:** add config options and forecast tool ([#1485](https://github.com/google/adk-js/issues/1485)) ([c131628](https://github.com/google/adk-js/commit/c1316283de92f76776153c6a9d20304007543f27))
* **integrations:** add askDataInsights tool and maxQueryResultRows config ([#1357](https://github.com/google/adk-js/issues/1357)) ([daa8dcc](https://github.com/google/adk-js/commit/daa8dcc6038a16863c5ba42a5ed1581e064eb104))
* **integrations:** add BigQuery dry_run and analyze_contribution ([#1546](https://github.com/google/adk-js/issues/1546)) ([f326cb4](https://github.com/google/adk-js/commit/f326cb4efebd8b2baae559bddede21cdc19785b2))
* **integrations:** add Cloud Bigtable toolset and tools ([#1461](https://github.com/google/adk-js/issues/1461)) ([1fecf43](https://github.com/google/adk-js/commit/1fecf437af0826854c09e65370ab5b5c24ad25a7))
* **integrations:** add Cloud Spanner toolset ([#1424](https://github.com/google/adk-js/issues/1424)) ([4106f5b](https://github.com/google/adk-js/commit/4106f5b79de6edb0813e47825370b2641b171cd0))
* **integrations:** add prompt caching breakpoints to AnthropicLlm and Claude ([#1533](https://github.com/google/adk-js/issues/1533)) ([c61dedf](https://github.com/google/adk-js/commit/c61dedf95e56eef90580734be5edda75b722eb6e))
* **integrations:** add Spanner similarity_search tool ([#1488](https://github.com/google/adk-js/issues/1488)) ([f25a845](https://github.com/google/adk-js/commit/f25a845641c158fb5aaf361a30920fa23aff386e))
* **integrations:** add token streaming and usage metadata to AnthropicLlm and Claude ([#1529](https://github.com/google/adk-js/issues/1529)) ([14401d2](https://github.com/google/adk-js/commit/14401d2c1d66904fa157de8d5dbb338d8e908206))
* **integrations:** add WriteMode.PROTECTED to BigQuery execute_sql ([#1318](https://github.com/google/adk-js/issues/1318)) ([5389c26](https://github.com/google/adk-js/commit/5389c26dfdc8bda1f2866410fa2cc9217a041e03))
* **integrations:** consolidate BigQuery tools onto GoogleTool and settings ([#1422](https://github.com/google/adk-js/issues/1422)) ([f2bc0ae](https://github.com/google/adk-js/commit/f2bc0aeffc283434801cc0f8d0c4dd3dd15c0871))
* **models:** convert image and code execution parts for Claude ([#1324](https://github.com/google/adk-js/issues/1324)) ([3ed0fb9](https://github.com/google/adk-js/commit/3ed0fb9a27d42d5fe013f5cdf595449579f0bdc6))
* **spanner:** add executeSpannerQuery for template and parameterized SQL ([#1538](https://github.com/google/adk-js/issues/1538)) ([afa6142](https://github.com/google/adk-js/commit/afa61423f4015b505910d337871459cf3ccc9ce3))
* **tools:** support null/void return schemas on Vertex AI ([#1340](https://github.com/google/adk-js/issues/1340)) ([199243d](https://github.com/google/adk-js/commit/199243dd7ad9cff94defd2b1d0ddc903d0fc04f8))


### Bug Fixes

* **auth:** move auth and credential keys to internal state namespace ([#1452](https://github.com/google/adk-js/issues/1452)) ([33afc47](https://github.com/google/adk-js/commit/33afc4735537739fbbd359acd9311472f85c5ba4))
* **core:** align credential lifecycle and security validators with adk-python ([#1594](https://github.com/google/adk-js/issues/1594)) ([caebf0f](https://github.com/google/adk-js/commit/caebf0fa4646954f4aff11b8de41c7851672206b))
* **core:** fix validation regressions and require browser opt-in for outbound url ssrf checks ([#1581](https://github.com/google/adk-js/issues/1581)) ([b7bea04](https://github.com/google/adk-js/commit/b7bea041538cd93b3a25f56b2e5416662c0ac435))
* guard dev and integrations object maps against prototype keys ([#1441](https://github.com/google/adk-js/issues/1441)) ([46feb21](https://github.com/google/adk-js/commit/46feb21b7dc708b109c117abf4494f1979153f56))
* **integrations:** declare zod, test @langchain/core interop, and fix tool adapters ([#1372](https://github.com/google/adk-js/issues/1372)) ([eb81429](https://github.com/google/adk-js/commit/eb814297ae364ad284f58e7d6c8a365489b405fd))
* **integrations:** fix BigQuery config and project resolution and Bigtable abort handling ([#1574](https://github.com/google/adk-js/issues/1574)) ([f44889c](https://github.com/google/adk-js/commit/f44889c2850ee24865ea03f32a668949cbdc4251))
* **integrations:** fix BigQuery SDK options and analytics part_attributes JSON ([#1371](https://github.com/google/adk-js/issues/1371)) ([d19b346](https://github.com/google/adk-js/commit/d19b346aa24f952fe5d3fc2d499f8b190f6c3fd6))
* **integrations:** harden BigQuery validation, OAuth token endpoint checks, and Anthropic tool IDs ([#1467](https://github.com/google/adk-js/issues/1467)) ([470a49c](https://github.com/google/adk-js/commit/470a49c89a358679f0a4d220b83ffefc229b46eb))
* **integrations:** prevent anthropic tool id collisions and validate spanner ids ([#1541](https://github.com/google/adk-js/issues/1541)) ([8dfb102](https://github.com/google/adk-js/commit/8dfb102e33bc2922af09981c3b17817b1ee533ca))
* **integrations:** remove coroutine and func runner fallbacks from LangchainTool ([#1366](https://github.com/google/adk-js/issues/1366)) ([6c7e433](https://github.com/google/adk-js/commit/6c7e4331af5533ceced5e2456a42277e01537b93))
* **integrations:** support async Anthropic SDK auth and language-tagged code fences ([#1370](https://github.com/google/adk-js/issues/1370)) ([b0914df](https://github.com/google/adk-js/commit/b0914df9c43a45f5319f5f88357a4cd582f4e2b7))
* **models:** consolidate tool declarations, close Gemini streams, and normalize Anthropic schemas ([#1419](https://github.com/google/adk-js/issues/1419)) ([b71515c](https://github.com/google/adk-js/commit/b71515c0fa86cbcbb49f7cc73fe60098279d7d32))
* **models:** track transient user contents across continuation and cache breakpoints ([#1582](https://github.com/google/adk-js/issues/1582)) ([ea8d452](https://github.com/google/adk-js/commit/ea8d452a8f9f3ee037870e3928184ecd08895944))
* **security:** enforce caller state boundaries and isolate internal state ([#1455](https://github.com/google/adk-js/issues/1455)) ([5a3fc60](https://github.com/google/adk-js/commit/5a3fc60568133af2c0601b973a9dd5112a4b1052))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.5.0 to ^2.6.0

## [2.5.0](https://github.com/google/adk-js/compare/integrations-v2.4.0...integrations-v2.5.0) (2026-11-12)


### Features

* **integrations:** add AnthropicLlm for the Anthropic API and make Claude extend it ([#1140](https://github.com/google/adk-js/issues/1140)) ([53c6ba6](https://github.com/google/adk-js/commit/53c6ba6b767c7917365658f091756ffced0ea866))
* **integrations:** add BigQuery agent analytics plugin ([#1134](https://github.com/google/adk-js/issues/1134)) ([46d51d3](https://github.com/google/adk-js/commit/46d51d3f1414d37e38c98924879db9bea20a17e7))
* **integrations:** add BigQuery toolset to @google/adk-integrations ([#1193](https://github.com/google/adk-js/issues/1193)) ([d1afe11](https://github.com/google/adk-js/commit/d1afe11605eea1d6a03339f0609a4f50ef564381))
* **integrations:** add WriteMode and BigQueryToolConfig for BigQuery tools ([#1292](https://github.com/google/adk-js/issues/1292)) ([390b010](https://github.com/google/adk-js/commit/390b010b65c076c76b7f0e99832aa7633c97a184))
* **integrations:** support extended thinking on Claude and skip thought and empty parts ([#1160](https://github.com/google/adk-js/issues/1160)) ([fb66257](https://github.com/google/adk-js/commit/fb66257a976959ec14792989d42a4bceee81a5fe))
* port adk-python v1.1.1 changes to agents, auth, code_executors (+12 more) ([#1190](https://github.com/google/adk-js/issues/1190)) ([d22e6de](https://github.com/google/adk-js/commit/d22e6de31b4b2e7ec34cd77402b2e751e89b6fb1))
* port adk-python v1.2.1 changes to models and sessions ([#1196](https://github.com/google/adk-js/issues/1196)) ([5678529](https://github.com/google/adk-js/commit/5678529664a5793b122831f031889525822c3398))


### Bug Fixes

* **core:** invoke plugin beforeAgentCallback and afterAgentCallback ([#1137](https://github.com/google/adk-js/issues/1137)) ([2fea9df](https://github.com/google/adk-js/commit/2fea9dfd26b96e05292d4c6e228731cd67b11831))
* **integrations:** fix LangchainTool and CrewaiTool type compatibility and schema handling ([#1273](https://github.com/google/adk-js/issues/1273)) ([263cc0e](https://github.com/google/adk-js/commit/263cc0e2dc0d2f12be9964f6ec143ab2b5a0c72b))
* **integrations:** order browser export condition and types in package.json ([#1265](https://github.com/google/adk-js/issues/1265)) ([059a9f3](https://github.com/google/adk-js/commit/059a9f3f83c98d92497730ef65dee099a38305c8))
* **workflow:** wait for the runner to store node events (adk-python parity) ([#978](https://github.com/google/adk-js/issues/978)) ([a25cd30](https://github.com/google/adk-js/commit/a25cd300fd85b59ee02be0515ea8ef888f8cdebc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.4.0 to ^2.5.0

## [2.4.0](https://github.com/google/adk-js/compare/integrations-v2.3.0...integrations-v2.4.0) (2026-10-28)

### Features

- **integrations:** add the Claude model on Vertex AI ([#1125](https://github.com/google/adk-js/issues/1125)) ([f882b34](https://github.com/google/adk-js/commit/f882b34ad57d24e911324dcda124499cfb726381))

### Bug Fixes

- **integrations:** honor maxOutputTokens, set finishReason and sanitize tool ids on Claude ([#1139](https://github.com/google/adk-js/issues/1139)) ([cfb4764](https://github.com/google/adk-js/commit/cfb4764c1b51536ea39577abfe7dfd2e8df15a79))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.3.0 to ^2.4.0

## [2.3.0](https://github.com/google/adk-js/compare/integrations-v2.2.0...integrations-v2.3.0) (2026-10-13)

### Miscellaneous Chores

- **integrations:** Synchronize adk versions

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.2.0 to ^2.3.0

## [2.2.0](https://github.com/google/adk-js/compare/integrations-v2.1.0...integrations-v2.2.0) (2026-09-30)

### Miscellaneous Chores

- **integrations:** Synchronize adk versions

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.1.0 to ^2.2.0

## [2.1.0](https://github.com/google/adk-js/compare/integrations-v2.0.0...integrations-v2.1.0) (2026-09-14)

### Miscellaneous Chores

- **integrations:** Synchronize adk versions

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.0.0 to ^2.1.0

## [2.0.0](https://github.com/google/adk-js/compare/integrations-v1.6.0...integrations-v2.0.0) (2026-08-20)

### Bug Fixes

- resolve the browser export condition in core and integrations ([#618](https://github.com/google/adk-js/issues/618)) ([0f9f73d](https://github.com/google/adk-js/commit/0f9f73d4fc0577f1ed8d474451e53d4a2ca2f720))
- **skills:** materialize script output into a dedicated dir, not process.cwd() ([#620](https://github.com/google/adk-js/issues/620)) ([2ea08cf](https://github.com/google/adk-js/commit/2ea08cf8ba5fca65d678cdabecbf78713fee4106))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.6.0 to ^2.0.0

## [1.6.0](https://github.com/google/adk-js/compare/integrations-v1.5.0...integrations-v1.6.0) (2026-08-05)

### Miscellaneous Chores

- **integrations:** Synchronize adk versions

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.5.0 to ^1.6.0

## [1.5.0](https://github.com/google/adk-js/compare/integrations-v1.4.0...integrations-v1.5.0) (2026-07-29)

### Miscellaneous Chores

- **integrations:** Synchronize adk versions

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.4.0 to ^1.5.0

## [1.4.0](https://github.com/google/adk-js/compare/integrations-v1.3.0...integrations-v1.4.0) (2026-07-20)

### Features

- **integrations:** create new top-level integrations package ([#449](https://github.com/google/adk-js/issues/449)) ([a65d05f](https://github.com/google/adk-js/commit/a65d05fff901565b981f4f38d58b64fb1750812d))

### Miscellaneous Chores

- release 1.0.0 ([84f886e](https://github.com/google/adk-js/commit/84f886e1ac8b3e9a7807a184257444fd0b15e1af))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.3.0 to ^1.4.0
