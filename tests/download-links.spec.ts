import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { APIRequestContext, BrowserContext } from '@playwright/test';
import { startHarness } from './harness.mjs';
import { test, expect, type Page, type Site } from './site-test';

type ProbeResponse = {
  status(): number;
  headers(): Record<string, string>;
};

type ProbeRequest = {
  head(url: string, options?: Parameters<APIRequestContext['head']>[1]): Promise<ProbeResponse>;
  get(url: string, options?: Parameters<APIRequestContext['get']>[1]): Promise<ProbeResponse>;
};

type SiteRoutes = {
  pages: readonly { path: string }[];
  unlocalizedPath: Site['unlocalizedPath'];
};

type SiteTraversal = SiteRoutes & {
  locales: readonly Site['locales'][number][];
  pages: readonly { key: Site['pages'][number]['key']; path: string }[];
  pathFor: Site['pathFor'];
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_LOCAL_REDIRECTS = 5;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const HTML_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const HTML_SUFFIX = /\.html?$/i;
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const DOWNLOAD_SUFFIX =
  /\.(?:pdf|zip|csv|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|tar|gz|tgz|bz2|xz|7z|rar|st(?:ep|p)|ig(?:es|s)|dxf|dwg)$/i;

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

async function isolateContextToOrigin(context: BrowserContext, allowedOrigin: string) {
  const blocked: string[] = [];
  const escaped: string[] = [];
  await context.route('**/*', (route) => {
    const parsed = new URL(route.request().url());
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.origin !== allowedOrigin || !isLoopbackHost(parsed.hostname))
    ) {
      blocked.push(route.request().url());
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  context.on('requestfinished', (req) => {
    const parsed = new URL(req.url());
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.origin !== allowedOrigin || !isLoopbackHost(parsed.hostname))
    ) {
      escaped.push(req.url());
    }
  });
  return { blocked, escaped };
}

function normalizeRoutePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function classifyLocalDownload(
  rawHref: string,
  hasDownload: boolean,
  pageUrl: URL,
  site: Pick<Site, 'unlocalizedPath'>,
  registeredPaths: ReadonlySet<string>,
): { url: URL; expectsNonHtml: boolean } | null {
  if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('//')) return null;
  if (SCHEME_PREFIX.test(rawHref) && !/^https?:/i.test(rawHref)) return null;

  let resolved: URL;
  try {
    resolved = new URL(rawHref, pageUrl);
  } catch {
    return null;
  }

  if (resolved.origin !== pageUrl.origin || !isLoopbackHost(resolved.hostname)) return null;

  const unlocalized = site.unlocalizedPath(resolved.pathname);
  const isRegisteredRoute = registeredPaths.has(normalizeRoutePath(unlocalized));
  const isDownloadsDir =
    !isRegisteredRoute &&
    (resolved.pathname.startsWith('/downloads/') || unlocalized.startsWith('/downloads/'));
  const isDownloadSuffix = !isRegisteredRoute && DOWNLOAD_SUFFIX.test(resolved.pathname);

  if (!hasDownload && !isDownloadsDir && !isDownloadSuffix) return null;

  const expectsNonHtml =
    isDownloadSuffix || (isDownloadsDir && !hasDownload && !HTML_SUFFIX.test(resolved.pathname));

  resolved.hash = '';
  return { url: resolved, expectsNonHtml };
}

async function probeDownloadHop(request: ProbeRequest, url: string) {
  const head = await request.head(url, { maxRedirects: 0 });
  if (head.status() !== 405 && head.status() !== 501) return head;
  return request.get(url, { maxRedirects: 0, headers: { range: 'bytes=0-0' } });
}

