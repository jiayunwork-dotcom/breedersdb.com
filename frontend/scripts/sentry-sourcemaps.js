#!/usr/bin/env node
/**
 * Upload the production source maps to Sentry while keeping the public PWA
 * output (`dist/pwa`) free of source maps.
 *
 * The build already produced hidden maps next to the bundles when
 * `BDB_SENTRY_SOURCE_MAPS=1` (set by the `build:sentry` npm script).
 *
 * To keep the served site byte-for-byte the public build and to satisfy the
 * offline/public-directory constraints, `sentry-cli sourcemaps inject` and
 * `upload` run against a throwaway staging copy. The injected debug ids and
 * any rewritten artifacts therefore only reach Sentry; afterwards the
 * standalone `*.map` files are removed from `dist/pwa` and the result is
 * verified.
 *
 * Upload configuration (org/project defaults below, `SENTRY_URL`,
 * `SENTRY_AUTH_TOKEN`, `.sentryclirc`, ...) is inherited from the environment
 * exactly as with the previous inline `sentry-cli` commands.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertPublicArtifactsClean,
  removeSourceMaps,
} from './pwa-sourcemaps.js';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(appDir, 'dist');
const publicDir = join(distDir, 'pwa');
const stagingDir = join(distDir, '.sentry-sourcemaps');

const org = process.env.SENTRY_ORG?.trim() || 'bolligertech';
const project = process.env.SENTRY_PROJECT?.trim() || 'breedersdb';
const sentryCli = join(
  appDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'sentry-cli.cmd' : 'sentry-cli',
);

function runSentryCli(args, step) {
  const result = spawnSync(sentryCli, args, {
    cwd: appDir,
    env: process.env,
    stdio: 'inherit',
  });

  if (result.error) {
    throw new Error(
      `Failed to launch sentry-cli for "${step}": ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `sentry-cli sourcemaps ${step} failed with exit code ${result.status ?? result.signal}`,
    );
  }
}

function main() {
  if (!existsSync(join(publicDir, 'index.html'))) {
    console.error(
      `[sentry-sourcemaps] ${join(publicDir, 'index.html')} is missing. Run "yarn build:sentry" so the PWA build runs first.`,
    );
    process.exitCode = 1;
    return;
  }

  if (!existsSync(sentryCli)) {
    console.error(
      `[sentry-sourcemaps] sentry-cli binary not found at ${sentryCli}. Install dependencies with "yarn install".`,
    );
    process.exitCode = 1;
    return;
  }

  // Fresh staging copy of the complete public build (maps included).
  rmSync(stagingDir, { recursive: true, force: true });
  cpSync(publicDir, stagingDir, { recursive: true });

  try {
    console.log(
      '[sentry-sourcemaps] Injecting debug ids into the staging copy...',
    );
    runSentryCli(
      ['sourcemaps', 'inject', '--org', org, '--project', project, stagingDir],
      'inject',
    );

    console.log('[sentry-sourcemaps] Uploading source maps to Sentry...');
    runSentryCli(
      ['sourcemaps', 'upload', '--org', org, '--project', project, stagingDir],
      'upload',
    );
  } finally {
    // Never leave the staging tree (or its maps) inside dist.
    rmSync(stagingDir, { recursive: true, force: true });
  }

  // The diagnostic maps have been handed to Sentry; remove them from the
  // public deliverable and verify that no map material remains.
  const removedMaps = removeSourceMaps(publicDir);
  assertPublicArtifactsClean(publicDir);

  console.log(
    `[sentry-sourcemaps] Done. Uploaded maps for ${org}/${project}; removed ${removedMaps.length} source map file(s) from dist/pwa.`,
  );
}

try {
  main();
} catch (error) {
  console.error(
    `[sentry-sourcemaps] ${error instanceof Error ? error.message : error}`,
  );
  process.exit(1);
}
