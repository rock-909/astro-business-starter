import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startHarness } from './harness.mjs';
import { test, expect, type Page, type Site } from './site-test';

type ProbeHopResult = {
  status: number;
  contentType: string;
  location: string | null;
};

type ProbeFetch = (input: string, init: RequestInit) => Promise<Response>;

type MainLink = {
  href: string;
  hasDownload: boolean;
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

function normalizeRoutePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function assertSameOriginLoopback(targetUrl: URL, originUrl: URL): void {
  if (
    (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') ||
    targetUrl.origin !== originUrl.origin ||
    !isLoopbackHost(targetUrl.hostname)
  ) {
    throw new Error(`Refused non-loopback or cross-origin request: ${targetUrl.href}`);
  }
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

async function fetchLocalPageHtml(
  pageUrl: URL,
  originUrl: URL,
  pageFetch: ProbeFetch = fetch,
): Promise<{ url: URL; html: string }> {
  let current = new URL(pageUrl.href);
  const visited = new Set<string>();

  for (let hop = 0; hop <= MAX_LOCAL_REDIRECTS; hop++) {
    assertSameOriginLoopback(current, originUrl);
    if (visited.has(current.href)) {
      throw new Error(`Redirect loop while fetching page ${pageUrl.pathname}`);
    }
    visited.add(current.href);

    const res = await pageFetch(current.href, { method: 'GET', redirect: 'manual' });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location) {
        throw new Error(`Page ${current.pathname} returned ${res.status} without Location header`);
      }
      const next = new URL(location, current);
      assertSameOriginLoopback(next, originUrl);
      next.hash = '';
      current = next;
      continue;
    }

    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`Expected 200 for page ${current.pathname}, received ${res.status}`);
    }

    return { url: current, html: await res.text() };
  }

  throw new Error(`Exceeded ${MAX_LOCAL_REDIRECTS} local redirects for page ${pageUrl.pathname}`);
}

async function extractMainLinks(page: Page, html: string): Promise<MainLink[]> {
  return page.evaluate((markup) => {
    const doc = new DOMParser().parseFromString(markup, 'text/html');
    return Array.from(doc.querySelectorAll('main a[href]'), (anchor) => ({
      href: (anchor.getAttribute('href') ?? '').trim(),
      hasDownload: anchor.hasAttribute('download'),
    }));
  }, html);
}