async function checkLocalDownloadTarget(
  request: ProbeRequest,
  targetUrl: URL,
  originUrl: URL,
  expectsNonHtml: boolean,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let current = new URL(targetUrl.href);
  const visited = new Set<string>();

  for (let hop = 0; hop <= MAX_LOCAL_REDIRECTS; hop++) {
    if (current.origin !== originUrl.origin || !isLoopbackHost(current.hostname)) {
      return { ok: true };
    }
    if (visited.has(current.href)) {
      return { ok: false, reason: `redirect loop at ${current.pathname}` };
    }
    visited.add(current.href);

    const response = await probeDownloadHop(request, current.href);
    const status = response.status();
    const redirected =
      current.pathname !== targetUrl.pathname ? ` via redirect to ${current.pathname}` : '';

    if (status === 200 || status === 206) {
      const contentType = (response.headers()['content-type'] ?? '')
        .split(';', 1)[0]
        .trim()
        .toLowerCase();
      if (expectsNonHtml && HTML_CONTENT_TYPES.has(contentType)) {
        return { ok: false, reason: `unexpected ${contentType} response${redirected}` };
      }
      return { ok: true };
    }

    if (REDIRECT_STATUSES.has(status)) {
      const location = response.headers()['location'];
      if (!location) return { ok: false, reason: `status ${status} without Location header` };
      const next = new URL(location, current);
      if (next.origin !== originUrl.origin || !isLoopbackHost(next.hostname)) {
        // Never follow an external or non-loopback redirect.
        return { ok: true };
      }
      next.hash = '';
      current = next;
      continue;
    }

    return { ok: false, reason: `status ${status}${redirected}` };
  }

  return { ok: false, reason: `exceeded ${MAX_LOCAL_REDIRECTS} local redirects` };
}

