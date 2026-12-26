/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration} from '@google/genai';
import {OpenAPIV3} from 'openapi-types';
import {Context} from '../../agents/context.js';
import {ReadonlyContext} from '../../agents/readonly_context.js';
import {AuthCredential} from '../../auth/auth_credential.js';
import {isInputValidationError} from '../../errors/input_validation_error.js';
import {experimental} from '../../utils/experimental.js';
import {openApiSchemaToGeminiSchema} from '../../utils/gemini_schema_util.js';
import {
  mergeDefaultHeaders,
  mergeHeadersCaseInsensitive,
  sanitizeHeaderValue,
  setHeaderCaseInsensitive,
} from '../../utils/http_header_utils.js';
import {assertSafeOutboundUrl} from '../../utils/resource_name_validation.js';
import {version} from '../../version.js';
import {BaseTool, RunAsyncToolRequest} from '../base_tool.js';
import {applyCredential} from './auth/auth_helpers.js';
import {
  ApiParameter,
  OperationParser,
} from './openapi_spec_parser/operation_parser.js';
import {ToolAuthHandler} from './openapi_spec_parser/tool_auth_handler.js';

import {OperationEndpoint} from './openapi_spec_parser/openapi_spec_parser.js';

/**
 * Longest tool name a `RestApiTool` reports. Gemini limits the length of a
 * function name, and `OperationParser.getFunctionName` already truncates a
 * generated name to the same length.
 */
const MAX_TOOL_NAME_LENGTH = 60;

/** The security scheme types an OpenAPI document may declare. */
const SECURITY_SCHEME_TYPES: readonly string[] = [
  'apiKey',
  'http',
  'oauth2',
  'openIdConnect',
];

/**
 * The parsed operation `createRestApiTool` accepts.
 *
 * `name` and `description` are optional and are derived from the operation
 * when they are absent. `parameters` and `returnValue` carry an operation the
 * caller has already parsed, so its names, locations and schemas stay
 * authoritative.
 */
export interface ParsedOperationInput {
  name?: string;
  description?: string;
  endpoint: OperationEndpoint;
  operation: OpenAPIV3.OperationObject;
  authScheme?: OpenAPIV3.SecuritySchemeObject;
  authCredential?: AuthCredential;
  parameters?: ApiParameter[];
  returnValue?: ApiParameter;
}

function hasOwnType(value: object): value is {type: unknown} {
  return Object.hasOwn(value, 'type');
}

function readSchemeType(value: unknown): unknown {
  return typeof value === 'object' && value !== null && hasOwnType(value)
    ? value.type
    : undefined;
}

function isSecurityScheme(
  value: unknown,
): value is OpenAPIV3.SecuritySchemeObject {
  const type = readSchemeType(value);
  return typeof type === 'string' && SECURITY_SCHEME_TYPES.includes(type);
}

/**
 * Serializes cookie parameters into a `Cookie` header value.
 *
 * `fetch` has no cookie option, so the header is the only place a cookie
 * parameter can go. The value comes from the model, so it is percent-encoded
 * for the same reason a path parameter is.
 */
function serializeCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('; ');
}

/**
 * Tool that executes a single HTTP operation derived from an OpenAPI
 * specification.
 *
 * By default (`allowPrivateNetworkAccess: false`), outbound requests validate
 * the target URL before preparing auth credentials or calling
 * `headerProvider` to block private, loopback, link-local, cloud metadata,
 * and internal hosts. All requests pass `redirect: 'error'` to `fetch` so
 * HTTP redirects fail instead of being followed.
 */
@experimental
export class RestApiTool extends BaseTool {
  private operationParser: OperationParser;

  private headerProvider?: (context: ReadonlyContext) => Record<string, string>;
  private defaultHeaders: Record<string, string> = {};
  private credentialKey?: string;
  private readonly allowPrivateNetworkAccess: boolean;

