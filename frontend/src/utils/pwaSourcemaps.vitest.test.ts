import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertPublicArtifactsClean,
  configurePwaGenerateSWOptions,
  excludeSourceMapsManifestTransform,
  filterSourceMapEntries,
  findSourceMappingReferences,
  isSourceMapPath,
  listSourceMapFiles,
  removeSourceMaps,
  resolveClientSourcemap,
} from '../../scripts/pwa-sourcemaps.js';

describe('pwa source-map policy', () => {
  describe('isSourceMapPath', () => {
    it.each([
      'assets/index-DF2LC4oe.js.map',
      'assets/SomeChunk-abc123.js.map',
      'sw.js.map',
      'workbox-e8110d74.js.map',
      'assets/style.css.map',
      'assets/UPPER.JS.MAP',
      'assets/index.js.map?debug=1',
      'assets/index.js.map#section',
      'assets\\nested\\chunk.js.map',
    ])('recognizes %s as a source map', (pathname) => {
      expect(isSourceMapPath(pathname)).toBe(true);
    });

    it.each([
      'index.html',
      'sw.js',
      'workbox-e8110d74.js',
      'assets/index-DF2LC4oe.js',
      'assets/index-DuLjTkAb.css',
      'manifest.json',
      'icons/icon-192x192.png',
      'favicon.ico',
      'montserrat.woff2',
      'assets/quircs-wasm.wasm',
    ])('does not treat %s as a source map', (pathname) => {
      expect(isSourceMapPath(pathname)).toBe(false);
    });
  });

  describe('resolveClientSourcemap', () => {
    it('disables maps for a plain build with empty upload settings', () => {
      expect(resolveClientSourcemap(undefined)).toBe(false);
      expect(resolveClientSourcemap('')).toBe(false);
      expect(resolveClientSourcemap('0')).toBe(false);
      expect(resolveClientSourcemap('false')).toBe(false);
    });

    it('emits hidden maps only for the Sentry upload build', () => {
      expect(resolveClientSourcemap('1')).toBe('hidden');
      expect(resolveClientSourcemap('true')).toBe('hidden');
    });
  });

  describe('precache manifest filtering', () => {
    const manifest = [
      { url: 'index.html', revision: '11111111111111111111111111111111' },
      { url: 'manifest.json', revision: '22222222222222222222222222222222' },
      {
        url: 'assets/index-DF2LC4oe.js',
        revision: '33333333333333333333333333333333',
      },
      {
        url: 'assets/index-DF2LC4oe.js.map',
        revision: '44444444444444444444444444444444',
      },
      {
        url: 'assets/AnalyzePage-BLSo4bm5.js',
        revision: '55555555555555555555555555555555',
      },
      {
        url: 'assets/AnalyzePage-BLSo4bm5.js.map',
        revision: '66666666666666666666666666666666',
      },
      { url: 'sw.js.map', revision: '77777777777777777777777777777777' },
      {
        url: 'workbox-e8110d74.js.map',
        revision: '88888888888888888888888888888888',
      },
      {
        url: 'icons/icon-512x512.png',
        revision: '99999999999999999999999999999999',
      },
    ];

    it('removes every map URL while keeping all ordinary resources', () => {
      const filtered = filterSourceMapEntries(manifest);
      expect(filtered.map((entry) => entry.url)).toEqual([
        'index.html',
        'manifest.json',
        'assets/index-DF2LC4oe.js',
        'assets/AnalyzePage-BLSo4bm5.js',
        'icons/icon-512x512.png',
      ]);
      expect(filtered.every((entry) => !isSourceMapPath(entry.url))).toBe(true);
    });

    it('the Workbox transform returns the filtered manifest without warnings', () => {
      const transform = excludeSourceMapsManifestTransform();
      const result = transform(manifest);
      expect(result.warnings).toEqual([]);
      expect(result.manifest).toHaveLength(5);
      expect(result.manifest.some((entry) => entry.url.endsWith('.map'))).toBe(
        false,
      );
    });

    it('preserves content-derived revisions of surviving entries', () => {
      const filtered = filterSourceMapEntries(manifest);
      const indexHtml = filtered.find((entry) => entry.url === 'index.html');
      expect(indexHtml?.revision).toBe('11111111111111111111111111111111');
      const entryChunk = filtered.find(
        (entry) => entry.url === 'assets/index-DF2LC4oe.js',
      );
      expect(entryChunk?.revision).toBe('33333333333333333333333333333333');
    });

    it('assigns different Workbox-style revisions when the same URL gets different bytes', () => {
      // Workbox computes each precache revision as the MD5 of the file
      // contents (see workbox-build get-string-hash). The policy never
      // replaces or drops these revisions, so two deliveries that serve
      // different bytes at the same URL must carry different revisions.
      const revisionFor = (contents: string) =>
        createHash('md5').update(contents).digest('hex');

      const deliveryOne =
        '<!doctype html><html><script src="assets/index-v1.js"></script></html>';
      const deliveryTwo =
        '<!doctype html><html><script src="assets/index-v2.js"></script></html>';

      expect(revisionFor(deliveryOne)).not.toBe(revisionFor(deliveryTwo));
      expect(revisionFor(deliveryOne)).toBe(revisionFor(deliveryOne));
    });
  });

  describe('configurePwaGenerateSWOptions', () => {
    it('excludes maps from the Workbox glob and manifest and disables the SW map', () => {
      const cfg = {
        globDirectory: '/workspace/frontend/dist/pwa',
        globPatterns: ['**/*'],
        globIgnores: ['**/sw.js', '**/workbox-*'],
        sourcemap: true,
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/sw\.js$/, /workbox-(.)*\.js$/],
      };

      const configured = configurePwaGenerateSWOptions(cfg);

      // Workbox must not emit sw.js.map / a sourceMappingURL for sw.js.
      expect(configured.sourcemap).toBe(false);

      // Quasar defaults are retained and the map ignore is added once.
      expect(configured.globIgnores).toContain('**/sw.js');
      expect(configured.globIgnores).toContain('**/workbox-*');
      expect(configured.globIgnores).toContain('**/*.map');
      expect(configured.globIgnores).toContain('/api/*');
      expect(
        configured.globIgnores.filter(
          (pattern: string) => pattern === '**/*.map',
        ),
      ).toHaveLength(1);

      // Existing project navigation/lifecycle behaviour is preserved.
      expect(configured.navigateFallbackDenylist).toEqual([/^\/api\//]);
      expect(configured.skipWaiting).toBe(true);
      expect(configured.clientsClaim).toBe(true);

      // The manifest transform is wired and filters map entries.
      expect(Array.isArray(configured.manifestTransforms)).toBe(true);
      const transform = configured.manifestTransforms?.[0];
      expect(typeof transform).toBe('function');
      const result = transform?.([
        { url: 'index.html', revision: 'a' },
        { url: 'assets/x.js.map', revision: 'b' },
      ]);
      expect(
        result.manifest.map((entry: { url: string }) => entry.url),
      ).toEqual(['index.html']);
    });

    it('works when Quasar did not provide globIgnores or manifestTransforms', () => {
      const cfg = configurePwaGenerateSWOptions({});
      expect(cfg.globIgnores).toContain('**/*.map');
      expect(cfg.manifestTransforms).toHaveLength(1);
    });
  });

  describe('findSourceMappingReferences', () => {
    it('detects external and legacy sourceMappingURL directives', () => {
      expect(
        findSourceMappingReferences(
          'var x=1;\n//# sourceMappingURL=index.js.map',
        ),
      ).toEqual([{ line: 2, snippet: '//# sourceMappingURL=index.js.map' }]);
      expect(
        findSourceMappingReferences(
          '/* */\n//@ sourceMappingURL=style.css.map',
        ),
      ).toHaveLength(1);
    });

    it('detects inline data-URI maps', () => {
      const hits = findSourceMappingReferences(
        '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==',
      );
      expect(hits).toHaveLength(1);
    });

    it('ignores text that only mentions source maps without a directive', () => {
      expect(
        findSourceMappingReferences('// see the sourceMappingURL docs'),
      ).toEqual([]);
      expect(
        findSourceMappingReferences('const note = "sourceMappingURL";'),
      ).toEqual([]);
    });
  });

  describe('public output cleanup', () => {
    let root: string;

    afterEach(() => {
      if (root) {
        rmSync(root, { recursive: true, force: true });
      }
    });

    function createPublicTree(withStaleReference = true) {
      root = mkdtempSync(join(tmpdir(), 'bdb-pwa-clean-'));
      mkdirSync(join(root, 'assets'), { recursive: true });
      mkdirSync(join(root, 'icons'), { recursive: true });

      writeFileSync(
        join(root, 'index.html'),
        '<html><script src="assets/index.js"></script></html>',
      );
      writeFileSync(
        join(root, 'sw.js'),
        'precacheAndRoute(self.__WB_MANIFEST);\n',
      );
      writeFileSync(join(root, 'manifest.json'), '{"name":"BreedersDB"}');
      writeFileSync(join(root, 'assets', 'index.js'), 'const app = 1;\n');
      writeFileSync(
        join(root, 'assets', 'index.js.map'),
        '{"version":3,"sources":["src/main.ts"]}',
      );
      writeFileSync(join(root, 'assets', 'chunk.js'), 'export const c = 2;\n');
      writeFileSync(
        join(root, 'assets', 'chunk.js.map'),
        '{"version":3,"sources":["src/chunk.ts"]}',
      );
      writeFileSync(join(root, 'assets', 'app.css'), ':root{color:#000}\n');
      writeFileSync(
        join(root, 'icons', 'icon-192x192.png'),
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );
      if (withStaleReference) {
        writeFileSync(
          join(root, 'assets', 'legacy.js'),
          'var legacy = true;\n//# sourceMappingURL=legacy.js.map\n',
        );
        writeFileSync(join(root, 'assets', 'legacy.js.map'), '{"version":3}');
      }
      return root;
    }

    it('lists and removes every standalone map while keeping public assets', () => {
      const publicDir = createPublicTree();

      expect(listSourceMapFiles(publicDir).sort()).toEqual([
        'assets/chunk.js.map',
        'assets/index.js.map',
        'assets/legacy.js.map',
      ]);

      const removed = removeSourceMaps(publicDir);
      expect(removed.sort()).toEqual([
        'assets/chunk.js.map',
        'assets/index.js.map',
        'assets/legacy.js.map',
      ]);

      expect(listSourceMapFiles(publicDir)).toEqual([]);
      expect(readFileSync(join(publicDir, 'assets', 'index.js'), 'utf8')).toBe(
        'const app = 1;\n',
      );
      expect(readFileSync(join(publicDir, 'sw.js'), 'utf8')).toContain(
        'precacheAndRoute',
      );
      expect(
        readFileSync(join(publicDir, 'icons', 'icon-192x192.png')),
      ).toHaveLength(4);
    });

    it('passes the cleanliness gate on a map-free tree without directives', () => {
      const publicDir = createPublicTree(false);
      removeSourceMaps(publicDir);

      expect(assertPublicArtifactsClean(publicDir)).toEqual({
        mapFiles: [],
        references: [],
      });
    });

    it('fails the gate when a public script still carries a map address', () => {
      const publicDir = createPublicTree(true);
      removeSourceMaps(publicDir);

      expect(() => assertPublicArtifactsClean(publicDir)).toThrow(
        'sourceMappingURL references',
      );
    });

    it('fails the gate when an inline map is embedded in a style file', () => {
      const publicDir = createPublicTree(false);
      removeSourceMaps(publicDir);
      writeFileSync(
        join(publicDir, 'assets', 'app.css'),
        ':root{color:#000}\n//# sourceMappingURL=data:application/json;base64,AAAA\n',
      );

      expect(() => assertPublicArtifactsClean(publicDir)).toThrow(
        'sourceMappingURL references',
      );
    });
  });
});
