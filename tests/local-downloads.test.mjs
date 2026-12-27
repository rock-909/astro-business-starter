import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startHarness } from './harness.mjs';
import { derivedRoot } from './derived-site.mjs';
import { loadSite } from './site-config.mjs';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_LOCAL_REDIRECTS = 5;
const FILE_EXTENSION_PATH = /\/[^/]+\.(?:[a-z][a-z0-9]{0,9}|7z)$/i;
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

function decodeHtmlEntities(value) {
  return value.replace(
    /&(?:amp|lt|gt|quot|#39|#x27|#(\d+)|#x([0-9a-f]+));/gi,
    (match, dec, hex) => {
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      switch (match.toLowerCase()) {
        case '&amp;':
          return '&';
        case '&lt;':
          return '<';
        case '&gt;':
          return '>';
        case '&quot;':
          return '"';
        case '&#39;':
        case '&#x27;':
          return "'";
        default:
          return match;
      }
    },
  );
}

/** Extracts real emitted `<a href>` links from the main content (or full document when `<main>` is absent). */
function extractEmittedLinks(html) {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const mainMatch = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const scope = mainMatch ? mainMatch[1] : cleaned;
  const links = [];
  const anchorTag = /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;

  for (const match of scope.matchAll(anchorTag)) {
    const attrs = match[1];
    const hrefMatch = attrs.match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    if (!hrefMatch) continue;
    const rawHref = decodeHtmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '').trim();
    if (!rawHref) continue;
    const hasDownload = /(?:^|\s)download(?:\s*=|\s|$)/i.test(attrs);
    links.push({ href: rawHref, hasDownload });
  }
  return links;
}

/** Resolves a local download candidate URL against `pageUrl`, or returns `null` if non-local / not a download candidate. */
function localDownloadTarget(rawHref, hasDownload, pageUrl, originUrl) {
  if (rawHref.startsWith('#') || rawHref.startsWith('//') || SCHEME_PREFIX.test(rawHref)) {
    return null;
  }
  let resolved;
  try {
    resolved = new URL(rawHref, pageUrl);
  } catch {
    return null;
  }
  if (resolved.origin !== originUrl.origin) return null;
  if (!hasDownload && !FILE_EXTENSION_PATH.test(resolved.pathname)) return null;
  resolved.hash = '';
  return resolved;
}

async function resolveLocalDestination(targetUrl, originUrl) {
  let current = new URL(targetUrl.href);
  const visited = new Set();

  for (let hop = 0; hop <= MAX_LOCAL_REDIRECTS; hop++) {
    if (visited.has(current.href)) {
      return { ok: false, reason: `redirect loop at ${current.pathname}` };
    }
    visited.add(current.href);

    const response = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: response.status };
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        return { ok: false, reason: `status ${response.status} without Location header` };
      }
      const next = new URL(location, current);
      if (next.origin !== originUrl.origin) {
        // Never follow redirects to external origins or perform external fetches.
        return { ok: true, status: response.status };
      }
      next.hash = '';
      current = next;
      continue;
    }
    return { ok: false, reason: `status ${response.status}` };
  }

  return { ok: false, reason: `exceeded ${MAX_LOCAL_REDIRECTS} local redirects` };
}

/**
 * Checks real emitted links on `pagePaths` served at loopback `origin`.
 * Returns traceable issues naming both the source page and broken `href`.
 */
