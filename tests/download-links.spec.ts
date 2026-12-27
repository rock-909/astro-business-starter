import { test, expect, type Page, type Site } from './site-test';

type ProbeFetch = (input: string, init: RequestInit) => Promise<Response>;
type SiteLike = Pick<Site, 'pathFor' | 'unlocalizedPath'> & {
  locales: readonly Site['locales'][number][];
  pages: readonly { key: Site['pages'][number]['key']; path: string }[];
};

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const DOWNLOAD_SUFFIX =
  /\.(?:pdf|zip|csv|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|tar|gz|tgz|bz2|xz|7z|rar|st(?:ep|p)|ig(?:es|s)|dxf|dwg)$/i;

const normPath = (p: string) =>
  (p.length > 1 ? p.replace(/\/+$/, '') : p).replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase());
const isSameLoopback = (u: URL, o: URL) =>
  (u.protocol === 'http:' || u.protocol === 'https:') &&
  u.origin === o.origin &&
  LOOPBACK.has(u.hostname.toLowerCase());
const assertLoopback = (u: URL, o: URL) => {
  if (!isSameLoopback(u, o)) throw new Error(`Refused non-loopback/cross-origin: ${u.href}`);
};

function classifyDownload(
  href: string,
  hasDownload: boolean,
  pageUrl: URL,
  site: Pick<Site, 'unlocalizedPath'>,
  registered: ReadonlySet<string>,
) {
  if (!href || href.startsWith('#') || href.startsWith('//')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)) return null;
  if (!URL.canParse(href, pageUrl)) return null;
  const url = new URL(href, pageUrl);
  if (!isSameLoopback(url, pageUrl)) return null;
  const unlocalized = site.unlocalizedPath(url.pathname);
  const isReg = registered.has(normPath(unlocalized));
  const isDir =
    !isReg && (url.pathname.startsWith('/downloads/') || unlocalized.startsWith('/downloads/'));
  const isSuffix = !isReg && DOWNLOAD_SUFFIX.test(url.pathname);
  if (!hasDownload && !isDir && !isSuffix) return null;
  url.hash = '';
  return {
    url,
    expectsNonHtml: isSuffix || (isDir && !hasDownload && !/\.html?$/i.test(url.pathname)),
  };
}

async function checkDownload(
  target: URL,
  origin: URL,
  expectsNonHtml: boolean,
  doFetch: ProbeFetch,
) {
  const probe = async (u: URL, method: 'HEAD' | 'GET', headers?: Record<string, string>) => {
    assertLoopback(u, origin);
    const res = await doFetch(u.href, { method, redirect: 'manual', headers });
    const type = (res.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    const loc = res.headers.get('location');
    await res.body?.cancel();
    return { status: res.status, type, loc };
  };
  let cur = new URL(target.href);
  const seen = new Set<string>();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isSameLoopback(cur, origin)) return null;
    if (seen.has(cur.href)) return `redirect loop at ${cur.pathname}`;
    seen.add(cur.href);
    let res = await probe(cur, 'HEAD');
    if (res.status === 405 || res.status === 501)
      res = await probe(cur, 'GET', { range: 'bytes=0-0' });
    const via = cur.pathname !== target.pathname ? ` via redirect to ${cur.pathname}` : '';
    if (res.status === 200 || res.status === 206) {
      return expectsNonHtml && HTML_TYPES.has(res.type)
        ? `unexpected ${res.type} response${via}`
        : null;
    }
    if (!REDIRECTS.has(res.status)) return `status ${res.status}${via}`;
    if (!res.loc) return `status ${res.status} without Location`;
    const next = new URL(res.loc, cur);
    if (!isSameLoopback(next, origin)) return null;
    next.hash = '';
    cur = next;
  }
  return `exceeded ${MAX_REDIRECTS} local redirects`;
}