async function collectBrokenLocalDownloads(
  page: Page,
  request: ProbeRequest,
  site: SiteRoutes,
  sourcePage: string,
): Promise<string[]> {
  const pageUrl = new URL(page.url());
  const registeredPaths = new Set(site.pages.map((entry) => normalizeRoutePath(entry.path)));
  const links = await page.locator('main a[href]').evaluateAll((anchors) =>
    anchors.map((anchor) => ({
      href: (anchor.getAttribute('href') ?? '').trim(),
      hasDownload: anchor.hasAttribute('download'),
    })),
  );

  const issues: string[] = [];
  const seen = new Set<string>();

  for (const { href, hasDownload } of links) {
    const target = classifyLocalDownload(href, hasDownload, pageUrl, site, registeredPaths);
    if (!target) continue;

    const dedupeKey = `${sourcePage}\0${href}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const outcome = await checkLocalDownloadTarget(
      request,
      target.url,
      pageUrl,
      target.expectsNonHtml,
    );
    if (!outcome.ok) {
      issues.push(`${sourcePage}: broken local download link "${href}" (${outcome.reason})`);
    }
  }

  return issues;
}

async function collectSiteBrokenLocalDownloads(
  page: Page,
  request: ProbeRequest,
  site: SiteTraversal,
  origin = '',
): Promise<string[]> {
  const issues: string[] = [];

  for (const locale of site.locales) {
    for (const { key } of site.pages) {
      const pagePath = site.pathFor(locale, key);
      const response = await page.goto(`${origin}${pagePath}`);
      expect(response?.status(), pagePath).toBe(200);
      issues.push(...(await collectBrokenLocalDownloads(page, request, site, pagePath)));
    }
  }

  return issues;
}

test('visited pages emit no broken local download links', async ({
  page,
  request,
  controlURL,
  site,
  baseURL,
}) => {
  const allowedOrigin = new URL(baseURL!).origin;
  const network = await isolateContextToOrigin(page.context(), allowedOrigin);
  await request.post(controlURL, { data: { reset: true } });

  const issues = await collectSiteBrokenLocalDownloads(page, request, site);

  expect(issues).toEqual([]);
  expect(network.escaped).toEqual([]);
  const control = await request.get(controlURL);
  expect(((await control.json()) as { calls: unknown[] }).calls).toEqual([]);
});

test('local download link check passes valid controls and flags missing, 204/205, or HTML-redirected files', async ({
  page,
  request,
  site,
  siteRoot,
}) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'download-links-'));
  mkdirSync(join(tmpRoot, 'dist'), { recursive: true });
  symlinkSync(resolve(siteRoot, 'dist/server'), join(tmpRoot, 'dist/server'), 'dir');
  cpSync(resolve(siteRoot, 'dist/client'), join(tmpRoot, 'dist/client'), { recursive: true });

  const homePage = site.pages.find((entry) => entry.key === 'home')!;
  const homePath = site.pathFor(site.locales[0], 'home');
  const contactPath = site.pathFor(site.locales[0], 'contact');
  const nonDefaultLocale = site.locales.find((locale) => locale !== site.locales[0]);
  const localizedGuidesPath = nonDefaultLocale
    ? `/${nonDefaultLocale}/downloads/guides`
    : '/downloads/guides';
  const siteWithDownloadsPage: SiteRoutes = {
    pages: [...site.pages, { path: '/downloads/guides' }],
    unlocalizedPath: site.unlocalizedPath,
  };
  const downloadsDir = join(tmpRoot, 'dist/client/downloads');
  mkdirSync(downloadsDir, { recursive: true });
  const guidesDir = join(tmpRoot, 'dist/client', ...localizedGuidesPath.split('/').filter(Boolean));
  mkdirSync(guidesDir, { recursive: true });
  writeFileSync(join(guidesDir, 'index.html'), '<!doctype html><h1>Download Guides</h1>');
  writeFileSync(join(downloadsDir, 'valve spec 手册.pdf'), '%PDF-1.4\n');
  writeFileSync(join(downloadsDir, 'archive.bin'), 'binary-data');
  writeFileSync(join(downloadsDir, 'guide.html'), '<!doctype html><h1>Guide</h1>');
  writeFileSync(
    join(tmpRoot, 'dist/client/_redirects'),
    [
      '/downloads/moved.pdf /downloads/archive.bin 308',
      `/downloads/old.pdf ${contactPath} 302`,
      '/downloads/external.pdf https://example.invalid/brochure.pdf 302',
    ].join('\n') + '\n',
  );

  const harness = await startHarness({ root: tmpRoot });

  try {
    const loopbackOrigin = harness.url.replace('127.0.0.1', 'localhost').replace(/\/$/, '');
    const controlUrl = `${loopbackOrigin}${homePath}`;
    const network = await isolateContextToOrigin(page.context(), loopbackOrigin);

    let syntheticMain = [
      '<main>',
      '<a href="/downloads/valve%20spec%20手册.pdf?v=1#page=2">Unicode spec</a>',
      '<a href="/downloads/moved.pdf">Redirect to octet-stream</a>',
      `<a href="${localizedGuidesPath}">Localized registered downloads page</a>`,
      `<a href="${localizedGuidesPath}" download>Explicit HTML download of registered page</a>`,
      '<a href="/downloads/guide.html">Legitimate HTML download</a>',
      `<a href="${contactPath}/" download>Valid local HTML redirect</a>`,
      '<a href="/downloads/external.pdf">Cross-origin redirect</a>',
      '<a href="/docs/v2.0">Dotted route</a>',
      '<a href="/es/docs/v2.0">Localized dotted route</a>',
      `<a href="${contactPath}">Ordinary internal link</a>`,
      '<a href="#section">In-page anchor</a>',
      '<a href="https://example.invalid/brochure.pdf">External PDF</a>',
      '<a href="//cdn.example.invalid/spec.pdf">Protocol-relative</a>',
      '<a href="mailto:sales@example.invalid">Email</a>',
      '<a href="tel:+442079460000">Phone</a>',
      '</main>',
    ].join('');

    const externalWidgetUrl =
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    await page.route(`${controlUrl}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><script src="${externalWidgetUrl}"></script></head><body>${syntheticMain}</body></html>`,
      }),
    );

    const redirectProbe = await request.head(`${loopbackOrigin}/downloads/moved.pdf`, {
      maxRedirects: 0,
    });
    expect(redirectProbe.status(), 'document redirect control returns 308').toBe(308);

    // Green controls: real file with spaces/Unicode & query, real document redirect to
    // application/octet-stream, localized registered HTML page under /downloads/, legitimate
    // HTML downloads, cross-origin redirect without external probe, dotted routes, and ordinary links.
    await page.goto(controlUrl);
    expect(
      await collectBrokenLocalDownloads(page, request, siteWithDownloadsPage, homePath),
    ).toEqual([]);
    expect(network.blocked).toContain(externalWidgetUrl);
    expect(network.escaped).toEqual([]);
    expect(harness.state.calls).toEqual([]);

    // Red controls: missing local downloads and non-HTML document redirecting to HTML page
    // report both the source page and the broken href.
    syntheticMain = [
      '<main>',
      '<a href="/downloads/missing-brochure.pdf">Missing brochure</a>',
      '<a href="/files/valve%20spec%20missing.pdf?v=2#page=3">Missing escaped spec</a>',
      '<a href="/files/missing-export" download>Missing download attribute</a>',
      '<a href="/downloads/old.pdf">PDF redirected to HTML contact page</a>',
      '</main>',
    ].join('');
    await page.goto(controlUrl);
    expect(
      await collectBrokenLocalDownloads(page, request, siteWithDownloadsPage, homePath),
    ).toEqual([
      `${homePath}: broken local download link "/downloads/missing-brochure.pdf" (status 404)`,
      `${homePath}: broken local download link "/files/valve%20spec%20missing.pdf?v=2#page=3" (status 404)`,
      `${homePath}: broken local download link "/files/missing-export" (status 404)`,
      `${homePath}: broken local download link "/downloads/old.pdf" (unexpected text/html response via redirect to ${contactPath})`,
    ]);

    // Localized-only red control: when default-locale pages have no download links, a broken
    // local download on a non-default locale page (e.g. /es) is still visited and reported.
    if (nonDefaultLocale) {
      const localizedSourcePath = site.pathFor(nonDefaultLocale, 'home');
      syntheticMain = `<main><a href="${contactPath}">Ordinary internal link</a></main>`;
      await page.route(`${loopbackOrigin}${localizedSourcePath}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><body><main><a href="/downloads/localized-missing.pdf">Missing localized brochure</a></main></body></html>',
        }),
      );
      const localizedSite: SiteTraversal = {
        locales: [site.locales[0], nonDefaultLocale],
        pages: [homePage],
        pathFor: site.pathFor,
        unlocalizedPath: site.unlocalizedPath,
      };
      expect(
        await collectSiteBrokenLocalDownloads(page, request, localizedSite, loopbackOrigin),
      ).toEqual([
        `${localizedSourcePath}: broken local download link "/downloads/localized-missing.pdf" (status 404)`,
      ]);
    }

    // Edge HTTP controls (no node:http fixture server): direct 204, 302 -> 204, and direct 205
    // fail with traceable source page + href; 405 on HEAD falls back to lightweight Range GET;
    // cross-origin redirect stops without probing the external URL.
    syntheticMain = [
      '<main>',
      '<a href="/downloads/head-disabled.zip">HEAD fallback zip</a>',
      '<a href="/downloads/no-content.pdf">Direct 204 PDF</a>',
      '<a href="/downloads/redirect-to-204.pdf">Redirect to 204 PDF</a>',
      '<a href="/downloads/reset-content.pdf">Direct 205 PDF</a>',
      '<a href="/downloads/external.pdf">Cross-origin redirect</a>',
      '</main>',
    ].join('');
    await page.goto(controlUrl);

    const probeLog: string[] = [];
    const reply = (status: number, headers: Record<string, string> = {}): ProbeResponse => ({
      status: () => status,
      headers: () => headers,
    });
    const edgeProbe = async (
      method: 'HEAD' | 'GET',
      url: string,
      options?: { headers?: Record<string, string> },
    ): Promise<ProbeResponse> => {
      const parsed = new URL(url);
      probeLog.push(`${method}:${parsed.pathname}:${options?.headers?.range ?? ''}`);
      if (parsed.pathname === '/downloads/no-content.pdf') return reply(204);
      if (parsed.pathname === '/downloads/redirect-to-204.pdf') {
        return reply(302, { location: '/downloads/no-content.pdf' });
      }
      if (parsed.pathname === '/downloads/reset-content.pdf') return reply(205);
      if (parsed.pathname === '/downloads/external.pdf') {
        return reply(302, { location: 'https://example.invalid/brochure.pdf' });
      }
      if (parsed.pathname === '/downloads/head-disabled.zip') {
        return method === 'HEAD'
          ? reply(405)
          : reply(206, {
              'content-type': 'application/octet-stream',
              'content-range': 'bytes 0-0/4',
            });
      }
      return reply(404);
    };
    const edgeRequest: ProbeRequest = {
      head: (url, options) => edgeProbe('HEAD', url, options),
      get: (url, options) => edgeProbe('GET', url, options),
    };

    expect(
      await collectBrokenLocalDownloads(page, edgeRequest, siteWithDownloadsPage, homePath),
    ).toEqual([
      `${homePath}: broken local download link "/downloads/no-content.pdf" (status 204)`,
      `${homePath}: broken local download link "/downloads/redirect-to-204.pdf" (status 204 via redirect to /downloads/no-content.pdf)`,
      `${homePath}: broken local download link "/downloads/reset-content.pdf" (status 205)`,
    ]);
    expect(probeLog).toEqual([
      'HEAD:/downloads/head-disabled.zip:',
      'GET:/downloads/head-disabled.zip:bytes=0-0',
      'HEAD:/downloads/no-content.pdf:',
      'HEAD:/downloads/redirect-to-204.pdf:',
      'HEAD:/downloads/no-content.pdf:',
      'HEAD:/downloads/reset-content.pdf:',
      'HEAD:/downloads/external.pdf:',
    ]);
    expect(network.escaped).toEqual([]);
  } finally {
    await harness.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