export async function localDownloadIssues(origin, pagePaths) {
  const originUrl = new URL(origin);
  const issues = [];

  for (const sourcePage of pagePaths) {
    const pageUrl = new URL(sourcePage, originUrl);
    const response = await fetch(pageUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const html = await response.text();
    if (response.status < 200 || response.status >= 300) {
      issues.push(`${sourcePage}: failed to load source page (status ${response.status})`);
      continue;
    }

    const seenOnPage = new Set();
    for (const { href, hasDownload } of extractEmittedLinks(html)) {
      const target = localDownloadTarget(href, hasDownload, pageUrl, originUrl);
      if (!target) continue;

      const dedupeKey = `${sourcePage}\0${href}`;
      if (seenOnPage.has(dedupeKey)) continue;
      seenOnPage.add(dedupeKey);

      const outcome = await resolveLocalDestination(target, originUrl);
      if (!outcome.ok) {
        issues.push(`${sourcePage}: broken local download link "${href}" (${outcome.reason})`);
      }
    }
  }

  return issues;
}

// Verify real built sites (template and derived site) emit no broken local download links
// and never trigger outbound external requests.
for (const root of ['.', derivedRoot]) {
  test(`built site has no broken local download links (${root})`, async () => {
    const { locales, pages, localizedPath } = await loadSite(root);
    const pagePaths = locales.flatMap((locale) =>
      pages.map((page) => localizedPath(locale, page.path)),
    );
    const harness = await startHarness({ root });
    try {
      assert.deepEqual(await localDownloadIssues(harness.url, pagePaths), []);
      assert.deepEqual(
        harness.state.calls,
        [],
        'local download link check must not contact external providers',
      );
    } finally {
      await harness.close();
    }
  });
}

test('local download check passes valid downloads, dotted routes, anchors, external/scheme links, redirects, and zero-download pages', async () => {
  const requestedPaths = [];
  const unicodeEncodedPath = encodeURI('/资料/产品手册.pdf');

  const routes = new Map([
    [
      '/',
      {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><main><h1>Home</h1><p>Ordinary page with zero downloads.</p></main>',
      },
    ],
    [
      '/resources',
      {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: [
          '<!doctype html><main>',
          '<a href="/files/catalog.pdf">Catalog</a>',
          '<a href="/files/catalog.pdf?v=1&amp;lang=en#page=2">Catalog v1</a>',
          '<a href="/files/valve%20spec%20sheet.pdf">Escaped spec</a>',
          '<a href="/资料/产品手册.pdf">Unicode manual</a>',
          '<a href="/files/raw-export" download>Download attribute</a>',
          '<a href="/files/latest-catalog.pdf">Local 302 redirect</a>',
          '<a href="/files/moved-spec.pdf?v=1#p2">Local 301 redirect</a>',
          '<a href="/files/external-handoff.pdf">Cross-origin redirect</a>',
          '<a href="/docs/v2.0">Dotted version route</a>',
          '<a href="/es/docs/v2.0">Localized dotted route</a>',
          '<a href="/docs/datasheet.pdf">Registered dotted page</a>',
          '<a href="#section">In-page anchor</a>',
          '<a href="https://example.invalid/brochure.pdf">External HTTPS</a>',
          '<a href="http://example.invalid/spec.pdf">External HTTP</a>',
          '<a href="//cdn.example.invalid/brochure.pdf">Protocol-relative</a>',
          '<a href="mailto:sales@example.invalid">Email</a>',
          '<a href="tel:+442079460000">Phone</a>',
          '<!-- <a href="/files/commented-missing.pdf">Commented out</a> -->',
          '</main>',
        ].join('\n'),
      },
    ],
    ['/files/catalog.pdf', { status: 200, contentType: 'application/pdf', body: '%PDF-1.4\n' }],
    [
      '/files/valve%20spec%20sheet.pdf',
      { status: 200, contentType: 'application/pdf', body: '%PDF-1.4\n' },
    ],
    [unicodeEncodedPath, { status: 200, contentType: 'application/pdf', body: '%PDF-1.4\n' }],
    ['/files/raw-export', { status: 200, contentType: 'text/csv', body: 'col1,col2\n' }],
    ['/files/latest-catalog.pdf', { status: 302, location: '/files/catalog.pdf' }],
    ['/files/moved-spec.pdf', { status: 301, location: '/files/valve%20spec%20sheet.pdf' }],
    [
      '/files/external-handoff.pdf',
      { status: 302, location: 'https://cdn.example.invalid/catalog.pdf' },
    ],
    [
      '/docs/datasheet.pdf',
      {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><main>OK</main>',
      },
    ],
  ]);

  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    requestedPaths.push(pathname);
    const entry = routes.get(pathname);
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
      return;
    }
    if (entry.location) {
      res.writeHead(entry.status, { location: entry.location }).end();
      return;
    }
    res.writeHead(entry.status, { 'content-type': entry.contentType }).end(entry.body);
  });

  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    assert.deepEqual(await localDownloadIssues(origin, ['/', '/resources']), []);
    // Numeric dotted routes, anchors, commented links, and external/scheme links must not be fetched.
    assert.ok(!requestedPaths.includes('/docs/v2.0'), 'numeric dotted route should not be fetched');
    assert.ok(
      !requestedPaths.includes('/es/docs/v2.0'),
      'localized numeric dotted route should not be fetched',
    );
    assert.ok(
      !requestedPaths.includes('/files/commented-missing.pdf'),
      'commented-out link should not be fetched',
    );
  } finally {
    server.close();
  }
});

test('local download check fails with traceable source page and broken href on missing local downloads', async () => {
  const routes = new Map([
    [
      '/specs',
      {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: [
          '<!doctype html><main>',
          '<a href="/files/missing-brochure.pdf">Missing brochure</a>',
          '<a href="/files/spec%20missing.pdf?v=2#page=3">Missing escaped spec</a>',
          '<a href="/files/missing-export" download>Missing download attr</a>',
          '<a href="/files/broken-redirect.pdf">Broken local redirect</a>',
          '</main>',
        ].join('\n'),
      },
    ],
    ['/files/broken-redirect.pdf', { status: 302, location: '/files/target-gone.pdf' }],
  ]);

  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const entry = routes.get(pathname);
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
      return;
    }
    if (entry.location) {
      res.writeHead(entry.status, { location: entry.location }).end();
      return;
    }
    res.writeHead(entry.status, { 'content-type': entry.contentType }).end(entry.body);
  });

  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const issues = await localDownloadIssues(origin, ['/specs']);
    assert.deepEqual(issues, [
      '/specs: broken local download link "/files/missing-brochure.pdf" (status 404)',
      '/specs: broken local download link "/files/spec%20missing.pdf?v=2#page=3" (status 404)',
      '/specs: broken local download link "/files/missing-export" (status 404)',
      '/specs: broken local download link "/files/broken-redirect.pdf" (status 404)',
    ]);
  } finally {
    server.close();
  }
});
