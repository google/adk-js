# Changelog

## [2.8.0](https://github.com/google/adk-js/compare/adk-v2.7.0...adk-v2.8.0) (2026-12-30)


### Features

* **a2a:** add a2aRequestMetaProvider to RemoteA2AAgent ([#1692](https://github.com/google/adk-js/issues/1692)) ([ab47817](https://github.com/google/adk-js/commit/ab47817f4913bb9c26ae5782f5533ca1a729c8e8))
* add MCP retryOnErrors and OpenAPI default parameter naming ([#1704](https://github.com/google/adk-js/issues/1704)) ([bb1061f](https://github.com/google/adk-js/commit/bb1061fd53b3bc33d4a075956f89a55a98ddcd49))
* add TransferToAgentTool and fix VertexAiSearchTool debug logging ([#1706](https://github.com/google/adk-js/issues/1706)) ([7458edb](https://github.com/google/adk-js/commit/7458edb7e61a273856c1d672793cdddcb5cb5eee))
* **agents:** warn on duplicate agent names in agent trees ([#1707](https://github.com/google/adk-js/issues/1707)) ([2872757](https://github.com/google/adk-js/commit/28727573a375f4cd8d1843a54e2bfabf8b113a3f))
* **cli:** add local .adk storage helpers and harden log symlinks ([#1690](https://github.com/google/adk-js/issues/1690)) ([b0f884a](https://github.com/google/adk-js/commit/b0f884a887ad674cd3d1f87afbce43e07f36b346))
* **core:** add eval client label, Claude resolve hint, and streaming call fixes ([#1705](https://github.com/google/adk-js/issues/1705)) ([35b2e80](https://github.com/google/adk-js/commit/35b2e80eee259a7545328d2b6c35ac93803c30e5))
* **runner:** close plugins on runner shutdown and add pluginCloseTimeoutMs ([#1691](https://github.com/google/adk-js/issues/1691)) ([6a2970a](https://github.com/google/adk-js/commit/6a2970a4211950abb1b9c895bc659681833e0728))


### Bug Fixes

* **flows:** log unmatched function responses and add flow tests and guide updates ([#1687](https://github.com/google/adk-js/issues/1687)) ([119b7c0](https://github.com/google/adk-js/commit/119b7c06f562353a516192ce67cdab5530a88121))

## [2.7.0](https://github.com/google/adk-js/compare/adk-v2.6.0...adk-v2.7.0) (2026-12-18)


### Features

* **a2a:** add custom request and event converters and in-progress thoughts ([#1618](https://github.com/google/adk-js/issues/1618)) ([a354bcf](https://github.com/google/adk-js/commit/a354bcfc46ce9b68ee254833495d7372222cb46e))
* add EventActions.rewindBeforeInvocationId and span content controls ([#1564](https://github.com/google/adk-js/issues/1564)) ([f08b049](https://github.com/google/adk-js/commit/f08b0491ecfb5374ab7f952767e3e7b3f0d82af9))
* **agents:** add McpInstructionProvider, RunConfig.customMetadata, and agent-not-found diagnostics ([#1640](https://github.com/google/adk-js/issues/1640)) ([9ac46ee](https://github.com/google/adk-js/commit/9ac46ee72548aa7d14dbe82c9ed0b194e38af310))
* **artifacts:** add artifact URI utilities and align service metadata ([#1563](https://github.com/google/adk-js/issues/1563)) ([5d8b746](https://github.com/google/adk-js/commit/5d8b74696f3a20823e5dd629bf86869371d6fa1a))
* **artifacts:** scope FileArtifactService by app with atomic staging and refs ([#1648](https://github.com/google/adk-js/issues/1648)) ([a080cf7](https://github.com/google/adk-js/commit/a080cf72e30a5f4afb3b2b8d2346e13cda5516a9))
* **classifiers:** add multi-question and dynamic routing to ClassifierNode ([#1671](https://github.com/google/adk-js/issues/1671)) ([5c0cead](https://github.com/google/adk-js/commit/5c0cead4a71b34cf9c2631a7ffe3c6791f20c90d))
* **classifiers:** add Vertex AI support and default to gemini-decision-2 ([#1672](https://github.com/google/adk-js/issues/1672)) ([67dda76](https://github.com/google/adk-js/commit/67dda7625e9de2abee8c8647ea7dcb5c5416f0f5))
* **cli:** add --url_prefix and ADK_DISABLE_LOAD_DOTENV support ([#1647](https://github.com/google/adk-js/issues/1647)) ([d3f55fb](https://github.com/google/adk-js/commit/d3f55fba94d546fe4ffe8fbccf11f10eb3d6dad5))
* **cli:** add ServiceRegistry, eval_set commands, and 409 session conflict ([#1624](https://github.com/google/adk-js/issues/1624)) ([d634df0](https://github.com/google/adk-js/commit/d634df0212a6576a2f7e19685bcc32fec0898e59))
* **core:** add FileUriPolicy and inbound user-part validators ([#1607](https://github.com/google/adk-js/issues/1607)) ([3667bfb](https://github.com/google/adk-js/commit/3667bfb8fe44e993424ff0c28c0c149290598966))
* **core:** add model error callbacks, context accessors, and MCP JSON schema support ([#1661](https://github.com/google/adk-js/issues/1661)) ([428ed76](https://github.com/google/adk-js/commit/428ed76582406982d89f86cf4c101fdfa6d3df84))
* **core:** add Runner.runDebug and A2A customMetadata propagation ([#1641](https://github.com/google/adk-js/issues/1641)) ([227df99](https://github.com/google/adk-js/commit/227df9979d62653a7d479700b80546b453b97c93))
* **core:** improve snapshot-safe IDs with urandomIdProvider ([#1386](https://github.com/google/adk-js/issues/1386)) ([40b7c36](https://github.com/google/adk-js/commit/40b7c360ed67ae0e10e230b83e1806d105f80470))
* **core:** save built-in executor images, filter rewinds, and align flows ([#1611](https://github.com/google/adk-js/issues/1611)) ([8de4641](https://github.com/google/adk-js/commit/8de4641460e5e55b126027a2d829d3e95634e7ea))
* **features:** add experimental and stable feature decorators and harden registry ([#1654](https://github.com/google/adk-js/issues/1654)) ([032f490](https://github.com/google/adk-js/commit/032f490ad97da3598769934a775a74f12b37a685))
* **flows:** add agent onToolErrorCallback and code-execution debug logging ([#1637](https://github.com/google/adk-js/issues/1637)) ([63bf592](https://github.com/google/adk-js/commit/63bf592f1339e6f823e1add7d0047b1d7a1441e7))
* **models:** add 429 guidance, Anthropic content extraction, and live logging ([#1659](https://github.com/google/adk-js/issues/1659)) ([550ea4c](https://github.com/google/adk-js/commit/550ea4cea7fdc8973f15dbc291bd370fa25a58fd))
* **models:** add Gemini speechConfig and context-cache telemetry spans ([#1605](https://github.com/google/adk-js/issues/1605)) ([6cadad3](https://github.com/google/adk-js/commit/6cadad39676e543f30abea17d6d1c4264735f402))
* **plugins:** add MultimodalToolResultsPlugin and PluginManager.close ([#1660](https://github.com/google/adk-js/issues/1660)) ([3a13baa](https://github.com/google/adk-js/commit/3a13baa4fa257cae3d141ef3b4524fd95b725292))
* **runners:** add Runner.rewindAsync and rewind history filtering ([#1613](https://github.com/google/adk-js/issues/1613)) ([0212e1f](https://github.com/google/adk-js/commit/0212e1f51fb937d53fde88ada7eda9b8b76214a1))
* **sessions:** add SqliteSessionService and update session tests ([#1653](https://github.com/google/adk-js/issues/1653)) ([2086f8d](https://github.com/google/adk-js/commit/2086f8d25bb9ea8e25babe552d4cad8252f16d92))
* **sessions:** add Vertex AI session options, throw AlreadyExistsError, and fix appendEvent ([#1608](https://github.com/google/adk-js/issues/1608)) ([f69b944](https://github.com/google/adk-js/commit/f69b944d6d2b6e5a205f844aaf6d907d92e66c4f))
* **tools:** add default headers for OpenAPI/Google API and MCP headers and confirmation ([#1622](https://github.com/google/adk-js/issues/1622)) ([a424279](https://github.com/google/adk-js/commit/a424279ae7a39e92d47ca9baa3b73765d95f4ed9))
* **tools:** add ModelConsultTool for advisor model escalation ([#1009](https://github.com/google/adk-js/issues/1009)) ([35916ac](https://github.com/google/adk-js/commit/35916aca360ec875115eb80c55d67d710f2aeecf))
* **utils:** add debug event printer and support models/ prefix ([#1625](https://github.com/google/adk-js/issues/1625)) ([d2353da](https://github.com/google/adk-js/commit/d2353da422531d2e1c873d5181cbda8ea3441d4d))


### Bug Fixes

* **a2a:** enforce FileUriPolicy, SSRF guards, and AsyncLocalStorage metadata ([#1609](https://github.com/google/adk-js/issues/1609)) ([821eadc](https://github.com/google/adk-js/commit/821eadcacbad80bcf7dc94c1ac10eea600bdc184))
* **agents:** copy nested generateContentConfig fields for each request ([#1666](https://github.com/google/adk-js/issues/1666)) ([837af1c](https://github.com/google/adk-js/commit/837af1c092763d263b038296193f4bdddc4295ac))
* **agents:** guard built-in search tools with agent transfer on pre-Gemini-3 models ([#1681](https://github.com/google/adk-js/issues/1681)) ([3e9e9e9](https://github.com/google/adk-js/commit/3e9e9e98b4d42f658aca21c029cc2b6e006802e3))
* **agents:** keep the turn going when context compaction fails ([#1337](https://github.com/google/adk-js/issues/1337)) ([c1d4521](https://github.com/google/adk-js/commit/c1d452181bf46744ac8dfa164616670a74eaa3ee))
* **code-executors:** stop returning skill inputs as outputs on Windows ([#1448](https://github.com/google/adk-js/issues/1448)) ([899c58a](https://github.com/google/adk-js/commit/899c58aa7f53848eea03e7f211231004952eea32))
* **core:** include RestApiTool HTTP status codes and required parameter defaults ([#1652](https://github.com/google/adk-js/issues/1652)) ([bc54dae](https://github.com/google/adk-js/commit/bc54dae1b3398700c2938bd68bea2387e456b6b2))
* **core:** isolate supportCfc, inbound parts, restored interactionIds, and LangGraph thread IDs ([#1612](https://github.com/google/adk-js/issues/1612)) ([9a9de14](https://github.com/google/adk-js/commit/9a9de14558eb955282c5f573e6d073b86fe5826c))
* **core:** normalize event actions, share default service-account exchanger, and update docs ([#1634](https://github.com/google/adk-js/issues/1634)) ([e4a4a98](https://github.com/google/adk-js/commit/e4a4a9859a06ddf2e1a63eacf4d956d178653997))
* **core:** treat Gemini names without a version number as current models ([#1669](https://github.com/google/adk-js/issues/1669)) ([c1534af](https://github.com/google/adk-js/commit/c1534af1ef701f1da4357657993028d99cec0529))
* **core:** use multipart prompt text for few-shot example lookup ([#1403](https://github.com/google/adk-js/issues/1403)) ([4aad272](https://github.com/google/adk-js/commit/4aad27278ab5a191113aed0a3b0a440a77725c55))
* **dev:** enforce FileUriPolicy, inbound part validation, and RunConfig allowlist on server ([#1615](https://github.com/google/adk-js/issues/1615)) ([2a04170](https://github.com/google/adk-js/commit/2a04170d0baf273739c4377f4e703872311f74f7))
* eliminate Windows NTFS fs.rm and Date.now races ([#1678](https://github.com/google/adk-js/issues/1678)) ([91d87e8](https://github.com/google/adk-js/commit/91d87e8c95c99f91978228609953b89bd638a856))
* **live:** strip unsupported affective dialog and proactive audio on Gemini 3+ and 4+ Live ([#1673](https://github.com/google/adk-js/issues/1673)) ([f5bc340](https://github.com/google/adk-js/commit/f5bc34030db6677b2c4288c50cc289ab0f628d77))
* **models:** align ApigeeLlm routing, LlmResponse metadata, and live usage tokens ([#1632](https://github.com/google/adk-js/issues/1632)) ([506faaa](https://github.com/google/adk-js/commit/506faaa401487ed66243fdcffbf5b8e335b582a2))
* **models:** enable includeServerSideToolInvocations for mixed tools on Gemini 3+ ([#1686](https://github.com/google/adk-js/issues/1686)) ([90e6fa9](https://github.com/google/adk-js/commit/90e6fa993fc7be2372bba316ce07b36ea8dc3345))
* **skills:** return resource paths from load_skill instead of contents ([#1569](https://github.com/google/adk-js/issues/1569)) ([08078b4](https://github.com/google/adk-js/commit/08078b4df40c31ed2535c8e0309a9173bf5a514a))
* **streaming:** keep parallel function calls in one event instead of copying signatures ([#1214](https://github.com/google/adk-js/issues/1214)) ([b87dc17](https://github.com/google/adk-js/commit/b87dc17798fa1db5365435b254b48b18b96fd073))
* **telemetry:** detect tool response errors and propagate MCP trace context ([#1683](https://github.com/google/adk-js/issues/1683)) ([2b76b83](https://github.com/google/adk-js/commit/2b76b836e5e6281d3a654d52d0e90a543d35ef55))
* **telemetry:** move @opentelemetry/api to peerDependencies and warn on missing TracerProvider ([#1676](https://github.com/google/adk-js/issues/1676)) ([bf99b44](https://github.com/google/adk-js/commit/bf99b440348ddbfb33bc8708fbbae22f361ca17e))
* **telemetry:** use monotonic HrTime for span start and end timestamps ([#1677](https://github.com/google/adk-js/issues/1677)) ([5938155](https://github.com/google/adk-js/commit/593815591bee7feb7faae13815b046de47bc0dcf))
* **tests:** fix openapi toolset and dynamic resume tests on main ([#1675](https://github.com/google/adk-js/issues/1675)) ([9f978f8](https://github.com/google/adk-js/commit/9f978f8ffc23047c05973c0006564e2417c778ea))
* **tools:** align Gemini 1.x error wording and add tool schema and CrewAI tests ([#1636](https://github.com/google/adk-js/issues/1636)) ([a36e2bb](https://github.com/google/adk-js/commit/a36e2bb3ff35394cc829e3a29e393c19a3c046f1))
* **tools:** ask for confirmation before running a consequential WebMCP tool ([#1629](https://github.com/google/adk-js/issues/1629)) ([1e917ab](https://github.com/google/adk-js/commit/1e917ab0066859cde278f4f040e5e6c52bb7451b))
* **tools:** build preload memory queries from all text parts ([#1628](https://github.com/google/adk-js/issues/1628)) ([38b928f](https://github.com/google/adk-js/commit/38b928fe00f85e968dd471436d257e86736526f6))
* **tools:** close nested runner in AgentTool and skip closing inherited plugins ([#1667](https://github.com/google/adk-js/issues/1667)) ([339838d](https://github.com/google/adk-js/commit/339838d2d5c2aa92c70cf6910c8818f060d3454e))
* **tools:** decode numeric HTML character references in loadWebPage ([#1449](https://github.com/google/adk-js/issues/1449)) ([2b58f6a](https://github.com/google/adk-js/commit/2b58f6a6864402f9353f7f0d553e8164bad41403))
* **tools:** enforce SSRF and redirect protections in RestApiTool ([#1604](https://github.com/google/adk-js/issues/1604)) ([2276a61](https://github.com/google/adk-js/commit/2276a610ad3d867f7523ea51b2123eb601a73d24))
* **tools:** format non-Error executor rejections in the inline script tool ([#1528](https://github.com/google/adk-js/issues/1528)) ([40fb86b](https://github.com/google/adk-js/commit/40fb86bf5f9cb8eeb9adfb91ec8f26bb6cc12e96))
* **tools:** forward customMetadata in Context and ForwardingArtifactService ([#1617](https://github.com/google/adk-js/issues/1617)) ([ad4aef6](https://github.com/google/adk-js/commit/ad4aef655d0b82d5b2cd6903c0a8869d617fb879))
* **tools:** keep Chinese, Japanese and Thai lines in loadWebPage ([#1257](https://github.com/google/adk-js/issues/1257)) ([b3cf417](https://github.com/google/adk-js/commit/b3cf417238f63a4382d7811d1ddaff871d43918c))
* **tools:** preserve executable code and execution output in AgentTool results ([#1621](https://github.com/google/adk-js/issues/1621)) ([1922e9c](https://github.com/google/adk-js/commit/1922e9c26e18266b6027f719d01f9478211d09cb))
* **tools:** preserve repeated Google Discovery parameters ([#1411](https://github.com/google/adk-js/issues/1411)) ([4a151a8](https://github.com/google/adk-js/commit/4a151a80158a5eaaea76c072b7257a242bb2c1fc))
* **tools:** respect empty and optional operation security in OpenApiSpecParser ([#1317](https://github.com/google/adk-js/issues/1317)) ([5c4a00d](https://github.com/google/adk-js/commit/5c4a00d65930077a9aacfa1ee5603f15bfb60423))
* **utils:** keep the description and constraints beside an optional anyOf ([#1409](https://github.com/google/adk-js/issues/1409)) ([825f092](https://github.com/google/adk-js/commit/825f0928895a70283a5bc3747985fc980d4cea96))
* **utils:** keep thought signatures in streamed responses and add a YAML file loader ([#1657](https://github.com/google/adk-js/issues/1657)) ([215d7a4](https://github.com/google/adk-js/commit/215d7a409c81c8d8cf10e9533e17ad96729e9de3))
* **workflow:** keep a node waiting when a reply answers another interrupt ([#1249](https://github.com/google/adk-js/issues/1249)) ([7b59e1b](https://github.com/google/adk-js/commit/7b59e1be6b3786e1bdb64202b45b10b292112171))

## [2.6.0](https://github.com/google/adk-js/compare/adk-v2.5.0...adk-v2.6.0) (2026-12-10)


### Features

* **a2a:** add a request timeout and a card resolution error to RemoteA2AAgent ([#1323](https://github.com/google/adk-js/issues/1323)) ([4776b47](https://github.com/google/adk-js/commit/4776b4728744b6d70a70c8bef5565ce3b3074e3c))
* **a2a:** add AgentCardBuilder, extend toA2a options, and resolve authenticated A2A user IDs ([#1352](https://github.com/google/adk-js/issues/1352)) ([1957ff4](https://github.com/google/adk-js/commit/1957ff4455087a8832eb0d4165dc7c1ca1f830ef))
* **a2a:** add auth-required task state, runner caching and request logs ([#1320](https://github.com/google/adk-js/issues/1320)) ([1ce9cfa](https://github.com/google/adk-js/commit/1ce9cfa11dff999a96002ce6968be81d18e85b8f))
* **a2a:** add custom part converters to A2A executor and remote agent ([#1498](https://github.com/google/adk-js/issues/1498)) ([a9b9f34](https://github.com/google/adk-js/commit/a9b9f344cfcdda60a10c6ac70e670b4239bbdbfa))
* add OAuth prompt, AgentTool plugins, FilesRetrieval embeddings, and session FK checks ([#1484](https://github.com/google/adk-js/issues/1484)) ([58b81bc](https://github.com/google/adk-js/commit/58b81bc0e3762c5391560974f99d403ec476c788))
* add realtime caches, RestApiTool User-Agent, McpTool exports, and AgentTool fix ([#1471](https://github.com/google/adk-js/issues/1471)) ([f5f2d2a](https://github.com/google/adk-js/commit/f5f2d2a7f38146239d87ae9fb762b11ef1aafda0))
* add Runner AsyncDisposable, runAsync fixes, tests, and guides ([#1518](https://github.com/google/adk-js/issues/1518)) ([1d782a0](https://github.com/google/adk-js/commit/1d782a0b752df5f412f1482621dffe1e826d35ca))
* **agents:** add saveCredential and loadCredential to Context ([#1334](https://github.com/google/adk-js/issues/1334)) ([9171335](https://github.com/google/adk-js/commit/9171335f72072300f9f78dff5c096f10c8cbb948))
* **agents:** deep-clone functionCall.args and add RunConfig.sessionResumption ([#1356](https://github.com/google/adk-js/issues/1356)) ([c84a617](https://github.com/google/adk-js/commit/c84a617d7c3f664bf3db98d6809a5e7bfed8dab3))
* **agents:** execute parallel tool calls concurrently and retain latest state writes ([#1416](https://github.com/google/adk-js/issues/1416)) ([a0522e5](https://github.com/google/adk-js/commit/a0522e55d450e42082e80b7ce74dcda54eb01351))
* **agents:** export validators, default audio transcription configs, and add apps guide ([#1492](https://github.com/google/adk-js/issues/1492)) ([a4ea46b](https://github.com/google/adk-js/commit/a4ea46ba219bbe10096d30c2989d8b0b2b512b12))
* **agents:** replay trailing function calls on resume and propagate grounding metadata ([#1548](https://github.com/google/adk-js/issues/1548)) ([9f0ef7f](https://github.com/google/adk-js/commit/9f0ef7f2172d3c0531c37d0e10952ab1c00b972d))
* **apps:** add sliding-window event compaction ([#1549](https://github.com/google/adk-js/issues/1549)) ([3ac30df](https://github.com/google/adk-js/commit/3ac30df947742f81289085dd188dc490e761d020))
* **auth:** add CredentialManager and port auth credential changes ([#1299](https://github.com/google/adk-js/issues/1299)) ([0cc97a7](https://github.com/google/adk-js/commit/0cc97a781d39c15bff43e600d524c83877f91811))
* **auth:** add Node-only server auth primitives and unify A2A bearer auth ([#1470](https://github.com/google/adk-js/issues/1470)) ([7a69a37](https://github.com/google/adk-js/commit/7a69a37b83a06f70e56b8cf2aca1c65bcd37b302))
* **cli:** add agent engine config file, Cloud Run label merging, and hyphenated eval routes ([#1472](https://github.com/google/adk-js/issues/1472)) ([a76dc91](https://github.com/google/adk-js/commit/a76dc912891cb50325e1f2459c2d174d64941e8b))
* **cli:** add BaseAgentLoader, AgentChangeEventHandler, and workflow state seeding ([#1385](https://github.com/google/adk-js/issues/1385)) ([0a7a185](https://github.com/google/adk-js/commit/0a7a185fb9e82976bdfe7442ed04ab5ab806e001))
* **cli:** add GKE deployment command and eval metric metadata endpoints ([#1387](https://github.com/google/adk-js/issues/1387)) ([8e530a8](https://github.com/google/adk-js/commit/8e530a8d5bc106b946e267eb947da94745338a63))
* **cli:** add PATCH memory endpoint, extra plugins, and conformance commands ([#1522](https://github.com/google/adk-js/issues/1522)) ([0486dc8](https://github.com/google/adk-js/commit/0486dc8b088c910c6e19fa8c8d9f2f6827512c43))
* **cli:** add session patch, invocation resume, web UI logo options, and detailed eval output ([#1551](https://github.com/google/adk-js/issues/1551)) ([17bb9c3](https://github.com/google/adk-js/commit/17bb9c361ff733d4600fc5acb761c5bee68eabf9))
* **cli:** store eval sets and results in GCS with --eval_storage_uri ([#1314](https://github.com/google/adk-js/issues/1314)) ([077dbfb](https://github.com/google/adk-js/commit/077dbfbdb5aacd02b76f527b9fa1a4d4c20a9152))
* **cli:** support local eval set IDs in adk eval and sessionDbOptions forwarding ([#1351](https://github.com/google/adk-js/issues/1351)) ([c5d963b](https://github.com/google/adk-js/commit/c5d963bd0125563b300c781f62b03dc3970dc5be))
* **code-executors:** add GkeCodeExecutor for sandboxed GKE code execution ([#1483](https://github.com/google/adk-js/issues/1483)) ([a12fd18](https://github.com/google/adk-js/commit/a12fd180eef833859b5393d6e30d169a71b61780))
* **core:** add classifiers and GeminiDecisionsClassifier ([#1262](https://github.com/google/adk-js/issues/1262)) ([1f74aec](https://github.com/google/adk-js/commit/1f74aeca0598a2696937f76ae98c37801d63c704))
* **core:** add ContextCacheConfig, CacheMetadata, and ContextCacheRequestProcessor ([#1495](https://github.com/google/adk-js/issues/1495)) ([765dee2](https://github.com/google/adk-js/commit/765dee2e12914c2dd5f8fef8d7f44811a13e6a3f))
* **core:** add OAuth2 auto-discovery, McpTool.rawMcpTool, and McpToolset toolNamePrefix ([#1507](https://github.com/google/adk-js/issues/1507)) ([0bb7b7a](https://github.com/google/adk-js/commit/0bb7b7a71b7e1217ac833c528ee06bde3d35a14b))
* **core:** add resumable checkpoints and search multi-tool bypass ([#1544](https://github.com/google/adk-js/issues/1544)) ([b67d729](https://github.com/google/adk-js/commit/b67d729f21ed6cdc3f25b8d1b12f2c8f71a68801))
* **core:** add resumable pause handling, agent state, and filter/artifact plugins ([#1515](https://github.com/google/adk-js/issues/1515)) ([a325e99](https://github.com/google/adk-js/commit/a325e99978942da7e4f2ed9cc05578ee240fef33))
* **core:** add shared resource name and url validation module ([#1458](https://github.com/google/adk-js/issues/1458)) ([bc0d496](https://github.com/google/adk-js/commit/bc0d4962152a4fd4e3bed97b0d653bf0d8dfc7ee))
* **core:** add State.setDefault, GoogleApiToolset toolNamePrefix, and warning suppression ([#1429](https://github.com/google/adk-js/issues/1429)) ([de12fd4](https://github.com/google/adk-js/commit/de12fd438c601e6283d522bcec34a6e52cdea44d))
* **core:** expose Gemini retryOptions and return state in listSessions ([#1353](https://github.com/google/adk-js/issues/1353)) ([d831987](https://github.com/google/adk-js/commit/d831987493681105e986a464527ab7ccfbb02dcd))
* **core:** persist cache metadata and emit cache creation token telemetry ([#1502](https://github.com/google/adk-js/issues/1502)) ([5b6fcc7](https://github.com/google/adk-js/commit/5b6fcc73029f9909ade82e9a362733fd0319bfcd))
* **core:** support optional artifact sessionId and OIDC default grant type ([#1539](https://github.com/google/adk-js/issues/1539)) ([d9bc40e](https://github.com/google/adk-js/commit/d9bc40e0a9f196dc85d0a9d4cef0716190045ddf))
* **flows:** add staticInstruction routing and streaming cacheMetadata pass-through ([#1512](https://github.com/google/adk-js/issues/1512)) ([b52c929](https://github.com/google/adk-js/commit/b52c929b80a4a70cb8fff86b64108e42ae56bed7))
* **flows:** save live audio as artifacts and send live transcriptions to the model ([#1474](https://github.com/google/adk-js/issues/1474)) ([5bd9d06](https://github.com/google/adk-js/commit/5bd9d065c3491e0a5c0abb0b7f5961cdf3413f1d))
* **models:** add Gemini context caching, logprobs, and multimodal instructions ([#1506](https://github.com/google/adk-js/issues/1506)) ([09c47e3](https://github.com/google/adk-js/commit/09c47e3686345eaa9d3b10cb10877bce3604b5d2))
* **models:** add Gemma 3 support and Gemini request config logging ([#1537](https://github.com/google/adk-js/issues/1537)) ([21a7cd3](https://github.com/google/adk-js/commit/21a7cd35f95797890bcd979c4042cbdcb2092ff0))
* **models:** convert image and code execution parts for Claude ([#1324](https://github.com/google/adk-js/issues/1324)) ([3ed0fb9](https://github.com/google/adk-js/commit/3ed0fb9a27d42d5fe013f5cdf595449579f0bdc6))
* **models:** support Vertex AI model-optimizer endpoints in Gemini ([#1350](https://github.com/google/adk-js/issues/1350)) ([0fcab55](https://github.com/google/adk-js/commit/0fcab5503afa44012207b995864e59ff9012653d))
* **plugins:** add custom guidance and lifecycle cleanup to reflect-retry plugins ([#1547](https://github.com/google/adk-js/issues/1547)) ([4aeec87](https://github.com/google/adk-js/commit/4aeec8730144c9a26c4c6714f19d06a751326c77))
* **plugins:** align LoggingPlugin with forward-compatible callback logging ([#1354](https://github.com/google/adk-js/issues/1354)) ([281670e](https://github.com/google/adk-js/commit/281670ea771ee4e9a63441039bda4e676b7c3128))
* **runners:** support invocation resumption in Runner.runAsync ([#1550](https://github.com/google/adk-js/issues/1550)) ([06bafdf](https://github.com/google/adk-js/commit/06bafdf6fa4022e30e8ce7f575b21e54e1444b7b))
* **sessions:** add internal session state namespace and trust boundaries ([#1445](https://github.com/google/adk-js/issues/1445)) ([d69c7da](https://github.com/google/adk-js/commit/d69c7dabca99c17f577fda7486c84e502bf183c8))
* **tools:** add authentication to MCP tool calls ([#1307](https://github.com/google/adk-js/issues/1307)) ([6f80d23](https://github.com/google/adk-js/commit/6f80d23ad14c83e4d8829835388e3e93a81a5e4e))
* **tools:** add BaseAuthenticatedTool and AuthenticatedFunctionTool ([#1306](https://github.com/google/adk-js/issues/1306)) ([dc9bf84](https://github.com/google/adk-js/commit/dc9bf847beb03255ff16cd439462465526a5bd86))
* **tools:** add GoogleTool credentials, SetModelResponseTool, and toolNamePrefix ([#1421](https://github.com/google/adk-js/issues/1421)) ([50a4396](https://github.com/google/adk-js/commit/50a4396f32abd76f4aa9becf01e2f591e0123e84))
* **tools:** add search grounding agent, Discovery Engine search, and schema refs ([#1542](https://github.com/google/adk-js/issues/1542)) ([03419c1](https://github.com/google/adk-js/commit/03419c1168d242688f4723d89dd51cd8ce2e7eef))
* **tools:** add service account auth to GoogleApiTool and GoogleApiToolset ([#1329](https://github.com/google/adk-js/issues/1329)) ([29b98c2](https://github.com/google/adk-js/commit/29b98c2113d5b55aae6882d0bf58c5755cfcc3e9))
* **tools:** support automatic OAuth2 token refresh in ToolAuthHandler ([#1305](https://github.com/google/adk-js/issues/1305)) ([4e2f0b2](https://github.com/google/adk-js/commit/4e2f0b25fd7545285dcc5089295a67b4713258b1))
* **tools:** support null/void return schemas on Vertex AI ([#1340](https://github.com/google/adk-js/issues/1340)) ([199243d](https://github.com/google/adk-js/commit/199243dd7ad9cff94defd2b1d0ddc903d0fc04f8))
* **utils:** add Aclosing async generator cleanup helper ([#1418](https://github.com/google/adk-js/issues/1418)) ([54d65dc](https://github.com/google/adk-js/commit/54d65dc812b8f1ea019a753316315d57bbe31e54))
* **utils:** add CachePerformanceAnalyzer for context caching ([#1510](https://github.com/google/adk-js/issues/1510)) ([1e7d15b](https://github.com/google/adk-js/commit/1e7d15b1d5020909383b3473c12fcb2312f7446d))
* **utils:** add JsonPathTracker for streaming function call arguments ([#1499](https://github.com/google/adk-js/issues/1499)) ([884a118](https://github.com/google/adk-js/commit/884a1185bba51b8716af0013f065764670d54e80))


### Bug Fixes

* **a2a:** unify agent card building and address [#1352](https://github.com/google/adk-js/issues/1352) review feedback ([#1379](https://github.com/google/adk-js/issues/1379)) ([73d7158](https://github.com/google/adk-js/commit/73d71586c880742b4be2078b08c45362e257c6a4))
* **agents:** allow outputSchema to co-exist with agent transfers ([#1592](https://github.com/google/adk-js/issues/1592)) ([8baff88](https://github.com/google/adk-js/commit/8baff883f5e51f3f188e2c6b79b0765c3d86d055))
* **agents:** do not mark partial function calls as long-running in LlmAgent ([#1566](https://github.com/google/adk-js/issues/1566)) ([2c3692f](https://github.com/google/adk-js/commit/2c3692f8cac1a68f2710dc72b7be2d19a652b73b))
* **agents:** give each streamed model event its own timestamp ([#1319](https://github.com/google/adk-js/issues/1319)) ([70612f2](https://github.com/google/adk-js/commit/70612f2f0c56988ac8c35cfecd5226a486e75cfe))
* **agents:** keep stream fields when an afterModelCallback replaces a response ([#1298](https://github.com/google/adk-js/issues/1298)) ([47c8fa6](https://github.com/google/adk-js/commit/47c8fa6dd5e98c40159b0413b77e5f9ebeda21f6))
* **agents:** unwrap non-Struct AgentEngineClient outputs in deleteSession and queries ([#1368](https://github.com/google/adk-js/issues/1368)) ([fe679c1](https://github.com/google/adk-js/commit/fe679c186c9527e6079aaa91ad7a1c865e33dacd))
* allow user/temp and service app state, preserve cli resume, and fix auth & deploy checks ([#1593](https://github.com/google/adk-js/issues/1593)) ([73e83cb](https://github.com/google/adk-js/commit/73e83cb58481f3fc07788684067a3b2f14fa2f91))
* **artifacts:** ignore metadata canonicalUri and simplify symlink containment ([#1568](https://github.com/google/adk-js/issues/1568)) ([097b8e3](https://github.com/google/adk-js/commit/097b8e3fe9006e1a2551a0221a88c4255394aa7f))
* **artifacts:** reject reserved metadata filenames on save ([#1150](https://github.com/google/adk-js/issues/1150)) ([61262a6](https://github.com/google/adk-js/commit/61262a6df8b384ad446c0cf7f858dff904b9f9ab))
* **auth:** move auth and credential keys to internal state namespace ([#1452](https://github.com/google/adk-js/issues/1452)) ([33afc47](https://github.com/google/adk-js/commit/33afc4735537739fbbd359acd9311472f85c5ba4))
* **classifiers:** fix safety refusals, error details, and input handling ([#1578](https://github.com/google/adk-js/issues/1578)) ([b08edb2](https://github.com/google/adk-js/commit/b08edb239feb3e76aab73ae9c0850d0040bfe696))
* **cli:** finalize async streams with Aclosing and preserve A2A card URLs ([#1428](https://github.com/google/adk-js/issues/1428)) ([f1d64f8](https://github.com/google/adk-js/commit/f1d64f8d557385c9c368b5dce8e5723539aba969))
* close async generators, cancel parallel branches, and document outputSchema with tools ([#1426](https://github.com/google/adk-js/issues/1426)) ([3d1cd92](https://github.com/google/adk-js/commit/3d1cd922b56b430456730e7c207f677eaaa6bcea))
* **code_executors:** run code without an artifact service when it writes no files ([#1256](https://github.com/google/adk-js/issues/1256)) ([3e4453a](https://github.com/google/adk-js/commit/3e4453a1486993c0398a9e62680d9037cb114378))
* **compaction:** unify sliding-window compaction onto actions.compaction ([#1596](https://github.com/google/adk-js/issues/1596)) ([6391dbf](https://github.com/google/adk-js/commit/6391dbf36556dd352e908e3625ecdc39bfb8c321))
* **core:** align credential lifecycle and security validators with adk-python ([#1594](https://github.com/google/adk-js/issues/1594)) ([caebf0f](https://github.com/google/adk-js/commit/caebf0fa4646954f4aff11b8de41c7851672206b))
* **core:** align pre-v2.5 options, error messages, JSDoc, and guides ([#1376](https://github.com/google/adk-js/issues/1376)) ([099dfb8](https://github.com/google/adk-js/commit/099dfb89b49ed52b2f18e2c7bec4c5e0659e27cb))
* **core:** align pre-v2.5 SDK conversions, schema constraints, and plugin types ([#1392](https://github.com/google/adk-js/issues/1392)) ([b800dd3](https://github.com/google/adk-js/commit/b800dd3efa5ff6e79378a0c10c03dd815dbc657c))
* **core:** allow app: stateDelta in runner and strip __proto__ initial state ([#1567](https://github.com/google/adk-js/issues/1567)) ([f939538](https://github.com/google/adk-js/commit/f939538a1b809edb1150282351bcdd7599ea6fc5))
* **core:** drop non-finite schema bounds and stringify object arguments_delta ([#1375](https://github.com/google/adk-js/issues/1375)) ([44cadd7](https://github.com/google/adk-js/commit/44cadd7adb65402e6168d9e6110501b40041e4c0))
* **core:** fix skill tool cache, inline script, telemetry, and csv helper bugs ([#1491](https://github.com/google/adk-js/issues/1491)) ([123de7d](https://github.com/google/adk-js/commit/123de7d12724c7394727cecf35bd0da0d9d1b95c))
* **core:** fix validation regressions and require browser opt-in for outbound url ssrf checks ([#1581](https://github.com/google/adk-js/issues/1581)) ([b7bea04](https://github.com/google/adk-js/commit/b7bea041538cd93b3a25f56b2e5416662c0ac435))
* **core:** harden A2A, agent, workflow, state, telemetry, and DB URI maps against prototype keys ([#1444](https://github.com/google/adk-js/issues/1444)) ([96cbf11](https://github.com/google/adk-js/commit/96cbf115144efb12c8c4cbbd6fa68a11a58833e8))
* **core:** harden GCS artifact, eval URI, log path, and local env validation ([#1465](https://github.com/google/adk-js/issues/1465)) ([b23f1b5](https://github.com/google/adk-js/commit/b23f1b5605d4b264544d8d41fd699c5a6c3e4371))
* **core:** harden oauth2, ssrf, a2a task isolation, and credential handling ([#1489](https://github.com/google/adk-js/issues/1489)) ([f23c86c](https://github.com/google/adk-js/commit/f23c86cc9be815818ce123dcee7e049d1f63b8fe))
* **core:** harden request, processor, and schema maps against prototype keys ([#1442](https://github.com/google/adk-js/issues/1442)) ([ee7f5c8](https://github.com/google/adk-js/commit/ee7f5c871e6006551e6bc903bab9fe437474eb44))
* **core:** harden session, Vertex AI, ClassifierNode, AgentTool, and artifact validation ([#1496](https://github.com/google/adk-js/issues/1496)) ([9f12be9](https://github.com/google/adk-js/commit/9f12be9e39c274e1e659edc60da796775c0c6bf2))
* **core:** harden utils against prototype mutation and chain lookups ([#1440](https://github.com/google/adk-js/issues/1440)) ([1ef19ff](https://github.com/google/adk-js/commit/1ef19ffb76bd991dc5bc2b655bb6a8b5e5465a5a))
* **core:** harden vertex ai resource-name, path, and sandbox validation ([#1463](https://github.com/google/adk-js/issues/1463)) ([99951dd](https://github.com/google/adk-js/commit/99951dd5a71b5fcd491bc7bad638d3a22d1707bc))
* **core:** isolate code executor state keys and harden prototype lookups ([#1450](https://github.com/google/adk-js/issues/1450)) ([5be90cb](https://github.com/google/adk-js/commit/5be90cb6d043c7bcd19127fcf2b739b72fd25bc2))
* **core:** isolate security plugin and compaction state keys and block prototype bypass ([#1454](https://github.com/google/adk-js/issues/1454)) ([c52457b](https://github.com/google/adk-js/commit/c52457b64179c10c3fdb1be272c3ee2c9b084174))
* **core:** preserve paused retry counts, shouldPauseInvocation, and RegExp model overrides ([#1583](https://github.com/google/adk-js/issues/1583)) ([65f40c6](https://github.com/google/adk-js/commit/65f40c64514f1ec2e589c5d3b070301607a50671))
* **core:** replace null-prototype outputs with plain objects ([#1575](https://github.com/google/adk-js/issues/1575)) ([fc3cbf0](https://github.com/google/adk-js/commit/fc3cbf013bc8fa4ea5b390a6b4b109752f252524))
* **core:** support Gemini 3.x actions in adaptComputerUseTool and Interactions computerUse config ([#1391](https://github.com/google/adk-js/issues/1391)) ([92eb54d](https://github.com/google/adk-js/commit/92eb54da7a2a69bff43b7a899fecdad15e98548d))
* **core:** tokenize memory queries and override path-level OpenAPI parameters ([#1339](https://github.com/google/adk-js/issues/1339)) ([6ec680e](https://github.com/google/adk-js/commit/6ec680ee752c0f2611e894bc8bbb4b897d3f138a))
* **core:** use ephemeral agent tool sessions and process-local sandbox cache ([#1588](https://github.com/google/adk-js/issues/1588)) ([015a44e](https://github.com/google/adk-js/commit/015a44e0a313f53a9df90d8a5cc887aa2e25d790))
* **dev:** use ws for /run_live, bound LiveRequestQueue, and send 1000 close ([#1577](https://github.com/google/adk-js/issues/1577)) ([551d49a](https://github.com/google/adk-js/commit/551d49abac1133a9e260edb5ebc8dff6136a526f))
* **dev:** warn on unauthenticated non-loopback bind and clean up auth exports ([#1587](https://github.com/google/adk-js/issues/1587)) ([4e6a6c7](https://github.com/google/adk-js/commit/4e6a6c7b9ae508f94e29ded60de612b1bdcfa3d3))
* **flows:** align planning, transfer, content, and confirmation flow ([#1487](https://github.com/google/adk-js/issues/1487)) ([8a362a2](https://github.com/google/adk-js/commit/8a362a23abd07dcd393da97b817a2af241f2a779))
* **flows:** close flow async generators with Aclosing and guard outputSchema ([#1423](https://github.com/google/adk-js/issues/1423)) ([cbb0868](https://github.com/google/adk-js/commit/cbb086898b9bc44b8f04a47fb7dcc7bdf6379948))
* **flows:** deep-merge event actions and fix live/callback edges ([#1333](https://github.com/google/adk-js/issues/1333)) ([2378015](https://github.com/google/adk-js/commit/2378015a2e2d9e9df223101dd28a37ea01ea340b))
* **integrations:** harden BigQuery validation, OAuth token endpoint checks, and Anthropic tool IDs ([#1467](https://github.com/google/adk-js/issues/1467)) ([470a49c](https://github.com/google/adk-js/commit/470a49c89a358679f0a4d220b83ffefc229b46eb))
* **models:** clear resolved model cache after registry updates ([#1402](https://github.com/google/adk-js/issues/1402)) ([ceffd67](https://github.com/google/adk-js/commit/ceffd6790a193ad7727736f0b1d78bca90b789da))
* **models:** consolidate tool declarations, close Gemini streams, and normalize Anthropic schemas ([#1419](https://github.com/google/adk-js/issues/1419)) ([b71515c](https://github.com/google/adk-js/commit/b71515c0fa86cbcbb49f7cc73fe60098279d7d32))
* **models:** gate debug request logs, redact inline data, and route gemma-4 ([#1591](https://github.com/google/adk-js/issues/1591)) ([de6cc09](https://github.com/google/adk-js/commit/de6cc09d0239483c99b5917ce2ffbbb940c7249a))
* **models:** track transient user contents across continuation and cache breakpoints ([#1582](https://github.com/google/adk-js/issues/1582)) ([ea8d452](https://github.com/google/adk-js/commit/ea8d452a8f9f3ee037870e3928184ecd08895944))
* move replay to model hook and unify conformance yaml utilities ([#1597](https://github.com/google/adk-js/issues/1597)) ([2271c58](https://github.com/google/adk-js/commit/2271c58ef7a744bc8a41e0d912b8503bb4f2c1c9))
* **plugins:** guard LoggingPlugin and result classification against unserializable values ([#1399](https://github.com/google/adk-js/issues/1399)) ([0d71971](https://github.com/google/adk-js/commit/0d71971a1fc921dca010ace7813d7222f02d9b5e))
* **runner:** process beforeRunCallback early-exit events through onEventCallback ([#1384](https://github.com/google/adk-js/issues/1384)) ([866dec6](https://github.com/google/adk-js/commit/866dec605ea650c3d68b73e2e7d6ea4881d40c8a))
* **runner:** route a user function response to the calling agent without resumability ([#1312](https://github.com/google/adk-js/issues/1312)) ([e75433e](https://github.com/google/adk-js/commit/e75433e6626f8e1e802d1aec2a770a637cdceb7c))
* **security:** enforce caller state boundaries and isolate internal state ([#1455](https://github.com/google/adk-js/issues/1455)) ([5a3fc60](https://github.com/google/adk-js/commit/5a3fc60568133af2c0601b973a9dd5112a4b1052))
* **security:** harden gcp clients, outbound auth fetches, and model regexes ([#1466](https://github.com/google/adk-js/issues/1466)) ([b7a9fa4](https://github.com/google/adk-js/commit/b7a9fa49c263aac71d958f804c4df23ca4f079bc))
* **sessions:** apply initial shared state when creating sessions ([#1151](https://github.com/google/adk-js/issues/1151)) ([0f14efc](https://github.com/google/adk-js/commit/0f14efc635154c5208e3f1695bb4fde492d593e3))
* **sessions:** fix VertexAiSessionService event lifecycle, filters, and auth config ([#1540](https://github.com/google/adk-js/issues/1540)) ([d75ca8a](https://github.com/google/adk-js/commit/d75ca8af16e792bd03a61cbdeb5954a795291389))
* **sessions:** preserve concurrent writes in DatabaseSessionService.appendEvent ([#1580](https://github.com/google/adk-js/issues/1580)) ([0df844f](https://github.com/google/adk-js/commit/0df844fc9e136747e3d9ef98839c565a6222368d))
* **skills:** isolate activated state and harden skill lookups and logs ([#1456](https://github.com/google/adk-js/issues/1456)) ([5c1f637](https://github.com/google/adk-js/commit/5c1f63777b6ee3455c72fa12bd1d54bbcca557b4))
* **tools:** filter _adk state in AgentTool and document GoogleMapsGroundingTool ([#1520](https://github.com/google/adk-js/issues/1520)) ([584422b](https://github.com/google/adk-js/commit/584422bb049e648c496938299648ca51464cc92d))
* **tools:** harden openapi parser and tools against prototype pollution ([#1443](https://github.com/google/adk-js/issues/1443)) ([85c1554](https://github.com/google/adk-js/commit/85c1554b37c469ebcf6bdefda349dff0201f8fdb))
* **tools:** omit null OpenAPI schema fields and map void response schemas ([#1414](https://github.com/google/adk-js/issues/1414)) ([1c4ce2b](https://github.com/google/adk-js/commit/1c4ce2b4f2e19f5d18b8ead514214b530f9488d4))
* **utils:** match only Gemini 1.x version names in isGemini1Model ([#1326](https://github.com/google/adk-js/issues/1326)) ([19f19c6](https://github.com/google/adk-js/commit/19f19c61bb43e4e8e5cccb3aa5e9598fbcc66890))
* **workflow:** make JoinNode in a loop wait for each iteration's predecessors ([#1247](https://github.com/google/adk-js/issues/1247)) ([bac033f](https://github.com/google/adk-js/commit/bac033f8a96e2db4d4f72d77f58d87f81fdcea32))

## [2.5.0](https://github.com/google/adk-js/compare/adk-v2.4.0...adk-v2.5.0) (2026-11-12)


### Features

* **a2a:** propagate trace context across A2A calls ([#1226](https://github.com/google/adk-js/issues/1226)) ([2f13a84](https://github.com/google/adk-js/commit/2f13a84e3d3a5601e395f5dfedbb0150640299d5))
* **cli:** port adk-python v1.1.1 changes to cli ([#1194](https://github.com/google/adk-js/issues/1194)) ([7abc99d](https://github.com/google/adk-js/commit/7abc99def41d3f17f23826313a7243a08e5bd6a5))
* **cli:** port adk-python v1.2.1 changes to cli ([#1236](https://github.com/google/adk-js/issues/1236)) ([2ae8efb](https://github.com/google/adk-js/commit/2ae8efbbab942d05cdd43940d72046ef03076cdf))
* **core:** add agent and run error hooks and finalize aborted runs ([#1156](https://github.com/google/adk-js/issues/1156)) ([c9ff7b7](https://github.com/google/adk-js/commit/c9ff7b71359f27f0004e1bca60a2bad527826e18))
* **core:** add setIdProvider to control generated IDs ([#1145](https://github.com/google/adk-js/issues/1145)) ([f6da02f](https://github.com/google/adk-js/commit/f6da02f5f653a2f356456605ce1ca68250de9f91))
* **dev:** support kebab-case CLI flags and command aliases ([#1290](https://github.com/google/adk-js/issues/1290)) ([875f5d9](https://github.com/google/adk-js/commit/875f5d9d3ff5e9feb3d309e24228a886560b2541))
* port adk-python v1.1.1 changes to agents, auth, code_executors (+12 more) ([#1190](https://github.com/google/adk-js/issues/1190)) ([d22e6de](https://github.com/google/adk-js/commit/d22e6de31b4b2e7ec34cd77402b2e751e89b6fb1))
* port adk-python v1.2.1 changes to models and sessions ([#1196](https://github.com/google/adk-js/issues/1196)) ([5678529](https://github.com/google/adk-js/commit/5678529664a5793b122831f031889525822c3398))
* **telemetry:** add MCP HTTP exchange records and per-run telemetry overrides ([#1171](https://github.com/google/adk-js/issues/1171)) ([d48afb2](https://github.com/google/adk-js/commit/d48afb2f1a6ba4fb527fb7817336df7219689ad9))
* **telemetry:** continue Agent Engine request traces and record the support id ([#1224](https://github.com/google/adk-js/issues/1224)) ([4e79ff2](https://github.com/google/adk-js/commit/4e79ff212cc48af729acad4496f577d393428f00))
* **telemetry:** emit the v2 span tree and GenAI log records ([#1168](https://github.com/google/adk-js/issues/1168)) ([e8ef65b](https://github.com/google/adk-js/commit/e8ef65b77afeb69bcfee2d09c92de973d287a391))
* **telemetry:** export on the request path on Agent Runtime ([#1222](https://github.com/google/adk-js/issues/1222)) ([7234f6c](https://github.com/google/adk-js/commit/7234f6cda2f556fdcbacc6095d6ed9b7adabf462))
* **telemetry:** export traces, metrics and logs to telemetry.googleapis.com ([#1172](https://github.com/google/adk-js/issues/1172)) ([eedc561](https://github.com/google/adk-js/commit/eedc561304baedf4ff3587117df705dd0606eba1))
* **telemetry:** record ADK duration, token and totals metrics ([#1170](https://github.com/google/adk-js/issues/1170)) ([842b96c](https://github.com/google/adk-js/commit/842b96c025fa7d1aac8fd7609497834a7c36e92e))
* **tools:** add computer use tool and toolset with a BaseComputer interface ([#1166](https://github.com/google/adk-js/issues/1166)) ([7c2e81d](https://github.com/google/adk-js/commit/7c2e81d5a292ccd86c0e15875737c2a770c8dd4c))
* **tools:** add sortByColumns support to Application Integration list operations ([#1235](https://github.com/google/adk-js/issues/1235)) ([f4b5f3c](https://github.com/google/adk-js/commit/f4b5f3cfb942c3f77933f9cf6bc53a8e27f0d958))
* **tools:** keep supported schema formats and honor stdio MCP timeout ([#1233](https://github.com/google/adk-js/issues/1233)) ([75a77f3](https://github.com/google/adk-js/commit/75a77f38aee43d0a33dbae22cabbb12ab00ea0f1))


### Bug Fixes

* **a2a:** keep agent instructions out of the published A2A agent card ([#1255](https://github.com/google/adk-js/issues/1255)) ([3c836eb](https://github.com/google/adk-js/commit/3c836ebc056b9c6d7feacc20b96887e58105aa82))
* **a2a:** resume the matching peer task in mixed tool replies ([#1230](https://github.com/google/adk-js/issues/1230)) ([d9f971e](https://github.com/google/adk-js/commit/d9f971e04ef0bef230cead86e295b1019b784a8a))
* **a2a:** stop attributing a remote peer's message to the local user ([#863](https://github.com/google/adk-js/issues/863)) ([5340a87](https://github.com/google/adk-js/commit/5340a87214fb11288c2fe90afde385d3eb4039bd))
* **agents:** fix AgentEngineClient wire protocol, SSE parsing, and optional aiplatform peer ([#1271](https://github.com/google/adk-js/issues/1271)) ([13912a9](https://github.com/google/adk-js/commit/13912a986c61294d712cf9a8360974bd978fbe38))
* **agents:** keep a tool's outputKey value when the final event has no text ([#1206](https://github.com/google/adk-js/issues/1206)) ([76b05dc](https://github.com/google/adk-js/commit/76b05dcde86a648ee39e5573b49b4aa56a8e9d4a))
* **agents:** keep parallel tool responses when another call asks for confirmation ([#1244](https://github.com/google/adk-js/issues/1244)) ([53f5861](https://github.com/google/adk-js/commit/53f5861cd568d8d1d22a1f5c411d51dbaa6cf602))
* **agents:** leave thought parts out of the outputKey value ([#1205](https://github.com/google/adk-js/issues/1205)) ([02e080f](https://github.com/google/adk-js/commit/02e080ff8ca4fa2be724d0f8941bc8fd2e6bc5f2))
* **agents:** prevent thought leaks and empty parts in convertForeignEvent ([#1267](https://github.com/google/adk-js/issues/1267)) ([5dd7c08](https://github.com/google/adk-js/commit/5dd7c08bf26700e638337bc94ff0f44168607880))
* **agents:** skip function calls in partial events ([#1228](https://github.com/google/adk-js/issues/1228)) ([41d4f03](https://github.com/google/adk-js/commit/41d4f034ba8f16fe795ea53178c078ba2bee68a2))
* **agents:** skip set_model_response in task mode and fix function call ID preservation ([#1280](https://github.com/google/adk-js/issues/1280)) ([e258ee7](https://github.com/google/adk-js/commit/e258ee763b98c05a4bbd553c933a4109ec34d62f))
* **agents:** treat Object.prototype names as missing state keys in instructions ([#1252](https://github.com/google/adk-js/issues/1252)) ([d98ee13](https://github.com/google/adk-js/commit/d98ee13004c97949211daba1a643f9a72bc7caa6))
* **artifacts:** accept filenames starting with '..' in FileArtifactService ([#1189](https://github.com/google/adk-js/issues/1189)) ([06bc140](https://github.com/google/adk-js/commit/06bc140c501abb12525fab426bd8340d5e60b436))
* **cli:** harden tmp log setup, honor otel_to_cloud, and set failure exit codes ([#1269](https://github.com/google/adk-js/issues/1269)) ([f35fb46](https://github.com/google/adk-js/commit/f35fb467f4a29af9a5b4014f7d92076f7182e109))
* **cli:** keep the drive letter of an absolute Windows eval set path ([#1239](https://github.com/google/adk-js/issues/1239)) ([144efc5](https://github.com/google/adk-js/commit/144efc547afe1710da361fff1aefd284f6006da3))
* **code_executors:** fix ContainerCodeExecutor container lifecycle and image build caching ([#1268](https://github.com/google/adk-js/issues/1268)) ([e004394](https://github.com/google/adk-js/commit/e004394c0d7c26b96123093149086d504d942d68))
* **context:** retain nonadjacent tool call and response pairs ([#1152](https://github.com/google/adk-js/issues/1152)) ([99dc7df](https://github.com/google/adk-js/commit/99dc7df5dc0be511e5fd771d7447b0d166426e57))
* **core:** clarify OpenAPI OperationParser docstring helpers and error messages ([#1289](https://github.com/google/adk-js/issues/1289)) ([68b4173](https://github.com/google/adk-js/commit/68b417314b2eb36ef6aa66c5b96caf1e3b7b6e26))
* **core:** combine duplicate header entries in mergeTrackingHeaders ([#1283](https://github.com/google/adk-js/issues/1283)) ([203e1f8](https://github.com/google/adk-js/commit/203e1f8997496dac0da4f713317dc686e48a7480))
* **core:** guard null and prototype keys in failover_utils ([#1281](https://github.com/google/adk-js/issues/1281)) ([9230e51](https://github.com/google/adk-js/commit/9230e515f9c8e3c8304a1facafe3516a7342e81c))
* **core:** invoke plugin beforeAgentCallback and afterAgentCallback ([#1137](https://github.com/google/adk-js/issues/1137)) ([2fea9df](https://github.com/google/adk-js/commit/2fea9dfd26b96e05292d4c6e228731cd67b11831))
* **core:** normalize artifact MIME types and use placeholders for binary instructions ([#1282](https://github.com/google/adk-js/issues/1282)) ([915dbe2](https://github.com/google/adk-js/commit/915dbe25e429529dd08c3fb109609479d6d552a1))
* **core:** order browser export condition and types in core/package.json ([#1274](https://github.com/google/adk-js/issues/1274)) ([8c0bb43](https://github.com/google/adk-js/commit/8c0bb433c692cc3490d41b87e45f70155cc70d37))
* **core:** propagate partial flag in NlPlanningResponseProcessor ([#1286](https://github.com/google/adk-js/issues/1286)) ([de7f94b](https://github.com/google/adk-js/commit/de7f94b3860e852e35841ead24327766361a2209))
* **core:** read environment variables safely in the browser ([#1186](https://github.com/google/adk-js/issues/1186)) ([7595ed5](https://github.com/google/adk-js/commit/7595ed52c820335af4b5e62f5633ff433d40bd5c))
* **core:** skip registered global providers in maybeSetOtelProviders ([#1291](https://github.com/google/adk-js/issues/1291)) ([a839a9a](https://github.com/google/adk-js/commit/a839a9a5f943c35b1081919ddc951c2a0e21fb66))
* **core:** update LoadMemoryTool description and LoadMemoryResponse types ([#1288](https://github.com/google/adk-js/issues/1288)) ([c7eb73f](https://github.com/google/adk-js/commit/c7eb73f303ca7fdd1022b89b9f0222bd781a02a0))
* **models:** shallow-copy inlineData and fileData before stripping displayName ([#1275](https://github.com/google/adk-js/issues/1275)) ([6ac2ad2](https://github.com/google/adk-js/commit/6ac2ad2f92ed0e1b9648a9d00b302b3b63e61701))
* **server:** prevent path traversal in loadDotenvForAgent and eval set routes ([#1264](https://github.com/google/adk-js/issues/1264)) ([f6723b8](https://github.com/google/adk-js/commit/f6723b8c141398e22a5b9af280907267b59e64c7))
* **sessions:** fix DatabaseSessionService datetime precision, schema init, and StaleSessionError ([#1263](https://github.com/google/adk-js/issues/1263)) ([5742de1](https://github.com/google/adk-js/commit/5742de11783805ed2e197f5114ed2f22eaec745a))
* **sessions:** keep temp: state in the session for the rest of the invocation ([#1209](https://github.com/google/adk-js/issues/1209)) ([c5477e1](https://github.com/google/adk-js/commit/c5477e196b56e24dd6f7bbf880e1c8045066e540))
* **sessions:** preserve empty user ID filters in database lists ([#1231](https://github.com/google/adk-js/issues/1231)) ([dd3aa51](https://github.com/google/adk-js/commit/dd3aa514884fc51aedd6bd770a070452b4dea42d))
* **skills:** key nested skill resources by forward-slash paths on Windows ([#1188](https://github.com/google/adk-js/issues/1188)) ([81eadef](https://github.com/google/adk-js/commit/81eadef13ed2948662a82fb7c0243a6c0c83620d))
* **skills:** run a skill script named without the scripts/ prefix ([#1254](https://github.com/google/adk-js/issues/1254)) ([86a2492](https://github.com/google/adk-js/commit/86a249271e995a25e3936a720fd5606ed20cb5c9))
* **skills:** validate frontmatter delimiters, empty mappings, and 0-byte zip files ([#1278](https://github.com/google/adk-js/issues/1278)) ([9c7fe22](https://github.com/google/adk-js/commit/9c7fe221107c86ec30996b64ff426c4dadf68f9b))
* **telemetry:** ignore blank error types and support numeric tool error codes ([#1279](https://github.com/google/adk-js/issues/1279)) ([0dcfd57](https://github.com/google/adk-js/commit/0dcfd57204205ef15dba1ab3a2790937f912e8da))
* **tools:** pass the parent's current state to a reused AgentTool session ([#1207](https://github.com/google/adk-js/issues/1207)) ([ed302e5](https://github.com/google/adk-js/commit/ed302e5342957498de95118b5f9b7f75e0095bbf))
* **tools:** serialize array and object fields in RestApiTool form bodies ([#1208](https://github.com/google/adk-js/issues/1208)) ([482dcf8](https://github.com/google/adk-js/commit/482dcf8a85f47995aa44c96dcf1ad42c98c495d3))
* **tools:** serialize OpenAPI path, header, and cookie parameters and omit null values ([#1241](https://github.com/google/adk-js/issues/1241)) ([a178840](https://github.com/google/adk-js/commit/a178840c432b66e8d20543a8a3931bd33f5d270f))
* **tools:** validate GoogleApiToolset config, keep path schemas, and scope sample fetch ([#1284](https://github.com/google/adk-js/issues/1284)) ([40fb076](https://github.com/google/adk-js/commit/40fb0766e3ec0486cf7cc1e3fb66d7a9584d30fa))
* **utils:** keep schema constraints in the Gemini converter ([#1154](https://github.com/google/adk-js/issues/1154)) ([f37c2d3](https://github.com/google/adk-js/commit/f37c2d3d847a4b7c46db8b3e814765bb908ce3e8))
* **workflow:** handle thrown objects without constructors ([#1238](https://github.com/google/adk-js/issues/1238)) ([7393fd8](https://github.com/google/adk-js/commit/7393fd8c3d66e21cd2f6f6196217c05f577b3f1d))
* **workflow:** stop storing a node's input as a user turn ([#1169](https://github.com/google/adk-js/issues/1169)) ([22a244e](https://github.com/google/adk-js/commit/22a244e60dc3c6243fc4e49e50abff0f3140ccff)), closes [#720](https://github.com/google/adk-js/issues/720)
* **workflow:** wait for the runner to store node events (adk-python parity) ([#978](https://github.com/google/adk-js/issues/978)) ([a25cd30](https://github.com/google/adk-js/commit/a25cd300fd85b59ee02be0515ea8ef888f8cdebc))

## [2.4.0](https://github.com/google/adk-js/compare/adk-v2.3.0...adk-v2.4.0) (2026-10-28)

### Features

- **agents:** port adk-python v0.5.0 changes to agents ([#1104](https://github.com/google/adk-js/issues/1104)) ([0b905df](https://github.com/google/adk-js/commit/0b905df63d0f4a00da81110036e62f0448d05916))
- **agents:** port adk-python v1.0.0 changes to agents ([#1109](https://github.com/google/adk-js/issues/1109)) ([c33d2de](https://github.com/google/adk-js/commit/c33d2de61a19f7d30ac50e328161cb5a8f9b2530))
- **cli:** port adk-python v1.0.0 changes to cli ([#1123](https://github.com/google/adk-js/issues/1123)) ([bb9a49a](https://github.com/google/adk-js/commit/bb9a49a52cda7e6d3c1d1f03cedcf46c34f99e2d))
- Ergonomic TypeScript client for remote Vertex AI Agent Engine ([#522](https://github.com/google/adk-js/issues/522)) ([0f28dc9](https://github.com/google/adk-js/commit/0f28dc95cc87062a990efd56c774cf20cc3eb853))
- port adk-python v0.2.0 changes to agents, auth, events (+7 more) ([#1080](https://github.com/google/adk-js/issues/1080)) ([c5578bb](https://github.com/google/adk-js/commit/c5578bb2fb1c06c5be4a94bdfd70ae16badf712d))
- port adk-python v0.3.0 changes to agents, auth, cli (+6 more) ([#1091](https://github.com/google/adk-js/issues/1091)) ([0eb3ac5](https://github.com/google/adk-js/commit/0eb3ac5df65daacd9e217cf9fa014ee601f1813b))
- port adk-python v0.4.0 changes to agents, events, tools/openapi_tool ([#1100](https://github.com/google/adk-js/issues/1100)) ([218b77f](https://github.com/google/adk-js/commit/218b77f6f2c08a44d6c648daae4bbe971970d8fd))
- port adk-python v0.5.0 changes to artifacts, auth, events (+7 more) ([#1102](https://github.com/google/adk-js/issues/1102)) ([593c451](https://github.com/google/adk-js/commit/593c4516634a8e68f9da68cb06a1e80991572f48))
- port adk-python v1.0.0 changes to examples, runners, tools/apihub_tool (+1 more) ([#1112](https://github.com/google/adk-js/issues/1112)) ([687a201](https://github.com/google/adk-js/commit/687a2012a57857b0c1e2af3fdf89d4b110d796dd))
- **skills:** throw typed errors from the skill loader ([#1129](https://github.com/google/adk-js/issues/1129)) ([d3bf84d](https://github.com/google/adk-js/commit/d3bf84d037557357174e4771493ae347a80ec9e6))
- **tools:** port adk-python v0.2.0 changes to tools/google_api_tool ([#1079](https://github.com/google/adk-js/issues/1079)) ([3cab273](https://github.com/google/adk-js/commit/3cab2732208dd888027a7da9f0c4f43588e1dcf3))
- **tools:** port adk-python v0.3.0 changes to tools/application_integration_tool ([#1099](https://github.com/google/adk-js/issues/1099)) ([7e8880a](https://github.com/google/adk-js/commit/7e8880a8cac0dc4469569bb1d1212c2d8c55c3e2))
- **tools:** port adk-python v0.3.0 changes to tools/openapi_tool ([#1093](https://github.com/google/adk-js/issues/1093)) ([a0a04cc](https://github.com/google/adk-js/commit/a0a04cc9021d0774ed907f53f6eea7f08613c73f))
- **tools:** port adk-python v1.0.0 changes to tools ([#1108](https://github.com/google/adk-js/issues/1108)) ([f9ffb18](https://github.com/google/adk-js/commit/f9ffb18eed7974a6a476b9dd6312b03dca206b09))
- **tools:** port adk-python v1.0.0 changes to tools/application_integration_tool ([#1122](https://github.com/google/adk-js/issues/1122)) ([70944fe](https://github.com/google/adk-js/commit/70944fe4bd20d723d91d9bb9985f6f88ee236503))
- **tools:** port adk-python v1.0.0 changes to tools/google_api_tool ([#1113](https://github.com/google/adk-js/issues/1113)) ([53d885e](https://github.com/google/adk-js/commit/53d885e164ce00887679a4d3d86a94f34b619002))

### Bug Fixes

- **agents:** exclude foreign agent thought parts in convertForeignEvent ([#1045](https://github.com/google/adk-js/issues/1045)) ([17fc8e1](https://github.com/google/adk-js/commit/17fc8e1e7615f8574068a5a475cbb6c8547f7aa1))
- **code-executors:** define crop in the data-file helper ([#994](https://github.com/google/adk-js/issues/994)) ([934d6bf](https://github.com/google/adk-js/commit/934d6bf981cc8391dcae37632bbf18fd857233f5))
- **code-executors:** isolate ContainerCodeExecutor state per session ([#887](https://github.com/google/adk-js/issues/887)) ([7303749](https://github.com/google/adk-js/commit/73037495f08055fd3c4473c84898605997193f39))
- **core:** call BaseToolset.processLlmRequest in LlmAgent ([#1033](https://github.com/google/adk-js/issues/1033)) ([#1083](https://github.com/google/adk-js/issues/1083)) ([54dde37](https://github.com/google/adk-js/commit/54dde37a26ebe020fb27346fcdaf91aa53e8a0ca))
- **core:** honor Gemini instance vertexai config in canUseOutputSchemaWithTools ([#1103](https://github.com/google/adk-js/issues/1103)) ([#1106](https://github.com/google/adk-js/issues/1106)) ([36b6f91](https://github.com/google/adk-js/commit/36b6f91c429a5930b1d730b8f6abf6df31d6bb93))
- **core:** inject the text of inlineData artifacts into instructions ([#1116](https://github.com/google/adk-js/issues/1116)) ([dc02f45](https://github.com/google/adk-js/commit/dc02f453518db7078396e4121d568a179619935c))
- **core:** mark rejected tasks done before await resumes ([#995](https://github.com/google/adk-js/issues/995)) ([e667745](https://github.com/google/adk-js/commit/e66774524470f19c43c56ca77d6fc379919793f4))
- **core:** preserve repeated HTTP header values ([#970](https://github.com/google/adk-js/issues/970)) ([910ad9f](https://github.com/google/adk-js/commit/910ad9f9ba73f9644cda01c24910090d179afc03))
- **core:** remove orphaned fragment from onToolErrorCallback JSDoc ([#1019](https://github.com/google/adk-js/issues/1019)) ([48e5423](https://github.com/google/adk-js/commit/48e5423b7c7a0daca84df420f996e498087218f5))
- **integrations:** honor maxOutputTokens, set finishReason and sanitize tool ids on Claude ([#1139](https://github.com/google/adk-js/issues/1139)) ([cfb4764](https://github.com/google/adk-js/commit/cfb4764c1b51536ea39577abfe7dfd2e8df15a79))
- **models:** fail over synchronous delegate initialization errors ([#1153](https://github.com/google/adk-js/issues/1153)) ([31b3500](https://github.com/google/adk-js/commit/31b3500d4fe9b72d16ac02b9f381be889cd79da8))
- resolve Windows CI port-exclusion EACCES and temp-dir EBUSY failures ([#1071](https://github.com/google/adk-js/issues/1071)) ([ecfe257](https://github.com/google/adk-js/commit/ecfe257fcd046af401d28b3f3378b5eae10ffea2))
- **sessions:** reject a stale session in appendEvent instead of reloading it ([#1182](https://github.com/google/adk-js/issues/1182)) ([1b7d94f](https://github.com/google/adk-js/commit/1b7d94f65622e01247c4cef6b8201037c4d1c1c4))
- **skills:** report a missing or non-directory path in validateSkillDir ([#1086](https://github.com/google/adk-js/issues/1086)) ([9da07da](https://github.com/google/adk-js/commit/9da07da369665125c7545a1500b3bb3cc53bce72))
- **skills:** require a line of exactly --- as the SKILL.md frontmatter delimiter ([#1136](https://github.com/google/adk-js/issues/1136)) ([05739b5](https://github.com/google/adk-js/commit/05739b59883c81599448632888cb21b65b60148e))
- **telemetry:** avoid duplicate tracer registration ([#1082](https://github.com/google/adk-js/issues/1082)) ([120c282](https://github.com/google/adk-js/commit/120c28252e57d0bc1ba32c2daabbc0964a4dd50e))
- **telemetry:** report tool error types on spans ([#956](https://github.com/google/adk-js/issues/956)) ([b255d60](https://github.com/google/adk-js/commit/b255d60e51df0f86dc9ebd99d6f48dc8f088301a))
- **tools:** match adk-python's empty-object schema, OAuth2 exchange and object-body parsing in op... ([#1181](https://github.com/google/adk-js/issues/1181)) ([0a96b46](https://github.com/google/adk-js/commit/0a96b46e2e0b2cc0614784fbbaa4b69295d05b2e))
- **tools:** return full memory entries from LoadMemoryTool ([#1177](https://github.com/google/adk-js/issues/1177)) ([0607350](https://github.com/google/adk-js/commit/06073500f9fcaa1e3ab25478c41661431908bb5c))
- **tools:** send array query parameters as repeated keys in RestApiTool ([#1135](https://github.com/google/adk-js/issues/1135)) ([f799919](https://github.com/google/adk-js/commit/f79991927dd7116fcfa67e9e9c606f2a4a0edf67))

### Performance Improvements

- **sessions:** move stale-session event reload out of appendEvent's row lock ([#831](https://github.com/google/adk-js/issues/831)) ([fb6907b](https://github.com/google/adk-js/commit/fb6907bc08e39bd2a04f88e2c9ad716e4f554398))

## [2.3.0](https://github.com/google/adk-js/compare/adk-v2.2.0...adk-v2.3.0) (2026-10-13)

### Features

- **agents:** port agents features from adk-python ([#1070](https://github.com/google/adk-js/issues/1070)) ([31a56e8](https://github.com/google/adk-js/commit/31a56e8eded2f7ab5b09c4f3d9548f2e710f41eb))
- **auth:** bring auth to parity with adk-python v0.1.0 ([#1013](https://github.com/google/adk-js/issues/1013)) ([4cefafc](https://github.com/google/adk-js/commit/4cefafcd114fb597f08d511eb34c4f8c69394df7))
- **cli:** bring cli to parity with adk-python v0.1.0 ([#1049](https://github.com/google/adk-js/issues/1049)) ([ecb6bd1](https://github.com/google/adk-js/commit/ecb6bd13d69ad9e442d1936e5c23da08cd0d398e))
- **events:** reserve __adk_internal_ customMetadata keys for ADK (adk-python parity) ([#977](https://github.com/google/adk-js/issues/977)) ([2dc6f47](https://github.com/google/adk-js/commit/2dc6f4755594f48df2e7ae260a561e33650b9022))
- **flows:** bring flows to parity with adk-python v0.1.0 ([#1048](https://github.com/google/adk-js/issues/1048)) ([94b547b](https://github.com/google/adk-js/commit/94b547be3a1807bcc7979044a9ad269b642453bf))
- **models:** bring models to parity with adk-python v0.1.0 (Scott's foundry impl with task generation pipeline and one task for subsystem) ([#981](https://github.com/google/adk-js/issues/981)) ([03206c8](https://github.com/google/adk-js/commit/03206c8b91d8889ebdf072191c9ceb9e2c378a7a))
- **plugins:** add DebugLoggingPlugin with full Python parity ([#920](https://github.com/google/adk-js/issues/920)) ([6482917](https://github.com/google/adk-js/commit/64829176aadb51c09dcc79219a6682dd2cee530e))
- **plugins:** add ToolCallIntegrityPlugin (adk-python parity) ([#979](https://github.com/google/adk-js/issues/979)) ([d7b6f04](https://github.com/google/adk-js/commit/d7b6f04f56242c55e76905ab3d0a7aefe26c276a))
- **runner:** add opt-in autoCreateSession (adk-python parity) ([#967](https://github.com/google/adk-js/issues/967)) ([5ad45af](https://github.com/google/adk-js/commit/5ad45af3f6aa3151ad80554ec136539569b10d87))
- **sessions:** bring sessions to parity with adk-python v0.1.0 ([#1004](https://github.com/google/adk-js/issues/1004)) ([a4e3cb5](https://github.com/google/adk-js/commit/a4e3cb51135f3f2a3172902bbcc18498747c2611))
- **telemetry:** bring telemetry to parity with adk-python v0.1.0 ([#963](https://github.com/google/adk-js/issues/963)) ([4395fad](https://github.com/google/adk-js/commit/4395fad8da70a4123cb0b49da98c89883541b0ea))
- **tools:** bring apihub_tool to parity with adk-python v0.1.0 ([#1015](https://github.com/google/adk-js/issues/1015)) ([0e78193](https://github.com/google/adk-js/commit/0e7819345a26a600d3e02214785304c6889c62fc))
- **tools:** bring application_integration_tool to parity with adk-python v0.1.0 ([#1016](https://github.com/google/adk-js/issues/1016)) ([d315993](https://github.com/google/adk-js/commit/d315993add90f43b630a13ee4c8dbbf19f1d90e2))
- **tools:** bring google_api_tool to parity with adk-python v0.1.0 ([#1014](https://github.com/google/adk-js/issues/1014)) ([ef1b383](https://github.com/google/adk-js/commit/ef1b3830b05a0e5922160dd28239ad6d10266176))
- **tools:** bring mcp_tool to parity with adk-python v0.1.0 ([#1047](https://github.com/google/adk-js/issues/1047)) ([6362192](https://github.com/google/adk-js/commit/63621924f009acd6421fce030b4c76d812148fd8))
- **tools:** bring tools to parity with adk-python v0.1.0 ([#1046](https://github.com/google/adk-js/issues/1046)) ([e4bb8ee](https://github.com/google/adk-js/commit/e4bb8ee66f966d95c85569401389e785f4736680))
- **tools:** validate ExampleTool examples at construction ([#968](https://github.com/google/adk-js/issues/968)) ([46c6feb](https://github.com/google/adk-js/commit/46c6feb851be096ac701bd3de7850162fbdcb1d3))

### Bug Fixes

- **artifacts:** populate canonicalUri on in-memory artifact versions ([#966](https://github.com/google/adk-js/issues/966)) ([8657909](https://github.com/google/adk-js/commit/86579095ac18de0f35b605cfaac05ba8803a1cca))
- **code_executors:** run client-side code by default and match adk-python output ([#1003](https://github.com/google/adk-js/issues/1003)) ([9839754](https://github.com/google/adk-js/commit/9839754d8e718ecc99ef63cf522685406658a811))
- **core:** consolidate the two extension to MIME type tables ([#972](https://github.com/google/adk-js/issues/972)) ([6c52d29](https://github.com/google/adk-js/commit/6c52d2942f9e74550f1dbdf3b1b09dd0c930da1f))
- **core:** convert JSON Schema boolean nodes to object schemas in toGeminiSchema ([#937](https://github.com/google/adk-js/issues/937)) ([5d13f15](https://github.com/google/adk-js/commit/5d13f15bd85bd703f16f66354600368502571b92))
- **core:** end call_llm span in finally when runAsync exits early ([#1068](https://github.com/google/adk-js/issues/1068)) ([966d49c](https://github.com/google/adk-js/commit/966d49c7eb072611fc49766d09355a11823680d9))
- **core:** give VertexAiSessionService a null-prototype Session.state ([#971](https://github.com/google/adk-js/issues/971)) ([31dc067](https://github.com/google/adk-js/commit/31dc06796e807d2672083a5ee278945e1e45ef1a))
- **core:** keep ${...} and escaped braces in instructions as literal text ([#959](https://github.com/google/adk-js/issues/959)) ([ebf94c6](https://github.com/google/adk-js/commit/ebf94c672cb8c50e09b1f4bd0bfc6bfefd2faf4e))
- **core:** keep one event id across partial chunks of a streamed response ([#1042](https://github.com/google/adk-js/issues/1042)) ([#1069](https://github.com/google/adk-js/issues/1069)) ([5e31749](https://github.com/google/adk-js/commit/5e317493a1b7291920b03daa3b0a33a7a10e401e))
- **core:** normalize tool responses before afterToolCallback runs ([#1035](https://github.com/google/adk-js/issues/1035)) ([#1061](https://github.com/google/adk-js/issues/1061)) ([43ba911](https://github.com/google/adk-js/commit/43ba9117415806ef85767f07b635c2839b9f9c42))
- **core:** persist sandbox name in _code_execution_context state delta ([#1039](https://github.com/google/adk-js/issues/1039)) ([#1065](https://github.com/google/adk-js/issues/1065)) ([3700444](https://github.com/google/adk-js/commit/370044469b74497885403fc690e3943a9ab163ae))
- **core:** prefer explicit appName over app.name in Runner ([#1040](https://github.com/google/adk-js/issues/1040)) ([#1066](https://github.com/google/adk-js/issues/1066)) ([67ea8a6](https://github.com/google/adk-js/commit/67ea8a6e99ce7e79d6a567c2895734f30ce6025e))
- **core:** require HTTPS for implicit Google API auth ([#952](https://github.com/google/adk-js/issues/952)) ([98cb542](https://github.com/google/adk-js/commit/98cb5428f30c9c7af7a3d2a412f382d1323cc9e3))
- **core:** set llmRequest.model to selected route model in RoutedLlm ([#1062](https://github.com/google/adk-js/issues/1062)) ([5e7af7e](https://github.com/google/adk-js/commit/5e7af7e767f29c13de30320403fe84b26b163a94))
- **core:** stop parent step loop after transfer_to_agent in SSE mode ([#1063](https://github.com/google/adk-js/issues/1063)) ([f42e5c2](https://github.com/google/adk-js/commit/f42e5c29cda850063e0f7cab4abbb688d5fe7c8d))
- **core:** use ^1.9.0 range for @opentelemetry/api ([#1041](https://github.com/google/adk-js/issues/1041)) ([#1067](https://github.com/google/adk-js/issues/1067)) ([47fadc9](https://github.com/google/adk-js/commit/47fadc9ab1855ea03bc2ef75d8295d3fa4a03da8))
- **logger:** map numeric levels to Winston names ([#960](https://github.com/google/adk-js/issues/960)) ([e894d35](https://github.com/google/adk-js/commit/e894d35d76cca48b40a4f9d05823181bc466dd01))
- **models:** forward abortSignal in RoutedLlm.generateContentAsync ([#1038](https://github.com/google/adk-js/issues/1038)) ([#1064](https://github.com/google/adk-js/issues/1064)) ([8efe0fe](https://github.com/google/adk-js/commit/8efe0fe60e1c743aed929b96aec9953f784a1ae1))
- **models:** respect explicit vertexai: false when enterprise env vars are set ([#1044](https://github.com/google/adk-js/issues/1044)) ([ce75d16](https://github.com/google/adk-js/commit/ce75d1639cb2cbb650a46ed90422daafc946705b))
- pin a fetched agent card's RPC url(s) to the origin it was fetched from ([#829](https://github.com/google/adk-js/issues/829)) ([8429fce](https://github.com/google/adk-js/commit/8429fce63edaf5d910e3055ed014c602dfc10105))
- **planners:** keep all leading parallel function calls ([#991](https://github.com/google/adk-js/issues/991)) ([f744748](https://github.com/google/adk-js/commit/f744748870a97d948fc30db2dfb4b1e2891ffece))
- preserve falsy tool errors ([#957](https://github.com/google/adk-js/issues/957)) ([4f21d6f](https://github.com/google/adk-js/commit/4f21d6f64b352276ab3569d071905c2f4235a593))
- **runner:** seal aborted invocations in session history ([#976](https://github.com/google/adk-js/issues/976)) ([d77bbb1](https://github.com/google/adk-js/commit/d77bbb1659dc612bb26c18834f7840ee9e7500eb))
- **sessions:** follow nextPageToken when listing events in VertexAiSessionService.getSession ([#1029](https://github.com/google/adk-js/issues/1029)) ([#1043](https://github.com/google/adk-js/issues/1043)) ([245ba2e](https://github.com/google/adk-js/commit/245ba2e2931153ca85d71e84cf5b406c0182efd1))
- **utils:** decode base64 as UTF-8 in the browser ([#965](https://github.com/google/adk-js/issues/965)) ([0550cb0](https://github.com/google/adk-js/commit/0550cb0d9395610e59197f2e717b281aae822220))

## [2.2.0](https://github.com/google/adk-js/compare/adk-v2.1.0...adk-v2.2.0) (2026-09-30)

### Features

- **a2a:** attach session metadata to the task, working and input-required events ([#919](https://github.com/google/adk-js/issues/919)) ([86ff0a0](https://github.com/google/adk-js/commit/86ff0a0ffb7a8ddb7d7b8d2c6d5a61b5670a2621))
- **a2a:** publish the code-execution skill on the agent card ([#905](https://github.com/google/adk-js/issues/905)) ([98cb72c](https://github.com/google/adk-js/commit/98cb72c469159dcde6314e7f553ff790e528a532))
- **agents:** add planner support to LlmAgent ([#948](https://github.com/google/adk-js/issues/948)) ([54161f3](https://github.com/google/adk-js/commit/54161f3058742298cdb7ba502574659a5d22ce07))
- **core:** add WebMCPToolset for Chrome WebMCP (document.modelContext) tools ([#914](https://github.com/google/adk-js/issues/914)) ([e4709c2](https://github.com/google/adk-js/commit/e4709c22af5a20f19c78111a73dd66bc9fdf85ad))
- **core:** export the logger facade from the @google/adk public API ([#944](https://github.com/google/adk-js/issues/944)) ([402f132](https://github.com/google/adk-js/commit/402f13276e54256313e10a0d87edbce43bf4ece4))
- **examples:** bring examples to parity with adk-python v0.1.0 ([#931](https://github.com/google/adk-js/issues/931)) ([9cb0cbe](https://github.com/google/adk-js/commit/9cb0cbefa2d0ee50f7d8045218d5f684496558b3))
- **mcp:** send ADK tracking headers on MCP HTTP requests ([#962](https://github.com/google/adk-js/issues/962)) ([714eefc](https://github.com/google/adk-js/commit/714eefc424a61bca06bfa483cd50627a83dbf1a9))
- **memory:** forward MemoryEntry.id as the Vertex memoryId and declare customMetadata ([#947](https://github.com/google/adk-js/issues/947)) ([2d2d014](https://github.com/google/adk-js/commit/2d2d014a6caaf07bf02844d3f8ecb54bc203b42c))
- **planners:** port BasePlanner, BuiltInPlanner and PlanReActPlanner ([#941](https://github.com/google/adk-js/issues/941)) ([05d62ed](https://github.com/google/adk-js/commit/05d62ede343cf4e7f955a71b7b592987e87d77fe))
- **tools:** add tool_context module aliasing ToolContext to Context ([#945](https://github.com/google/adk-js/issues/945)) ([57b6831](https://github.com/google/adk-js/commit/57b6831f885fffc7a6be93b9dfc2a18459492af6))
- **tools:** bring openapi_tool to parity with adk-python v0.1.0 ([#924](https://github.com/google/adk-js/issues/924)) ([1729ddd](https://github.com/google/adk-js/commit/1729ddd4837e599f650a8f70cb37e693aa0b3376))

### Bug Fixes

- **artifacts:** stop a nested artifact leaking versions into its parent ([#918](https://github.com/google/adk-js/issues/918)) ([6a690d8](https://github.com/google/adk-js/commit/6a690d8aedac17d1fcc738b5608a36e0f226ab0c))
- **artifacts:** stringify GcsArtifactService customMetadata values ([#935](https://github.com/google/adk-js/issues/935)) ([e758e3f](https://github.com/google/adk-js/commit/e758e3f3578c82a275324300da7f9c239cfabdfd))
- **code-executors:** render an empty text part when a code execution result has no output ([#903](https://github.com/google/adk-js/issues/903)) ([032e171](https://github.com/google/adk-js/commit/032e1710c7984e7800b3c18fa12ef12b0bf301dc))
- **core:** convert boolean branches in anyOf and type arrays to object schemas ([#936](https://github.com/google/adk-js/issues/936)) ([61f946a](https://github.com/google/adk-js/commit/61f946afadfffcbd714924d7f52bbe4470f415cf))
- **core:** drop no-unused-vars suppressions from BasePlugin default callbacks ([#928](https://github.com/google/adk-js/issues/928)) ([96e7df6](https://github.com/google/adk-js/commit/96e7df682cd179211492439cf57318bd49fbf19f))
- **core:** exclude Gemini 3.5 Live Translate from Gemini 3.x Live routing (adk-python parity) ([#922](https://github.com/google/adk-js/issues/922)) ([8e0fa6a](https://github.com/google/adk-js/commit/8e0fa6ac0d2c68da734697fa3603429391d076c6))
- **core:** make safeStringify total in content_processor_utils ([#934](https://github.com/google/adk-js/issues/934)) ([f315570](https://github.com/google/adk-js/commit/f3155709a6054e1bde34fd3b8ceea953017a5ff6))
- **core:** route Gemini 3.x live audio by model family, not the '-flash-live' spelling ([#912](https://github.com/google/adk-js/issues/912)) ([cc53f30](https://github.com/google/adk-js/commit/cc53f30d7cd7f3df2fcd5f5c473feedef46847d2)), closes [#911](https://github.com/google/adk-js/issues/911)
- **memory:** keep tool and code execution events in Memory Bank writes ([#930](https://github.com/google/adk-js/issues/930)) ([78fdaf4](https://github.com/google/adk-js/commit/78fdaf4698959120a35bcad92bcefe09c9d3a1e9))
- **models:** close the Chrome reply envelope, and never show it ([#902](https://github.com/google/adk-js/issues/902)) ([6251a90](https://github.com/google/adk-js/commit/6251a9063dca3f6376b45349e4ba501fb161a1da))
- **models:** emit one input transcription on Gemini 3.x Live ([#943](https://github.com/google/adk-js/issues/943)) ([99269f6](https://github.com/google/adk-js/commit/99269f67115bf44aba96b76ea201753b257c1219))
- **openapi:** emit the body argument for a schema-less media type ([#907](https://github.com/google/adk-js/issues/907)) ([aad4b8a](https://github.com/google/adk-js/commit/aad4b8a9d379dd088929d795d942ba68a247a5e8))
- **openapi:** scan every 2xx media type for the return schema ([#917](https://github.com/google/adk-js/issues/917)) ([975b693](https://github.com/google/adk-js/commit/975b6931f28f5dca35b3c76ac98917b6a1d8e438))
- **schema:** drop a null member from an enum in toGeminiSchema ([#915](https://github.com/google/adk-js/issues/915)) ([eb92390](https://github.com/google/adk-js/commit/eb9239046f548f13a271aaed1ebfff595195fdc6))
- **security:** update adm-zip past vulnerable releases ([#923](https://github.com/google/adk-js/issues/923)) ([3c82d43](https://github.com/google/adk-js/commit/3c82d43d0d0c6681c281f404fcc4692aa5ff1103))
- **skills:** close the skill registry when the skill toolset closes ([#906](https://github.com/google/adk-js/issues/906)) ([76d9559](https://github.com/google/adk-js/commit/76d9559acef2a1c45bceaf5897b4d3c14857e9b3))
- **utils:** inline reused Zod v3 sub-schemas in genai declarations ([#904](https://github.com/google/adk-js/issues/904)) ([fb0bb12](https://github.com/google/adk-js/commit/fb0bb12d28cad91edb34119a5ea48c5eff845edf))

## [2.1.0](https://github.com/google/adk-js/compare/adk-v2.0.0...adk-v2.1.0) (2026-09-14)

### Features

- Add ContainerCodeExecutor for Docker-sandboxed code execution ([#541](https://github.com/google/adk-js/issues/541)) ([a52b669](https://github.com/google/adk-js/commit/a52b669b1d53e8897c0f6316fb007f22a5e91617))
- Add VertexAiRagMemoryService (Vertex AI RAG memory backend) ([#543](https://github.com/google/adk-js/issues/543)) ([8543e9c](https://github.com/google/adk-js/commit/8543e9c761f2a07013a37694c6469556f0b87388))
- **auth:** emit a PKCE S256 code challenge on the OAuth2 authorization URI ([#820](https://github.com/google/adk-js/issues/820)) ([6db4727](https://github.com/google/adk-js/commit/6db4727b1edd3f058e42d7c3a16c05be7d5b646f))
- **core:** export resetLogger from the @google/adk public API ([#882](https://github.com/google/adk-js/issues/882)) ([d4bdbd3](https://github.com/google/adk-js/commit/d4bdbd3f1152dee1b27f95d1c93feb830c558e42))
- **models:** add a Chrome Prompt API BaseLlm for the on-device model ([#843](https://github.com/google/adk-js/issues/843)) ([77b0803](https://github.com/google/adk-js/commit/77b08030479611c75dd559a68d18185b609f6e28))
- **plugins:** add ReflectAndRetryToolPlugin and ReflectAndRetryModelPlugin for self-healing error recovery ([#631](https://github.com/google/adk-js/issues/631)) ([1b6ea6d](https://github.com/google/adk-js/commit/1b6ea6db46597abb17ccbcdc948fcc4ed6cb20e0))
- Port the typed-errors module (errors/) from adk-python ([#583](https://github.com/google/adk-js/issues/583)) ([fab19d0](https://github.com/google/adk-js/commit/fab19d04cd1231567d363b49f5c657223e6842ba))
- Rethinking ForwardingArtifactService Interface (Part 2/2) ([#510](https://github.com/google/adk-js/issues/510)) ([cea2dca](https://github.com/google/adk-js/commit/cea2dca42e95bbffa6b7f5ae38e0f2f1db9cac35))
- Rethinking ForwardingArtifactService Interface and Removing Unnecessary Parameters in ADK JS (Part 1/2) ([#508](https://github.com/google/adk-js/issues/508)) ([77809e3](https://github.com/google/adk-js/commit/77809e312defcef1ecc19036b9dfd06bf72b6fa3))
- **tools:** port the adk-python v0.1.0 retrieval tools ([#854](https://github.com/google/adk-js/issues/854)) ([5ec1c94](https://github.com/google/adk-js/commit/5ec1c94a9591b87695b5e19c6b7d8b2b161762dc))

### Bug Fixes

- **a2a:** harden agent-card resolution against SSRF and a silent file read ([#832](https://github.com/google/adk-js/issues/832)) ([1bb1120](https://github.com/google/adk-js/commit/1bb11200befe614fdec5d3f4860e1fc623f4367e))
- **a2a:** propagate request metadata to agent execution ([#752](https://github.com/google/adk-js/issues/752)) ([#768](https://github.com/google/adk-js/issues/768)) ([bb2dd8f](https://github.com/google/adk-js/commit/bb2dd8f285e3360d5284a29756e9c06afcc3b4ce))
- **agent-registry:** declare the synthesised card default modes as media types ([#878](https://github.com/google/adk-js/issues/878)) ([2024ab2](https://github.com/google/adk-js/commit/2024ab2d736a8e6a6e02abc29a0d587473f54578))
- **agents:** carry request-input resume inputs in their own type ([#822](https://github.com/google/adk-js/issues/822)) ([8664b6e](https://github.com/google/adk-js/commit/8664b6e4937958a6faee79c20a0299ee3683dac6))
- always emit an array for the OpenAPI argument schema required key ([#895](https://github.com/google/adk-js/issues/895)) ([dc30492](https://github.com/google/adk-js/commit/dc304928f9b654502b74e999be7d220e3195defc))
- **artifacts:** list artifacts nested under another artifact ([#858](https://github.com/google/adk-js/issues/858)) ([caa2b4d](https://github.com/google/adk-js/commit/caa2b4d9d084ad7e0979fb1a6e7f07d786911ee3))
- **auth:** redact OAuth2 authorization code from malformed-callback-URI log ([#640](https://github.com/google/adk-js/issues/640)) ([08f4f24](https://github.com/google/adk-js/commit/08f4f24c45b31a1bc0d69fb464bdc4d3c2e6c67a))
- **auth:** reject an empty credentialKey before storing the credential ([#818](https://github.com/google/adk-js/issues/818)) ([8f792bb](https://github.com/google/adk-js/commit/8f792bbb98e8f360085b69a0dbafb3c1a071a4a4))
- **build:** make the web build loadable outside Node ([#837](https://github.com/google/adk-js/issues/837)) ([5b9c306](https://github.com/google/adk-js/commit/5b9c306ac99cf29bb63975fdd9fac977e79146c3))
- check every function response, not just the first, when resolving which agent to resume ([#810](https://github.com/google/adk-js/issues/810)) ([aee975f](https://github.com/google/adk-js/commit/aee975f516d7cd2b7589f5fe482697d05590981b))
- close two remaining author-blind confirmation-resolution paths ([#755](https://github.com/google/adk-js/issues/755)) ([f9d6d91](https://github.com/google/adk-js/commit/f9d6d914bbe33436d075bde798c99df5b26293ab))
- **context:** respect isolation scopes during compaction ([#830](https://github.com/google/adk-js/issues/830)) ([cda8433](https://github.com/google/adk-js/commit/cda84335bc5b046b10ced8366250b4a84be236f6))
- **core:** configure VertexAiSessionService from environment for vertexai:// URIs ([#898](https://github.com/google/adk-js/issues/898)) ([600b756](https://github.com/google/adk-js/commit/600b756d63e6d7248e9aafc34122d9c606dcee0b))
- **core:** drop the unused @mikro-orm/reflection dependency and pin the DB-driver manifest contract ([#814](https://github.com/google/adk-js/issues/814)) ([6ea9ce5](https://github.com/google/adk-js/commit/6ea9ce5b670b97c9bcbc506d83f5c5481c05c951))
- **core:** gracefully handle unregistered tool calls ([#790](https://github.com/google/adk-js/issues/790)) ([6be4195](https://github.com/google/adk-js/commit/6be4195aeee9fda7a7346607f2fa879d101f76a0))
- **core:** keep winston out of the published browser build by splitting the logger by platform ([#813](https://github.com/google/adk-js/issues/813)) ([c2c2ecb](https://github.com/google/adk-js/commit/c2c2ecb7456862c0175bb649266c173177374cf8))
- **core:** load artifacts and MCP resources when other tools are call… ([#639](https://github.com/google/adk-js/issues/639)) ([b723201](https://github.com/google/adk-js/commit/b72320146c2352b13d0e92ba8b33e96fb00945cb))
- **core:** make built-in tools resolvable by name ([#811](https://github.com/google/adk-js/issues/811)) ([e7fab37](https://github.com/google/adk-js/commit/e7fab3763f1bb8e072edf8f4753e8103838d95cb))
- **core:** make transfer and runtime tool confirmation work across runtimes ([#808](https://github.com/google/adk-js/issues/808)) ([6e251bb](https://github.com/google/adk-js/commit/6e251bb1e2d12bf279148b812d9de77244c0bfa5))
- **core:** redact inline data payloads from the resumption debug event dump ([#817](https://github.com/google/adk-js/issues/817)) ([0c9d9ba](https://github.com/google/adk-js/commit/0c9d9ba3d05e47f57138988fec878af114d29022))
- **core:** render an empty code block when an executableCode part has no code ([#868](https://github.com/google/adk-js/issues/868)) ([649afd0](https://github.com/google/adk-js/commit/649afd0248185b1f7ac7ff9a4ba5de95007f94f2))
- **core:** stop a surviving grandchild from hanging code execution ([#793](https://github.com/google/adk-js/issues/793)) ([173462a](https://github.com/google/adk-js/commit/173462ae07bcfa1155f8acdb96e71d49d2470b0c)), closes [#622](https://github.com/google/adk-js/issues/622)
- **core:** type the live session mock in gemini_llm_connection_test ([#849](https://github.com/google/adk-js/issues/849)) ([bfe904e](https://github.com/google/adk-js/commit/bfe904ee99b5de6e214d9eb67fa6c97dd355a06c))
- drop the redundant ExtendedInteractionSSEEvent self-cast in the streaming loop ([#827](https://github.com/google/adk-js/issues/827)) ([e9f187f](https://github.com/google/adk-js/commit/e9f187fc54bf1f26397d0dbd476b68d15a38e4f5))
- make the web build bundle and run in a browser ([#614](https://github.com/google/adk-js/issues/614)) ([fbd7f5a](https://github.com/google/adk-js/commit/fbd7f5aa8133ed25df33ddb46fc37ae65ff69c72))
- **memory:** log the memory bank create and generate responses at debug ([#876](https://github.com/google/adk-js/issues/876)) ([a16df12](https://github.com/google/adk-js/commit/a16df1238b005186ca2ed2d9978152f60fcb0891))
- name the searched app and user in the session not found error ([#864](https://github.com/google/adk-js/issues/864)) ([9bf885b](https://github.com/google/adk-js/commit/9bf885bee2a1144b8337f8fd6f1e7195d6a3b8d3))
- preserve EventActions when a long-running tool returns no response ([#571](https://github.com/google/adk-js/issues/571)) ([c6ad9c2](https://github.com/google/adk-js/commit/c6ad9c277253fb07076f1180169679810b922efd))
- scrub credential material before forwarding to a remote A2A peer ([#767](https://github.com/google/adk-js/issues/767)) ([f3c27fd](https://github.com/google/adk-js/commit/f3c27fde193a1c095f3fb358b9304ce66d954ee3))
- **sessions:** handle Cloud SQL Unix socket connections ([#871](https://github.com/google/adk-js/issues/871)) ([3b59a2c](https://github.com/google/adk-js/commit/3b59a2c0b361e229ee3b8c26e93588fb512773db))
- **sessions:** import Client from the @google-cloud/vertexai package root ([#801](https://github.com/google/adk-js/issues/801)) ([3aaf49b](https://github.com/google/adk-js/commit/3aaf49bbd22eadc5dbfd6b957623598e4d3f7def))
- **sessions:** store the event timestamp with sub-second precision on MySQL ([#881](https://github.com/google/adk-js/issues/881)) ([1a0ffb9](https://github.com/google/adk-js/commit/1a0ffb9eeb6d268d1e02daf1d3c6ddddd3cb894b))
- **telemetry:** declare the discarded responseSchema binding instead of disabling the lint rule ([#865](https://github.com/google/adk-js/issues/865)) ([c472b75](https://github.com/google/adk-js/commit/c472b750a1f39b18d8a34e95721ebaa32cd0d887))
- **telemetry:** prune credential-bearing httpOptions from the traced request ([#815](https://github.com/google/adk-js/issues/815)) ([bf44a35](https://github.com/google/adk-js/commit/bf44a35248af296fb406f61dd6a2040db62a173f))
- **tools:** drop no-unused-vars suppressions in BaseToolset.processLlmRequest ([#851](https://github.com/google/adk-js/issues/851)) ([1a699f4](https://github.com/google/adk-js/commit/1a699f4e1ba4ab6b0cc2c08607ef8363c0ecd434))
- **tools:** reject an unusable OpenAPI HTTP credential instead of sending an unauthenticated request ([#816](https://github.com/google/adk-js/issues/816)) ([8e1689a](https://github.com/google/adk-js/commit/8e1689a362843f42c8652678c66332b985590659))
- type the load_mcp_resource LlmRequest fixtures instead of double-casting ([#836](https://github.com/google/adk-js/issues/836)) ([071f795](https://github.com/google/adk-js/commit/071f795b9dc57449f95e8cba51615d75566cf02e))
- **utils:** drop the unused zod value behind MCPToolSchema instead of disabling the lint rule ([#860](https://github.com/google/adk-js/issues/860)) ([b4391ca](https://github.com/google/adk-js/commit/b4391ca833a570af81fa92c415801f4d7c5188d0))

### Performance Improvements

- **core:** import MikroORM on first database use ([#812](https://github.com/google/adk-js/issues/812)) ([c86ca2b](https://github.com/google/adk-js/commit/c86ca2b8cc378f048fb5ba35013550dd0c8c163a))

## [2.0.0](https://github.com/google/adk-js/compare/adk-v1.6.0...adk-v2.0.0) (2026-08-20)

### ⚠ BREAKING CHANGES

- **workflow:** `LLMAgentWrapper` and `LLMAgentWrapperConfig` are removed. An agent is a workflow node as itself — pass it to an edge or `node()` directly. A non-`LlmAgent` agent used as a node no longer has the node input appended to its conversation, nor its final model text promoted to the node output.
- **workflow:** `InvocationContext.agent` is now optional. Code reading it outside an agent's own execution must handle `undefined`; inside one, prefer `requireAgent(ctx)`.
- **agents:** constructing a `SequentialAgent`, `ParallelAgent` or `LoopAgent` now logs a deprecation warning once per class per process. The classes are otherwise unchanged and keep working.
- **agents:** `BaseAgent` now extends `BaseNode`, so subclasses inherit `rerunOnResume`, `waitForOutput`, `retryConfig`, `timeout`, `inputSchema`, `outputSchema` and `stateSchema`. A subclass that declares a field of the same name now collides with the inherited one. `BaseAgent.description` is also no longer `undefined` when unset.
- **workflow:** a dynamic `ctx.runNode()` child that raises an interrupt and re-reads `ctx.resumeInputs` on re-run must now declare `rerunOnResume: true`. With the default it is completed with the raw reply as its output instead of re-running. `Workflow` is still @experimental.
- **workflow:** add engine core — execution model, graph, and node registry (Part 2) ([#588](https://github.com/google/adk-js/issues/588))
- **workflow:** event model extensions and shared node primitives (Part 1) ([#587](https://github.com/google/adk-js/issues/587))

### Features

- **agents:** deprecate SequentialAgent, ParallelAgent and LoopAgent ([#679](https://github.com/google/adk-js/issues/679)) ([63927e2](https://github.com/google/adk-js/commit/63927e23ab1c692a94f3b5d0acf159f9ec1bc825))
- **agents:** make BaseAgent a BaseNode ([#667](https://github.com/google/adk-js/issues/667)) ([4b0c605](https://github.com/google/adk-js/commit/4b0c60570e56d73890f842d01784d6bbf1f102f5))
- **core:** accept a bare Workflow as a root — runner, App and agent loader ([#680](https://github.com/google/adk-js/issues/680)) ([b3497e0](https://github.com/google/adk-js/commit/b3497e0ff2a931d954b4efa57337fc3a8b709056))
- **core:** graduate RoutedAgent and RoutedLlm out of experimental ([#783](https://github.com/google/adk-js/issues/783)) ([36e3fcb](https://github.com/google/adk-js/commit/36e3fcb2d4911dc1ca7790eecbd8d638e4465414))
- **core:** implement Runner.runLive and LlmAgent live flow ([#523](https://github.com/google/adk-js/issues/523)) ([48165a8](https://github.com/google/adk-js/commit/48165a8b74c23d02c1b57afa5a0d0681f80a0bd2))
- **dev:** render graph workflows in the dev UI agent graph ([#654](https://github.com/google/adk-js/issues/654)) ([434a43e](https://github.com/google/adk-js/commit/434a43e90fd67fb0e72e879ab992716c4a7efbe9))
- Honor GOOGLE_GENAI_USE_ENTERPRISE in getExpressModeApiKey() (adk-python parity) ([#569](https://github.com/google/adk-js/issues/569)) ([444f30b](https://github.com/google/adk-js/commit/444f30bb77e6cae3681f1f35d149b11b072543bc))
- **plugins:** add before/after node callbacks ([#659](https://github.com/google/adk-js/issues/659)) ([e03bbad](https://github.com/google/adk-js/commit/e03bbadb2120f924e4696c348efacc1720f5784a))
- Port the environment abstraction (BaseEnvironment, ExecutionResult, LocalEnvironment) from adk-python ([#582](https://github.com/google/adk-js/issues/582)) ([f7f541e](https://github.com/google/adk-js/commit/f7f541e0730de5a3f0c14b2dae40189ac461aecb))
- **tools:** FunctionTool require_confirmation — HITL approval (Part 7) ([#594](https://github.com/google/adk-js/issues/594)) ([d2ae57b](https://github.com/google/adk-js/commit/d2ae57b071ab4db7ea636b0d40e9b8ae93307222))
- **utils:** enforce schemas declared in the genai dialect, not just Zod ([#663](https://github.com/google/adk-js/issues/663)) ([392511a](https://github.com/google/adk-js/commit/392511ae92732536d6f4079e1823e52954b23a45))
- **workflow:** add engine core — execution model, graph, and node registry (Part 2) ([#588](https://github.com/google/adk-js/issues/588)) ([672dbde](https://github.com/google/adk-js/commit/672dbdeb9c2e6726f2f223e47efb2aa7e4fe0e0d))
- **workflow:** built-in Function and Tool nodes (Part 3) ([#590](https://github.com/google/adk-js/issues/590)) ([68aebdb](https://github.com/google/adk-js/commit/68aebdbfa4aa87a40fd7e49c70fc1dca05da985e))
- **workflow:** drive workflows as nodes and remove WorkflowAgent ([#688](https://github.com/google/adk-js/issues/688)) ([534546f](https://github.com/google/adk-js/commit/534546f5f847fc677bbb9e5abe11beabebf9e574))
- **workflow:** enforce a node's declared stateSchema ([#713](https://github.com/google/adk-js/issues/713)) ([379e45c](https://github.com/google/adk-js/commit/379e45c44d96784034822445822f173146d92057))
- **workflow:** event model extensions and shared node primitives (Part 1) ([#587](https://github.com/google/adk-js/issues/587)) ([3865f3c](https://github.com/google/adk-js/commit/3865f3c05984ff6406b4f52a1db6c3bec6bde574))
- **workflow:** let ctx.runNode() take what edges take ([#683](https://github.com/google/adk-js/issues/683)) ([53535d3](https://github.com/google/adk-js/commit/53535d345e3abcbc15613e4fe12dc3661fb36942))
- **workflow:** LLM-agent-as-node, task mode, and node-as-tool (Part 6) ([#593](https://github.com/google/adk-js/issues/593)) ([5334b45](https://github.com/google/adk-js/commit/5334b4502edc8e8086b11d7e679b6decee944d67))
- **workflow:** make isolationScope real by filtering LLM contents on it ([#656](https://github.com/google/adk-js/issues/656)) ([bdc9090](https://github.com/google/adk-js/commit/bdc90901edd6ce64acc97f349a11e485ede5c234))
- **workflow:** ParallelWorker and JoinNode (Part 4) ([#591](https://github.com/google/adk-js/issues/591)) ([13f9995](https://github.com/google/adk-js/commit/13f9995c275dbf9844c1108f22b613966d0d5ccb))
- **workflow:** record a failed node as a NodeErrorEvent ([#657](https://github.com/google/adk-js/issues/657)) ([e5025e9](https://github.com/google/adk-js/commit/e5025e9cbe1d8889d386efaca811963952beb064))
- **workflow:** trace workflow and node execution with OpenTelemetry ([#653](https://github.com/google/adk-js/issues/653)) ([d0f19c5](https://github.com/google/adk-js/commit/d0f19c5eb287c2318335e8f0449698395a8f6663))
- **workflow:** workflow runner and public API (Part 5) ([#592](https://github.com/google/adk-js/issues/592)) ([1b90f3b](https://github.com/google/adk-js/commit/1b90f3b35b8b4e4a9d9e902b9ab6023d05390b69))

### Bug Fixes

- **agents:** bind a human-in-the-loop confirmation to the action it approves ([#771](https://github.com/google/adk-js/issues/771)) ([2d1bb44](https://github.com/google/adk-js/commit/2d1bb449c257ed12ae91e22f36eb8d11f8955f9a))
- **agents:** keep usage metadata from content-less streaming responses ([#646](https://github.com/google/adk-js/issues/646)) ([2e58422](https://github.com/google/adk-js/commit/2e584224c715275fc8c77e53bf48046cfd2ed66d)), closes [#645](https://github.com/google/adk-js/issues/645)
- **agents:** persist processLlmRequest state changes ([#630](https://github.com/google/adk-js/issues/630)) ([9360bf2](https://github.com/google/adk-js/commit/9360bf24b8de699fedab692a826011aa119fd093))
- **agents:** stop warning about transfer config the author never set ([#746](https://github.com/google/adk-js/issues/746)) ([5860560](https://github.com/google/adk-js/commit/58605605ce16c452f99e1ad240792c585e89de21)), closes [#725](https://github.com/google/adk-js/issues/725) [#726](https://github.com/google/adk-js/issues/726)
- **auth:** bind a credential response to the request that asked for it ([#775](https://github.com/google/adk-js/issues/775)) ([10ae7bd](https://github.com/google/adk-js/commit/10ae7bdd24d0a7bdef856a15b67255c617f5ce9d))
- **cli:** keep one broken agent from killing the dev server; surface HITL prompts and errors in `adk run` ([#633](https://github.com/google/adk-js/issues/633)) ([a98d132](https://github.com/google/adk-js/commit/a98d132f7122f3cca1bce4121ce81610db5b1084))
- **dev:** stop an empty node response vanishing from the transcript ([#765](https://github.com/google/adk-js/issues/765)) ([af3a821](https://github.com/google/adk-js/commit/af3a82144261470eb59672ee535f2fa1ccf78e00)), closes [#728](https://github.com/google/adk-js/issues/728)
- encode and validate OpenAPI path parameters in RestApiTool ([#638](https://github.com/google/adk-js/issues/638)) ([cedd2a5](https://github.com/google/adk-js/commit/cedd2a5fd378ca11e0ebdd6d6689e445a7493407))
- **models:** consult GOOGLE_API_KEY on the Gemini API path ([#748](https://github.com/google/adk-js/issues/748)) ([60a3c67](https://github.com/google/adk-js/commit/60a3c6732b5100bcf67df9d806a64fdb2049bc72)), closes [#712](https://github.com/google/adk-js/issues/712)
- resolve the browser export condition in core and integrations ([#618](https://github.com/google/adk-js/issues/618)) ([0f9f73d](https://github.com/google/adk-js/commit/0f9f73d4fc0577f1ed8d474451e53d4a2ca2f720))
- **runner:** stop warning about workflow nodes when resuming ([#672](https://github.com/google/adk-js/issues/672)) ([e294c4d](https://github.com/google/adk-js/commit/e294c4d5632496b896dd7557c1ba915a1989d2c5))
- **sessions:** keep workflow event fields across the Agent Engine fallback path ([#649](https://github.com/google/adk-js/issues/649)) ([a493f74](https://github.com/google/adk-js/commit/a493f74d64dd54bb5ab179d1dddbf78bfccc9311))
- **sessions:** redact connection-URI password in unsupported-URI errors ([#602](https://github.com/google/adk-js/issues/602)) ([aee56e0](https://github.com/google/adk-js/commit/aee56e07a47df35bece844a91099c8ee760885aa))
- **sessions:** restore event round trip in VertexAiSessionService ([#565](https://github.com/google/adk-js/issues/565)) ([90b2417](https://github.com/google/adk-js/commit/90b2417a6355a05b491ab64d76b9af9b70d4781d))
- **sessions:** send the agent-transfer action under the name the API defines ([#660](https://github.com/google/adk-js/issues/660)) ([6a8224e](https://github.com/google/adk-js/commit/6a8224e997d9c4c1de4a558b5a4d46086387f982))
- **sessions:** stop a late event commit rolling a state key back ([#695](https://github.com/google/adk-js/issues/695)) ([86459dc](https://github.com/google/adk-js/commit/86459dcd24a001ad706c54b8d992dda3e11c8b4a))
- **skills:** materialize script output into a dedicated dir, not process.cwd() ([#620](https://github.com/google/adk-js/issues/620)) ([2ea08cf](https://github.com/google/adk-js/commit/2ea08cf8ba5fca65d678cdabecbf78713fee4106))
- **skills:** preserve binary skill assets as Buffer ([#644](https://github.com/google/adk-js/issues/644)) ([94cbe4a](https://github.com/google/adk-js/commit/94cbe4a5f44fb52a994a1e632d98cad64340d696))
- skip identity preamble when agent transfer is disabled ([#616](https://github.com/google/adk-js/issues/616)) ([09e2375](https://github.com/google/adk-js/commit/09e23757f0cbbd4dfbf71a4704c15ab1352d6434))
- StreamingMode.BIDI is accepted but has no effect — silently degrades to NONE with no error or warning ([#692](https://github.com/google/adk-js/issues/692)) ([8c1004f](https://github.com/google/adk-js/commit/8c1004ffbfdbe5aa5261fdec16441810f6e67e80)), closes [#676](https://github.com/google/adk-js/issues/676)
- **telemetry:** make a workflow's spans retrievable so its traces render ([#750](https://github.com/google/adk-js/issues/750)) ([63a5f43](https://github.com/google/adk-js/commit/63a5f4395e6367d5129ccd679b76104eb7e6a8d3))
- **tests:** give the local code executor tests a Windows-sized budget ([#662](https://github.com/google/adk-js/issues/662)) ([9726467](https://github.com/google/adk-js/commit/9726467f3eaa79a4f416811561371f501127431c))
- three defects found bug-bashing the graph-workflow docs samples ([#664](https://github.com/google/adk-js/issues/664)) ([e0dae58](https://github.com/google/adk-js/commit/e0dae584d43bab7ef068decb4743e6d6753d176f))
- **workflow:** apply node overrides to an already-built node ([#673](https://github.com/google/adk-js/issues/673)) ([a9dd7c6](https://github.com/google/adk-js/commit/a9dd7c6b0137417aaae5d6b0d1a33751d2566a20))
- **workflow:** check a structured HITL reply against its responseSchema ([#665](https://github.com/google/adk-js/issues/665)) ([238d600](https://github.com/google/adk-js/commit/238d600e24eb3a1c6ef0ce5e44fd951fa3d55d1e))
- **workflow:** don't replay a finished run on the next turn ([#637](https://github.com/google/adk-js/issues/637)) ([3e4f770](https://github.com/google/adk-js/commit/3e4f770333053ad32b33b3154d9ec062e1950c5a))
- **workflow:** emit the interrupt schema under the key clients read ([#686](https://github.com/google/adk-js/issues/686)) ([e84eb3f](https://github.com/google/adk-js/commit/e84eb3fa9953a5e21164adb69475e7678f4b6fbf))
- **workflow:** fail a node that reports an error instead of throwing ([#776](https://github.com/google/adk-js/issues/776)) ([8786718](https://github.com/google/adk-js/commit/87867184f71e311dea7b54ea4dd10e5a6cd90163))
- **workflow:** hand the START node the user's text, attachment or not ([#778](https://github.com/google/adk-js/issues/778)) ([7c65534](https://github.com/google/adk-js/commit/7c65534f6ef54c368eac9a7f9f560a09eedbf7d2))
- **workflow:** keep a jittered retry delay inside maxDelay ([#704](https://github.com/google/adk-js/issues/704)) ([c577510](https://github.com/google/adk-js/commit/c577510c9943ab0ae1871432d40f489b1693f019))
- **workflow:** let a child's pending interrupt hold its caller ([#759](https://github.com/google/adk-js/issues/759)) ([8b43818](https://github.com/google/adk-js/commit/8b43818548ed754fb678fd0ddc05e8fc4b28f9ce)), closes [#734](https://github.com/google/adk-js/issues/734)
- **workflow:** let a resumed graph route back through a node it already ran ([#700](https://github.com/google/adk-js/issues/700)) ([074827a](https://github.com/google/adk-js/commit/074827abdd4ac7dfb7c1b5ce743e9288c214a340))
- **workflow:** let an agent node converse and finish a confirmed tool call ([#703](https://github.com/google/adk-js/issues/703)) ([73b9443](https://github.com/google/adk-js/commit/73b9443910b0b11b9bb2f0f48c794e3d47891996))
- **workflow:** let an item that asks the user pause the whole worker ([#708](https://github.com/google/adk-js/issues/708)) ([d4a5373](https://github.com/google/adk-js/commit/d4a5373d4b8b706297a31a5f9379c75140d4db42))
- **workflow:** let two route keys share a destination node ([#763](https://github.com/google/adk-js/issues/763)) ([172ccb1](https://github.com/google/adk-js/commit/172ccb148c14990eec7435f7360f5349172369df)), closes [#740](https://github.com/google/adk-js/issues/740)
- **workflow:** match a retryable exception by its class name ([#705](https://github.com/google/adk-js/issues/705)) ([de31b04](https://github.com/google/adk-js/commit/de31b04ab518e7050039033df2a7acae4b0ace0f))
- **workflow:** record which nodes an output answers for ([#690](https://github.com/google/adk-js/issues/690)) ([6796f42](https://github.com/google/adk-js/commit/6796f422f0d153a9e289d2dcb400d473833e228c))
- **workflow:** refuse a numeric custom runId whichever call comes first ([#762](https://github.com/google/adk-js/issues/762)) ([fbff483](https://github.com/google/adk-js/commit/fbff4836763594747f6b95aad62cdb246e48aa1a))
- **workflow:** refuse a reply that answers no open interrupt ([#777](https://github.com/google/adk-js/issues/777)) ([19c50ef](https://github.com/google/adk-js/commit/19c50ef9cbae0fa548d3f763902da4b9408e073e))
- **workflow:** refuse a runId that collides with an automatic one ([#670](https://github.com/google/adk-js/issues/670)) ([aca4a32](https://github.com/google/adk-js/commit/aca4a323d697b53061818ea91ca0eb4ccd235d1d))
- **workflow:** report an aborted node as aborted, not timed out ([#706](https://github.com/google/adk-js/issues/706)) ([596f41c](https://github.com/google/adk-js/commit/596f41cf55c7e199df9222a01666c5c2bc489542))
- **workflow:** resume a waiting parent on its original input ([#760](https://github.com/google/adk-js/issues/760)) ([67d5246](https://github.com/google/adk-js/commit/67d52460d253d58e687d39847d270248fba51b0a))
- **workflow:** resume dynamic HITL children instead of livelocking ([#635](https://github.com/google/adk-js/issues/635)) ([1961d2c](https://github.com/google/adk-js/commit/1961d2c349a7a2ffdab34537ac1345eee8495c56))
- **workflow:** say which node failed, and when a route goes nowhere ([#650](https://github.com/google/adk-js/issues/650)) ([a785f3a](https://github.com/google/adk-js/commit/a785f3a9004e590868c9bc4143e2068f32a8d739))
- **workflow:** stamp the invocation id on an event a node built itself ([#747](https://github.com/google/adk-js/issues/747)) ([b339f75](https://github.com/google/adk-js/commit/b339f75a3bbd086b5d03b91e4320e5f914a1faf9)), closes [#715](https://github.com/google/adk-js/issues/715)
- **workflow:** stop delivering a workflow's output as two events ([#669](https://github.com/google/adk-js/issues/669)) ([7aa76e7](https://github.com/google/adk-js/commit/7aa76e71b8cc11457435cfd3f902d092f3b5ed7d))
- **workflow:** stop duplicating a delegated output, and parse a structured reply ([#702](https://github.com/google/adk-js/issues/702)) ([bd47431](https://github.com/google/adk-js/commit/bd4743169c4884da96477e9c7664785659f55470))
- **workflow:** stop node state writes from being rolled back mid-run ([#636](https://github.com/google/adk-js/issues/636)) ([fcc6c1e](https://github.com/google/adk-js/commit/fcc6c1e72768ad98f00ee69d2b5c696d9e4717c4))
- **workflow:** stop re-running a dynamic node that already settled ([#707](https://github.com/google/adk-js/issues/707)) ([bc4e238](https://github.com/google/adk-js/commit/bc4e23874db51c81d823ce85a5384a7fe44ed8f2))
- **workflow:** stop reinterpreting a text reply the schema asked for as text ([#761](https://github.com/google/adk-js/issues/761)) ([022fcc9](https://github.com/google/adk-js/commit/022fcc9158fc8c314cf54d2377e347771e27de94)), closes [#737](https://github.com/google/adk-js/issues/737)
- **workflow:** unwind a caller past a dynamic child that paused or failed ([#709](https://github.com/google/adk-js/issues/709)) ([5719010](https://github.com/google/adk-js/commit/571901063815da387930d335dda4f5876441cec7))

### Performance Improvements

- **core:** make situational subsystems optional peers, 591 → 172 packages on install ([#626](https://github.com/google/adk-js/issues/626)) ([a5cdc38](https://github.com/google/adk-js/commit/a5cdc38e4ef2cbcd1770a9684528f09cdffe12a8))

### Code Refactoring

- **workflow:** collapse LLMAgentWrapper into LlmAgent.runImpl ([#696](https://github.com/google/adk-js/issues/696)) ([49209ab](https://github.com/google/adk-js/commit/49209ab91bdcf4762f92d6a0b5fe9b5617a027bd))

## [1.6.0](https://github.com/google/adk-js/compare/adk-v1.5.0...adk-v1.6.0) (2026-08-05)

### Features

- Add bearerTokenUserBuilder for A2A authentication (Part 1/2) ([#562](https://github.com/google/adk-js/issues/562)) ([f077722](https://github.com/google/adk-js/commit/f077722d54528c609c95fed51019fc013093a8e5))
- CLI-level A2A authenticator for the dev server and Cloud Run deploy (Part 2/2) ([#559](https://github.com/google/adk-js/issues/559)) ([0c0bba2](https://github.com/google/adk-js/commit/0c0bba2cc4639ff89e4fa517ace25e34babb64b0))
- Support ttl and expireTime session-expiration options in VertexAiSessionService.createSession ([#561](https://github.com/google/adk-js/issues/561)) ([b390217](https://github.com/google/adk-js/commit/b390217e65dc69af85373a8eac79f0bc3baae165))
- **tools:** add getUserChoiceTool and requestInputTool for parity with adk-python ([#506](https://github.com/google/adk-js/issues/506)) ([03abf76](https://github.com/google/adk-js/commit/03abf761e97ef2c2902e776886b1a8d2a653a527))
- Validate tool callback response types and prevent state event pollution ([#505](https://github.com/google/adk-js/issues/505)) ([b99f21b](https://github.com/google/adk-js/commit/b99f21b8a549d9b4e1255ae4233d9f691eeb9fe3))

### Bug Fixes

- **a2a:** stop restoring event branch from A2A peer metadata ([#606](https://github.com/google/adk-js/issues/606)) ([0000925](https://github.com/google/adk-js/commit/00009258373f8adc213171cf664dee2a21c19417))
- accept the derived allowedTools alias in skill frontmatter validation ([#560](https://github.com/google/adk-js/issues/560)) ([fcfd043](https://github.com/google/adk-js/commit/fcfd04363ebbbea03e7a7c32d11f05358fdb4a4e))
- **artifacts:** isolate in-memory composite keys ([#576](https://github.com/google/adk-js/issues/576)) ([693a1d7](https://github.com/google/adk-js/commit/693a1d7959f68a7e578312c5c88d9ad70c283cd1))
- **core:** fall back to node:crypto so randomUUID cannot throw on Node ([#599](https://github.com/google/adk-js/issues/599)) ([3dc1b20](https://github.com/google/adk-js/commit/3dc1b2012cac86dbed249e0b3d17e16f1d0bd791))
- **core:** use a cryptographically secure source for randomUUID ([#577](https://github.com/google/adk-js/issues/577)) ([81bcc8d](https://github.com/google/adk-js/commit/81bcc8dd4784d1d94e64b599f9d092a99333539d))
- detect PowerShell 7+ (pwsh) in the UnsafeLocalCodeExecutor SHELL branch ([#568](https://github.com/google/adk-js/issues/568)) ([ce0e474](https://github.com/google/adk-js/commit/ce0e474bb5ab931894bf379588e357617ce0b5a1))
- fail fast when a Vertex AI Express Mode API key cannot be used ([#563](https://github.com/google/adk-js/issues/563)) ([e1112c6](https://github.com/google/adk-js/commit/e1112c6df905853ad99d84f6490d12e4dbbbfd22))
- gate the set_model_response workaround on canUseOutputSchemaWithTools (adk-python parity) ([#580](https://github.com/google/adk-js/issues/580)) ([5b65ee1](https://github.com/google/adk-js/commit/5b65ee109083002263f1e30593035e9778add996))
- parse JSON bodies only in the toA2a server (drop express.urlencoded) ([#558](https://github.com/google/adk-js/issues/558)) ([605b469](https://github.com/google/adk-js/commit/605b46980cabd2a8928e08d3fc3669a1de13c24c))
- pass -NoProfile to spawned PowerShell and /D to cmd.exe in UnsafeLocalCodeExecutor ([#566](https://github.com/google/adk-js/issues/566)) ([b56761b](https://github.com/google/adk-js/commit/b56761bfb0d9b0d139cc95ba1a6d1803732507dd))
- reject zip-slip entries and non-bare skill names when loading zipped skills (adk-python parity) ([#584](https://github.com/google/adk-js/issues/584)) ([4fe80b0](https://github.com/google/adk-js/commit/4fe80b0ef7e5df1803c76e8681cd9740fcf6ebf5))
- **runner:** persist events returned by onEventCallback ([#575](https://github.com/google/adk-js/issues/575)) ([c4c5582](https://github.com/google/adk-js/commit/c4c55829394cb4f15fa13f54235a9a77c5417e54))
- **security:** prevent prototype pollution via untrusted map keys ([#619](https://github.com/google/adk-js/issues/619)) ([2c07ad3](https://github.com/google/adk-js/commit/2c07ad3741cd84788d0b30a793587d5dd4b46106))
- surface root-cause MCP session errors instead of swallowing them ([#527](https://github.com/google/adk-js/issues/527)) ([13d7304](https://github.com/google/adk-js/commit/13d7304a0611fe8f1dc00a2e5de9dc3ac4d63943))
- treat @google/genai ApiError 404 as session not found in VertexAiSessionService ([#567](https://github.com/google/adk-js/issues/567)) ([5331c77](https://github.com/google/adk-js/commit/5331c771cde1c3af8ef1d87e44d41161c9919721))
- unsafe A2A peer-supplied transferToAgent metadata ([#596](https://github.com/google/adk-js/issues/596)) ([d3f250e](https://github.com/google/adk-js/commit/d3f250e876d0a76f4d09b3439e84e7dbd1fc32ec))
- **utils:** fix sibling-directory escape in materializeFiles path check ([#603](https://github.com/google/adk-js/issues/603)) ([868ca1f](https://github.com/google/adk-js/commit/868ca1f373a175c7fe2c788b167f05a58e6eed2e))
- zip-slip blacklist bypass in isDangerousZipEntryName ([#621](https://github.com/google/adk-js/issues/621)) ([7bc05f6](https://github.com/google/adk-js/commit/7bc05f6156e3e121663acee2c6476e953a626b61))

## [1.5.0](https://github.com/google/adk-js/compare/adk-v1.4.0...adk-v1.5.0) (2026-07-29)

### Features

- Add EnterpriseWebSearchTool for Gemini web grounding (adk-python parity) ([#525](https://github.com/google/adk-js/issues/525)) ([d9a9692](https://github.com/google/adk-js/commit/d9a9692dd3d00803943b08fcba934a6bff5de6d2))
- Add ExampleTool for few-shot examples (adk-python parity) ([#554](https://github.com/google/adk-js/issues/554)) ([49c34a8](https://github.com/google/adk-js/commit/49c34a8cc7ded990e152e236cf975b45ad2529ea))
- add LoadMcpResourceTool (read MCP server resources) for adk-python parity ([#542](https://github.com/google/adk-js/issues/542)) ([0bfc44a](https://github.com/google/adk-js/commit/0bfc44a8fff3a2e726a1f5e371323080e174ee08))
- Add SSRF-safe load_web_page tool (adk-python parity) ([#524](https://github.com/google/adk-js/issues/524)) ([9fa7e6e](https://github.com/google/adk-js/commit/9fa7e6e93a6816aec919ca76771a74ff2709ec35))
- **agents:** add clone() to BaseAgent ([#545](https://github.com/google/adk-js/issues/545)) ([d600e26](https://github.com/google/adk-js/commit/d600e262bb495da279c30b2a8a422fcf3b2eeb8f))
- Implement Anchored Iterative Summarization in adk-js context compactors ([#470](https://github.com/google/adk-js/issues/470)) ([85d0321](https://github.com/google/adk-js/commit/85d03217663214ec89da5ddbe71c433fcee29ac4))
- Move populateClientFunctionCallId into event.ts and update references ([#511](https://github.com/google/adk-js/issues/511)) ([a8be520](https://github.com/google/adk-js/commit/a8be520b4c5e5a5387609881a221df2375fa4a95))
- Port LoopAgent live streaming support (runLiveImpl) to TypeScript ([#504](https://github.com/google/adk-js/issues/504)) ([312b463](https://github.com/google/adk-js/commit/312b463e7861b6a353c4ad6822239e67db123334))
- scope global instructions using GlobalInstructionPlugin (parity with adk-python b/425992518) ([#507](https://github.com/google/adk-js/issues/507)) ([c9089be](https://github.com/google/adk-js/commit/c9089be394e0419112653d439841f299b7a265b4))
- support clone() for RoutedAgent (Part 2/2) ([#556](https://github.com/google/adk-js/issues/556)) ([0815a8c](https://github.com/google/adk-js/commit/0815a8c7010d6ceb4934ceaf762b95ad1d9c6941))
- Upgrade branch string matching to Trie search structure in content_processor_utils.ts ([#509](https://github.com/google/adk-js/issues/509)) ([c10ccd6](https://github.com/google/adk-js/commit/c10ccd61e67f5eb55941eace7b3a6b902dd65059))

### Bug Fixes

- **a2a:** handle contentless events ([#547](https://github.com/google/adk-js/issues/547)) ([1dad6f9](https://github.com/google/adk-js/commit/1dad6f9509501787758f839335a9cbae5c056d4e))
- **a2a:** preserve errorCode in event metadata ([#537](https://github.com/google/adk-js/issues/537)) ([72d647c](https://github.com/google/adk-js/commit/72d647c28249e1531a82d78b7ae5145f5b7d1d34))
- Artifact Saving Message Part Replacement & LLM Exposure (TODO b/425992518) ([#515](https://github.com/google/adk-js/issues/515)) ([24bb8e9](https://github.com/google/adk-js/commit/24bb8e92858a9e23d419948bca465fa24fc3328c))
- **artifacts:** return undefined for missing in-memory versions ([#538](https://github.com/google/adk-js/issues/538)) ([3157c0a](https://github.com/google/adk-js/commit/3157c0a9ca0a8dbba2daa32a5da4158ad9277032))
- **config:** validate the effective maxLlmCalls value ([#539](https://github.com/google/adk-js/issues/539)) ([13deefe](https://github.com/google/adk-js/commit/13deefe494393e002fe13a10e345d19f3b90d18a))
- **mcp:** close agent registry tool-discovery sessions ([#540](https://github.com/google/adk-js/issues/540)) ([daf636d](https://github.com/google/adk-js/commit/daf636dd7c80b4fbb66492222c860f18bc3534d5))
- **security:** require authentication when mounting A2A server ([#529](https://github.com/google/adk-js/issues/529)) ([7f39b6c](https://github.com/google/adk-js/commit/7f39b6c330bcadfedc35c29d67d103e7d0f6bb2b))
- **security:** require confirmation before executing inline skill scripts ([#528](https://github.com/google/adk-js/issues/528)) ([b6b8296](https://github.com/google/adk-js/commit/b6b82966e3b3d6c1932e24cf27322570b927cd8d))
- **tools:** use the statically configured credential in OpenAPI tools ([#536](https://github.com/google/adk-js/issues/536)) ([fe0ad34](https://github.com/google/adk-js/commit/fe0ad34d023c9dfa0367d5eb766ad59ecd4504ab))

## [1.4.0](https://github.com/google/adk-js/compare/adk-v1.3.0...adk-v1.4.0) (2026-07-20)

### Features

- add fileData support to GcsArtifactService ([#476](https://github.com/google/adk-js/issues/476)) ([4bc7086](https://github.com/google/adk-js/commit/4bc7086a372cdd7c27db426a8b8d0f96ce646b96))
- Cleanup and Generalize determineAgentForResumption for LRO Session Resumption Routing ([#490](https://github.com/google/adk-js/issues/490)) ([f72dcbc](https://github.com/google/adk-js/commit/f72dcbc38e0869911f698886330d42ffa8bc932a))
- Configurable Client Labels in adk-js ([#454](https://github.com/google/adk-js/issues/454)) ([87e15ec](https://github.com/google/adk-js/commit/87e15ec9495c3fd7136e4f82ec5c8b8d6b24089e))
- Group appName, userId, and sessionId into a unified composite session key ([#486](https://github.com/google/adk-js/issues/486)) ([f22e959](https://github.com/google/adk-js/commit/f22e9597a60f2ccc4e933ab0b445e77f3f4d44b9))
- Implement Agent-Controlled Compaction ([#477](https://github.com/google/adk-js/issues/477)) ([0aa4d82](https://github.com/google/adk-js/commit/0aa4d82ac4f8bec9520c6f55614609be444f5a60))
- Implement Gemini Interaction API in adk-js ([#364](https://github.com/google/adk-js/issues/364)) ([82ed4e1](https://github.com/google/adk-js/commit/82ed4e123ef8900f26e9a31e8d1880342c7b57fc))
- Implement Trajectory Thought Pruning in adk-js ([#451](https://github.com/google/adk-js/issues/451)) ([584ce87](https://github.com/google/adk-js/commit/584ce877318794eacbf1cee3d1b90d02edd5dc43))
- Internalize removeClientFunctionCallId into content processor in adk-js ([#481](https://github.com/google/adk-js/issues/481)) ([89012ad](https://github.com/google/adk-js/commit/89012ad9ed45ddd5ed0700616a9061560cfdf5f1))
- Refactor ForwardingArtifactService and introduce SessionArtifactService ([#455](https://github.com/google/adk-js/issues/455)) ([64b18e4](https://github.com/google/adk-js/commit/64b18e43a93cc93ba1a18b5a511751b24e4ffc66))
- Replace Promise&lt;void&gt; with proper Task type in ActiveStreamingTool Staging ([#468](https://github.com/google/adk-js/issues/468)) ([932d121](https://github.com/google/adk-js/commit/932d1214a199e0bce876198a004def6e5ed9d8b4))
- Support apps ([#489](https://github.com/google/adk-js/issues/489)) ([fd69b69](https://github.com/google/adk-js/commit/fd69b69d7df5a2a422ce269d0f3db249288771ad))

### Bug Fixes

- **agents:** share the invocation cost manager so maxLlmCalls spans the whole run ([#484](https://github.com/google/adk-js/issues/484)) ([c46d71b](https://github.com/google/adk-js/commit/c46d71bcd14cb90a0b7befb810c45f60da8cc309))
- **auth:** apply SSRF blocklist to OAuth2 token endpoint in fetchOAuth2Tokens ([#465](https://github.com/google/adk-js/issues/465)) ([4953bc4](https://github.com/google/adk-js/commit/4953bc4db116ab904f245e21903177d4496f180c))
- **auth:** prevent SSRF credential leak via OAuth2 redirects and block IPv6 [::] ([#482](https://github.com/google/adk-js/issues/482)) ([1c405a4](https://github.com/google/adk-js/commit/1c405a4e3a1a728710f08db33286d3ff8c8bbd98))
- **core:** default newMessage role to 'user' when omitted ([#475](https://github.com/google/adk-js/issues/475)) ([#478](https://github.com/google/adk-js/issues/478)) ([e30c891](https://github.com/google/adk-js/commit/e30c891789867610618fc799348834d704579c77))
- **core:** don't emit empty-parts model content from the stream aggregator ([#485](https://github.com/google/adk-js/issues/485)) ([d1f8e98](https://github.com/google/adk-js/commit/d1f8e985484463c0badd0210c1c56f7e46dc1dfb))
- **core:** format object state and Part artifact values as JSON or text in instruction templates ([#494](https://github.com/google/adk-js/issues/494)) ([#495](https://github.com/google/adk-js/issues/495)) ([ff34add](https://github.com/google/adk-js/commit/ff34add5e4908efd1e9f7b895e7e92a493720bb2))
- gate token-based compaction on latest prompt size, not event sum ([#474](https://github.com/google/adk-js/issues/474)) ([ad84b98](https://github.com/google/adk-js/commit/ad84b98e2f9d71e669766fdd8eb05331a95b4de0)), closes [#473](https://github.com/google/adk-js/issues/473)
- gracefully handle missing function calls during context compaction ([#496](https://github.com/google/adk-js/issues/496)) ([da24221](https://github.com/google/adk-js/commit/da24221474eddb84bc09e2a202dbdc13bc79adc1))
- load SKILL.md files with tables ([#500](https://github.com/google/adk-js/issues/500)) ([3ed86d5](https://github.com/google/adk-js/commit/3ed86d5f285be9e1ba47615c4948968b1b9e1a3d))
- **sessions/vertexai:** quote userId in AIP-160 list filter ([#499](https://github.com/google/adk-js/issues/499)) ([8f9e8f2](https://github.com/google/adk-js/commit/8f9e8f20f1708effc4e6965d6141655f92c2f65b))
- **streaming:** supress empty part arrays ([#450](https://github.com/google/adk-js/issues/450)) ([2ff0643](https://github.com/google/adk-js/commit/2ff0643133455ed748f3b4085ece32cb0027c12c))
- **tools:** persist exchanged OpenAPI credentials via the State API ([#491](https://github.com/google/adk-js/issues/491)) ([bcf1e27](https://github.com/google/adk-js/commit/bcf1e27f4c43d4c81f21eb1e95dbf25374f0d711))
- **tools:** treat an empty toolFilter array as no filter in BaseToolset ([#493](https://github.com/google/adk-js/issues/493)) ([e5fe7a1](https://github.com/google/adk-js/commit/e5fe7a1c41c789a9d7f54de9b00696539d4aee76))

## [1.3.0](https://github.com/google/adk-js/compare/adk-v1.2.0...adk-v1.3.0) (2026-06-22)

### Features

- add --reload_agents flag to watch agent files for changes ([#304](https://github.com/google/adk-js/issues/304)) ([b420284](https://github.com/google/adk-js/commit/b420284079a3fd3e37f7e12ea74188a2c7b2bab4))
- **core:** Support Gemini 2.5 and 3.x Live Models in ADK JS ([#409](https://github.com/google/adk-js/issues/409)) ([92ca9d2](https://github.com/google/adk-js/commit/92ca9d292bdaff9795db63b0a540b0cc41cfc843))
- enable concurrent replacement with key deduplication ([#432](https://github.com/google/adk-js/issues/432)) ([98de23e](https://github.com/google/adk-js/commit/98de23eb377c7c54b4dee216383b46aa850d7b71))
- introduce Skills Registry Core interface, Zip Extraction, and local Toolset caching fallbacks (PR 1) ([#422](https://github.com/google/adk-js/issues/422)) ([26ba26a](https://github.com/google/adk-js/commit/26ba26a12f893835b03eda55ea042b9261e40d3d))
- **openapi:** implement rest api tool (part 3) ([#386](https://github.com/google/adk-js/issues/386)) ([02e84dc](https://github.com/google/adk-js/commit/02e84dc24cad6057f4958af86b5c386fee9e1953))
- **openapi:** implement spec operation parser and auth handler (part 2) ([#385](https://github.com/google/adk-js/issues/385)) ([8adf05e](https://github.com/google/adk-js/commit/8adf05eedc31d6a9d32b9f5c8512258794cac551))
- **skills:** Dynamic SearchSkillsTool for LLM Agents (Skills Registry Part 3) ([#424](https://github.com/google/adk-js/issues/424)) ([a41c62c](https://github.com/google/adk-js/commit/a41c62c97d40bba86237021be4a49ab453a26e8b))
- **skills:** Remote GCP Skills Registry Integration & E2E Tests (Skills Registry Part 2) ([#423](https://github.com/google/adk-js/issues/423)) ([33401e8](https://github.com/google/adk-js/commit/33401e85077bd5dc9a816f0345948394ce67e14c))
- Use AuthPreprocessor in LlmAgent ([#444](https://github.com/google/adk-js/issues/444)) ([2ccb8b0](https://github.com/google/adk-js/commit/2ccb8b07b43eeabfa7cb82edd0850a86650ee136))

### Bug Fixes

- Filter temporary state keys on session creation in TS ADK ([#406](https://github.com/google/adk-js/issues/406)) ([04968b7](https://github.com/google/adk-js/commit/04968b734e44600a847239f103864e4c404d97c3))
- Fix state mutation bad practice in content_processor_utils.ts ([#430](https://github.com/google/adk-js/issues/430)) ([7f2037e](https://github.com/google/adk-js/commit/7f2037e72d1bfb913a43879f54b21d4fbc6e878c))
- keep session event keys mysql index-safe ([#437](https://github.com/google/adk-js/issues/437)) ([7956766](https://github.com/google/adk-js/commit/7956766dcaa815977da5783f2e296a1d75164fd8))
- replace any with proper AuthConfig type in EventActions ([#405](https://github.com/google/adk-js/issues/405)) ([4172398](https://github.com/google/adk-js/commit/417239854cbae63650f63e0e3ad02fa34f433401))
- resolve infinite loop when combining outputSchema and tools also added unit tests ([#412](https://github.com/google/adk-js/issues/412)) ([deaeffe](https://github.com/google/adk-js/commit/deaeffe15619aac5e1a615c2730501a01e45f907))
- **streaming:** prevent prototype pollution via model-controlled JSON path ([#410](https://github.com/google/adk-js/issues/410)) ([9008353](https://github.com/google/adk-js/commit/9008353e6d81e086dc778df67189ee193b440ab7))
- **streaming:** suppress trailing empty STOP chunks with zero parts in SSE streaming ([#426](https://github.com/google/adk-js/issues/426)) ([c95cb9b](https://github.com/google/adk-js/commit/c95cb9b6534eb6ce606cd7a1d075ccd2a5adf391))

## [1.2.0](https://github.com/google/adk-js/compare/adk-v1.1.0...adk-v1.2.0) (2026-06-02)

### Features

- abort agent execution on HTTP connection disconnected ([#382](https://github.com/google/adk-js/issues/382)) ([e7776cc](https://github.com/google/adk-js/commit/e7776ccbfbeb7657c0f0a3411173ae9bbf2ec0dd))
- add pagination and sorting to listSessions ([#331](https://github.com/google/adk-js/issues/331)) ([ed9b72b](https://github.com/google/adk-js/commit/ed9b72bed42b2661e1f43be6aee70f65c1433520))
- add VertexRagRetrievalTool for Vertex AI RAG Engine grounding ([#277](https://github.com/google/adk-js/issues/277)) ([14f5f17](https://github.com/google/adk-js/commit/14f5f17c1572c156574b4e0deafdae932d305d63))
- Agent Engine Sandbox Code Executor ([#317](https://github.com/google/adk-js/issues/317)) ([1138e3c](https://github.com/google/adk-js/commit/1138e3cf8f9436801c82cf74e0cf928dae97ff3c))
- Google maps tool ([#321](https://github.com/google/adk-js/issues/321)) ([d2b4e91](https://github.com/google/adk-js/commit/d2b4e91ac7720f90eb41f458587ef50d60bb532a))
- Implement customMetadata support in runAsync and runEphemeral. ([#363](https://github.com/google/adk-js/issues/363)) ([faa458e](https://github.com/google/adk-js/commit/faa458e2487125d45882013ac6d4652a9f65438b))
- Implement the Agent Registry in adk-js ([#358](https://github.com/google/adk-js/issues/358)) ([27e5a92](https://github.com/google/adk-js/commit/27e5a92e6dcd86260e30119c68934ff62c3dc377))
- **memory:** implement Vertex AI Memory Bank service with tests ([#291](https://github.com/google/adk-js/issues/291)) ([3d82451](https://github.com/google/adk-js/commit/3d82451d68fdd35f2e3cc1938df06600ba5b6d95))
- **openapi:** implement auth helpers and credential exchangers (part 1) ([#384](https://github.com/google/adk-js/issues/384)) ([86f794e](https://github.com/google/adk-js/commit/86f794e986310cad433ee59a0d6b754827362528))

### Bug Fixes

- apply toolFilter in MCPToolset.getTools() ([#312](https://github.com/google/adk-js/issues/312)) ([#313](https://github.com/google/adk-js/issues/313)) ([3cdc1fb](https://github.com/google/adk-js/commit/3cdc1fbd043a1eef6faf6b2f754eb18d4176ba7b))
- **auth/oauth2:** block SSRF via IPv4-mapped IPv6 and fix dead 172.16/12 check ([#354](https://github.com/google/adk-js/issues/354)) ([57b0af7](https://github.com/google/adk-js/commit/57b0af76f8abefaaedd130a9c1c9ba3b4b625daf))
- **core:** wrap array responses in function tools to comply with Gemini API ([#347](https://github.com/google/adk-js/issues/347)) ([af115b6](https://github.com/google/adk-js/commit/af115b61ddda67b89b7268b15ac50c778c200d75))
- do not propagate skipSummarization to parent EventActions in AgentTool ([#301](https://github.com/google/adk-js/issues/301)) ([b3eb611](https://github.com/google/adk-js/commit/b3eb6112e96a0a7d55c9ff209db4769aef500c4a)), closes [#288](https://github.com/google/adk-js/issues/288)
- filter temp: keys from sub-agent state delta in AgentTool ([#271](https://github.com/google/adk-js/issues/271)) ([db1128b](https://github.com/google/adk-js/commit/db1128bc64aadb8ebdc09a7803480df76256be11))
- filter thought parts in stringifyContent and AgentTool merged text ([#323](https://github.com/google/adk-js/issues/323)) ([58dac0b](https://github.com/google/adk-js/commit/58dac0b3f2618e3fad49961464d90c7e850acf37))
- handle undefined type in toGeminiSchema for enum/const-only schemas ([#370](https://github.com/google/adk-js/issues/370)) ([69f35b4](https://github.com/google/adk-js/commit/69f35b4731f44582d7fd5f95eb7d94cf3d7cfe71))
- **mcp_toolset:** Implement close session method ([#394](https://github.com/google/adk-js/issues/394)) ([4e3faa9](https://github.com/google/adk-js/commit/4e3faa98d77c9610caa7d12aec3a20e019b7d7f3))
- **mcp:** close MCP client session after listTools/callTool to fix Windows libuv assertion and process leak ([#333](https://github.com/google/adk-js/issues/333)) ([dd5584a](https://github.com/google/adk-js/commit/dd5584a69724dc8aeb7c600d21a71c1f8207accd))
- StreamingResponseAggregator.close() drops final event when last chunk has no candidates ([#289](https://github.com/google/adk-js/issues/289)) ([#311](https://github.com/google/adk-js/issues/311)) ([30ba5c8](https://github.com/google/adk-js/commit/30ba5c866229cca2fa69fb292f571e63c501e4c8))
- **streaming:** suppress empty STOP chunks and preserve tool calls in SSE session history ([#395](https://github.com/google/adk-js/issues/395)) ([e9e0fe6](https://github.com/google/adk-js/commit/e9e0fe62c8c75cea312612be9a8ee42289b13a36))

## [1.1.0](https://github.com/google/adk-js/compare/adk-v1.0.0...adk-v1.1.0) (2026-04-28)

### Features

- add UrlContextTool for Gemini 2+ URL context grounding ([#303](https://github.com/google/adk-js/issues/303)) ([5c37ccf](https://github.com/google/adk-js/commit/5c37ccf53499ee9130e595051f15a31cef97a32b)), closes [#282](https://github.com/google/adk-js/issues/282)
- Vertex AI Search Tool ([#296](https://github.com/google/adk-js/issues/296)) ([c06fd03](https://github.com/google/adk-js/commit/c06fd03102f01304b32b1c2aec6a550d0963e6bd))

### Bug Fixes

- fix adk web ui source code serving path ([#309](https://github.com/google/adk-js/issues/309)) ([b92c238](https://github.com/google/adk-js/commit/b92c2387622cedec880227ed6a6af4b5559d43e3))
- **mcp:** strip prefix during tool execution ([#299](https://github.com/google/adk-js/issues/299)) ([6f7146b](https://github.com/google/adk-js/commit/6f7146ba6595cd3eb69ff9cdbd04ca9b3f6c26a5))
- use getOrCreateSession in AgentTool to allow reuse within the same session ([#302](https://github.com/google/adk-js/issues/302)) ([5920ea5](https://github.com/google/adk-js/commit/5920ea59bef0b51cd13f89ea76203027e9fe4301)), closes [#294](https://github.com/google/adk-js/issues/294)

## [1.0.0](https://github.com/google/adk-js/compare/adk-v0.6.1...adk-v1.0.0) (2026-04-21)

### Features

- add Agent type alias for LlmAgent to keep parity with Python ADK. ([#242](https://github.com/google/adk-js/issues/242)) ([03da958](https://github.com/google/adk-js/commit/03da95820efb5cdbca045f0621f15c5a60efe2ea))
- add auth preprocessor and update auth handler. ([#227](https://github.com/google/adk-js/issues/227)) ([e94c181](https://github.com/google/adk-js/commit/e94c181d50760b47dde5b2302a385f7c35cbe34e))
- add auth related base classes ([#223](https://github.com/google/adk-js/issues/223)) ([a87ed8e](https://github.com/google/adk-js/commit/a87ed8e0215e4eb654d000cd2ce6b763ab9b7b6b))
- add progressive model streaming processing ([#258](https://github.com/google/adk-js/issues/258)) ([93d551b](https://github.com/google/adk-js/commit/93d551b488427e7d124636141cd012fd2ce6a8b6))
- oauth support: add oauth2 related classes ([#225](https://github.com/google/adk-js/issues/225)) ([d2b7dcb](https://github.com/google/adk-js/commit/d2b7dcb80c9c501a96630582a02191cc55aafcca))
- Plugin callbacks for context compaction and tool selection ([#250](https://github.com/google/adk-js/issues/250)) ([3deda16](https://github.com/google/adk-js/commit/3deda167a6b2e9fd465142ed718db96a0f20d446))
- RoutedAgent and RoutedLlm ([#215](https://github.com/google/adk-js/issues/215)) ([1083301](https://github.com/google/adk-js/commit/10833019afafa3e0993af3f3f9fe87c3728ac08d))
- skills: add skills toolset (part 2) ([#252](https://github.com/google/adk-js/issues/252)) ([6869e23](https://github.com/google/adk-js/commit/6869e2336db6aa80d96ac87e444e6c657480d9e7))
- skills: define skills interface ([#251](https://github.com/google/adk-js/issues/251)) ([e8b2cae](https://github.com/google/adk-js/commit/e8b2caeb219de7d84e1a9e399a52fe19cb9c70c9))
- skills: loader (part 3) ([#256](https://github.com/google/adk-js/issues/256)) ([a4d2858](https://github.com/google/adk-js/commit/a4d2858a7a8f2e87bd7e0f10d8988fc08c350824))
- skills: support script execution ([#276](https://github.com/google/adk-js/issues/276)) ([8d5cc0a](https://github.com/google/adk-js/commit/8d5cc0ac347f96a5362fcf85d445efd1c04eccae))
- support abort parameter in runner, agent, model, tool and processors ([#234](https://github.com/google/adk-js/issues/234)) ([1614f36](https://github.com/google/adk-js/commit/1614f36c77967ff064a52ff2ee89be0a5c6b5cb4))
- unsafe local code executor ([#257](https://github.com/google/adk-js/issues/257)) ([ce5bde9](https://github.com/google/adk-js/commit/ce5bde9c37635f01a67b137354d32aa5d1ea4650))

### Bug Fixes

- add client url to support custom url options for DB connection. ([#284](https://github.com/google/adk-js/issues/284)) ([bf8fade](https://github.com/google/adk-js/commit/bf8fadefb764e2ea22f9bc022b6e437ce8020873))
- add missing invocation id when creating new ADK event while merging parallel tool responses. ([#253](https://github.com/google/adk-js/issues/253)) ([7739bd8](https://github.com/google/adk-js/commit/7739bd8b79ef38fc65fb06495043318c3f287f40))
- move otel dependencies from dev deps to deps ([#243](https://github.com/google/adk-js/issues/243)) ([9622da6](https://github.com/google/adk-js/commit/9622da610f394c3cb4a93432ea1d9a9391000947))
- propagate thoughtSignature to concurrent function calls in streaming ([#268](https://github.com/google/adk-js/issues/268)) ([8cd6360](https://github.com/google/adk-js/commit/8cd6360eea2a38fd3acdcfc8b73c7491d28bc75a))
- support dynamic requre in esm builds ([#244](https://github.com/google/adk-js/issues/244)) ([fecbdd3](https://github.com/google/adk-js/commit/fecbdd351552fbacf2db1d6174920e76ddc56a53))

### Miscellaneous Chores

- release 1.0.0 ([84f886e](https://github.com/google/adk-js/commit/84f886e1ac8b3e9a7807a184257444fd0b15e1af))

## [0.6.1](https://github.com/google/adk-js/compare/adk-v0.6.0...adk-v0.6.1) (2026-03-30)

### Bug Fixes

- add support for MCP type array instead of string only in gemini_schema_util ([#199](https://github.com/google/adk-js/issues/199)) ([9cb4a33](https://github.com/google/adk-js/commit/9cb4a33b9a15718e97cbda532a04f1e91c45389e))

## [0.6.0](https://github.com/google/adk-js/compare/adk-v0.5.0...adk-v0.6.0) (2026-03-23)

### Features

- A2A integration: A2A Remote agent ([#190](https://github.com/google/adk-js/issues/190)) ([c6b75a2](https://github.com/google/adk-js/commit/c6b75a29683b0bbac98e1e17d811aa958025a11a))
- A2A integration: Add CLI option and serve ADK agents via A2A ([#188](https://github.com/google/adk-js/issues/188)) ([3897ee9](https://github.com/google/adk-js/commit/3897ee99df7122b57e4ff2c29b3f6806d6cb1ff4))
- A2A integration: add toA2a util function ([#205](https://github.com/google/adk-js/issues/205)) ([b7043ab](https://github.com/google/adk-js/commit/b7043abd2cc5193deb95bdad5cc347d04d56d87d))
- Implement LoadMemoryTool and add tests. ([#201](https://github.com/google/adk-js/issues/201)) ([eac351f](https://github.com/google/adk-js/commit/eac351ff50637505cfbb7e53fc9ecd38060984cd))
- LoadArtifactsTool ([#200](https://github.com/google/adk-js/issues/200)) ([b5eebdd](https://github.com/google/adk-js/commit/b5eebddeab086a868cadba0a8fd54459865bfbe9))
- Preload memory tool ([#203](https://github.com/google/adk-js/issues/203)) ([5e0dfa1](https://github.com/google/adk-js/commit/5e0dfa1d22a1101a38999b651482013c03e0dacd))
- token-based context compaction ([#191](https://github.com/google/adk-js/issues/191)) ([ad24580](https://github.com/google/adk-js/commit/ad24580797ddf09e90376c9f677bfd22d8a3c1cf))

### Bug Fixes

- a2a integration: use right enum values for agent card transport types. ([#212](https://github.com/google/adk-js/issues/212)) ([b00cef7](https://github.com/google/adk-js/commit/b00cef76734c9730fb186dfd8e57ca22d357411a))
- a2a support videometadata during part convertion ([#198](https://github.com/google/adk-js/issues/198)) ([7b36f48](https://github.com/google/adk-js/commit/7b36f4809fc5f46fbb1bbdf1a164eb6e6691edfd))
- persist session state correctly to not lose prev data. ([#209](https://github.com/google/adk-js/issues/209)) ([dbfa367](https://github.com/google/adk-js/commit/dbfa367fb34deaf246fdeea6ec45cd87d4adbdc4))
- prevent path traversal in FileArtifactService (CWE-22) ([#210](https://github.com/google/adk-js/issues/210)) ([8c0eaa1](https://github.com/google/adk-js/commit/8c0eaa160a43c1d791d5838a5de6ac87d905cf70))
- Print error message when port for ADK API server already in use ([#207](https://github.com/google/adk-js/issues/207)) ([8164857](https://github.com/google/adk-js/commit/816485786940daefded405731fe776170df80efb))
- stop droping all existing tables in schema during sesstion db initialisation ([#195](https://github.com/google/adk-js/issues/195)) ([40a9f14](https://github.com/google/adk-js/commit/40a9f14a660214114505da31105f432353514fa1))
- use llmAgent instruction when root agent is not llmAgent ([#208](https://github.com/google/adk-js/issues/208)) ([b3c677c](https://github.com/google/adk-js/commit/b3c677c0c946e7f0b44eb8d6c4c9a51e61649d51))

## [0.5.0](https://github.com/google/adk-js/compare/adk-v0.4.0...adk-v0.5.0) (2026-03-09)

### Features

- Add ability to prefix toolsets to avoid tool name conflicts ([#184](https://github.com/google/adk-js/issues/184)) ([95837b2](https://github.com/google/adk-js/commit/95837b2d6e89a3455f104c352c5ef7e9077b989a))
- implement ExitLoopTool similar to Python and Java ADK equivalent ([#170](https://github.com/google/adk-js/issues/170)) ([258998f](https://github.com/google/adk-js/commit/258998f7fbd086e2c6ecf894e15576f8a94481d4))
- integrate with ADK conformance tests ([#168](https://github.com/google/adk-js/issues/168)) ([3a7c012](https://github.com/google/adk-js/commit/3a7c012e035f665dbf200640c10caa6e6dd82aa3))

### Bug Fixes

- Lazy load MikroORM drivers to avoid errors when not used. ([#183](https://github.com/google/adk-js/issues/183)) ([9cb726f](https://github.com/google/adk-js/commit/9cb726ffc23d5da79f46605af11e3a4765dec3c0))

## [0.4.0](https://github.com/google/adk-js/compare/adk-v0.3.0...adk-v0.4.0) (2026-02-25)

### Features

- Add ApigeeLlm to the typescript ADK ([#125](https://github.com/google/adk-js/issues/125)) ([9e42b25](https://github.com/google/adk-js/commit/9e42b257d10117b4900374b257029ec6572eca0e))
- add database session service ([b3c38fe](https://github.com/google/adk-js/commit/b3c38feeb006cf40d0c7b71abe3afd052febb9b1))
- flip ADK CLI to be ESM native instead of CommonJS. ([#113](https://github.com/google/adk-js/issues/113)) ([1eb443e](https://github.com/google/adk-js/commit/1eb443eff054bde1aa9e85faaeb08de902620991))

### Bug Fixes

- use isBaseTool | isLlmAgent instead of instanceof keyword. ([#116](https://github.com/google/adk-js/issues/116)) ([cc4d67b](https://github.com/google/adk-js/commit/cc4d67ba2f69932030b03efea2c9186680028cb8))

## [0.3.0](https://github.com/google/adk-js/compare/adk-v0.2.5...adk-v0.3.0) (2026-01-30)

### Features

- add setLogger() for custom logger support ([#96](https://github.com/google/adk-js/issues/96)) ([7e96728](https://github.com/google/adk-js/commit/7e967282757ed66f5a9f45a6ba0b2abbed78856f))
- Add headers option for MCP Session manager and deprecate the header option. ([#98](https://github.com/google/adk-js/issues/98)) ([c28aae3](https://github.com/google/adk-js/commit/c28aae311948522cc769a8346b3e2af3653fcf46))
- support Zod v3 and v4. ([#46](https://github.com/google/adk-js/issues/46)) ([accb7ca](https://github.com/google/adk-js/commit/accb7ca3bdec1295c81a4966177a2d5ed1103313))

### Bug Fixes

- use getter for rootAgent to match Python SDK behavior ([#95](https://github.com/google/adk-js/issues/95)) ([23b1d7f](https://github.com/google/adk-js/commit/23b1d7f27ce8175ecf0ca14f2c974234fca0ae7d))

## [0.2.5](https://github.com/google/adk-js/compare/v0.2.4...adk-v0.2.5) (2026-01-28)

### Bug Fixes

- handle empty MCP schema types during Gemini conversion ([345d16b](https://github.com/google/adk-js/commit/345d16b))
- Fix bug when ADK web server crashes on agent graph generation ([3c7f28e](https://github.com/google/adk-js/commit/3c7f28e))

### Changed

- Update the test as per review to use toEqual ([5680f93](https://github.com/google/adk-js/commit/5680f93))
- Stop using `instanceof` operator and replace it with a type guard function to check for class instances ([1921e54](https://github.com/google/adk-js/commit/1921e54))

### Miscellaneous Chores

- support release-please for release automation ([2c55c5d](https://github.com/google/adk-js/commit/2c55c5d))
- Fix doctype warning during doc generation ([5bb216f](https://github.com/google/adk-js/commit/5bb216f))
- Bump lodash-es in the npm_and_yarn group ([af195be](https://github.com/google/adk-js/commit/af195be))
- Generate docs for the @google/adk-js package using TypeDoc ([3fd2f35](https://github.com/google/adk-js/commit/3fd2f35))

## [0.2.4](https://github.com/google/adk-js/compare/v0.2.3...v0.2.4) 2026-01-16

### Bug Fixes

- Fix runtime error `TypeError: (0 , import_cloneDeep.default) is not a function` for commonjs setup ([533ede7](https://github.com/google/adk-js/commit/533ede7))
- Move the assign of the built-in code executor under the supportCfc if condition ([7758d58](https://github.com/google/adk-js/commit/7758d58))

### Changed

- Bump version of google/genai dependency ([587b7f3](https://github.com/google/adk-js/commit/587b7f3))

## [0.2.3](https://github.com/google/adk-js/compare/v0.2.2...v0.2.3) - 2026-01-15

### Features

- Support Gemini 3 models for BuiltInCodeExecutor ([3bef09e](https://github.com/google/adk-js/commit/3bef09e))

## [0.2.2](https://github.com/google/adk-js/compare/v0.2.1...v0.2.2) - 2026-01-08

### Features

- Integrate code executor to LlmAgent ([9165450](https://github.com/google/adk-js/commit/9165450))
- Expose new function to identify if the given class a ADK BaseAgent instance or not ([4bded65](https://github.com/google/adk-js/commit/4bded65))
- Add a type guard for BaseLlm ([76be5ca](https://github.com/google/adk-js/commit/76be5ca))

### Bug Fixes

- Agent transfer mechanism ([5fa1877](https://github.com/google/adk-js/commit/5fa1877))
- Improve error message for missing appName in runner ([6b9a340](https://github.com/google/adk-js/commit/6b9a340))
- proper type inference to functional tool parameters to auto type inference ([0afb8f3](https://github.com/google/adk-js/commit/0afb8f3))
- StreamableHTTP header parameter passing in MCPSessionManager ([81bffbc](https://github.com/google/adk-js/commit/81bffbc))
- gracefully handle nullable or unknown types ([601f924](https://github.com/google/adk-js/commit/601f924))
- Fix CI build ([1dbca9e](https://github.com/google/adk-js/commit/1dbca9e))
- Fix CI tests ([e9e1dd2](https://github.com/google/adk-js/commit/e9e1dd2))

## [0.2.1](https://github.com/google/adk-js/compare/v0.2.0...v0.2.1) - 2025-12-16

### Changed

- Simplify package READMEs ([4f2d5f4](https://github.com/google/adk-js/commit/4f2d5f4))

## [0.2.0](https://github.com/google/adk-js/compare/v0.1.3...v0.2.0) - 2025-12-15

### Features

- Integrate OpenTelemetry (OTel) support ([9a1d9b5](https://github.com/google/adk-js/commit/9a1d9b5))

### Changed

- Move core dependencies to `dependencies` in package.json ([5338182](https://github.com/google/adk-js/commit/5338182))
- Move request labeling to base LLM and add support for agent engine telemetry ([d11fd1d](https://github.com/google/adk-js/commit/d11fd1d))

### Miscellaneous Chores

- update Gen AI SDK ([7ce74cd](https://github.com/google/adk-js/commit/7ce74cd))

## [0.1.3] - 2025-11-05

### Features

- Add GCS artifact service ([c1f901c](https://github.com/google/adk-js/commit/c1f901c))
- Export Gemini and GeminiParams ([e7d50e3](https://github.com/google/adk-js/commit/e7d50e3))
- Support long running tool ([814c654](https://github.com/google/adk-js/commit/814c654))
- Enable code execution ([cc93abc](https://github.com/google/adk-js/commit/cc93abc))
- Enable thinking_config for Gemini ([d348fd6](https://github.com/google/adk-js/commit/d348fd6))
- Add esbuild to bundle the source code for different targets ([9abc793](https://github.com/google/adk-js/commit/9abc793))

### Bug Fixes

- Update BaseLlm constructor to use a parameter object ([dee0f50](https://github.com/google/adk-js/commit/dee0f50))
- Handle error during the tool execution ([6158083](https://github.com/google/adk-js/commit/6158083))
- fix toGeminiSchema ([37d00cb](https://github.com/google/adk-js/commit/37d00cb))
- Fix error when calling `event.isFinalResponse()` ([153ad89](https://github.com/google/adk-js/commit/153ad89))

### Changed

- Make `createEventActions` part of public API ([633af65](https://github.com/google/adk-js/commit/633af65))
- Make RunConfig as interface ([0b85aba](https://github.com/google/adk-js/commit/0b85aba))
- Unify import signature as import from @google/adk ([2371b12](https://github.com/google/adk-js/commit/2371b12))
- Refactor build process using a dedicated build script ([941c0e6](https://github.com/google/adk-js/commit/941c0e6))
- Rename methods to remove the "Async" suffix ([df8ebab](https://github.com/google/adk-js/commit/df8ebab))
- Make LlmResponse as interface ([6e5f035](https://github.com/google/adk-js/commit/6e5f035))
- Split entrypoints based on targets (web, node) ([6d485fc](https://github.com/google/adk-js/commit/6d485fc))
