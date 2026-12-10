/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AGENT_CARD_PATH, type AuthenticatedCaller} from '@google/adk';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

/**
 * `WWW-Authenticate` header value returned on `401 Unauthorized` responses
 * from the ADK API server.
 */
export const WWW_AUTHENTICATE_BEARER_HEADER = 'Bearer realm="adk-api-server"';

const A2A_PATH_PREFIX = '/a2a/';
const A2A_PATH_PREFIX_RE = /^\/a2a(?:\/|$)/i;
const DEV_UI_PATH_PREFIX_RE = /^\/dev-ui(?:\/|$)/i;
const AGENT_CARD_SUFFIX = `/${AGENT_CARD_PATH.toLowerCase()}`;

/**
 * Sends a `401 Unauthorized` response with the `WWW-Authenticate` bearer
 * challenge and a generic JSON error payload.
 */
export function sendUnauthorized(res: Response): void {
  res
    .status(401)
    .setHeader('WWW-Authenticate', WWW_AUTHENTICATE_BEARER_HEADER)
    .json({error: 'Unauthorized'});
}

/**
 * Sends a `403 Forbidden` response with a generic JSON error payload.
 */
export function sendForbidden(res: Response): void {
  res.status(403).json({error: 'Forbidden'});
}

/**
 * Validates that an authenticator return value is a well-formed
 * {@link AuthenticatedCaller} with a non-blank `userId`.
 */
export function isValidAuthenticatedCaller(
  caller: unknown,
): caller is AuthenticatedCaller {
  if (typeof caller !== 'object' || caller === null || Array.isArray(caller)) {
    return false;
  }
  return (
    'authenticated' in caller &&
    caller.authenticated === true &&
    'kind' in caller &&
    (caller.kind === 'user' || caller.kind === 'service') &&
    'userId' in caller &&
    typeof caller.userId === 'string' &&
    caller.userId.trim().length > 0
  );
}

/**
 * Returns `true` when `reqPath` targets the `/a2a` mount prefix
 * (case-insensitively).
 */
export function isA2aRequestPath(reqPath: string): boolean {
  return A2A_PATH_PREFIX_RE.test(reqPath);
}

function hasUnsafePathTraversalSegment(reqPath: string): boolean {
  if (reqPath.includes('\\')) {
    return true;
  }
  for (const segment of reqPath.split('/')) {
    if (segment === '..') {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` when `req` is a public A2A agent-card discovery request
 * (`GET /a2a/:appName/.well-known/agent-card.json`) while A2A is enabled.
 *
 * Rejects non-`GET` methods, traversal or empty segments, and trailing
 * `rest`/`jsonrpc` transport segments so RPC paths cannot piggyback on the
 * card exemption.
 */
export function isPublicA2aAgentCardRequest(
  req: Pick<Request, 'method' | 'path'>,
  a2aEnabled: boolean,
): boolean {
  if (!a2aEnabled || req.method !== 'GET') {
    return false;
  }
  const lowerPath = req.path.toLowerCase();
  if (!lowerPath.startsWith(A2A_PATH_PREFIX)) {
    return false;
  }

  let suffixStart = -1;
  if (lowerPath.endsWith(AGENT_CARD_SUFFIX)) {
    suffixStart = lowerPath.length - AGENT_CARD_SUFFIX.length;
  } else if (lowerPath.endsWith(`${AGENT_CARD_SUFFIX}/`)) {
    suffixStart = lowerPath.length - AGENT_CARD_SUFFIX.length - 1;
  }
  if (suffixStart <= A2A_PATH_PREFIX.length) {
    return false;
  }

  const appSegmentPortion = lowerPath.slice(
    A2A_PATH_PREFIX.length,
    suffixStart,
  );
  if (appSegmentPortion.includes('\\')) {
    return false;
  }

  const segments = appSegmentPortion.split('/');
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return false;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    const lowerDecoded = decoded.toLowerCase();
    if (
      decoded.length === 0 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      (index > 0 && (lowerDecoded === 'rest' || lowerDecoded === 'jsonrpc'))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Options controlling which public route exemptions apply to incoming requests.
 */
export interface PublicServerRouteOptions {
  readonly serveDebugUI: boolean;
  readonly a2a: boolean;
}

/**
 * Returns `true` when `req` targets an intentionally public route that bypasses
 * request authentication.
 */
export function isPublicServerRoute(
  req: Pick<Request, 'method' | 'path'>,
  options: PublicServerRouteOptions,
): boolean {
  // Trailing-slash trimming is intentionally limited to `/health`; `/` and
  // `/dev-ui` traversal checks evaluate the raw `req.path`.
  const normalizedHealthPath =
    req.path.length > 1 && req.path.endsWith('/')
      ? req.path.slice(0, -1)
      : req.path;

  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    normalizedHealthPath.toLowerCase() === '/health'
  ) {
    return true;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/') {
    return true;
  }

  if (
    options.serveDebugUI &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    DEV_UI_PATH_PREFIX_RE.test(req.path) &&
    !hasUnsafePathTraversalSegment(req.path)
  ) {
    return true;
  }

  return isPublicA2aAgentCardRequest(req, options.a2a);
}

/**
 * Express middleware that restricts a route to service/operator callers when
 * request authentication is active.
 */
export function createServiceOnlyMiddleware(
  getCaller: (req: Request) => AuthenticatedCaller | undefined,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const caller = getCaller(req);
    if (caller !== undefined && caller.kind !== 'service') {
      sendForbidden(res);
      return;
    }
    next();
  };
}
