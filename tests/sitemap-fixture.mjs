import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { testBuildSpawnOptions, testOfflineEnv } from './site-config.mjs';

// Static allowlist of structural error codes/types surfaced in build diagnostics so
// arbitrary child stdout/stderr lines, markers, or environment values are never echoed.
const KNOWN_BUILD_ERROR_CODES = [
  'EPERM',
  'EACCES',
  'ENOENT',
  'EISDIR',
  'ENOTDIR',
  'ENOSPC',
  'EMFILE',
  'ETIMEDOUT',
  'ERR_MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_INVALID_MODULE_SPECIFIER',
  'SyntaxError',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'AstroError',
  'RollupError',
];

/**
 * Formats a compact, sanitized diagnostic for a failed Astro fixture build without
 * echoing raw child stdout/stderr or environment contents.
 * @param {import('node:child_process').SpawnSyncReturns<string>} result
 */
export function formatBuildFailure(result) {
  const parts = ['Astro fixture build failed'];
  if (result.error) {
    const err = /** @type {NodeJS.ErrnoException} */ (result.error);
    const code = typeof err.code === 'string' && err.code ? err.code : err.name || 'Error';
    parts.push(`spawnError=${code}`);
  }
  parts.push(`status=${result.status ?? 'null'}`);
  if (result.signal) parts.push(`signal=${result.signal}`);
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  const codes = KNOWN_BUILD_ERROR_CODES.filter((code) => output.includes(code));
  if (codes.length) parts.push(`codes=${codes.join(',')}`);
  return parts.join(' ');
}

/**
 * Creates an isolated temporary Astro + Cloudflare fixture for sitemap `<lastmod>` tests.
 * Materializes `src/` from its real path, excludes checkout `public/`, `astro.config.mjs`,
 * and `wrangler.jsonc`, and writes deterministic test-owned `astro.config.mjs` and
 * `wrangler.jsonc` files whose outputs, caches, and origin stay isolated inside the private
 * fixture directory (safe with read-only `node_modules`, symlinks, and differing owner hosts).
 * @param {{ prefix: string, siteUrl: string }} options
 */
export function createSitemapFixture({ prefix, siteUrl }) {
  assert.ok(typeof siteUrl === 'string' && siteUrl.trim(), 'fixture siteUrl is required');
  const fixture = mkdtempSync(join(tmpdir(), prefix));
  const fixtureRealRoot = realpathSync(fixture);
  const srcSource = realpathSync(resolve('src'));
  const excludedSrcPaths = new Set([
    join(srcSource, 'content'),
    join(srcSource, 'site-routes.ts'),
    join(srcSource, 'site-data.json'),
  ]);
  const fixtureSrc = join(fixture, 'src');
  cpSync(srcSource, fixtureSrc, {
    recursive: true,
    filter: (source) => !excludedSrcPaths.has(source),
  });
  const fixtureSrcStat = lstatSync(fixtureSrc);
  assert.ok(
    fixtureSrcStat.isDirectory() &&
      !fixtureSrcStat.isSymbolicLink() &&
      realpathSync(fixtureSrc) === join(fixtureRealRoot, 'src'),
    'fixture src must be a real directory inside the temporary fixture',
  );

  cpSync(realpathSync(resolve('tsconfig.json')), join(fixture, 'tsconfig.json'));
  writeFileSync(
    join(fixture, 'wrangler.jsonc'),
    `${JSON.stringify(
      {
        name: 'astro-sitemap-fixture',
        compatibility_date: '2026-10-19',
        compatibility_flags: ['nodejs_compat'],
        assets: { html_handling: 'drop-trailing-slash' },
        ratelimits: [
          {
            name: 'INQUIRY_RATE_LIMITER',
            namespace_id: '1001',
            simple: { limit: 10, period: 60 },
          },
        ],
        vars: {
          PUBLIC_APP_ENV: 'experiment',
          PUBLIC_SITE_URL: siteUrl,
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ type: 'module', private: true }));
  symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');

  const outDir = join(fixture, 'dist');
  const astroCacheDir = join(fixture, '.astro-cache');
  const viteCacheDir = join(fixture, '.vite-cache');
  writeFileSync(
    join(fixture, 'astro.config.mjs'),
    `import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  outDir: ${JSON.stringify(outDir)},
  cacheDir: ${JSON.stringify(astroCacheDir)},
  vite: {
    cacheDir: ${JSON.stringify(viteCacheDir)},
  },
  output: 'server',
  adapter: cloudflare({
    imageService: 'passthrough',
    inspectorPort: false,
    prerenderEnvironment: 'node',
  }),
  session: false,
  trailingSlash: 'never',
  security: { actionBodySizeLimit: 65536 },
  devToolbar: { enabled: false },
});
`,
  );

  return { fixture, outDir };
}

/**
 * Runs a real `astro build` inside the isolated sitemap fixture with `#115` offline and
 * timeout/buffer controls, asserting success with sanitized diagnostics.
 * @param {string} fixture
 * @param {{ env: NodeJS.ProcessEnv, outDir?: string }} options
 */
export function buildSitemapFixture(fixture, { env, outDir = join(fixture, 'dist') }) {
  const result = spawnSync(
    process.execPath,
    [resolve('node_modules/astro/bin/astro.mjs'), 'build', '--outDir', outDir],
    {
      cwd: fixture,
      env: { ...env, ...testOfflineEnv },
      encoding: 'utf8',
      ...testBuildSpawnOptions,
    },
  );
  assert.equal(result.error, undefined, formatBuildFailure(result));
  assert.equal(result.status, 0, formatBuildFailure(result));
  return result;
}

/**
 * Builds a canonical URL resolver matching `src/site.ts` (`localizedPath` + `new URL`)
 * for deterministic sitemap fixtures without starting a Vite SSR server.
 * @param {{ baseUrl: string, defaultLocale: string, pages: ReadonlyArray<{ key: string, path: string }> }} options
 * @returns {(locale: string, key: string) => string}
 */
export function createFixtureCanonical({ baseUrl, defaultLocale, pages }) {
  const origin = baseUrl.replace(/\/+$/, '');
  const pathByKey = new Map(pages.map((page) => [page.key, page.path]));
  return (locale, key) => {
    const pagePath = pathByKey.get(key);
    assert.ok(pagePath, `unknown fixture page key: ${key}`);
    const localized =
      locale === defaultLocale ? pagePath : `/${locale}${pagePath === '/' ? '' : pagePath}`;
    return new URL(localized, origin).href;
  };
}
