/**
 * Source-map policy for the BreedersDB PWA production build.
 *
 * Source maps are diagnostic-only artifacts consumed by the Sentry
 * integration. They must never reach the public PWA output (`dist/pwa`):
 *
 * - no standalone `*.map` files in the served directory;
 * - no `sourceMappingURL` directives (or inline data-URI maps) in the
 *   shipped scripts and styles;
 * - no map URLs in the Workbox precache manifest (`sw.js`).
 *
 * A plain `yarn build` therefore emits no source maps at all. The
 * `yarn build:sentry` script opts in with `BDB_SENTRY_SOURCE_MAPS=1`, so
 * hidden maps are produced for `sentry-cli` to inject and upload; the
 * upload driver works on a staging copy and removes the maps from the
 * public tree afterwards.
 */

import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

/**
 * @typedef {Object} PrecacheEntry
 * @property {string} url
 * @property {string} [revision]
 */

/**
 * The Workbox `GenerateSWOptions` object Quasar hands to
 * `extendGenerateSWOptions`. Quasar assigns `swDest` only after the
 * callback returns, so the touched fields are accessed loosely.
 * @typedef {Record<string, any>} GenerateSWConfig
 */

export const SOURCE_MAP_SUFFIX = '.map';

/** Workbox glob ignore pattern that keeps every source map out of `sw.js`. */
export const PRECACHE_SOURCE_MAP_IGNORE = '**/*.map';

/**
 * Directives that point a shipped script/style at an external or inline
 * source map (`//# sourceMappingURL=...` and the legacy `//@` form).
 */
const SOURCE_MAPPING_DIRECTIVE_RE = /\/\/[#@]\s*sourceMappingURL\s*=/;

const SCANNED_ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
]);

/**
 * Normalize a path/URL token: drop query/hash and Windows separators.
 * @param {string} pathname
 * @returns {string}
 */
export function normalizeSourceMapPath(pathname) {
  return String(pathname).split('?')[0].split('#')[0].replaceAll('\\', '/');
}

/**
 * Whether a filesystem path or manifest URL denotes a source map.
 * @param {string} pathname
 * @returns {boolean}
 */
export function isSourceMapPath(pathname) {
  return normalizeSourceMapPath(pathname)
    .toLowerCase()
    .endsWith(SOURCE_MAP_SUFFIX);
}

/**
 * Resolve the Vite/Rollup `build.sourcemap` setting for the current build.
 *
 * @param {string | undefined} flag value of `BDB_SENTRY_SOURCE_MAPS`
 * @returns {false | 'hidden'} `'hidden'` only for the Sentry upload build,
 *   otherwise source maps are disabled entirely.
 */
export function resolveClientSourcemap(flag) {
  return flag === '1' || flag === 'true' ? 'hidden' : false;
}

/**
 * Keep only precache entries that are not source maps.
 * @param {PrecacheEntry[]} manifestEntries
 * @returns {PrecacheEntry[]}
 */
export function filterSourceMapEntries(manifestEntries) {
  return manifestEntries.filter((entry) => !isSourceMapPath(entry?.url ?? ''));
}

/**
 * Workbox `manifestTransform` that drops any source-map entry from the
 * precache manifest. Content-derived `revision` values of the remaining
 * entries are untouched, so unchanged URLs with changed bytes still get
 * a different revision from Workbox's file hash.
 * @returns {(manifestEntries: PrecacheEntry[]) => { manifest: PrecacheEntry[]; warnings: string[] }}
 */
export function excludeSourceMapsManifestTransform() {
  return (manifestEntries) => ({
    manifest: filterSourceMapEntries(manifestEntries),
    warnings: [],
  });
}

/**
 * Apply the BreedersDB source-map policy to the options Quasar hands to
 * `workbox-build.generateSW`.
 *
 * Mutates `cfg` in place (and returns it for convenience).
 *
 * @param {GenerateSWConfig} cfg
 * @returns {GenerateSWConfig}
 */