async function probeOnce(
  probeFetch: ProbeFetch,
  targetUrl: URL,
  originUrl: URL,
  method: 'HEAD' | 'GET',
  headers?: Record<string, string>,
): Promise<ProbeHopResult> {
  assertSameOriginLoopback(targetUrl, originUrl);
  const res = await probeFetch(targetUrl.href, {
    method,
    redirect: 'manual',
    ...(headers ? { headers } : {}),
  });
  const status = res.status;
  const contentType = (res.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  const location = res.headers.get('location');
  await res.body?.cancel();
  return { status, contentType, location };
}

async function probeDownloadHop(
  targetUrl: URL,
  originUrl: URL,
  probeFetch: ProbeFetch = fetch,
): Promise<ProbeHopResult> {
  const head = await probeOnce(probeFetch, targetUrl, originUrl, 'HEAD');
  if (head.status !== 405 && head.status !== 501) return head;
  return probeOnce(probeFetch, targetUrl, originUrl, 'GET', { range: 'bytes=0-0' });
}

async function checkLocalDownloadTarget(
  targetUrl: URL,
  originUrl: URL,
  expectsNonHtml: boolean,
  probeFetch: ProbeFetch = fetch,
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

    const response = await probeDownloadHop(current, originUrl, probeFetch);
    const { status } = response;
    const redirected =
      current.pathname !== targetUrl.pathname ? ` via redirect to ${current.pathname}` : '';

    if (status === 200 || status === 206) {
      if (expectsNonHtml && HTML_CONTENT_TYPES.has(response.contentType)) {
        return { ok: false, reason: `unexpected ${response.contentType} response${redirected}` };
      }
      return { ok: true };
    }

    if (REDIRECT_STATUSES.has(status)) {
      const { location } = response;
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

async function collectBrokenLocalDownloadsFromHtml(
  page: Page,
  html: string,
  pageUrl: URL,
  site: SiteRoutes,
  sourcePage: string,
  probeFetch: ProbeFetch = fetch,
): Promise<string[]> {
  const registeredPaths = new Set(site.pages.map((entry) => normalizeRoutePath(entry.path)));
  const links = await extractMainLinks(page, html);

  const issues: string[] = [];
  const seen = new Set<string>();

  for (const { href, hasDownload } of links) {
    const target = classifyLocalDownload(href, hasDownload, pageUrl, site, registeredPaths);
    if (!target) continue;

    const dedupeKey = `${sourcePage}\0${href}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const outcome = await checkLocalDownloadTarget(
      target.url,
      pageUrl,
      target.expectsNonHtml,
      probeFetch,
    );
    if (!outcome.ok) {
      issues.push(`${sourcePage}: broken local download link "${href}" (${outcome.reason})`);
    }
  }

  return issues;
}

async function collectSiteBrokenLocalDownloads(
  page: Page,
  site: SiteTraversal,
  origin: string,
  probeFetch: ProbeFetch = fetch,
): Promise<string[]> {
  const originUrl = new URL(origin);
  const issues: string[] = [];

  for (const locale of site.locales) {
    for (const { key } of site.pages) {
      const pagePath = site.pathFor(locale, key);
      const { url, html } = await fetchLocalPageHtml(
        new URL(pagePath, originUrl),
        originUrl,
        probeFetch,
      );
      issues.push(
        ...(await collectBrokenLocalDownloadsFromHtml(page, html, url, site, pagePath, probeFetch)),
      );
    }
  }

  return issues;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

test('visited pages emit no broken local download links', async ({
  page,
  request,
  controlURL,
  site,
  baseURL,
}) => {
  await request.post(controlURL, { data: { reset: true } });

  const issues = await collectSiteBrokenLocalDownloads(page, site, baseURL!);

  expect(issues).toEqual([]);
  const control = await request.get(controlURL);
  expect(((await control.json()) as { calls: unknown[] }).calls).toEqual([]);
});

test('local download link check passes valid controls and flags missing, 204/205, or HTML-redirected files', async ({
  page,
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
    const controlUrl = new URL(homePath, loopbackOrigin);

    const redirectProbe = await probeDownloadHop(
      new URL('/downloads/moved.pdf', loopbackOrigin),
      new URL(loopbackOrigin),
    );
    expect(redirectProbe.status, 'document redirect control returns 308').toBe(308);

    // Green controls: real file with spaces/Unicode & query, real document redirect to
    // application/octet-stream, localized registered HTML page under /downloads/, legitimate
    // HTML downloads, cross-origin redirect without external probe, dotted routes, ordinary links,
    // and zero-download pages.
    const greenHtml = [
      '<!doctype html><html><body><main>',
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
      '</main></body></html>',
    ].join('');

    expect(
      await collectBrokenLocalDownloadsFromHtml(
        page,
        greenHtml,
        controlUrl,
        siteWithDownloadsPage,
        homePath,
      ),
    ).toEqual([]);
    expect(
      await collectBrokenLocalDownloadsFromHtml(
        page,
        '<!doctype html><html><body><main><p>Zero download links</p></main></body></html>',
        controlUrl,
        siteWithDownloadsPage,
        homePath,
      ),
    ).toEqual([]);
    expect(harness.state.calls).toEqual([]);

    // Red controls: missing local downloads and non-HTML document redirecting to HTML page
    // report both the source page and the broken href.
    const redHtml = [
      '<!doctype html><html><body><main>',
      '<a href="/downloads/missing-brochure.pdf">Missing brochure</a>',
      '<a href="/files/valve%20spec%20missing.pdf?v=2#page=3">Missing escaped spec</a>',
      '<a href="/files/missing-export" download>Missing download attribute</a>',
      '<a href="/downloads/old.pdf">PDF redirected to HTML contact page</a>',
      '</main></body></html>',
    ].join('');

    expect(
      await collectBrokenLocalDownloadsFromHtml(
        page,
        redHtml,
        controlUrl,
        siteWithDownloadsPage,
        homePath,
      ),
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
      const localizedFetch: ProbeFetch = async (url, init) => {
        const pathname = normalizeRoutePath(new URL(url).pathname);
        if (pathname === normalizeRoutePath(homePath)) {
          return new Response(
            `<!doctype html><main><a href="${contactPath}">Ordinary internal link</a></main>`,
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        if (pathname === normalizeRoutePath(localizedSourcePath)) {
          return new Response(
            '<!doctype html><main><a href="/downloads/localized-missing.pdf">Missing localized brochure</a></main>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return fetch(url, init);
      };
      const localizedSite: SiteTraversal = {
        locales: [site.locales[0], nonDefaultLocale],
        pages: [homePage],
        pathFor: site.pathFor,
        unlocalizedPath: site.unlocalizedPath,
      };
      expect(
        await collectSiteBrokenLocalDownloads(page, localizedSite, loopbackOrigin, localizedFetch),
      ).toEqual([
        `${localizedSourcePath}: broken local download link "/downloads/localized-missing.pdf" (status 404)`,
      ]);
    }

    // Edge HTTP controls: direct 204, 302 -> 204, and direct 205 fail with traceable source page
    // + href; 405 on HEAD falls back to lightweight Range GET; cross-origin redirect stops without
    // probing the external URL.
    const edgeHtml = [
      '<!doctype html><html><body><main>',
      '<a href="/downloads/head-disabled.zip">HEAD fallback zip</a>',
      '<a href="/downloads/no-content.pdf">Direct 204 PDF</a>',
      '<a href="/downloads/redirect-to-204.pdf">Redirect to 204 PDF</a>',
      '<a href="/downloads/reset-content.pdf">Direct 205 PDF</a>',
      '<a href="/downloads/external.pdf">Cross-origin redirect</a>',
      '</main></body></html>',
    ].join('');

    const probeLog: string[] = [];
    const edgeFetch: ProbeFetch = async (url, init) => {
      const parsed = new URL(url);
      const method = (init.method ?? 'GET').toUpperCase();
      const range = new Headers(init.headers).get('range') ?? '';
      probeLog.push(`${method}:${parsed.pathname}:${range}`);
      if (parsed.pathname === '/downloads/no-content.pdf')
        return new Response(null, { status: 204 });
      if (parsed.pathname === '/downloads/redirect-to-204.pdf') {
        return new Response(null, {
          status: 302,
          headers: { location: '/downloads/no-content.pdf' },
        });
      }
      if (parsed.pathname === '/downloads/reset-content.pdf') {
        return new Response(null, { status: 205 });
      }
      if (parsed.pathname === '/downloads/external.pdf') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://example.invalid/brochure.pdf' },
        });
      }
      if (parsed.pathname === '/downloads/head-disabled.zip') {
        return method === 'HEAD'
          ? new Response(null, { status: 405 })
          : new Response('x', {
              status: 206,
              headers: {
                'content-type': 'application/octet-stream',
                'content-range': 'bytes 0-0/4',
              },
            });
      }
      return new Response(null, { status: 404 });
    };

    expect(
      await collectBrokenLocalDownloadsFromHtml(
        page,
        edgeHtml,
        controlUrl,
        siteWithDownloadsPage,
        homePath,
        edgeFetch,
      ),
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
  } finally {
    await harness.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('inert HTML inspection makes zero subresource requests, including local 302 asset redirects', async ({
  page,
  site,
}) => {
  const serverARequests: string[] = [];
  const serverBRequests: string[] = [];

  const serverB = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    serverBRequests.push(`${req.method ?? ''}:${pathname}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('other-port');
  });

  await new Promise<void>((resolveListen) => serverB.listen(0, '127.0.0.1', resolveListen));
  const { port: portB } = serverB.address() as AddressInfo;

  const serverA = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    serverARequests.push(`${req.method ?? ''}:${pathname}`);

    if (pathname === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        [
          '<!doctype html><html><head>',
          '<script>window.__inertScriptRan = true;</script>',
          '<script src="/sub/script.js"></script>',
          '<link rel="stylesheet" href="/sub/style.css">',
          '</head><body>',
          '<img src="/sub/redirect-to-other-port.png" alt="">',
          `<img src="http://127.0.0.1:${portB}/direct.png" alt="">`,
          '<main><a href="/downloads/spec.pdf">Spec</a></main>',
          '</body></html>',
        ].join(''),
      );
      return;
    }

    if (pathname === '/sub/redirect-to-other-port.png') {
      res.writeHead(302, { location: `http://127.0.0.1:${portB}/leaked.png` });
      res.end();
      return;
    }

    if (pathname === '/downloads/spec.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(req.method === 'HEAD' ? undefined : '%PDF-1.4\n');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolveListen) => serverA.listen(0, '127.0.0.1', resolveListen));

  try {
    const { port: portA } = serverA.address() as AddressInfo;
    const originA = new URL(`http://127.0.0.1:${portA}`);
    const { url, html } = await fetchLocalPageHtml(new URL('/page', originA), originA);
    const issues = await collectBrokenLocalDownloadsFromHtml(page, html, url, site, '/page');

    expect(issues).toEqual([]);
    expect(serverARequests).toEqual(['GET:/page', 'HEAD:/downloads/spec.pdf']);
    expect(serverBRequests).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as Window & { __inertScriptRan?: boolean }).__inertScriptRan,
      ),
    ).toBeUndefined();
  } finally {
    await closeServer(serverA);
    await closeServer(serverB);
  }
});