  constructor(
    name: string,
    description: string,
    private readonly endpoint: OperationEndpoint,
    private readonly operation: OpenAPIV3.OperationObject,
    private authScheme?: OpenAPIV3.SecuritySchemeObject,
    private authCredential?: AuthCredential,
    options: {
      preservePropertyNames?: boolean;
      headerProvider?: (context: ReadonlyContext) => Record<string, string>;
      credentialKey?: string;
      operationParser?: OperationParser;
      /**
       * Whether to allow requests to loopback, private, link-local (including
       * cloud metadata), and `*.internal` / `*.local` endpoints. Defaults to
       * `false` to reduce SSRF risk; only set to `true` for trusted internal or
       * local APIs. HTTP redirects are not followed regardless of this setting.
       */
      allowPrivateNetworkAccess?: boolean;
      /**
       * @deprecated Emits a whole-body parameter for unconstrained object schemas.
       * Will be removed in a future release.
       */
      unconstrainedObjectBodyAsParameter?: boolean;
    } = {},
  ) {
    super({name: name.slice(0, MAX_TOOL_NAME_LENGTH), description});
    this.authScheme = authScheme;
    this.authCredential = authCredential;
    this.headerProvider = options.headerProvider;
    this.credentialKey = options.credentialKey;
    this.allowPrivateNetworkAccess = options.allowPrivateNetworkAccess ?? false;
    this.operationParser =
      options.operationParser ?? new OperationParser(operation, options);
  }

  @experimental
  public configureAuthScheme(authScheme: OpenAPIV3.SecuritySchemeObject) {
    this.authScheme = authScheme;
  }

  /**
   * Returns the OpenAPI security scheme currently configured on this tool, if
   * any.
   */
  @experimental
  public getAuthScheme(): OpenAPIV3.SecuritySchemeObject | undefined {
    return this.authScheme;
  }

  @experimental
  public configureAuthCredential(authCredential: AuthCredential) {
    this.authCredential = authCredential;
  }

  @experimental
  public configureCredentialKey(credentialKey: string) {
    this.credentialKey = credentialKey;
  }

  /**
   * Sets default HTTP headers merged into every request without overwriting
   * headers already set by the operation, request body, credentials, or
   * dynamic header provider.
   *
   * @throws {InputValidationError} If any header name or value is invalid.
   */
  @experimental
  public setDefaultHeaders(headers: Record<string, string>): void {
    this.defaultHeaders = mergeHeadersCaseInsensitive(headers);
  }

