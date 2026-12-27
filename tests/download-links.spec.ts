import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { startHarness } from './harness.mjs';
import { test, expect, type Page, type Site } from './site-test';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_LOCAL_REDIRECTS = 5;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const DOWNLOAD_SUFFIX =
  /\.(?:pdf|zip|csv|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|tar|gz|tgz|bz2|xz|7z|rar|st(?:ep|p)|ig(?:es|s)|dxf|dwg)$/i;

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function normalizeRoutePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function isUnambiguousLocalDownload(
  rawHref: string,
  hasDownload: boolean,
  pageUrl: URL,
  site: Site,
  registeredPaths: ReadonlySet<string>,
): URL | null {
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
    resolved.pathname.startsWith('/downloads/') || unlocalized.startsWith('/downloads/');
  const isDownloadSuffix = !isRegisteredRoute && DOWNLOAD_SUFFIX.test(resolved.pathname);

  if (!hasDownload && !isDownloadsDir && !isDownloadSuffix) return null;

  resolved.hash = '';
  return resolved;
}

async function checkLocalDownloadTarget(
  request: APIRequestContext,
  targetUrl: URL,
  originUrl: URL,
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

    const response = await request.get(current.href, { maxRedirects: 0 });
    const status = response.status();

    if (status >= 200 && status < 300) return { ok: true };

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

    return { ok: false, reason: `status ${status}` };
  }

  return { ok: false, reason: `exceeded ${MAX_LOCAL_REDIRECTS} local redirects` };
}

async function collectBrokenLocalDownloads(
  page: Page,
  request: APIRequestContext,
  site: Site,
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
    const target = isUnambiguousLocalDownload(href, hasDownload, pageUrl, site, registeredPaths);
    if (!target) continue;

    const dedupeKey = `${sourcePage}\0${href}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const outcome = await checkLocalDownloadTarget(request, target, pageUrl);
    if (!outcome.ok) {
      issues.push(`${sourcePage}: broken local download link "${href}" (${outcome.reason})`);
    }
  }

  return issues;
}

test('visited pages emit no broken local download links', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  await request.post(controlURL, { data: { reset: true } });
  const issues: string[] = [];

  for (const locale of site.locales) {
    for (const { key } of site.pages) {
      const pagePath = site.pathFor(locale, key);
      const response = await page.goto(pagePath);
      expect(response?.status(), pagePath).toBe(200);
      issues.push(...(await collectBrokenLocalDownloads(page, request, site, pagePath)));
    }
  }

  expect(issues).toEqual([]);
  const control = await request.get(controlURL);
  expect(((await control.json()) as { calls: unknown[] }).calls).toEqual([]);
});

test('local download link check passes valid controls and flags missing files with source page and href', async ({
  page,
  request,
  site,
  siteRoot,
}) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'download-links-'));
  mkdirSync(join(tmpRoot, 'dist'), { recursive: true });
  symlinkSync(resolve(siteRoot, 'dist/server'), join(tmpRoot, 'dist/server'), 'dir');
  cpSync(resolve(siteRoot, 'dist/client'), join(tmpRoot, 'dist/client'), { recursive: true });

  const downloadsDir = join(tmpRoot, 'dist/client/downloads');
  mkdirSync(downloadsDir, { recursive: true });
  writeFileSync(join(downloadsDir, 'valve spec 手册.pdf'), '%PDF-1.4\n');

  const harness = await startHarness({ root: tmpRoot });
  try {
    const loopbackOrigin = harness.url.replace('127.0.0.1', 'localhost').replace(/\/$/, '');
    const homePath = site.pathFor(site.locales[0], 'home');
    const contactPath = site.pathFor(site.locales[0], 'contact');
    const controlUrl = `${loopbackOrigin}${homePath}`;

    let syntheticMain = [
      '<main>',
      '<a href="/downloads/valve%20spec%20手册.pdf?v=1#page=2">Unicode spec</a>',
      `<a href="${contactPath}/" download>Valid local redirect</a>`,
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

    await page.route(`${controlUrl}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><body>${syntheticMain}</body></html>`,
      }),
    );

    const redirectProbe = await request.get(`${loopbackOrigin}${contactPath}/`, {
      maxRedirects: 0,
    });
    expect(
      REDIRECT_STATUSES.has(redirectProbe.status()),
      'local redirect control returns 3xx',
    ).toBe(true);

    // Green controls: real file with spaces/Unicode & query, valid local redirect, dotted routes, ordinary links.
    await page.goto(controlUrl);
    expect(await collectBrokenLocalDownloads(page, request, site, homePath)).toEqual([]);
    expect(harness.state.calls).toEqual([]);

    // Red controls: missing local downloads (/downloads/, clear download suffix, and download attribute)
    // report both the source page and the broken href.
    syntheticMain = [
      '<main>',
      '<a href="/downloads/missing-brochure.pdf">Missing brochure</a>',
      '<a href="/files/valve%20spec%20missing.pdf?v=2#page=3">Missing escaped spec</a>',
      '<a href="/files/missing-export" download>Missing download attribute</a>',
      '</main>',
    ].join('');
    await page.goto(controlUrl);
    expect(await collectBrokenLocalDownloads(page, request, site, homePath)).toEqual([
      `${homePath}: broken local download link "/downloads/missing-brochure.pdf" (status 404)`,
      `${homePath}: broken local download link "/files/valve%20spec%20missing.pdf?v=2#page=3" (status 404)`,
      `${homePath}: broken local download link "/files/missing-export" (status 404)`,
    ]);
  } finally {
    await harness.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
