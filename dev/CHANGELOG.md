# Changelog

## [2.8.0](https://github.com/google/adk-js/compare/devtools-v2.7.0...devtools-v2.8.0) (2026-12-30)


### Features

* **cli:** add local service loading and route sqlite URIs to SqliteSessionService ([#1699](https://github.com/google/adk-js/issues/1699)) ([59f3cd1](https://github.com/google/adk-js/commit/59f3cd19e59e04bde8c6a002ea0ed385f8ada56c))
* **cli:** add service factory, detailed app listing, and artifact upload ([#1710](https://github.com/google/adk-js/issues/1710)) ([cd168e5](https://github.com/google/adk-js/commit/cd168e514a09ba4fda24d9b70cfbf24d8b202da7))
* **runner:** close plugins on runner shutdown and add pluginCloseTimeoutMs ([#1691](https://github.com/google/adk-js/issues/1691)) ([6a2970a](https://github.com/google/adk-js/commit/6a2970a4211950abb1b9c895bc659681833e0728))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.7.0 to ^2.8.0

## [2.7.0](https://github.com/google/adk-js/compare/devtools-v2.6.0...devtools-v2.7.0) (2026-12-18)


### Features

* add EventActions.rewindBeforeInvocationId and span content controls ([#1564](https://github.com/google/adk-js/issues/1564)) ([f08b049](https://github.com/google/adk-js/commit/f08b0491ecfb5374ab7f952767e3e7b3f0d82af9))
* **cli:** add --url_prefix and ADK_DISABLE_LOAD_DOTENV support ([#1647](https://github.com/google/adk-js/issues/1647)) ([d3f55fb](https://github.com/google/adk-js/commit/d3f55fba94d546fe4ffe8fbccf11f10eb3d6dad5))
* **cli:** add ServiceRegistry, eval_set commands, and 409 session conflict ([#1624](https://github.com/google/adk-js/issues/1624)) ([d634df0](https://github.com/google/adk-js/commit/d634df0212a6576a2f7e19685bcc32fec0898e59))
* **sessions:** add Vertex AI session options, throw AlreadyExistsError, and fix appendEvent ([#1608](https://github.com/google/adk-js/issues/1608)) ([f69b944](https://github.com/google/adk-js/commit/f69b944d6d2b6e5a205f844aaf6d907d92e66c4f))


### Bug Fixes

* **dev:** bump ADK_WEB_VERSION to v1.0.8 to resolve mermaid and yaml CVEs ([#1662](https://github.com/google/adk-js/issues/1662)) ([3539b8c](https://github.com/google/adk-js/commit/3539b8cfa66952244b6a3771bae10a4ee0217a11))
* **dev:** enforce FileUriPolicy, inbound part validation, and RunConfig allowlist on server ([#1615](https://github.com/google/adk-js/issues/1615)) ([2a04170](https://github.com/google/adk-js/commit/2a04170d0baf273739c4377f4e703872311f74f7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.6.0 to ^2.7.0

## [2.6.0](https://github.com/google/adk-js/compare/devtools-v2.5.0...devtools-v2.6.0) (2026-12-10)


### Features

* add realtime caches, RestApiTool User-Agent, McpTool exports, and AgentTool fix ([#1471](https://github.com/google/adk-js/issues/1471)) ([f5f2d2a](https://github.com/google/adk-js/commit/f5f2d2a7f38146239d87ae9fb762b11ef1aafda0))
* **cli:** add agent engine config file, Cloud Run label merging, and hyphenated eval routes ([#1472](https://github.com/google/adk-js/issues/1472)) ([a76dc91](https://github.com/google/adk-js/commit/a76dc912891cb50325e1f2459c2d174d64941e8b))
* **cli:** add BaseAgentLoader, AgentChangeEventHandler, and workflow state seeding ([#1385](https://github.com/google/adk-js/issues/1385)) ([0a7a185](https://github.com/google/adk-js/commit/0a7a185fb9e82976bdfe7442ed04ab5ab806e001))
* **cli:** add conformance RecordingsPlugin and update ReplayPlugin ([#1523](https://github.com/google/adk-js/issues/1523)) ([eb1525e](https://github.com/google/adk-js/commit/eb1525e2b89a3f74e310d25aa7f9f5cb6d65cebf))
* **cli:** add GKE deployment command and eval metric metadata endpoints ([#1387](https://github.com/google/adk-js/issues/1387)) ([8e530a8](https://github.com/google/adk-js/commit/8e530a8d5bc106b946e267eb947da94745338a63))
* **cli:** add PATCH memory endpoint, extra plugins, and conformance commands ([#1522](https://github.com/google/adk-js/issues/1522)) ([0486dc8](https://github.com/google/adk-js/commit/0486dc8b088c910c6e19fa8c8d9f2f6827512c43))
* **cli:** add session patch, invocation resume, web UI logo options, and detailed eval output ([#1551](https://github.com/google/adk-js/issues/1551)) ([17bb9c3](https://github.com/google/adk-js/commit/17bb9c361ff733d4600fc5acb761c5bee68eabf9))
* **cli:** implement conformance recording and replay test runner ([#1524](https://github.com/google/adk-js/issues/1524)) ([15899f1](https://github.com/google/adk-js/commit/15899f16272773df5af530c28bb03135345db454))
* **cli:** reload only the changed agent with --reload_agents ([#1322](https://github.com/google/adk-js/issues/1322)) ([a662b30](https://github.com/google/adk-js/commit/a662b30976d68625a7348f3139bb41806aad7818))
* **cli:** store eval sets and results in GCS with --eval_storage_uri ([#1314](https://github.com/google/adk-js/issues/1314)) ([077dbfb](https://github.com/google/adk-js/commit/077dbfbdb5aacd02b76f527b9fa1a4d4c20a9152))
* **cli:** support local eval set IDs in adk eval and sessionDbOptions forwarding ([#1351](https://github.com/google/adk-js/issues/1351)) ([c5d963b](https://github.com/google/adk-js/commit/c5d963bd0125563b300c781f62b03dc3970dc5be))
* **core:** persist cache metadata and emit cache creation token telemetry ([#1502](https://github.com/google/adk-js/issues/1502)) ([5b6fcc7](https://github.com/google/adk-js/commit/5b6fcc73029f9909ade82e9a362733fd0319bfcd))
* **dev:** add AdkWebServerClient and preserve CLI App on replay/reload ([#1501](https://github.com/google/adk-js/issues/1501)) ([7222ea0](https://github.com/google/adk-js/commit/7222ea027b05af680783f58a208908395fb6c702))
* **dev:** add unified server auth, IDOR checks, and dev route gating ([#1476](https://github.com/google/adk-js/issues/1476)) ([68434e7](https://github.com/google/adk-js/commit/68434e7a3f3a022e44d548bdb637981681a12e12))
* **dev:** harden deploy auth flags, secrets, and fail-closed checks ([#1477](https://github.com/google/adk-js/issues/1477)) ([193521d](https://github.com/google/adk-js/commit/193521de3d3c499df3f7e9d2875ccb3aca6fb36a))
* **dev:** support session event import, agentengine session URIs, and default credential service ([#1304](https://github.com/google/adk-js/issues/1304)) ([b001b63](https://github.com/google/adk-js/commit/b001b63ea93ebb20d30df8efbecf4b613221b2ed))
* **plugins:** align LoggingPlugin with forward-compatible callback logging ([#1354](https://github.com/google/adk-js/issues/1354)) ([281670e](https://github.com/google/adk-js/commit/281670ea771ee4e9a63441039bda4e676b7c3128))


### Bug Fixes

* allow user/temp and service app state, preserve cli resume, and fix auth & deploy checks ([#1593](https://github.com/google/adk-js/issues/1593)) ([73e83cb](https://github.com/google/adk-js/commit/73e83cb58481f3fc07788684067a3b2f14fa2f91))
* **cli:** finalize async streams with Aclosing and preserve A2A card URLs ([#1428](https://github.com/google/adk-js/issues/1428)) ([f1d64f8](https://github.com/google/adk-js/commit/f1d64f8d557385c9c368b5dce8e5723539aba969))
* **cli:** harden deploy spawn, pass cloud run tokens via flags file, and simplify cli ([#1589](https://github.com/google/adk-js/issues/1589)) ([14cb3b7](https://github.com/google/adk-js/commit/14cb3b7b84436085119a1e4bea19a5cb96eb9615))
* **cli:** honour explicit --log_level over --verbose and wire deploy --verbose ([#1388](https://github.com/google/adk-js/issues/1388)) ([c5593f8](https://github.com/google/adk-js/commit/c5593f8b9f0b3572b5b548f0593cf96d28305bca))
* **cli:** set agentFramework on Agent Engine deploys and wire eval loader flags ([#1417](https://github.com/google/adk-js/issues/1417)) ([c1181e6](https://github.com/google/adk-js/commit/c1181e600bdad84d800c5aad14bbfe529ef3d304))
* **dev:** enforce path and resource validation across server, client, and deploy ([#1468](https://github.com/google/adk-js/issues/1468)) ([b66da7a](https://github.com/google/adk-js/commit/b66da7a06290acf62125db750f542973da1a9478))
* **dev:** harden /run_live websocket upgrade and frame parsing ([#1478](https://github.com/google/adk-js/issues/1478)) ([79a5e32](https://github.com/google/adk-js/commit/79a5e3259f0effef476b385b85a6a76ac3da2c01))
* **dev:** harden server request guards, deploy validation, and session saving ([#1497](https://github.com/google/adk-js/issues/1497)) ([38a9de9](https://github.com/google/adk-js/commit/38a9de93257f4c425972df32e293cc22b53bfd54))
* **dev:** use ws for /run_live, bound LiveRequestQueue, and send 1000 close ([#1577](https://github.com/google/adk-js/issues/1577)) ([551d49a](https://github.com/google/adk-js/commit/551d49abac1133a9e260edb5ebc8dff6136a526f))
* **dev:** warn on unauthenticated non-loopback bind and clean up auth exports ([#1587](https://github.com/google/adk-js/issues/1587)) ([4e6a6c7](https://github.com/google/adk-js/commit/4e6a6c7b9ae508f94e29ded60de612b1bdcfa3d3))
* guard dev and integrations object maps against prototype keys ([#1441](https://github.com/google/adk-js/issues/1441)) ([46feb21](https://github.com/google/adk-js/commit/46feb21b7dc708b109c117abf4494f1979153f56))
* move replay to model hook and unify conformance yaml utilities ([#1597](https://github.com/google/adk-js/issues/1597)) ([2271c58](https://github.com/google/adk-js/commit/2271c58ef7a744bc8a41e0d912b8503bb4f2c1c9))
* **security:** enforce caller state boundaries and isolate internal state ([#1455](https://github.com/google/adk-js/issues/1455)) ([5a3fc60](https://github.com/google/adk-js/commit/5a3fc60568133af2c0601b973a9dd5112a4b1052))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.5.0 to ^2.6.0

## [2.5.0](https://github.com/google/adk-js/compare/devtools-v2.4.0...devtools-v2.5.0) (2026-11-12)


### Features

* **cli:** port adk-python v1.1.1 changes to cli ([#1194](https://github.com/google/adk-js/issues/1194)) ([7abc99d](https://github.com/google/adk-js/commit/7abc99def41d3f17f23826313a7243a08e5bd6a5))
* **cli:** port adk-python v1.2.1 changes to cli ([#1236](https://github.com/google/adk-js/issues/1236)) ([2ae8efb](https://github.com/google/adk-js/commit/2ae8efbbab942d05cdd43940d72046ef03076cdf))
* **cli:** port adk-python v1.3.0 changes to cli ([#1276](https://github.com/google/adk-js/issues/1276)) ([e7ad559](https://github.com/google/adk-js/commit/e7ad5591e61d19874fe34f3357c6071b01af63cb))
* **dev:** add --otel_to_cloud to deploy agent_engine ([#1162](https://github.com/google/adk-js/issues/1162)) ([0942574](https://github.com/google/adk-js/commit/09425745de3c2bd40267a3bd46c11da2ab4f852d))
* **dev:** support kebab-case CLI flags and command aliases ([#1290](https://github.com/google/adk-js/issues/1290)) ([875f5d9](https://github.com/google/adk-js/commit/875f5d9d3ff5e9feb3d309e24228a886560b2541))
* **telemetry:** continue Agent Engine request traces and record the support id ([#1224](https://github.com/google/adk-js/issues/1224)) ([4e79ff2](https://github.com/google/adk-js/commit/4e79ff212cc48af729acad4496f577d393428f00))
* **telemetry:** emit the v2 span tree and GenAI log records ([#1168](https://github.com/google/adk-js/issues/1168)) ([e8ef65b](https://github.com/google/adk-js/commit/e8ef65b77afeb69bcfee2d09c92de973d287a391))
* **telemetry:** export on the request path on Agent Runtime ([#1222](https://github.com/google/adk-js/issues/1222)) ([7234f6c](https://github.com/google/adk-js/commit/7234f6cda2f556fdcbacc6095d6ed9b7adabf462))
* **telemetry:** export traces, metrics and logs to telemetry.googleapis.com ([#1172](https://github.com/google/adk-js/issues/1172)) ([eedc561](https://github.com/google/adk-js/commit/eedc561304baedf4ff3587117df705dd0606eba1))


### Bug Fixes

* **agents:** fix AgentEngineClient wire protocol, SSE parsing, and optional aiplatform peer ([#1271](https://github.com/google/adk-js/issues/1271)) ([13912a9](https://github.com/google/adk-js/commit/13912a986c61294d712cf9a8360974bd978fbe38))
* **build:** map @google/adk-devtools in tsconfig and await test server port ([#1277](https://github.com/google/adk-js/issues/1277)) ([e705a2b](https://github.com/google/adk-js/commit/e705a2b33bbf38856c05a52410f74f5852f31143))
* **cli:** harden tmp log setup, honor otel_to_cloud, and set failure exit codes ([#1269](https://github.com/google/adk-js/issues/1269)) ([f35fb46](https://github.com/google/adk-js/commit/f35fb467f4a29af9a5b4014f7d92076f7182e109))
* **cli:** pin adk-devtools in deploy images to the CLI's version, overridable with --adk_version ([#1215](https://github.com/google/adk-js/issues/1215)) ([1604bda](https://github.com/google/adk-js/commit/1604bda845639b1f81c1cd183b69b042fa3d4e7e))
* **cli:** preserve Agent Engine scaling on update and fix agent staging in deploy_utils ([#1266](https://github.com/google/adk-js/issues/1266)) ([25be897](https://github.com/google/adk-js/commit/25be897502425a14e1bdc0e2f1ba578181c531ed))
* **dev:** retain agent bundles while in use during watch invalidation ([#1008](https://github.com/google/adk-js/issues/1008)) ([25359ab](https://github.com/google/adk-js/commit/25359ab1ac2ad7cef665b5493c673806f72a43ab))
* **server:** prevent path traversal in loadDotenvForAgent and eval set routes ([#1264](https://github.com/google/adk-js/issues/1264)) ([f6723b8](https://github.com/google/adk-js/commit/f6723b8c141398e22a5b9af280907267b59e64c7))
* **server:** reject non-object JSON and handle stream errors on reasoning_engine ([#1285](https://github.com/google/adk-js/issues/1285)) ([cdcaf15](https://github.com/google/adk-js/commit/cdcaf15e95bbb775957a78cb56a21a176b46a20d))
* **workflow:** wait for the runner to store node events (adk-python parity) ([#978](https://github.com/google/adk-js/issues/978)) ([a25cd30](https://github.com/google/adk-js/commit/a25cd300fd85b59ee02be0515ea8ef888f8cdebc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @google/adk bumped from ^2.4.0 to ^2.5.0

## [2.4.0](https://github.com/google/adk-js/compare/devtools-v2.3.0...devtools-v2.4.0) (2026-10-28)

### Features

- **dev:** serve a sample's README.md to the web UI ([#853](https://github.com/google/adk-js/issues/853)) ([a10c58e](https://github.com/google/adk-js/commit/a10c58e7bfd443487d37180883736cc488a5c3ee))
- **devtools:** export version from the @google/adk-devtools entry point ([#1098](https://github.com/google/adk-js/issues/1098)) ([adc9b61](https://github.com/google/adk-js/commit/adc9b6174d07f32d1291d13901aeec06dbe136de))
- port adk-python v0.3.0 changes to agents, auth, cli (+6 more) ([#1091](https://github.com/google/adk-js/issues/1091)) ([0eb3ac5](https://github.com/google/adk-js/commit/0eb3ac5df65daacd9e217cf9fa014ee601f1813b))

### Bug Fixes

- **cli:** pin the generated Dockerfile to Node 24 ([#1075](https://github.com/google/adk-js/issues/1075)) ([ccaee44](https://github.com/google/adk-js/commit/ccaee44150f241cbf9db1dfcf53ac6b3992a8c31))
- **deploy:** stop double-bundling the deployed agent in agent_engine/cloud_run images ([#909](https://github.com/google/adk-js/issues/909)) ([0713105](https://github.com/google/adk-js/commit/07131057c1154011d32bc2ff931aa0d1e773a375))
- **deploy:** stop echoing the rejected value in the Dockerfile newline error ([#1096](https://github.com/google/adk-js/issues/1096)) ([be51de9](https://github.com/google/adk-js/commit/be51de92cb075c386c5584da0697a735b51b4e3e))
- **dev:** import Client from the @google-cloud/vertexai root in the Agent Engine deploy CLI ([#1056](https://github.com/google/adk-js/issues/1056)) ([afb7aca](https://github.com/google/adk-js/commit/afb7aca7942dd32151edc1786d7e9e0a20d451e5))
- **dev:** preserve workflow node names in bundled agents ([#1149](https://github.com/google/adk-js/issues/1149)) ([2a65dc1](https://github.com/google/adk-js/commit/2a65dc1478a349a66e94e9b8f10fc3bbb4ba107a))
- **dev:** stop logging request headers and bodies on /api/reasoning_engine ([#1163](https://github.com/google/adk-js/issues/1163)) ([3a7af47](https://github.com/google/adk-js/commit/3a7af47386512e17ec81b5d97c4794cb0c140717))
- preserve server-managed deployment spec fields on agent_engine update ([#1159](https://github.com/google/adk-js/issues/1159)) ([0515f7c](https://github.com/google/adk-js/commit/0515f7cda10964754a18a710be8ea682f3964bbd))
- resolve the exit_loop built-in tool in YAML agent configs ([#572](https://github.com/google/adk-js/issues/572)) ([fa62265](https://github.com/google/adk-js/commit/fa622652b46bc7bab4eed3eaccf16be4595fd303))
- resolve Windows CI port-exclusion EACCES and temp-dir EBUSY failures ([#1071](https://github.com/google/adk-js/issues/1071)) ([ecfe257](https://github.com/google/adk-js/commit/ecfe257fcd046af401d28b3f3378b5eae10ffea2))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.3.0 to ^2.4.0

## [2.3.0](https://github.com/google/adk-js/compare/devtools-v2.2.0...devtools-v2.3.0) (2026-10-13)

### Features

- **cli:** bring cli to parity with adk-python v0.1.0 ([#1049](https://github.com/google/adk-js/issues/1049)) ([ecb6bd1](https://github.com/google/adk-js/commit/ecb6bd13d69ad9e442d1936e5c23da08cd0d398e))
- **dev:** accept customMetadata on the API server run endpoints ([#964](https://github.com/google/adk-js/issues/964)) ([b3e3d2f](https://github.com/google/adk-js/commit/b3e3d2f668be6c69d7e642223a2647a2bbbb821c))
- **events:** reserve __adk_internal_ customMetadata keys for ADK (adk-python parity) ([#977](https://github.com/google/adk-js/issues/977)) ([2dc6f47](https://github.com/google/adk-js/commit/2dc6f4755594f48df2e7ae260a561e33650b9022))

### Bug Fixes

- **core:** prefer explicit appName over app.name in Runner ([#1040](https://github.com/google/adk-js/issues/1040)) ([#1066](https://github.com/google/adk-js/issues/1066)) ([67ea8a6](https://github.com/google/adk-js/commit/67ea8a6e99ce7e79d6a567c2895734f30ce6025e))
- **dev:** install the cli_create console spies per test ([#1028](https://github.com/google/adk-js/issues/1028)) ([14c9c3d](https://github.com/google/adk-js/commit/14c9c3d58b915dc834306f851bb25c71d3f243c5))
- **dev:** match adk-python's agent-graph cluster label, outline and edge color ([#974](https://github.com/google/adk-js/issues/974)) ([937f2da](https://github.com/google/adk-js/commit/937f2dac9af6d313690c49ae2017283d0b60ec3f))
- **dev:** validate replay input before running agent ([#954](https://github.com/google/adk-js/issues/954)) ([d5ab177](https://github.com/google/adk-js/commit/d5ab177d47c1920a529308b568af8cacadcb1d37))
- **logger:** map numeric levels to Winston names ([#960](https://github.com/google/adk-js/issues/960)) ([e894d35](https://github.com/google/adk-js/commit/e894d35d76cca48b40a4f9d05823181bc466dd01))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.2.0 to ^2.3.0

## [2.2.0](https://github.com/google/adk-js/compare/devtools-v2.1.0...devtools-v2.2.0) (2026-09-30)

### Bug Fixes

- **cli:** await the command promise in the adk entrypoint ([#929](https://github.com/google/adk-js/issues/929)) ([8162dbc](https://github.com/google/adk-js/commit/8162dbc2b7a24d95aa00ab70722f3afa103cf539))
- **cli:** seed the interactive Vertex region prompt from --region in adk create ([#926](https://github.com/google/adk-js/issues/926)) ([cbd2f1c](https://github.com/google/adk-js/commit/cbd2f1c0c25c15175b2bb3690d978ac57daabae1))
- **cli:** wire --staging_bucket into adk deploy agent_engine ([#893](https://github.com/google/adk-js/issues/893)) ([0194968](https://github.com/google/adk-js/commit/01949683be422aa99591310a539be88dc7f340f7))
- **dev:** bump adk-web to v1.0.5 to preserve multiline output ([#925](https://github.com/google/adk-js/issues/925)) ([5bbaebe](https://github.com/google/adk-js/commit/5bbaebe4c69332a55977b0e3a586b776840abe4b)), closes [#738](https://github.com/google/adk-js/issues/738)
- **dev:** make AdkApiServer.stop() safe to call twice ([#916](https://github.com/google/adk-js/issues/916)) ([270be5f](https://github.com/google/adk-js/commit/270be5f2dce9204968abecc060a88ff8a0b51480))
- **security:** update adm-zip past vulnerable releases ([#923](https://github.com/google/adk-js/issues/923)) ([3c82d43](https://github.com/google/adk-js/commit/3c82d43d0d0c6681c281f404fcc4692aa5ff1103))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.1.0 to ^2.2.0

## [2.1.0](https://github.com/google/adk-js/compare/devtools-v2.0.0...devtools-v2.1.0) (2026-09-14)

### Features

- Add ContainerCodeExecutor for Docker-sandboxed code execution ([#541](https://github.com/google/adk-js/issues/541)) ([a52b669](https://github.com/google/adk-js/commit/a52b669b1d53e8897c0f6316fb007f22a5e91617))
- **dev:** add --min_instances/--max_instances flags to agent_engine deploy ([#899](https://github.com/google/adk-js/issues/899)) ([0dc138c](https://github.com/google/adk-js/commit/0dc138c8be901373bb4424e0240d8a1902b3744b))
- **dev:** add Origin validation to the dev server (DNS-rebinding defense in depth) ([#557](https://github.com/google/adk-js/issues/557)) ([f280eba](https://github.com/google/adk-js/commit/f280ebaaab06197d1e6b162293deaea13ae5c8f9))

### Bug Fixes

- **build:** stop compiling the dev CLI entrypoint into dist/cjs ([#861](https://github.com/google/adk-js/issues/861)) ([da9a492](https://github.com/google/adk-js/commit/da9a4923b5ed44a2123541e3d7864920cc23ffa6))
- **cli:** quit adk run on a whitespace-padded exit ([#896](https://github.com/google/adk-js/issues/896)) ([0568990](https://github.com/google/adk-js/commit/0568990038ee1e23bc820f77accdd9fc672fbeee))
- **cli:** stop staging an empty node_modules and a zero-byte lockfile into the deploy image ([#894](https://github.com/google/adk-js/issues/894)) ([fd4ac9a](https://github.com/google/adk-js/commit/fd4ac9a8ad00615fb26cc18d53d1ddd9d912e065))
- **cli:** surface model errors and make agent stack traces readable ([#625](https://github.com/google/adk-js/issues/625)) ([9508dee](https://github.com/google/adk-js/commit/9508dee4eaafd05b648cd698109af8ac7b5338a3))
- **cli:** use GOOGLE_GENAI_USE_ENTERPRISE instead of deprecated GOOGLE_GENAI_USE_VERTEXAI ([#897](https://github.com/google/adk-js/issues/897)) ([6dc4a3d](https://github.com/google/adk-js/commit/6dc4a3d5c9500e5e088b9d94faa0e2971f3c08ab))
- **core:** make transfer and runtime tool confirmation work across runtimes ([#808](https://github.com/google/adk-js/issues/808)) ([6e251bb](https://github.com/google/adk-js/commit/6e251bb1e2d12bf279148b812d9de77244c0bfa5))
- **deploy:** pass shell:true to spawn on win32 to fix ENOENT for .cmd binaries ([#888](https://github.com/google/adk-js/issues/888)) ([b46196b](https://github.com/google/adk-js/commit/b46196b5bd2b6583ec51142b8c7c3a875ec9cfdd))
- **dev:** let --bundle false actually load an agent ([#791](https://github.com/google/adk-js/issues/791)) ([91357fd](https://github.com/google/adk-js/commit/91357fdf9a1f93adf089db91f407a840a27f27f6)), closes [#714](https://github.com/google/adk-js/issues/714)
- **dev:** print the command help after a CLI usage error ([#892](https://github.com/google/adk-js/issues/892)) ([206dc97](https://github.com/google/adk-js/commit/206dc97c24082f806226ed0da28fb7e8cc7c01e0))
- **dev:** route AgentFile.load multiple-apps/agents warnings through AdkLogger ([#879](https://github.com/google/adk-js/issues/879)) ([905e730](https://github.com/google/adk-js/commit/905e7303d636c71f0020412e5457f61be422787b))
- guard reads in the dev server against DNS rebinding ([#744](https://github.com/google/adk-js/issues/744)) ([0fe9581](https://github.com/google/adk-js/commit/0fe958137e9c4b5211651f62609ca95933809eb5))
- remove the no-op [@ts-ignore](https://github.com/ts-ignore) on the esbuild-shim-plugin import ([#805](https://github.com/google/adk-js/issues/805)) ([9566743](https://github.com/google/adk-js/commit/9566743ffaa5fcc29b5a97d2a823837fa8319627))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^2.0.0 to ^2.1.0

## [2.0.0](https://github.com/google/adk-js/compare/devtools-v1.6.0...devtools-v2.0.0) (2026-08-20)

### ⚠ BREAKING CHANGES

- **workflow:** `LLMAgentWrapper` and `LLMAgentWrapperConfig` are removed. An agent is a workflow node as itself — pass it to an edge or `node()` directly. A non-`LlmAgent` agent used as a node no longer has the node input appended to its conversation, nor its final model text promoted to the node output.
- **workflow:** `InvocationContext.agent` is now optional. Code reading it outside an agent's own execution must handle `undefined`; inside one, prefer `requireAgent(ctx)`.

### Features

- **core:** accept a bare Workflow as a root — runner, App and agent loader ([#680](https://github.com/google/adk-js/issues/680)) ([b3497e0](https://github.com/google/adk-js/commit/b3497e0ff2a931d954b4efa57337fc3a8b709056))
- **dev:** render graph workflows in the dev UI agent graph ([#654](https://github.com/google/adk-js/issues/654)) ([434a43e](https://github.com/google/adk-js/commit/434a43e90fd67fb0e72e879ab992716c4a7efbe9))
- **dev:** serve the agent structure graph the dev UI's graph tab asks for ([#694](https://github.com/google/adk-js/issues/694)) ([8915c2b](https://github.com/google/adk-js/commit/8915c2bae78553c1872bf0ea4fd90e1c83c3ad0b))
- **tools:** FunctionTool require_confirmation — HITL approval (Part 7) ([#594](https://github.com/google/adk-js/issues/594)) ([d2ae57b](https://github.com/google/adk-js/commit/d2ae57b071ab4db7ea636b0d40e9b8ae93307222))
- **workflow:** drive workflows as nodes and remove WorkflowAgent ([#688](https://github.com/google/adk-js/issues/688)) ([534546f](https://github.com/google/adk-js/commit/534546f5f847fc677bbb9e5abe11beabebf9e574))

### Bug Fixes

- **agent-loader:** ignore node_modules and hidden folders in agent discovery and fix integration test timeouts ([#674](https://github.com/google/adk-js/issues/674)) ([d9ffd9d](https://github.com/google/adk-js/commit/d9ffd9d28f6218a11599f5cd8b920e8fab89d985))
- **api-server:** return the events a failed invocation produced from /run ([#749](https://github.com/google/adk-js/issues/749)) ([4bc0e0d](https://github.com/google/adk-js/commit/4bc0e0db13f64d3becb08549ccc880bf4ec92488)), closes [#743](https://github.com/google/adk-js/issues/743)
- **build:** retry the ADK Web download instead of failing the build ([#693](https://github.com/google/adk-js/issues/693)) ([e57f6cf](https://github.com/google/adk-js/commit/e57f6cf8da0e248f32aa5c4af0da49847447f181))
- **cli:** keep one broken agent from killing the dev server; surface HITL prompts and errors in `adk run` ([#633](https://github.com/google/adk-js/issues/633)) ([a98d132](https://github.com/google/adk-js/commit/a98d132f7122f3cca1bce4121ce81610db5b1084))
- **cli:** make --log_level debug actually set the debug level ([#658](https://github.com/google/adk-js/issues/658)) ([d56ea73](https://github.com/google/adk-js/commit/d56ea739fa2293c5ffb525b8964ee6752bacf771))
- **dev:** keep the adk run REPL alive when a turn fails ([#780](https://github.com/google/adk-js/issues/780)) ([9c3121f](https://github.com/google/adk-js/commit/9c3121ffb042524011769de9797b3004394e3c72))
- **dev:** print a node's output when it emitted no text ([#779](https://github.com/google/adk-js/issues/779)) ([2f534b7](https://github.com/google/adk-js/commit/2f534b7acd79b4bd5c7f34700b1eb25312544348))
- **dev:** stop --verbose eating the agent path ([#764](https://github.com/google/adk-js/issues/764)) ([b633b57](https://github.com/google/adk-js/commit/b633b57f67a8fcee5f56d12edc720809c847c6df))
- **dev:** stop an empty node response vanishing from the transcript ([#765](https://github.com/google/adk-js/issues/765)) ([af3a821](https://github.com/google/adk-js/commit/af3a82144261470eb59672ee535f2fa1ccf78e00)), closes [#728](https://github.com/google/adk-js/issues/728)
- **dev:** stop dropping piped stdin lines, and keep the prompt on its own line ([#781](https://github.com/google/adk-js/issues/781)) ([e5c8532](https://github.com/google/adk-js/commit/e5c853278ef8ed35382db6be4322025a6bc14083))
- **models:** consult GOOGLE_API_KEY on the Gemini API path ([#748](https://github.com/google/adk-js/issues/748)) ([60a3c67](https://github.com/google/adk-js/commit/60a3c6732b5100bcf67df9d806a64fdb2049bc72)), closes [#712](https://github.com/google/adk-js/issues/712)
- **server:** serve /version, which the dev UI reads on load ([#685](https://github.com/google/adk-js/issues/685)) ([2817457](https://github.com/google/adk-js/commit/2817457bdcf1e9dc0ae3a87de4a17661b48955fb))
- **skills:** materialize script output into a dedicated dir, not process.cwd() ([#620](https://github.com/google/adk-js/issues/620)) ([2ea08cf](https://github.com/google/adk-js/commit/2ea08cf8ba5fca65d678cdabecbf78713fee4106))
- **telemetry:** make a workflow's spans retrievable so its traces render ([#750](https://github.com/google/adk-js/issues/750)) ([63a5f43](https://github.com/google/adk-js/commit/63a5f4395e6367d5129ccd679b76104eb7e6a8d3))
- **tests:** stop cli_create tests reading the developer's gcloud env ([#666](https://github.com/google/adk-js/issues/666)) ([7312efc](https://github.com/google/adk-js/commit/7312efc8bb6ae0c86d79cce54e846bc77e09b9ce))
- three defects found bug-bashing the graph-workflow docs samples ([#664](https://github.com/google/adk-js/issues/664)) ([e0dae58](https://github.com/google/adk-js/commit/e0dae584d43bab7ef068decb4743e6d6753d176f))
- **workflow:** emit the interrupt schema under the key clients read ([#686](https://github.com/google/adk-js/issues/686)) ([e84eb3f](https://github.com/google/adk-js/commit/e84eb3fa9953a5e21164adb69475e7678f4b6fbf))
- **workflow:** let two route keys share a destination node ([#763](https://github.com/google/adk-js/issues/763)) ([172ccb1](https://github.com/google/adk-js/commit/172ccb148c14990eec7435f7360f5349172369df)), closes [#740](https://github.com/google/adk-js/issues/740)

### Code Refactoring

- **workflow:** collapse LLMAgentWrapper into LlmAgent.runImpl ([#696](https://github.com/google/adk-js/issues/696)) ([49209ab](https://github.com/google/adk-js/commit/49209ab91bdcf4762f92d6a0b5fe9b5617a027bd))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.6.0 to ^2.0.0

## [1.6.0](https://github.com/google/adk-js/compare/devtools-v1.5.0...devtools-v1.6.0) (2026-08-05)

### Features

- CLI-level A2A authenticator for the dev server and Cloud Run deploy (Part 2/2) ([#559](https://github.com/google/adk-js/issues/559)) ([0c0bba2](https://github.com/google/adk-js/commit/0c0bba2cc4639ff89e4fa517ace25e34babb64b0))

### Bug Fixes

- **cli:** check isCancel before coercing the project prompt in adk create ([#570](https://github.com/google/adk-js/issues/570)) ([c6f8b2f](https://github.com/google/adk-js/commit/c6f8b2f7482ab18a66d1b0c726e4b524802d2b8b))
- **cli:** make the getting-started path actually work ([#624](https://github.com/google/adk-js/issues/624)) ([6ea645c](https://github.com/google/adk-js/commit/6ea645cab6c2b20fe91f054cbe2f08beffb3dfb9))
- create dev-package temp directories atomically with mkdtemp (no predictable parent) ([#615](https://github.com/google/adk-js/issues/615)) ([81c1422](https://github.com/google/adk-js/commit/81c1422268f1295d7ae99e05a7d74cc51682362f))
- **deploy:** reject unsafe appName/project/region in generated Dockerfile ([#604](https://github.com/google/adk-js/issues/604)) ([dadce1a](https://github.com/google/adk-js/commit/dadce1a1169a56b73e0d152b8c8d584b5b52b7c7))
- make streaming and stateDelta optional on RunAgentRequest ([#585](https://github.com/google/adk-js/issues/585)) ([1df47e9](https://github.com/google/adk-js/commit/1df47e9733e0f2b0aac1bcbda24b7f1a8ae73d9b))
- **security:** prevent prototype pollution via untrusted map keys ([#619](https://github.com/google/adk-js/issues/619)) ([2c07ad3](https://github.com/google/adk-js/commit/2c07ad3741cd84788d0b30a793587d5dd4b46106))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.5.0 to ^1.6.0

## [1.5.0](https://github.com/google/adk-js/compare/devtools-v1.4.0...devtools-v1.5.0) (2026-07-29)

### Bug Fixes

- **security:** require authentication when mounting A2A server ([#529](https://github.com/google/adk-js/issues/529)) ([7f39b6c](https://github.com/google/adk-js/commit/7f39b6c330bcadfedc35c29d67d103e7d0f6bb2b))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.4.0 to ^1.5.0

## [1.4.0](https://github.com/google/adk-js/compare/devtools-v1.3.0...devtools-v1.4.0) (2026-07-20)

### Features

- **cli:** support --agent_engine_id in deploy agent_engine ([#487](https://github.com/google/adk-js/issues/487)) ([ddbe34b](https://github.com/google/adk-js/commit/ddbe34b1205266506358793a1d16707fd3c3c96b))
- Implement Gemini Interaction API in adk-js ([#364](https://github.com/google/adk-js/issues/364)) ([82ed4e1](https://github.com/google/adk-js/commit/82ed4e123ef8900f26e9a31e8d1880342c7b57fc))
- Support apps ([#489](https://github.com/google/adk-js/issues/489)) ([fd69b69](https://github.com/google/adk-js/commit/fd69b69d7df5a2a422ce269d0f3db249288771ad))

### Bug Fixes

- **streaming:** supress empty part arrays ([#450](https://github.com/google/adk-js/issues/450)) ([2ff0643](https://github.com/google/adk-js/commit/2ff0643133455ed748f3b4085ece32cb0027c12c))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.3.0 to ^1.4.0

## [1.3.0](https://github.com/google/adk-js/compare/devtools-v1.2.0...devtools-v1.3.0) (2026-06-22)

### Features

- add --reload_agents flag to watch agent files for changes ([#304](https://github.com/google/adk-js/issues/304)) ([b420284](https://github.com/google/adk-js/commit/b420284079a3fd3e37f7e12ea74188a2c7b2bab4))
- **cli:** deploy agent engine to Artifact Registry instead of GCR (Agent Engine Deployment Artifact registry fix part 2) ([#441](https://github.com/google/adk-js/issues/441)) ([92ceb87](https://github.com/google/adk-js/commit/92ceb87777647fbae2145655fa487a527fa7d5ee))
- **devtools:** add Reasoning Engine server compatibility routes and headers parser (Agent Engine Deployment Artifact registry fix part 1) ([#440](https://github.com/google/adk-js/issues/440)) ([fd94e49](https://github.com/google/adk-js/commit/fd94e49071ff41869b24bf2db92f4484ab84606d))
- download ADK Web assets dynamically and serve from shared folder ([#427](https://github.com/google/adk-js/issues/427)) ([b8ee5d8](https://github.com/google/adk-js/commit/b8ee5d81d158f6acdb8b6a343203bdf27e27ff9d))

### Bug Fixes

- update default server port from 8000 to 8080 ([#439](https://github.com/google/adk-js/issues/439)) ([9f03632](https://github.com/google/adk-js/commit/9f03632e458d51a14e44ae17031a609c5a875cc8))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.2.0 to ^1.3.0

## [1.2.0](https://github.com/google/adk-js/compare/devtools-v1.1.0...devtools-v1.2.0) (2026-06-02)

### Features

- abort agent execution on HTTP connection disconnected ([#382](https://github.com/google/adk-js/issues/382)) ([e7776cc](https://github.com/google/adk-js/commit/e7776ccbfbeb7657c0f0a3411173ae9bbf2ec0dd))
- Add Agent Engine deployment support ([#335](https://github.com/google/adk-js/issues/335)) ([3e901a5](https://github.com/google/adk-js/commit/3e901a5b2d4c291628c9f88f223803a7e9269531))

### Bug Fixes

- mark lightningcss and jiti as external in agent_loader esbuild to fix adk web on missing optional deps ([#319](https://github.com/google/adk-js/issues/319)) ([ab625c9](https://github.com/google/adk-js/commit/ab625c9e29a4385f474df6bc5fd2426f96aea41e))
- remove hardcoded Access-Control-Allow-Origin wildcard from run_sse ([#360](https://github.com/google/adk-js/issues/360)) ([d2db989](https://github.com/google/adk-js/commit/d2db989334f85b5fd00039364bd0754ae1691bab))
- replace unix cp with node.js fs.cp in dev/build.js for windows compatibility ([#318](https://github.com/google/adk-js/issues/318)) ([53ee7eb](https://github.com/google/adk-js/commit/53ee7eb0f301b8bf617afb4cf7b0e9b1d7f8c9a9))
- Resolve CORS vulnerability by disabling express.urlencoded parser ([#378](https://github.com/google/adk-js/issues/378)) ([1fe631f](https://github.com/google/adk-js/commit/1fe631f55a730aee2e4141f3dd7b6e8e9f756b86))
- **server:** restrict AdkApiServer to listen on configured host ([#383](https://github.com/google/adk-js/issues/383)) ([7be8c81](https://github.com/google/adk-js/commit/7be8c8145a6ff37f5f3863b254f374b2c7072c18))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.1.0 to ^1.2.0

## [1.1.0](https://github.com/google/adk-js/compare/devtools-v1.0.0...devtools-v1.1.0) (2026-04-28)

### Bug Fixes

- fix adk web ui source code serving path ([#309](https://github.com/google/adk-js/issues/309)) ([b92c238](https://github.com/google/adk-js/commit/b92c2387622cedec880227ed6a6af4b5559d43e3))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^1.0.0 to ^1.1.0

## [1.0.0](https://github.com/google/adk-js/compare/devtools-v0.6.1...devtools-v1.0.0) (2026-04-21)

### Features

- export AdkApiServer from @google/adk-devtools package ([#245](https://github.com/google/adk-js/issues/245)) ([0887e40](https://github.com/google/adk-js/commit/0887e4082974fb500a67411ded196f31e9d790bf))
- keep original __dirname, __filename and import.meta.url value for compiled agent files. ([#254](https://github.com/google/adk-js/issues/254)) ([db89a42](https://github.com/google/adk-js/commit/db89a4212000a450b6b197438cb798b4bf294831))

### Bug Fixes

- add client url to support custom url options for DB connection. ([#284](https://github.com/google/adk-js/issues/284)) ([bf8fade](https://github.com/google/adk-js/commit/bf8fadefb764e2ea22f9bc022b6e437ce8020873))

### Miscellaneous Chores

- release 1.0.0 ([84f886e](https://github.com/google/adk-js/commit/84f886e1ac8b3e9a7807a184257444fd0b15e1af))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.6.1 to ^1.0.0

## [0.6.1](https://github.com/google/adk-js/compare/devtools-v0.6.0...devtools-v0.6.1) (2026-03-30)

### Bug Fixes

- support native addon agent deps ([#219](https://github.com/google/adk-js/issues/219)) ([a13ee82](https://github.com/google/adk-js/commit/a13ee8244fb9d843a4123732ab5c28bbc49aeb7a))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.6.0 to ^0.6.1

## [0.6.0](https://github.com/google/adk-js/compare/devtools-v0.5.0...devtools-v0.6.0) (2026-03-23)

### Features

- A2A integration: A2A Remote agent ([#190](https://github.com/google/adk-js/issues/190)) ([c6b75a2](https://github.com/google/adk-js/commit/c6b75a29683b0bbac98e1e17d811aa958025a11a))
- A2A integration: Add CLI option and serve ADK agents via A2A ([#188](https://github.com/google/adk-js/issues/188)) ([3897ee9](https://github.com/google/adk-js/commit/3897ee99df7122b57e4ff2c29b3f6806d6cb1ff4))
- A2A integration: add toA2a util function ([#205](https://github.com/google/adk-js/issues/205)) ([b7043ab](https://github.com/google/adk-js/commit/b7043abd2cc5193deb95bdad5cc347d04d56d87d))

### Bug Fixes

- Add option to start ADK API server on free random port. ([#197](https://github.com/google/adk-js/issues/197)) ([b8b92bf](https://github.com/google/adk-js/commit/b8b92bfb4344c8fd5d66556663c5b35c36511585))
- Print error message when port for ADK API server already in use ([#207](https://github.com/google/adk-js/issues/207)) ([8164857](https://github.com/google/adk-js/commit/816485786940daefded405731fe776170df80efb))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.5.0 to ^0.6.0

## [0.5.0](https://github.com/google/adk-js/compare/devtools-v0.4.0...devtools-v0.5.0) (2026-03-09)

### Features

- integrate with ADK conformance tests ([#168](https://github.com/google/adk-js/issues/168)) ([3a7c012](https://github.com/google/adk-js/commit/3a7c012e035f665dbf200640c10caa6e6dd82aa3))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.4.0 to ^0.5.0

## [0.4.0](https://github.com/google/adk-js/compare/devtools-v0.3.0...devtools-v0.4.0) (2026-02-25)

### Features

- Add ADK CLI version command. ([#115](https://github.com/google/adk-js/issues/115)) ([871be23](https://github.com/google/adk-js/commit/871be23acd020571b47129c96cc25730cd2d8e19))
- add database session service ([b3c38fe](https://github.com/google/adk-js/commit/b3c38feeb006cf40d0c7b71abe3afd052febb9b1))
- flip ADK CLI to be ESM native instead of CommonJS. ([#113](https://github.com/google/adk-js/issues/113)) ([1eb443e](https://github.com/google/adk-js/commit/1eb443eff054bde1aa9e85faaeb08de902620991))

### Bug Fixes

- handle state and state delta request body params in ADK API server. ([#117](https://github.com/google/adk-js/issues/117)) ([9aeb1f6](https://github.com/google/adk-js/commit/9aeb1f65c73dd122fdc1256a1fc19f74bdb2cbf3))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.3.0 to ^0.4.0

## [0.3.0](https://github.com/google/adk-js/compare/devtools-v0.2.5...devtools-v0.3.0) (2026-01-30)

### Features

- support Zod v3 and v4. ([#46](https://github.com/google/adk-js/issues/46)) ([accb7ca](https://github.com/google/adk-js/commit/accb7ca3bdec1295c81a4966177a2d5ed1103313))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.2.5 to ^0.3.0

## [0.2.5](https://github.com/google/adk-js/compare/v0.2.4...devtools-v0.2.5) (2026-01-28)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.2.4 to ^0.2.5

### Bug Fixes

- Fix bug when ADK web server crashes on agent graph generation ([3c7f28e](https://github.com/google/adk-js/commit/3c7f28e))

### Miscellaneous Chores

- support release-please for release automation ([2c55c5d](https://github.com/google/adk-js/commit/2c55c5d09f56b18f7adea61d0106c7f77112bde1))

## [0.2.4](https://github.com/google/adk-js/compare/v0.2.3...v0.2.4) - 2026-01-16

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.2.3 to ^0.2.4

## [0.2.3](https://github.com/google/adk-js/compare/devtools-v0.2.2...v0.2.3) - 2026-01-15

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.2.2 to ^0.2.3

## [0.2.2](https://github.com/google/adk-js/compare/devtools-v0.2.1...v0.2.2) - 2026-01-08

### Features

- Support -y, --yes options in the ADK CLI create command ([6afe042](https://github.com/google/adk-js/commit/6afe042))
- Add interactive CLI command for creating new agent projects with dependency setup ([d6686e8](https://github.com/google/adk-js/commit/d6686e8))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.2.1 to ^0.2.2

## [0.2.1](https://github.com/google/adk-js/compare/devtools-v0.2.0...v0.2.1) - 2025-12-16

### Changed

- Simplify package READMEs ([4f2d5f4](https://github.com/google/adk-js/commit/4f2d5f4))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.2.0 to ^0.2.1

## [0.2.0](https://github.com/google/adk-js/compare/devtools-v0.1.3...v0.2.0) - 2025-12-15

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @google/adk bumped from ^0.1.3 to ^0.2.0

## [0.1.3] - 2025-11-05

### Features

- Add `adk deploy cloud_run` command to deploy agents to Cloud Run ([9593a85](https://github.com/google/adk-js/commit/9593a85))
- Allow to serve individual files ([c776f88](https://github.com/google/adk-js/commit/c776f88))
- Move devtools build logic to a dedicated build.js script ([088765b](https://github.com/google/adk-js/commit/088765b))
- Add `adk run` command ([91b181d](https://github.com/google/adk-js/commit/91b181d))
- Add `adk api_server` command ([65208d9](https://github.com/google/adk-js/commit/65208d9))
- Implement agent graph server API endpoint ([4dcbeeb](https://github.com/google/adk-js/commit/4dcbeeb))

### Bug Fixes

- Fix tests in dev ([74586cc](https://github.com/google/adk-js/commit/74586cc))
- Fix cli server build issues ([31b9568](https://github.com/google/adk-js/commit/31b9568))

### Changed

- Changes the package name from `@google/adk_cli` to `@google/adk-devtools` ([a581404](https://github.com/google/adk-js/commit/a581404))
- Refactor Agent Loading and CLI Commands ([642251d](https://github.com/google/adk-js/commit/642251d))
- Refactor ADK dev server to use `cors` and built-in Express body parsers ([f35ede9](https://github.com/google/adk-js/commit/f35ede9))
- Rename methods to remove the "Async" suffix ([df8ebab](https://github.com/google/adk-js/commit/df8ebab))
- Add skeleton nodejs/express server + cli to run it ([2de5b16](https://github.com/google/adk-js/commit/2de5b16))