  @experimental
  override _getDeclaration(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parameters: openApiSchemaToGeminiSchema(
        this.operationParser.getJsonSchema(),
      ),
    };
  }

  /**
   * Validates the target URL (unless `allowPrivateNetworkAccess` is `true`),
   * prepares auth and headers, and executes the HTTP request with
   * `redirect: 'error'`.
   *
   * Blocked outbound URLs return a non-retryable `{error}` object; HTTP
   * redirects reject as `fetch` errors.
   */
  @experimental
  override async runAsync(request: RunAsyncToolRequest): Promise<unknown> {
    const context = request.toolContext as Context;
    const args = request.args;

    // Prepare request URL and parameters before auth so blocked targets never
    // trigger OAuth consent or dynamic header providers.
    const method = this.endpoint.method.toUpperCase();
    const parameters = this.operationParser.getParameters();
    const apiArgs = applyRequiredParameterDefaults(parameters, args);
    const {
      url: initialUrl,
      headers,
      body: parsedBody,
      bodyData,
      cookies,
    } = prepareRequestParams(this.endpoint, parameters, apiArgs, this.name);

    let validatedInitialUrl = initialUrl;
    if (!this.allowPrivateNetworkAccess) {
      try {
        const parsedUrl = await assertSafeOutboundUrl(initialUrl, {
          allowUnresolvedInBrowser: true,
        });
        validatedInitialUrl = parsedUrl.href;
      } catch (error: unknown) {
        if (isInputValidationError(error)) {
          return {
            error:
              `Tool ${this.name} execution failed. Outbound URL failed safety ` +
              'validation. Do not retry this request.',
          };
        }
        throw error;
      }
    }

    const authHandler = ToolAuthHandler.fromToolContext(
      context,
      this.authScheme,
      this.authCredential,
      {credentialKey: this.credentialKey},
    );

    const authResult = await authHandler.prepareAuthCredentials();
    if (authResult.state === 'pending') {
      return {
        pending: true,
        message: 'Needs your authorization to access your data.',
      };
    }

    const credential = authResult.authCredential;

    // Handle body
    const body = prepareRequestBody(
      this.operation.requestBody,
      parsedBody,
      bodyData,
      headers,
    );

    // Prefer the scheme on the result: it is the copy the handler prepared the
    // credential against, so the two cannot disagree if this tool's own field
    // was mutated in between. A result with no scheme means the tool has none.
    const url = applyCredential(
      validatedInitialUrl,
      headers,
      credential,
      authResult.authScheme ?? this.authScheme,
    );

    const hasCookieHeader = Object.keys(headers).some(
      (header) => header.toLowerCase() === 'cookie',
    );
    if (Object.keys(cookies).length > 0 && !hasCookieHeader) {
      setHeaderCaseInsensitive(
        headers,
        'Cookie',
        serializeCookieHeader(cookies),
      );
    }

    const skipHeaderNames =
      body instanceof FormData || body instanceof URLSearchParams
        ? ['content-type']
        : undefined;
    mergeDefaultHeaders(headers, this.defaultHeaders, {skipHeaderNames});

    // Apply dynamic headers from provider
    if (this.headerProvider) {
      const providerHeaders = this.headerProvider(context);
      for (const [key, value] of Object.entries(providerHeaders ?? {})) {
        setHeaderCaseInsensitive(headers, key, value);
      }
    }

    // Transport and redirect failures from `fetch` (refused connection, TLS,
    // network, connect-time DNS errors when pre-flight lookup is skipped, and
    // HTTP redirects under `redirect: 'error'`) propagate to the caller rather
    // than returning `{error: ...}`.
    const response = await globalThis.fetch(url, {
      method,
      headers,
      // eslint-disable-next-line no-undef
      body: body as BodyInit,
      redirect: 'error',
    });

    // `raise_for_status()` -> the HTTPError branch (`rest_api_tool.py:471`).
    //
    // `status >= 400`, not `!response.ok`. `raise_for_status()` raises only for
    // 400-599, while `response.ok` is false for any non-2xx -- so an
    // unfollowed 3xx (a 304, which neither `requests` nor `fetch` follows)
    // takes the error branch here and falls through to `.json()` there,
    // yielding `{"text": ""}` on the empty body.
    if (response.status >= 400) {
      const errorDetails = await response.text();
      return {
        error:
          `Tool ${this.name} execution failed. Analyze this execution error ` +
          `and your inputs. Retry with adjustments if applicable. But make ` +
          `sure don't retry more than 3 times. Execution Error: Status Code: ` +
          `${response.status}, ${errorDetails}`,
      };
    }

    // `return response.json()` with a `ValueError` fallback to
    // `{"text": response.text}` (`rest_api_tool.py:472, 481`). Decode first and
    // fall back on failure rather than testing `content-type`: a malformed body
    // served as `application/json` is exactly the case the reference's
    // `ValueError` branch is for, and a content-type test would instead throw.
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return {text};
    }
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return BaseTool.detectTruthyErrorField(response, 'HTTP_ERROR');
  }
}

export interface PreparedParams {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  bodyData: Record<string, unknown>;
  cookies: Record<string, string>;
}

