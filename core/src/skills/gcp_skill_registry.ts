/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/vertexai';
import {InputValidationError} from '../errors/input_validation_error.js';
import {describeValueType, formatError} from '../utils/error_utils.js';
import {experimental} from '../utils/experimental.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
} from '../utils/resource_name_validation.js';
import {loadSkillFromZipBuffer} from './loader.js';
import {Frontmatter, Skill} from './skill.js';
import {SkillRegistry} from './skill_registry.js';

const MAX_SKILL_NAME_LENGTH = 128;
const MAX_SKILL_NAME_ERROR_PREVIEW_LENGTH = 64;
const UNSAFE_ERROR_CHAR_PATTERN = /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu;

function escapeCodePointForJson(ch: string): string {
  let out = '';
  for (let i = 0; i < ch.length; i++) {
    out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
  }
  return out;
}

function safeDescribeValueType(value: unknown): string {
  try {
    return describeValueType(value);
  } catch {
    return 'object';
  }
}

/**
 * Formats an untrusted skill name candidate into a truncated, JSON-escaped
 * preview safe for error messages without throwing on symbols, BigInt,
 * circular objects, or null-prototype objects.
 */
function formatSkillNameForError(value: unknown): string {
  const raw =
    typeof value === 'string' ? value : `<${safeDescribeValueType(value)}>`;
  const truncated =
    raw.length > MAX_SKILL_NAME_ERROR_PREVIEW_LENGTH
      ? `${raw.slice(0, MAX_SKILL_NAME_ERROR_PREVIEW_LENGTH)}...`
      : raw;
  return JSON.stringify(truncated).replace(
    UNSAFE_ERROR_CHAR_PATTERN,
    escapeCodePointForJson,
  );
}

export interface GCPSkillRegistryOptions {
  projectId?: string;
  location?: string;
  client?: Client;
}

/**
 * GCP implementation of SkillRegistry using GCP Skill Registry API.
 */
@experimental
export class GCPSkillRegistry implements SkillRegistry {
  private readonly projectId?: string;
  private readonly location?: string;
  private readonly client: Client;

  constructor(options: GCPSkillRegistryOptions = {}) {
    if (options.projectId !== undefined) {
      this.projectId = assertSafeGcpProjectId(options.projectId, 'projectId');
    } else if (process.env.GOOGLE_CLOUD_PROJECT) {
      this.projectId = assertSafeGcpProjectId(
        process.env.GOOGLE_CLOUD_PROJECT,
        'projectId',
      );
    }
    if (options.location !== undefined) {
      this.location = assertSafeGcpLocation(options.location, 'location');
    } else if (process.env.GOOGLE_CLOUD_LOCATION) {
      this.location = assertSafeGcpLocation(
        process.env.GOOGLE_CLOUD_LOCATION,
        'location',
      );
    }
    this.client =
      options.client ||
      new Client({
        project: this.projectId,
        location: this.location,
      });
  }

  async getSkill(name: string): Promise<Skill> {
    let validatedName: string;
    try {
      validatedName = assertSafeGcpResourceId(name, 'skillName', {
        allowDot: true,
        maxLength: MAX_SKILL_NAME_LENGTH,
      });
    } catch (err: unknown) {
      throw new InputValidationError(
        `Invalid skill name ${formatSkillNameForError(name)}: ${formatError(err)}`,
        {cause: err},
      );
    }

    const apiClient = (this.client as unknown as {apiClient: unknown})
      .apiClient as {
      request(req: {
        path: string;
        httpMethod: string;
        httpOptions?: {apiVersion?: string};
      }): Promise<{json(): Promise<Record<string, unknown>>}>;
    };

    const httpResponse = await apiClient.request({
      path: `skills/${encodeURIComponent(validatedName)}`,
      httpMethod: 'GET',
      httpOptions: {apiVersion: 'v1beta1'},
    });

    const response = await httpResponse.json();
    const zippedFilesystem =
      (response.zippedFilesystem as string | undefined) ||
      (response.zipped_filesystem as string | undefined);

    if (!zippedFilesystem) {
      throw new Error(
        `Skill '${validatedName}' does not contain zipped filesystem.`,
      );
    }

    const zipBuffer = Buffer.from(zippedFilesystem, 'base64');
    return loadSkillFromZipBuffer(zipBuffer);
  }

  async searchSkills(query: string): Promise<Frontmatter[]> {
    if (typeof query !== 'string') {
      throw new InputValidationError('query must be a string.');
    }

    const apiClient = (this.client as unknown as {apiClient: unknown})
      .apiClient as {
      request(req: {
        path: string;
        httpMethod: string;
        body?: string;
        httpOptions?: {apiVersion?: string};
      }): Promise<{json(): Promise<Record<string, unknown>>}>;
    };

    const trimmedQuery = query.trim();
    const isSearch = trimmedQuery.length > 0;
    const path = isSearch
      ? `skills:retrieve?query=${encodeURIComponent(trimmedQuery)}`
      : 'skills';

    const httpResponse = await apiClient.request({
      path,
      httpMethod: 'GET',
      httpOptions: {apiVersion: 'v1beta1'},
    });

    const response = await httpResponse.json();
    const skillsList = isSearch
      ? (response.retrievedSkills as
          Array<Record<string, unknown>> | undefined) ||
        (response.retrieved_skills as
          Array<Record<string, unknown>> | undefined)
      : (response.skills as Array<Record<string, unknown>> | undefined);

    const results: Frontmatter[] = [];
    if (skillsList && Array.isArray(skillsList)) {
      for (const s of skillsList) {
        const skillNameStr =
          (s.skillName as string | undefined) ||
          (s.skill_name as string | undefined) ||
          (s.name as string | undefined) ||
          '';
        const descriptionStr = (s.description as string | undefined) || '';

        const parts = skillNameStr.split('/');
        const name = skillNameStr ? parts[parts.length - 1] : '';
        results.push({
          name,
          description: descriptionStr,
        });
      }
    }
    return results;
  }
}