async function collectBrokenLocalDownloads(
  page: Page,
  site: SiteLike,
  origin: string,
  doFetch: ProbeFetch = fetch,
): Promise<string[]> {
  const originUrl = new URL(origin);
  const registered = new Set(site.pages.map((p) => normPath(new URL(p.path, originUrl).pathname)));
  const issues: string[] = [];
  for (const locale of site.locales) {
    for (const { key } of site.pages) {
      const pagePath = site.pathFor(locale, key);
      let url = new URL(pagePath, originUrl);
      let html: string | null = null;
      const visited = new Set<string>();
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        assertLoopback(url, originUrl);
        if (visited.has(url.href)) throw new Error(`Redirect loop fetching page ${pagePath}`);
        visited.add(url.href);
        const res = await doFetch(url.href, { method: 'GET', redirect: 'manual' });
        if (REDIRECTS.has(res.status)) {
          const loc = res.headers.get('location');
          await res.body?.cancel();
          if (!loc) throw new Error(`Page ${url.pathname} returned ${res.status} without Location`);
          url = new URL(loc, url);
          assertLoopback(url, originUrl);
          url.hash = '';
          continue;
        }
        if (res.status !== 200) {
          await res.body?.cancel();
          throw new Error(`Expected 200 for page ${url.pathname}, received ${res.status}`);
        }
        html = await res.text();
        break;
      }
      if (html === null)
        throw new Error(`Exceeded ${MAX_REDIRECTS} local redirects for ${pagePath}`);
      const links = await page.evaluate((markup) => {
        const doc = new DOMParser().parseFromString(markup, 'text/html');
        return Array.from(doc.querySelectorAll('main a[href]'), (a) => ({
          href: (a.getAttribute('href') ?? '').trim(),
          hasDownload: a.hasAttribute('download'),
        }));
      }, html);
      const seen = new Set<string>();
      for (const { href, hasDownload } of links) {
        const target = classifyDownload(href, hasDownload, url, site, registered);
        if (!target || seen.has(href)) continue;
        seen.add(href);
        const reason = await checkDownload(target.url, url, target.expectsNonHtml, doFetch);
        if (reason) issues.push(`${pagePath}: broken local download link "${href}" (${reason})`);
      }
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
  await request.post(controlURL, { data: { reset: true } });
  expect(await collectBrokenLocalDownloads(page, site, baseURL!)).toEqual([]);
  const control = await request.get(controlURL);
  expect(((await control.json()) as { calls: unknown[] }).calls).toEqual([]);
});