/**
 * Percent-encodes a model-supplied value for substitution into a single URL
 * path segment.
 *
 * Path parameter values come from the LLM and are therefore untrusted. Left
 * raw, a `/`, `?` or `#` lets the value escape the segment, and the endpoint,
 * declared by the OpenAPI spec. Values that are exactly `.` or `..` are
 * rejected rather than encoded, because URL normalization resolves a
 * percent-encoded dot-segment (`%2E%2E`) exactly like a literal one.
 *
 * @throws {Error} If the value is a relative path segment.
 */
function encodePathParamValue(name: string, value: string): string {
  if (value === '.' || value === '..') {
    throw new Error(
      `Invalid value for path parameter '${name}': relative path segments ` +
        `('.' and '..') are not allowed.`,
    );
  }
  return encodeURIComponent(value);
}

/**
 * Serializes a path, header, or cookie parameter value using OpenAPI's default
 * `simple` style, matching `adk-python`'s `_to_param_string`.
 *
 * Arrays and plain objects are comma-joined while omitting `null` and
 * `undefined` entries.
 */
function toParamString(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined && item !== null)
      .map(toParamString)
      .join(',');
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k},${toParamString(v)}`)
      .join(',');
  }
  return String(value);
}

/**
 * Serializes one element of a query parameter value.
 *
 * Plain objects have no string form, so they are JSON-encoded rather than
 * rendered as `[object Object]`.
 */
function serializeQueryValue(value: unknown): string {
  return typeof value === 'object' && value !== null
    ? JSON.stringify(value)
    : String(value);
}

/**
 * Appends a model-supplied value to `target`, a `URLSearchParams` or a
 * `FormData`.
 *
 * OpenAPI query parameters and form fields default to `style: form` and
 * `explode: true`, so an array is sent as one `name=value` pair per element
 * (`id=1&id=2&id=3`), the same as adk-python, which hands the list to httpx.
 * `null` and `undefined` elements are skipped and an empty array sends
 * nothing.
 */
function appendParamValue(
  target: Pick<URLSearchParams, 'append'>,
  name: string,
  value: unknown,
): void {
  if (!Array.isArray(value)) {
    target.append(name, serializeQueryValue(value));
    return;
  }
  for (const item of value) {
    if (item !== undefined && item !== null) {
      target.append(name, serializeQueryValue(item));
    }
  }
}

/** Separators for a non-exploded array, by OpenAPI query `style`. */
const QUERY_ARRAY_SEPARATORS: Readonly<Record<string, string>> = {
  spaceDelimited: ' ',
  pipeDelimited: '|',
};

/**
 * Applies a query parameter's OpenAPI `style` and `explode` to its value,
 * matching `adk-python`'s `_serialize_query_param`.
 *
 * The default for a query parameter is `style: form` with `explode: true`:
 * an array repeats the key and an object becomes one pair per property. A
 * non-exploded array is joined with the separator of its style, a
 * `deepObject` becomes `name[key]=value` pairs, and a non-exploded object
 * becomes `name=key,value,...`. `null` and `undefined` entries are dropped,
 * and an empty array or object sends nothing.
 *
 * When an exploded object declares `properties` without
 * `additionalProperties`, undeclared keys are dropped so a tool call cannot
 * add arbitrary top-level query parameters.
 *
 * @returns The query entries to send, as `[name, value]` pairs.
 */
function serializeQueryParam(
  param: ApiParameter,
  value: unknown,
): Array<[string, unknown]> {
  const name = param.originalName;
  const style = param.style || 'form';
  const explode = param.explode ?? style === 'form';

  if (Array.isArray(value)) {
    const items = value.filter((item) => item !== undefined && item !== null);
    if (items.length === 0) {
      return [];
    }
    if (explode) {
      return [[name, items]];
    }
    const separator = Object.hasOwn(QUERY_ARRAY_SEPARATORS, style)
      ? QUERY_ARRAY_SEPARATORS[style]
      : ',';
    return [[name, items.map(toParamString).join(separator)]];
  }

  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).filter(
      ([, item]) => item !== undefined && item !== null,
    );
    if (entries.length === 0) {
      return [];
    }
    if (style === 'deepObject') {
      return entries.map(([key, item]) => [`${name}[${key}]`, item]);
    }
    if (explode) {
      const {properties, additionalProperties} = param.paramSchema;
      if (
        typeof properties === 'object' &&
        properties !== null &&
        !additionalProperties
      ) {
        return entries.filter(([key]) => Object.hasOwn(properties, key));
      }
      return entries;
    }
    return [[name, toParamString(Object.fromEntries(entries))]];
  }

  return [[name, value]];
}

/**
 * Defines an own enumerable property on `target` without invoking inherited
 * setters such as `Object.prototype.__proto__`.
 */
function setOwnProperty<T>(
  target: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Returns a copy of `args` in which each required parameter that is omitted
 * or `undefined` holds a clone of its non-null schema default.
 */
export function applyRequiredParameterDefaults(
  parameters: readonly ApiParameter[],
  args: Record<string, unknown>,
): Record<string, unknown> {
  const resolvedArgs = {...args};
  for (const param of parameters) {
    if (
      !param.required ||
      (Object.hasOwn(resolvedArgs, param.name) &&
        resolvedArgs[param.name] !== undefined)
    ) {
      continue;
    }
    const defaultVal = param.paramSchema?.default;
    if (defaultVal !== undefined && defaultVal !== null) {
      setOwnProperty(resolvedArgs, param.name, structuredClone(defaultVal));
    }
  }
  return resolvedArgs;
}

/**
 * Builds the URL, headers, body, and cookies for a REST API call.
 *
 * When `toolName` is supplied, a default `User-Agent` header
 * (`google-adk/<version> (tool: <toolName>)`, or `google-adk/<version>` if
 * `toolName` has no valid header characters after sanitization) is initialized
 * before applying header parameters so explicit OpenAPI `User-Agent` headers
 * override it.
 *
 * @throws {InputValidationError} If a header parameter name or value contains
 *   invalid characters.
 */
export function prepareRequestParams(
  endpoint: OperationEndpoint,
  parameters: ApiParameter[],
  args: Record<string, unknown>,
  toolName?: string,
): PreparedParams {
  const headers: Record<string, string> = {};
  if (toolName !== undefined) {
    const sanitizedToolName = sanitizeHeaderValue(toolName).trim();
    const userAgent = sanitizedToolName
      ? `google-adk/${version} (tool: ${sanitizedToolName})`
      : `google-adk/${version}`;
    setHeaderCaseInsensitive(headers, 'User-Agent', userAgent);
  }
  const queryParams = new URLSearchParams();
  const cookies: Record<string, string> = {};
  let body: unknown = undefined;

  const paramsMap = new Map(parameters.map((p) => [p.name, p]));
  const queryNames = new Set(
    parameters
      .filter((p) => p.paramLocation === 'query')
      .map((p) => p.originalName),
  );
  const pathParams: Record<string, string> = {};
  const bodyData: Record<string, unknown> = {};

  for (const [argName, argValue] of Object.entries(args)) {
    const param = paramsMap.get(argName);
    if (!param) continue;

    const originalName = param.originalName;
    const location = param.paramLocation;

    if (location === 'path') {
      if (argValue !== undefined && argValue !== null) {
        setOwnProperty(
          pathParams,
          originalName,
          encodePathParamValue(originalName, toParamString(argValue)),
        );
      }
    } else if (location === 'query') {
      // An unset query parameter is not sent. `0` and `false` are sent, unlike
      // the reference implementation, which drops every falsy value and so
      // loses `?count=0` and `?flag=false`.
      if (argValue !== undefined && argValue !== null && argValue !== '') {
        for (const [key, item] of serializeQueryParam(param, argValue)) {
          // A property spread from an exploded object must not shadow another
          // declared query parameter.
          if (key === originalName || !queryNames.has(key)) {
            appendParamValue(queryParams, key, item);
          }
        }
      }
    } else if (location === 'header') {
      if (argValue !== undefined && argValue !== null) {
        setHeaderCaseInsensitive(
          headers,
          originalName,
          toParamString(argValue),
        );
      }
    } else if (location === 'cookie') {
      if (argValue !== undefined && argValue !== null) {
        setOwnProperty(cookies, originalName, toParamString(argValue));
      }
    } else if (location === 'body') {
      if (
        originalName === 'body' ||
        originalName === 'array' ||
        originalName === ''
      ) {
        body = argValue;
      } else {
        setOwnProperty(bodyData, originalName, argValue);
      }
    }
  }

  // Placeholders are resolved against the path only, so a path parameter can
  // never reach the host. `hasOwn`, because a spec may name a path parameter
  // `constructor`, which a bare lookup would resolve off Object.prototype.
  const resolvedPath = endpoint.path.replace(
    /\{([^{}]+)\}/g,
    (placeholder, name: string) =>
      Object.hasOwn(pathParams, name) ? pathParams[name] : placeholder,
  );
  // A base URL ending in `/` would otherwise meet a path starting with `/` and
  // produce a double slash.
  const baseUrl = endpoint.baseUrl.endsWith('/')
    ? endpoint.baseUrl.slice(0, -1)
    : endpoint.baseUrl;
  let url = `${baseUrl}${resolvedPath}`;

  // Extract query parameters from path if any
  const urlParts = url.split('?');
  if (urlParts.length > 1) {
    const pathQueryParams = new URLSearchParams(urlParts[1]);
    for (const [key, value] of pathQueryParams.entries()) {
      queryParams.append(key, value);
    }
    url = urlParts[0];
  }

  // Append query parameters
  const queryString = queryParams.toString();
  if (queryString) {
    url += `?${queryString}`;
  }

  return {url, headers, body, bodyData, cookies};
}

/**
 * Whether `value` can go on the wire as an `application/octet-stream` body
 * without conversion. `fetch` accepts each of these as a `BodyInit`.
 */
function isRawBody(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Blob
  );
}

function isFormFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Appends each field of a form request body to `target`. An array becomes one
 * entry per element and an object is JSON-encoded, as for query parameters. A
 * `null` or `undefined` field is omitted.
 */
function appendFormFields(
  target: Pick<URLSearchParams, 'append'>,
  fields: Record<string, unknown>,
): void {
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) {
      appendParamValue(target, name, value);
    }
  }
}

function isRequestBodyObject(
  requestBody: OpenAPIV3.RequestBodyObject | OpenAPIV3.ReferenceObject,
): requestBody is OpenAPIV3.RequestBodyObject {
  return (
    typeof requestBody === 'object' &&
    requestBody !== null &&
    !Array.isArray(requestBody) &&
    Object.hasOwn(requestBody, 'content')
  );
}

export function prepareRequestBody(
  requestBody:
    OpenAPIV3.RequestBodyObject | OpenAPIV3.ReferenceObject | undefined,
  body: unknown,
  bodyData: Record<string, unknown>,
  headers: Record<string, string>,
): unknown {
  const finalData =
    body !== undefined
      ? body
      : Object.keys(bodyData).length > 0
        ? bodyData
        : undefined;

  if (requestBody && isRequestBodyObject(requestBody)) {
    const content = requestBody.content;
    // Process only the first mime type
    const mimeType = Object.keys(content)[0];
    if (mimeType && finalData !== undefined) {
      if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
        setHeaderCaseInsensitive(headers, 'Content-Type', mimeType);
        return typeof finalData === 'string'
          ? finalData
          : JSON.stringify(finalData);
      } else if (mimeType === 'application/x-www-form-urlencoded') {
        if (isFormFields(finalData)) {
          const formParams = new URLSearchParams();
          appendFormFields(formParams, finalData);
          return formParams;
        }
        return new URLSearchParams(finalData as Record<string, string>);
      } else if (mimeType === 'multipart/form-data') {
        const formData = new FormData();
        if (typeof finalData === 'object' && finalData !== null) {
          appendFormFields(formData, finalData as Record<string, unknown>);
        }
        return formData;
      } else if (mimeType === 'application/octet-stream') {
        setHeaderCaseInsensitive(headers, 'Content-Type', mimeType);
        return isRawBody(finalData) ? finalData : String(finalData);
      } else if (mimeType === 'text/plain') {
        setHeaderCaseInsensitive(headers, 'Content-Type', mimeType);
        return String(finalData);
      }
    }
  } else if (finalData !== undefined) {
    // Fallback to JSON if no requestBody content specified but data exists
    setHeaderCaseInsensitive(headers, 'Content-Type', 'application/json');
    return typeof finalData === 'string'
      ? finalData
      : JSON.stringify(finalData);
  }
  return undefined;
}

/**
 * Builds a `RestApiTool` from a parsed operation.
 *
 * @param parsed The operation, with the parameters already parsed when the
 *   caller has them.
 * @param options Options forwarded to the tool and to its operation parser.
 * @returns The tool for that operation.
 */
export function createRestApiTool(
  parsed: ParsedOperationInput,
  options: {
    preservePropertyNames?: boolean;
    headerProvider?: (context: ReadonlyContext) => Record<string, string>;
    credentialKey?: string;
    /**
     * Whether to allow requests to loopback, private, link-local (including
     * cloud metadata), and `*.internal` / `*.local` endpoints. Defaults to
     * `false` to reduce SSRF risk; only set to `true` for trusted internal or
     * local APIs. HTTP redirects are not followed regardless of this setting.
     */
    allowPrivateNetworkAccess?: boolean;
    /**
     * @deprecated Emits a whole-body parameter for unconstrained object schemas.
     * Will be removed in a future release.
     */
    unconstrainedObjectBodyAsParameter?: boolean;
  } = {},
): RestApiTool {
  const operationParser = parsed.parameters
    ? OperationParser.load(
        parsed.operation,
        parsed.parameters,
        parsed.returnValue,
      )
    : new OperationParser(parsed.operation, options);

  return new RestApiTool(
    parsed.name ?? operationParser.getFunctionName(),
    parsed.description ?? operationParser.getDescription(),
    parsed.endpoint,
    parsed.operation,
    parsed.authScheme,
    parsed.authCredential,
    {...options, operationParser},
  );
}

/**
 * Builds a `RestApiTool` from the JSON string form of a parsed operation.
 *
 * This is the only entry point that accepts undecoded input, so it is where
 * the auth scheme is checked. A scheme reaching `createRestApiTool` as an
 * object is already constrained by its type.
 *
 * @param parsedOperationJson A serialized {@link ParsedOperationInput}.
 * @param options Options forwarded to {@link createRestApiTool}.
 * @returns The tool for that operation.
 * @throws {Error} If the auth scheme does not declare a known `type`.
 */
export function createRestApiToolFromJson(
  parsedOperationJson: string,
  options: {
    /**
     * Whether to allow requests to loopback, private, link-local (including
     * cloud metadata), and `*.internal` / `*.local` endpoints. Defaults to
     * `false` to reduce SSRF risk; only set to `true` for trusted internal or
     * local APIs. HTTP redirects are not followed regardless of this setting.
     */
    allowPrivateNetworkAccess?: boolean;
  } = {},
): RestApiTool {
  const parsed = JSON.parse(parsedOperationJson) as ParsedOperationInput;
  if (parsed.authScheme && !isSecurityScheme(parsed.authScheme)) {
    throw new Error(
      `Unsupported security scheme type: ${JSON.stringify(readSchemeType(parsed.authScheme))}. ` +
        `Expected one of: ${SECURITY_SCHEME_TYPES.join(', ')}.`,
    );
  }
  return createRestApiTool(parsed, options);
}