test('HEAD 405 fallback to GET cancels chunked/delayed 200 body right after headers', async () => {
  const requests: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let fullBodySent = false;
  let resolveClosedEarly!: () => void;
  const closedEarly = new Promise<void>((resolvePromise) => {
    resolveClosedEarly = resolvePromise;
  });

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    requests.push(`${req.method ?? ''}:${pathname}:${req.headers.range ?? ''}`);

    if (pathname !== '/downloads/streamed-ignore-range.pdf') {
      res.writeHead(404);
      res.end();
      return;
    }

    if (req.method === 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }

    // Ignore Range and stream a 200 chunked response with a delayed full body.
    res.writeHead(200, { 'content-type': 'application/pdf' });
    res.flushHeaders();

    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!res.destroyed && !res.writableEnded) {
        res.end(Buffer.alloc(1024 * 1024, 0x41));
        fullBodySent = true;
      }
    }, 5000);
    timers.add(timer);

    res.on('close', () => {
      clearTimeout(timer);
      timers.delete(timer);
      if (!res.writableEnded) {
        resolveClosedEarly();
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));

  try {
    const { port } = server.address() as AddressInfo;
    const originUrl = new URL(`http://127.0.0.1:${port}`);
    const targetUrl = new URL('/downloads/streamed-ignore-range.pdf', originUrl);

    const startedAt = Date.now();
    const outcome = await checkLocalDownloadTarget(targetUrl, originUrl, true);
    const elapsedMs = Date.now() - startedAt;

    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closedEarly,
        new Promise<never>((_, reject) => {
          guard = setTimeout(() => {
            reject(new Error('Expected response stream to close right after headers'));
          }, 2000);
          timers.add(guard);
        }),
      ]);
    } finally {
      if (guard !== undefined) {
        clearTimeout(guard);
        timers.delete(guard);
      }
    }

    expect(outcome).toEqual({ ok: true });
    expect(elapsedMs).toBeLessThan(2000);
    expect(fullBodySent).toBe(false);
    expect(requests).toEqual([
      'HEAD:/downloads/streamed-ignore-range.pdf:',
      'GET:/downloads/streamed-ignore-range.pdf:bytes=0-0',
    ]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    await closeServer(server);
  }
});