test('download link check passes valid controls and flags broken, 204/205, HTML-redirected, or localized links', async ({
  page,
  site,
}) => {
  const origin = 'http://localhost:4321';
  const encPath = (p: string) => new URL(p, origin).pathname;
  const homePage = site.pages.find((p) => p.key === 'home')!;
  const homePath = site.pathFor(site.locales[0], 'home');
  const homeEncoded = encPath(homePath);
  const contactPath = site.pathFor(site.locales[0], 'contact');
  const contactEncoded = encPath(contactPath);
  const contactSlashPath = `${contactPath.replace(/\/+$/, '')}/`;
  const contactSlashEncoded = encPath(contactSlashPath);
  const otherLocale = site.locales.find((l) => l !== site.locales[0]);
  const guidesRawPath = '/downloads/guías';
  const guidesSlashPath = '/downloads/gu/ías';
  const guidesPath = otherLocale ? `/${otherLocale}${guidesRawPath}` : guidesRawPath;
  const guidesEncoded = encPath(guidesPath);
  const guidesSlashEncoded = encPath(guidesSlashPath);
  const guideVariants = [
    guidesRawPath,
    '/downloads/gu%C3%ADas',
    '/downloads/gu%c3%adas?v=lower#part',
  ].flatMap((p) => (otherLocale ? [p, `/${otherLocale}${p}`] : [p]));
  const baseSite: SiteLike = {
    locales: [site.locales[0]],
    pages: [
      homePage,
      { key: 'contact', path: guidesRawPath },
      { key: 'privacy', path: guidesSlashPath },
    ],
    pathFor: (l, k) =>
      k === 'contact' ? guidesPath : k === 'privacy' ? guidesSlashPath : site.pathFor(l, k),
    unlocalizedPath: site.unlocalizedPath,
  };
  const r = (status: number, headers?: Record<string, string>): ResponseInit => ({
    status,
    headers,
  });
  const html200 = r(200, { 'content-type': 'text/html; charset=utf-8' });
  const routes: Record<string, ResponseInit> = {
    '/downloads/a%20%E6%89%8B%E5%86%8C.pdf': r(200, { 'content-type': 'application/pdf' }),
    '/downloads/moved.pdf': r(308, { location: '/downloads/a.bin' }),
    '/downloads/a.bin': r(200, { 'content-type': 'application/octet-stream' }),
    [guidesEncoded]: html200,
    '/downloads/gu%2F%C3%ADas': html200,
    '/downloads/guide.html': html200,
    [contactEncoded]: html200,
    [contactSlashEncoded]: r(301, { location: contactEncoded }),
    '/downloads/ext.pdf': r(302, { location: 'https://example.invalid/b.pdf' }),
    '/downloads/old.pdf': r(302, { location: contactEncoded }),
    '/downloads/204.pdf': r(204),
    '/downloads/r204.pdf': r(302, { location: '/downloads/204.pdf' }),
    '/downloads/205.pdf': r(205),
  };

  const probeLog: string[] = [];
  let rangeCanceled = false;
  let pages: Record<string, string> = {};
  const stubFetch: ProbeFetch = async (url, init) => {
    const { pathname } = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const range = new Headers(init.headers).get('range') ?? '';
    if (method === 'GET' && !range && pages[normPath(pathname)]) {
      return new Response(pages[normPath(pathname)], html200);
    }
    probeLog.push(`${method}:${pathname}:${range}`);
    if (pathname === '/downloads/hd.zip') {
      if (method === 'HEAD') return new Response(null, { status: 405 });
      const body = new ReadableStream({ cancel: () => void (rangeCanceled = true) });
      return new Response(body, r(206, { 'content-type': 'application/octet-stream' }));
    }
    return new Response(null, routes[pathname] ?? { status: 404 });
  };
  const main = (body: string) => `<!doctype html><main>${body}</main>`;
  const err = (p: string, href: string, why: string) =>
    `${p}: broken local download link "${href}" (${why})`;

  pages = {
    [normPath(homeEncoded)]: main(
      `<a href="/downloads/a%20手册.pdf?v=1#p=2">U</a><a href="/downloads/moved.pdf">308</a>${guideVariants.map((h) => `<a href="${h}">R</a>`).join('')}<a href="${guidesPath}" download>RD</a><a href="/downloads/guide.html">H</a><a href="${contactSlashPath}" download>DL</a><a href="/downloads/ext.pdf">E302</a><a href="/downloads/hd.zip">405</a><a href="/docs/v2.0">Dot</a><a href="${contactPath}">O</a><a href="#s">H</a><a href="https://example.invalid/a.pdf">E</a><a href="//cdn.example.invalid/a.pdf">P</a><a href="mailto:a@example.invalid">M</a><a href="tel:+1234">T</a>`,
    ),
    [normPath(guidesEncoded)]: main('<p>Zero downloads</p>'),
    [normPath(guidesSlashEncoded)]: main('<p>Zero downloads</p>'),
  };
  expect(await collectBrokenLocalDownloads(page, baseSite, origin, stubFetch)).toEqual([]);
  expect(rangeCanceled).toBe(true);
  expect(probeLog).toEqual([
    'HEAD:/downloads/a%20%E6%89%8B%E5%86%8C.pdf:',
    'HEAD:/downloads/moved.pdf:',
    'HEAD:/downloads/a.bin:',
    `HEAD:${guidesEncoded}:`,
    'HEAD:/downloads/guide.html:',
    `HEAD:${contactSlashEncoded}:`,
    `HEAD:${contactEncoded}:`,
    'HEAD:/downloads/ext.pdf:',
    'HEAD:/downloads/hd.zip:',
    'GET:/downloads/hd.zip:bytes=0-0',
  ]);

  pages[normPath(homeEncoded)] = main(
    '<a href="/downloads/missing.pdf">404</a><a href="/downloads/gu%2fías">SL</a><a href="/downloads/gu%2Fías">SU</a><a href="/downloads/old.pdf">302H</a><a href="/downloads/204.pdf">204</a><a href="/downloads/r204.pdf">r204</a><a href="/downloads/205.pdf">205</a>',
  );
  expect(await collectBrokenLocalDownloads(page, baseSite, origin, stubFetch)).toEqual([
    err(homePath, '/downloads/missing.pdf', 'status 404'),
    err(homePath, '/downloads/gu%2fías', 'status 404'),
    err(homePath, '/downloads/gu%2Fías', 'unexpected text/html response'),
    err(
      homePath,
      '/downloads/old.pdf',
      `unexpected text/html response via redirect to ${contactEncoded}`,
    ),
    err(homePath, '/downloads/204.pdf', 'status 204'),
    err(homePath, '/downloads/r204.pdf', 'status 204 via redirect to /downloads/204.pdf'),
    err(homePath, '/downloads/205.pdf', 'status 205'),
  ]);

  if (otherLocale) {
    const localizedHome = site.pathFor(otherLocale, 'home');
    const localizedHomeEncoded = encPath(localizedHome);
    pages = {
      [normPath(homeEncoded)]: main(`<a href="${contactPath}">Ok</a>`),
      [normPath(localizedHomeEncoded)]: main('<a href="/downloads/loc-missing.pdf">404</a>'),
    };
    const localizedSite: SiteLike = {
      ...site,
      locales: [site.locales[0], otherLocale],
      pages: [homePage],
    };
    expect(await collectBrokenLocalDownloads(page, localizedSite, origin, stubFetch)).toEqual([
      err(localizedHome, '/downloads/loc-missing.pdf', 'status 404'),
    ]);
  }
});
