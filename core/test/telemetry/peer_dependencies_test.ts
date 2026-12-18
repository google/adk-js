/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, {optional?: boolean}>;
}

function readManifest(packageDir: string): PackageManifest {
  return JSON.parse(
    readFileSync(join(REPO_ROOT, packageDir, 'package.json'), 'utf8'),
  );
}

describe('OpenTelemetry peerDependencies manifests', () => {
  it.each([
    {packageDir: 'core', pkgName: '@opentelemetry/api'},
    {packageDir: 'core', pkgName: '@opentelemetry/api-logs'},
    {packageDir: 'integrations', pkgName: '@opentelemetry/api'},
  ])(
    'declares $pkgName as a non-optional peerDependency in $packageDir/package.json',
    ({packageDir, pkgName}) => {
      const pkg = readManifest(packageDir);

      expect(pkg.peerDependencies).toHaveProperty(pkgName);
      expect(pkg.devDependencies).toHaveProperty(pkgName);
      expect(pkg.dependencies).not.toHaveProperty(pkgName);
      expect(pkg.peerDependenciesMeta ?? {}).not.toHaveProperty(pkgName);
    },
  );
});