export function configurePwaGenerateSWOptions(cfg) {
  // Quasar enables Workbox's own SW source map whenever
  // `build.sourcemap` is truthy. That would write `sw.js.map` and append
  // `//# sourceMappingURL=sw.js.map` to the offline entry itself.
  cfg.sourcemap = false;

  cfg.globIgnores = Array.isArray(cfg.globIgnores) ? cfg.globIgnores : [];
  if (!cfg.globIgnores.includes(PRECACHE_SOURCE_MAP_IGNORE)) {
    cfg.globIgnores.push(PRECACHE_SOURCE_MAP_IGNORE);
  }
  // Preserve the project's existing API glob exclusion.
  if (!cfg.globIgnores.includes('/api/*')) {
    cfg.globIgnores.push('/api/*');
  }

  // Preserve the project's existing navigation fallback configuration.
  cfg.navigateFallbackDenylist = [/^\/api\//];
  cfg.skipWaiting = true;
  cfg.clientsClaim = true;

  cfg.manifestTransforms = Array.isArray(cfg.manifestTransforms)
    ? [...cfg.manifestTransforms, excludeSourceMapsManifestTransform()]
    : [excludeSourceMapsManifestTransform()];

  return cfg;
}

/**
 * Recursively list all files below `rootDir` (returns absolute paths).
 * @param {string} rootDir
 * @returns {string[]}
 */
export function listFilesRecursive(rootDir) {
  /** @type {string[]} */
  const files = [];

  /**
   * @param {string} directory
   */
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  };

  if (existsSync(rootDir)) {
    walk(rootDir);
  }

  return files;
}

/**
 * List all `*.map` files below `rootDir`, as POSIX-style relative paths.
 * @param {string} rootDir
 * @returns {string[]}
 */
export function listSourceMapFiles(rootDir) {
  return listFilesRecursive(rootDir)
    .filter((filePath) => isSourceMapPath(relative(rootDir, filePath)))
    .map((filePath) => normalizeSourceMapPath(relative(rootDir, filePath)))
    .sort();
}

/**
 * Delete every standalone source map from the public output directory.
 * Returns the POSIX-style relative paths that were removed.
 * @param {string} publicDir
 * @returns {string[]}
 */
export function removeSourceMaps(publicDir) {
  /** @type {string[]} */
  const removed = [];
  for (const relativePath of listSourceMapFiles(publicDir)) {
    unlinkSync(join(publicDir, relativePath));
    removed.push(relativePath);
  }
  return removed;
}

/**
 * A source-map directive hit.
 * @typedef {Object} SourceMappingReference
 * @property {number} line
 * @property {string} snippet
 */

/**
 * Find source-map directive lines in a script/style/HTML document.
 * @param {string} content
 * @returns {SourceMappingReference[]}
 */
export function findSourceMappingReferences(content) {
  /** @type {SourceMappingReference[]} */
  const hits = [];
  const lines = String(content).split('\n');
  lines.forEach((line, index) => {
    if (SOURCE_MAPPING_DIRECTIVE_RE.test(line)) {
      hits.push({ line: index + 1, snippet: line.trim().slice(0, 200) });
    }
  });
  return hits;
}

/**
 * A map reference found inside a public asset.
 * @typedef {SourceMappingReference & { file: string }} AssetMapReference
 */

/**
 * Assert that a served directory contains no standalone source maps and no
 * `sourceMappingURL` references in its public scripts/styles. Throws an
 * aggregated error otherwise. Returns the scan findings.
 * @param {string} publicDir
 * @returns {{ mapFiles: string[]; references: AssetMapReference[] }}
 */
export function assertPublicArtifactsClean(publicDir) {
  const mapFiles = listSourceMapFiles(publicDir);
  /** @type {AssetMapReference[]} */
  const references = [];

  for (const filePath of listFilesRecursive(publicDir)) {
    const extension = extname(filePath).toLowerCase();
    if (!SCANNED_ASSET_EXTENSIONS.has(extension)) {
      continue;
    }

    const content = readFileSync(filePath, 'utf8');
    for (const hit of findSourceMappingReferences(content)) {
      references.push({
        file: normalizeSourceMapPath(relative(publicDir, filePath)),
        line: hit.line,
        snippet: hit.snippet,
      });
    }
  }

  if (mapFiles.length > 0 || references.length > 0) {
    const details = [];
    if (mapFiles.length > 0) {
      details.push(`standalone source map files:\n  ${mapFiles.join('\n  ')}`);
    }
    if (references.length > 0) {
      details.push(
        `sourceMappingURL references:\n  ${references
          .map((ref) => `${ref.file}:${ref.line}`)
          .join('\n  ')}`,
      );
    }
    throw new Error(
      `Public PWA output "${publicDir}" still contains Sentry-only source map material:\n${details.join('\n')}`,
    );
  }

  return { mapFiles, references };
}
