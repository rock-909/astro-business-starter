import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { parseFrontmatter } from '../src/lib/frontmatter.ts';

// Public values `npm run build:test` forces over the shell and dotenv files. A public
// widget-key fixture is NOT a verification bypass: tests replace the external widget
// script and external provider fetch; the actual Action runs.
export const testBuildEnv = {
  PUBLIC_APP_ENV: 'experiment',
  PUBLIC_TURNSTILE_SITE_KEY: 'fixture-public-key',
};

// Offline and telemetry flags shared by local test build subprocesses.
export const testOfflineEnv = {
  ASTRO_TELEMETRY_DISABLED: '1',
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_HIDE_BANNER: 'true',
  npm_config_offline: 'true',
  npm_config_update_notifier: 'false',
};

// Finite timeout and buffer limits shared by local test `spawnSync` builds.
export const testBuildSpawnOptions = {
  timeout: 120_000,
  maxBuffer: 8 * 1024 * 1024,
};

/**
 * Reads published (non-draft) articles from `src/content/articles/<locale>/*.{md,mdx}`
 * for the given registered locales, so tests derive expected article routes dynamically
 * instead of pinning a template slug.
 * @param {string} [root]
 * @param {readonly string[]} [registeredLocales]
 */
export function publishedArticles(root = '.', registeredLocales = []) {
  const articles = [];
  for (const locale of registeredLocales) {
    const dir = join(resolve(root), 'src/content/articles', locale);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!/\.(md|mdx)$/.test(file)) continue;
      const { data } = parseFrontmatter(readFileSync(join(dir, file), 'utf8'));
      if (data.draft === true) continue;
      articles.push({ locale, slug: file.replace(/\.(md|mdx)$/, ''), data });
    }
  }
  return articles;
}

/**
 * @param {string} root
 * @param {import('vite').InlineConfig} [extra]
 */
function createModuleServer(root, extra) {
  return createServer({
    root: resolve(root),
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    ...extra,
  });
}

/**
 * @param {string} modulePath
 * @param {string} [root]
 */
export async function loadSsrModule(modulePath, root = '.') {
  const server = await createModuleServer(root);
  try {
    return await server.ssrLoadModule(modulePath);
  } finally {
    await server.close();
  }
}

// Loads `src/site.ts` (pages, locales, identity and copy) the way `astro build` does, so
// tests derive expected pages and wording from the checkout instead of pinning the
// template's. Public values resolve like the build: its environment over
// `.env.production` over `.env`, PUBLIC_ prefix only.
/**
 * @param {string} [root] checkout holding `src/site.ts`
 * @param {NodeJS.ProcessEnv} [env] the whole environment the build ran with
 */
export async function loadSite(root = '.', env = { ...process.env, ...testBuildEnv }) {
  const shell = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  let server;
  try {
    server = await createModuleServer(root, {
      mode: 'production',
      envPrefix: 'PUBLIC_',
    });
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, shell);
  }
  try {
    /** @type {typeof import('../src/site.ts')} */
    const site = await server.ssrLoadModule('/src/site.ts');
    return site;
  } finally {
    await server.close();
  }
}
