import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { contrastRatio, installColorProbe } from './color-contrast';
import {
  astroBuildFlags,
  replaceExportedArrayInitializer,
  replaceExportedObjectInitializer,
  rewriteRemovedLocaleImports,
  stageFixtureSite,
  writeOwnedFile,
} from './derived-site.mjs';
import { startHarness } from './harness.mjs';
import { loadSite, testBuildSpawnOptions, testOfflineEnv } from './site-config.mjs';
import { test, expect, type Page, type Site } from './site-test';

type Locale = Site['locales'][number];
const widgetScript = `window.turnstile={render(el,options){window.__turnstileOptions=options;el.style.display='block';el.style.width=options.size==='compact'?'150px':'300px';const button=document.createElement('button');button.type='button';button.textContent='[Test] Complete verification';button.onclick=()=>options.callback('fixture-token');el.append(button);options.callback('fixture-token');return 'fixture-widget';},reset(){}};`;
async function mockWidget(page: Page) {
  await page.route(
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    (route) =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: widgetScript }),
  );
}
// A widget still waiting for its challenge: it renders but has not produced a token yet.
const pendingWidgetScript = `window.turnstile={render(el,options){window.__turnstileOptions=options;el.style.display='block';el.style.width=options.size==='compact'?'150px':'300px';return 'fixture-widget';},reset(){}};`;
// Render the contact blocks with a long unbreakable address: the template ships without a
// company email (launched sites must configure one), a derived site already has one.
const longEmail = 'internationalsales@guangzhouhengtaimachinery.com';
const htmlEntities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  "'": '&#39;',
  '"': '&quot;',
};
// Astro escapes text the same way before it reaches the HTML.
const escapeHtml = (text: string) => text.replace(/[&<>'"]/g, (char) => htmlEntities[char]);
async function withLongCompanyEmail(page: Page, site: Site) {
  const contactPaths = site.locales.map((locale) => site.pathFor(locale, 'contact'));
  await page.route(
    (url) => contactPaths.includes(url.pathname),
    async (route) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      const { pathname } = new URL(route.request().url());
      const locale = site.locales.find((code) => contactPath(site, code) === pathname)!;
      const link = `<a class="text-link" href="mailto:${longEmail}">${longEmail}</a>`;
      const title = escapeHtml(site.messages(locale).contact.panel.contactTitle);
      const methods = `<section class="contact-methods" aria-labelledby="contact-methods"><h2 id="contact-methods">${title}</h2>${link}</section>`;
      let html = await response.text();
      // A configured block is replaced; the template has none, so one goes where it would render.
      const configured = /<section class="contact-methods"[\s\S]*?<\/section>/;
      if (configured.test(html)) html = html.replace(configured, methods);
      else
        html = html.replace(
          '</div><div class="page-aside">',
          `${methods}</div><div class="page-aside">`,
        );
      await route.fulfill({ response, body: html });
    },
  );
}
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function dismissConsent(page: Page, site: Site) {
  const names = site.locales.map((locale) => escapeRegExp(site.messages(locale).cookie.rejectAll));
  const reject = page.getByRole('button', { name: new RegExp(`^(${names.join('|')})$`) });
  if (await reject.isVisible()) await reject.click();
}
// Expected wording comes from the site's own copy, never from the template's.
const form = (site: Site, locale: Locale) => site.messages(locale).inquiry.form;
const messageLabel = (site: Site, locale: Locale) =>
  `${form(site, locale).message} (${form(site, locale).optional})`;
const expectedPrivacyNoticeText = (site: Site, locale: Locale) => {
  const t = site.messages(locale);
  const { privacy, terms } = t.footer.sections.support;
  return t.inquiry.form.privacyNotice.replace(/\{privacy\}|\{terms\}/g, (token) =>
    token === '{privacy}' ? privacy : terms,
  );
};
const expectedPrivacyNoticeLinks = (site: Site, locale: Locale) => {
  const t = site.messages(locale);
  const legal = {
    '{privacy}': {
      name: t.footer.sections.support.privacy,
      href: site.pathFor(locale, 'privacy'),
    },
    '{terms}': {
      name: t.footer.sections.support.terms,
      href: site.pathFor(locale, 'terms'),
    },
  };
  return (t.inquiry.form.privacyNotice.match(/\{privacy\}|\{terms\}/g) ?? []).map(
    (token) => legal[token as keyof typeof legal],
  );
};
async function postFormFocusTarget(page: Page, site: Site, locale: Locale) {
  const inquiry = page.locator('form[data-inquiry-form]');
  const privacyNotice = inquiry.locator('.privacy-notice');
  const expectedText = expectedPrivacyNoticeText(site, locale);
  expect(expectedText.trim().length).toBeGreaterThan(0);
  await expect(privacyNotice).toBeVisible();
  await expect(privacyNotice).toHaveText(expectedText);

  const expectedLinks = expectedPrivacyNoticeLinks(site, locale);
  const privacyLinks = privacyNotice.locator('a');
  await expect(privacyLinks).toHaveCount(expectedLinks.length);
  const [firstExpectedLink] = expectedLinks;
  if (firstExpectedLink) {
    const firstLink = privacyLinks.first();
    await expect(firstLink).toHaveText(firstExpectedLink.name);
    await expect(firstLink).toHaveAttribute('href', firstExpectedLink.href);
    return firstLink;
  }
  const firstFooterControl = page
    .getByRole('contentinfo')
    .locator('a[href], button:not([disabled])')
    .filter({ visible: true })
    .first();
  await expect(firstFooterControl).toBeVisible();
  return firstFooterControl;
}
// Each language is offered under its own name, in the header menu on wide screens and in
// the phone drawer below 52.5em (840px at 16px).
const languageLink = (page: Page, site: Site, locale: Locale) =>
  page.getByRole('link', { name: site.localeTable[locale].name, exact: true });
const languageTrigger = (page: Page, site: Site, locale: Locale) =>
  page
    .getByRole('banner')
    .getByLabel(
      site
        .messages(locale)
        .accessibility.language.replace('{language}', site.localeTable[locale].name),
      { exact: true },
    )
    .filter({ visible: true });
async function openLanguages(page: Page, site: Site) {
  const current = (await page.locator('html').getAttribute('lang')) as Locale;
  const t = site.messages(current).accessibility;
  if (!(await page.locator('[data-language-menu]').isVisible())) {
    await page.getByRole('button', { name: t.openMenu, exact: true }).click();
    await expect(page.getByRole('dialog', { name: t.mobileNavigation })).toBeVisible();
  }
  const trigger = languageTrigger(page, site, current);
  if (!(await trigger.evaluate((summary) => (summary.parentElement as HTMLDetailsElement).open)))
    await trigger.click();
}
async function switchLanguage(page: Page, site: Site, locale: Locale) {
  await openLanguages(page, site);
  await languageLink(page, site, locale).click();
}
// Brand names the footer gives each configured social network.
const socialNames = { linkedin: 'LinkedIn', twitter: 'X' };
// The footer theme switcher: one toggle button per theme, named by the theme.
type Theme = 'system' | 'light' | 'dark';
const themeButton = (page: Page, site: Site, locale: Locale, theme: Theme) =>
  page
    .getByRole('group', { name: site.messages(locale).accessibility.themeSelector })
    .getByRole('button', { name: site.messages(locale).theme[theme], exact: true });
const homeLocale = (site: Site) => site.locales[0];
const secondLocale = (site: Site) => site.locales[1];
const contactPath = (site: Site, locale: Locale) => site.pathFor(locale, 'contact');
// A theme token as the same sRGB channels the probe gives for an element's colour.
const tokenColor = (page: Page, name: string) =>
  page.evaluate(
    (name) => window.rgba(getComputedStyle(document.documentElement).getPropertyValue(name)).join(),
    name,
  );
// The inquiry status box's background, border and text, and those of one callout tone.
const calloutColors = (page: Page) =>
  page.locator('[data-form-status]').evaluate((box) => {
    const style = getComputedStyle(box);
    return [style.backgroundColor, style.borderTopColor, style.color].map((color) =>
      window.rgba(color).join(),
    );
  });
const toneColors = async (page: Page, tone: 'info' | 'success' | 'warning' | 'error') =>
  Promise.all(
    [`--${tone}-muted`, `--${tone}-border`, `--${tone}-foreground`].map((name) =>
      tokenColor(page, name),
    ),
  );
// Colour transitions run 150ms; read a state only once they have finished.
const settled = (page: Page) =>
  page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));

test.beforeEach(async ({ page, request, controlURL }) => {
  await request.post(controlURL, { data: { reset: true } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  (page as unknown as { unexpectedErrors: string[] }).unexpectedErrors = errors;
  await mockWidget(page);
  await installColorProbe(page);
});
test.afterEach(async ({ page }) => {
  expect((page as unknown as { unexpectedErrors: string[] }).unexpectedErrors).toEqual([]);
});

type DirectHeadElements = {
  links: Array<Record<string, string>>;
  metas: Array<Record<string, string>>;
};

type SeoHeadContext<L extends string = string, K extends string = string> = {
  path: string;
  locale: L;
  key: K;
  locales: readonly L[];
  defaultLocale: L;
  localeTable: Record<L, { ogLocale?: string }>;
  canonical: (locale: L, key: K) => string;
  site: {
    baseUrl: string;
    brandAssets: {
      ogImage: string;
      favicon: string;
    };
  };
};

function expectNonBlankString(value: unknown, message: string): asserts value is string {
  expect(typeof value === 'string' && value.trim().length > 0, message).toBe(true);
}

async function readDirectHeadElements(page: Page): Promise<DirectHeadElements> {
  return page.evaluate(() => {
    const readTag = (tagName: string) =>
      Array.from(document.head?.children ?? [])
        .filter((el) => el.tagName === tagName)
        .map((el) => {
          const attrs: Record<string, string> = {};
          for (const attr of Array.from(el.attributes)) {
            attrs[attr.name.toLowerCase()] = attr.value;
          }
          return attrs;
        });
    return { links: readTag('LINK'), metas: readTag('META') };
  });
}

function assertHeadSeoAndBrandDeclarations<L extends string, K extends string>(
  { links, metas }: DirectHeadElements,
  { path, locale, key, locales, defaultLocale, localeTable, canonical, site }: SeoHeadContext<L, K>,
) {
  const canonicals = links.filter((link) => link.rel === 'canonical');
  expect(canonicals.length, `${path} canonical link count`).toBe(1);
  expect(canonicals[0].href, `${path} canonical href`).toBe(canonical(locale, key));
  expect(new URL(canonicals[0].href).pathname, `${path} canonical pathname`).toBe(path);

  const actualAlternates = links
    .filter((link) => link.rel === 'alternate' && link.hreflang !== undefined)
    .map((link) => [link.hreflang, link.href])
    .toSorted(([a], [b]) => a.localeCompare(b));
  const expectedAlternates = [
    ...locales.map((language) => [language, canonical(language, key)]),
    ['x-default', canonical(defaultLocale, key)],
  ].toSorted(([a], [b]) => a.localeCompare(b));
  expect(actualAlternates, `${path} hreflang alternates`).toEqual(expectedAlternates);

  const expectedOgLocale = localeTable[locale]?.ogLocale;
  expectNonBlankString(expectedOgLocale, `${path} configured og:locale must be non-empty`);
  const ogLocales = metas
    .filter((meta) => meta.property === 'og:locale')
    .map((meta) => meta.content);
  for (const value of ogLocales) {
    expectNonBlankString(value, `${path} observed og:locale must be non-empty`);
  }
  expect(ogLocales, `${path} og:locale`).toEqual([expectedOgLocale]);

  const expectedOgAlternates = locales
    .filter((other) => other !== locale)
    .map((other) => {
      const alternateOgLocale = localeTable[other]?.ogLocale;
      expectNonBlankString(
        alternateOgLocale,
        `${path} configured og:locale:alternate (${other}) must be non-empty`,
      );
      return alternateOgLocale;
    })
    .toSorted();
  const ogLocaleAlternates = metas
    .filter((meta) => meta.property === 'og:locale:alternate')
    .map((meta) => meta.content)
    .toSorted();
  for (const value of ogLocaleAlternates) {
    expectNonBlankString(value, `${path} observed og:locale:alternate must be non-empty`);
  }
  expect(ogLocaleAlternates, `${path} og:locale:alternate`).toEqual(expectedOgAlternates);

  const expectedOgImage = new URL(site.brandAssets.ogImage, site.baseUrl).href;
  const ogImages = metas.filter((meta) => meta.property === 'og:image').map((meta) => meta.content);
  expect(ogImages, `${path} og:image`).toEqual([expectedOgImage]);

  const twitterImages = metas
    .filter((meta) => meta.name === 'twitter:image')
    .map((meta) => meta.content);
  expect(twitterImages, `${path} twitter:image`).toEqual([expectedOgImage]);

  const icons = links.filter((link) => link.rel === 'icon').map((link) => link.href);
  expect(icons, `${path} rel="icon"`).toEqual([site.brandAssets.favicon]);
}

test('every configured page has localized HTML, reciprocal SEO and truthful noindex', async ({
  page,
  site,
}) => {
  const company = site.site.company?.name?.trim();
  for (const locale of site.locales) {
    for (const { key } of site.pages) {
      const path = site.pathFor(locale, key);
      const heading =
        key === 'home'
          ? site.messages(locale).home.title
          : site.pageContent(locale, key).metadata.title;
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(200);
      expect(response?.request().redirectedFrom(), `${path} must not redirect`).toBeNull();
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
      if (key === 'home') {
        // Each language titles its own home page, for search results and share cards.
        const title = site.messages(locale).home.metadata.title || site.site.seo.defaultTitle;
        await expect(page).toHaveTitle(title);
        await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', title);
      }
      expect(await page.locator('main').count()).toBe(1);
      assertHeadSeoAndBrandDeclarations(await readDirectHeadElements(page), {
        path,
        locale,
        key,
        locales: site.locales,
        defaultLocale: site.defaultLocale,
        localeTable: site.localeTable,
        canonical: site.canonical,
        site: site.site,
      });
      await expect(page.locator('meta[name=robots]')).toHaveAttribute(
        'content',
        'noindex,nofollow',
      );
      const graph: Array<{ '@type': string; name?: string }> = JSON.parse(
        await page.locator('script[type="application/ld+json"]').innerHTML(),
      )['@graph'];
      // Organization facts appear only when the owner configured a company.
      const organization = graph.find((node) => node['@type'] === 'Organization');
      if (company) expect(organization?.name).toBe(site.site.company!.name);
      else expect(organization).toBeUndefined();
      expect(graph.some((node) => node['@type'] === 'WebSite')).toBe(true);
    }
  }
});

test('document.head SEO validator accepts omitted </head> and rejects body/div/comment/template/empty-locale decoys', async ({
  page,
}) => {
  await page.route('https://**', (route) => route.abort());
  const baseUrl = 'https://supplier.example';
  const localeTable = {
    'es-419': { name: 'Español (LATAM)', ogLocale: 'es_419' },
    zh: { name: '简体中文', ogLocale: 'zh_Hans_CN' },
  };
  const locales = Object.keys(localeTable);
  const defaultLocale = 'es-419';
  const canonical = (locale: string, key: string) =>
    `${baseUrl}${locale === defaultLocale ? '' : `/${locale}`}${key === 'home' ? '/' : `/${key}`}`;
  const site = {
    baseUrl,
    brandAssets: {
      ogImage: 'https://cdn.supplier.example/og.webp?v=2&size=large',
      favicon: 'https://cdn.supplier.example/favicon.ico?v=2&theme=dark',
    },
  };
  const canonicalTag = '<link rel="canonical" href="https://supplier.example/contact" />';
  const ogLocaleTag = '<meta property="og:locale" content="es_419" />';
  const ogImageTag =
    '<meta property="og:image" content="https://cdn.supplier.example/og.webp?v=2&amp;size=large" />';
  const twitterImageTag =
    '<meta name="twitter:image" content="https://cdn.supplier.example/og.webp?v=2&amp;size=large" />';
  const iconTag =
    '<link rel="icon" href="https://cdn.supplier.example/favicon.ico?v=2&amp;theme=dark" />';
  const headInner = [
    canonicalTag,
    '<link rel="alternate" hreflang="es-419" href="https://supplier.example/contact" />',
    '<link rel="alternate" hreflang="zh" href="https://supplier.example/zh/contact" />',
    '<link rel="alternate" hreflang="x-default" href="https://supplier.example/contact" />',
    '<link rel="alternate" type="application/rss+xml" href="/rss.xml" />',
    ogLocaleTag,
    '<meta property="og:locale:alternate" content="zh_Hans_CN" />',
    ogImageTag,
    twitterImageTag,
    iconTag,
  ].join('');
  const validHtml = `<!doctype html><html><head>${headInner}</head><body></body></html>`;
  const ctx: SeoHeadContext = {
    path: '/contact',
    locale: 'es-419',
    key: 'contact',
    locales,
    defaultLocale,
    localeTable,
    canonical,
    site,
  };

  const validateHtml = async (html: string, overrideCtx: SeoHeadContext = ctx) => {
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const head = await readDirectHeadElements(page);
    assertHeadSeoAndBrandDeclarations(head, overrideCtx);
  };

  // Positive: derived locales (es_419, zh_Hans_CN), HTML &amp; entity decoding, external https:// URLs without fetching.
  await validateHtml(validHtml);

  // Positive: legally omitted </head> immediately followed by <body> keeps the same document.head direct children.
  await validateHtml(`<!doctype html><html><head>${headInner}<body><main></main></body></html>`);

  // Positive: decoys inside comments, <template>, <script>, <style>, <noscript>, or <body> are ignored when document.head is valid.
  const htmlWithIgnoredDecoys = [
    '<!doctype html><html><head>',
    headInner,
    `<!-- ${canonicalTag} -->`,
    `<template>${ogLocaleTag}</template>`,
    `<script>const fake = '${ogImageTag}';</script>`,
    `<style>/* ${iconTag} */</style>`,
    `<noscript>${twitterImageTag}</noscript>`,
    `</head><body><div>${canonicalTag}</div>${ogLocaleTag}</body></html>`,
  ].join('');
  await validateHtml(htmlWithIgnoredDecoys);

  // Negative: wrong/missing declarations, body/div-fostered canonical, comment/template/script/style/noscript decoys, and missing/commented-out head.
  for (const [label, mutatedHtml] of [
    [
      'canonical inside div within head (HTML5 parser closes head and moves div into body)',
      `<!doctype html><html><head>${headInner.replace(canonicalTag, '')}<div>${canonicalTag}</div></head><body></body></html>`,
    ],
    [
      'wrong canonical',
      validHtml.replace('href="https://supplier.example/contact"', 'href="https://wrong.example/"'),
    ],
    ['missing canonical', validHtml.replace(canonicalTag, '')],
    [
      'missing hreflang language',
      validHtml.replace(
        '<link rel="alternate" hreflang="zh" href="https://supplier.example/zh/contact" />',
        '',
      ),
    ],
    [
      'wrong x-default',
      validHtml.replace(
        'hreflang="x-default" href="https://supplier.example/contact"',
        'hreflang="x-default" href="https://supplier.example/zh/contact"',
      ),
    ],
    ['wrong og:locale', validHtml.replace('content="es_419"', 'content="en_US"')],
    ['wrong og:locale:alternate', validHtml.replace('content="zh_Hans_CN"', 'content="es_419"')],
    ['missing og:image', validHtml.replace(ogImageTag, '')],
    [
      'wrong twitter:image',
      validHtml.replace(
        twitterImageTag,
        '<meta name="twitter:image" content="https://supplier.example/wrong.png" />',
      ),
    ],
    [
      'wrong icon',
      validHtml.replace(
        'href="https://cdn.supplier.example/favicon.ico?v=2&amp;theme=dark"',
        'href="/wrong-icon.svg"',
      ),
    ],
    ['commented-out canonical', validHtml.replace(canonicalTag, `<!-- ${canonicalTag} -->`)],
    [
      'template-wrapped og:image',
      validHtml.replace(ogImageTag, `<template>${ogImageTag}</template>`),
    ],
    [
      'template-wrapped og:locale',
      validHtml.replace(ogLocaleTag, `<template>${ogLocaleTag}</template>`),
    ],
    [
      'nested template-wrapped canonical',
      validHtml.replace(canonicalTag, `<template><template>${canonicalTag}</template></template>`),
    ],
    [
      'script raw-text og:image',
      validHtml.replace(ogImageTag, `<script>const s = '${ogImageTag}';</script>`),
    ],
    ['style raw-text icon', validHtml.replace(iconTag, `<style>/* ${iconTag} */</style>`)],
    [
      'noscript-wrapped twitter:image',
      validHtml.replace(twitterImageTag, `<noscript>${twitterImageTag}</noscript>`),
    ],
    [
      'body-placed canonical',
      `<!doctype html><html><head>${headInner.replace(canonicalTag, '')}</head><body>${canonicalTag}</body></html>`,
    ],
    [
      'body-placed og:locale',
      `<!doctype html><html><head>${headInner.replace(ogLocaleTag, '')}</head><body>${ogLocaleTag}</body></html>`,
    ],
    ['missing head element', `<!doctype html><html><body>${headInner}</body></html>`],
    [
      'commented-out head element',
      `<!doctype html><html><!-- <head>${headInner}</head> --><body></body></html>`,
    ],
  ]) {
    await expect(validateHtml(mutatedHtml), label).rejects.toThrow();
  }

  // Negative: empty or whitespace-only ogLocale in config + matching empty/whitespace HTML meta must fail.
  for (const [label, emptyLocaleTable, emptyHtml] of [
    [
      'empty og:locale config and meta',
      { ...localeTable, 'es-419': { ...localeTable['es-419'], ogLocale: '' } },
      validHtml.replace('content="es_419"', 'content=""'),
    ],
    [
      'whitespace og:locale config and meta',
      { ...localeTable, 'es-419': { ...localeTable['es-419'], ogLocale: '   ' } },
      validHtml.replace('content="es_419"', 'content="   "'),
    ],
    [
      'empty og:locale:alternate config and meta',
      { ...localeTable, zh: { ...localeTable.zh, ogLocale: '' } },
      validHtml.replace('content="zh_Hans_CN"', 'content=""'),
    ],
    [
      'whitespace og:locale:alternate config and meta',
      { ...localeTable, zh: { ...localeTable.zh, ogLocale: '   ' } },
      validHtml.replace('content="zh_Hans_CN"', 'content="   "'),
    ],
  ] as const) {
    await expect(
      validateHtml(emptyHtml, { ...ctx, localeTable: emptyLocaleTable }),
      label,
    ).rejects.toThrow();
  }

  // Negative: fixed visited path disagrees when the shared canonical helper and rendered HTML both omit the non-default locale prefix.
  const brokenCanonical = (language: string, pageKey: string) =>
    pageKey === 'privacy' ? `${baseUrl}/privacy` : canonical(language, pageKey);
  const brokenPrivacyHtml = [
    '<!doctype html><html><head>',
    '<link rel="canonical" href="https://supplier.example/privacy" />',
    '<link rel="alternate" hreflang="es-419" href="https://supplier.example/privacy" />',
    '<link rel="alternate" hreflang="zh" href="https://supplier.example/privacy" />',
    '<link rel="alternate" hreflang="x-default" href="https://supplier.example/privacy" />',
    '<meta property="og:locale" content="zh_Hans_CN" />',
    '<meta property="og:locale:alternate" content="es_419" />',
    ogImageTag,
    twitterImageTag,
    iconTag,
    '</head><body></body></html>',
  ].join('');
  await expect(
    validateHtml(brokenPrivacyHtml, {
      ...ctx,
      path: '/zh/privacy',
      locale: 'zh',
      key: 'privacy',
      canonical: brokenCanonical,
    }),
    'shared canonical helper and rendered declaration both missing non-default locale prefix for visited path',
  ).rejects.toThrow(/canonical pathname/);
});

test('configured contact methods, logo and social links render; unconfigured ones stay absent', async ({
  page,
  site,
}) => {
  const { contact, social, brandAssets, name } = site.site;
  const digits = (value: string) => value.replace(/\D/g, '');
  for (const locale of site.locales) {
    await page.goto(contactPath(site, locale));
    const main = page.getByRole('main');
    // The contact details block exists only when a method is configured (a heading and links).
    const details = main.getByRole('region', {
      name: site.messages(locale).contact.panel.contactTitle,
      exact: true,
    });
    const address = Object.values(site.site.company?.location ?? {}).some(Boolean);
    await expect(details).toHaveCount(
      contact.email || contact.phone || contact.whatsapp || address ? 1 : 0,
    );
    if (contact.email)
      // Scoped to the contact details: the form's fallback line repeats the mailbox and
      // would otherwise hide a missing contact method.
      await expect(details.getByRole('link', { name: contact.email, exact: true })).toHaveAttribute(
        'href',
        `mailto:${contact.email}`,
      );
    else await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
    const phone = main.locator('a[href^="tel:"]');
    if (contact.phone) {
      await expect(phone).toHaveText(contact.phone);
      expect(digits((await phone.getAttribute('href'))!)).toBe(digits(contact.phone));
    } else await expect(phone).toHaveCount(0);
    const whatsapp = main.locator('a[href^="https://wa.me/"]');
    if (contact.whatsapp) {
      await expect(whatsapp).toContainText(contact.whatsapp);
      // wa.me takes the international number as bare digits.
      await expect(whatsapp).toHaveAttribute('href', `https://wa.me/${digits(contact.whatsapp)}`);
    } else await expect(whatsapp).toHaveCount(0);

    const logo = page.getByRole('banner').getByRole('img', { name, exact: true });
    if (brandAssets.logo?.status === 'ready') {
      await expect(logo).toHaveAttribute('src', brandAssets.logo.horizontal);
      // The configured file must actually be served, not just referenced.
      await expect
        .poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBeGreaterThan(0);
    } else {
      // Like the reference site, a header without a configured logo shows no brand at all.
      await expect(page.getByRole('banner').getByRole('img')).toHaveCount(0);
      await expect(page.getByRole('banner').locator('.brand')).toHaveCount(0);
    }

    const footer = page.getByRole('contentinfo');
    const t = site.messages(locale);
    const footerNav = footer.getByRole('navigation', {
      name: t.accessibility.footerNavigation,
    });
    const socialColumn = footerNav.locator(':scope > div', {
      has: page.getByRole('heading', { level: 2, name: t.footer.columns.social, exact: true }),
    });
    const configuredSocial = Object.entries(social).filter(([, href]) => Boolean(href));
    const newTab = t.accessibility.opensInNewTab;
    for (const [network, href] of configuredSocial) {
      const link = socialColumn.locator(`a[href="${href}"]`);
      await expect(link).toHaveCount(1);
      await expect(link).toHaveAttribute('rel', /noopener/);
      // Read as the network's name; the arrow is decorative and the new tab is announced.
      await expect(link).toHaveAccessibleName(
        `${socialNames[network as keyof typeof socialNames]} (${newTab})`,
      );
    }
    // Scope external link count to the social column so compliance or brand external links elsewhere in the footer are allowed.
    await expect(socialColumn).toHaveCount(configuredSocial.length > 0 ? 1 : 0);
    await expect(socialColumn.locator('a[href^="http"]')).toHaveCount(configuredSocial.length);
    // The footer names the company and lists each configured way to reach it, like the
    // reference site; the Social column exists only when a network is configured.
    const company = site.site.company;
    const brandName = company?.name?.trim() || name;
    await expect(footer.getByText(brandName, { exact: true })).toBeVisible();
    await expect(footer).toContainText(`© ${new Date().getUTCFullYear()} ${brandName}`);
    const footerContact = footer.locator('address');
    if (contact.email)
      await expect(footerContact.getByRole('link', { name: contact.email })).toHaveAttribute(
        'href',
        `mailto:${contact.email}`,
      );
    await expect(footerContact.locator('a[href^="tel:"]')).toHaveCount(contact.phone ? 1 : 0);
    await expect(footerContact.locator('a[href^="https://wa.me/"]')).toHaveCount(
      contact.whatsapp ? 1 : 0,
    );
    const footerAddress = [
      company?.location?.address,
      company?.location?.city,
      company?.location?.country,
    ]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(', ');
    if (footerAddress) await expect(footerContact).toContainText(footerAddress);
    if (!contact.email && !contact.phone && !contact.whatsapp && !footerAddress)
      await expect(footerContact).toHaveCount(0);
    // Every contact line carries its icon.
    else
      await expect(footerContact.locator('svg')).toHaveCount(
        await footerContact.locator('a, p').count(),
      );
    const columns = site.messages(locale).footer.columns;
    await expect(footer.getByRole('heading', { level: 2 })).toHaveText([
      columns.navigation,
      columns.support,
      ...(Object.values(social).some(Boolean) ? [columns.social] : []),
    ]);
  }
});

test('unknown routes give localized 404 recovery rather than false business pages', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const home = site.pathFor(locale, 'home');
    const notFound = site.messages(locale).errors.notFound;
    const response = await page.goto(`${home === '/' ? '' : home}/missing-offering`);
    expect(response?.status()).toBe(404);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(notFound.title);
    const contact = page.locator('main').getByRole('link', {
      name: site.messages(locale).footer.sections.navigation.contact,
      exact: true,
    });
    await expect(contact).toHaveAttribute('href', contactPath(site, locale));
    const goHome = page.getByRole('link', { name: notFound.goHome });
    expect((await goHome.boundingBox())!.height).toBe(40);
    expect((await contact.boundingBox())!.height).toBe(40);
    // Centred like the reference site: the title and the pair of buttons share the page's middle.
    const middle = page.viewportSize()!.width / 2;
    const title = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    expect(Math.abs(title.x + title.width / 2 - middle)).toBeLessThan(2);
    const first = (await goHome.boundingBox())!;
    const last = (await contact.boundingBox())!;
    expect(Math.abs((first.x + last.x + last.width) / 2 - middle)).toBeLessThan(2);
    await expect(contact).toHaveClass(/\boutline\b/);
    await goHome.click();
    await expect(page).toHaveURL(home);
    await page.goto(`${home === '/' ? '' : home}/missing-offering`);
    await contact.click();
    await expect(page).toHaveURL(contactPath(site, locale));
  }
});

test('language switcher on 404 pages goes to the target homepage without query or hash across desktop, mobile and no-JS', async ({
  page,
  browser,
  baseURL,
  site,
}) => {
  const missingPath = (locale: Locale) => {
    const home = site.pathFor(locale, 'home');
    return `${home === '/' ? '' : home}/missing-offering?foo=bar#baz`;
  };

  if (site.locales.length === 1) {
    const only = homeLocale(site);
    const response = await page.goto(missingPath(only));
    expect(response?.status()).toBe(404);
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex,nofollow');
    await expect(page.locator('[data-language-suggestion]')).toHaveCount(0);
    await expect(page.locator('[data-language-menu], .mobile-language')).toHaveCount(0);
    await expect(page.locator('[data-locale-link]')).toHaveCount(0);
    return;
  }

  for (const from of site.locales) {
    for (const to of site.locales) {
      if (from === to) continue;
      const targetHome = site.pathFor(to, 'home');

      // Desktop with JS enabled: clean homepage navigation + remember preferred locale.
      await page.setViewportSize({ width: 1280, height: 720 });
      const desktopRes = await page.goto(missingPath(from));
      expect(desktopRes?.status(), `${from}->${to} desktop initial 404`).toBe(404);
      await expect(page.locator('meta[name=robots]')).toHaveAttribute(
        'content',
        'noindex,nofollow',
      );
      await expect(page.locator('[data-language-suggestion]')).toHaveCount(0);
      await page.evaluate(() => localStorage.removeItem('preferred-locale'));
      await openLanguages(page, site);
      const desktopLink = languageLink(page, site, to);
      await expect(desktopLink).toHaveAttribute('href', targetHome);
      const [desktopNav] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().isNavigationRequest() && res.request().frame() === page.mainFrame(),
        ),
        desktopLink.click(),
      ]);
      expect(desktopNav.status(), `${from}->${to} desktop switch 200`).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', to);
      const desktopUrl = new URL(page.url());
      expect(desktopUrl.pathname).toBe(targetHome);
      expect(desktopUrl.search).toBe('');
      expect(desktopUrl.hash).toBe('');
      expect(await page.evaluate(() => localStorage.getItem('preferred-locale'))).toBe(to);

      // Mobile drawer with JS enabled: clean homepage navigation + remember preferred locale.
      await page.setViewportSize({ width: 375, height: 812 });
      const mobileRes = await page.goto(missingPath(from));
      expect(mobileRes?.status(), `${from}->${to} mobile initial 404`).toBe(404);
      await expect(page.locator('meta[name=robots]')).toHaveAttribute(
        'content',
        'noindex,nofollow',
      );
      await expect(page.locator('[data-language-suggestion]')).toHaveCount(0);
      await page.evaluate(() => localStorage.removeItem('preferred-locale'));
      await openLanguages(page, site);
      const mobileLink = languageLink(page, site, to);
      await expect(mobileLink).toHaveAttribute('href', targetHome);
      const [mobileNav] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().isNavigationRequest() && res.request().frame() === page.mainFrame(),
        ),
        mobileLink.click(),
      ]);
      expect(mobileNav.status(), `${from}->${to} mobile switch 200`).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', to);
      const mobileUrl = new URL(page.url());
      expect(mobileUrl.pathname).toBe(targetHome);
      expect(mobileUrl.search).toBe('');
      expect(mobileUrl.hash).toBe('');
      expect(await page.evaluate(() => localStorage.getItem('preferred-locale'))).toBe(to);

      // JS disabled: server-rendered href navigates directly to target homepage (desktop & mobile).
      const noJsContext = await browser.newContext({ javaScriptEnabled: false, baseURL });
      try {
        const noJsPage = await noJsContext.newPage();
        await noJsPage.setViewportSize({ width: 1280, height: 720 });
        const noJsDesktopRes = await noJsPage.goto(missingPath(from));
        expect(noJsDesktopRes?.status(), `${from}->${to} no-JS desktop initial 404`).toBe(404);
        await languageTrigger(noJsPage, site, from).click();
        const noJsDesktopLink = languageLink(noJsPage, site, to);
        await expect(noJsDesktopLink).toHaveAttribute('href', targetHome);
        const [noJsDesktopNav] = await Promise.all([
          noJsPage.waitForResponse(
            (res) =>
              res.request().isNavigationRequest() && res.request().frame() === noJsPage.mainFrame(),
          ),
          noJsDesktopLink.click(),
        ]);
        expect(noJsDesktopNav.status(), `${from}->${to} no-JS desktop switch 200`).toBe(200);
        await expect(noJsPage.locator('html')).toHaveAttribute('lang', to);
        const noJsDesktopUrl = new URL(noJsPage.url());
        expect(noJsDesktopUrl.pathname).toBe(targetHome);
        expect(noJsDesktopUrl.search).toBe('');
        expect(noJsDesktopUrl.hash).toBe('');

        await noJsPage.setViewportSize({ width: 375, height: 812 });
        const noJsMobileRes = await noJsPage.goto(missingPath(from));
        expect(noJsMobileRes?.status(), `${from}->${to} no-JS mobile initial 404`).toBe(404);
        await noJsPage.getByRole('banner').locator('[data-mobile-fallback] > summary').click();
        await languageTrigger(noJsPage, site, from).click();
        const noJsMobileLink = languageLink(noJsPage, site, to);
        await expect(noJsMobileLink).toHaveAttribute('href', targetHome);
        const [noJsMobileNav] = await Promise.all([
          noJsPage.waitForResponse(
            (res) =>
              res.request().isNavigationRequest() && res.request().frame() === noJsPage.mainFrame(),
          ),
          noJsMobileLink.click(),
        ]);
        expect(noJsMobileNav.status(), `${from}->${to} no-JS mobile switch 200`).toBe(200);
        await expect(noJsPage.locator('html')).toHaveAttribute('lang', to);
        const noJsMobileUrl = new URL(noJsPage.url());
        expect(noJsMobileUrl.pathname).toBe(targetHome);
        expect(noJsMobileUrl.search).toBe('');
        expect(noJsMobileUrl.hash).toBe('');
      } finally {
        await noJsContext.close();
      }
    }
  }
});

test('locale switch preserves route, query, hash and unsent buyer fields', async ({
  page,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site');
  await page.goto(`${contactPath(site, first)}?utm_source=locale-test#inquiry`);
  await dismissConsent(page, site);
  await page.getByLabel(form(site, first).fullName, { exact: true }).fill('Alex Buyer');
  await page.getByLabel(form(site, first).email, { exact: true }).fill('alex+quote@example.test');
  await page
    .getByLabel(messageLabel(site, first), { exact: true })
    .fill('Keep this inquiry\nwith its second line.');
  await switchLanguage(page, site, second!);
  await expect(page).toHaveURL(`${contactPath(site, second!)}?utm_source=locale-test#inquiry`);
  await expect(page.getByLabel(form(site, second!).fullName, { exact: true })).toHaveValue(
    'Alex Buyer',
  );
  await expect(page.getByLabel(form(site, second!).email, { exact: true })).toHaveValue(
    'alex+quote@example.test',
  );
  await expect(page.getByLabel(messageLabel(site, second!), { exact: true })).toHaveValue(
    'Keep this inquiry\nwith its second line.',
  );
  await switchLanguage(page, site, first);
  await expect(page.getByLabel(form(site, first).fullName, { exact: true })).toHaveValue(
    'Alex Buyer',
  );
});

test('theme and granular consent persist, reopen withdraws and cross-tab changes sync', async ({
  page,
  context,
  site,
}) => {
  const first = homeLocale(site);
  const other = secondLocale(site) ?? first;
  const t = site.messages(first);
  const siblingTitle = site.messages(other).cookie.title;
  await page.goto('/');
  await page.getByRole('button', { name: t.cookie.customize, exact: true }).click();
  await page.getByRole('checkbox', { name: t.cookie.analytics, exact: true }).check();
  await page.getByRole('button', { name: t.cookie.saveChoices, exact: true }).click();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('cookie-consent')!).consent),
  ).toEqual({ necessary: true, analytics: true, advertising: false });
  await themeButton(page, site, first, 'dark').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('region', { name: t.cookie.title })).toBeHidden();
  const sibling = await context.newPage();
  await sibling.goto(site.pathFor(other, 'home'));
  await page.getByRole('button', { name: t.cookie.settings }).click();
  await expect(page.getByRole('region', { name: t.cookie.title })).toBeVisible();
  await expect(sibling.getByRole('region', { name: siblingTitle })).toBeVisible();
  await page.getByRole('button', { name: t.cookie.rejectAll, exact: true }).click();
  await expect(sibling.getByRole('region', { name: siblingTitle })).toBeHidden();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('cookie-consent')!).consent),
  ).toEqual({ necessary: true, analytics: false, advertising: false });
  await themeButton(page, site, first, 'system').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
  await sibling.close();
});

test('every language submits to the real Action and requires fresh verification', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const f = form(site, locale);
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Browser Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('browser+fixture@example.test');
    await page
      .getByLabel(messageLabel(site, locale), { exact: true })
      .fill('Actual browser → Astro Action → mocked provider boundaries.');
    const request = page.waitForRequest(
      (request) => request.url().includes('/_actions/inquiry') && request.method() === 'POST',
    );
    await submit.click();
    expect(JSON.parse((await request).postData()!).fullName).toBe('Browser Buyer');
    await expect(page.locator('[data-form-status]')).toContainText('INQ-');
    await expect(page.locator('[data-form-status] strong')).toHaveText(f.statusPrefix.success);
    await expect(page.locator('[data-form-status]')).toHaveAttribute('data-state', 'success');
    expect(await calloutColors(page)).toEqual(await toneColors(page, 'success'));
    await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('');
    await expect(submit).toBeDisabled();
    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
    await expect(submit).toBeEnabled();
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'expired-callback'
      ]!(),
    );
    await expect(submit).toBeDisabled();
    await expect(page.locator('[data-verification-status]')).toContainText(f.turnstile.expired);
  }
});

test('native validation keeps fields; verification load failure is explained without bypass', async ({
  page,
  site,
}) => {
  const f = form(site, homeLocale(site));
  const fullName = page.getByLabel(f.fullName, { exact: true });
  const email = page.getByLabel(f.email, { exact: true });
  const status = page.locator('[data-form-status]');
  await page.goto(contactPath(site, homeLocale(site)));
  await dismissConsent(page, site);
  await email.fill('not-an-email');
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  await expect(fullName).toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText(f.errors.fullName.required, { exact: true })).toBeVisible();
  await expect(page.getByText(f.errors.email.invalid, { exact: true })).toBeVisible();
  await expect(status).toContainText(f.errors.fieldSummary);
  await expect(email).toHaveValue('not-an-email');
  await fullName.fill('Valid Buyer');
  await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#fullName-error')).toBeHidden();
  await expect(page.locator('#fullName-error')).toHaveText('');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(status).toContainText(f.errors.fieldSummary);
  await email.fill('');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toBeVisible();
  await expect(page.locator('#email-error')).toHaveText(f.errors.email.required);
  await page.locator('#website').evaluate((el: HTMLInputElement) => {
    el.value = 'https://spam.example';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toHaveText(f.errors.email.required);
  await expect(status).toContainText(f.errors.fieldSummary);
  await email.fill('+buyer@example.test');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toBeVisible();
  await expect(page.locator('#email-error')).toHaveText(f.errors.email.invalid);
  await expect(status).toContainText(f.errors.fieldSummary);
  await email.fill('buyer@localhost');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toBeVisible();
  await expect(page.locator('#email-error')).toHaveText(f.errors.email.invalid);
  await expect(status).toContainText(f.errors.fieldSummary);
  await email.fill('buyer@example.test');
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toBeHidden();
  await expect(page.locator('#email-error')).toHaveText('');
  await expect(status).toHaveText('');
  await expect(status).not.toHaveAttribute('data-state');
  await page.unroute('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
  await page.route(
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    (route) => route.abort(),
  );
  await page.reload();
  await expect(page.locator('[data-verification-status]')).toHaveText(f.turnstile.loadFailed);
  await expect(page.getByRole('button', { name: f.submit, exact: true })).toBeDisabled();
});

test('no-JS content, legal links, and secure fallback remain readable', async ({
  browser,
  baseURL,
  site,
}) => {
  const locale = secondLocale(site) ?? homeLocale(site);
  const f = form(site, locale);
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
  const page = await context.newPage();
  await page.goto(contactPath(site, locale));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    site.pageContent(locale, 'contact').metadata.title,
  );
  // Playwright's text engine deliberately skips noscript descendants even when
  // scripting is disabled; assert the actual rendered fallback element instead.
  await expect(page.locator('noscript .fallback > p').first()).toHaveText(f.noJsExplanation);
  await expect(page.locator('noscript .fallback')).toBeVisible();
  await expect(page.getByRole('button', { name: f.submit })).toBeDisabled();
  // Nothing claims the check is broken, and the no-JS notice comes before the fields.
  await expect(page.locator('[data-verification-status]')).toHaveText('');
  expect(
    await page
      .locator('noscript:has(.fallback)')
      .first()
      .evaluate((notice) =>
        Boolean(
          notice.compareDocumentPosition(document.querySelector('form[data-inquiry-form]')!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ),
  ).toBe(true);
  // Script-only footer controls are not offered when they cannot work.
  await expect(
    page.getByRole('button', { name: site.messages(locale).cookie.settings }),
  ).toBeHidden();
  await expect(page.locator('[data-theme-switcher]')).toBeHidden();
  // Without scripts, no theme is forced so the OS color scheme applies.
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  // Without the form, a configured mailbox is the way to reach the business.
  const email = site.site.contact.email;
  if (email) {
    await expect(page.locator('noscript .fallback a[href^="mailto:"]')).toHaveCount(1);
    await expect(page.locator('noscript .fallback a[href^="mailto:"]')).toHaveAttribute(
      'href',
      `mailto:${email}`,
    );
  } else await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  // The language menu and the phone menu still open as native disclosures.
  const t = site.messages(locale);
  if (site.locales.length > 1) {
    await languageTrigger(page, site, locale).click();
    await expect(languageLink(page, site, homeLocale(site))).toBeVisible();
    await languageTrigger(page, site, locale).click();
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('banner').locator('[data-mobile-fallback] > summary').click();
  const phoneMenu = page.getByRole('navigation', { name: t.accessibility.mobileNavigation });
  await expect(
    phoneMenu.getByRole('link', { name: t.navigation.contactSales, exact: true }),
  ).toBeVisible();
  await page.getByRole('banner').locator('[data-mobile-fallback] > summary').click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page
    .getByRole('link', { name: site.messages(locale).footer.sections.support.privacy, exact: true })
    .first()
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    site.pageContent(locale, 'privacy').metadata.title,
  );
  await context.close();
});

test('contact pages reflow on phones without horizontal scrolling', async ({ page, site }) => {
  // 320px is the WCAG 1.4.10 reflow width; the fixture widget is as wide as real Turnstile.
  for (const locale of site.locales) {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await expect(page.getByRole('button', { name: '[Test] Complete verification' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  const locale = homeLocale(site);
  const t = site.messages(locale);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const privacyNotice = page.locator('.privacy-notice');
  const expectedNoticeText = expectedPrivacyNoticeText(site, locale);
  expect(expectedNoticeText.trim().length).toBeGreaterThan(0);
  await expect(privacyNotice).toBeVisible();
  await expect(privacyNotice).toHaveText(expectedNoticeText);
  const expectedLinks = expectedPrivacyNoticeLinks(site, locale);
  const privacyLinks = privacyNotice.locator('a');
  await expect(privacyLinks).toHaveCount(expectedLinks.length);
  await expect(privacyLinks).toHaveText(expectedLinks.map((link) => link.name));
  for (const [index, expected] of expectedLinks.entries()) {
    await expect(privacyLinks.nth(index)).toHaveAttribute('href', expected.href);
  }
  // In-site links and buttons carry no external-link arrow; only new-tab social links do.
  await expect(page.locator('[data-submit]')).toHaveText(t.inquiry.form.submit);
});

test('a long company email fits phone widths, the widget fits its column, and the contact details come before the form', async ({
  page,
  site,
}) => {
  await withLongCompanyEmail(page, site);
  for (const width of [320, 375]) {
    for (const locale of site.locales) {
      const path = contactPath(site, locale);
      await page.setViewportSize({ width, height: 812 });
      await page.goto(path);
      await dismissConsent(page, site);
      await expect(page.locator('.contact-methods a')).toHaveText(longEmail);
      await expect(page.locator('[data-turnstile] button')).toHaveCount(1);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${path} at ${width}px`,
      ).toBe(true);
      // The 300px widget only when its column fits it; compact on narrower phones (320px).
      const slot = await page
        .locator('[data-turnstile]')
        .evaluate((element) => element.clientWidth);
      const size = await page.evaluate(
        () =>
          (window as unknown as { __turnstileOptions: { size?: string } }).__turnstileOptions.size,
      );
      expect(size, `${path} at ${width}px, ${slot}px column`).toBe(
        slot < 300 ? 'compact' : undefined,
      );
      if (width === 320) expect(size).toBe('compact');
    }
  }
  // Phone: page text, then the contact details, then the form; Tab follows the same order.
  const f = form(site, homeLocale(site));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(contactPath(site, homeLocale(site)));
  await dismissConsent(page, site);
  const fullName = page.getByLabel(f.fullName, { exact: true });
  const detailsEmail = page.locator('.contact-methods a');
  const title = page.getByRole('heading', { level: 1 });
  expect((await title.boundingBox())!.y).toBeLessThan((await detailsEmail.boundingBox())!.y);
  expect((await detailsEmail.boundingBox())!.y).toBeLessThan((await fullName.boundingBox())!.y);
  const order: string[] = [];
  for (let presses = 0; presses < 40 && order.length < 2; presses++) {
    await page.keyboard.press('Tab');
    if (await fullName.evaluate((field) => field === document.activeElement)) order.push('form');
    if (await detailsEmail.evaluate((link) => link === document.activeElement))
      order.push('details');
  }
  expect(order).toEqual(['details', 'form']);
  // Wide screens: text and details on the left, the form on the right, both starting at the top.
  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await detailsEmail.boundingBox())!.x).toBeLessThan((await fullName.boundingBox())!.x);
  const formTop = (await page.locator('#inquiry').boundingBox())!.y;
  expect(Math.abs(formTop - (await title.boundingBox())!.y)).toBeLessThan(2);
});

test('the sticky header marks the current page, offers contact as a button, and links and buttons react to hover', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  const look = (target: ReturnType<Page['locator']>) =>
    target.evaluate((element) => {
      const style = getComputedStyle(element);
      return { color: window.rgba(style.color).join(), underline: style.textDecorationLine };
    });
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);
  await page.mouse.move(0, 0);
  await settled(page);
  const current = { color: await tokenColor(page, '--foreground'), underline: 'underline' };
  const hovered = { color: await tokenColor(page, '--foreground'), underline: 'none' };
  const other = { color: await tokenColor(page, '--muted-foreground'), underline: 'none' };
  expect(current.color).not.toBe(other.color);
  // Sticky like the reference site: 64px, a translucent background, and it stays on top.
  const banner = page.getByRole('banner');
  expect((await banner.boundingBox())!.height).toBe(65);
  expect(
    await banner.evaluate((header) => window.rgba(getComputedStyle(header).backgroundColor)[3]),
  ).toBeLessThan(255);
  await expect(banner).toHaveCSS('position', 'sticky');
  await expect(banner).toHaveCSS('top', '0px');
  await expect(banner).toHaveCSS('backdrop-filter', 'blur(12px)');
  // The current item uses foreground colour and an underline; inactive items are grey without one.
  // A submenu trigger whose configured links include `home` is an active parent section rather than
  // an inactive item, while `aria-current="page"` remains strictly on the current link.
  const homeActiveMenuKeys = new Set(
    site.navMenus
      .filter((menu) =>
        menu.groups.some((group) =>
          group.links.some((link) => 'page' in link && link.page === 'home'),
        ),
      )
      .map((menu) => menu.key),
  );
  const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
  const currentItem = nav.locator(':scope > ul > li > a[aria-current="page"]');
  await expect(currentItem).toHaveAttribute('href', site.pathFor(locale, 'home'));
  expect(await look(currentItem)).toEqual(current);
  const otherItems = await nav
    .locator(':scope > ul > li > :is(a, button):not([aria-current])')
    .all();
  let inactiveCount = 0;
  for (const item of otherItems) {
    const name = (await item.textContent())!.trim();
    const triggerKey = await item.getAttribute('data-nav-trigger');
    const isActiveParent = triggerKey !== null && homeActiveMenuKeys.has(triggerKey);
    if (isActiveParent) {
      await expect(item).toHaveAttribute('data-active-section', 'true');
      expect(await look(item), `${name} active parent`).toEqual(current);
    } else {
      inactiveCount += 1;
      await expect(item).not.toHaveAttribute('data-active-section');
      expect(await look(item), name).toEqual(other);
    }
    // Hover darkens an inactive sibling without an underline (and keeps an active parent's
    // underline), while the current item keeps its underline so the active page cue is never hidden.
    await item.hover();
    await settled(page);
    expect(await look(item), `${name} hovered`).toEqual(isActiveParent ? current : hovered);
    expect(await look(currentItem), `current while ${name} is hovered`).toEqual({
      color: other.color,
      underline: 'underline',
    });
    await page.mouse.move(0, 300);
    await page.keyboard.press('Escape');
    await settled(page);
  }
  if (test.info().project.name === 'derived') {
    expect(inactiveCount, 'derived project must exercise inactive main nav items').toBeGreaterThan(
      0,
    );
  }
  // Contact is the brand-coloured button, not a navigation link.
  const cta = banner.getByRole('link', { name: t.navigation.contactSales, exact: true });
  await expect(cta).toHaveAttribute('href', contactPath(site, locale));
  await expect(
    nav.locator(`:scope > ul > li > a[href="${contactPath(site, locale)}"]`),
  ).toHaveCount(0);
  expect(
    await cta.evaluate((link) => window.rgba(getComputedStyle(link).backgroundColor).join()),
  ).toBe(await tokenColor(page, '--button-primary-bg'));
  expect((await cta.boundingBox())!.height).toBe(32);
  if (site.locales.length > 1) {
    const trigger = languageTrigger(page, site, locale);
    expect(await look(trigger)).toEqual(other);
    await trigger.hover();
    await settled(page);
    expect(await look(trigger)).toEqual(hovered);
    await page.mouse.move(0, 300);
  }
  // A configured logo gives hover feedback without an underline.
  const brand = banner.locator('a.brand');
  if (await brand.count()) {
    await brand.hover();
    expect((await look(brand)).underline).toBe('none');
  }

  const contrast = async (selector: string) => {
    const { background, fg, bg } = await page.locator(selector).evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        fg: window.rgba(style.color),
        bg: window.rgba(style.backgroundColor),
      };
    });
    return { background, ratio: contrastRatio(fg, bg) };
  };
  const home = site.pathFor(locale, 'home');
  await page.goto(`${home === '/' ? '' : home}/missing-offering`);
  for (const theme of ['light', 'dark']) {
    await themeButton(page, site, locale, theme as Theme).click();
    for (const name of [t.errors.notFound.goHome, t.footer.sections.navigation.contact]) {
      const button = page.locator('main').getByRole('link', { name, exact: true });
      await page.mouse.move(0, 0);
      await settled(page);
      const resting = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
      await button.hover();
      await settled(page);
      const hovered = await contrast(`.not-found-actions a:hover`);
      expect(hovered.background, `${theme} ${name}`).not.toBe(resting);
      expect(hovered.ratio, `${theme} ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('current-page navigation indicators use non-color cues across themes, hover, focus, mobile and forced colors', async ({
  page,
  browser,
  site,
  baseURL,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  const desktopStyle = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        fontWeight: Number(style.fontWeight),
        decorationLine: style.textDecorationLine,
        decorationThickness: style.textDecorationThickness,
        decorationColor: window.rgba(style.textDecorationColor),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
      };
    });
  const mobileStyle = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        fontWeight: Number(style.fontWeight),
        borderLeftStyle: style.borderLeftStyle,
        borderLeftWidth: style.borderLeftWidth,
        borderLeftColor: window.rgba(style.borderLeftColor),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
      };
    });
  const tabTo = async (scope: ReturnType<Page['locator']>, target: ReturnType<Page['locator']>) => {
    const maxSteps = await scope.evaluate((root) => {
      const selector =
        'a[href], button:not([disabled]), summary, input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      return [...root.querySelectorAll<HTMLElement>(selector)].filter(
        (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden',
      ).length;
    });
    for (let step = 0; step < Math.max(maxSteps, 1); step++) {
      await page.keyboard.press('Tab');
      if (await target.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(target).toBeFocused();
  };

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);

  for (const theme of ['light', 'dark'] as const) {
    await themeButton(page, site, locale, theme).click();
    await page.mouse.move(0, 0);
    await settled(page);

    const banner = page.getByRole('banner');
    expect((await banner.boundingBox())!.height, `${theme} header height`).toBe(65);
    const pageBg = await page.evaluate(() =>
      window.rgba(getComputedStyle(document.documentElement).backgroundColor),
    );
    const nav = banner.getByRole('navigation', { name: t.accessibility.mainNavigation });
    const currentItem = nav.locator(':scope > ul > li > a[aria-current="page"]');
    const resting = await desktopStyle(currentItem);
    expect(resting.decorationLine, `${theme} desktop active underline`).toBe('underline');
    expect(resting.decorationThickness, `${theme} desktop active thickness`).toBe('2px');
    expect(resting.fontWeight, `${theme} desktop active weight`).toBe(600);
    expect(
      contrastRatio(resting.decorationColor, pageBg),
      `${theme} desktop active underline contrast`,
    ).toBeGreaterThanOrEqual(3);

    // Hovering the active item itself keeps its underline and weight.
    await currentItem.hover();
    await settled(page);
    const selfHovered = await desktopStyle(currentItem);
    expect(selfHovered.decorationLine, `${theme} self-hover underline`).toBe('underline');
    expect(selfHovered.decorationThickness, `${theme} self-hover thickness`).toBe('2px');
    expect(selfHovered.fontWeight, `${theme} self-hover weight`).toBe(600);

    // Hovering sibling items must not remove or hide the active underline; truly inactive siblings
    // stay un-underlined at weight 500, while submenu triggers configured with `home` keep their
    // active-section underline at weight 600 without claiming `aria-current`.
    const homeActiveMenuKeys = new Set(
      site.navMenus
        .filter((menu) =>
          menu.groups.some((group) =>
            group.links.some((link) => 'page' in link && link.page === 'home'),
          ),
        )
        .map((menu) => menu.key),
    );
    const siblings = await nav
      .locator(':scope > ul > li > :is(a, button):not([aria-current])')
      .all();
    for (const sibling of siblings) {
      const triggerKey = await sibling.getAttribute('data-nav-trigger');
      const isActiveParent = triggerKey !== null && homeActiveMenuKeys.has(triggerKey);
      if (isActiveParent) {
        await expect(sibling).toHaveAttribute('data-active-section', 'true');
        await expect(sibling).not.toHaveAttribute('aria-current');
      } else {
        await expect(sibling).not.toHaveAttribute('data-active-section');
      }
      await sibling.hover();
      await settled(page);
      const siblingLook = await desktopStyle(sibling);
      if (isActiveParent) {
        expect(siblingLook.decorationLine, `${theme} hovered active parent underline`).toBe(
          'underline',
        );
        expect(siblingLook.decorationThickness, `${theme} hovered active parent thickness`).toBe(
          '2px',
        );
        expect(siblingLook.fontWeight, `${theme} hovered active parent weight`).toBe(600);
      } else {
        expect(siblingLook.decorationLine, `${theme} hovered sibling underline`).toBe('none');
        expect(siblingLook.fontWeight, `${theme} hovered sibling weight`).toBe(500);
      }
      const activeDuringSiblingHover = await desktopStyle(currentItem);
      expect(
        activeDuringSiblingHover.decorationLine,
        `${theme} active underline during sibling hover`,
      ).toBe('underline');
      expect(activeDuringSiblingHover.decorationThickness).toBe('2px');
      expect(
        contrastRatio(activeDuringSiblingHover.decorationColor, pageBg),
        `${theme} active underline contrast during sibling hover`,
      ).toBeGreaterThanOrEqual(3);
      await page.mouse.move(0, 300);
      await page.keyboard.press('Escape');
      await settled(page);
    }

    // Keyboard focus outline stays distinct from the active underline.
    await page.locator('.skip-link').focus();
    await tabTo(banner, currentItem);
    const focused = await desktopStyle(currentItem);
    expect(focused.decorationLine, `${theme} focused active underline`).toBe('underline');
    expect(focused.outlineStyle, `${theme} focused active outline style`).toBe('solid');
    expect(focused.outlineWidth, `${theme} focused active outline width`).toBe('2px');
    await currentItem.evaluate((el) => (el as HTMLElement).blur());
  }

  // Submenu active link indicators (derived site configures navMenus).
  const firstMenuIndex = site.navMenus.findIndex((menu) =>
    menu.groups.some((group) => group.links.some((link) => 'page' in link)),
  );
  const firstMenu = firstMenuIndex >= 0 ? site.navMenus[firstMenuIndex] : undefined;
  const firstMenuPage = firstMenu?.groups
    .flatMap((group) => group.links)
    .find((link): link is { page: Site['pages'][number]['key'] } => 'page' in link);
  if (firstMenu && firstMenuPage) {
    const labels = site.menuLabels(locale, firstMenu);
    const expectedHref = site.pathFor(locale, firstMenuPage.page);
    await page.goto(expectedHref);
    await dismissConsent(page, site);
    const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
    const trigger = nav.getByRole('button', { name: labels.label, exact: true });
    const panel = page.locator(`#${await trigger.getAttribute('aria-controls')}`);
    await trigger.click();
    await expect(panel).toBeVisible();
    const activeSubLinks = await panel
      .locator(`.nav-sub-link[aria-current="page"][href="${expectedHref}"]`)
      .all();
    expect(activeSubLinks.length, 'desktop submenu active link count').toBeGreaterThan(0);
    for (const activeSubLink of activeSubLinks) {
      const activeSubText = activeSubLink.locator('> span:first-child');
      await expect(activeSubLink).toBeVisible();
      const subResting = await desktopStyle(activeSubText);
      expect(subResting.decorationLine, 'desktop submenu active underline').toBe('underline');
      expect(subResting.decorationThickness, 'desktop submenu active thickness').toBe('2px');
      expect(await activeSubLink.evaluate((el) => Number(getComputedStyle(el).fontWeight))).toBe(
        600,
      );
      await activeSubLink.hover();
      await settled(page);
      const subHovered = await desktopStyle(activeSubText);
      expect(subHovered.decorationLine, 'desktop submenu active underline on hover').toBe(
        'underline',
      );
      expect(subHovered.decorationThickness).toBe('2px');
    }
  }

  // Mobile drawer (light & dark themes) and touch target height.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);
  for (const theme of ['light', 'dark'] as const) {
    await themeButton(page, site, locale, theme).click();
    await settled(page);
    await page
      .getByRole('banner')
      .getByRole('button', { name: t.accessibility.openMenu, exact: true })
      .click();
    const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    await expect(drawer).toBeVisible();
    const drawerBg = await drawer.evaluate((el) =>
      window.rgba(getComputedStyle(el).backgroundColor),
    );
    const activeMobile = drawer.locator('.mobile-nav-item[aria-current="page"]');
    const mStyle = await mobileStyle(activeMobile);
    expect(mStyle.borderLeftStyle, `${theme} mobile active border style`).toBe('solid');
    expect(mStyle.borderLeftWidth, `${theme} mobile active border width`).toBe('3px');
    expect(mStyle.fontWeight, `${theme} mobile active weight`).toBe(600);
    expect(
      (await activeMobile.boundingBox())!.height,
      `${theme} mobile touch target`,
    ).toBeGreaterThanOrEqual(44);
    expect(
      contrastRatio(mStyle.borderLeftColor, drawerBg),
      `${theme} mobile active border contrast`,
    ).toBeGreaterThanOrEqual(3);

    // Keyboard focus on mobile active link remains distinct from the left border.
    await tabTo(drawer, activeMobile);
    const mFocused = await mobileStyle(activeMobile);
    expect(mFocused.borderLeftWidth).toBe('3px');
    expect(mFocused.outlineStyle).toBe('solid');
    expect(mFocused.outlineWidth).toBe('2px');

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  }

  // Mobile submenu active link indicator.
  if (firstMenu && firstMenuPage) {
    const labels = site.menuLabels(locale, firstMenu);
    const expectedHref = site.pathFor(locale, firstMenuPage.page);
    await page.goto(expectedHref);
    await dismissConsent(page, site);
    await page
      .getByRole('banner')
      .getByRole('button', { name: t.accessibility.openMenu, exact: true })
      .click();
    const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    await expect(drawer).toBeVisible();
    const section = drawer.locator('details.mobile-group').nth(firstMenuIndex);
    await expect(section.locator(':scope > summary.mobile-nav-item')).toHaveText(labels.label);
    await section.locator(':scope > summary').click();
    const activeMobileSubs = await section
      .locator(`.mobile-sub-link[aria-current="page"][href="${expectedHref}"]`)
      .all();
    expect(activeMobileSubs.length, 'mobile submenu active link count').toBeGreaterThan(0);
    for (const activeMobileSub of activeMobileSubs) {
      await expect(activeMobileSub).toBeVisible();
      const subMobileStyle = await mobileStyle(activeMobileSub);
      expect(subMobileStyle.borderLeftStyle, 'mobile submenu active border style').toBe('solid');
      expect(subMobileStyle.borderLeftWidth, 'mobile submenu active border width').toBe('3px');
      expect(subMobileStyle.fontWeight, 'mobile submenu active weight').toBe(600);
      expect((await activeMobileSub.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await page.keyboard.press('Escape');
  }

  // No-script mobile fallback panel keeps the same 3px left accent bar.
  const noJsContext = await browser.newContext({
    baseURL,
    javaScriptEnabled: false,
    viewport: { width: 390, height: 844 },
  });
  try {
    const noJsPage = await noJsContext.newPage();
    await noJsPage.goto(site.pathFor(locale, 'home'));
    await noJsPage.locator('[data-mobile-fallback] > summary').click();
    const fallbackActive = noJsPage.locator(
      '[data-mobile-fallback-panel] .mobile-nav-item[aria-current="page"]',
    );
    await expect(fallbackActive).toBeVisible();
    const fallbackStyle = await fallbackActive.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        fontWeight: Number(style.fontWeight),
        borderLeftStyle: style.borderLeftStyle,
        borderLeftWidth: style.borderLeftWidth,
      };
    });
    expect(fallbackStyle.borderLeftStyle, 'no-JS fallback active border style').toBe('solid');
    expect(fallbackStyle.borderLeftWidth, 'no-JS fallback active border width').toBe('3px');
    expect(fallbackStyle.fontWeight, 'no-JS fallback active weight').toBe(600);
    expect((await fallbackActive.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  } finally {
    await noJsContext.close();
  }

  // Forced Colors Mode preserves desktop underline, mobile left border, and 3px focus outline.
  await page.emulateMedia({ forcedColors: 'active' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);
  const fcBanner = page.getByRole('banner');
  const fcDesktop = fcBanner
    .getByRole('navigation', { name: t.accessibility.mainNavigation })
    .locator(':scope > ul > li > a[aria-current="page"]');
  const fcDesktopStyle = await desktopStyle(fcDesktop);
  expect(fcDesktopStyle.decorationLine, 'forced-colors desktop underline').toBe('underline');
  expect(fcDesktopStyle.decorationThickness, 'forced-colors desktop thickness').toBe('2px');
  await page.locator('.skip-link').focus();
  await tabTo(fcBanner, fcDesktop);
  const fcFocused = await desktopStyle(fcDesktop);
  expect(fcFocused.outlineStyle, 'forced-colors focus outline style').toBe('solid');
  expect(fcFocused.outlineWidth, 'forced-colors focus outline width').toBe('3px');

  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole('banner')
    .getByRole('button', { name: t.accessibility.openMenu, exact: true })
    .click();
  const fcDrawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
  await expect(fcDrawer).toBeVisible();
  const fcMobileStyle = await mobileStyle(
    fcDrawer.locator('.mobile-nav-item[aria-current="page"]'),
  );
  expect(fcMobileStyle.borderLeftStyle, 'forced-colors mobile border style').toBe('solid');
  expect(fcMobileStyle.borderLeftWidth, 'forced-colors mobile border width').toBe('3px');
});

test('submenu parent triggers keep non-color active-section cues across desktop, mobile, themes, no-JS, forced colors and 404', async ({
  page,
  browser,
  site,
  baseURL,
}) => {
  expect(contrastRatio([0, 0, 255], [255, 255, 255]), 'blue on white WCAG contrast').toBeCloseTo(
    8.592,
    2,
  );
  expect(contrastRatio([0, 0, 255], [0, 0, 0]), 'blue on black WCAG contrast').toBeCloseTo(
    2.444,
    2,
  );
  const desktopLook = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        color: window.rgba(style.color).join(),
        fontWeight: Number(style.fontWeight),
        decorationLine: style.textDecorationLine,
        decorationThickness: style.textDecorationThickness,
        decorationColor: window.rgba(style.textDecorationColor),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
      };
    });
  const mobileLook = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        color: window.rgba(style.color).join(),
        fontWeight: Number(style.fontWeight),
        borderLeftStyle: style.borderLeftStyle,
        borderLeftWidth: style.borderLeftWidth,
        borderLeftColor: window.rgba(style.borderLeftColor),
        paddingLeft: style.paddingLeft,
        borderTopLeftRadius: style.borderTopLeftRadius,
        borderBottomLeftRadius: style.borderBottomLeftRadius,
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
      };
    });
  const assertAriaCurrentLinksOnly = async (targetPage: Page) => {
    const nonLinkTags = await targetPage
      .locator('[aria-current="page"]')
      .evaluateAll((elements) =>
        elements.map((el) => el.tagName.toLowerCase()).filter((tag) => tag !== 'a'),
      );
    expect(nonLinkTags, 'aria-current="page" must stay on <a> links only').toEqual([]);
  };

  const navPageKeys = new Set<Site['pages'][number]['key']>(
    site.pages
      .filter((item) => 'nav' in item && item.nav === 'main' && item.key !== 'contact')
      .map((item) => item.key),
  );
  const menuContainsPage = (
    menu: Site['navMenus'][number],
    pageKey: Site['pages'][number]['key'],
  ) =>
    menu.groups.some((group) =>
      group.links.some((link) => 'page' in link && link.page === pageKey),
    );
  const allMenuPageKeys = [
    ...new Set(
      site.navMenus.flatMap((menu) =>
        menu.groups.flatMap((group) =>
          group.links
            .filter((link): link is { page: Site['pages'][number]['key'] } => 'page' in link)
            .map((link) => link.page),
        ),
      ),
    ),
  ];
  const submenuOnlyPage = allMenuPageKeys.find((key) => !navPageKeys.has(key));
  const sharedPage = allMenuPageKeys.find((key) => navPageKeys.has(key));
  const targetPageKey = submenuOnlyPage ?? allMenuPageKeys[0];

  if (!targetPageKey) {
    // No-menu or external-only menu layout: zero active-section markers on home and 404 across locales.
    for (const locale of site.locales) {
      const t = site.messages(locale);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(site.pathFor(locale, 'home'));
      await dismissConsent(page, site);
      await expect(page.locator('[data-active-section]')).toHaveCount(0);
      await assertAriaCurrentLinksOnly(page);
      if (site.navMenus.length > 0) {
        const nav = page
          .getByRole('banner')
          .getByRole('navigation', { name: t.accessibility.mainNavigation });
        for (const menu of site.navMenus) {
          const trigger = nav.locator(`button[data-nav-trigger="${menu.key}"]`);
          await expect(trigger).not.toHaveAttribute('data-active-section');
          await expect(trigger).not.toHaveAttribute('aria-current');
          const inactive = await desktopLook(trigger);
          expect(inactive.decorationLine, `${locale} external-only trigger underline`).toBe('none');
          expect(inactive.fontWeight, `${locale} external-only trigger weight`).toBe(500);
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page
          .getByRole('banner')
          .getByRole('button', { name: t.accessibility.openMenu, exact: true })
          .click();
        const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
        await expect(drawer).toBeVisible();
        await expect(drawer.locator('[data-active-section]')).toHaveCount(0);
        for (const group of await drawer.locator('details.mobile-group').all()) {
          await expect(group).not.toHaveAttribute('open');
          const summary = group.locator(':scope > summary.mobile-nav-item');
          await expect(summary).not.toHaveAttribute('data-active-section');
          await expect(summary).not.toHaveAttribute('aria-current');
        }
        await page.keyboard.press('Escape');
        await expect(drawer).toBeHidden();
        await page.setViewportSize({ width: 1280, height: 800 });
      }
      const home = site.pathFor(locale, 'home');
      await page.goto(`${home === '/' ? '' : home}/missing-submenu-check`);
      await expect(page.locator('[data-active-section]')).toHaveCount(0);
      await assertAriaCurrentLinksOnly(page);
    }
    return;
  }

  for (const locale of site.locales) {
    const t = site.messages(locale);
    const matchingMenus = site.navMenus.filter((menu) => menuContainsPage(menu, targetPageKey));
    expect(matchingMenus.length).toBeGreaterThan(0);
    const targetHref = site.pathFor(locale, targetPageKey);

    // Desktop: light and dark themes, resting, expanded, closed disclosure, sibling hover, and focus.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(targetHref);
    await dismissConsent(page, site);
    await assertAriaCurrentLinksOnly(page);

    const banner = page.getByRole('banner');
    const nav = banner.getByRole('navigation', { name: t.accessibility.mainNavigation });

    for (const theme of ['light', 'dark'] as const) {
      await themeButton(page, site, locale, theme).click();
      await page.mouse.move(0, 0);
      await settled(page);

      const fgColor = await tokenColor(page, '--foreground');
      const mutedColor = await tokenColor(page, '--muted-foreground');
      const pageBg = await page.evaluate(() =>
        window.rgba(getComputedStyle(document.documentElement).backgroundColor),
      );

      for (const menu of site.navMenus) {
        const trigger = nav.locator(`button[data-nav-trigger="${menu.key}"]`);
        const isActive = menuContainsPage(menu, targetPageKey);
        await expect(trigger).not.toHaveAttribute('aria-current');
        if (!isActive) {
          await expect(trigger).not.toHaveAttribute('data-active-section');
          const inactive = await desktopLook(trigger);
          expect(inactive.decorationLine, `${locale} ${theme} inactive trigger underline`).toBe(
            'none',
          );
          expect(inactive.fontWeight, `${locale} ${theme} inactive trigger weight`).toBe(500);
          continue;
        }

        await expect(trigger).toHaveAttribute('data-active-section', 'true');
        const resting = await desktopLook(trigger);
        expect(resting.color, `${locale} ${theme} resting active-section color`).toBe(fgColor);
        expect(resting.fontWeight, `${locale} ${theme} resting active-section weight`).toBe(600);
        expect(resting.decorationLine, `${locale} ${theme} resting active-section underline`).toBe(
          'underline',
        );
        expect(resting.decorationThickness).toBe('2px');
        expect(
          contrastRatio(resting.decorationColor, pageBg),
          `${locale} ${theme} desktop active-section underline contrast`,
        ).toBeGreaterThanOrEqual(3);

        // Expanding the active-section trigger keeps foreground color and underline; closing keeps both.
        await trigger.click();
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await page.mouse.move(0, 300);
        await settled(page);
        const expanded = await desktopLook(trigger);
        expect(expanded.color, `${locale} ${theme} expanded self color`).toBe(fgColor);
        expect(expanded.decorationLine, `${locale} ${theme} expanded self underline`).toBe(
          'underline',
        );

        await page.keyboard.press('Escape');
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
        await page.mouse.move(0, 0);
        await settled(page);
        const afterClose = await desktopLook(trigger);
        expect(afterClose.color, `${locale} ${theme} after-close color`).toBe(fgColor);
        expect(afterClose.fontWeight, `${locale} ${theme} after-close weight`).toBe(600);
        expect(afterClose.decorationLine, `${locale} ${theme} after-close underline`).toBe(
          'underline',
        );
        expect(afterClose.decorationThickness).toBe('2px');

        // Hovering a sibling dims active-section text color while keeping its 2px underline visible.
        const siblings = await nav
          .locator(`:scope > ul > li > :is(a, button):not([data-nav-trigger="${menu.key}"])`)
          .all();
        for (const sibling of siblings) {
          await sibling.hover();
          await settled(page);
          const duringSiblingHover = await desktopLook(trigger);
          expect(duringSiblingHover.color, `${locale} ${theme} dimmed on sibling hover`).toBe(
            mutedColor,
          );
          expect(duringSiblingHover.decorationLine).toBe('underline');
          expect(duringSiblingHover.decorationThickness).toBe('2px');
          expect(duringSiblingHover.fontWeight).toBe(600);
          expect(
            contrastRatio(duringSiblingHover.decorationColor, pageBg),
            `${locale} ${theme} dimmed underline contrast`,
          ).toBeGreaterThanOrEqual(3);
          await page.mouse.move(0, 300);
          await page.keyboard.press('Escape');
          await settled(page);
        }

        // Keyboard focus ring stays distinct from the 2px active-section underline.
        await page.locator('.skip-link').focus();
        for (let step = 0; step < 20; step++) {
          await page.keyboard.press('Tab');
          if (await trigger.evaluate((el) => el === document.activeElement)) break;
        }
        await expect(trigger).toBeFocused();
        const focused = await desktopLook(trigger);
        expect(focused.decorationLine, `${locale} ${theme} focused underline`).toBe('underline');
        expect(focused.outlineStyle, `${locale} ${theme} focused outline style`).toBe('solid');
        expect(focused.outlineWidth, `${locale} ${theme} focused outline width`).toBe('2px');
        await trigger.evaluate((el) => (el as HTMLElement).blur());
      }
    }

    // Shared page (in both navPages and navMenus): direct link gets aria-current="page" and parent trigger gets data-active-section="true".
    if (sharedPage) {
      await page.goto(site.pathFor(locale, sharedPage));
      await dismissConsent(page, site);
      await assertAriaCurrentLinksOnly(page);
      const sharedNav = page
        .getByRole('banner')
        .getByRole('navigation', { name: t.accessibility.mainNavigation });
      await expect(sharedNav.locator(`:scope > ul > li > a[aria-current="page"]`)).toHaveAttribute(
        'href',
        site.pathFor(locale, sharedPage),
      );
      for (const menu of site.navMenus.filter((m) => menuContainsPage(m, sharedPage))) {
        const trigger = sharedNav.locator(`button[data-nav-trigger="${menu.key}"]`);
        await expect(trigger).toHaveAttribute('data-active-section', 'true');
        await expect(trigger).not.toHaveAttribute('aria-current');
      }
    }

    // Mobile drawer (390x844): collapsed by default, 3px left border in light & dark, persists after closing disclosure.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(targetHref);
    await dismissConsent(page, site);
    await assertAriaCurrentLinksOnly(page);

    for (const theme of ['light', 'dark'] as const) {
      await themeButton(page, site, locale, theme).click();
      await settled(page);
      await page
        .getByRole('banner')
        .getByRole('button', { name: t.accessibility.openMenu, exact: true })
        .click();
      const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
      await expect(drawer).toBeVisible();
      const fgColor = await tokenColor(page, '--foreground');
      const drawerBg = await drawer.evaluate((el) =>
        window.rgba(getComputedStyle(el).backgroundColor),
      );

      const mobileGroups = drawer.locator('details.mobile-group');
      await expect(mobileGroups).toHaveCount(site.navMenus.length);
      for (const [menuIndex, menu] of site.navMenus.entries()) {
        const labels = site.menuLabels(locale, menu);
        const group = mobileGroups.nth(menuIndex);
        const isActive = menuContainsPage(menu, targetPageKey);
        await expect(group, `${locale} ${theme} mobile group starts collapsed`).not.toHaveAttribute(
          'open',
        );
        const summary = group.locator(':scope > summary.mobile-nav-item');
        await expect(summary).toHaveText(labels.label);
        await expect(summary).not.toHaveAttribute('aria-current');
        if (!isActive) {
          await expect(summary).not.toHaveAttribute('data-active-section');
          const inactive = await mobileLook(summary);
          expect(inactive.borderLeftWidth, `${locale} ${theme} mobile inactive border`).toBe('0px');
          expect(inactive.fontWeight, `${locale} ${theme} mobile inactive weight`).toBe(500);
          continue;
        }
        await expect(summary).toHaveAttribute('data-active-section', 'true');
        const style = await mobileLook(summary);
        expect(style.color, `${locale} ${theme} mobile active-section color`).toBe(fgColor);
        expect(style.fontWeight, `${locale} ${theme} mobile active-section weight`).toBe(600);
        expect(style.borderLeftStyle).toBe('solid');
        expect(style.borderLeftWidth).toBe('3px');
        expect(style.paddingLeft).toBe('9px');
        expect(style.borderTopLeftRadius).toBe('0px');
        expect(style.borderBottomLeftRadius).toBe('0px');
        expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect(
          contrastRatio(style.borderLeftColor, drawerBg),
          `${locale} ${theme} mobile active-section border contrast`,
        ).toBeGreaterThanOrEqual(3);

        // Open and close the disclosure: active-section cue persists.
        await summary.click();
        await expect(group).toHaveAttribute('open', '');
        await summary.click();
        await expect(group).not.toHaveAttribute('open');
        const afterClose = await mobileLook(summary);
        expect(afterClose.borderLeftStyle).toBe('solid');
        expect(afterClose.borderLeftWidth).toBe('3px');
        expect(afterClose.fontWeight).toBe(600);

        // Keyboard focus ring stays distinct from the 3px active-section left border.
        for (let step = 0; step < 20; step++) {
          await page.keyboard.press('Tab');
          if (await summary.evaluate((el) => el === document.activeElement)) break;
        }
        await expect(summary).toBeFocused();
        const focusedMobile = await mobileLook(summary);
        expect(focusedMobile.borderLeftWidth).toBe('3px');
        expect(focusedMobile.outlineStyle).toBe('solid');
        expect(focusedMobile.outlineWidth).toBe('2px');
      }

      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
    }

    // No-JS native fallback (desktop & mobile).
    const noJsDesktopCtx = await browser.newContext({
      baseURL,
      javaScriptEnabled: false,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const noJsPage = await noJsDesktopCtx.newPage();
      await noJsPage.goto(targetHref);
      await assertAriaCurrentLinksOnly(noJsPage);
      for (const menu of matchingMenus) {
        const trigger = noJsPage.locator(`button[data-nav-trigger="${menu.key}"]`);
        await expect(trigger).toHaveAttribute('data-active-section', 'true');
        const look = await trigger.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            fontWeight: Number(style.fontWeight),
            decorationLine: style.textDecorationLine,
            decorationThickness: style.textDecorationThickness,
          };
        });
        expect(look.decorationLine, 'no-JS desktop active-section underline').toBe('underline');
        expect(look.decorationThickness).toBe('2px');
        expect(look.fontWeight).toBe(600);
      }
    } finally {
      await noJsDesktopCtx.close();
    }

    const noJsMobileCtx = await browser.newContext({
      baseURL,
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
    });
    try {
      const noJsPage = await noJsMobileCtx.newPage();
      await noJsPage.goto(targetHref);
      await assertAriaCurrentLinksOnly(noJsPage);
      await noJsPage.locator('[data-mobile-fallback] > summary').click();
      const noJsGroups = noJsPage.locator('[data-mobile-fallback-panel] details.mobile-group');
      await expect(noJsGroups).toHaveCount(site.navMenus.length);
      for (const [menuIndex, menu] of site.navMenus.entries()) {
        const labels = site.menuLabels(locale, menu);
        const group = noJsGroups.nth(menuIndex);
        const isActive = menuContainsPage(menu, targetPageKey);
        await expect(group).not.toHaveAttribute('open');
        const summary = group.locator(':scope > summary.mobile-nav-item');
        await expect(summary).toHaveText(labels.label);
        await expect(summary).not.toHaveAttribute('aria-current');
        if (!isActive) {
          await expect(summary).not.toHaveAttribute('data-active-section');
          continue;
        }
        await expect(summary).toHaveAttribute('data-active-section', 'true');
        const noJsMobileStyle = () =>
          summary.evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              fontWeight: Number(style.fontWeight),
              borderLeftStyle: style.borderLeftStyle,
              borderLeftWidth: style.borderLeftWidth,
              paddingLeft: style.paddingLeft,
            };
          });
        const look = await noJsMobileStyle();
        expect(look.borderLeftStyle, 'no-JS mobile active-section border').toBe('solid');
        expect(look.borderLeftWidth).toBe('3px');
        expect(look.paddingLeft).toBe('9px');
        expect(look.fontWeight).toBe(600);
        expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await summary.click();
        await expect(group).toHaveAttribute('open', '');
        await summary.click();
        await expect(group).not.toHaveAttribute('open');
        const closedLook = await noJsMobileStyle();
        expect(closedLook.borderLeftWidth).toBe('3px');
        expect(closedLook.fontWeight).toBe(600);
      }
    } finally {
      await noJsMobileCtx.close();
    }

    // Forced-colors mode (desktop & mobile).
    await page.emulateMedia({ forcedColors: 'active' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(targetHref);
    await dismissConsent(page, site);
    const fcTrigger = page.locator(`button[data-nav-trigger="${matchingMenus[0]!.key}"]`);
    const fcDesktopLook = await desktopLook(fcTrigger);
    expect(fcDesktopLook.decorationLine, 'forced-colors desktop active-section underline').toBe(
      'underline',
    );
    expect(fcDesktopLook.decorationThickness).toBe('2px');
    await page.locator('.skip-link').focus();
    for (let step = 0; step < 20; step++) {
      await page.keyboard.press('Tab');
      if (await fcTrigger.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(fcTrigger).toBeFocused();
    const fcFocused = await desktopLook(fcTrigger);
    expect(fcFocused.outlineStyle).toBe('solid');
    expect(fcFocused.outlineWidth).toBe('3px');

    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole('banner')
      .getByRole('button', { name: t.accessibility.openMenu, exact: true })
      .click();
    const fcDrawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    await expect(fcDrawer).toBeVisible();
    const fcMobileLook = await mobileLook(
      fcDrawer.locator('summary.mobile-nav-item[data-active-section="true"]').first(),
    );
    expect(fcMobileLook.borderLeftStyle, 'forced-colors mobile active-section border').toBe(
      'solid',
    );
    expect(fcMobileLook.borderLeftWidth).toBe('3px');
    await page.emulateMedia({ forcedColors: 'none' });

    // 404 (notFound): zero active-section markers on desktop triggers or mobile summaries.
    const home = site.pathFor(locale, 'home');
    await page.goto(`${home === '/' ? '' : home}/missing-submenu-page`);
    await expect(page.locator('[data-active-section]')).toHaveCount(0);
    await assertAriaCurrentLinksOnly(page);
  }
});

test('mobile submenu active-section checks distinguish a menu title from an identically named inner group heading in JS drawer and no-JS fallback', async ({
  page,
  browser,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'derived',
    'isolated same-name submenu group control fixture runs once',
  );
  test.setTimeout(90_000);

  const fixture = mkdtempSync(join(tmpdir(), 'astro-submenu-same-name-group-'));
  let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
  try {
    stageFixtureSite(fixture);

    const baseSite = await loadSite(fixture);
    const targetPageKey =
      baseSite.pages.find((entry) => entry.key === 'terms')?.key ??
      baseSite.pages.find((entry) => entry.key !== 'home')?.key;
    expect(targetPageKey, 'expected a non-home registered page').toBeDefined();

    const fixtureMenus = [
      {
        key: 'downloads',
        groups: [{ key: 'legal', links: [{ page: targetPageKey }] }],
      },
      {
        key: 'support',
        groups: [
          {
            key: 'downloads',
            links: [
              {
                key: 'datasheet',
                href: 'https://files.example.invalid/datasheet.pdf',
                external: true as const,
              },
            ],
          },
        ],
      },
    ];

    const routesPath = join(fixture, 'src/site-routes.ts');
    const routesSource = readFileSync(routesPath, 'utf8');
    writeOwnedFile(
      fixture,
      routesPath,
      replaceExportedArrayInitializer(
        routesPath,
        routesSource,
        'navMenus',
        JSON.stringify(fixtureMenus, null, 2),
      ),
    );

    for (const locale of baseSite.locales) {
      const msgPath = join(fixture, `src/content/${locale}/messages.json`);
      const messages = JSON.parse(readFileSync(msgPath, 'utf8'));
      const existingMenus =
        messages.navigation.menus && typeof messages.navigation.menus === 'object'
          ? messages.navigation.menus
          : {};
      messages.navigation.menus = {
        ...existingMenus,
        downloads: {
          label: 'Downloads',
          groups: { legal: 'Legal' },
        },
        support: {
          label: 'Support',
          groups: { downloads: 'Downloads' },
          links: { datasheet: 'Datasheet PDF' },
        },
      };
      writeOwnedFile(fixture, msgPath, JSON.stringify(messages, null, 2));
    }

    const build = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
      {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          PUBLIC_APP_ENV: 'experiment',
          PUBLIC_SITE_URL: 'https://example.invalid',
          ...testOfflineEnv,
        },
        ...testBuildSpawnOptions,
      },
    );
    expect(build.error).toBeUndefined();
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

    harness = await startHarness({ root: fixture });
    const fixtureSite = await loadSite(fixture);
    const locale = homeLocale(fixtureSite);
    const t = fixtureSite.messages(locale);
    const targetUrl = `${harness.url}${fixtureSite.pathFor(locale, targetPageKey!)}`;

    const readSummaryLook = (locator: ReturnType<Page['locator']>) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          fontWeight: Number(style.fontWeight),
          borderLeftStyle: style.borderLeftStyle,
          borderLeftWidth: style.borderLeftWidth,
          paddingLeft: style.paddingLeft,
        };
      });

    // 1. JS-on mobile drawer: both <details.mobile-group> elements contain "Downloads"
    // (one as its direct summary, one as an inner group heading), yet only menu index 0 is active.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(targetUrl);
    await dismissConsent(page, fixtureSite);

    await expect(page.locator('button[data-nav-trigger="downloads"]')).toHaveAttribute(
      'data-active-section',
      'true',
    );
    await expect(page.locator('button[data-nav-trigger="support"]')).not.toHaveAttribute(
      'data-active-section',
    );

    await page
      .getByRole('banner')
      .getByRole('button', { name: t.accessibility.openMenu, exact: true })
      .click();
    const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    await expect(drawer).toBeVisible();

    const drawerGroups = drawer.locator('details.mobile-group');
    await expect(drawerGroups).toHaveCount(2);
    // Confirm the same-name group collision exists in the rendered DOM.
    await expect(
      drawer.locator('details.mobile-group', { has: page.getByText('Downloads', { exact: true }) }),
    ).toHaveCount(2);

    for (const [menuIndex, menu] of fixtureSite.navMenus.entries()) {
      const labels = fixtureSite.menuLabels(locale, menu);
      const group = drawerGroups.nth(menuIndex);
      await expect(group, `JS mobile group ${menu.key} starts collapsed`).not.toHaveAttribute(
        'open',
      );
      const summary = group.locator(':scope > summary.mobile-nav-item');
      await expect(summary).toHaveText(labels.label);
      await expect(summary).not.toHaveAttribute('aria-current');
      const style = await readSummaryLook(summary);
      if (menu.key === 'downloads') {
        await expect(summary).toHaveAttribute('data-active-section', 'true');
        expect(style.borderLeftStyle).toBe('solid');
        expect(style.borderLeftWidth).toBe('3px');
        expect(style.paddingLeft).toBe('9px');
        expect(style.fontWeight).toBe(600);
      } else {
        await expect(summary).not.toHaveAttribute('data-active-section');
        expect(style.borderLeftWidth).toBe('0px');
        expect(style.fontWeight).toBe(500);
      }
    }
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // 2. JS-off native fallback panel: same collision, same exact active/inactive distinction.
    const noJsContext = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
    });
    try {
      const noJsPage = await noJsContext.newPage();
      await noJsPage.goto(targetUrl);
      await noJsPage.locator('[data-mobile-fallback] > summary').click();
      const fallbackGroups = noJsPage.locator('[data-mobile-fallback-panel] details.mobile-group');
      await expect(fallbackGroups).toHaveCount(2);
      await expect(
        noJsPage.locator('[data-mobile-fallback-panel] details.mobile-group', {
          has: noJsPage.getByText('Downloads', { exact: true }),
        }),
      ).toHaveCount(2);

      for (const [menuIndex, menu] of fixtureSite.navMenus.entries()) {
        const labels = fixtureSite.menuLabels(locale, menu);
        const group = fallbackGroups.nth(menuIndex);
        await expect(group, `no-JS mobile group ${menu.key} starts collapsed`).not.toHaveAttribute(
          'open',
        );
        const summary = group.locator(':scope > summary.mobile-nav-item');
        await expect(summary).toHaveText(labels.label);
        await expect(summary).not.toHaveAttribute('aria-current');
        const style = await readSummaryLook(summary);
        if (menu.key === 'downloads') {
          await expect(summary).toHaveAttribute('data-active-section', 'true');
          expect(style.borderLeftStyle).toBe('solid');
          expect(style.borderLeftWidth).toBe('3px');
          expect(style.paddingLeft).toBe('9px');
          expect(style.fontWeight).toBe(600);
        } else {
          await expect(summary).not.toHaveAttribute('data-active-section');
          expect(style.borderLeftWidth).toBe('0px');
          expect(style.fontWeight).toBe(500);
        }
      }
    } finally {
      await noJsContext.close();
    }
  } finally {
    if (harness) await harness.close();
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('a first visit follows the system theme; light and dark choices persist', async ({
  page,
  site,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(site.pathFor(homeLocale(site), 'home'));
  const html = page.locator('html');
  const pressed = async () => {
    const result: string[] = [];
    for (const theme of ['system', 'light', 'dark'] as const)
      if (
        (await themeButton(page, site, homeLocale(site), theme).getAttribute('aria-pressed')) ===
        'true'
      )
        result.push(theme);
    return result;
  };
  const background = () =>
    page.evaluate(() => window.rgba(getComputedStyle(document.documentElement).backgroundColor));
  await expect(html).not.toHaveAttribute('data-theme');
  expect(await pressed()).toEqual(['system']);
  const dark = await background();
  await themeButton(page, site, homeLocale(site), 'light').click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await background()).not.toEqual(dark);
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await pressed()).toEqual(['light']);
  await themeButton(page, site, homeLocale(site), 'dark').click();
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(await pressed()).toEqual(['dark']);
  await themeButton(page, site, homeLocale(site), 'system').click();
  await page.reload();
  await expect(html).not.toHaveAttribute('data-theme');
  expect(await pressed()).toEqual(['system']);
});

test('footer links are grey without an underline and darken on hover; in-content links keep a grey underline', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.mouse.move(0, 0);
  await settled(page);
  const foreground = await tokenColor(page, '--foreground');
  const grey = await tokenColor(page, '--muted-foreground');
  const look = (target: ReturnType<Page['locator']>) =>
    target.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        color: window.rgba(style.color).join(),
        underline: style.textDecorationLine,
        decoration: window.rgba(style.textDecorationColor).join(),
      };
    });
  const footer = page.getByRole('contentinfo');
  const footerControls = [
    ...(await footer.getByRole('link').all()),
    footer.getByRole('button', { name: t.cookie.settings, exact: true }),
  ];
  expect(footerControls.length).toBeGreaterThan(2);
  for (const control of footerControls) {
    const name = (await control.textContent())!.trim();
    expect(await look(control), name).toMatchObject({ color: grey, underline: 'none' });
    await control.hover();
    await settled(page);
    expect(await look(control), `${name} hovered`).toMatchObject({
      color: foreground,
      underline: 'none',
    });
    await page.mouse.move(0, 0);
    await settled(page);
  }
  // Links inside sentences are foreground text with a lighter underline that darkens on hover.
  const privacyNotice = page.locator('.privacy-notice');
  const expectedNoticeText = expectedPrivacyNoticeText(site, locale);
  expect(expectedNoticeText.trim().length).toBeGreaterThan(0);
  await expect(privacyNotice).toBeVisible();
  await expect(privacyNotice).toHaveText(expectedNoticeText);

  const expectedLinks = expectedPrivacyNoticeLinks(site, locale);
  const privacyLinks = privacyNotice.locator('a');
  await expect(privacyLinks).toHaveCount(expectedLinks.length);

  let inContent: ReturnType<Page['locator']>;
  if (expectedLinks.length > 0) {
    for (const [index, expected] of expectedLinks.entries()) {
      const link = privacyLinks.nth(index);
      await expect(link).toHaveText(expected.name);
      await expect(link).toHaveAttribute('href', expected.href);
    }
    inContent = privacyLinks.first();
  } else {
    await page.goto(site.pathFor(locale, 'home'));
    await dismissConsent(page, site);
    await page.mouse.move(0, 0);
    await settled(page);
    inContent = page.locator('main').getByRole('link', { name: t.home.contactLink, exact: true });
    await expect(inContent).toBeVisible();
    await expect(inContent).toHaveAttribute('href', contactPath(site, locale));
  }
  const resting = await look(inContent);
  expect(resting).toMatchObject({ color: foreground, underline: 'underline' });
  expect(resting.decoration).not.toBe(foreground);
  await inContent.hover();
  await settled(page);
  expect(await look(inContent)).toMatchObject({ underline: 'underline', decoration: foreground });
});

test('on a page shorter than the window the footer sits at its bottom, aligned with the header', async ({
  page,
  site,
}) => {
  const home = site.pathFor(homeLocale(site), 'home');
  // A window taller than the page, so there is spare room the footer must not leave below it.
  // Compute the window height from the rendered chrome and main content at each width so a
  // derived site with longer copy or extra footer links still satisfies the short-page premise
  // (including the 404 section's 60vh minimum height, which leaves 40% for header and footer).
  for (const width of [1440, 390]) {
    for (const path of [home, `${home === '/' ? '' : home}/missing-offering`]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(path);
      await dismissConsent(page, site);
      const viewportHeight = await page.evaluate(() => {
        const main = document.querySelector('main')!;
        const chromeHeight = [...document.body.children]
          .filter((child) => {
            if (child === main || (child instanceof HTMLElement && child.hidden)) return false;
            const style = getComputedStyle(child);
            return (
              style.display !== 'none' &&
              style.position !== 'fixed' &&
              style.position !== 'absolute'
            );
          })
          .reduce((sum, child) => {
            const style = getComputedStyle(child);
            return (
              sum +
              child.getBoundingClientRect().height +
              parseFloat(style.marginTop) +
              parseFloat(style.marginBottom)
            );
          }, 0);
        const spareRoom = 200;
        return Math.max(
          2000,
          Math.ceil(chromeHeight + main.scrollHeight + spareRoom),
          Math.ceil((chromeHeight + spareRoom) / 0.4),
        );
      });
      await page.setViewportSize({ width, height: viewportHeight });
      const box = await page.evaluate(() => {
        const footer = document.querySelector('footer')!;
        const footerInner = footer.firstElementChild!.getBoundingClientRect();
        const headerInner = document
          .querySelector('header')!
          .firstElementChild!.getBoundingClientRect();
        return {
          footerBottom: footer.getBoundingClientRect().bottom + scrollY,
          pageHeight: document.documentElement.scrollHeight,
          footer: [footerInner.left, footerInner.width],
          header: [headerInner.left, headerInner.width],
        };
      });
      expect(box.footerBottom, `${path} at ${width}px`).toBe(viewportHeight);
      expect(box.pageHeight, `${path} at ${width}px`).toBe(viewportHeight);
      expect(box.footer, `${path} at ${width}px`).toEqual(box.header);
    }
  }
});

test('the footer does not move while the home page loads, on a first visit and a return visit', async ({
  page,
  site,
}) => {
  const home = site.pathFor(homeLocale(site), 'home');
  const t = site.messages(homeLocale(site));
  for (const [width, height] of [
    [390, 844],
    [1350, 940],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    // A stored record from an older consent version, or one missing a category, is no choice:
    // the card must already stand where it rests from the first paint.
    for (const visit of ['first', 'return', 'older record', 'incomplete record']) {
      await page.goto(home);
      await page.evaluate(() => localStorage.clear());
      if (visit === 'return') await dismissConsent(page, site);
      const updatedAt = new Date().toISOString();
      const stored = {
        'older record': { consent: { necessary: true, analytics: true }, updatedAt, version: 2 },
        'incomplete record': {
          consent: { necessary: true, analytics: false },
          updatedAt,
          version: 3,
        },
      }[visit];
      if (stored)
        await page.evaluate(
          (record) => localStorage.setItem('cookie-consent', JSON.stringify(record)),
          stored,
        );
      await page.reload();
      // site-browser.ts has run once the theme switcher shows the current choice.
      await expect(
        page
          .getByRole('group', { name: t.accessibility.themeSelector })
          .getByRole('button', { pressed: true }),
      ).toHaveCount(1);
      const result = await page.evaluate(
        () =>
          new Promise<{ shifts: string[]; footerEnd: number; pageEnd: number; card: number }>(
            (resolve) => {
              const shifts: string[] = [];
              // Layout shifts are only reported to observers; buffered includes the load.
              new PerformanceObserver((list) => {
                for (const entry of list.getEntries() as (PerformanceEntry & {
                  value: number;
                  sources: { node?: Node | null }[];
                })[])
                  shifts.push(
                    `${entry.value.toFixed(4)} ${entry.sources.map((source) => (source.node as Element | null)?.tagName).join(',')}`,
                  );
              }).observe({ type: 'layout-shift', buffered: true });
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  const card = document.querySelector<HTMLElement>('[data-cookie-banner]')!;
                  resolve({
                    shifts,
                    footerEnd:
                      document.querySelector('footer')!.getBoundingClientRect().bottom + scrollY,
                    pageEnd: document.body.getBoundingClientRect().bottom + scrollY,
                    // The box height; the entry animation only translates it.
                    card: card.hidden ? 0 : card.getBoundingClientRect().height,
                  });
                }),
              );
            },
          ),
      );
      const where = `${visit} visit at ${width}px`;
      expect(result.shifts, where).toEqual([]);
      // Where it always rested: the page ends with the footer, or with the open cookie card
      // and 24px of room above it so the card never hides the last footer row.
      expect(result.card > 0, where).toBe(visit !== 'return');
      expect(result.footerEnd, where).toBeCloseTo(
        result.pageEnd - (result.card ? result.card + 24 : 0),
        0,
      );
    }
  }
});

test('contact details hold a heading and the configured links only, and the form has no card or title', async ({
  page,
  site,
}) => {
  const { contact } = site.site;
  const configured =
    Boolean(contact.email || contact.phone || contact.whatsapp) ||
    Object.values(site.site.company?.location ?? {}).some(Boolean);
  for (const locale of site.locales) {
    const t = site.messages(locale);
    await page.goto(contactPath(site, locale));
    const details = page.getByRole('region', { name: t.contact.panel.contactTitle, exact: true });
    await expect(details).toHaveCount(configured ? 1 : 0);
    // No lead-in sentence: the heading first, then only links and the address.
    if (configured)
      expect(
        await details.evaluate(
          (section) =>
            section.children[0]?.tagName === 'H2' &&
            [...section.children].slice(1).every((child) => /^(A|ADDRESS)$/.test(child.tagName)),
        ),
      ).toBe(true);
    const inquiry = page.getByRole('region', { name: t.inquiry.form.contactAriaLabel });
    await expect(inquiry.getByRole('heading')).toHaveCount(0);
    expect(
      await inquiry.evaluate((section) => {
        const style = getComputedStyle(section);
        return [style.borderTopStyle, style.backgroundColor, style.paddingTop];
      }),
    ).toEqual(['none', 'rgba(0, 0, 0, 0)', '0px']);
  }
});

test('long words in headings wrap at 320px instead of widening the page', async ({
  page,
  site,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  for (const locale of site.locales) {
    for (const [key, level] of [
      ['home', 1],
      ['contact', 1],
    ] as const) {
      const path = site.pathFor(locale, key);
      await page.goto(path);
      await dismissConsent(page, site);
      await page
        .getByRole('heading', { level })
        .first()
        .evaluate((heading) => (heading.textContent = 'Telecomunicaciones industriales'));
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        path,
      ).toBe(true);
    }
  }
});

test('security check reads as loading, then stays quiet while the challenge waits', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const { turnstile } = form(site, locale);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.unroute('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
    await page.route(
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
      async (route) => {
        await held;
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: pendingWidgetScript,
        });
      },
    );
    // The held widget script delays the load event; the page is usable once parsed.
    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    const status = page.locator('[data-verification-status]');
    await expect(status).toContainText(turnstile.loading);
    const colour = () =>
      status.evaluate((note) => window.rgba(getComputedStyle(note).color).join());
    expect(await colour()).toBe(await tokenColor(page, '--muted-foreground'));
    release();
    await expect.poll(() => page.evaluate(() => '__turnstileOptions' in window)).toBe(true);
    await expect(status).toHaveText('');
    await expect(page.locator('[data-submit]')).toBeDisabled();
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'error-callback'
      ]!(),
    );
    await expect(status).toContainText(turnstile.unavailable);
    // Failure reads in the error colour, keeping the specific next step in the wording.
    expect(await colour()).toBe(await tokenColor(page, '--error-foreground'));
  }
});

const MAX_TAB_STEPS_CAP = 500;
async function focusableTabBudget(page: Page) {
  const focusableCount = await page.evaluate(() => {
    const selector =
      'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';
    return [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => {
      if (el.closest('[data-cookie-banner]')) return false;
      if (el.closest('[hidden], [inert]')) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0;
    }).length;
  });
  return Math.min(Math.max(focusableCount + 16, 80), MAX_TAB_STEPS_CAP);
}

test('on a phone, every Tab stop up to the footer stays clear of the open cookie card', async ({
  page,
  site,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const first = homeLocale(site);
  for (const [locale, key] of [
    [first, 'contact'],
    ...site.locales.slice(1).map((locale) => [locale, 'contact'] as const),
    [first, 'privacy'],
  ] as const) {
    const path = site.pathFor(locale, key);
    await page.goto(path);
    const banner = page.getByRole('region', { name: site.messages(locale).cookie.title });
    await expect(banner).toBeVisible();
    // A person sees a rendered frame before pressing Tab; headless navigation may not have one yet.
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const maxSteps = await focusableTabBudget(page);
    const stops: string[] = [];
    let reachedFooterEnd = false;
    for (let step = 0; step < maxSteps; step++) {
      await page.keyboard.press('Tab');
      // SC 2.4.11 Minimum: no control may be entirely hidden. Single-line controls must be fully
      // clear; the tall message box only scrolls far enough to show part of itself.
      const stop = await page.evaluate(() => {
        const card = document.querySelector('[data-cookie-banner]')!.getBoundingClientRect();
        const focused = document.activeElement as HTMLElement | null;
        if (!focused || focused === document.body) return null;
        if (focused.closest('[data-cookie-banner]')) return { inCard: true } as const;
        const rect = focused.getBoundingClientRect();
        const covered = Math.max(
          0,
          Math.min(rect.bottom, card.bottom) - Math.max(rect.top, card.top),
        );
        return {
          inCard: false,
          name: `${focused.tagName} ${focused.getAttribute('aria-label') || focused.getAttribute('name') || focused.textContent?.trim()}`,
          clear: focused.tagName === 'TEXTAREA' ? covered < rect.height : covered === 0,
        } as const;
      });
      if (!stop) continue;
      if (stop.inCard) break;
      // The footer ends with the theme switcher; its last button is the dark theme.
      reachedFooterEnd = stop.name === `BUTTON ${site.messages(locale).theme.dark}`;
      if (!stop.clear) stops.push(stop.name);
    }
    expect(reachedFooterEnd, `${path} Tab reached the footer theme switcher`).toBe(true);
    expect(stops, `${path} focus stops hidden by the cookie card`).toEqual([]);
  }
});

test('on short viewports, header and cookie card unstick so Tab focus and Customize stay visible', async ({
  page,
  site,
}) => {
  const routes = [
    ...site.locales.flatMap((locale) => site.pages.map(({ key }) => site.pathFor(locale, key))),
    `${site.pathFor(homeLocale(site), 'home').replace(/\/$/, '')}/no-such-page`,
  ];
  for (const [width, height] of [
    [320, 256],
    [568, 320],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const path of routes) {
      await page.goto(path);
      await settled(page);
      const metrics = await page.evaluate(() => {
        const html = getComputedStyle(document.documentElement);
        const header = getComputedStyle(document.querySelector('.site-header')!);
        const banner = getComputedStyle(document.querySelector('[data-cookie-banner]')!);
        return {
          headerPosition: header.position,
          bannerPosition: banner.position,
          scrollPaddingTop: html.scrollPaddingTop,
          scrollPaddingBottom: html.scrollPaddingBottom,
          bannerSpace: document.documentElement.style.getPropertyValue('--cookie-banner-space'),
        };
      });
      expect(metrics.headerPosition, `${path} at ${width}x${height} header`).toBe('static');
      expect(metrics.bannerPosition, `${path} at ${width}x${height} banner`).toBe('static');
      expect(metrics.scrollPaddingTop, `${path} at ${width}x${height} scroll-padding-top`).toBe(
        '0px',
      );
      expect(
        metrics.scrollPaddingBottom,
        `${path} at ${width}x${height} scroll-padding-bottom`,
      ).toBe('0px');
      expect(metrics.bannerSpace, `${path} at ${width}x${height} --cookie-banner-space`).toBe(
        '0px',
      );
    }

    for (const locale of site.locales) {
      const path = contactPath(site, locale);
      const { cookie } = site.messages(locale);
      await page.goto(path);
      const banner = page.locator('[data-cookie-banner]');
      await banner.getByRole('button', { name: cookie.customize, exact: true }).click();
      await settled(page);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflow, `${path} at ${width}x${height} horizontal overflow`).toBe(false);
      // Every control inside the expanded banner stays reachable by keyboard and visible.
      const controls = [
        banner.getByRole('link', { name: cookie.learnMore, exact: true }),
        banner.getByRole('button', { name: cookie.rejectAll, exact: true }),
        banner.getByRole('button', { name: cookie.acceptAll, exact: true }),
        banner.getByRole('button', { name: cookie.customize, exact: true }),
        banner.getByRole('checkbox', { name: cookie.analytics }),
        banner.getByRole('checkbox', { name: cookie.advertising }),
        banner.getByRole('button', { name: cookie.saveChoices, exact: true }),
      ];
      for (const control of controls) {
        await control.focus();
        const box = (await control.boundingBox())!;
        expect(box.y + box.height, `${path} at ${width}x${height} control bottom`).toBeGreaterThan(
          0,
        );
        expect(box.y, `${path} at ${width}x${height} control top`).toBeLessThan(height);
        expect(box.x, `${path} at ${width}x${height} control left`).toBeGreaterThanOrEqual(0);
        expect(
          box.x + box.width,
          `${path} at ${width}x${height} control right`,
        ).toBeLessThanOrEqual(width + 1);
      }
    }
  }

  // First-visit Tab navigation at 320x256 keeps every focused control in header, main, and footer
  // visible (zero completely obscured elements, WCAG 2.2 SC 2.4.11).
  await page.setViewportSize({ width: 320, height: 256 });
  for (const locale of site.locales) {
    for (const key of ['home', 'contact'] as const) {
      const path = site.pathFor(locale, key);
      await page.goto(path);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const maxSteps = await focusableTabBudget(page);
      const obscured: string[] = [];
      let reachedMain = false;
      let reachedFooterEnd = false;
      for (let step = 0; step < maxSteps; step++) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate(() => {
          const focused = document.activeElement as HTMLElement | null;
          if (!focused || focused === document.body) return null;
          if (focused.closest('[data-cookie-banner]')) return { inCard: true } as const;
          const rects = Array.from(focused.getClientRects());
          const boxes = rects.length > 0 ? rects : [focused.getBoundingClientRect()];
          const unoccluded = boxes.some((rect) => {
            const left = Math.max(rect.left, 0);
            const right = Math.min(rect.right, window.innerWidth);
            const top = Math.max(rect.top, 0);
            const bottom = Math.min(rect.bottom, window.innerHeight);
            if (right - left < 1 || bottom - top < 1) return false;
            const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
            return hit !== null && focused.contains(hit);
          });
          return {
            inCard: false,
            inMain: !!focused.closest('main'),
            name: `${focused.tagName} ${focused.getAttribute('aria-label') || focused.getAttribute('name') || focused.textContent?.trim()}`,
            obscured: !unoccluded,
          } as const;
        });
        if (!stop) continue;
        if (stop.inCard) break;
        if (stop.inMain) reachedMain = true;
        reachedFooterEnd = stop.name === `BUTTON ${site.messages(locale).theme.dark}`;
        if (stop.obscured) obscured.push(stop.name);
      }
      expect(reachedMain, `${path} at 320x256 Tab reached main`).toBe(true);
      expect(reachedFooterEnd, `${path} at 320x256 Tab reached footer theme switcher`).toBe(true);
      expect(obscured, `${path} at 320x256 obscured focus stops`).toEqual([]);
    }
  }
});

test('on standard phone and desktop viewports, header and cookie card stay sticky and capped at 45dvh', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const { cookie } = site.messages(locale);
  for (const [width, height] of [
    [390, 844],
    [1280, 800],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(contactPath(site, locale));
    await settled(page);
    const maxAllowed = Math.ceil(height * 0.45);
    const before = await page.evaluate(() => {
      const header = document.querySelector('.site-header')!;
      const banner = document.querySelector('[data-cookie-banner]')!;
      const html = getComputedStyle(document.documentElement);
      return {
        headerPosition: getComputedStyle(header).position,
        bannerPosition: getComputedStyle(banner).position,
        bannerHeight: banner.getBoundingClientRect().height,
        scrollPaddingTop: parseFloat(html.scrollPaddingTop),
        scrollPaddingBottom: parseFloat(html.scrollPaddingBottom),
      };
    });
    expect(before.headerPosition, `${width}x${height} header`).toBe('sticky');
    expect(before.bannerPosition, `${width}x${height} banner`).toBe('sticky');
    expect(before.bannerHeight, `${width}x${height} collapsed height`).toBeLessThanOrEqual(
      maxAllowed,
    );
    expect(before.scrollPaddingTop, `${width}x${height} scroll-padding-top`).toBeGreaterThan(0);
    expect(before.scrollPaddingBottom, `${width}x${height} scroll-padding-bottom`).toBeGreaterThan(
      0,
    );
    await page.getByRole('button', { name: cookie.customize, exact: true }).click();
    await settled(page);
    const expandedHeight = await page
      .locator('[data-cookie-banner]')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(expandedHeight, `${width}x${height} expanded height`).toBeLessThanOrEqual(maxAllowed);
  }
});

test('on narrow portrait viewports, cookie card unsticks into flow so contact form and controls stay operable', async ({
  page,
  browser,
  baseURL,
  site,
}) => {
  const width = 320;
  const height = 568;
  await page.setViewportSize({ width, height });

  for (const locale of site.locales) {
    const path = contactPath(site, locale);
    const { cookie } = site.messages(locale);
    const labels = form(site, locale);
    await page.goto(path);
    await page.evaluate(() => localStorage.removeItem('cookie-consent'));
    await page.reload();
    await settled(page);

    const banner = page.locator('[data-cookie-banner]');
    await expect(banner).toBeVisible();

    const metrics = await page.evaluate(() => {
      const html = getComputedStyle(document.documentElement);
      const header = getComputedStyle(document.querySelector('.site-header')!);
      const cardEl = document.querySelector<HTMLElement>('[data-cookie-banner]')!;
      const card = getComputedStyle(cardEl);
      const cardRect = cardEl.getBoundingClientRect();
      return {
        headerPosition: header.position,
        scrollPaddingTop: parseFloat(html.scrollPaddingTop),
        bannerPosition: card.position,
        bannerMaxHeight: card.maxHeight,
        bannerOverflowY: card.overflowY,
        scrollPaddingBottom: html.scrollPaddingBottom,
        bannerSpace: document.documentElement.style.getPropertyValue('--cookie-banner-space'),
        bannerWidth: cardRect.width,
        bannerInternalScroll: cardEl.scrollHeight > cardEl.clientHeight + 1,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });

    expect(metrics.headerPosition, `${path} header stays sticky`).toBe('sticky');
    expect(metrics.scrollPaddingTop, `${path} scroll-padding-top stays active`).toBeGreaterThan(0);
    expect(metrics.bannerPosition, `${path} banner position`).toBe('static');
    expect(metrics.bannerMaxHeight, `${path} banner max-height`).toBe('none');
    expect(metrics.bannerOverflowY, `${path} banner overflow-y`).toBe('visible');
    expect(metrics.scrollPaddingBottom, `${path} scroll-padding-bottom`).toBe('0px');
    expect(metrics.bannerSpace, `${path} --cookie-banner-space`).toBe('0px');
    expect(Math.abs(metrics.bannerWidth - width), `${path} full-width banner`).toBeLessThanOrEqual(
      1,
    );
    expect(metrics.bannerInternalScroll, `${path} collapsed banner has no internal scroll`).toBe(
      false,
    );
    expect(metrics.horizontalOverflow, `${path} no horizontal overflow`).toBe(false);

    const overlapWithBanner = async (selector: string) =>
      page.evaluate((sel) => {
        const field = document.querySelector<HTMLElement>(sel)!.getBoundingClientRect();
        const card = document
          .querySelector<HTMLElement>('[data-cookie-banner]')!
          .getBoundingClientRect();
        return Math.max(0, Math.min(field.bottom, card.bottom) - Math.max(field.top, card.top));
      }, selector);

    // Contact form fields remain operable with undecided consent (collapsed).
    const fullName = page.getByLabel(labels.fullName, { exact: true });
    const message = page.getByLabel(messageLabel(site, locale), { exact: true });
    await fullName.click();
    await fullName.fill('Ada Buyer');
    expect(await overlapWithBanner('input[name="fullName"]'), `${path} fullName overlap`).toBe(0);
    await message.focus();
    await message.fill('Narrow portrait inquiry test');
    expect(await overlapWithBanner('textarea[name="message"]'), `${path} message overlap`).toBe(0);

    // Expanded cookie options stay in flow without internal scrolling or overlapping the form.
    const customize = banner.getByRole('button', { name: cookie.customize, exact: true });
    await customize.click();
    await settled(page);
    const expanded = await page.evaluate(() => {
      const cardEl = document.querySelector<HTMLElement>('[data-cookie-banner]')!;
      return {
        internalScroll: cardEl.scrollHeight > cardEl.clientHeight + 1,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(expanded.internalScroll, `${path} expanded banner has no internal scroll`).toBe(false);
    expect(expanded.horizontalOverflow, `${path} expanded banner has no horizontal overflow`).toBe(
      false,
    );
    await message.focus();
    expect(
      await overlapWithBanner('textarea[name="message"]'),
      `${path} message overlap when expanded`,
    ).toBe(0);

    // Enlarged 200% text keeps focused contact fields clear of the cookie banner.
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    await settled(page);
    await fullName.focus();
    expect(
      await overlapWithBanner('input[name="fullName"]'),
      `${path} 200% text fullName overlap`,
    ).toBe(0);
    await message.focus();
    expect(
      await overlapWithBanner('textarea[name="message"]'),
      `${path} 200% text message overlap`,
    ).toBe(0);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });
    await settled(page);

    // Every control inside the expanded banner is reachable by keyboard and within the viewport.
    const controls = [
      banner.getByRole('link', { name: cookie.learnMore, exact: true }),
      banner.getByRole('button', { name: cookie.rejectAll, exact: true }),
      banner.getByRole('button', { name: cookie.acceptAll, exact: true }),
      customize,
      banner.getByRole('checkbox', { name: cookie.analytics }),
      banner.getByRole('checkbox', { name: cookie.advertising }),
      banner.getByRole('button', { name: cookie.saveChoices, exact: true }),
    ];
    for (const control of controls) {
      await control.focus();
      await expect(control).toBeFocused();
      const box = (await control.boundingBox())!;
      expect(box.y + box.height, `${path} control bottom`).toBeGreaterThan(0);
      expect(box.y, `${path} control top`).toBeLessThan(height);
      expect(box.x, `${path} control left`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${path} control right`).toBeLessThanOrEqual(width + 1);
    }

    // First-visit choice hides the banner and moves keyboard focus to #main-content.
    const rejectAll = banner.getByRole('button', { name: cookie.rejectAll, exact: true });
    await rejectAll.focus();
    await page.keyboard.press('Enter');
    await expect(banner).toBeHidden();
    await expect(page.locator('#main-content')).toBeFocused();

    // Footer "Cookie settings" reopens the banner, focuses Customize, and returns focus on choice.
    const settingsButton = page.getByRole('button', { name: cookie.settings, exact: true });
    await settingsButton.click();
    await expect(banner).toBeVisible();
    await expect(customize).toBeFocused();
    await rejectAll.click();
    await expect(banner).toBeHidden();
    await expect(settingsButton).toBeFocused();
  }

  // No-JS at 320x568 keeps [data-cookie-banner] hidden (height 0, non-blocking).
  const noJsContext = await browser.newContext({
    javaScriptEnabled: false,
    baseURL,
    viewport: { width, height },
  });
  try {
    const noJsPage = await noJsContext.newPage();
    for (const locale of site.locales) {
      const path = contactPath(site, locale);
      await noJsPage.goto(path);
      const banner = noJsPage.locator('[data-cookie-banner]');
      await expect(banner, `${path} no-JS banner hidden`).toBeHidden();
      const bannerHeight = await banner.evaluate((el) => el.getBoundingClientRect().height);
      expect(bannerHeight, `${path} no-JS banner height`).toBe(0);
    }
  } finally {
    await noJsContext.close();
  }
});

test('resizing the same page across the narrow portrait breakpoint syncs banner scroll padding and keeps Tab targets unobscured', async ({
  page,
  site,
}) => {
  const readBannerMetrics = () =>
    page.evaluate(() => {
      const html = getComputedStyle(document.documentElement);
      const cardEl = document.querySelector<HTMLElement>('[data-cookie-banner]')!;
      const card = getComputedStyle(cardEl);
      const choicesEl = document.querySelector<HTMLElement>('#cookie-category-choices')!;
      const customizeEl = document.querySelector<HTMLElement>('[data-consent-customize]')!;
      return {
        bannerPosition: card.position,
        bannerOffsetHeight: cardEl.offsetHeight,
        bannerSpace: document.documentElement.style.getPropertyValue('--cookie-banner-space'),
        scrollPaddingBottom: html.scrollPaddingBottom,
        storedConsent: localStorage.getItem('cookie-consent'),
        choicesHidden: choicesEl.hidden,
        customizeExpanded: customizeEl.getAttribute('aria-expanded'),
      };
    });

  for (const locale of site.locales) {
    const path = contactPath(site, locale);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(path);
    await page.evaluate(() => localStorage.removeItem('cookie-consent'));
    await page.reload();
    await settled(page);

    const banner = page.locator('[data-cookie-banner]');
    await expect(banner).toBeVisible();

    const initialStatic = await readBannerMetrics();
    expect(initialStatic.bannerPosition, `${path} initial 320x568 position`).toBe('static');
    expect(initialStatic.bannerSpace, `${path} initial 320x568 --cookie-banner-space`).toBe('0px');
    expect(initialStatic.scrollPaddingBottom, `${path} initial 320x568 scroll-padding-bottom`).toBe(
      '0px',
    );
    expect(initialStatic.storedConsent, `${path} initial 320x568 consent undecided`).toBeNull();
    expect(initialStatic.choicesHidden, `${path} initial 320x568 choices collapsed`).toBe(true);
    expect(initialStatic.customizeExpanded, `${path} initial 320x568 aria-expanded`).toBe('false');

    // Resize the same page taller without reloading: banner returns to sticky and must publish
    // offsetHeight + 24px scroll-padding-bottom even when its natural height did not change.
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await settled(page);

    await expect(banner).toBeVisible();
    const stickyMetrics = await readBannerMetrics();
    const expectedSpace = `${stickyMetrics.bannerOffsetHeight + 24}px`;
    expect(stickyMetrics.bannerPosition, `${path} resized 320x640 position`).toBe('sticky');
    expect(stickyMetrics.bannerSpace, `${path} resized 320x640 --cookie-banner-space`).toBe(
      expectedSpace,
    );
    expect(stickyMetrics.scrollPaddingBottom, `${path} resized 320x640 scroll-padding-bottom`).toBe(
      expectedSpace,
    );
    expect(stickyMetrics.storedConsent, `${path} resized 320x640 consent unchanged`).toBeNull();
    expect(stickyMetrics.choicesHidden, `${path} resized 320x640 choices collapsed`).toBe(true);
    expect(stickyMetrics.customizeExpanded, `${path} resized 320x640 aria-expanded`).toBe('false');

    // Tabbing through header, main, and footer at 320x640 keeps every focused target clear of
    // the sticky cookie card (SC 2.4.11: single-line controls fully clear; tall textarea not
    // completely covered).
    const maxSteps = await focusableTabBudget(page);
    const obscured: string[] = [];
    let reachedMain = false;
    let reachedFooterEnd = false;
    for (let step = 0; step < maxSteps; step++) {
      await page.keyboard.press('Tab');
      const stop = await page.evaluate(() => {
        const card = document.querySelector('[data-cookie-banner]')!.getBoundingClientRect();
        const focused = document.activeElement as HTMLElement | null;
        if (!focused || focused === document.body) return null;
        if (focused.closest('[data-cookie-banner]')) return { inCard: true } as const;
        const rect = focused.getBoundingClientRect();
        const covered = Math.max(
          0,
          Math.min(rect.bottom, card.bottom) - Math.max(rect.top, card.top),
        );
        return {
          inCard: false,
          inMain: !!focused.closest('main'),
          name: `${focused.tagName} ${focused.getAttribute('aria-label') || focused.getAttribute('name') || focused.textContent?.trim()}`,
          clear: focused.tagName === 'TEXTAREA' ? covered < rect.height : covered === 0,
        } as const;
      });
      if (!stop) continue;
      if (stop.inCard) break;
      if (stop.inMain) reachedMain = true;
      reachedFooterEnd = stop.name === `BUTTON ${site.messages(locale).theme.dark}`;
      if (!stop.clear) obscured.push(stop.name);
    }
    expect(reachedMain, `${path} at 320x640 Tab reached main`).toBe(true);
    expect(reachedFooterEnd, `${path} at 320x640 Tab reached footer theme switcher`).toBe(true);
    expect(obscured, `${path} at 320x640 obscured focus stops`).toEqual([]);

    // Resize the same page back to 320x568 without reloading: banner returns to static and 0px.
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await settled(page);

    await expect(banner).toBeVisible();
    const returnedStatic = await readBannerMetrics();
    expect(returnedStatic.bannerPosition, `${path} returned 320x568 position`).toBe('static');
    expect(returnedStatic.bannerSpace, `${path} returned 320x568 --cookie-banner-space`).toBe(
      '0px',
    );
    expect(
      returnedStatic.scrollPaddingBottom,
      `${path} returned 320x568 scroll-padding-bottom`,
    ).toBe('0px');
    expect(returnedStatic.storedConsent, `${path} returned 320x568 consent unchanged`).toBeNull();
    expect(returnedStatic.choicesHidden, `${path} returned 320x568 choices collapsed`).toBe(true);
    expect(returnedStatic.customizeExpanded, `${path} returned 320x568 aria-expanded`).toBe(
      'false',
    );

    // Repeat the same-page transition without reloading (320x640 -> 320x568) to ensure retained
    // listeners keep syncing across repeated breakpoint crossings.
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await settled(page);

    await expect(banner).toBeVisible();
    const secondSticky = await readBannerMetrics();
    const secondExpectedSpace = `${secondSticky.bannerOffsetHeight + 24}px`;
    expect(secondSticky.bannerPosition, `${path} second 320x640 position`).toBe('sticky');
    expect(secondSticky.bannerSpace, `${path} second 320x640 --cookie-banner-space`).toBe(
      secondExpectedSpace,
    );
    expect(secondSticky.scrollPaddingBottom, `${path} second 320x640 scroll-padding-bottom`).toBe(
      secondExpectedSpace,
    );

    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await settled(page);

    await expect(banner).toBeVisible();
    const secondStatic = await readBannerMetrics();
    expect(secondStatic.bannerPosition, `${path} second 320x568 position`).toBe('static');
    expect(secondStatic.bannerSpace, `${path} second 320x568 --cookie-banner-space`).toBe('0px');
    expect(secondStatic.scrollPaddingBottom, `${path} second 320x568 scroll-padding-bottom`).toBe(
      '0px',
    );
  }
});

test('Customize sits on the left and matches forward Tab order through decisions and expanded options', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const { cookie } = site.messages(locale);
    await page.goto(site.pathFor(locale, 'home'));
    const button = page.getByRole('button', { name: cookie.customize, exact: true });
    // Shown first, like the reference site, while Reject all and Allow all share the right side.
    const [customizeBox, rejectBox, allowBox] = await Promise.all(
      [
        button,
        page.getByRole('button', { name: cookie.rejectAll, exact: true }),
        page.getByRole('button', { name: cookie.acceptAll, exact: true }),
      ].map(async (control) => (await control.boundingBox())!),
    );
    expect(customizeBox.x + customizeBox.width).toBeLessThan(rejectBox.x);
    expect(rejectBox.x + rejectBox.width).toBeLessThan(allowBox.x);
    expect(Math.abs(rejectBox.width - allowBox.width)).toBeLessThanOrEqual(1);
    expect(await button.evaluate((element) => getComputedStyle(element).order)).toBe('0');
    const collapsed = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    // The expanded state is visible, not only announced.
    expect(await button.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(
      collapsed,
    );
    for (const label of [
      cookie.rejectAll,
      cookie.acceptAll,
      cookie.analytics,
      cookie.advertising,
      cookie.saveChoices,
    ]) {
      await page.keyboard.press('Tab');
      expect(
        await page.evaluate(
          () => document.activeElement?.closest('label, button')?.textContent?.trim() ?? '',
        ),
      ).toBe(label);
    }
  }
});

test('the cookie card has no visible title, hugs the phone edge and floats from 640px', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const { cookie } = site.messages(locale);
  for (const [width, place] of [
    [375, 'edge'],
    [800, 'right'],
    [1280, 'left'],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(site.pathFor(locale, 'privacy'));
    // Named for assistive tech by its label only; no heading takes up a line.
    const banner = page.getByRole('region', { name: cookie.title });
    await expect(banner).toBeVisible();
    await expect(banner.getByRole('heading')).toHaveCount(0);
    await settled(page);
    const box = (await banner.boundingBox())!;
    const borders = await banner.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.borderTopWidth, style.borderLeftWidth];
    });
    // The page width without a scrollbar, which fixed overlays are laid out against.
    const pageWidth = await page.evaluate(() => document.documentElement.clientWidth);
    if (place === 'edge') {
      // Full width on the bottom edge, with only a top border.
      expect(box).toMatchObject({ x: 0, width: pageWidth });
      expect(box.y + box.height).toBe(800);
      expect(borders).toEqual(['1px', '0px']);
      // Customize is an underlined text link at the start of the row, not an outlined button.
      const customize = banner.getByRole('button', { name: cookie.customize, exact: true });
      const look = await customize.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.borderLeftWidth, style.paddingLeft, style.textDecorationLine];
      });
      expect(look).toEqual(['0px', '0px', 'underline']);
      const decisions = banner.getByRole('button', { name: cookie.rejectAll, exact: true });
      // First in reading order: left of the decisions, or above them when long labels wrap.
      const [link, decide] = [(await customize.boundingBox())!, (await decisions.boundingBox())!];
      expect(link.x < decide.x || link.y + link.height <= decide.y).toBe(true);
    } else {
      expect(box.width).toBe(480);
      expect(box.y + box.height).toBe(780);
      expect(borders).toEqual(['1px', '1px']);
      if (place === 'right') expect(box.x + box.width).toBe(pageWidth - 20);
      else expect(box.x).toBe(20);
    }
  }
});

// Layout shifts since the page started loading (only observers see them; buffered includes
// the load), read once site-browser.ts has run and two frames have painted.
async function loadShifts(page: Page, site: Site) {
  const locale = (await page.locator('html').getAttribute('lang')) as Locale;
  await expect(
    page
      .getByRole('group', { name: site.messages(locale).accessibility.themeSelector })
      .getByRole('button', { pressed: true }),
  ).toHaveCount(1);
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const shifts: string[] = [];
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as (PerformanceEntry & {
            value: number;
            sources: { node?: Node | null }[];
          })[])
            shifts.push(
              `${entry.value.toFixed(4)} ${entry.sources.map((source) => (source.node as Element | null)?.className).join(',')}`,
            );
        }).observe({ type: 'layout-shift', buffered: true });
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(shifts)));
      }),
  );
}

test('the language bar sits above the header from the first paint, switches equivalently and stays dismissed', async ({
  browser,
  baseURL,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site: nothing to suggest');
  const suggested = site.messages(first).languageSuggestion;
  const cookie = site.messages(second!).cookie;
  // Privacy has no form, so the Turnstile widget's own load does not count here.
  const path = (locale: Locale) => site.pathFor(locale, 'privacy');
  const query = '?utm_source=bar#main-content';
  for (const [width, height] of [
    [390, 844],
    [1350, 940],
  ]) {
    const where = `${width}px`;
    const context = await browser.newContext({
      baseURL,
      locale: first,
      viewport: { width: width!, height: height! },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    const bar = page.getByRole('region', { name: suggested.label });
    await page.goto(path(second!));
    // A first visit: it is already there, together with the cookie card, and nothing moved.
    expect(await loadShifts(page, site), where).toEqual([]);
    await expect(bar).toBeVisible();
    await expect(page.getByRole('region', { name: cookie.title })).toBeVisible();
    // Written in the language it offers, full width at the very top, above the header.
    await expect(bar).toHaveAttribute('lang', first);
    await expect(bar).toContainText(suggested.message);
    const box = (await bar.boundingBox())!;
    const header = (await page.getByRole('banner').boundingBox())!;
    const pageWidth = await page.evaluate(() => document.documentElement.clientWidth);
    expect([box.x, box.y, box.width], where).toEqual([0, 0, pageWidth]);
    expect(header.y, where).toBe(box.height);
    // One line on a wide screen; on a phone it wraps inside the page width.
    if (width! > 1000) expect(box.height, where).toBeLessThanOrEqual(45);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
      where,
    ).toBeLessThanOrEqual(pageWidth);
    const close = bar.getByRole('button', { name: suggested.dismiss, exact: true });
    const closeBox = (await close.boundingBox())!;
    expect(closeBox.x + closeBox.width, where).toBeLessThanOrEqual(pageWidth);
    // It appears without animation.
    expect(await bar.evaluate((section) => getComputedStyle(section).animationName)).toBe('none');
    // Keyboard: after the skip link, its link and close button come before the header.
    const link = bar.getByRole('link', { name: suggested.switchAction, exact: true });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    // Switching keeps the equivalent page, query and hash, and is remembered.
    await page.goto(`${path(second!)}${query}`);
    await link.click();
    await expect(page).toHaveURL(`${path(first)}${query}`);
    await expect(page.locator('[data-language-suggestion]:visible')).toHaveCount(0);
    await page.goto(path(second!));
    await expect(bar).toBeVisible();
    // Closing keeps the current language; it stays away after a reload, and nothing moves.
    await close.click();
    await expect(bar).toBeHidden();
    await page.reload();
    expect(await loadShifts(page, site), where).toEqual([]);
    await expect(bar).toBeHidden();
    await context.close();
  }
});

test('a returning visitor sees the language bar from the first paint and the footer stays put', async ({
  browser,
  baseURL,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site: nothing to suggest');
  // Both directions: each language's visitor is offered their own on the other's page.
  for (const [browserLocale, pageLocale] of [
    [first, second!],
    [second!, first],
  ]) {
    for (const [width, height] of [
      [390, 844],
      [1350, 940],
    ]) {
      const where = `${browserLocale} visitor on ${pageLocale} at ${width}px`;
      const context = await browser.newContext({
        baseURL,
        locale: browserLocale,
        viewport: { width: width!, height: height! },
      });
      const page = await context.newPage();
      const bar = page.getByRole('region', {
        name: site.messages(browserLocale).languageSuggestion.label,
      });
      await page.goto(site.pathFor(pageLocale, 'home'));
      await dismissConsent(page, site);
      await page.reload();
      expect(await loadShifts(page, site), where).toEqual([]);
      await expect(bar, where).toBeVisible();
      // The footer ends the page, with no room kept for an overlay.
      const [footerEnd, pageEnd] = await page.evaluate(() => [
        document.querySelector('footer')!.getBoundingClientRect().bottom + scrollY,
        document.body.getBoundingClientRect().bottom + scrollY,
      ]);
      expect(footerEnd, where).toBeCloseTo(pageEnd, 0);
      await context.close();
    }
  }
});

test('a visitor whose browser language is the page language never sees the language bar', async ({
  browser,
  baseURL,
  site,
}) => {
  for (const locale of site.locales) {
    const context = await browser.newContext({ baseURL, locale });
    const page = await context.newPage();
    for (const key of ['home', 'privacy'] as const) {
      await page.goto(site.pathFor(locale, key));
      expect(await loadShifts(page, site)).toEqual([]);
      await expect(page.locator('[data-language-suggestion]:visible')).toHaveCount(0);
    }
    await context.close();
  }
});

test('closing the language bar holds for the page when storage refuses writes', async ({
  browser,
  baseURL,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site: nothing to suggest');
  const context = await browser.newContext({ baseURL, locale: first });
  const page = await context.newPage();
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException('Storage disabled', 'SecurityError');
    };
  });
  const suggested = site.messages(first).languageSuggestion;
  const bar = page.getByRole('region', { name: suggested.label });
  const cookie = site.messages(second!).cookie;
  await page.goto(site.pathFor(second!, 'privacy'));
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: suggested.dismiss, exact: true }).click();
  await expect(bar).toBeHidden();
  // Settling cookie settings leaves the dismissal in place.
  await page.getByRole('button', { name: cookie.rejectAll, exact: true }).click();
  await page.getByRole('button', { name: cookie.settings, exact: true }).click();
  await page.getByRole('button', { name: cookie.rejectAll, exact: true }).click();
  await expect(bar).toBeHidden();
  await context.close();
});

test('choosing a language in the header is remembered, so the bar does not offer the one just left', async ({
  browser,
  baseURL,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site: nothing to suggest');
  const context = await browser.newContext({ baseURL, locale: first });
  const page = await context.newPage();
  await installColorProbe(page);
  await page.goto(site.pathFor(first, 'privacy'));
  await dismissConsent(page, site);
  await switchLanguage(page, site, second!);
  await expect(page).toHaveURL(site.pathFor(second!, 'privacy'));
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(
    page.getByRole('region', { name: site.messages(first).languageSuggestion.label }),
  ).toBeHidden();
  // A 404 has no equivalent page in another language, so nothing is offered there.
  await page.evaluate(() => localStorage.removeItem('preferred-locale'));
  await page.goto(`${site.pathFor(second!, 'home')}/missing-offering`);
  await expect(page.locator('[data-language-suggestion]')).toHaveCount(0);
  await context.close();
});

test('choosing after reopening cookie settings hands focus back to the footer control', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const { cookie } = site.messages(locale);
    await page.goto(site.pathFor(locale, 'privacy'));
    await dismissConsent(page, site);
    const trigger = page.getByRole('button', { name: cookie.settings, exact: true });
    // Once with a quick choice, once through the expanded options, using forward Tab only.
    for (const finalChoice of [cookie.rejectAll, cookie.saveChoices]) {
      await trigger.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: cookie.customize, exact: true })).toBeFocused();
      if (finalChoice === cookie.saveChoices) {
        await page.keyboard.press('Enter');
        for (let step = 0; step < 5; step++) await page.keyboard.press('Tab');
      } else {
        await page.keyboard.press('Tab');
      }
      await expect(page.getByRole('button', { name: finalChoice, exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('[data-cookie-banner]')).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  }
});

test('a pointer click that leaves focus on the page still hands focus back after a keyboard choice', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const { cookie } = site.messages(locale);
  await page.goto(site.pathFor(locale, 'privacy'));
  await dismissConsent(page, site);
  const trigger = page.getByRole('button', { name: cookie.settings, exact: true });
  // Safari does not focus a clicked button, so the click arrives while focus is still on body.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await trigger.dispatchEvent('click');
  await expect(page.getByRole('button', { name: cookie.customize, exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: cookie.rejectAll, exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-cookie-banner]')).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('dismissing the cookie card on a first visit moves focus to main content without stealing external focus', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const { cookie } = site.messages(locale);
  const main = page.locator('#main-content');
  const banner = page.locator('[data-cookie-banner]');

  // All three first-visit dismissal paths keep keyboard focus on #main-content instead of body.
  await page.setViewportSize({ width: 1280, height: 480 });
  for (const action of [cookie.rejectAll, cookie.acceptAll, cookie.saveChoices]) {
    await page.goto(site.pathFor(locale, 'privacy'));
    await page.evaluate(() => localStorage.removeItem('cookie-consent'));
    await page.reload();
    await expect(banner).toBeVisible();
    if (action === cookie.saveChoices) {
      await banner.getByRole('button', { name: cookie.customize, exact: true }).click();
    }
    const control = banner.getByRole('button', { name: action, exact: true });
    await control.focus();
    await page.evaluate(() => window.scrollTo(0, 120));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    expect(scrollBefore).toBeGreaterThan(0);
    await page.keyboard.press('Enter');
    await expect(banner).toBeHidden();
    await expect(main).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  }

  // When focus is outside the banner (e.g. external/mouse focus), dismissal must not steal it.
  await page.goto(site.pathFor(locale, 'home'));
  await page.evaluate(() => localStorage.removeItem('cookie-consent'));
  await page.reload();
  await expect(banner).toBeVisible();
  const externalControl = page.locator('[data-site-header] a[href]').first();
  await externalControl.focus();
  await expect(externalControl).toBeFocused();
  await banner.getByRole('button', { name: cookie.rejectAll, exact: true }).dispatchEvent('click');
  await expect(banner).toBeHidden();
  await expect(externalControl).toBeFocused();

  // Cross-tab storage sync preserves external focus, but rescues focus if it was inside the card.
  await page.evaluate(() => localStorage.removeItem('cookie-consent'));
  await page.reload();
  await expect(banner).toBeVisible();
  await externalControl.focus();
  await page.evaluate(() => {
    localStorage.setItem(
      'cookie-consent',
      JSON.stringify({
        consent: { necessary: true, analytics: false, advertising: false },
        updatedAt: new Date().toISOString(),
        version: 3,
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'cookie-consent' }));
  });
  await expect(banner).toBeHidden();
  await expect(externalControl).toBeFocused();

  await page.evaluate(() => localStorage.removeItem('cookie-consent'));
  await page.reload();
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: cookie.rejectAll, exact: true }).focus();
  await page.evaluate(() => {
    localStorage.setItem(
      'cookie-consent',
      JSON.stringify({
        consent: { necessary: true, analytics: false, advertising: false },
        updatedAt: new Date().toISOString(),
        version: 3,
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'cookie-consent' }));
  });
  await expect(banner).toBeHidden();
  await expect(main).toBeFocused();
});

test('cross-tab cookie dismissal clears a stale footer opener while preserving external focus', async ({
  page,
  context,
  site,
}) => {
  const locale = homeLocale(site);
  const { cookie } = site.messages(locale);
  const banner = page.locator('[data-cookie-banner]');
  const main = page.locator('#main-content');
  const footerTrigger = page.getByRole('button', { name: cookie.settings, exact: true });

  await page.goto(site.pathFor(locale, 'privacy'));
  await dismissConsent(page, site);
  await expect(banner).toBeHidden();

  const sibling = await context.newPage();
  await mockWidget(sibling);
  await sibling.goto(site.pathFor(locale, 'home'));
  const siblingBanner = sibling.locator('[data-cookie-banner]');
  await expect(siblingBanner).toBeHidden();

  // Tab A reopens the cookie card from the footer (recording opener), then moves focus outside.
  await footerTrigger.focus();
  await page.keyboard.press('Enter');
  await expect(banner).toBeVisible();
  await expect(siblingBanner).toBeVisible();
  const externalControl = page.locator('[data-site-header] a[href]').first();
  await externalControl.focus();
  await expect(externalControl).toBeFocused();

  // Tab B consents, hiding Tab A's card via storage sync without stealing external focus.
  await siblingBanner.getByRole('button', { name: cookie.rejectAll, exact: true }).click();
  await expect(siblingBanner).toBeHidden();
  await expect(banner).toBeHidden();
  await expect(externalControl).toBeFocused();

  // Tab B reopens and withdraws consent, making Tab A's card reappear unprompted.
  await sibling.getByRole('button', { name: cookie.settings, exact: true }).click();
  await expect(siblingBanner).toBeVisible();
  await expect(banner).toBeVisible();

  // Choosing in Tab A must move focus to #main-content rather than the stale footer trigger.
  await banner.getByRole('button', { name: cookie.rejectAll, exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(banner).toBeHidden();
  await expect(main).toBeFocused();
  await sibling.close();
});

test('dismissing the language suggestion bar moves focus to the header without stealing external focus', async ({
  browser,
  baseURL,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site: nothing to suggest');
  const suggested = site.messages(first).languageSuggestion;

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ baseURL, locale: first, viewport });
    const page = await context.newPage();
    await page.goto(site.pathFor(second!, 'home'));
    const bar = page.getByRole('region', { name: suggested.label });
    await expect(bar).toBeVisible();
    const dismiss = bar.getByRole('button', { name: suggested.dismiss, exact: true });
    await dismiss.focus();
    await page.keyboard.press('Enter');
    await expect(bar).toBeHidden();
    const active = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return {
        tag: el?.tagName ?? '',
        id: el?.id ?? '',
        inHeader: !!el?.closest('[data-site-header]'),
        visible: !!el && el.getClientRects().length > 0,
      };
    });
    expect(active.tag).not.toBe('BODY');
    expect(active.inHeader || active.id === 'main-content').toBe(true);
    expect(active.visible).toBe(true);
    await context.close();
  }

  // External focus outside the language bar is not stolen when the bar is dismissed.
  const context = await browser.newContext({ baseURL, locale: first });
  const page = await context.newPage();
  await page.goto(site.pathFor(second!, 'home'));
  const bar = page.getByRole('region', { name: suggested.label });
  await expect(bar).toBeVisible();
  const externalControl = page.locator('[data-cookie-banner] a[href]').first();
  await externalControl.focus();
  await expect(externalControl).toBeFocused();
  await bar.getByRole('button', { name: suggested.dismiss, exact: true }).dispatchEvent('click');
  await expect(bar).toBeHidden();
  await expect(externalControl).toBeFocused();
  await context.close();
});

test('the language menu opens on hover or click, checks the current language and closes on Escape; one language shows none', async ({
  page,
  site,
}) => {
  if (site.locales.length === 1) {
    // Nothing to switch to: no language menu and no lone language link.
    await page.goto(site.pathFor(homeLocale(site), 'home'));
    await expect(page.locator('[data-language-menu], .mobile-language')).toHaveCount(0);
    await expect(page.locator('[data-locale-link]')).toHaveCount(0);
    return;
  }
  const locale = secondLocale(site)!;
  const name = (language: Locale) => site.localeTable[language].name;
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  const trigger = languageTrigger(page, site, locale);
  await expect(trigger).toHaveText(name(locale));
  const menu = page.locator('[data-language-menu]');
  const list = menu.getByRole('list', { name: site.messages(locale).navigation.language });
  await expect(list).toBeHidden();
  // Hover opens it at once with a fade only, no growing or rising; leaving closes it.
  await trigger.hover();
  await expect(list).toBeVisible();
  const opening = await list.evaluate((panel) =>
    panel.getAnimations().map((animation) => (animation as CSSTransition).transitionProperty),
  );
  expect(opening).toEqual(['opacity']);
  // The current language is marked and checked but is not a link; the others are links.
  const currentOption = list.locator('[aria-current="true"]');
  await expect(currentOption).toHaveText(name(locale));
  await expect(currentOption.locator('svg')).toHaveCount(1);
  for (const language of site.locales.filter((language): boolean => language !== locale))
    await expect(languageLink(page, site, language)).toHaveAttribute('hreflang', language);
  await expect(list.getByRole('link')).toHaveCount(site.locales.length - 1);
  await page.mouse.move(0, 500);
  await expect(list).toBeHidden();
  // Hover-open while focus is elsewhere: Escape closes it without stealing focus, and hover still works after.
  const externalField = page.getByLabel(form(site, locale).fullName, { exact: true });
  await externalField.focus();
  await expect(externalField).toBeFocused();
  await trigger.hover();
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(externalField).toBeFocused();
  await page.mouse.move(0, 500);
  await trigger.hover();
  await expect(list).toBeVisible();
  await page.mouse.move(0, 500);
  await expect(list).toBeHidden();
  // A click right after the hover keeps it open, also once the pointer leaves.
  await trigger.click();
  await expect(list).toBeVisible();
  await page.mouse.move(0, 500);
  await page.waitForTimeout(200);
  await expect(list).toBeVisible();
  await page.mouse.click(5, 500);
  await expect(list).toBeHidden();
  // Keyboard: Arrow Down opens and focuses the first language; Escape closes and returns.
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(list.getByRole('link').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();
  // Hover-open, then Arrow Down into the languages: leaving with the pointer keeps it open.
  await trigger.hover();
  await expect(list).toBeVisible();
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(list.getByRole('link').first()).toBeFocused();
  await page.mouse.move(0, 500);
  await page.waitForTimeout(200);
  await expect(list).toBeVisible();
  await expect(list.getByRole('link').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();
  // A press outside closes it.
  await page.keyboard.press('Enter');
  await expect(list).toBeVisible();
  await page.mouse.click(5, 500);
  await expect(list).toBeHidden();
});

test('the phone menu is a right-side drawer with navigation, the inquiry button and languages', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  for (const [width, drawerWidth] of [
    [375, 320],
    [700, 360],
  ]) {
    await page.setViewportSize({ width: width!, height: 812 });
    await page.goto(site.pathFor(locale, 'home'));
    await dismissConsent(page, site);
    const banner = page.getByRole('banner');
    // The phone header keeps the inquiry button next to the menu button.
    await expect(
      banner.getByRole('link', { name: t.navigation.contactSales, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: t.accessibility.mainNavigation }),
    ).toBeHidden();
    const open = banner.getByRole('button', { name: t.accessibility.openMenu, exact: true });
    await open.click();
    const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    await expect(drawer).toBeVisible();
    await expect(open).toHaveAttribute('aria-expanded', 'true');
    await expect
      .poll(() => drawer.evaluate((dialog) => dialog.getBoundingClientRect().x))
      .toBe(width! - drawerWidth!);
    expect((await drawer.boundingBox())!.width).toBe(drawerWidth);
    // It slides in and focus starts on the close button.
    const close = drawer.getByRole('button', { name: t.accessibility.closeMenu, exact: true });
    await expect(close).toBeFocused();
    const menu = drawer.getByRole('navigation', { name: t.accessibility.mobileNavigation });
    for (const entry of site.pages.filter(
      (item) => 'nav' in item && item.nav === 'main' && item.key !== 'contact',
    ))
      await expect(
        menu.locator(`:scope > ul > li > a[href="${site.pathFor(locale, entry.key)}"]`),
      ).toHaveCount(1);
    await expect(menu.locator('a[aria-current="page"]').first()).toHaveAttribute(
      'href',
      site.pathFor(locale, 'home'),
    );
    const cta = menu.getByRole('link', { name: t.navigation.contactSales, exact: true });
    expect((await cta.boundingBox())!.width).toBeGreaterThan(drawerWidth! - 40);
    // Focus stays inside the open drawer.
    for (let presses = 0; presses < 12; presses++) {
      await page.keyboard.press('Tab');
      expect(
        await drawer.evaluate((dialog) => dialog.contains(document.activeElement)),
        `Tab ${presses}`,
      ).toBe(true);
    }
    // The close button slides it out first, then closes and hands focus back.
    await close.click();
    await expect(drawer).toHaveAttribute('data-closing', '');
    await expect(drawer).toBeHidden();
    await expect(open).toBeFocused();
    await expect(open).toHaveAttribute('aria-expanded', 'false');
    // Escape and a press on the dimmed page close it as well.
    await open.click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await open.click();
    await expect(close).toBeFocused();
    await page.mouse.click(10, 400);
    await expect(drawer).toBeHidden();
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).overflow))
      .not.toBe('hidden');
  }
  // Languages collapse at the bottom; each one is a 44px row and the current one is checked.
  const second = secondLocale(site);
  if (second) {
    await page.setViewportSize({ width: 375, height: 812 });
    await openLanguages(page, site);
    const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    const current = drawer.locator('[aria-current="true"]');
    await expect(current).toHaveText(site.localeTable[locale].name);
    expect((await current.boundingBox())!.height).toBe(44);
    expect((await languageLink(page, site, second).boundingBox())!.height).toBe(44);
    await languageLink(page, site, second).click();
    await expect(page).toHaveURL(site.pathFor(second, 'home'));
  }
});

// Every transition the phone drawer and its backdrop start, as they start.
type DrawerTransition = { property: string; pseudo: string; duration: number; easing: string };
const recordDrawerTransitions = (page: Page) =>
  page.locator('[data-mobile-drawer]').evaluate((element) => {
    const started: DrawerTransition[] = [];
    (window as unknown as { drawerTransitions: DrawerTransition[] }).drawerTransitions = started;
    element.addEventListener('transitionrun', (event) => {
      if (!(event instanceof TransitionEvent) || event.target !== element) return;
      const transition = document
        .getAnimations()
        .find(
          (animation) =>
            (animation as CSSTransition).transitionProperty === event.propertyName &&
            (animation.effect as KeyframeEffect).pseudoElement === (event.pseudoElement || null),
        );
      const timing = transition?.effect?.getComputedTiming();
      started.push({
        property: event.propertyName,
        pseudo: event.pseudoElement,
        duration: Number(timing?.duration),
        easing: String(timing?.easing),
      });
    });
  });
const drawerTransitions = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { drawerTransitions: DrawerTransition[] }).drawerTransitions.splice(0),
  );
const slides = (transitions: DrawerTransition[]) =>
  transitions
    .filter((transition) => transition.property === 'translate')
    .map(({ duration, easing }) => ({ duration, easing }));

test('the phone drawer slides in over 250ms and out over 200ms, turns back mid-slide and moves at once from the keyboard', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);
  const open = page
    .getByRole('banner')
    .getByRole('button', { name: t.accessibility.openMenu, exact: true });
  const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
  const close = drawer.getByRole('button', { name: t.accessibility.closeMenu, exact: true });
  const openX = 390 - 320;
  const curve = 'cubic-bezier(0.32, 0.72, 0, 1)';
  await recordDrawerTransitions(page);

  // A tap slides it in over 250ms and the close button slides it out over 200ms.
  await open.click();
  await expect(close).toBeFocused();
  await close.click();
  await expect(drawer).toBeHidden();
  expect(slides(await drawerTransitions(page))).toEqual([
    { duration: 250, easing: curve },
    { duration: 200, easing: curve },
  ]);

  // A tap on close while it is still sliding in turns it back from where it is: it never
  // jumps fully open first.
  await page.evaluate(() => {
    const element = document.querySelector<HTMLDialogElement>('[data-mobile-drawer]')!;
    const closer = element.querySelector<HTMLButtonElement>('[data-mobile-close]')!;
    const track: number[] = [];
    (window as unknown as { track: number[] }).track = track;
    const frame = () => {
      const x = element.getBoundingClientRect().x;
      if (element.open && !track.length && x < innerWidth - 40) {
        track.push(x);
        closer.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      } else if (track.length) track.push(x);
      if (element.open || !track.length) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await open.click();
  await expect(drawer).toBeHidden();
  const track = await page.evaluate(() => (window as unknown as { track: number[] }).track);
  expect(track[0], 'the close lands mid-slide').toBeGreaterThan(openX);
  for (let index = 1; index < track.length; index++)
    expect(track[index], `frame ${index}`).toBeGreaterThanOrEqual(track[index - 1]!);
  await drawerTransitions(page);

  // Enter on the menu button opens it already in place; Escape closes it at once.
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  expect(await drawer.evaluate((dialog) => dialog.getBoundingClientRect().x)).toBe(openX);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(open).toBeFocused();
  expect(await drawerTransitions(page)).toEqual([]);
  // A tap still slides it out after a keyboard open.
  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await close.click();
  await expect(drawer).toBeHidden();
  expect(slides(await drawerTransitions(page))).toEqual([{ duration: 200, easing: curve }]);
});

test('with reduced motion the drawer and overlays stop moving but keep short fades', async ({
  page,
  site,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const locale = homeLocale(site);
  const t = site.messages(locale);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(site.pathFor(locale, 'home'));
  // The cookie card fades in over 200ms without rising.
  const entrance = await page.locator('[data-cookie-banner]').evaluate((card) => {
    if (!(card instanceof HTMLElement)) throw new Error('Expected HTMLElement');
    card.style.animation = 'none';
    void card.offsetWidth;
    card.style.animation = '';
    const timing = ['offset', 'computedOffset', 'easing', 'composite'];
    return card.getAnimations().map((animation) => ({
      duration: animation.effect!.getComputedTiming().duration,
      properties: [
        ...new Set(
          (animation.effect as KeyframeEffect)
            .getKeyframes()
            .flatMap((frame) => Object.keys(frame).filter((key) => !timing.includes(key))),
        ),
      ],
    }));
  });
  expect(entrance).toEqual([{ duration: 200, properties: ['opacity'] }]);
  await dismissConsent(page, site);
  // The drawer appears in place and goes at once; only its backdrop fades, within 200ms.
  const open = page
    .getByRole('banner')
    .getByRole('button', { name: t.accessibility.openMenu, exact: true });
  const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
  await recordDrawerTransitions(page);
  await open.click();
  await expect(drawer).toBeVisible();
  expect(await drawer.evaluate((dialog) => dialog.getBoundingClientRect().x)).toBe(390 - 320);
  await settled(page);
  await drawer.getByRole('button', { name: t.accessibility.closeMenu, exact: true }).click();
  await expect(drawer).toBeHidden();
  const started = await drawerTransitions(page);
  expect(slides(started)).toEqual([]);
  expect(
    started
      .filter((transition) => transition.property === 'opacity')
      .map(({ pseudo, duration }) => ({ pseudo, duration })),
  ).toEqual([
    { pseudo: '::backdrop', duration: 200 },
    { pseudo: '::backdrop', duration: 200 },
  ]);
});

test('holding an enabled button keeps colour feedback and drops active scale only under reduced motion', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  const f = form(site, locale);
  const home = site.pathFor(locale, 'home');
  const readButtonState = (target: ReturnType<Page['locator']>) =>
    target.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        scale: style.scale,
        background: window.rgba(style.backgroundColor).join(),
      };
    });
  const pressAndRead = async (target: ReturnType<Page['locator']>) => {
    await target.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await settled(page);
    const resting = await readButtonState(target);
    const box = (await target.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await settled(page);
    const pressed = await readButtonState(target);
    // Move off the target before releasing so the press-and-hold does not submit or navigate.
    await page.mouse.move(0, 0);
    await page.mouse.up();
    await settled(page);
    return { resting, pressed };
  };

  for (const reducedMotion of ['reduce', 'no-preference'] as const) {
    const expectedScale = reducedMotion === 'reduce' ? 'none' : '0.98';
    await page.emulateMedia({ reducedMotion });

    // Primary <button class="button"> on the contact form (enabled once verification completes).
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    await expect(submit).toBeEnabled();
    const primaryActiveBg = await tokenColor(page, '--button-primary-hover-bg');
    const primary = await pressAndRead(submit);
    expect(primary.resting.scale, `${reducedMotion} primary resting scale`).toBe('none');
    expect(primary.pressed.scale, `${reducedMotion} primary pressed scale`).toBe(expectedScale);
    expect(primary.pressed.background, `${reducedMotion} primary pressed bg changes`).not.toBe(
      primary.resting.background,
    );
    expect(primary.pressed.background, `${reducedMotion} primary pressed bg token`).toBe(
      primaryActiveBg,
    );

    // Outline <a class="button outline"> on the not-found page.
    await page.goto(`${home === '/' ? '' : home}/missing-offering`);
    const outlineButton = page
      .locator('main')
      .getByRole('link', { name: t.footer.sections.navigation.contact, exact: true });
    const outlineActiveBg = await tokenColor(page, '--button-outline-hover-bg');
    const outline = await pressAndRead(outlineButton);
    expect(outline.resting.scale, `${reducedMotion} outline resting scale`).toBe('none');
    expect(outline.pressed.scale, `${reducedMotion} outline pressed scale`).toBe(expectedScale);
    expect(outline.pressed.background, `${reducedMotion} outline pressed bg changes`).not.toBe(
      outline.resting.background,
    );
    expect(outline.pressed.background, `${reducedMotion} outline pressed bg token`).toBe(
      outlineActiveBg,
    );
  }
});

test('configured submenus open as a full-width panel with keyboard support and collapse in the phone drawer', async ({
  page,
  site,
}) => {
  const [menu] = site.navMenus;
  test.skip(!menu, 'no submenu configured');
  const locale = homeLocale(site);
  const t = site.messages(locale);
  const labels = site.menuLabels(locale, menu!);
  const linkNames = menu!.groups.flatMap((group) =>
    group.links.map((link) =>
      'page' in link
        ? link.page === 'home'
          ? t.navigation.home
          : site.pageContent(locale, link.page as Exclude<typeof link.page, 'home'>).metadata.title
        : `${labels.links![link.key]} (${t.accessibility.opensInNewTab})`,
    ),
  );
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);
  const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
  const trigger = nav.getByRole('button', { name: labels.label, exact: true });
  const panel = page.locator(`#${await trigger.getAttribute('aria-controls')}`);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
  // Hover opens it after a short delay: full width under the header, grouped, page dimmed.
  await trigger.hover();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  const box = (await panel.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(page.viewportSize()!.width);
  expect(box.y).toBe((await page.getByRole('banner').boundingBox())!.height - 1);
  for (const group of menu!.groups)
    await expect(
      panel.getByRole('list', { name: labels.groups[group.key], exact: true }),
    ).toBeVisible();
  for (const name of linkNames)
    await expect(panel.getByRole('link', { name, exact: true })).toBeVisible();
  const external = panel.locator('a[target="_blank"]');
  for (const link of await external.all())
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  const dim = await panel.evaluate(
    (element) => window.rgba(getComputedStyle(element, '::after').backgroundColor)[3]!,
  );
  expect(Math.abs(dim - 128)).toBeLessThanOrEqual(1);
  // Leaving closes it; hover-open with external focus closes on Escape without stealing focus.
  await page.mouse.move(5, 600);
  await expect(panel).toBeHidden();
  const externalControl = page
    .getByRole('banner')
    .getByRole('link', { name: t.navigation.contactSales, exact: true });
  await externalControl.focus();
  await expect(externalControl).toBeFocused();
  await trigger.hover();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(externalControl).toBeFocused();
  // Hover-open with focus on a sibling nav link also preserves that focus on Escape, and hover still works after.
  const siblingLink = nav.locator(':scope > ul > li > a').first();
  await page.mouse.move(5, 600);
  await siblingLink.focus();
  await expect(siblingLink).toBeFocused();
  await trigger.hover();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(siblingLink).toBeFocused();
  await page.mouse.move(5, 600);
  await trigger.hover();
  await expect(panel).toBeVisible();
  await page.mouse.move(5, 600);
  await expect(panel).toBeHidden();
  // A click toggles it; a press outside closes it.
  await trigger.click();
  await expect(panel).toBeVisible();
  await page.mouse.click(5, 700);
  await expect(panel).toBeHidden();
  // Keyboard: Enter opens and focuses the first link, arrows and Home/End move within the
  // panel, Escape closes it and returns focus to the button.
  await trigger.focus();
  await page.keyboard.press('Enter');
  const links = panel.getByRole('link');
  await expect(links.first()).toBeFocused();
  if (linkNames.length > 1) {
    await page.keyboard.press('ArrowDown');
    await expect(links.nth(1)).toBeFocused();
    await page.keyboard.press('End');
    await expect(links.last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(links.first()).toBeFocused();
  }
  // With focus kept in the open panel, hovering another top-level item, the current page
  // included, highlights only that item.
  const color = (target: ReturnType<Page['locator']>) =>
    target.evaluate((element) => window.rgba(getComputedStyle(element).color).join());
  const foreground = await tokenColor(page, '--foreground');
  const muted = await tokenColor(page, '--muted-foreground');
  const topItems = await nav.locator(':scope > ul > li > :is(a, button)').all();
  for (const hovered of await nav.locator(':scope > ul > li > a').all()) {
    await hovered.hover();
    await settled(page);
    const name = (await hovered.textContent())!.trim();
    for (const item of topItems) {
      const same = await item.evaluate(
        (element, other) => element === other,
        await hovered.elementHandle(),
      );
      expect(
        await color(item),
        `${(await item.textContent())!.trim()} while ${name} is hovered`,
      ).toBe(same ? foreground : muted);
    }
    await expect(panel).toBeVisible();
    await expect(links.first()).toBeFocused();
  }
  await page.mouse.move(5, 700);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('ArrowDown');
  await expect(links.first()).toBeFocused();
  // Focus leaving the navigation closes the panel so it never covers what comes next.
  for (
    let presses = 0;
    presses <= linkNames.length && (await nav.evaluate((n) => n.contains(document.activeElement)));
    presses++
  )
    await page.keyboard.press('Tab');
  await expect(panel).toBeHidden();
  // Phone: the same links inside a collapsible section of the drawer.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('button', { name: t.accessibility.openMenu, exact: true }).click();
  const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
  const section = drawer.locator('details', { has: page.getByText(labels.label, { exact: true }) });
  await expect(section.getByRole('link').first()).toBeHidden();
  await section.locator('summary').click();
  for (const name of linkNames)
    await expect(section.getByRole('link', { name, exact: true })).toBeVisible();
});

test('when a submenu and a language menu are both open, Escape closes the focused menu first without stealing external focus', async ({
  page,
  site,
}) => {
  test.skip(site.locales.length < 2, 'single-language site has no language menu');
  const locale = homeLocale(site);
  const t = site.messages(locale);
  const path = site.pathFor(locale, 'home');
  // The template ships with multiple languages and no configured submenu; inject one matching
  // SiteHeader's markup when absent so both desktop menus are bound by the same header script.
  const configuredMenu = site.navMenus[0];
  const submenuLabel = configuredMenu ? site.menuLabels(locale, configuredMenu).label : 'Resources';
  if (!configuredMenu) {
    const termsPath = site.pathFor(locale, 'terms');
    const termsTitle = escapeHtml(site.pageContent(locale, 'terms').metadata.title);
    const submenuItem = `<li class="nav-menu" data-nav-menu="resources"><button type="button" class="header-nav-item" aria-expanded="false" aria-controls="header-nav-panel-resources" data-nav-trigger="resources">${escapeHtml(submenuLabel)}</button><div class="nav-panel" id="header-nav-panel-resources" data-nav-panel><div class="nav-panel-inner"><div class="nav-group"><ul aria-label="${escapeHtml(submenuLabel)}"><li><a class="nav-sub-link" href="${termsPath}"><span>${termsTitle}</span></a></li></ul></div></div></div></li>`;
    await page.route(
      (url) => url.pathname === path,
      async (route) => {
        if (route.request().resourceType() !== 'document') return route.continue();
        const response = await route.fetch();
        const html = (await response.text()).replace(
          /(<ul\b[^>]*\bdata-header-nav\b[^>]*>[\s\S]*?)(<\/ul>)/,
          `$1${submenuItem}$2`,
        );
        await route.fulfill({ response, body: html });
      },
    );
  }
  await page.goto(path);
  await dismissConsent(page, site);
  const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
  const navTrigger = nav.getByRole('button', { name: submenuLabel, exact: true });
  const navPanel = page.locator(`#${await navTrigger.getAttribute('aria-controls')}`);
  const langTrigger = languageTrigger(page, site, locale);
  const langList = page
    .locator('[data-language-menu]')
    .getByRole('list', { name: t.navigation.language });

  // 1. Keyboard-open language menu (focus on language link), then hover-open nav submenu.
  await langTrigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(langList).toBeVisible();
  await expect(langList.getByRole('link').first()).toBeFocused();
  await navTrigger.hover();
  await expect(navPanel).toBeVisible();
  // Wait past the language menu close timer (80ms) to confirm both menus remain stably open.
  await page.waitForTimeout(150);
  await expect(langList).toBeVisible();
  await expect(navPanel).toBeVisible();
  // First Escape closes the focused language menu and returns focus to the language trigger.
  await page.keyboard.press('Escape');
  await expect(langList).toBeHidden();
  await expect(langTrigger).toBeFocused();
  await expect(navPanel).toBeVisible();
  // Second Escape closes the unfocused hover nav submenu without stealing focus from langTrigger.
  await page.keyboard.press('Escape');
  await expect(navPanel).toBeHidden();
  await expect(navTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(langTrigger).toBeFocused();

  // 2. Keyboard-open nav submenu (focus on panel link), then hover-open language menu.
  await page.mouse.move(5, 600);
  await navTrigger.focus();
  await page.keyboard.press('Enter');
  await expect(navPanel).toBeVisible();
  await expect(navPanel.getByRole('link').first()).toBeFocused();
  await langTrigger.hover();
  await expect(langList).toBeVisible();
  // Wait past the nav submenu close timer (150ms) to confirm both menus remain stably open.
  await page.waitForTimeout(200);
  await expect(navPanel).toBeVisible();
  await expect(langList).toBeVisible();
  // First Escape closes the focused nav submenu and returns focus to the nav trigger.
  await page.keyboard.press('Escape');
  await expect(navPanel).toBeHidden();
  await expect(navTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(navTrigger).toBeFocused();
  await expect(langList).toBeVisible();
  // Second Escape closes the unfocused hover language menu without stealing focus from navTrigger.
  await page.keyboard.press('Escape');
  await expect(langList).toBeHidden();
  await expect(navTrigger).toBeFocused();

  // 3. External focus: hover-opening either menu and pressing Escape preserves external focus.
  const externalControl = page
    .getByRole('banner')
    .getByRole('link', { name: t.navigation.contactSales, exact: true });
  await page.mouse.move(5, 600);
  await externalControl.focus();
  await expect(externalControl).toBeFocused();
  await navTrigger.hover();
  await expect(navPanel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(navPanel).toBeHidden();
  await expect(externalControl).toBeFocused();
  await page.mouse.move(5, 600);
  await langTrigger.hover();
  await expect(langList).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(langList).toBeHidden();
  await expect(externalControl).toBeFocused();
});

test('every registered page is linked from its navigation, and content pages get the page shell', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const t = site.messages(locale);
    await page.goto(site.pathFor(locale, 'home'));
    const main = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
    const footer = page.getByRole('contentinfo');
    const footerNav = footer.getByRole('navigation', {
      name: t.accessibility.footerNavigation,
    });
    const footerNavigationColumn = footerNav.locator(':scope > div', {
      has: page.getByRole('heading', {
        level: 2,
        name: t.footer.columns.navigation,
        exact: true,
      }),
    });
    const footerSupportColumn = footerNav.locator(':scope > div', {
      has: page.getByRole('heading', {
        level: 2,
        name: t.footer.columns.support,
        exact: true,
      }),
    });
    await expect(
      page.getByRole('banner').getByRole('link', { name: t.navigation.contactSales, exact: true }),
    ).toHaveAttribute('href', site.pathFor(locale, 'contact'));
    for (const entry of site.pages) {
      const { key } = entry;
      const href = site.pathFor(locale, key);
      const nav = 'nav' in entry ? entry.nav : undefined;
      const where = `${locale} ${key} ${nav ?? 'no nav'}`;
      // Contact is the header's button rather than a navigation link.
      await expect(main.locator(`:scope > ul > li > a[href="${href}"]`), where).toHaveCount(
        nav === 'main' && key !== 'contact' ? 1 : 0,
      );
      // Scope footer route counts to semantic columns under nav.footer-columns so cross-region
      // repeats (such as a .footer-brand CTA) are allowed while missing or same-column duplicates fail.
      if (nav === 'main') {
        await expect(footerNavigationColumn.locator(`a[href="${href}"]`), where).toHaveCount(1);
        await expect(footerSupportColumn.locator(`a[href="${href}"]`), where).toHaveCount(0);
      } else if (nav === 'support') {
        await expect(footerSupportColumn.locator(`a[href="${href}"]`), where).toHaveCount(1);
        await expect(footerNavigationColumn.locator(`a[href="${href}"]`), where).toHaveCount(0);
      } else {
        await expect(footerNav.locator(`a[href="${href}"]`), where).toHaveCount(0);
      }
    }
  }
  // Owner pages that are not legal text: a contents card when they have sections, no
  // last-updated line.
  const contentPages = site.pages.filter(({ kind }) => (kind as string) === 'content');
  let contentPagesWithToc = 0;
  for (const locale of site.locales)
    for (const { key } of contentPages) {
      const t = site.messages(locale);
      const content = site.pageContent(locale, key as Exclude<typeof key, 'home'>);
      const sections = [...content.content.matchAll(/^## (.+)$/gm)].length;
      if (sections > 0) contentPagesWithToc++;
      await page.goto(site.pathFor(locale, key));
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(content.metadata.title);
      await expect(
        page.getByRole('navigation', { name: t.legal.tableOfContents }).getByRole('link'),
      ).toHaveCount(sections);
      await expect(page.getByRole('main').locator('time')).toHaveCount(0);
    }
  // The template ships legal pages only; the derived fixture adds a content page with sections.
  test.info().annotations.push({ type: 'content pages', description: String(contentPages.length) });
  if (test.info().project.name === 'derived') {
    expect(
      contentPagesWithToc,
      'derived project must exercise content page TOC with section links',
    ).toBeGreaterThan(0);
  }
});

test('dark tokens match for the system preference and the explicit choice; main text pairs reach 4.5:1', async ({
  page,
  site,
}) => {
  await page.goto(site.pathFor(homeLocale(site), 'home'));
  // Every custom property the stylesheets declare on :root, as the page resolves it.
  const tokens = () =>
    page.evaluate(() => {
      const names = new Set<string>();
      for (const sheet of document.styleSheets)
        for (const rule of sheet.cssRules) {
          const rules = rule instanceof CSSMediaRule ? [...rule.cssRules] : [rule];
          for (const inner of rules)
            if (inner instanceof CSSStyleRule && inner.selectorText.includes(':root'))
              for (const name of inner.style) if (name.startsWith('--')) names.add(name);
        }
      const style = getComputedStyle(document.documentElement);
      return Object.fromEntries(
        [...names].sort().map((name) => [name, style.getPropertyValue(name).trim()]),
      );
    });
  const theme = (value?: string) =>
    page.evaluate((value) => {
      if (value) document.documentElement.dataset.theme = value;
      else delete document.documentElement.dataset.theme;
    }, value);
  const themes: Record<string, Record<string, string>> = {};
  for (const [name, scheme, choice] of [
    ['light (system)', 'light', undefined],
    ['light (chosen over a dark system)', 'dark', 'light'],
    ['dark (system)', 'dark', undefined],
    ['dark (chosen over a light system)', 'light', 'dark'],
  ] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await theme(choice);
    themes[name] = await tokens();
  }
  expect(Object.keys(themes['dark (system)']!).length).toBeGreaterThan(5);
  // The three token blocks must not drift apart: one edited, another forgotten.
  expect(themes['dark (system)']).toEqual(themes['dark (chosen over a light system)']);
  expect(themes['light (system)']).toEqual(themes['light (chosen over a dark system)']);
  expect(themes['dark (system)']).not.toEqual(themes['light (system)']);
  const pairs = [
    ['--button-primary-fg', '--button-primary-bg'],
    ['--button-primary-fg', '--button-primary-hover-bg'],
    ['--foreground', '--background'],
    ['--muted-foreground', '--background'],
    ['--muted-foreground', '--card'],
    ['--muted-foreground', '--popover'],
    ['--success-foreground', '--success-muted'],
    ['--warning-foreground', '--warning-muted'],
    ['--error-foreground', '--error-muted'],
    ['--info-foreground', '--info-muted'],
    ['--theme-switch-icon', '--background'],
  ] as const;
  const resolved = await page.evaluate(
    ({ themes, pairs }) =>
      Object.entries(themes).flatMap(([name, tokens]) =>
        pairs.map(([text, background]) => ({
          pair: `${name} ${text} on ${background}`,
          text,
          textColor: tokens[text]!,
          textRgba: window.rgba(tokens[text]!),
          background,
          backgroundColor: tokens[background]!,
          backgroundRgba: window.rgba(tokens[background]!),
        })),
      ),
    { themes: { light: themes['light (system)']!, dark: themes['dark (system)']! }, pairs },
  );
  const opaque = (token: string, color: string, values: number[]) => {
    if (values[3]! < 255)
      throw new Error(`${token} resolves to non-opaque ${color}; contrast needs opaque colours`);
    return values;
  };
  const ratios = resolved.map((entry) => ({
    pair: entry.pair,
    ratio: contrastRatio(
      opaque(entry.text, entry.textColor, entry.textRgba),
      opaque(entry.background, entry.backgroundColor, entry.backgroundRgba),
    ),
  }));
  for (const { pair, ratio } of ratios)
    // Theme switcher icons are graphics, so they need 3:1 (WCAG 1.4.11), not text contrast.
    expect(ratio, pair).toBeGreaterThanOrEqual(pair.includes('--theme-switch-icon') ? 3 : 4.5);
  await test.info().attach('theme-token-contrast', {
    body: JSON.stringify(ratios, null, 2),
    contentType: 'application/json',
  });
});

test('the theme switcher shows the current theme and the header brand follows the logo configuration', async ({
  page,
  site,
}) => {
  for (const [index, locale] of site.locales.entries()) {
    const t = site.messages(locale);
    await page.goto(site.pathFor(locale, 'home'));
    await dismissConsent(page, site);
    const group = page.getByRole('group', { name: t.accessibility.themeSelector });
    const buttons = group.getByRole('button');
    await expect(buttons).toHaveCount(3);
    for (const [position, name] of [t.theme.system, t.theme.light, t.theme.dark].entries())
      await expect(buttons.nth(position)).toHaveAccessibleName(name);
    // The first language picks the theme; later ones show the choice it persisted.
    if (index === 0) await themeButton(page, site, locale, 'dark').click();
    await expect(group.getByRole('button', { pressed: true })).toHaveAccessibleName(t.theme.dark);
    await expect(group.getByRole('button', { pressed: false })).toHaveCount(2);
  }
  // The header never shows the site name; a configured logo stands alone and is inverted in
  // dark themes so a dark-on-light logo stays visible.
  const banner = page.getByRole('banner');
  // The brand slot holds the logo image only, never the site name as text.
  await expect(banner.locator('.header-left')).toHaveText('');
  const logoConfig = site.site.brandAssets.logo;
  const logo = banner.locator('.brand img');
  if (logoConfig?.status === 'ready') {
    await expect(logo).toBeVisible();
    expect((await logo.boundingBox())!.height).toBe(32);
    if (logoConfig.invertInDark === false) {
      await expect(logo).toHaveAttribute('data-invert-in-dark', 'false');
      await expect(logo).toHaveCSS('filter', 'none');
    } else {
      await expect(logo).not.toHaveAttribute('data-invert-in-dark');
      await expect(logo).toHaveCSS('filter', 'invert(1)');
    }
    await themeButton(page, site, site.locales.at(-1)!, 'light').click();
    await expect(logo).toHaveCSS('filter', 'none');
  } else await expect(logo).toHaveCount(0);
});

// Sample two horizontal points (25% and 75% width, vertical center) from the composited logo screenshot.
async function sampleLogoRgb(page: Page, logo: ReturnType<Page['locator']>) {
  const png = await logo.screenshot();
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  return page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    const y = Math.floor(image.height / 2);
    const at = (x: number) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
    return {
      left: at(Math.floor(image.width * 0.25)),
      right: at(Math.floor(image.width * 0.75)),
    };
  }, dataUrl);
}

const expectTwoColorPreserved = (pixels: { left: number[]; right: number[] }) => {
  // Left half stays crimson red (#e11d48 = 225, 29, 72)
  expect(pixels.left[0]).toBeGreaterThan(200);
  expect(pixels.left[1]).toBeLessThan(60);
  expect(pixels.left[2]).toBeLessThan(100);
  // Right half stays sky blue (#0284c7 = 2, 132, 199)
  expect(pixels.right[0]).toBeLessThan(40);
  expect(pixels.right[1]).toBeGreaterThan(110);
  expect(pixels.right[2]).toBeGreaterThan(175);
};

async function expectLogoDecoded(logo: ReturnType<Page['locator']>) {
  await expect(logo).toBeVisible();
  await expect
    .poll(() =>
      logo.evaluate(
        (img: HTMLImageElement) => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
      ),
    )
    .toBe(true);
}

async function withBuiltLogoFixture(
  options: { svg: string; invertInDark?: boolean },
  run: (ctx: {
    fixtureSite: Awaited<ReturnType<typeof loadSite>>;
    homeUrl: string;
    locale: ReturnType<typeof homeLocale>;
  }) => Promise<void>,
) {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-logo-fixture-'));
  let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
  try {
    const { publicDir } = stageFixtureSite(fixture);
    writeOwnedFile(fixture, join(publicDir, 'brand/logo.svg'), options.svg);
    const identity = JSON.parse(readFileSync(join(fixture, 'src/site-data.json'), 'utf8'));
    writeOwnedFile(
      fixture,
      join(fixture, 'src/site-data.json'),
      JSON.stringify(
        {
          ...identity,
          brandAssets: {
            ...identity.brandAssets,
            logo: {
              status: 'ready',
              horizontal: '/brand/logo.svg',
              width: 160,
              height: 40,
              ...(options.invertInDark === undefined ? {} : { invertInDark: options.invertInDark }),
            },
          },
        },
        null,
        2,
      ),
    );
    const build = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
      {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          PUBLIC_APP_ENV: 'experiment',
          PUBLIC_SITE_URL: 'https://example.invalid',
          ...testOfflineEnv,
        },
        ...testBuildSpawnOptions,
      },
    );
    expect(build.error).toBeUndefined();
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

    harness = await startHarness({ root: fixture });
    const fixtureSite = await loadSite(fixture);
    const locale = homeLocale(fixtureSite);
    const homeUrl = `${harness.url}${fixtureSite.pathFor(locale, 'home')}`;
    await run({ fixtureSite, homeUrl, locale });
  } finally {
    if (harness) await harness.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}

test('header logo dark-mode inversion follows site logo configuration across light, manual dark, and system dark mode', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const home = site.pathFor(locale, 'home');
  const logoConfig = site.site.brandAssets.logo;
  const logo = page.getByRole('banner').locator('.brand img');

  if (logoConfig?.status !== 'ready') {
    // No logo configured: unchanged across light, manual dark, and system dark mode.
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(home);
    await dismissConsent(page, site);
    await expect(logo).toHaveCount(0);
    await themeButton(page, site, locale, 'light').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(logo).toHaveCount(0);
    await themeButton(page, site, locale, 'dark').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(logo).toHaveCount(0);
    await themeButton(page, site, locale, 'system').click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    await expect(logo).toHaveCount(0);
    return;
  }

  const invertInDark = logoConfig.invertInDark !== false;

  // Explicitly select light, manual dark, and system dark themes against the checkout's real logo asset.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(home);
  await dismissConsent(page, site);
  await expectLogoDecoded(logo);
  if (invertInDark) await expect(logo).not.toHaveAttribute('data-invert-in-dark');
  else await expect(logo).toHaveAttribute('data-invert-in-dark', 'false');

  // Light mode: never inverted.
  await themeButton(page, site, locale, 'light').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(logo).toHaveCSS('filter', 'none');

  // Manual dark mode: invert by default, preserve when invertInDark is false.
  await themeButton(page, site, locale, 'dark').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(logo).toHaveCSS('filter', invertInDark ? 'invert(1)' : 'none');

  // System dark mode: invert by default, preserve when invertInDark is false.
  await themeButton(page, site, locale, 'system').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await expect(logo).toHaveCSS('filter', invertInDark ? 'invert(1)' : 'none');
});

test('a built site with brandAssets.logo.invertInDark set to false preserves two-color logo pixels in dark mode', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'derived', 'fixed invertInDark=false fixture runs once');
  await withBuiltLogoFixture(
    {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="80" height="40" fill="#e11d48"/><rect x="80" width="80" height="40" fill="#0284c7"/></svg>\n',
      invertInDark: false,
    },
    async ({ fixtureSite, homeUrl, locale }) => {
      const logo = page.getByRole('banner').locator('.brand img');

      // Explicitly select light, manual dark, and system dark themes (real built HTML & SVG served by workerd, zero mocking).
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.goto(homeUrl);
      await dismissConsent(page, fixtureSite);
      await expectLogoDecoded(logo);
      await expect(logo).toHaveAttribute('data-invert-in-dark', 'false');

      // Light mode: unaffected, two-color logo keeps original colors.
      await themeButton(page, fixtureSite, locale, 'light').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(logo).toHaveCSS('filter', 'none');
      expectTwoColorPreserved(await sampleLogoRgb(page, logo));

      // Manual dark mode: two-color logo keeps original colors.
      await themeButton(page, fixtureSite, locale, 'dark').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(logo).toHaveCSS('filter', 'none');
      expectTwoColorPreserved(await sampleLogoRgb(page, logo));

      // System dark mode: two-color logo keeps original colors.
      await themeButton(page, fixtureSite, locale, 'system').click();
      await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      await expect(logo).toHaveCSS('filter', 'none');
      expectTwoColorPreserved(await sampleLogoRgb(page, logo));
    },
  );
});

test('a built site with default brandAssets.logo inverts monochrome logo pixels in dark mode', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'derived', 'fixed default-invert fixture runs once');
  await withBuiltLogoFixture(
    {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="160" height="40" fill="#000000"/></svg>\n',
    },
    async ({ fixtureSite, homeUrl, locale }) => {
      const logo = page.getByRole('banner').locator('.brand img');

      await page.emulateMedia({ colorScheme: 'dark' });
      await page.goto(homeUrl);
      await dismissConsent(page, fixtureSite);
      await expectLogoDecoded(logo);
      await expect(logo).not.toHaveAttribute('data-invert-in-dark');

      // Light mode: black monochrome logo is not inverted.
      await themeButton(page, fixtureSite, locale, 'light').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(logo).toHaveCSS('filter', 'none');
      expect((await sampleLogoRgb(page, logo)).left.every((c) => c <= 20)).toBe(true);

      // Manual dark mode: black monochrome logo inverts to white.
      await themeButton(page, fixtureSite, locale, 'dark').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(logo).toHaveCSS('filter', 'invert(1)');
      expect((await sampleLogoRgb(page, logo)).left.every((c) => c >= 235)).toBe(true);

      // System dark mode: black monochrome logo inverts to white.
      await themeButton(page, fixtureSite, locale, 'system').click();
      await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      await expect(logo).toHaveCSS('filter', 'invert(1)');
      expect((await sampleLogoRgb(page, logo)).left.every((c) => c >= 235)).toBe(true);
    },
  );
});

test('page shells put the description under the title, show no date, and give content and legal sections a contents card', async ({
  page,
  site,
}) => {
  for (const locale of site.locales)
    for (const { key, kind } of site.pages.filter(({ kind }) => kind !== 'home')) {
      const content = site.pageContent(locale, key as Exclude<typeof key, 'home'>);
      const sections = [...content.content.matchAll(/^## (.+)$/gm)].length;
      const toc = page.getByRole('navigation', {
        name: site.messages(locale).legal.tableOfContents,
      });
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(site.pathFor(locale, key));
        const main = page.getByRole('main');
        const title = main.getByRole('heading', { level: 1 });
        if (content.metadata.description) {
          const description = main.getByText(content.metadata.description, { exact: true });
          await expect(description).toBeVisible();
          expect((await description.boundingBox())!.y).toBeGreaterThan(
            (await title.boundingBox())!.y,
          );
        }
        // Like the reference site, no "last updated" line or date is shown.
        await expect(main.locator('time')).toHaveCount(0);
        // One 720px column (24px gutters), the contact page widening for its form.
        const column = await main.locator('.page-narrow').boundingBox();
        expect(column!.width).toBeLessThanOrEqual(kind === 'contact' && width >= 1024 ? 1080 : 720);
        if (kind === 'contact' || sections === 0) {
          await expect(toc).toHaveCount(0);
          continue;
        }
        await expect(toc.getByRole('link')).toHaveCount(sections);
        const card = (await toc.boundingBox())!;
        const text = (await main.locator('.prose').boundingBox())!;
        // Beside the text from 1024px, above it on phones.
        if (width >= 1024) expect(card.x).toBeGreaterThan(text.x + text.width - 1);
        else expect(card.y).toBeLessThan(text.y);
      }
    }
});

test('a page FAQ renders every answer as plain HTML and as FAQPage structured data', async ({
  page,
  site,
}) => {
  let pagesWithFaq = 0;
  for (const locale of site.locales)
    for (const { key } of site.pages.filter(({ key }) => key !== 'home')) {
      const faq = site.pageContent(locale, key as Exclude<typeof key, 'home'>).metadata.faq;
      await page.goto(site.pathFor(locale, key));
      const section = page.getByRole('region', { name: site.messages(locale).legal.faq });
      const graph: Array<Record<string, unknown>> = JSON.parse(
        await page.locator('script[type="application/ld+json"]').innerHTML(),
      )['@graph'];
      const structured = graph.find((node) => node['@type'] === 'FAQPage');
      if (!faq?.length) {
        await expect(section).toHaveCount(0);
        expect(structured).toBeUndefined();
        continue;
      }
      pagesWithFaq++;
      await expect(section.getByRole('heading', { level: 3 })).toHaveText(
        faq.map((item) => item.question),
      );
      // Not an accordion: every answer is on screen without any interaction.
      for (const item of faq)
        await expect(section.getByText(item.answer, { exact: true })).toBeVisible();
      await expect(section.locator('details, button')).toHaveCount(0);
      expect(structured!.mainEntity).toEqual(
        faq.map((item) => ({
          '@type': 'Question',
          name: item.question,
          acceptedAnswer: { '@type': 'Answer', text: item.answer },
        })),
      );
    }
  // The template ships no FAQ; the derived fixture adds one to its About page.
  test.info().annotations.push({ type: 'pages with FAQ', description: String(pagesWithFaq) });
  if (test.info().project.name === 'derived') {
    expect(pagesWithFaq, 'derived project must exercise FAQ and FAQPage JSON-LD').toBeGreaterThan(
      0,
    );
  }
});

test('the home page is one 720px column with a 36px title and an underlined contact link', async ({
  page,
  site,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const locale of site.locales) {
    const t = site.messages(locale);
    await page.goto(site.pathFor(locale, 'home'));
    const main = page.getByRole('main');
    const title = main.getByRole('heading', { level: 1 });
    await expect(title).toHaveText(t.home.title);
    expect(await title.evaluate((h1) => getComputedStyle(h1).fontSize)).toBe('36px');
    expect((await main.locator('.page-narrow').boundingBox())!.width).toBeLessThanOrEqual(720);
    const contact = main.getByRole('link', { name: t.home.contactLink, exact: true });
    await expect(contact).toHaveAttribute('href', contactPath(site, locale));
    // A text link, not a filled button.
    expect(
      await contact.evaluate((link) => {
        const style = getComputedStyle(link);
        return [style.textDecorationLine, style.backgroundColor];
      }),
    ).toEqual(['underline', 'rgba(0, 0, 0, 0)']);
    await expect(main.getByRole('button')).toHaveCount(0);
  }
});

test('keyboard and assistive tech never reach the honeypot field', async ({ page, site }) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  const inquiry = page.locator('form[data-inquiry-form]');
  await expect(inquiry.getByRole('textbox', { name: f.website })).toHaveCount(0);
  const honeypot = page.locator('#website');
  await expect(honeypot).toHaveAttribute('tabindex', '-1');
  await expect(honeypot).toHaveAttribute('autocomplete', 'off');
  await expect(honeypot.locator('..')).toHaveAttribute('aria-hidden', 'true');

  await page.getByLabel(f.fullName, { exact: true }).focus();
  const postFormTarget = await postFormFocusTarget(page, site, locale);
  const visited: string[] = [];
  for (let presses = 0; presses < 12; presses++) {
    await page.keyboard.press('Tab');
    visited.push(
      await page.evaluate(
        () => document.activeElement?.id || document.activeElement?.tagName || '',
      ),
    );
    if (await postFormTarget.evaluate((el) => el === document.activeElement)) break;
  }
  expect(visited).toContain('message');
  expect(visited).not.toContain('website');
  await expect(postFormTarget).toBeFocused();
});

test('session draft survives refresh and a legal-page round trip', async ({ page, site }) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const t = site.messages(locale);
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Persistent Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('draft@example.test');
  await page
    .getByLabel(messageLabel(site, locale), { exact: true })
    .fill('Retain this unsent draft.');
  await page.reload();
  await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Persistent Buyer');
  await page
    .getByRole('link', { name: t.footer.sections.support.privacy, exact: true })
    .first()
    .click();
  await page.getByRole('link', { name: t.navigation.contactSales, exact: true }).click();
  await expect(page.getByLabel(f.email, { exact: true })).toHaveValue('draft@example.test');
  await expect(page.getByLabel(messageLabel(site, locale), { exact: true })).toHaveValue(
    'Retain this unsent draft.',
  );
  expect(
    await page.evaluate(() =>
      Object.keys(JSON.parse(sessionStorage.getItem('inquiry-draft')!)).sort(),
    ),
  ).toEqual(['email', 'fullName', 'message']);
  for (const [name, limit] of [
    ['fullName', 100],
    ['email', 254],
    ['message', 2000],
  ] as const) {
    await expect(page.locator(`[name="${name}"]`)).toHaveAttribute('maxlength', String(limit));
  }
  const second = secondLocale(site);
  if (!second) return;
  const longestMessage = 'M'.repeat(2000);
  await page.getByLabel(messageLabel(site, locale), { exact: true }).fill(longestMessage);
  await page.reload();
  await switchLanguage(page, site, second);
  await expect(page.getByLabel(messageLabel(site, second), { exact: true })).toHaveValue(
    longestMessage,
  );
});

test('pending submission locks buyer edits and duplicate Enter, then clears only confirmed data', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  await request.post(controlURL, { data: { delay: 1500 } });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('One Pending Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('pending@example.test');
  const submissions: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/_actions/inquiry')) submissions.push(request.url());
  });
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  await expect(page.getByRole('button', { name: f.submitting, exact: true })).toBeDisabled();
  // Screen readers hear the wait, and focus is kept on the announcement instead of the page body.
  await expect(page.locator('[data-form-status]')).toHaveText(f.submitting);
  await expect(page.locator('[data-form-status]')).toBeFocused();
  expect(await calloutColors(page)).toEqual(await toneColors(page, 'info'));
  await expect(page.getByLabel(f.fullName, { exact: true })).toBeDisabled();
  await expect(page.getByLabel(f.email, { exact: true })).toBeDisabled();
  await expect(page.getByLabel(messageLabel(site, locale), { exact: true })).toBeDisabled();
  await page.locator('[data-inquiry-form]').evaluate((form) => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  const second = secondLocale(site);
  if (second) {
    await switchLanguage(page, site, second);
    await expect(page).toHaveURL(contactPath(site, locale));
    await expect(page.locator('[data-form-status]')).toContainText(f.localePending);
  }
  await expect(page.locator('[data-form-status]')).toContainText('INQ-');
  expect(submissions).toHaveLength(1);
  const { calls } = await (await request.get(controlURL)).json();
  expect(calls.filter((call: { url: string }) => call.url.includes('api.resend.com'))).toHaveLength(
    1,
  );
  expect(
    calls.filter((call: { url: string }) => call.url.includes('api.airtable.com')),
  ).toHaveLength(1);
  await expect(page.getByLabel(f.fullName, { exact: true })).toBeEnabled();
  await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('');
  expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();
});

test('unconfirmed delivery keeps draft and retries only after explicit buyer action with fresh token', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const expectedUnknown = site.site.contact.email ? f.unknown : f.unknownNoEmail;
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  await request.post(controlURL, { data: { email: 'reject', airtable: 'reject' } });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Retry Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('retry@example.test');
  await submit.click();
  const status = page.locator('[data-form-status]');
  await expect(status).toHaveAttribute('data-state', 'warning');
  await expect(status.locator('strong')).toHaveText(f.statusPrefix.warning);
  await expect(status).toHaveText(`${f.statusPrefix.warning} ${expectedUnknown}`);
  expect(await calloutColors(page)).toEqual(await toneColors(page, 'warning'));
  await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Retry Buyer');
  await expect(submit).toBeDisabled();
  expect(
    await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry-draft')!).fullName),
  ).toBe('Retry Buyer');
  await request.post(controlURL, { data: { email: 'accept', airtable: 'reject' } });
  await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
  await submit.click();
  await expect(status).toHaveAttribute('data-state', 'success');
  await expect(status.locator('strong')).toHaveText(f.statusPrefix.success);
  await expect(status).toContainText('INQ-');
  await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('');
});

test('server canonical validation maps a rejection to localized field and focus', async ({
  page,
  site,
}) => {
  const locale = secondLocale(site) ?? homeLocale(site);
  const f = form(site, locale);
  const fullName = page.getByLabel(f.fullName, { exact: true });
  const email = page.getByLabel(f.email, { exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await fullName.fill('\u202e');
  await email.fill('buyer@example.test');
  const submitted = page.waitForRequest((req) => req.url().includes('/_actions/inquiry'));
  await submit.click();
  await submitted;
  await expect(fullName).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText(f.errors.fullName.invalid, { exact: true })).toBeVisible();
  await expect(fullName).toBeFocused();
  await expect(page.locator('[data-form-status] strong')).toHaveText(f.statusPrefix.error);
  expect(await calloutColors(page)).toEqual(await toneColors(page, 'error'));
  await expect(fullName).toHaveValue('\u202e');
  await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
  await expect(submit).toBeEnabled();
  await fullName.focus();
  await fullName.fill('Valid Buyer');
  await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#fullName-error')).toBeHidden();
  await expect(page.locator('#fullName-error')).toHaveText('');
  await expect(page.locator('[data-form-status]')).toHaveText('');
  await expect(fullName).toBeFocused();
  await expect(submit).toBeEnabled();
  await email.fill('+buyer@example.test');
  await submit.click();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText(f.errors.email.invalid, { exact: true })).toBeVisible();
  await expect(email).toBeFocused();
  await expect(email).toHaveValue('+buyer@example.test');
  await email.fill('-buyer@example.test');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toBeVisible();
  await expect(page.locator('#email-error')).toHaveText(f.errors.email.invalid);
  await expect(page.locator('[data-form-status]')).toContainText(f.errors.fieldSummary);
  await email.fill('buyer@example.test');
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#email-error')).toBeHidden();
  await expect(page.locator('#email-error')).toHaveText('');
  await expect(page.locator('[data-form-status]')).toHaveText('');
  await expect(email).toBeFocused();
  await expect(submit).toBeEnabled();
});

test('plus-prefixed email is rejected locally with zero POSTs, keeps its error on unedited blur, and recovers when edited', async ({
  page,
  site,
}) => {
  const locale = secondLocale(site) ?? homeLocale(site);
  const f = form(site, locale);
  const email = page.getByLabel(f.email, { exact: true });
  const emailError = page.locator('#email-error');
  let inquiryPosts = 0;
  await page.route('**/_actions/inquiry', async (route) => {
    if (route.request().method() === 'POST') inquiryPosts += 1;
    await route.continue();
  });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Valid Buyer');
  await email.fill('+buyer@example.test');
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(emailError).toBeVisible();
  await expect(emailError).toHaveText(f.errors.email.invalid);
  await expect(email).toBeFocused();
  expect(inquiryPosts).toBe(0);

  // Tabbing away without editing preserves the client-rejected field error with 0 POSTs.
  await email.press('Tab');
  await expect(email).not.toBeFocused();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(emailError).toBeVisible();
  await expect(emailError).toHaveText(f.errors.email.invalid);
  expect(inquiryPosts).toBe(0);

  // Editing to a valid address clears the field error immediately and allows submission.
  await email.fill('buyer@example.test');
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(emailError).toBeHidden();
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  await expect(page.locator('[data-form-status]')).toContainText('INQ-');
  expect(inquiryPosts).toBe(1);
});

test('server-rejected email sends POST, keeps its error on unedited blur, clears on edit, and succeeds on manual re-submit', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = secondLocale(site) ?? homeLocale(site);
  const f = form(site, locale);
  const email = page.getByLabel(f.email, { exact: true });
  const emailError = page.locator('#email-error');
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  let inquiryPosts = 0;
  await page.route('**/_actions/inquiry', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    inquiryPosts += 1;
    if (inquiryPosts === 1) {
      // Forward to the real local Astro Action / workerd, altering only the outgoing email to
      // trigger genuine server-side validation rejection without synthesizing any response.
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue({
        postData: JSON.stringify({ ...payload, email: '+buyer@example.test' }),
      });
      return;
    }
    await route.continue();
  });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Valid Buyer');
  await email.fill('rejected@example.test');
  const firstActionResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/_actions/inquiry') && response.request().method() === 'POST',
  );
  await submit.click();
  const rejectionResponse = await firstActionResponse;
  expect(rejectionResponse.status()).toBe(400);
  const rejectionBody = (await rejectionResponse.json()) as {
    type?: string;
    code?: string;
    message?: string;
  };
  expect(rejectionBody.type).toBe('AstroActionError');
  expect(rejectionBody.code).toBe('BAD_REQUEST');
  expect(JSON.parse(rejectionBody.message ?? '')).toEqual({
    code: 'INQUIRY_VALIDATION_FAILED',
    fields: ['email'],
  });
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(emailError).toBeVisible();
  await expect(emailError).toHaveText(f.errors.email.invalid);
  await expect(email).toBeFocused();
  await expect(page.locator('[data-form-status]')).toContainText(f.errors.fieldSummary);
  expect(inquiryPosts).toBe(1);
  const { calls: callsAfterReject } = await (await request.get(controlURL)).json();
  expect(
    callsAfterReject.filter((call: { url: string }) =>
      /api\.(resend|airtable)\.com/.test(call.url),
    ),
  ).toHaveLength(0);

  // Tabbing away without editing preserves the server-rejected field error.
  await email.press('Tab');
  await expect(email).not.toBeFocused();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(emailError).toBeVisible();
  await expect(emailError).toHaveText(f.errors.email.invalid);

  // Editing to a valid address clears the field error immediately; manual re-submit sends POST #2.
  await email.fill('buyer@example.test');
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(emailError).toBeHidden();
  await expect(page.locator('[data-form-status]')).toHaveText('');
  await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
  await submit.click();
  await expect(page.locator('[data-form-status]')).toContainText('INQ-');
  expect(inquiryPosts).toBe(2);
});

test('rate-limit cooldown blocks repeat submit until elapsed and still needs fresh token', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  const status = page.locator('[data-form-status]');
  await page.clock.install();
  await request.post(controlURL, { data: { rateCount: 11, rateTtl: 60000 } });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Rate Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('rate@example.test');
  await submit.click();
  await expect(status).toHaveAttribute('data-state', 'error');
  await expect(status.locator('strong')).toHaveText(f.statusPrefix.error);
  await expect(status).toContainText(f.errors.rateLimitSummary);
  expect(await calloutColors(page)).toEqual(await toneColors(page, 'error'));
  await page.getByLabel(f.fullName, { exact: true }).fill('Rate Buyer Updated');
  await expect(status).toContainText(f.errors.rateLimitSummary);
  await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
  await expect(submit).toBeDisabled();
  await page.locator('[data-inquiry-form]').dispatchEvent('submit');
  const state = await (await request.get(controlURL)).json();
  expect(state.calls).toHaveLength(1);
  await page.clock.fastForward(60001);
  await expect(status).toHaveText('');
  await expect(status).not.toHaveAttribute('data-state', /.+/);
  await expect(submit).toBeEnabled();
  await expect(page.locator('[data-submit-helper]')).toBeHidden();
  await request.post(controlURL, { data: { rateCount: 1 } });
  await submit.click();
  await expect(status).toHaveAttribute('data-state', 'success');
  await expect(status).toContainText('INQ-');
});

test('503 TURNSTILE_UNAVAILABLE after widget reset reports accurate status without hidden reload copy, preserves draft, and recovers on fresh token', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const email = site.site.contact.email;
  for (const locale of site.locales) {
    const f = form(site, locale);
    const expectedUnavailable =
      [
        f.errors.verificationUnavailable,
        f.submitHelper.verificationUnavailable,
        f.errors.securitySummary,
      ]
        .map((candidate) => candidate?.trim())
        .find(Boolean) ?? f.errors.securitySummary;

    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const status = page.locator('[data-form-status]');
    const submitHelper = page.locator('[data-submit-helper]');
    const retryButton = page.locator('[data-turnstile-retry]');

    await request.post(controlURL, { data: { reset: true, turnstile: 'unavailable' } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);

    await page.getByLabel(f.fullName, { exact: true }).fill('Temp Unavailable Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('temp-unavailable@example.test');
    await page
      .getByLabel(messageLabel(site, locale), { exact: true })
      .fill('Need quote for 50 units.');
    await submit.click();

    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status.locator('strong')).toHaveText(f.statusPrefix.error);
    await expect(status).toHaveText(`${f.statusPrefix.error} ${expectedUnavailable}`);
    await expect(status).toBeFocused();
    await expect(retryButton).toBeHidden();
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.verificationRequired);

    await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue(
      'Temp Unavailable Buyer',
    );
    await expect(page.getByLabel(f.email, { exact: true })).toHaveValue(
      'temp-unavailable@example.test',
    );
    await expect(page.getByLabel(messageLabel(site, locale), { exact: true })).toHaveValue(
      'Need quote for 50 units.',
    );
    expect(
      await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry-draft')!).fullName),
    ).toBe('Temp Unavailable Buyer');

    if (email) {
      await expect(page.locator('main a[href^="mailto:"]:visible')).toHaveCount(1);
      await expect(page.locator('.contact-methods a[href^="mailto:"]')).toHaveAttribute(
        'href',
        `mailto:${email}`,
      );
      await expect(page.locator('section.inquiry a[href^="mailto:"]:visible')).toHaveCount(0);
    } else {
      await expect(page.locator('main a[href^="mailto:"]')).toHaveCount(0);
      await expect(page.locator('section.inquiry a[href^="mailto:"]')).toHaveCount(0);
    }

    const beforeRecovery = await (await request.get(controlURL)).json();
    expect(
      beforeRecovery.calls.filter((call: { url: string }) =>
        /api\.(resend|airtable)\.com/.test(call.url),
      ),
    ).toHaveLength(0);
    expect(
      beforeRecovery.calls.filter((call: { url: string }) =>
        /turnstile\/v0\/siteverify/.test(call.url),
      ),
    ).toHaveLength(1);

    // Server verification recovers: fresh token + explicit buyer submit still required (no auto-retry).
    await request.post(controlURL, { data: { turnstile: 'accept' } });
    await expect(submit).toBeDisabled();
    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
    await expect(submit).toBeEnabled();
    const afterToken = await (await request.get(controlURL)).json();
    expect(afterToken.calls).toHaveLength(beforeRecovery.calls.length);

    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'success');
    await expect(status).toContainText('INQ-');
  }

  // Distinct sentinels prove 503 reads errors.verificationUnavailable (and legacy submitHelper fallback), not turnstile.unavailable.
  const locale = homeLocale(site);
  const runPatchedUnavailableCase = async (
    mutateCopy: (parsed: {
      errors?: Record<string, unknown>;
      submitHelper?: Record<string, unknown>;
      turnstile?: Record<string, unknown>;
    }) => void,
    buyerName: string,
    buyerEmail: string,
    expectedCopy: string,
    targetLocale = locale,
  ) => {
    const lf = form(site, targetLocale);
    const targetPath = contactPath(site, targetLocale);
    const routeMatcher = (url: URL) => url.pathname === targetPath;
    await page.route(routeMatcher, async (route) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      const html = (await response.text()).replace(
        /data-copy="([^"]+)"/,
        (_match, encoded: string) => {
          const decoded = encoded
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&');
          const parsed = JSON.parse(decoded) as {
            errors?: Record<string, unknown>;
            submitHelper?: Record<string, unknown>;
            turnstile?: Record<string, unknown>;
          };
          mutateCopy(parsed);
          return `data-copy="${escapeHtml(JSON.stringify(parsed))}"`;
        },
      );
      await route.fulfill({ response, body: html });
    });
    try {
      await request.post(controlURL, { data: { reset: true, turnstile: 'unavailable' } });
      await page.goto(targetPath);
      await dismissConsent(page, site);
      await page.getByLabel(lf.fullName, { exact: true }).fill(buyerName);
      await page.getByLabel(lf.email, { exact: true }).fill(buyerEmail);
      await page.getByRole('button', { name: lf.submit, exact: true }).click();
      const status = page.locator('[data-form-status]');
      await expect(status).toHaveAttribute('data-state', 'error');
      await expect(status).toHaveText(`${lf.statusPrefix.error} ${expectedCopy}`);
      await expect(page.locator('[data-turnstile-retry]')).toBeHidden();
      await expect(status).toBeFocused();
      await expect(page.getByLabel(lf.fullName, { exact: true })).toHaveValue(buyerName);
      await expect(page.getByLabel(lf.email, { exact: true })).toHaveValue(buyerEmail);
      expect(
        await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry-draft')!).fullName),
      ).toBe(buyerName);
      const calls = (await (await request.get(controlURL)).json()).calls as { url: string }[];
      expect(calls.filter((call) => /api\.(resend|airtable)\.com/.test(call.url))).toHaveLength(0);
      expect(calls.filter((call) => /turnstile\/v0\/siteverify/.test(call.url))).toHaveLength(1);
    } finally {
      await page.unroute(routeMatcher);
    }
  };

  const serverSentinel = '[Sentinel] Server verification unavailable';
  const helperSentinel = '[Sentinel] Helper verification unavailable';
  const widgetSentinel = '[Sentinel] Widget verification unavailable';
  await runPatchedUnavailableCase(
    (parsed) => {
      if (parsed.errors) parsed.errors.verificationUnavailable = serverSentinel;
      if (parsed.submitHelper) parsed.submitHelper.verificationUnavailable = helperSentinel;
      if (parsed.turnstile) parsed.turnstile.unavailable = widgetSentinel;
    },
    'Sentinel Buyer',
    'sentinel@example.test',
    serverSentinel,
  );

  // Older locale dictionary without optional errors.verificationUnavailable falls back to nonblank helper text.
  await runPatchedUnavailableCase(
    (parsed) => {
      if (parsed.errors) delete parsed.errors.verificationUnavailable;
      if (parsed.submitHelper) parsed.submitHelper.verificationUnavailable = helperSentinel;
      if (parsed.turnstile) parsed.turnstile.unavailable = widgetSentinel;
    },
    'Old Locale Buyer',
    'old-locale@example.test',
    helperSentinel,
  );

  // Legacy locale dictionary omitting errors.verificationUnavailable with empty or whitespace+tab
  // submitHelper.verificationUnavailable falls back to localized errors.securitySummary (never bare prefix or hidden-retry copy).
  for (const blankLocale of site.locales) {
    const lf = form(site, blankLocale);
    for (const [label, blankHelper] of [
      ['Empty Helper Buyer', ''],
      ['Whitespace Tab Helper Buyer', '  \t'],
    ] as const) {
      await runPatchedUnavailableCase(
        (parsed) => {
          if (parsed.errors) delete parsed.errors.verificationUnavailable;
          if (parsed.submitHelper) parsed.submitHelper.verificationUnavailable = blankHelper;
          if (parsed.turnstile) parsed.turnstile.unavailable = widgetSentinel;
        },
        label,
        `${label.toLowerCase().replace(/\s+/g, '-')}@example.test`,
        lf.errors.securitySummary,
        blankLocale,
      );
    }
  }
});

test('429 cooldown uses authoritative timer immune to backward/forward wall-clock skew and retires cooldown status safely', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  await page.clock.install();

  for (const locale of site.locales) {
    const f = form(site, locale);
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const submitHelper = page.locator('[data-submit-helper]');
    const status = page.locator('[data-form-status]');
    const retryButton = page.locator('[data-turnstile-retry]');

    // 1. Token arrives BEFORE cooldown expiry + backward wall-clock jump (-30s):
    // unlocks at 60s, retires stale cooldown status without false ready claim, no auto-send.
    await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Skew Back Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('skew-back@example.test');
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status).toContainText(f.errors.rateLimitSummary);
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.cooldown);

    const t0 = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(t0 - 30_000);
    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.cooldown);

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state', /.+/);
    await expect(submit).toBeEnabled();
    await expect(submitHelper).toBeHidden();
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // Subsequent token refresh or input edit must keep status clean and never auto-send.
    await page.evaluate(() =>
      (
        window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
      ).__turnstileOptions.callback('refreshed-before-submit'),
    );
    await page.getByLabel(f.fullName, { exact: true }).fill('Skew Back Buyer Edited');
    await expect(status).toHaveText('');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    await request.post(controlURL, { data: { rateCount: 1 } });
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'success');
    await expect(status).toContainText('INQ-');
    const deliveredAfterBackSkew = (await (await request.get(controlURL)).json()).calls.filter(
      (call: { url: string }) => /api\.(resend|airtable)\.com/.test(call.url),
    );
    expect(deliveredAfterBackSkew).toHaveLength(2);

    // 2. Token arrives AFTER cooldown expiry + no-token control:
    // at 60s expiry with no token, stale cooldown status is cleared, submit stays disabled with
    // truthful helper; once fresh token arrives, submit enables with no stale ready claim.
    await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Late Token Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('late-token@example.test');
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status).toContainText(f.errors.rateLimitSummary);
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.cooldown);
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'before-interactive-callback'
      ]!(),
    );

    await page.clock.fastForward(60_000);
    await expect(submit).toBeDisabled();
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state', /.+/);
    await expect(submitHelper).toHaveText(f.submitHelper.verificationRequired);
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // Remaining without a token never falsely claims ready or enables submit.
    await page.clock.fastForward(10_000);
    await expect(submit).toBeDisabled();
    await expect(status).toHaveText('');
    await expect(submitHelper).toHaveText(f.submitHelper.verificationRequired);
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // Fresh token arrives after cooldown expiry: enables submit cleanly.
    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
    await expect(submit).toBeEnabled();
    await expect(submitHelper).toBeHidden();
    await expect(status).toHaveText('');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    await request.post(controlURL, { data: { rateCount: 1 } });
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'success');
    await expect(status).toContainText('INQ-');

    // 3. Forward wall-clock jump (+120s), 1ms-short deadline skew, and widget failure during cooldown:
    // at 60s expiry while widget failed, stale cooldown status is cleared, submit stays disabled with
    // visible retry button and truthful helper; after recovery + fresh token, submit enables cleanly.
    await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Skew Forward Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('skew-forward@example.test');
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.cooldown);

    const t1 = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(t1 + 120_000);
    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.cooldown);
    await page.locator('[data-inquiry-form]').dispatchEvent('submit');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // Widget failure during cooldown keeps submit disabled after cooldown expires without false ready notice.
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'error-callback'
      ]!(),
    );
    await expect(retryButton).toBeVisible();
    await page.clock.fastForward(30_000);
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.cooldown);

    await page.clock.setSystemTime(t1 + 29_999);
    await page.clock.fastForward(30_000);
    await expect(submit).toBeDisabled();
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state', /.+/);
    await expect(submitHelper).toHaveText(f.submitHelper.verificationUnavailable);
    await expect(retryButton).toBeVisible();
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // Recovery via visible retry control + fresh token enables submit cleanly.
    await retryButton.click();
    await expect(retryButton).toBeHidden();
    await expect(submit).toBeEnabled();
    await expect(submitHelper).toBeHidden();
    await expect(status).toHaveText('');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    await request.post(controlURL, { data: { rateCount: 1 } });
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'success');
    await expect(status).toContainText('INQ-');
    const deliveredAfterForwardSkew = (await (await request.get(controlURL)).json()).calls.filter(
      (call: { url: string }) => /api\.(resend|airtable)\.com/.test(call.url),
    );
    expect(deliveredAfterForwardSkew).toHaveLength(2);
  }
});

test('429 cooldown end does not leave stale ready status when token expires again', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  await page.clock.install();

  for (const locale of site.locales) {
    const f = form(site, locale);
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const submitHelper = page.locator('[data-submit-helper]');
    const status = page.locator('[data-form-status]');

    await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Late Expiry Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('late-expiry@example.test');
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status).toContainText(f.errors.rateLimitSummary);

    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
    await page.clock.fastForward(60_000);
    await expect(submit).toBeEnabled();
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');

    // Token expires again after cooldown ended: submit disables with truthful helper and no stale ready claim.
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'expired-callback'
      ]!(),
    );
    await expect(submit).toBeDisabled();
    await expect(submitHelper).toHaveText(f.submitHelper.verificationExpired);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);
  }
});

test('429 cooldown end does not claim ready to send when a required field was emptied while waiting', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  await page.clock.install();

  for (const locale of site.locales) {
    const f = form(site, locale);
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const status = page.locator('[data-form-status]');
    const fullName = page.getByLabel(f.fullName, { exact: true });

    await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await fullName.fill('Emptied Field Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('emptied-field@example.test');
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status).toContainText(f.errors.rateLimitSummary);

    // Buyer empties a required field while waiting during cooldown and obtains a fresh token.
    await fullName.fill('');
    await fullName.blur();
    await expect(fullName).toHaveAttribute('aria-invalid', 'true');
    await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    await expect(fullName).toHaveAttribute('aria-invalid', 'true');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);
  }
});

test('429 cooldown end preserves a newer status message triggered during cooldown', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  test.skip(!secondLocale(site), 'single-language site');
  await page.clock.install();

  for (const locale of site.locales) {
    const f = form(site, locale);
    const next = site.locales.find((language): boolean => language !== locale);
    if (!next) throw new Error(`Expected an alternate locale for ${locale}`);
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const status = page.locator('[data-form-status]');

    await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Draft Warning Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('draft-warning@example.test');
    await submit.click();
    await expect(status).toHaveAttribute('data-state', 'error');
    await expect(status).toContainText(f.errors.rateLimitSummary);

    // Trigger a newer status message (unsaved-draft warning on attempted language switch) during cooldown.
    await page.evaluate(() => {
      const win = window as unknown as {
        __origSetItem?: typeof Storage.prototype.setItem;
      };
      win.__origSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (this === sessionStorage) throw new DOMException('Storage disabled', 'SecurityError');
        return win.__origSetItem!.call(this, key, value);
      };
    });
    try {
      await switchLanguage(page, site, next);
      await expect(page).toHaveURL(contactPath(site, locale));
      await expect(status).toHaveAttribute('data-state', 'error');
      await expect(status).toHaveText(`${f.statusPrefix.error} ${f.localeStorageUnavailable}`);

      // Keep token absent until after cooldown ends so both cooldown expiry and deferred token arrival are checked.
      await page.evaluate(() =>
        (window as unknown as { __turnstileOptions: Record<string, () => void> })
          .__turnstileOptions['before-interactive-callback']!(),
      );

      await page.clock.fastForward(60_000);
      await expect(status).toHaveAttribute('data-state', 'error');
      await expect(status).toHaveText(`${f.statusPrefix.error} ${f.localeStorageUnavailable}`);
      await expect(status).toBeFocused();
      await expect(submit).toBeDisabled();
      await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Draft Warning Buyer');
      await expect(page.getByLabel(f.email, { exact: true })).toHaveValue(
        'draft-warning@example.test',
      );

      // Fresh token arrives after cooldown ended: still must not overwrite or clear the newer status.
      await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
      await expect(submit).toBeEnabled();
      await expect(status).toHaveAttribute('data-state', 'error');
      await expect(status).toHaveText(`${f.statusPrefix.error} ${f.localeStorageUnavailable}`);
      expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);
    } finally {
      await page.evaluate(() => {
        const win = window as unknown as {
          __origSetItem?: typeof Storage.prototype.setItem;
        };
        if (win.__origSetItem) {
          Storage.prototype.setItem = win.__origSetItem;
          delete win.__origSetItem;
        }
      });
    }
  }
});

test('429 cooldown expiry moves stranded status focus to a usable control without stealing focus elsewhere', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  await page.clock.install();

  for (const locale of site.locales) {
    const f = form(site, locale);
    const fullName = page.getByLabel(f.fullName, { exact: true });
    const email = page.getByLabel(f.email, { exact: true });
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const status = page.locator('[data-form-status]');
    const retryButton = page.locator('[data-turnstile-retry]');

    const triggerKeyboardRateLimit = async (buyerName: string, buyerEmail: string) => {
      await request.post(controlURL, { data: { reset: true, rateCount: 11, rateTtl: 60000 } });
      await page.goto(contactPath(site, locale));
      await dismissConsent(page, site);
      await fullName.fill(buyerName);
      await email.fill(buyerEmail);
      await submit.focus();
      await page.keyboard.press('Enter');
      await expect(status).toHaveAttribute('data-state', 'error');
      await expect(status).toContainText(f.errors.rateLimitSummary);
      await expect(status).toBeFocused();
      await expect(submit).toBeDisabled();
    };

    // 1a. Retained focus on [data-form-status] + fresh token -> moves focus to enabled submit.
    await triggerKeyboardRateLimit('Focus Ready Buyer', 'focus-ready@example.test');
    await page.evaluate(() =>
      (
        window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
      ).__turnstileOptions.callback('fresh-cooldown-token'),
    );
    await expect(status).toBeFocused();
    await expect(submit).toBeDisabled();

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    await expect(submit).toBeEnabled();
    await expect(submit).toBeFocused();
    await expect(fullName).toHaveValue('Focus Ready Buyer');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // 1b. Retained focus on [data-form-status] + no fresh token (retry hidden) -> moves focus to visible enabled field.
    await triggerKeyboardRateLimit('Focus No Token Buyer', 'focus-no-token@example.test');
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'before-interactive-callback'
      ]!(),
    );
    await expect(status).toBeFocused();
    await expect(retryButton).toBeHidden();

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    await expect(submit).toBeDisabled();
    await expect(retryButton).toBeHidden();
    await expect(fullName).toBeFocused();
    await expect(fullName).toHaveValue('Focus No Token Buyer');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // 1c. Retained focus on [data-form-status] + widget failure (retry visible & enabled) -> moves focus to retry button.
    await triggerKeyboardRateLimit('Focus Retry Buyer', 'focus-retry@example.test');
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'error-callback'
      ]!(),
    );
    await expect(status).toBeFocused();
    await expect(retryButton).toBeVisible();
    await expect(retryButton).toBeEnabled();

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    await expect(submit).toBeDisabled();
    await expect(retryButton).toBeVisible();
    await expect(retryButton).toBeFocused();
    await expect(fullName).toHaveValue('Focus Retry Buyer');
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // 2a. Focus moved to an input field before cooldown expires -> never steal focus.
    await triggerKeyboardRateLimit('Focus Moved Buyer', 'focus-moved@example.test');
    await email.focus();
    await expect(email).toBeFocused();
    await page.evaluate(() =>
      (
        window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
      ).__turnstileOptions.callback('fresh-moved-token'),
    );

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    await expect(submit).toBeEnabled();
    await expect(email).toBeFocused();
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);

    // 2b. Status blurred before cooldown expires -> never steal focus.
    await triggerKeyboardRateLimit('Focus Blurred Buyer', 'focus-blurred@example.test');
    await status.evaluate((el) => el.blur());
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.evaluate(() =>
      (
        window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
      ).__turnstileOptions.callback('fresh-blurred-token'),
    );

    await page.clock.fastForward(60_000);
    await expect(status).toHaveText('');
    await expect(status).not.toHaveAttribute('data-state');
    await expect(submit).toBeEnabled();
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    expect((await (await request.get(controlURL)).json()).calls).toHaveLength(1);
  }
});

test('losing the real Action response after provider acceptance retains data and does not retry', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const expectedUnknown = site.site.contact.email ? f.unknown : f.unknownNoEmail;
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Response Lost Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('lost@example.test');
  let responsesDropped = 0;
  await page.route('**/_actions/inquiry', async (route) => {
    // Execute the actual Action fully, then simulate network loss. Do not forge
    // an Action success response or substitute the handler/schema.
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    responsesDropped++;
    await route.abort('connectionfailed');
  });
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  const status = page.locator('[data-form-status]');
  await expect(status).toHaveAttribute('data-state', 'warning');
  await expect(status.locator('strong')).toHaveText(f.statusPrefix.warning);
  await expect(status).toHaveText(`${f.statusPrefix.warning} ${expectedUnknown}`);
  expect(await calloutColors(page)).toEqual(await toneColors(page, 'warning'));
  await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Response Lost Buyer');
  await expect(page.getByRole('button', { name: f.submit, exact: true })).toBeDisabled();
  const { calls } = await (await request.get(controlURL)).json();
  expect(
    calls.filter((call: { url: string }) => /api\.(resend|airtable)\.com/.test(call.url)),
  ).toHaveLength(2);
  expect(responsesDropped).toBe(1);
});

test('30s client timeout renders warning status, preserves draft, and does not auto-retry', async ({
  page,
  site,
}) => {
  const locale = secondLocale(site) ?? homeLocale(site);
  const f = form(site, locale);
  const expectedUnknown = site.site.contact.email ? f.unknown : f.unknownNoEmail;
  await page.clock.install();
  let attempts = 0;
  let releasePending: (() => void) | undefined;
  await page.route('**/_actions/inquiry', async (route) => {
    attempts++;
    await new Promise<void>((resolve) => {
      releasePending = resolve;
    });
    await route.abort('timedout');
  });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  await page.getByLabel(f.fullName, { exact: true }).fill('Timeout Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('timeout@example.test');
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  const status = page.locator('[data-form-status]');
  await expect(status).toHaveAttribute('data-state', 'info');
  await page.clock.fastForward(30001);
  await expect(status).toHaveAttribute('data-state', 'warning');
  await expect(status.locator('strong')).toHaveText(f.statusPrefix.warning);
  await expect(status).toHaveText(`${f.statusPrefix.warning} ${expectedUnknown}`);
  expect(await calloutColors(page)).toEqual(await toneColors(page, 'warning'));
  await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Timeout Buyer');
  expect(
    await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry-draft')!).fullName),
  ).toBe('Timeout Buyer');
  await expect(page.getByRole('button', { name: f.submit, exact: true })).toBeDisabled();
  expect(attempts).toBe(1);
  releasePending?.();
});

test('configured analytics uses real consent code: no optional tag before consent, clean URL, withdrawal', async ({
  page,
  site,
}) => {
  const t = site.messages(homeLocale(site));
  // Only public page configuration is varied as a fixture; unchanged built
  // consent code runs. No production readiness bypass is added to the app.
  await page.route('**/?*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const response = await route.fetch();
    const html = (await response.text())
      .replace(/\bdata-ga-id(?:="[^"]*")?/, 'data-ga-id="G-FIXTURE"')
      .replace('data-production="false"', 'data-production="true"');
    await route.fulfill({ response, body: html });
  });
  const optionalLoads: string[] = [];
  await page.route('https://www.googletagmanager.com/**', async (route) => {
    optionalLoads.push(route.request().url());
    await route.fulfill({
      contentType: 'application/javascript',
      body: '/* external analytics boundary fixture: no network */',
    });
  });
  await page.goto('/?private=not-for-analytics#hidden');
  expect(optionalLoads).toHaveLength(0);
  await page.getByRole('button', { name: t.cookie.customize, exact: true }).click();
  await page.getByRole('checkbox', { name: t.cookie.analytics, exact: true }).check();
  await page.getByRole('button', { name: t.cookie.saveChoices, exact: true }).click();
  await expect.poll(() => optionalLoads.length).toBe(1);
  const signals = await page.evaluate(() =>
    (window as unknown as { dataLayer: Array<IArguments> }).dataLayer.map((args) =>
      Array.from(args),
    ),
  );
  expect(signals).toContainEqual([
    'consent',
    'default',
    {
      analytics_storage: 'denied',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
    },
  ]);
  expect(signals).toContainEqual([
    'consent',
    'update',
    {
      analytics_storage: 'granted',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
    },
  ]);
  expect(JSON.stringify(signals)).not.toContain('private=');
  expect(JSON.stringify(signals)).not.toContain('#hidden');
  await page.evaluate(() => {
    document.cookie = '_ga=fixture; path=/';
  });
  await page.getByRole('button', { name: t.cookie.settings, exact: true }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as Record<string, unknown>)['ga-disable-G-FIXTURE'],
    ),
  ).toBe(true);
  expect(await page.evaluate(() => document.cookie)).not.toContain('_ga=');
});

test('locale switch uses the current hash and query after an in-page navigation', async ({
  page,
  site,
}) => {
  const [first, second] = [homeLocale(site), secondLocale(site)];
  test.skip(!second, 'single-language site');
  await page.goto(contactPath(site, first));
  await dismissConsent(page, site);
  await page.getByLabel(form(site, first).fullName, { exact: true }).fill('Current Location Buyer');
  await page.getByLabel(form(site, first).email, { exact: true }).fill('current@example.test');
  await page.evaluate(() => {
    location.hash = 'inquiry';
  });
  await expect(page).toHaveURL(`${contactPath(site, first)}#inquiry`);
  await page.evaluate(() => history.replaceState(null, '', '?source=current#inquiry'));
  await switchLanguage(page, site, second!);
  await expect(page).toHaveURL(`${contactPath(site, second!)}?source=current#inquiry`);
  await expect(page.getByLabel(form(site, second!).fullName, { exact: true })).toHaveValue(
    'Current Location Buyer',
  );
  await expect(page.getByLabel(form(site, second!).email, { exact: true })).toHaveValue(
    'current@example.test',
  );
  await switchLanguage(page, site, first);
  await expect(page).toHaveURL(`${contactPath(site, first)}?source=current#inquiry`);
});

test('active inquiry field boundaries have at least 3:1 contrast in both themes', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  const measurements = [];
  for (const theme of ['light', 'dark']) {
    await themeButton(page, site, locale, theme as Theme).click();
    for (const name of ['fullName', 'email', 'message']) {
      const field = page.locator(`[name="${name}"]`);
      await expect(field).toBeEditable();
      await field.fill(name === 'email' ? 'contrast@example.test' : 'Editable');
      await field.clear();
      const raw = await field.evaluate((element) => {
        const style = getComputedStyle(element);
        // The form sits on the page itself, without a card.
        const surface = getComputedStyle(document.body);
        return {
          border: style.borderColor,
          field: style.backgroundColor,
          page: surface.backgroundColor,
          borderRgba: window.rgba(style.borderColor),
          fieldRgba: window.rgba(style.backgroundColor),
          pageRgba: window.rgba(surface.backgroundColor),
        };
      });
      const colors = {
        border: raw.border,
        field: raw.field,
        page: raw.page,
        fieldRatio: contrastRatio(raw.borderRgba, raw.fieldRgba),
        pageRatio: contrastRatio(raw.borderRgba, raw.pageRgba),
      };
      measurements.push({ theme, name, ...colors });
      expect(colors.fieldRatio).toBeGreaterThanOrEqual(3);
      expect(colors.pageRatio).toBeGreaterThanOrEqual(3);
    }
  }
  await test.info().attach('active-field-contrast', {
    body: JSON.stringify(measurements, null, 2),
    contentType: 'application/json',
  });
});

test('analytics cleans the same-origin referrer after navigating from a query-bearing landing page', async ({
  page,
  baseURL,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  await page.route(`${baseURL}/**`, async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const response = await route.fetch();
    const html = (await response.text())
      .replace(/\bdata-ga-id(?:="[^"]*")?/, 'data-ga-id="G-FIXTURE"')
      .replace('data-production="false"', 'data-production="true"');
    await route.fulfill({ response, body: html });
  });
  const optionalLoads: string[] = [];
  await page.route('https://www.googletagmanager.com/**', async (route) => {
    optionalLoads.push(route.request().url());
    await route.fulfill({
      contentType: 'application/javascript',
      body: '/* external analytics boundary fixture: no network */',
    });
  });
  await page.goto('/?email=synthetic@example.invalid#private');
  await page.getByRole('button', { name: t.cookie.customize, exact: true }).click();
  await page.getByRole('checkbox', { name: t.cookie.analytics, exact: true }).check();
  await page.getByRole('button', { name: t.cookie.saveChoices, exact: true }).click();
  await expect.poll(() => optionalLoads.length).toBe(1);
  await page.getByRole('link', { name: t.navigation.contactSales, exact: true }).click();
  await expect(page).toHaveURL(contactPath(site, locale));
  await expect.poll(() => optionalLoads.length).toBe(2);
  const captured = await page.evaluate(() => ({
    referrer: document.referrer,
    config: (window as unknown as { dataLayer: IArguments[] }).dataLayer
      .map((args) => Array.from(args))
      .find((args) => args[0] === 'config')?.[2],
  }));
  expect(captured.referrer).toContain('?email=synthetic@example.invalid');
  expect(captured.config).toMatchObject({
    page_location: `${baseURL}${contactPath(site, locale)}`,
    page_referrer: `${baseURL}/`,
  });
  expect(JSON.stringify(captured.config)).not.toContain('email=');
  expect(JSON.stringify(captured.config)).not.toContain('#private');
  await test.info().attach('analytics-config-inputs', {
    body: JSON.stringify(captured, null, 2),
    contentType: 'application/json',
  });
});

test('storage denial keeps unsent details on the current language page', async ({ page, site }) => {
  test.skip(!secondLocale(site), 'single-language site');
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage) throw new DOMException('Storage disabled', 'SecurityError');
      return setItem.call(this, key, value);
    };
  });
  for (const locale of site.locales) {
    const f = form(site, locale);
    const next = site.locales.find((language): boolean => language !== locale);
    if (!next) throw new Error(`Expected an alternate locale for ${locale}`);
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Unsaved Buyer');
    await switchLanguage(page, site, next);
    await expect(page).toHaveURL(contactPath(site, locale));
    await expect(page.locator('[data-form-status]')).toContainText(f.localeStorageUnavailable);
    await expect(page.locator('[data-form-status]')).toBeFocused();
    await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Unsaved Buyer');
  }
});

const analyticsFields = [
  'utmSource',
  'utmMedium',
  'utmCampaign',
  'utmTerm',
  'utmContent',
  'landingPage',
  'capturedAt',
];
const advertisingFields = ['gclid', 'wbraid', 'gbraid'];
const attribution =
  '?utm_source=SourceMarker&utm_medium=MediumMarker&utm_campaign=CampaignMarker&utm_term=TermMarker&utm_content=ContentMarker&gclid=GclidMarker&wbraid=WbraidMarker&gbraid=GbraidMarker';

for (const choice of [
  { name: 'denied', analytics: false, advertising: false },
  { name: 'analytics only', analytics: true, advertising: false },
  { name: 'advertising only', analytics: false, advertising: true },
  { name: 'both permitted', analytics: true, advertising: true },
]) {
  test(`inquiry works with ${choice.name} consent and sends only permitted attribution`, async ({
    page,
    request,
    controlURL,
    site,
  }) => {
    const locale = homeLocale(site);
    const t = site.messages(locale);
    await page.goto(`${contactPath(site, locale)}${attribution}`);
    // The banner explains attribution before anything is stored.
    await expect(page.locator('[data-cookie-banner]')).toContainText(t.cookie.description);
    expect(await page.evaluate(() => sessionStorage.getItem('inquiry_attribution'))).toBeNull();
    await page.getByRole('button', { name: t.cookie.customize, exact: true }).click();
    if (choice.analytics)
      await page.getByRole('checkbox', { name: t.cookie.analytics, exact: true }).check();
    if (choice.advertising)
      await page.getByRole('checkbox', { name: t.cookie.advertising, exact: true }).check();
    await page.getByRole('button', { name: t.cookie.saveChoices, exact: true }).click();
    const expected = [
      ...(choice.analytics ? analyticsFields : []),
      ...(choice.advertising ? advertisingFields : []),
    ].sort();
    const stored = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('inquiry_attribution') || '{}'),
    );
    expect(Object.keys(stored).sort()).toEqual(expected);
    await page.getByLabel(t.inquiry.form.fullName, { exact: true }).fill('Consent Buyer');
    await page.getByLabel(t.inquiry.form.email, { exact: true }).fill('consent@example.test');
    const submitted = page.waitForRequest((request) => request.url().includes('/_actions/inquiry'));
    await page.getByRole('button', { name: t.inquiry.form.submit, exact: true }).click();
    const payload = JSON.parse((await submitted).postData()!);
    expect(
      [...analyticsFields, ...advertisingFields].filter((field) => field in payload).sort(),
    ).toEqual(expected);
    await expect(page.locator('[data-form-status]')).toContainText('INQ-');
    const { calls } = await (await request.get(controlURL)).json();
    const delivered = JSON.stringify(
      calls.filter((call: { url: string }) => /api\.(resend|airtable)\.com/.test(call.url)),
    );
    if (choice.analytics) expect(delivered).toContain('SourceMarker');
    else expect(delivered).not.toContain('SourceMarker');
    if (choice.advertising) expect(delivered).toContain('GclidMarker');
    else expect(delivered).not.toContain('GclidMarker');
  });
}

test('first permitted attribution survives navigation, then withdrawal clears it without blocking inquiry', async ({
  page,
  context,
  site,
}) => {
  const first = homeLocale(site);
  const second = secondLocale(site);
  const t = site.messages(first);
  await page.goto(`${contactPath(site, first)}${attribution}`);
  await page.getByRole('button', { name: t.cookie.acceptAll, exact: true }).click();
  const stored = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('inquiry_attribution')!),
  );
  const laterCampaign = '?utm_source=LaterMarker&gclid=LaterClick#inquiry';
  await page.evaluate((nextUrl) => history.replaceState(null, '', nextUrl), laterCampaign);
  if (second) {
    const targetUrl = new URL(`${contactPath(site, second)}${laterCampaign}`, page.url()).href;
    await Promise.all([
      page.waitForURL((url) => url.href === targetUrl, { waitUntil: 'load' }),
      switchLanguage(page, site, second),
    ]);
  }
  await page.reload();
  expect(
    await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry_attribution')!)),
  ).toEqual(stored);

  const sibling = await context.newPage();
  await mockWidget(sibling);
  await sibling.goto('/');
  await sibling.getByRole('button', { name: t.cookie.settings, exact: true }).click();
  await sibling.getByRole('button', { name: t.cookie.rejectAll, exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('inquiry_attribution')))
    .toBeNull();
  await page.reload();
  if (second) await switchLanguage(page, site, first);
  expect(await page.evaluate(() => sessionStorage.getItem('inquiry_attribution'))).toBeNull();
  await page.getByLabel(t.inquiry.form.fullName, { exact: true }).fill('Withdrawn Buyer');
  await page.getByLabel(t.inquiry.form.email, { exact: true }).fill('withdrawn@example.test');
  const submitted = page.waitForRequest((request) => request.url().includes('/_actions/inquiry'));
  await page.getByRole('button', { name: t.inquiry.form.submit, exact: true }).click();
  const payload = JSON.parse((await submitted).postData()!);
  expect([...analyticsFields, ...advertisingFields].filter((field) => field in payload)).toEqual(
    [],
  );
  await expect(page.locator('[data-form-status]')).toContainText('INQ-');
  await sibling.close();
});

test('cross-tab category changes clear only disallowed attribution, including on refresh', async ({
  page,
  context,
  site,
}) => {
  const locale = homeLocale(site);
  await page.goto(`${contactPath(site, locale)}${attribution}`);
  await page
    .getByRole('button', { name: site.messages(locale).cookie.acceptAll, exact: true })
    .click();
  const sibling = await context.newPage();
  await sibling.goto('/');
  // A storage event carries the same persisted shape as the existing consent UI.
  // Exercise each category separately without substituting the application listener.
  for (const consent of [
    { necessary: true, analytics: true, advertising: false },
    { necessary: true, analytics: false, advertising: true },
  ]) {
    await sibling.evaluate(
      (value) =>
        localStorage.setItem(
          'cookie-consent',
          JSON.stringify({
            consent: value,
            updatedAt: new Date().toISOString(),
            version: 3,
          }),
        ),
      consent,
    );
    const expected = (consent.analytics ? analyticsFields : advertisingFields).slice().sort();
    await expect
      .poll(async () =>
        Object.keys(
          await page.evaluate(() =>
            JSON.parse(sessionStorage.getItem('inquiry_attribution') || '{}'),
          ),
        ).sort(),
      )
      .toEqual(expected);
    await page.reload();
    expect(
      Object.keys(
        await page.evaluate(() =>
          JSON.parse(sessionStorage.getItem('inquiry_attribution') || '{}'),
        ),
      ).sort(),
    ).toEqual(expected);
  }
  await sibling.close();
});

test('click-only campaigns keep landing context only with analytics consent', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const t = site.messages(locale);
  for (const analytics of [true, false]) {
    await page.goto(`${contactPath(site, locale)}?gclid=OnlyClickMarker`);
    await page.getByRole('button', { name: t.cookie.customize, exact: true }).click();
    if (analytics)
      await page.getByRole('checkbox', { name: t.cookie.analytics, exact: true }).check();
    await page.getByRole('checkbox', { name: t.cookie.advertising, exact: true }).check();
    await page.getByRole('button', { name: t.cookie.saveChoices, exact: true }).click();
    const expected = (analytics ? ['gclid', 'landingPage', 'capturedAt'] : ['gclid']).sort();
    const snapshot = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('inquiry_attribution')!),
    );
    expect(Object.keys(snapshot).sort()).toEqual(expected);
    if (analytics) expect(snapshot.landingPage).toBe(contactPath(site, locale));
    await page.getByLabel(t.inquiry.form.fullName, { exact: true }).fill('Click Only Buyer');
    await page.getByLabel(t.inquiry.form.email, { exact: true }).fill('click-only@example.test');
    const submitted = page.waitForRequest((request) => request.url().includes('/_actions/inquiry'));
    await page.getByRole('button', { name: t.inquiry.form.submit, exact: true }).click();
    const payload = JSON.parse((await submitted).postData()!);
    expect(
      [...analyticsFields, ...advertisingFields].filter((field) => field in payload).sort(),
    ).toEqual(expected);
    await expect(page.locator('[data-form-status]')).toContainText('INQ-');
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
  }
});

test('secondary mobile touch targets meet 40-44px hit areas with spacing and alignment', async ({
  browser,
  baseURL,
  site,
}) => {
  const first = homeLocale(site);
  const second = secondLocale(site);
  const targetLocale = second ?? first;
  const findTocPage = (locale: Locale) =>
    site.pages.find(
      ({ key, kind }) =>
        kind !== 'home' &&
        kind !== 'contact' &&
        site
          .pageContent(locale, key as Exclude<typeof key, 'home'>)
          .content.split('\n')
          .some((line) => line.trim().startsWith('## ')),
    );
  const tocPage = findTocPage(targetLocale);
  const fallbackTocPage = !tocPage && second ? findTocPage(first) : undefined;
  const context = await browser.newContext({
    baseURL,
    locale: first,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await page.goto(site.pathFor(targetLocale, tocPage ? tocPage.key : 'home'));
  await dismissConsent(page, site);

  // Footer theme switcher: three >= 40x40px buttons with visible gap.
  const themeButtons = page
    .getByRole('group', { name: site.messages(targetLocale).accessibility.themeSelector })
    .getByRole('button');
  await expect(themeButtons).toHaveCount(3);
  const themeBoxes = await Promise.all(
    (await themeButtons.all()).map(async (button) => (await button.boundingBox())!),
  );
  for (const box of themeBoxes) {
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.height).toBeGreaterThanOrEqual(40);
  }
  for (let i = 1; i < themeBoxes.length; i++)
    expect(
      themeBoxes[i]!.x - (themeBoxes[i - 1]!.x + themeBoxes[i - 1]!.width),
    ).toBeGreaterThanOrEqual(4);

  // Mobile TOC links: each link is at least 44px tall.
  const assertTocLinkHeight = async (locale: Locale, minHeight: number) => {
    const tocLinks = page
      .getByRole('navigation', { name: site.messages(locale).legal.tableOfContents })
      .getByRole('link');
    const count = await tocLinks.count();
    expect(count).toBeGreaterThan(0);
    for (const link of await tocLinks.all())
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(minHeight);
  };
  if (tocPage) await assertTocLinkHeight(targetLocale, 44);

  // Language suggestion dismiss button: >= 40x40px and aligned with the header menu button below.
  if (second) {
    const suggested = site.messages(first).languageSuggestion;
    const close = page
      .getByRole('region', { name: suggested.label })
      .getByRole('button', { name: suggested.dismiss, exact: true });
    await expect(close).toBeVisible();
    const closeBox = (await close.boundingBox())!;
    expect(closeBox.width).toBeGreaterThanOrEqual(40);
    expect(closeBox.height).toBeGreaterThanOrEqual(40);
    const menuButton = page.getByRole('button', {
      name: site.messages(targetLocale).accessibility.openMenu,
      exact: true,
    });
    const menuBox = (await menuButton.boundingBox())!;
    expect(Math.abs(closeBox.x + closeBox.width - (menuBox.x + menuBox.width))).toBeLessThanOrEqual(
      1,
    );
  }

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  if (tocPage) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await assertTocLinkHeight(targetLocale, 40);
  } else if (fallbackTocPage) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(site.pathFor(first, fallbackTocPage.key));
    await dismissConsent(page, site);
    await assertTocLinkHeight(first, 44);
    await page.setViewportSize({ width: 1280, height: 900 });
    await assertTocLinkHeight(first, 40);
  }

  await context.close();
});

test('inquiry fields validate inline on blur and clear errors immediately on valid input', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const f = form(site, locale);
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    const fullName = page.getByLabel(f.fullName, { exact: true });
    const email = page.getByLabel(f.email, { exact: true });
    const message = page.getByLabel(messageLabel(site, locale), { exact: true });
    const emailError = page.locator('#email-error');
    const fullNameError = page.locator('#fullName-error');

    await fullName.fill('Jane Doe');
    await email.fill('not-an-email');
    await email.press('Tab');
    await expect(message).toBeFocused();
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(emailError).toBeVisible();
    await expect(emailError).toHaveText(f.errors.email.invalid);

    await email.fill('jane@example.test');
    await expect(email).not.toHaveAttribute('aria-invalid', 'true');
    await expect(emailError).toBeHidden();

    await fullName.clear();
    await fullName.press('Tab');
    await expect(fullName).toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeVisible();
    await expect(fullNameError).toHaveText(f.errors.fullName.required);

    await fullName.fill('Jane Doe');
    await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeHidden();
  }
});

test('message counter tracks typing, paste, restored drafts, tone thresholds, and reset', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const format = new Intl.NumberFormat(locale);
  const expected = (count: number) =>
    f.messageCounter.replace('{count}', format.format(count)).replace('{max}', format.format(2000));

  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);
  const counter = page.locator('[data-message-counter]');
  const message = page.getByLabel(messageLabel(site, locale), { exact: true });

  await expect(counter).toHaveText(expected(0));
  await expect(counter).toHaveCSS('font-variant-numeric', /tabular-nums/);
  await expect(counter).not.toHaveAttribute('data-tone');

  await message.fill('a'.repeat(1799));
  await expect(counter).toHaveText(expected(1799));
  await expect(counter).not.toHaveAttribute('data-tone');

  await message.fill('a'.repeat(1800));
  await expect(counter).toHaveText(expected(1800));
  await expect(counter).toHaveAttribute('data-tone', 'warning');
  expect(await counter.evaluate((el) => window.rgba(getComputedStyle(el).color).join())).toBe(
    await tokenColor(page, '--warning-foreground'),
  );

  await message.fill('a'.repeat(2000));
  await expect(counter).toHaveText(expected(2000));
  await expect(counter).toHaveAttribute('data-tone', 'error');
  expect(await counter.evaluate((el) => window.rgba(getComputedStyle(el).color).join())).toBe(
    await tokenColor(page, '--error-foreground'),
  );

  // Restoring a saved draft on reload updates the counter immediately.
  await page.reload();
  await expect(counter).toHaveText(expected(2000));
  await expect(counter).toHaveAttribute('data-tone', 'error');

  // Successful submission resets the form and returns the counter to 0 / 2,000.
  await page.getByLabel(f.fullName, { exact: true }).fill('Counter Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('counter@example.test');
  await page.getByRole('button', { name: f.submit, exact: true }).click();
  await expect(page.locator('[data-form-status]')).toContainText('INQ-');
  await expect(counter).toHaveText(expected(0));
  await expect(counter).not.toHaveAttribute('data-tone');
});

test('disabled submit button has WCAG AA contrast, not-allowed cursor, and clear helper reasons', async ({
  page,
  site,
}) => {
  await page.unroute('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
  await page.route(
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: pendingWidgetScript,
      }),
  );

  for (const locale of site.locales) {
    const f = form(site, locale);
    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    const submit = page.locator('[data-submit]');
    const helper = page.locator('#submit-helper');

    await expect(submit).toBeDisabled();
    await expect(submit).toHaveAttribute('aria-describedby', 'submit-helper');
    await expect(helper).toBeVisible();
    await expect(helper).toHaveText(f.submitHelper.verificationRequired);

    for (const theme of ['light', 'dark'] as const) {
      await themeButton(page, site, locale, theme).click();
      await settled(page);
      const raw = await submit.evaluate((button) => {
        const style = getComputedStyle(button);
        return {
          fg: window.rgba(style.color),
          bg: window.rgba(style.backgroundColor),
          cursor: style.cursor,
          pointerEvents: style.pointerEvents,
          opacity: Number(style.opacity),
        };
      });
      const metrics = {
        ratio: contrastRatio(raw.fg, raw.bg),
        cursor: raw.cursor,
        pointerEvents: raw.pointerEvents,
        opacity: raw.opacity,
      };
      expect(metrics.ratio, `${locale} ${theme} disabled contrast`).toBeGreaterThanOrEqual(4.5);
      expect(metrics.cursor, `${locale} ${theme} cursor`).toBe('not-allowed');
      expect(metrics.pointerEvents, `${locale} ${theme} pointer-events`).not.toBe('none');
      expect(metrics.opacity, `${locale} ${theme} opacity`).toBe(1);
    }

    // Expired and unavailable verification update the helper text, and completion clears it.
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'expired-callback'
      ]!(),
    );
    await expect(helper).toHaveText(f.submitHelper.verificationExpired);

    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'error-callback'
      ]!(),
    );
    await expect(helper).toHaveText(f.submitHelper.verificationUnavailable);

    await page.evaluate(() =>
      (
        window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
      ).__turnstileOptions.callback('fixture-token'),
    );
    await expect(submit).toBeEnabled();
    await expect(submit).not.toHaveAttribute('aria-describedby');
    await expect(helper).toBeHidden();
    await expect(helper).toHaveText('');
    expect(
      await helper.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          hidden: (el as HTMLElement).hidden,
          display: style.display,
          marginTop: style.marginTop,
          height: el.getBoundingClientRect().height,
        };
      }),
      `${locale} collapsed empty submit-helper`,
    ).toEqual({ hidden: false, display: 'block', marginTop: '0px', height: 0 });
  }
});

test('hanging Turnstile script times out cleanly, preserves drafts without storage, and recovers via keyboard retry', async ({
  browser,
  baseURL,
  site,
}) => {
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  for (const locale of site.locales) {
    const f = form(site, locale);
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await installColorProbe(page);
    await page.addInitScript(() => {
      const denied = () => {
        throw new DOMException('Storage disabled', 'SecurityError');
      };
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: denied,
          setItem: denied,
          removeItem: denied,
          clear: denied,
          key: () => null,
          length: 0,
        },
      });
    });
    await page.clock.install();
    let scriptRequests = 0;
    let shouldHang = true;
    await page.route(`${turnstileUrl}*`, async (route) => {
      scriptRequests += 1;
      if (shouldHang) return;
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: widgetScript,
      });
    });
    let inquiryRequests = 0;
    await page.route('**/_actions/inquiry', async (route) => {
      inquiryRequests += 1;
      await route.continue();
    });

    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);
    await page.getByLabel(f.fullName, { exact: true }).fill('Alice Buyer');
    await page.getByLabel(f.email, { exact: true }).fill('buyer@example.test');
    await page.getByLabel(messageLabel(site, locale), { exact: true }).fill('Need 200 valves');

    const status = page.locator('[data-verification-status]');
    const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
    const submit = page.getByRole('button', { name: f.submit, exact: true });

    await expect(status).toHaveText(f.turnstile.loading);
    await expect(retry).toBeHidden();
    await expect(submit).toBeDisabled();

    await page.clock.fastForward(10_001);
    await expect(status).toHaveText(f.turnstile.loadFailed);
    expect(await status.evaluate((note) => window.rgba(getComputedStyle(note).color).join())).toBe(
      await tokenColor(page, '--error-foreground'),
    );
    await expect(retry).toBeVisible();
    await expect(submit).toBeDisabled();

    const email = site.site.contact.email;
    if (email) {
      const fallback = page.locator('[data-turnstile-fallback]');
      await expect(fallback).toBeVisible();
      await expect(fallback.getByRole('link', { name: email, exact: true })).toHaveAttribute(
        'href',
        `mailto:${email}`,
      );
    } else {
      await expect(page.locator('[data-turnstile-fallback]')).toHaveCount(0);
      await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
      await expect(status).not.toContainText(/email us at the address on this page/i);
      await expect(status).not.toContainText(/dirección de correo de esta página/i);
    }

    // Attempting submission without a token must never invoke the inquiry Action.
    await page.locator('[data-inquiry-form]').dispatchEvent('submit');
    expect(inquiryRequests).toBe(0);
    expect(scriptRequests).toBe(1);

    // Activate manual retry via keyboard after network recovers.
    shouldHang = false;
    await retry.focus();
    await expect(retry).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(retry).toBeHidden();
    await expect(status).toHaveText('');
    await expect(page.locator('[data-turnstile] button')).toHaveCount(1);
    await expect(submit).toBeEnabled();
    await expect(submit).toBeFocused();
    expect(scriptRequests).toBe(2);

    // All typed draft fields survive in-page retry even with sessionStorage blocked.
    await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Alice Buyer');
    await expect(page.getByLabel(f.email, { exact: true })).toHaveValue('buyer@example.test');
    await expect(page.getByLabel(messageLabel(site, locale), { exact: true })).toHaveValue(
      'Need 200 valves',
    );

    await submit.click();
    await expect(page.locator('[data-form-status]')).toContainText('INQ-');
    expect(inquiryRequests).toBe(1);
    await context.close();
  }
});

test('late Turnstile script load after timeout auto-recovers before manual retry', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  await page.clock.install();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.unroute(turnstileUrl);
  await page.route(turnstileUrl, async (route) => {
    await held;
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: widgetScript,
    });
  });

  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  const status = page.locator('[data-verification-status]');
  const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });

  await page.clock.fastForward(10_001);
  await expect(status).toHaveText(f.turnstile.loadFailed);
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();

  // Original script arrives late before the user clicks retry: auto-recover cleanly.
  release();
  await expect(retry).toBeHidden();
  await expect(status).toHaveText('');
  await expect(page.locator('[data-turnstile] button')).toHaveCount(1);
  await expect(submit).toBeEnabled();
});

test('silent Turnstile mount times out without blank lock, cancels watchdog on interactive callback, and auto-recovers on late token', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  await page.clock.install();
  await page.unroute(turnstileUrl);
  await page.route(turnstileUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: pendingWidgetScript,
    }),
  );

  // Part A: normal interactive challenge fires before-interactive-callback -> watchdog cancels.
  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  const status = page.locator('[data-verification-status]');
  const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  await expect.poll(() => page.evaluate(() => '__turnstileOptions' in window)).toBe(true);
  await page.evaluate(() =>
    (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
      'before-interactive-callback'
    ]!(),
  );
  await page.clock.fastForward(15_000);
  await expect(status).toHaveText('');
  await expect(retry).toBeHidden();
  await expect(submit).toBeDisabled();

  // Part B: silent mount with no callbacks -> times out to error + retry, then recovers on late callback.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => '__turnstileOptions' in window)).toBe(true);
  await expect(status).toHaveText('');
  await page.clock.fastForward(10_001);
  await expect(status).toHaveText(f.turnstile.unavailable);
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();

  await page.evaluate(() =>
    (window as unknown as { __turnstileOptions: Record<string, (token: string) => void> })
      .__turnstileOptions.callback!('fixture-token'),
  );
  await expect(retry).toBeHidden();
  await expect(status).toHaveText('');
  await expect(submit).toBeEnabled();
});

test('manual Turnstile retry isolates stale callbacks and prevents duplicate widgets or submissions', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  const multiAttemptWidgetScript = `window.__turnstileAttempts=[];window.turnstile={render(el,options){window.__turnstileAttempts.push(options);el.style.display='block';el.style.width='300px';const button=document.createElement('button');button.type='button';button.textContent='[Test] Widget '+window.__turnstileAttempts.length;el.append(button);return 'widget-'+window.__turnstileAttempts.length;},reset(){},remove(){}};`;
  await page.clock.install();
  await page.unroute(turnstileUrl);
  await page.route(turnstileUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: multiAttemptWidgetScript,
    }),
  );
  let inquiryRequests = 0;
  await page.route('**/_actions/inquiry', async (route) => {
    inquiryRequests += 1;
    await route.continue();
  });

  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  await dismissConsent(page, site);
  const status = page.locator('[data-verification-status]');
  const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __turnstileAttempts?: unknown[] }).__turnstileAttempts?.length ??
          0,
      ),
    )
    .toBe(1);
  await page.clock.fastForward(10_001);
  await expect(status).toHaveText(f.turnstile.unavailable);
  await expect(retry).toBeVisible();

  await retry.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __turnstileAttempts?: unknown[] }).__turnstileAttempts?.length ??
          0,
      ),
    )
    .toBe(2);
  await expect(page.locator('[data-turnstile] button')).toHaveCount(1);
  await expect(retry).toBeHidden();

  // Stale callbacks from attempt 1 must be ignored completely.
  await page.evaluate(() => {
    const attempts = (
      window as unknown as {
        __turnstileAttempts: Array<Record<string, (...args: string[]) => void>>;
      }
    ).__turnstileAttempts;
    attempts[0]!.callback!('stale-token');
    attempts[0]!['error-callback']!();
  });
  await expect(submit).toBeDisabled();
  await expect(retry).toBeHidden();

  // Current attempt 2 callback unlocks submit cleanly.
  await page.evaluate(() => {
    const attempts = (
      window as unknown as {
        __turnstileAttempts: Array<Record<string, (...args: string[]) => void>>;
      }
    ).__turnstileAttempts;
    attempts[1]!.callback!('fixture-token');
  });
  await expect(submit).toBeEnabled();
  await page.getByLabel(f.fullName, { exact: true }).fill('Alice Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('buyer@example.test');
  await submit.click();
  await expect(page.locator('[data-form-status]')).toContainText('INQ-');
  expect(inquiryRequests).toBe(1);
});

test('post-submit Turnstile reset silent hang times out and recovers across real field-error and unknown Action paths', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const expectedUnknown = site.site.contact.email ? f.unknown : f.unknownNoEmail;
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit*';
  // Initial mount delivers a token cleanly; post-submit reset() emits no callback (silent hang).
  const silentResetWidgetScript = `window.__turnstileAttempts=[];window.__turnstileResetCalls=0;window.turnstile={render(el,options){window.__turnstileAttempts.push(options);el.style.display='block';el.style.width='300px';const button=document.createElement('button');button.type='button';button.textContent='[Test] Widget '+window.__turnstileAttempts.length;el.append(button);if(window.__turnstileAttempts.length===1){queueMicrotask(()=>options.callback('initial-token'));}return 'widget-'+window.__turnstileAttempts.length;},reset(){window.__turnstileResetCalls+=1;},remove(){}};`;

  await page.clock.install();
  await page.unroute(turnstileUrl);
  await page.route(turnstileUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: silentResetWidgetScript,
    }),
  );

  // Path 1: Real Action correctable field-error (fullName = '\u202e') with silent reset() hang.
  let inquiryPosts = 0;
  await page.route('**/_actions/inquiry', async (route) => {
    if (route.request().method() === 'POST') inquiryPosts += 1;
    await route.continue();
  });

  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  await dismissConsent(page, site);
  const fullName = page.getByLabel(f.fullName, { exact: true });
  const email = page.getByLabel(f.email, { exact: true });
  const message = page.getByLabel(messageLabel(site, locale), { exact: true });
  const formStatus = page.locator('[data-form-status]');
  const verificationStatus = page.locator('[data-verification-status]');
  const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  const submitHelper = page.locator('[data-submit-helper]');

  await expect(submit).toBeEnabled();
  await fullName.fill('\u202e');
  await email.fill('buyer@example.test');
  await message.fill('Need quote for valves.');
  await submit.click();

  await expect(fullName).toHaveAttribute('aria-invalid', 'true');
  await expect(formStatus).toContainText(f.errors.fieldSummary);
  await expect(fullName).toBeFocused();
  expect(inquiryPosts).toBe(1);

  // Before 10s timeout: submit disabled with verificationRequired helper, retry hidden, no error note.
  await expect(submit).toBeDisabled();
  await expect(submitHelper).toHaveText(f.submitHelper.verificationRequired);
  await expect(retry).toBeHidden();
  await expect(verificationStatus).toHaveText('');
  await page.clock.fastForward(9_000);
  await expect(retry).toBeHidden();
  await expect(verificationStatus).toHaveText('');
  await expect(fullName).toBeFocused();

  // After 10s timeout: error note + retry button appear without overwriting form status, draft, or focus.
  await page.clock.fastForward(1_001);
  await expect(verificationStatus).toHaveText(f.turnstile.unavailable);
  await expect(verificationStatus).toHaveAttribute('data-tone', 'error');
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();
  await expect(submitHelper).toHaveText(f.submitHelper.verificationUnavailable);
  await expect(formStatus).toContainText(f.errors.fieldSummary);
  await expect(fullName).toHaveValue('\u202e');
  await expect(message).toHaveValue('Need quote for valves.');
  await expect(fullName).toBeFocused();

  // Manual retry sends 0 POSTs, prevents duplicate widgets, and isolates stale callbacks from attempt 1.
  await retry.click();
  expect(inquiryPosts).toBe(1);
  await expect(page.locator('[data-turnstile] button')).toHaveCount(1);
  await expect(retry).toBeHidden();
  await expect(formStatus).toContainText(f.errors.fieldSummary);

  await page.evaluate(() => {
    const attempts = (
      window as unknown as {
        __turnstileAttempts: Array<Record<string, (...args: string[]) => void>>;
      }
    ).__turnstileAttempts;
    attempts[0]!.callback!('stale-attempt-1-token');
    attempts[0]!['error-callback']!();
  });
  await expect(submit).toBeDisabled();
  await expect(retry).toBeHidden();

  // Fresh token on attempt 2 enables submit without auto-resubmitting; only manual submit sends POST #2.
  await page.evaluate(() => {
    const attempts = (
      window as unknown as {
        __turnstileAttempts: Array<Record<string, (...args: string[]) => void>>;
      }
    ).__turnstileAttempts;
    attempts[1]!.callback!('fresh-attempt-2-token');
  });
  await expect(submit).toBeEnabled();
  expect(inquiryPosts).toBe(1);
  await fullName.fill('Recovered Buyer');
  await submit.click();
  await expect(formStatus).toContainText('INQ-');
  expect(inquiryPosts).toBe(2);

  // Path 2: Real Action `unknown` outcome (DELIVERY_UNCONFIRMED) with silent reset() hang.
  inquiryPosts = 0;
  await request.post(controlURL, { data: { reset: true } });
  await request.post(controlURL, { data: { email: 'reject', airtable: 'reject' } });
  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  await expect(submit).toBeEnabled();
  await fullName.fill('Unknown Path Buyer');
  await email.fill('unknown@example.test');
  await message.fill('Keep this draft intact.');
  await submit.click();

  await expect(formStatus).toHaveAttribute('data-state', 'warning');
  await expect(formStatus).toHaveText(`${f.statusPrefix.warning} ${expectedUnknown}`);
  await expect(formStatus).toBeFocused();
  expect(inquiryPosts).toBe(1);

  // Before 10s: retry hidden, warning status & draft intact.
  await expect(submit).toBeDisabled();
  await expect(submitHelper).toHaveText(f.submitHelper.verificationRequired);
  await expect(retry).toBeHidden();
  await page.clock.fastForward(9_000);
  await expect(retry).toBeHidden();
  await expect(formStatus).toBeFocused();

  // After 10s: recovery entry appears, warning banner & draft & focus preserved.
  await page.clock.fastForward(1_001);
  await expect(verificationStatus).toHaveText(f.turnstile.unavailable);
  await expect(retry).toBeVisible();
  await expect(formStatus).toHaveAttribute('data-state', 'warning');
  await expect(formStatus).toHaveText(`${f.statusPrefix.warning} ${expectedUnknown}`);
  await expect(fullName).toHaveValue('Unknown Path Buyer');
  await expect(message).toHaveValue('Keep this draft intact.');
  await expect(formStatus).toBeFocused();

  // Restore provider acceptance, click retry (0 POSTs), emit fresh token (no auto-resubmit), then manually submit.
  await request.post(controlURL, { data: { email: 'accept', airtable: 'reject' } });
  await retry.click();
  expect(inquiryPosts).toBe(1);
  await expect(page.locator('[data-turnstile] button')).toHaveCount(1);
  await expect(formStatus).toHaveText(`${f.statusPrefix.warning} ${expectedUnknown}`);

  await page.evaluate(() => {
    const attempts = (
      window as unknown as {
        __turnstileAttempts: Array<Record<string, (...args: string[]) => void>>;
      }
    ).__turnstileAttempts;
    attempts[1]!.callback!('fresh-unknown-retry-token');
  });
  await expect(submit).toBeEnabled();
  expect(inquiryPosts).toBe(1);
  await submit.click();
  await expect(formStatus).toContainText('INQ-');
  expect(inquiryPosts).toBe(2);
});

test('post-submit Turnstile reset handles interactive callback, sync callback, and sync throw cleanly', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit*';
  // Mode controlled via window.__resetMode: 'interactive' | 'sync-token' | 'throw'
  const controllableResetScript = `window.__turnstileAttempts=[];window.turnstile={render(el,options){window.__turnstileAttempts.push(options);el.style.display='block';el.style.width='300px';const button=document.createElement('button');button.type='button';button.textContent='[Test] Widget '+window.__turnstileAttempts.length;el.append(button);queueMicrotask(()=>options.callback('token-'+window.__turnstileAttempts.length));return 'widget-'+window.__turnstileAttempts.length;},reset(){const current=window.__turnstileAttempts.at(-1);if(window.__resetMode==='interactive'){current['before-interactive-callback']?.();}else if(window.__resetMode==='sync-token'){current.callback('sync-reset-token');}else if(window.__resetMode==='throw'){throw new Error('reset boom');}},remove(){}};`;

  await page.clock.install();
  await page.unroute(turnstileUrl);
  await page.route(turnstileUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: controllableResetScript,
    }),
  );

  await request.post(controlURL, { data: { email: 'reject', airtable: 'reject' } });
  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  await dismissConsent(page, site);
  const fullName = page.getByLabel(f.fullName, { exact: true });
  const email = page.getByLabel(f.email, { exact: true });
  const verificationStatus = page.locator('[data-verification-status]');
  const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });

  await expect(submit).toBeEnabled();
  await fullName.fill('Edge Case Buyer');
  await email.fill('edge@example.test');

  // 1) Interactive callback during reset() cancels the 10s watchdog so user interaction is not interrupted.
  await page.evaluate(() => {
    (window as unknown as { __resetMode?: string }).__resetMode = 'interactive';
  });
  await submit.click();
  await expect(submit).toBeDisabled();
  await page.clock.fastForward(15_000);
  await expect(retry).toBeHidden();
  await expect(verificationStatus).toHaveText('');

  // Complete interactive challenge manually -> submit re-enables.
  await page.evaluate(() => {
    const attempts = (
      window as unknown as {
        __turnstileAttempts: Array<Record<string, (...args: string[]) => void>>;
      }
    ).__turnstileAttempts;
    attempts.at(-1)!.callback!('after-interactive-token');
  });
  await expect(submit).toBeEnabled();

  // 2) Synchronous callback inside reset() keeps submit enabled and does not arm the 10s timeout.
  await page.evaluate(() => {
    (window as unknown as { __resetMode?: string }).__resetMode = 'sync-token';
  });
  await submit.click();
  await expect(submit).toBeEnabled();
  await page.clock.fastForward(15_000);
  await expect(submit).toBeEnabled();
  await expect(retry).toBeHidden();

  // 3) Synchronous throw inside reset() immediately shows error + retry and recovers via manual retry.
  await page.evaluate(() => {
    (window as unknown as { __resetMode?: string }).__resetMode = 'throw';
  });
  await submit.click();
  await expect(verificationStatus).toHaveText(f.turnstile.unavailable);
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();
  await retry.click();
  await expect(retry).toBeHidden();
  await expect(submit).toBeEnabled();
});

test('no-JS keeps Turnstile retry control hidden', async ({ browser, baseURL, site }) => {
  const locale = homeLocale(site);
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
  const page = await context.newPage();
  await page.goto(contactPath(site, locale));
  await expect(page.locator('[data-turnstile-retry]')).toBeHidden();
  await expect(page.locator('[data-turnstile-recovery]')).toBeHidden();
  await context.close();
});

test('keyboard Turnstile retry keeps visible focus across loading, re-failure, success, and forced-colors without stealing focus', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit*';

  const assertVisibleFocus = async (
    target: ReturnType<typeof page.locator>,
    forcedColors: 'none' | 'active',
  ) => {
    await expect(target).toBeFocused();
    const state = await target.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        focusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: Number.parseFloat(style.outlineWidth),
        width: rect.width,
        height: rect.height,
      };
    });
    expect(state.focusVisible).toBe(true);
    expect(state.outlineStyle).not.toBe('none');
    expect(state.outlineWidth).toBeGreaterThanOrEqual(forcedColors === 'active' ? 3 : 2);
    expect(state.width).toBeGreaterThan(0);
    expect(state.height).toBeGreaterThan(0);
  };

  for (const forcedColors of ['none', 'active'] as const) {
    await page.emulateMedia({ forcedColors });
    let nextMode: 'error' | 'hold-then-error' | 'hold-then-ok' = 'error';
    let releaseHeld: (() => void) | undefined;

    await page.unroute(turnstileUrl);
    await page.route(turnstileUrl, async (route) => {
      const mode = nextMode;
      if (mode === 'error') {
        await route.abort('failed');
        return;
      }
      await new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
      if (mode === 'hold-then-error') {
        await route.abort('failed');
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: widgetScript,
        });
      }
    });

    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);

    const messageField = page.getByLabel(messageLabel(site, locale), { exact: true });
    const fullNameField = page.getByLabel(f.fullName, { exact: true });
    const status = page.locator('[data-verification-status]');
    const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const postSubmitTarget = await postFormFocusTarget(page, site, locale);

    await expect(status).toHaveText(f.turnstile.loadFailed);
    await expect(retry).toBeVisible();

    // Reach retry button via keyboard Tab from the preceding field.
    await messageField.focus();
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);

    // 1) Loading state -> re-failure state -> next Tab returns to retry button.
    nextMode = 'hold-then-error';
    await page.keyboard.press('Enter');
    await expect(retry).toBeHidden();
    await expect(status).toHaveText(f.turnstile.loading);
    await assertVisibleFocus(status, forcedColors);

    releaseHeld?.();
    await expect(status).toHaveText(f.turnstile.loadFailed);
    await expect(retry).toBeVisible();
    await assertVisibleFocus(status, forcedColors);
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);

    // 2) Loading state -> next Tab reaches post-submit target, and user-moved focus is NOT stolen on success.
    nextMode = 'hold-then-ok';
    await page.keyboard.press('Enter');
    await expect(status).toHaveText(f.turnstile.loading);
    await assertVisibleFocus(status, forcedColors);
    await page.keyboard.press('Tab');
    await assertVisibleFocus(postSubmitTarget, forcedColors);

    await fullNameField.focus();
    await expect(fullNameField).toBeFocused();
    releaseHeld?.();
    await expect(status).toHaveText('');
    await expect(submit).toBeEnabled();
    await expect(fullNameField).toBeFocused();

    // 3) Success while status still holds focus -> focus moves to enabled submit, next Tab reaches post-submit target.
    nextMode = 'error';
    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);
    await expect(status).toHaveText(f.turnstile.loadFailed);
    await messageField.focus();
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);

    nextMode = 'hold-then-ok';
    await page.keyboard.press('Enter');
    await expect(status).toHaveText(f.turnstile.loading);
    await assertVisibleFocus(status, forcedColors);

    releaseHeld?.();
    await expect(status).toHaveText('');
    await expect(submit).toBeEnabled();
    await assertVisibleFocus(submit, forcedColors);
    await page.keyboard.press('Tab');
    await assertVisibleFocus(postSubmitTarget, forcedColors);
  }
});

test('late Turnstile auto-recovery preserves visible focus without trapping on hidden inputs or stealing external focus', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit*';
  const hiddenInputWidgetScript = `window.turnstile={render(el,options){window.__turnstileOptions=options;el.style.display='block';el.style.width=options.size==='compact'?'150px':'300px';const hiddenInput=document.createElement('input');hiddenInput.type='hidden';hiddenInput.name='cf-turnstile-response';hiddenInput.value='';const invisibleButton=document.createElement('button');invisibleButton.type='button';invisibleButton.style.display='none';invisibleButton.textContent='Hidden';el.append(hiddenInput,invisibleButton);return 'fixture-widget';},reset(){}};`;

  const assertVisibleFocus = async (
    target: ReturnType<typeof page.locator>,
    forcedColors: 'none' | 'active',
  ) => {
    await expect(target).toBeFocused();
    const state = await target.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        isBody: document.activeElement === document.body,
        focusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: Number.parseFloat(style.outlineWidth),
        width: rect.width,
        height: rect.height,
      };
    });
    expect(state.isBody).toBe(false);
    expect(state.focusVisible).toBe(true);
    expect(state.outlineStyle).not.toBe('none');
    expect(state.outlineWidth).toBeGreaterThanOrEqual(forcedColors === 'active' ? 3 : 2);
    expect(state.width).toBeGreaterThan(0);
    expect(state.height).toBeGreaterThan(0);
  };

  await page.clock.install();

  for (const forcedColors of ['none', 'active'] as const) {
    await page.emulateMedia({ forcedColors });

    // 1) Initial script timeout -> user Tabs to retry without pressing Enter -> late script load recovers.
    let releaseScript!: () => void;
    let heldScript = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    await page.unroute(turnstileUrl);
    await page.route(turnstileUrl, async (route) => {
      await heldScript;
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: widgetScript,
      });
    });

    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);

    const fullNameField = page.getByLabel(f.fullName, { exact: true });
    const messageField = page.getByLabel(messageLabel(site, locale), { exact: true });
    const status = page.locator('[data-verification-status]');
    const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const postSubmitTarget = await postFormFocusTarget(page, site, locale);

    await page.clock.fastForward(10_001);
    await expect(status).toHaveText(f.turnstile.loadFailed);
    await expect(retry).toBeVisible();
    await expect(submit).toBeDisabled();

    await messageField.focus();
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);

    releaseScript();
    await expect(retry).toBeHidden();
    await expect(status).toHaveText('');
    await expect(submit).toBeEnabled();
    await assertVisibleFocus(submit, forcedColors);
    await page.keyboard.press('Tab');
    await assertVisibleFocus(postSubmitTarget, forcedColors);

    // 2) Post-mount silent timeout -> user Tabs to retry without pressing Enter -> late callback recovers.
    await page.unroute(turnstileUrl);
    await page.route(turnstileUrl, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: pendingWidgetScript,
      }),
    );

    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);
    await expect.poll(() => page.evaluate(() => '__turnstileOptions' in window)).toBe(true);
    await page.clock.fastForward(10_001);
    await expect(status).toHaveText(f.turnstile.unavailable);
    await expect(retry).toBeVisible();
    await expect(submit).toBeDisabled();

    await messageField.focus();
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);

    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, (token: string) => void> })
        .__turnstileOptions.callback!('fixture-token'),
    );
    await expect(retry).toBeHidden();
    await expect(status).toHaveText('');
    await expect(submit).toBeEnabled();
    await assertVisibleFocus(submit, forcedColors);
    await page.keyboard.press('Tab');
    await assertVisibleFocus(postSubmitTarget, forcedColors);

    // 3) Hidden <input type="hidden" name="cf-turnstile-response"> in widget slot does not trap focus.
    await page.unroute(turnstileUrl);
    await page.route(turnstileUrl, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: hiddenInputWidgetScript,
      }),
    );

    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);
    await expect.poll(() => page.evaluate(() => '__turnstileOptions' in window)).toBe(true);
    await page.clock.fastForward(10_001);
    await expect(status).toHaveText(f.turnstile.unavailable);
    await expect(retry).toBeVisible();
    await expect(submit).toBeDisabled();

    await messageField.focus();
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);

    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'before-interactive-callback'
      ]!(),
    );
    await expect(retry).toBeHidden();
    await expect(status).toHaveText('');
    await expect(submit).toBeDisabled();
    await assertVisibleFocus(messageField, forcedColors);
    await page.keyboard.press('Tab');
    await assertVisibleFocus(postSubmitTarget, forcedColors);

    // 4) Non-stealing: if user moves focus away from retry before late recovery fires, keep their focus.
    heldScript = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    await page.unroute(turnstileUrl);
    await page.route(turnstileUrl, async (route) => {
      await heldScript;
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: widgetScript,
      });
    });

    await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, site);
    await page.clock.fastForward(10_001);
    await expect(status).toHaveText(f.turnstile.loadFailed);
    await expect(retry).toBeVisible();

    await messageField.focus();
    await page.keyboard.press('Tab');
    await assertVisibleFocus(retry, forcedColors);
    await fullNameField.focus();
    await expect(fullNameField).toBeFocused();

    releaseScript();
    await expect(retry).toBeHidden();
    await expect(status).toHaveText('');
    await expect(submit).toBeEnabled();
    await expect(fullNameField).toBeFocused();
  }
});

test('synchronous Turnstile error-callback inside render() preserves error message, retry UI, and focus', async ({
  page,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  const turnstileUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit*';
  const syncErrorWidgetScript = `window.turnstile={render(el,options){window.__syncRenderCalls=(window.__syncRenderCalls||0)+1;if(window.__syncRenderCalls<=2){options['error-callback']?.();return 'sync-error-widget';}el.style.display='block';el.style.width=options.size==='compact'?'150px':'300px';options.callback('fixture-token');return 'recovered-widget';},reset(){},remove(){}};`;

  await page.clock.install();

  // 1) Initial load + manual keyboard retry with synchronous error-callback inside render().
  await page.route(turnstileUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: syncErrorWidgetScript,
    }),
  );

  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  await dismissConsent(page, site);

  const status = page.locator('[data-verification-status]');
  const retry = page.getByRole('button', { name: f.turnstile.retry, exact: true });
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  const messageField = page.getByLabel(messageLabel(site, locale), { exact: true });

  await expect(status).toHaveText(f.turnstile.unavailable);
  await expect(status).toHaveAttribute('data-tone', 'error');
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();

  // Keyboard retry triggers a second synchronous error-callback: message stays intact and focused.
  await messageField.focus();
  await page.keyboard.press('Tab');
  await expect(retry).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(status).toHaveText(f.turnstile.unavailable);
  await expect(status).toHaveAttribute('data-tone', 'error');
  await expect(status).toBeFocused();
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();

  // Next retry succeeds normally and unlocks submission.
  await page.keyboard.press('Tab');
  await expect(retry).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(retry).toBeHidden();
  await expect(status).toHaveText('');
  await expect(submit).toBeEnabled();
  await expect(submit).toBeFocused();

  // 2) Late script load while retry holds focus (without Enter) firing synchronous error-callback.
  let releaseScript!: () => void;
  const heldScript = new Promise<void>((resolve) => {
    releaseScript = resolve;
  });
  await page.unroute(turnstileUrl);
  await page.route(turnstileUrl, async (route) => {
    await heldScript;
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `window.turnstile={render(_el,options){options['error-callback']?.();return 'late-sync-error';},reset(){},remove(){}};`,
    });
  });

  await page.goto(contactPath(site, locale), { waitUntil: 'domcontentloaded' });
  await dismissConsent(page, site);
  await page.clock.fastForward(10_001);
  await expect(status).toHaveText(f.turnstile.loadFailed);
  await expect(retry).toBeVisible();

  await messageField.focus();
  await page.keyboard.press('Tab');
  await expect(retry).toBeFocused();

  releaseScript();
  await expect(status).toHaveText(f.turnstile.unavailable);
  await expect(status).toHaveAttribute('data-tone', 'error');
  await expect(status).toBeFocused();
  await expect(retry).toBeVisible();
  await expect(submit).toBeDisabled();
});
test('typography scales with browser default font size without overflow or overlap', async ({
  page,
  context,
  site,
}) => {
  await mockWidget(page);
  const locale = homeLocale(site);
  const t = site.messages(locale);
  const cdp = await context.newCDPSession(page);
  const readFontSize = async (selector: string) =>
    parseFloat(
      await page
        .locator(selector)
        .first()
        .evaluate((el) => getComputedStyle(el).fontSize),
    );

  for (const viewport of [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const defaultPx of [16, 20, 24]) {
      const scale = defaultPx / 16;
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: defaultPx } });

      await page.goto(site.pathFor(locale, 'home'));
      await dismissConsent(page, site);

      expect(await readFontSize('html'), `${viewport.name} ${defaultPx}px root`).toBeCloseTo(
        16 * scale,
        2,
      );
      expect(await readFontSize('body'), `${viewport.name} ${defaultPx}px body`).toBeCloseTo(
        16 * scale,
        2,
      );
      expect(
        await readFontSize('.header-cta'),
        `${viewport.name} ${defaultPx}px header CTA`,
      ).toBeCloseTo(14 * scale, 2);

      if (viewport.name === 'desktop') {
        expect(
          await readFontSize('.header-nav-item'),
          `${viewport.name} ${defaultPx}px nav item`,
        ).toBeCloseTo(14 * scale, 2);
      } else {
        await page.getByRole('button', { name: t.accessibility.openMenu, exact: true }).click();
        const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
        await expect(drawer).toBeVisible();
        expect(
          await readFontSize('.mobile-nav-item'),
          `${viewport.name} ${defaultPx}px drawer nav item`,
        ).toBeCloseTo(16 * scale, 2);
        await page.keyboard.press('Escape');
        await expect(drawer).toBeHidden();
      }

      const homeOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(homeOverflow, `${viewport.name} ${defaultPx}px home horizontal overflow`).toBe(false);

      await page.goto(contactPath(site, locale));
      await dismissConsent(page, site);

      expect(
        await readFontSize('html'),
        `${viewport.name} ${defaultPx}px contact root`,
      ).toBeCloseTo(16 * scale, 2);
      expect(
        await readFontSize('.field label'),
        `${viewport.name} ${defaultPx}px form label`,
      ).toBeCloseTo(14 * scale, 2);
      expect(
        await readFontSize('input:not([type="checkbox"])'),
        `${viewport.name} ${defaultPx}px form input`,
      ).toBeCloseTo(14 * scale, 2);
      expect(
        await readFontSize('.field-counter'),
        `${viewport.name} ${defaultPx}px message counter`,
      ).toBeCloseTo(12 * scale, 2);
      expect(
        await readFontSize('[data-inquiry-form] button[type="submit"]'),
        `${viewport.name} ${defaultPx}px submit button`,
      ).toBeCloseTo(14 * scale, 2);

      const contactLayout = await page.evaluate(() => {
        const els = [
          ...document.querySelectorAll(
            '.field label, .field input, .field textarea, [data-inquiry-form] button[type="submit"]',
          ),
        ];
        const rects = els.map((el) => el.getBoundingClientRect());
        let overlaps = 0;
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i];
            const b = rects[j];
            if (a.width === 0 || b.width === 0) continue;
            if (
              a.left < b.right - 1 &&
              a.right > b.left + 1 &&
              a.top < b.bottom - 1 &&
              a.bottom > b.top + 1
            )
              overlaps++;
          }
        }
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          overlaps,
        };
      });
      expect(
        contactLayout.overflowX,
        `${viewport.name} ${defaultPx}px contact horizontal overflow`,
      ).toBe(false);
      expect(contactLayout.overlaps, `${viewport.name} ${defaultPx}px form overlaps`).toBe(0);
    }
  }

  // At 200% browser default font size (32px), 52.5em equals 1680px so 840px-1280px viewports
  // keep the mobile drawer active with zero overflow, overlap, or logo clipping (WCAG 1.4.4).
  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
  for (const width of [840, 900, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(site.pathFor(locale, 'home'));
    await dismissConsent(page, site);

    const metrics = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('[data-site-header]')!;
      const left = header.querySelector<HTMLElement>('.header-left')!;
      const brand = header.querySelector<HTMLElement>('.brand');
      const img = header.querySelector<HTMLImageElement>('.brand img');
      const controls = [
        ...header.querySelectorAll<HTMLElement>(
          '.brand, .header-nav-item, .header-cta, [data-mobile-open]',
        ),
      ].filter((el) => el.checkVisibility());
      const rects = controls.map((el) => el.getBoundingClientRect());
      let overlaps = 0;
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (
            a.left < b.right - 1 &&
            a.right > b.left + 1 &&
            a.top < b.bottom - 1 &&
            a.bottom > b.top + 1
          )
            overlaps++;
        }
      }
      const leftRect = left.getBoundingClientRect();
      const imgRect = img?.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        overlaps,
        leftClipped: left.scrollWidth > left.clientWidth + 1,
        hasLogo: Boolean(brand && img),
        imgInsideLeft:
          !imgRect || (imgRect.left >= leftRect.left - 1 && imgRect.right <= leftRect.right + 1),
      };
    });

    expect(metrics.overflowX, `${width}x800 @32px horizontal overflow`).toBe(false);
    expect(metrics.overlaps, `${width}x800 @32px header overlaps`).toBe(0);
    expect(metrics.leftClipped, `${width}x800 @32px header-left clipped`).toBe(false);
    expect(metrics.imgInsideLeft, `${width}x800 @32px logo inside header-left`).toBe(true);

    await expect(page.locator('.header-nav')).toBeHidden();
    const opener = page.getByRole('button', { name: t.accessibility.openMenu, exact: true });
    await expect(opener).toBeVisible();
    await opener.click();
    const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(opener).toBeFocused();
  }
});

test('header reflows at 320x256 with unclipped logo, >= 24x24px targets, and zero overlap', async ({
  page,
  site,
}) => {
  await mockWidget(page);
  const locale = homeLocale(site);
  const t = site.messages(locale);
  await page.setViewportSize({ width: 320, height: 256 });
  await page.goto(site.pathFor(locale, 'home'));
  await dismissConsent(page, site);

  const metrics = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('[data-site-header]')!;
    const left = header.querySelector<HTMLElement>('.header-left')!;
    const brand = header.querySelector<HTMLElement>('.brand');
    const img = header.querySelector<HTMLImageElement>('.brand img');
    const cta = header.querySelector<HTMLElement>('.header-cta')!;
    const opener = header.querySelector<HTMLElement>('[data-mobile-open]')!;
    const controls = [brand, cta, opener].filter(
      (el): el is HTMLElement => el !== null && el.checkVisibility(),
    );
    const rects = controls.map((el) => el.getBoundingClientRect());
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        if (
          a.left < b.right - 1 &&
          a.right > b.left + 1 &&
          a.top < b.bottom - 1 &&
          a.bottom > b.top + 1
        )
          overlaps++;
      }
    }
    const leftRect = left.getBoundingClientRect();
    const imgRect = img?.getBoundingClientRect();
    const naturalRatio =
      img && img.naturalWidth > 0 && img.naturalHeight > 0
        ? img.naturalWidth / img.naturalHeight
        : null;
    const renderedRatio =
      imgRect && imgRect.width > 0 && imgRect.height > 0 ? imgRect.width / imgRect.height : null;
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      overlaps,
      leftClipped: left.scrollWidth > left.clientWidth + 1,
      hasBrand: Boolean(brand),
      brandBox: brand?.getBoundingClientRect() ?? null,
      imgInsideLeft:
        !imgRect || (imgRect.left >= leftRect.left - 1 && imgRect.right <= leftRect.right + 1),
      ratioDiff:
        naturalRatio !== null && renderedRatio !== null
          ? Math.abs(naturalRatio - renderedRatio)
          : 0,
      ctaBox: cta.getBoundingClientRect(),
      openerBox: opener.getBoundingClientRect(),
    };
  });

  expect(metrics.overflowX, '320x256 horizontal overflow').toBe(false);
  expect(metrics.overlaps, '320x256 header control overlaps').toBe(0);
  expect(metrics.leftClipped, '320x256 header-left clipped').toBe(false);
  expect(metrics.imgInsideLeft, '320x256 logo inside header-left').toBe(true);
  expect(metrics.ratioDiff, '320x256 logo aspect ratio preserved').toBeLessThan(0.15);
  expect(metrics.ctaBox.width, '320x256 CTA width >= 24px').toBeGreaterThanOrEqual(24);
  expect(metrics.ctaBox.height, '320x256 CTA height >= 24px').toBeGreaterThanOrEqual(24);
  expect(metrics.openerBox.width, '320x256 menu opener width >= 24px').toBeGreaterThanOrEqual(24);
  expect(metrics.openerBox.height, '320x256 menu opener height >= 24px').toBeGreaterThanOrEqual(24);
  if (site.site.brandAssets.logo?.status === 'ready') {
    expect(metrics.hasBrand, '320x256 configured logo renders .brand').toBe(true);
    expect(metrics.brandBox!.width, '320x256 .brand width >= 24px').toBeGreaterThanOrEqual(24);
    expect(metrics.brandBox!.height, '320x256 .brand height >= 24px').toBeGreaterThanOrEqual(24);
  } else {
    expect(metrics.hasBrand, '320x256 no-logo omits .brand').toBe(false);
  }

  const opener = page.getByRole('button', { name: t.accessibility.openMenu, exact: true });
  await opener.click();
  const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(opener).toBeFocused();
});

type BuiltHeaderFixtureOptions = {
  prefix: string;
  siteName?: string;
  singleLocale?: boolean;
  logo?: {
    filename: string;
    svg: string;
    width: number;
    height: number;
  };
  pages?: Array<Record<string, unknown>>;
  menus: Array<Record<string, unknown>>;
  extraContentPages?: ReadonlyArray<readonly [key: string, title: string]>;
  mutateMessages: (messages: { navigation: Record<string, unknown> }, locale: string) => void;
};

async function withBuiltHeaderFixture(
  options: BuiltHeaderFixtureOptions,
  run: (ctx: {
    fixtureSite: Awaited<ReturnType<typeof loadSite>>;
    homeUrl: string;
    locale: ReturnType<typeof homeLocale>;
  }) => Promise<void>,
) {
  const fixture = mkdtempSync(join(tmpdir(), `${options.prefix}-`));
  let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
  try {
    const { publicDir } = stageFixtureSite(fixture);
    const baseSite = await loadSite(fixture);
    const keptLocale = baseSite.defaultLocale;
    const keptLocaleMeta = baseSite.localeTable[keptLocale];
    const droppedLocales = options.singleLocale
      ? baseSite.locales.filter((locale) => locale !== keptLocale)
      : [];
    for (const droppedLocale of droppedLocales) {
      rmSync(join(fixture, 'src/content', droppedLocale), { recursive: true, force: true });
    }

    const identity = JSON.parse(readFileSync(join(fixture, 'src/site-data.json'), 'utf8'));
    const nextIdentity: Record<string, unknown> = {
      ...identity,
      ...(options.siteName ? { name: options.siteName } : {}),
    };
    if (options.singleLocale) {
      nextIdentity.readiness = {
        ...identity.readiness,
        legalReviewed: { [keptLocale]: false },
      };
    }
    if (options.logo) {
      writeOwnedFile(fixture, join(publicDir, 'brand', options.logo.filename), options.logo.svg);
      nextIdentity.brandAssets = {
        ...identity.brandAssets,
        logo: {
          status: 'ready',
          horizontal: `/brand/${options.logo.filename}`,
          width: options.logo.width,
          height: options.logo.height,
        },
      };
    }
    if (options.siteName || options.singleLocale || options.logo) {
      writeOwnedFile(
        fixture,
        join(fixture, 'src/site-data.json'),
        JSON.stringify(nextIdentity, null, 2),
      );
    }

    const routesPath = join(fixture, 'src/site-routes.ts');
    let routesSource = readFileSync(routesPath, 'utf8');
    if (options.singleLocale) {
      routesSource = replaceExportedObjectInitializer(
        routesPath,
        routesSource,
        'localeTable',
        JSON.stringify({ [keptLocale]: keptLocaleMeta }, null, 2),
      );
    }
    if (options.pages) {
      routesSource = replaceExportedArrayInitializer(
        routesPath,
        routesSource,
        'pages',
        JSON.stringify(options.pages, null, 2),
      );
    }
    routesSource = replaceExportedArrayInitializer(
      routesPath,
      routesSource,
      'navMenus',
      JSON.stringify(options.menus, null, 2),
    );
    writeOwnedFile(fixture, routesPath, routesSource);
    for (const droppedLocale of droppedLocales) {
      rewriteRemovedLocaleImports(join(fixture, 'src/site.ts'), droppedLocale, keptLocale);
    }

    const retainedLocales = options.singleLocale ? [keptLocale] : baseSite.locales;
    if (options.extraContentPages) {
      for (const locale of retainedLocales) {
        for (const [key, title] of options.extraContentPages) {
          writeOwnedFile(
            fixture,
            join(fixture, `src/content/${locale}/${key}.ts`),
            `export default ${JSON.stringify(
              {
                metadata: {
                  title,
                  description: `${title} synthetic fixture page.`,
                  updatedAt: '2026-10-01',
                  seo: { title, description: `${title} synthetic fixture page.` },
                },
                content: `## ${title}\n\nSynthetic test page content.`,
              },
              null,
              2,
            )};\n`,
          );
        }
      }
    }

    for (const locale of retainedLocales) {
      const msgPath = join(fixture, `src/content/${locale}/messages.json`);
      const messages = JSON.parse(readFileSync(msgPath, 'utf8'));
      options.mutateMessages(messages, locale);
      writeOwnedFile(fixture, msgPath, JSON.stringify(messages, null, 2));
    }

    const build = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
      {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          PUBLIC_APP_ENV: 'experiment',
          PUBLIC_SITE_URL: 'https://example.invalid',
          ...testOfflineEnv,
        },
        ...testBuildSpawnOptions,
      },
    );
    expect(build.error).toBeUndefined();
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

    harness = await startHarness({ root: fixture });
    const fixtureSite = await loadSite(fixture);
    const locale = homeLocale(fixtureSite);
    const homeUrl = new URL(fixtureSite.pathFor(locale, 'home'), harness.url).toString();
    await run({ fixtureSite, homeUrl, locale });
  } finally {
    if (harness) await harness.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}

function inspectBuiltHeader(targetPage: Page) {
  return targetPage.evaluate(() => {
    window.scrollTo(0, 0);
    const header = document.querySelector<HTMLElement>('[data-site-header]')!;
    const main = document.querySelector<HTMLElement>('main')!;
    const left = header.querySelector<HTMLElement>('.header-left')!;
    const brand = header.querySelector<HTMLAnchorElement>('.brand')!;
    const img = header.querySelector<HTMLImageElement>('.brand img')!;
    const controls = [
      ...header.querySelectorAll<HTMLElement>(
        '.brand, .header-nav-item, .header-cta, [data-mobile-open], [data-mobile-fallback] > summary',
      ),
    ].filter((el) => el.checkVisibility());
    const rects = controls.map((el) => el.getBoundingClientRect());
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        if (
          a.left < b.right - 1 &&
          a.right > b.left + 1 &&
          a.top < b.bottom - 1 &&
          a.bottom > b.top + 1
        )
          overlaps++;
      }
    }
    const headerRect = header.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    const leftRect = left.getBoundingClientRect();
    const brandRect = brand.getBoundingClientRect();
    const imgRect = img.getBoundingClientRect();
    const naturalRatio = img.naturalWidth / img.naturalHeight;
    const renderedRatio = imgRect.width / imgRect.height;
    const minTarget = Math.min(...rects.map((r) => Math.min(r.width, r.height)));
    const inset = 2;
    const controlHitChecks = controls.map((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const name = el.classList.contains('brand')
        ? 'brand'
        : el.textContent?.trim() || el.tagName.toLowerCase();
      const points = [
        { pt: 'center', x: r.left + r.width / 2, y: r.top + r.height / 2 },
        { pt: 'left', x: r.left + inset, y: r.top + r.height / 2 },
        { pt: 'right', x: r.right - inset, y: r.top + r.height / 2 },
        { pt: 'top', x: r.left + r.width / 2, y: r.top + inset },
        { pt: 'bottom', x: r.left + r.width / 2, y: r.bottom - inset },
      ].map(({ pt, x, y }) => {
        const topEl = document.elementFromPoint(x, y);
        const stack = document.elementsFromPoint(x, y);
        return {
          pt,
          topHitsSelf: Boolean(topEl && el.contains(topEl)),
          stackHitsSelfFirst: Boolean(stack[0] && el.contains(stack[0])),
          topTag: topEl
            ? `${topEl.tagName.toLowerCase()}:${topEl.textContent?.trim() ?? ''}`
            : 'none',
        };
      });
      return {
        name,
        width: r.width,
        height: r.height,
        truncated:
          style.textOverflow === 'ellipsis' ||
          style.overflowX === 'hidden' ||
          el.scrollWidth > el.clientWidth + 1,
        inViewport: r.left >= -1 && r.right <= window.innerWidth + 1,
        points,
      };
    });
    const mobileVisible =
      header.querySelector<HTMLElement>('[data-mobile-open]')?.checkVisibility() ||
      header.querySelector<HTMLElement>('[data-mobile-fallback] > summary')?.checkVisibility() ||
      false;
    return {
      rootFontSize: getComputedStyle(document.documentElement).fontSize,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      overlaps,
      leftClipped: left.scrollWidth > left.clientWidth,
      brandWidth: brandRect.width,
      brandHeight: brandRect.height,
      brandInsideLeft:
        brandRect.left >= leftRect.left - 1 &&
        brandRect.right <= leftRect.right + 1 &&
        brandRect.width >= 24 &&
        brandRect.height >= 24,
      imgInsideLeft:
        imgRect.left >= leftRect.left - 1 &&
        imgRect.right <= leftRect.right + 1 &&
        imgRect.width > 0 &&
        imgRect.height > 0,
      ratioDiff: Math.abs(naturalRatio - renderedRatio),
      minTarget,
      visibleNavCount: [...header.querySelectorAll<HTMLElement>('.header-nav-item')].filter((el) =>
        el.checkVisibility(),
      ).length,
      mainBelowHeader: mainRect.top >= headerRect.bottom - 1,
      headerHeight: headerRect.height,
      scrollPaddingTop: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop),
      controlHitChecks,
      desktopMatches: matchMedia('(min-width: 52.5em)').matches,
      navVisible: header.querySelector<HTMLElement>('.header-nav')!.checkVisibility(),
      mobileVisible,
    };
  });
}

function assertBuiltHeaderMetrics(
  label: string,
  m: Awaited<ReturnType<typeof inspectBuiltHeader>>,
  opts: {
    fontSize: number;
    expectDesktop: boolean;
    checkMatchMedia?: boolean;
    checkAllControls?: boolean;
    checkTruncation?: boolean;
    checkMainBelowHeader?: boolean;
    checkScrollPadding?: boolean;
    expectedDesktopNavCount?: number;
  },
) {
  expect(m.rootFontSize, `${label} computed root fontSize`).toBe(`${opts.fontSize}px`);
  expect(m.overflowX, `${label} horizontal overflow`).toBe(false);
  expect(m.overlaps, `${label} header overlaps`).toBe(0);
  expect(m.leftClipped, `${label} header-left clipped`).toBe(false);
  expect(m.brandInsideLeft, `${label} .brand >= 24x24 inside header-left`).toBe(true);
  expect(m.imgInsideLeft, `${label} logo inside header-left`).toBe(true);
  expect(m.ratioDiff, `${label} logo aspect ratio`).toBeLessThan(0.2);
  expect(m.minTarget, `${label} visible targets >= 24px`).toBeGreaterThanOrEqual(24);
  if (opts.checkMatchMedia !== false) {
    expect(m.desktopMatches, `${label} matchMedia parity`).toBe(opts.expectDesktop);
  }
  expect(m.navVisible, `${label} desktop nav visibility`).toBe(opts.expectDesktop);
  expect(m.mobileVisible, `${label} mobile opener visibility`).toBe(!opts.expectDesktop);
  if (opts.checkMainBelowHeader) {
    expect(m.mainBelowHeader, `${label} main content below header`).toBe(true);
  }
  if (opts.checkScrollPadding) {
    expect(m.scrollPaddingTop, `${label} scroll-padding-top clears header`).toBeGreaterThanOrEqual(
      m.headerHeight,
    );
  }
  if (opts.expectDesktop && opts.expectedDesktopNavCount !== undefined) {
    expect(m.visibleNavCount, `${label} desktop nav count`).toBe(opts.expectedDesktopNavCount);
  }
  const controlsToCheck = opts.checkAllControls
    ? m.controlHitChecks
    : m.controlHitChecks.filter((ctrl) => ctrl.name === 'brand');
  for (const ctrl of controlsToCheck) {
    expect(ctrl.inViewport, `${label} ${ctrl.name} within viewport`).toBe(true);
    if (opts.checkTruncation) {
      expect(ctrl.truncated, `${label} ${ctrl.name} text not truncated`).toBe(false);
    }
    for (const pt of ctrl.points) {
      expect(
        pt.topHitsSelf,
        `${label} ${ctrl.name} elementFromPoint(${pt.pt}) hit ${pt.topTag}`,
      ).toBe(true);
      expect(
        pt.stackHitsSelfFirst,
        `${label} ${ctrl.name} elementsFromPoint(${pt.pt}) hit ${pt.topTag}`,
      ).toBe(true);
    }
  }
}

test('wide logo and long translated labels scale cleanly across 16px/24px/32px breakpoints with JS on and off', async ({
  page,
  context,
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'derived', 'isolated wide-logo header fixture runs once');
  test.setTimeout(120_000);

  const cdp = await context.newCDPSession(page);
  const menuKey = 'fixture-solutions';
  const externalLinks = Array.from({ length: 12 }, (_, index) => ({
    key: `doc-${index + 1}`,
    href: `https://docs.valveworks.example.invalid/spec-${index + 1}`,
    external: true as const,
  }));
  const linkLabels = Object.fromEntries(
    externalLinks.map((link, index) => [link.key, `Ficha Técnica ${index + 1}`]),
  );

  await withBuiltHeaderFixture(
    {
      prefix: 'astro-header-resize-fixture',
      siteName: 'Continental Valve Works',
      logo: {
        filename: 'wide-logo.svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="32" viewBox="0 0 240 32"><rect width="240" height="32" rx="4" fill="#123"/><text x="12" y="21" fill="#fff" font-family="sans-serif" font-size="14">Continental Valve Works</text></svg>\n',
        width: 240,
        height: 32,
      },
      menus: [
        {
          key: menuKey,
          groups: [
            {
              key: 'overview',
              links: [...externalLinks, { page: 'privacy' }, { page: 'terms' }],
            },
          ],
        },
      ],
      mutateMessages(messages) {
        messages.navigation.contactSales = 'Solicitar una cotización técnica';
        const existingMenus =
          messages.navigation.menus && typeof messages.navigation.menus === 'object'
            ? messages.navigation.menus
            : {};
        messages.navigation.menus = {
          ...existingMenus,
          [menuKey]: {
            label: 'Soluciones Industriales',
            groups: { overview: 'Documentación Técnica' },
            links: linkLabels,
          },
        };
      },
    },
    async ({ fixtureSite, homeUrl, locale }) => {
      const t = fixtureSite.messages(locale);
      const menu = fixtureSite.navMenus.find((m) => m.key === menuKey)!;
      const menuLabel = fixtureSite.menuLabels(locale, menu).label;

      const breakpointScenarios = [
        { fontSize: 16, width: 320, height: 256, expectDesktop: false },
        { fontSize: 16, width: 839, height: 800, expectDesktop: false },
        { fontSize: 16, width: 840, height: 800, expectDesktop: true },
        { fontSize: 16, width: 841, height: 800, expectDesktop: true },
        { fontSize: 16, width: 1280, height: 800, expectDesktop: true },
        { fontSize: 24, width: 1259, height: 800, expectDesktop: false },
        { fontSize: 24, width: 1260, height: 800, expectDesktop: true },
        { fontSize: 24, width: 1261, height: 800, expectDesktop: true },
        { fontSize: 32, width: 1280, height: 800, expectDesktop: false },
        { fontSize: 32, width: 1679, height: 800, expectDesktop: false },
        { fontSize: 32, width: 1680, height: 800, expectDesktop: true },
        { fontSize: 32, width: 1681, height: 800, expectDesktop: true },
        { fontSize: 32, width: 1920, height: 800, expectDesktop: true },
      ];

      for (const scenario of breakpointScenarios) {
        const label = `JS-on ${scenario.width}x${scenario.height} @${scenario.fontSize}px`;
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: scenario.fontSize } });
        await page.setViewportSize({ width: scenario.width, height: scenario.height });
        await page.goto(homeUrl);
        await dismissConsent(page, fixtureSite);

        const m = await inspectBuiltHeader(page);
        assertBuiltHeaderMetrics(label, m, {
          fontSize: scenario.fontSize,
          expectDesktop: scenario.expectDesktop,
        });

        // Real physical click on .brand without force: true (must not be intercepted by adjacent links).
        await page.locator('.site-header .brand').click({ timeout: 5_000 });
        await expect(page).toHaveURL(homeUrl);
      }

      // Verify the same breakpoint boundaries with JavaScript disabled.
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const noJsPage = await noJsContext.newPage();
        const noJsCdp = await noJsContext.newCDPSession(noJsPage);
        for (const scenario of breakpointScenarios.filter(
          (s) =>
            !(
              s.width === 320 ||
              (s.fontSize === 16 && s.width === 1280) ||
              (s.fontSize === 32 && s.width === 1280)
            ),
        )) {
          const label = `JS-off ${scenario.width}x${scenario.height} @${scenario.fontSize}px`;
          await noJsCdp.send('Page.setFontSizes', { fontSizes: { standard: scenario.fontSize } });
          await noJsPage.setViewportSize({ width: scenario.width, height: scenario.height });
          await noJsPage.goto(homeUrl);

          const m = await inspectBuiltHeader(noJsPage);
          assertBuiltHeaderMetrics(label, m, {
            fontSize: scenario.fontSize,
            expectDesktop: scenario.expectDesktop,
            checkMatchMedia: false,
          });

          await noJsPage.locator('.site-header .brand').click({ timeout: 5_000 });
          await expect(noJsPage).toHaveURL(homeUrl);
        }
      } finally {
        await noJsContext.close();
      }

      // Breakpoint transition parity: open desktop submenu -> resize below 52.5em -> closes and moves focus to mobile opener.
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(homeUrl);
      await dismissConsent(page, fixtureSite);

      const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
      const submenuTrigger = page.locator(`[data-nav-trigger="${menuKey}"]`);
      await expect(nav.getByRole('button', { name: menuLabel, exact: true })).toBeVisible();
      const submenuPanel = page.locator(`#${await submenuTrigger.getAttribute('aria-controls')}`);
      const mobileOpener = page.getByRole('button', {
        name: t.accessibility.openMenu,
        exact: true,
      });

      const waitForBreakpointSync = () =>
        page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );

      await submenuTrigger.focus();
      await page.keyboard.press('ArrowDown');
      await expect(submenuPanel).toBeVisible();
      await expect(submenuTrigger).toHaveAttribute('aria-expanded', 'true');

      await page.setViewportSize({ width: 800, height: 800 });
      await expect(submenuPanel).toBeHidden();
      await expect(submenuTrigger).toHaveAttribute('aria-expanded', 'false');
      await expect(mobileOpener).toBeVisible();
      await expect(mobileOpener).toBeFocused();

      // Resizing back to desktop keeps the submenu closed.
      await page.setViewportSize({ width: 1280, height: 800 });
      await waitForBreakpointSync();
      await expect(submenuPanel).toBeHidden();
      await expect(submenuTrigger).toHaveAttribute('aria-expanded', 'false');

      // Font-size increase to 200% (32px) at 1280x800 crosses 52.5em and closes an open desktop submenu.
      await submenuTrigger.focus();
      await page.keyboard.press('ArrowDown');
      await expect(submenuPanel).toBeVisible();
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
      await expect(submenuPanel).toBeHidden();
      await expect(submenuTrigger).toHaveAttribute('aria-expanded', 'false');
      await expect(mobileOpener).toBeVisible();
      await expect(mobileOpener).toBeFocused();

      // At 32px desktop (1680x800), keyboard submenu open/Escape and 1680 -> 1679 transition work cleanly.
      await page.setViewportSize({ width: 1680, height: 800 });
      await waitForBreakpointSync();
      await expect(submenuTrigger).toBeVisible();
      await submenuTrigger.focus();
      await page.keyboard.press('ArrowDown');
      await expect(submenuPanel).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(submenuPanel).toBeHidden();
      await expect(submenuTrigger).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(submenuPanel).toBeVisible();
      await page.setViewportSize({ width: 1679, height: 800 });
      await expect(submenuPanel).toBeHidden();
      await expect(submenuTrigger).toHaveAttribute('aria-expanded', 'false');
      await expect(mobileOpener).toBeVisible();
      await expect(mobileOpener).toBeFocused();

      // Restore 16px for language menu & mobile drawer transitions.
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
      await page.setViewportSize({ width: 1280, height: 800 });
      await waitForBreakpointSync();

      if (fixtureSite.locales.length > 1) {
        const langMenu = page.locator('[data-language-menu]');
        const langSummary = langMenu.locator('summary');
        await langSummary.focus();
        await page.keyboard.press('ArrowDown');
        await expect(langMenu).toHaveAttribute('open', '');

        await page.setViewportSize({ width: 800, height: 800 });
        await expect(langMenu).not.toHaveAttribute('open', '');
        await expect(mobileOpener).toBeVisible();
        await expect(mobileOpener).toBeFocused();

        // Resizing back to desktop keeps the language menu closed.
        await page.setViewportSize({ width: 1280, height: 800 });
        await waitForBreakpointSync();
        await expect(langMenu).not.toHaveAttribute('open', '');
      }

      // Open mobile drawer -> resize above 52.5em -> closes drawer and returns focus to desktop header.
      await page.setViewportSize({ width: 800, height: 800 });
      await waitForBreakpointSync();
      await mobileOpener.focus();
      await page.keyboard.press('Enter');
      const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
      await expect(drawer).toBeVisible();
      await expect(mobileOpener).toHaveAttribute('aria-expanded', 'true');

      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(drawer).toBeHidden();
      await expect(page.locator('[data-mobile-open]')).toHaveAttribute('aria-expanded', 'false');
      const focusedInDesktopHeader = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        return Boolean(active && active.closest('[data-site-header]') && active.checkVisibility());
      });
      expect(focusedInDesktopHeader, 'focus returns to visible desktop header control').toBe(true);
    },
  );
});

test('short 48x32 logo with long translated menu and CTA fits cleanly at 839/840/1280 @ 16px with JS on and off', async ({
  page,
  context,
  browser,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'derived',
    'isolated short-logo long-menu header fixture runs once',
  );
  test.setTimeout(120_000);

  const cdp = await context.newCDPSession(page);
  const menuKey = 'fixture-industrial-systems';
  const externalLinks = Array.from({ length: 12 }, (_, index) => ({
    key: `spec-${index + 1}`,
    href: `https://docs.valveworks.example.invalid/system-${index + 1}`,
    external: true as const,
  }));
  const linkLabels = Object.fromEntries(
    externalLinks.map((link, index) => [link.key, `Especificación Técnica ${index + 1}`]),
  );

  await withBuiltHeaderFixture(
    {
      prefix: 'astro-short-logo-long-menu-fixture',
      siteName: 'Continental Valve Works',
      logo: {
        filename: 'short-logo.svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="32" viewBox="0 0 48 32"><rect width="48" height="32" rx="4" fill="#123"/><text x="8" y="21" fill="#fff" font-family="sans-serif" font-size="14">CVW</text></svg>\n',
        width: 48,
        height: 32,
      },
      pages: [
        { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
        { key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: true },
        { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },
        { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },
      ],
      menus: [
        {
          key: menuKey,
          groups: [
            {
              key: 'overview',
              links: [...externalLinks, { page: 'privacy' }, { page: 'terms' }],
            },
          ],
        },
      ],
      mutateMessages(messages) {
        messages.navigation.home = 'Inicio';
        messages.navigation.contactSales = 'Solicitar una cotización técnica';
        const existingMenus =
          messages.navigation.menus && typeof messages.navigation.menus === 'object'
            ? messages.navigation.menus
            : {};
        messages.navigation.menus = {
          ...existingMenus,
          [menuKey]: {
            label: 'Equipos y sistemas para instalaciones industriales',
            groups: { overview: 'Documentación Técnica' },
            links: linkLabels,
          },
        };
      },
    },
    async ({ fixtureSite, homeUrl }) => {
      const inspectOpenPanel = (targetPage: Page) =>
        targetPage.evaluate((key) => {
          const header = document.querySelector<HTMLElement>('[data-site-header]')!;
          const panel = document.getElementById(`header-nav-panel-${key}`)!;
          const firstLink = panel.querySelector<HTMLAnchorElement>('a')!;
          const headerRect = header.getBoundingClientRect();
          const panelRect = panel.getBoundingClientRect();
          const linkRect = firstLink.getBoundingClientRect();
          const topEl = document.elementFromPoint(
            linkRect.left + linkRect.width / 2,
            linkRect.top + linkRect.height / 2,
          );
          return {
            visible: panel.checkVisibility(),
            panelBelowHeader: panelRect.top >= headerRect.bottom - 1,
            panelInViewport: panelRect.bottom <= window.innerHeight + 1,
            firstLinkHit: Boolean(topEl && firstLink.contains(topEl)),
          };
        }, menuKey);

      const scenarios = [
        { width: 839, height: 800, expectDesktop: false, expectSingleRow: true },
        { width: 840, height: 800, expectDesktop: true, expectSingleRow: false },
        { width: 1280, height: 800, expectDesktop: true, expectSingleRow: true },
      ];
      const homeUrlPattern = new RegExp(`^${homeUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?$`);

      for (const scenario of scenarios) {
        const label = `JS-on short-logo ${scenario.width}x${scenario.height} @16px`;
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
        await page.setViewportSize({ width: scenario.width, height: scenario.height });
        await page.goto(homeUrl);
        await dismissConsent(page, fixtureSite);

        const m = await inspectBuiltHeader(page);
        assertBuiltHeaderMetrics(label, m, {
          fontSize: 16,
          expectDesktop: scenario.expectDesktop,
          checkAllControls: true,
          checkTruncation: true,
          checkMainBelowHeader: true,
          checkScrollPadding: true,
        });
        if (scenario.expectSingleRow) {
          expect(m.headerHeight, `${label} preserves single-row 4rem header`).toBeLessThanOrEqual(
            66,
          );
        }

        // Real click on .brand without force: true.
        await page.locator('.site-header .brand').click({ timeout: 5_000 });
        await expect(page).toHaveURL(homeUrlPattern);

        if (scenario.expectDesktop) {
          // Real click on long submenu trigger -> panel opens cleanly below header without obscuring it.
          const trigger = page.locator(`[data-nav-trigger="${menuKey}"]`);
          await trigger.click({ timeout: 5_000 });
          await expect(trigger).toHaveAttribute('aria-expanded', 'true');
          const panelMetrics = await inspectOpenPanel(page);
          expect(panelMetrics.visible, `${label} submenu panel visible`).toBe(true);
          expect(panelMetrics.panelBelowHeader, `${label} submenu panel below header`).toBe(true);
          expect(panelMetrics.panelInViewport, `${label} submenu panel fits viewport`).toBe(true);
          expect(panelMetrics.firstLinkHit, `${label} submenu first link not obscured`).toBe(true);
          await page.keyboard.press('Escape');
          await expect(trigger).toHaveAttribute('aria-expanded', 'false');
        }
      }

      // JS-off verification at 839/840/1280 @ 16px, including no-JS focus-within submenu panel.
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const noJsPage = await noJsContext.newPage();
        const noJsCdp = await noJsContext.newCDPSession(noJsPage);
        for (const scenario of scenarios) {
          const label = `JS-off short-logo ${scenario.width}x${scenario.height} @16px`;
          await noJsCdp.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
          await noJsPage.setViewportSize({ width: scenario.width, height: scenario.height });
          await noJsPage.goto(homeUrl);

          const m = await inspectBuiltHeader(noJsPage);
          assertBuiltHeaderMetrics(label, m, {
            fontSize: 16,
            expectDesktop: scenario.expectDesktop,
            checkAllControls: true,
            checkTruncation: true,
            checkMainBelowHeader: true,
          });
          if (scenario.expectSingleRow) {
            expect(m.headerHeight, `${label} preserves single-row 4rem header`).toBeLessThanOrEqual(
              66,
            );
          }

          await noJsPage.locator('.site-header .brand').click({ timeout: 5_000 });
          await expect(noJsPage).toHaveURL(homeUrlPattern);

          if (scenario.expectDesktop) {
            // Focus the trigger to open the CSS :focus-within no-JS submenu panel.
            const trigger = noJsPage.locator(`[data-nav-trigger="${menuKey}"]`);
            await trigger.focus();
            const panelMetrics = await inspectOpenPanel(noJsPage);
            expect(panelMetrics.visible, `${label} no-JS submenu panel visible`).toBe(true);
            expect(panelMetrics.panelBelowHeader, `${label} no-JS submenu panel below header`).toBe(
              true,
            );
            expect(
              panelMetrics.firstLinkHit,
              `${label} no-JS submenu first link not obscured`,
            ).toBe(true);
          }
        }
      } finally {
        await noJsContext.close();
      }
    },
  );
});

test('single-locale 4 long nav items, CTA, and logo fit cleanly at 1680/1920 @ 32px and 840/1280 @ 16px with JS on and off', async ({
  page,
  context,
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'derived', 'isolated long-nav header fixture runs once');
  test.setTimeout(120_000);

  const cdp = await context.newCDPSession(page);
  const solutionsKey = 'fixture-solutions';
  const casesKey = 'fixture-cases';
  const menuKey = 'fixture-specs';

  await withBuiltHeaderFixture(
    {
      prefix: 'astro-long-nav-header-fixture',
      siteName: 'Apex Fenestration',
      singleLocale: true,
      logo: {
        filename: 'long-nav-logo.svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="160" height="40" rx="6" fill="#123"/><text x="12" y="26" fill="#fff" font-family="sans-serif" font-size="16">Apex Fenestration</text></svg>\n',
        width: 160,
        height: 40,
      },
      pages: [
        { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
        {
          key: solutionsKey,
          path: `/${solutionsKey}`,
          kind: 'content',
          nav: 'main',
          sitemap: true,
        },
        {
          key: casesKey,
          path: `/${casesKey}`,
          kind: 'content',
          nav: 'main',
          sitemap: true,
        },
        { key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: true },
        { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },
        { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },
      ],
      menus: [
        {
          key: menuKey,
          groups: [
            {
              key: 'specs',
              links: [
                { page: 'privacy' },
                { page: 'terms' },
                {
                  key: 'spec-sheet',
                  href: 'https://docs.apex-fenestration.example.invalid/specs',
                  external: true as const,
                },
              ],
            },
          ],
        },
      ],
      extraContentPages: [
        [solutionsKey, '工程门窗解决方案'],
        [casesKey, '全球工程案例展示'],
      ],
      mutateMessages(messages) {
        messages.navigation.home = '首页';
        messages.navigation.contactSales = '获取定制工程报价';
        messages.navigation.menus = {
          [menuKey]: {
            label: '产品规格技术资料',
            groups: { specs: '技术文档' },
            links: { 'spec-sheet': '产品技术手册' },
          },
        };
      },
    },
    async ({ fixtureSite, homeUrl, locale }) => {
      const t = fixtureSite.messages(locale);
      const scenarios = [
        { fontSize: 16, width: 840, height: 800, expectDesktop: true },
        { fontSize: 16, width: 1280, height: 800, expectDesktop: true },
        { fontSize: 32, width: 1679, height: 800, expectDesktop: false },
        { fontSize: 32, width: 1680, height: 800, expectDesktop: true },
        { fontSize: 32, width: 1920, height: 800, expectDesktop: true },
      ];
      const contactUrl = new URL(fixtureSite.pathFor(locale, 'contact'), homeUrl).toString();

      for (const scenario of scenarios) {
        const label = `JS-on ${scenario.width}x${scenario.height} @${scenario.fontSize}px`;
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: scenario.fontSize } });
        await page.setViewportSize({ width: scenario.width, height: scenario.height });
        await page.goto(homeUrl);
        await dismissConsent(page, fixtureSite);

        const m = await inspectBuiltHeader(page);
        assertBuiltHeaderMetrics(label, m, {
          fontSize: scenario.fontSize,
          expectDesktop: scenario.expectDesktop,
          checkAllControls: true,
          expectedDesktopNavCount: 4,
        });

        // Real Playwright clicks without force: true on brand, submenu trigger, and CTA.
        await page.locator('.site-header .brand').click({ timeout: 5_000 });
        await expect(page).toHaveURL(homeUrl);
        if (scenario.expectDesktop) {
          const trigger = page.locator(`[data-nav-trigger="${menuKey}"]`);
          const panel = page.locator(`#${await trigger.getAttribute('aria-controls')}`);
          await trigger.click({ timeout: 5_000 });
          await expect(panel).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(panel).toBeHidden();
          await expect(trigger).toBeFocused();
        }
        await page.locator('.site-header .header-cta').click({ timeout: 5_000 });
        await expect(page).toHaveURL(contactUrl);
      }

      // Keyboard reachability across header controls & 1680 -> 1679 @ 32px transition parity.
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
      await page.setViewportSize({ width: 1680, height: 800 });
      await page.goto(homeUrl);
      await dismissConsent(page, fixtureSite);
      await page.locator('.site-header .brand').focus();
      const tabbedLabels: string[] = [];
      for (let step = 0; step < 5; step++) {
        await page.keyboard.press('Tab');
        tabbedLabels.push(
          await page.evaluate(() => document.activeElement?.textContent?.trim() ?? ''),
        );
      }
      expect(
        tabbedLabels,
        'keyboard Tab reaches all 4 nav items and CTA at 1680x800 @ 32px',
      ).toEqual([
        '首页',
        '工程门窗解决方案',
        '全球工程案例展示',
        '产品规格技术资料',
        '获取定制工程报价',
      ]);
      const trigger = page.locator(`[data-nav-trigger="${menuKey}"]`);
      const panel = page.locator(`#${await trigger.getAttribute('aria-controls')}`);
      const mobileOpener = page.getByRole('button', {
        name: t.accessibility.openMenu,
        exact: true,
      });
      await trigger.focus();
      await page.keyboard.press('ArrowDown');
      await expect(panel).toBeVisible();
      await page.setViewportSize({ width: 1679, height: 800 });
      await expect(panel).toBeHidden();
      await expect(mobileOpener).toBeVisible();
      await expect(mobileOpener).toBeFocused();

      // Verify JS-off parity and real hit targets across 16px & 32px desktop re-entry.
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const noJsPage = await noJsContext.newPage();
        const noJsCdp = await noJsContext.newCDPSession(noJsPage);
        for (const scenario of scenarios) {
          const label = `JS-off ${scenario.width}x${scenario.height} @${scenario.fontSize}px`;
          await noJsCdp.send('Page.setFontSizes', { fontSizes: { standard: scenario.fontSize } });
          await noJsPage.setViewportSize({ width: scenario.width, height: scenario.height });
          await noJsPage.goto(homeUrl);

          const m = await inspectBuiltHeader(noJsPage);
          assertBuiltHeaderMetrics(label, m, {
            fontSize: scenario.fontSize,
            expectDesktop: scenario.expectDesktop,
            checkAllControls: true,
            expectedDesktopNavCount: 4,
          });

          await noJsPage.locator('.site-header .brand').click({ timeout: 5_000 });
          await expect(noJsPage).toHaveURL(homeUrl);
          await noJsPage.locator('.site-header .header-cta').click({ timeout: 5_000 });
          await expect(noJsPage).toHaveURL(contactUrl);
        }
      } finally {
        await noJsContext.close();
      }
    },
  );
});

test('multiline wrapped header long submenu stays scrollable and clickable to its last item at 840x530 with JS off and JS on', async ({
  page,
  context,
  browser,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'derived',
    'isolated multiline wrapped header long-submenu fixture runs once',
  );
  test.setTimeout(120_000);

  const longMenuKey = 'fixture-product-catalog';
  const externalLinks = Array.from({ length: 15 }, (_, index) => ({
    key: `series-${index + 1}`,
    href: `https://catalog.example.invalid/series-${index + 1}`,
    external: true as const,
  }));
  const siblingCategories = [
    { key: 'fixture-cat-2', label: 'Industrial Control Valve Systems' },
    { key: 'fixture-cat-3', label: 'Process Flow Metering Equipment' },
    { key: 'fixture-cat-4', label: 'High-Pressure Regulator Units' },
    { key: 'fixture-cat-5', label: 'Thermal Sensor Array Modules' },
    { key: 'fixture-cat-6', label: 'Plant Safety Relief Assemblies' },
    { key: 'fixture-cat-7', label: 'Electric Actuator Drive Series' },
    { key: 'fixture-cat-8', label: 'Global Field Service Programs' },
  ];
  const linkLabels = Object.fromEntries(
    externalLinks.map((link, index) => [link.key, `Product Line ${index + 1}`]),
  );

  await withBuiltHeaderFixture(
    {
      prefix: 'astro-multiline-long-submenu-fixture',
      pages: [
        { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
        { key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: true },
        { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },
        { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },
      ],
      menus: [
        {
          key: longMenuKey,
          groups: [
            {
              key: 'catalog',
              links: [...externalLinks, { page: 'terms' }],
            },
          ],
        },
        ...siblingCategories.map((cat) => ({
          key: cat.key,
          groups: [{ key: 'overview', links: [{ page: 'privacy' }] }],
        })),
      ],
      mutateMessages(messages) {
        messages.navigation.home = 'Home';
        const existingMenus =
          messages.navigation.menus && typeof messages.navigation.menus === 'object'
            ? messages.navigation.menus
            : {};
        const addedMenus: Record<string, unknown> = {
          [longMenuKey]: {
            label: 'Industrial Product Systems',
            groups: { catalog: 'System Catalog' },
            links: linkLabels,
          },
        };
        for (const cat of siblingCategories) {
          addedMenus[cat.key] = {
            label: cat.label,
            groups: { overview: cat.label },
          };
        }
        messages.navigation.menus = { ...existingMenus, ...addedMenus };
      },
    },
    async ({ fixtureSite, homeUrl, locale }) => {
      const termsUrl = new URL(fixtureSite.pathFor(locale, 'terms'), homeUrl).toString();
      const termsUrlPattern = new RegExp(`^${termsUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?$`);
      const checkLastLinkHit = (targetPage: Page) =>
        targetPage.evaluate((key) => {
          const panel = document.getElementById(`header-nav-panel-${key}`)!;
          const links = [...panel.querySelectorAll<HTMLAnchorElement>('.nav-sub-link')];
          const last = links.at(-1)!;
          const rect = last.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const inViewport =
            rect.width > 0 &&
            rect.height > 0 &&
            rect.top >= 0 &&
            rect.bottom <= window.innerHeight &&
            rect.left >= 0 &&
            rect.right <= window.innerWidth;
          const topEl = inViewport ? document.elementFromPoint(cx, cy) : null;
          const stackFirst = inViewport ? document.elementsFromPoint(cx, cy)[0] : null;
          return {
            inViewport,
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
            viewportHeight: window.innerHeight,
            topHitsSelf: Boolean(topEl && (topEl === last || last.contains(topEl))),
            stackHitsSelfFirst: Boolean(
              stackFirst && (stackFirst === last || last.contains(stackFirst)),
            ),
          };
        }, longMenuKey);

      // 1. JS-off at 840x530 @ 16px: wrapped multi-row header + 16-item dropdown must reach and click last link.
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const noJsPage = await noJsContext.newPage();
        const noJsCdp = await noJsContext.newCDPSession(noJsPage);
        await noJsCdp.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
        await noJsPage.setViewportSize({ width: 840, height: 530 });
        await noJsPage.goto(homeUrl);

        const trigger = noJsPage.locator(`[data-nav-trigger="${longMenuKey}"]`);
        await trigger.focus();

        const headerAndPanel = await noJsPage.evaluate((key) => {
          const header = document.querySelector<HTMLElement>('[data-site-header]')!;
          const panel = document.getElementById(`header-nav-panel-${key}`)!;
          const hRect = header.getBoundingClientRect();
          const pRect = panel.getBoundingClientRect();
          return {
            headerHeight: Math.round(hRect.height),
            panelVisible: panel.checkVisibility(),
            panelBelowHeader: pRect.top >= hRect.bottom - 1,
          };
        }, longMenuKey);
        expect(
          headerAndPanel.headerHeight,
          'JS-off 840x530 header wraps to multiple rows (>= 130px)',
        ).toBeGreaterThanOrEqual(130);
        expect(headerAndPanel.panelVisible, 'JS-off submenu panel visible on focus-within').toBe(
          true,
        );
        expect(headerAndPanel.panelBelowHeader, 'JS-off submenu panel starts below header').toBe(
          true,
        );

        // Tab sequentially from the trigger to the 16th (last) submenu link without manual scroll helpers.
        for (let step = 0; step < 16; step += 1) {
          await noJsPage.keyboard.press('Tab');
        }
        const noJsLastLink = noJsPage
          .locator(`#header-nav-panel-${longMenuKey} .nav-sub-link`)
          .last();
        await expect(
          noJsLastLink,
          'JS-off Tab navigation reaches the last submenu link',
        ).toBeFocused();

        const noJsTabHit = await checkLastLinkHit(noJsPage);
        expect(
          noJsTabHit.inViewport,
          `JS-off Tab-focused last link in viewport (top=${noJsTabHit.top}, bottom=${noJsTabHit.bottom}, vh=${noJsTabHit.viewportHeight})`,
        ).toBe(true);
        expect(
          noJsTabHit.topHitsSelf,
          'JS-off Tab-focused last link elementFromPoint hits link',
        ).toBe(true);
        expect(
          noJsTabHit.stackHitsSelfFirst,
          'JS-off Tab-focused last link elementsFromPoint hits link first',
        ).toBe(true);

        // Also verify scrolling from the top down to the end of the submenu keeps the last link hit-testable and clickable.
        await noJsPage.evaluate(() => window.scrollTo(0, 0));
        await trigger.focus();
        await noJsPage.evaluate((key) => {
          const panel = document.getElementById(`header-nav-panel-${key}`)!;
          const inner = panel.querySelector<HTMLElement>('.nav-panel-inner')!;
          inner.scrollTop = inner.scrollHeight;
          const panelBottomDoc = panel.getBoundingClientRect().bottom + window.scrollY;
          window.scrollTo(0, Math.max(0, panelBottomDoc - window.innerHeight + 16));
        }, longMenuKey);
        const noJsScrollHit = await checkLastLinkHit(noJsPage);
        expect(
          noJsScrollHit.inViewport,
          `JS-off scrolled last link in viewport (top=${noJsScrollHit.top}, bottom=${noJsScrollHit.bottom}, vh=${noJsScrollHit.viewportHeight})`,
        ).toBe(true);
        expect(
          noJsScrollHit.topHitsSelf,
          'JS-off scrolled last link elementFromPoint hits link',
        ).toBe(true);
        expect(
          noJsScrollHit.stackHitsSelfFirst,
          'JS-off scrolled last link elementsFromPoint hits link first',
        ).toBe(true);

        await noJsLastLink.click({ timeout: 5_000 });
        await expect(noJsPage).toHaveURL(termsUrlPattern);
      } finally {
        await noJsContext.close();
      }

      // 2. JS-on at 840x530 @ 16px: sticky header + dynamic --header-offset keeps panel scrollable within viewport.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
      await page.setViewportSize({ width: 840, height: 530 });
      await page.goto(homeUrl);

      const jsTrigger = page.locator(`[data-nav-trigger="${longMenuKey}"]`);
      await jsTrigger.click();

      const jsMetrics = await page.evaluate((key) => {
        const header = document.querySelector<HTMLElement>('[data-site-header]')!;
        const panel = document.getElementById(`header-nav-panel-${key}`)!;
        const inner = panel.querySelector<HTMLElement>('.nav-panel-inner')!;
        const hRect = header.getBoundingClientRect();
        const pRect = panel.getBoundingClientRect();
        return {
          headerPosition: getComputedStyle(header).position,
          headerHeight: Math.round(hRect.height),
          headerOffset: parseFloat(
            getComputedStyle(document.documentElement).getPropertyValue('--header-offset'),
          ),
          panelBottom: Math.round(pRect.bottom),
          scrollHeight: inner.scrollHeight,
          clientHeight: inner.clientHeight,
        };
      }, longMenuKey);
      expect(jsMetrics.headerPosition, 'JS-on header remains sticky').toBe('sticky');
      expect(
        jsMetrics.headerHeight,
        'JS-on 840x530 header wraps to multiple rows',
      ).toBeGreaterThanOrEqual(130);
      expect(
        jsMetrics.headerOffset,
        'JS-on --header-offset tracks wrapped header height',
      ).toBeGreaterThanOrEqual(jsMetrics.headerHeight - 1);
      expect(
        jsMetrics.panelBottom,
        'JS-on panel bottom fits within 530px viewport',
      ).toBeLessThanOrEqual(531);
      expect(jsMetrics.scrollHeight, 'JS-on panel scrolls internally').toBeGreaterThan(
        jsMetrics.clientHeight,
      );

      await page.evaluate((key) => {
        const inner = document.querySelector<HTMLElement>(
          `#header-nav-panel-${key} .nav-panel-inner`,
        )!;
        inner.scrollTop = inner.scrollHeight;
      }, longMenuKey);
      const jsHit = await checkLastLinkHit(page);
      expect(jsHit.inViewport, 'JS-on last link in viewport after scroll').toBe(true);
      expect(jsHit.topHitsSelf, 'JS-on last link elementFromPoint hits link').toBe(true);
      expect(jsHit.stackHitsSelfFirst, 'JS-on last link elementsFromPoint hits link first').toBe(
        true,
      );

      await page.locator(`#header-nav-panel-${longMenuKey} .nav-sub-link`).last().click({
        timeout: 5_000,
      });
      await expect(page).toHaveURL(termsUrlPattern);
    },
  );
});

test('in-form direct-email fallback renders only when needed across desktop, mobile, Turnstile failure, and no-JS', async ({
  browser,
  baseURL,
  site,
}) => {
  const email = site.site.contact.email;
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    for (const viewport of viewports) {
      // 1. Healthy JS-enabled form: 0 visible in-form mailto links; .contact-methods preserved.
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await mockWidget(page);
      await page.goto(contactPath(site, locale));
      await dismissConsent(page, site);

      await expect(
        page.locator('section.inquiry a[href^="mailto:"]:visible'),
        `${locale} ${viewport.name} healthy form visible mailto links`,
      ).toHaveCount(0);

      if (email) {
        await expect(
          page.locator('.contact-methods a[href^="mailto:"]'),
          `${locale} ${viewport.name} independent contact-methods panel`,
        ).toHaveAttribute('href', `mailto:${email}`);
      } else {
        await expect(page.locator('section.inquiry a[href^="mailto:"]')).toHaveCount(0);
        await expect(page.locator('.contact-methods a[href^="mailto:"]')).toHaveCount(0);
      }

      // 2. Turnstile unavailable/error: 1 visible in-form mailto link when configured, 0 when empty;
      //    recovers back to 0 when verification succeeds.
      await page.evaluate(() =>
        (window as unknown as { __turnstileOptions: Record<string, () => void> })
          .__turnstileOptions['error-callback']!(),
      );
      const fallback = page.locator('[data-turnstile-fallback]');
      if (email) {
        await expect(fallback).toBeVisible();
        await expect(
          page.locator('section.inquiry a[href^="mailto:"]:visible'),
          `${locale} ${viewport.name} Turnstile-failed visible mailto links`,
        ).toHaveCount(1);
        await expect(fallback.getByRole('link', { name: email, exact: true })).toHaveAttribute(
          'href',
          `mailto:${email}`,
        );
      } else {
        await expect(fallback).toHaveCount(0);
        await expect(page.locator('section.inquiry a[href^="mailto:"]')).toHaveCount(0);
      }
      await expect(page.locator('[data-turnstile-retry]')).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        `${locale} ${viewport.name} Turnstile-failed horizontal overflow`,
      ).toBe(true);

      await page.evaluate(() =>
        (
          window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
        ).__turnstileOptions.callback('recovered-token'),
      );
      await expect(
        page.locator('section.inquiry a[href^="mailto:"]:visible'),
        `${locale} ${viewport.name} recovered form visible mailto links`,
      ).toHaveCount(0);
      await context.close();

      // 3. No-JS: 1 in-form mailto link inside <noscript> .fallback when configured, 0 when empty.
      const noJsContext = await browser.newContext({
        baseURL,
        javaScriptEnabled: false,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const noJsPage = await noJsContext.newPage();
      await noJsPage.goto(contactPath(site, locale));
      const noJsFallback = noJsPage.locator('section.inquiry noscript .fallback');
      await expect(noJsFallback).toBeVisible();
      await expect(noJsFallback).toContainText(f.noJsExplanation);
      if (email) {
        await expect(noJsFallback.locator('a[href^="mailto:"]')).toHaveCount(1);
        await expect(noJsFallback.locator('a[href^="mailto:"]')).toHaveAttribute(
          'href',
          `mailto:${email}`,
        );
        await expect(noJsPage.locator('section.inquiry a[href^="mailto:"]:visible')).toHaveCount(1);
      } else {
        await expect(noJsFallback.locator('a[href^="mailto:"]')).toHaveCount(0);
        await expect(noJsPage.locator('a[href^="mailto:"]')).toHaveCount(0);
      }
      expect(
        await noJsPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        `${locale} ${viewport.name} no-JS horizontal overflow`,
      ).toBe(true);
      await noJsContext.close();
    }
  }
});

test('pending submission drops redundant submit-helper while keeping single live status and aria-busy', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const locale = homeLocale(site);
  const f = form(site, locale);
  await request.post(controlURL, { data: { delay: 1200 } });
  await page.goto(contactPath(site, locale));
  await dismissConsent(page, site);

  await page.getByLabel(f.fullName, { exact: true }).fill('Clara Mendoza');
  await page.getByLabel(f.email, { exact: true }).fill('clara.mendoza@northstar.test');
  await page
    .getByLabel(messageLabel(site, locale), { exact: true })
    .fill('Requesting lead time for 50 DN80 flanged gate valves.');

  await page.getByRole('button', { name: f.submit, exact: true }).click();

  await expect(page.locator('[data-inquiry-form]')).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('button', { name: f.submitting, exact: true })).toBeDisabled();
  await expect(page.locator('[data-form-status]')).toHaveText(f.submitting);
  await expect(page.locator('[data-submit]')).not.toHaveAttribute('aria-describedby');
  await expect(page.locator('[data-submit-helper]')).toBeHidden();
  await expect(page.locator('[data-submit-helper]')).toHaveText('');

  await expect(page.locator('[data-form-status]')).toContainText(`${f.referenceLabel}: INQ-`);
  await expect(page.locator('[data-inquiry-form]')).toHaveAttribute('aria-busy', 'false');
});

test('draft restoration notice, explicit discard, focus management, and draft safety across desktop and mobile', async ({
  browser,
  baseURL,
  request,
  controlURL,
  site,
}) => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    const numberFormat = new Intl.NumberFormat(locale);
    const expectedCounter = (count: number) =>
      f.messageCounter
        .replace('{count}', numberFormat.format(count))
        .replace('{max}', numberFormat.format(2000));
    for (const viewport of viewports) {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await mockWidget(page);

      // Fresh visit: no draft notice.
      await page.goto(contactPath(site, locale));
      await dismissConsent(page, site);
      const notice = page.locator('[data-draft-notice]');
      const discard = page.locator('[data-draft-discard]');
      if (f.draft) {
        await expect(notice).toBeHidden();
      } else {
        await expect(notice).toHaveCount(0);
        await expect(discard).toHaveCount(0);
      }

      // Whitespace-only draft does not trigger restored notice.
      await page.evaluate(() => {
        sessionStorage.setItem('other-session-key', 'preserve-me');
        sessionStorage.setItem(
          'inquiry-draft',
          JSON.stringify({ fullName: '   ', email: '', message: '\n  ' }),
        );
      });
      await page.reload();
      await expect(notice).toBeHidden();

      // Real draft saved -> reload restores values and shows localized notice + discard action when configured.
      await page.getByLabel(f.fullName, { exact: true }).fill('Tomasz Nowak');
      await page.getByLabel(f.email, { exact: true }).fill('not-an-email');
      await page
        .getByLabel(messageLabel(site, locale), { exact: true })
        .fill('Need stainless check valves for Q3 delivery.');
      await page.reload();

      await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Tomasz Nowak');
      if (f.draft) {
        await expect(notice).toBeVisible();
        await expect(notice).toContainText(f.draft.restored);
        await expect(discard).toBeVisible();
        await expect(discard).toHaveText(f.draft.discard);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          `${locale} ${viewport.name} draft notice horizontal overflow`,
        ).toBe(true);

        // Blur the untouched restored invalid email to confirm discard clears errors on cleared restored fields.
        await page.getByLabel(f.email, { exact: true }).focus();
        await page.getByLabel(f.email, { exact: true }).blur();
        await expect(page.locator('#email-error')).toBeVisible();

        // Explicit discard clears inquiry-draft, preserves unrelated sessionStorage keys,
        // resets fields/errors/counter, hides notice, and focuses fullName.
        await discard.click();
        await expect(notice).toBeHidden();
        await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('');
        await expect(page.getByLabel(f.email, { exact: true })).toHaveValue('');
        await expect(page.getByLabel(messageLabel(site, locale), { exact: true })).toHaveValue('');
        await expect(page.locator('#email-error')).toBeHidden();
        await expect(page.locator('[data-message-counter]')).toHaveText(expectedCounter(0));
        await expect(page.getByLabel(f.fullName, { exact: true })).toBeFocused();
        expect(
          await page.evaluate(() => ({
            draft: sessionStorage.getItem('inquiry-draft'),
            other: sessionStorage.getItem('other-session-key'),
          })),
        ).toEqual({ draft: null, other: 'preserve-me' });
      } else {
        await expect(notice).toHaveCount(0);
        await expect(discard).toHaveCount(0);
      }

      // Uncertain delivery preserves draft and restored notice does not vanish on reload without explicit discard.
      await request.post(controlURL, { data: { email: 'reject', airtable: 'reject' } });
      await page.getByLabel(f.fullName, { exact: true }).fill('Hana Sato');
      await page.getByLabel(f.email, { exact: true }).fill('hana.sato@pipeline.test');
      await page
        .getByLabel(messageLabel(site, locale), { exact: true })
        .fill('Confirm pressure rating options.');
      await page.getByRole('button', { name: f.submit, exact: true }).click();
      await expect(page.locator('[data-form-status]')).toHaveAttribute('data-state', 'warning');
      await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Hana Sato');
      expect(
        await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry-draft')!).fullName),
      ).toBe('Hana Sato');

      // Confirmed success hides notice, clears draft, resets form, and shows reference ID;
      // discard button is disabled while submission is pending.
      await page.reload();
      if (f.draft) await expect(notice).toBeVisible();
      else await expect(notice).toHaveCount(0);
      await request.post(controlURL, { data: { delay: 600, email: 'accept', airtable: 'accept' } });
      await page.getByRole('button', { name: f.submit, exact: true }).click();
      if (f.draft) await expect(discard).toBeDisabled();
      await expect(page.locator('[data-form-status]')).toHaveAttribute('data-state', 'success');
      await expect(page.locator('[data-form-status]')).toContainText(`${f.referenceLabel}: INQ-`);
      await expect(notice).toBeHidden();
      await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('');
      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();
      expect(await page.evaluate(() => sessionStorage.getItem('other-session-key'))).toBe(
        'preserve-me',
      );
      await request.post(controlURL, { data: { delay: 0 } });

      // Newer non-empty input already present before restoreDraft runs is never overwritten.
      await page.evaluate(() => {
        sessionStorage.setItem(
          'inquiry-draft',
          JSON.stringify({
            fullName: 'Older Stored Name',
            email: 'stored@example.test',
            message: '',
          }),
        );
      });
      await page.route(
        (url) => url.pathname === contactPath(site, locale),
        async (route) => {
          if (route.request().resourceType() !== 'document') return route.continue();
          const response = await route.fetch();
          const html = (await response.text()).replace(
            'id="fullName"',
            'id="fullName" value="Newer User Edit"',
          );
          await route.fulfill({ response, body: html });
        },
      );
      await page.reload();
      await expect(page.getByLabel(f.fullName, { exact: true })).toHaveValue('Newer User Edit');
      await expect(page.getByLabel(f.email, { exact: true })).toHaveValue('stored@example.test');
      if (f.draft) await expect(notice).toBeVisible();
      else await expect(notice).toHaveCount(0);

      await context.close();
    }
  }
});

test('draft discard preserves pre-populated/edited fields, errors, hidden inputs, handles disabled storage and uncertain delivery across desktop and mobile', async ({
  browser,
  baseURL,
  request,
  controlURL,
  site,
}) => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    const routePath = contactPath(site, locale);
    const numberFormat = new Intl.NumberFormat(locale);
    const expectedCounter = (count: number) =>
      f.messageCounter
        .replace('{count}', numberFormat.format(count))
        .replace('{max}', numberFormat.format(2000));
    for (const viewport of viewports) {
      // (i) Partial restore + independently pre-populated fields, unrelated error, hidden inputs, and unrelated storage key.
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await page.addInitScript(() => {
        if (window.name !== 'prepopulate-fields') return;
        window.name = '';
        const observer = new MutationObserver(() => {
          const fullName = document.getElementById('fullName') as HTMLInputElement | null;
          const email = document.getElementById('email') as HTMLInputElement | null;
          if (fullName && email) {
            fullName.value = 'Prepopulated Buyer';
            email.value = 'bad-prepopulated-email';
            observer.disconnect();
          }
        });
        observer.observe(document, { childList: true, subtree: true });
      });
      await mockWidget(page);
      await page.goto(routePath);
      await dismissConsent(page, site);

      const notice = page.locator('[data-draft-notice]');
      const discard = page.locator('[data-draft-discard]');
      const fullNameInput = page.getByLabel(f.fullName, { exact: true });
      const emailInput = page.getByLabel(f.email, { exact: true });
      const messageInput = page.getByLabel(messageLabel(site, locale), { exact: true });

      await page.evaluate(() => {
        sessionStorage.setItem('unrelated-app-key', 'keep-intact');
        sessionStorage.setItem(
          'inquiry-draft',
          JSON.stringify({
            fullName: 'Stale Stored Name',
            email: 'stale@example.test',
            message: 'Restored draft message only.',
          }),
        );
        window.name = 'prepopulate-fields';
      });
      await page.reload();

      await expect(fullNameInput).toHaveValue('Prepopulated Buyer');
      await expect(emailInput).toHaveValue('bad-prepopulated-email');
      await expect(messageInput).toHaveValue('Restored draft message only.');

      if (f.draft) {
        await expect(notice).toBeVisible();

        // Trigger an unrelated validation error on the pre-populated email field
        // and populate hidden honeypot + Turnstile hidden input before clicking discard.
        await emailInput.focus();
        await emailInput.blur();
        await expect(page.locator('#email-error')).toBeVisible();
        await page.evaluate(() => {
          const website = document.getElementById('website') as HTMLInputElement;
          website.value = 'honeypot-sentinel';
          const slot = document.querySelector('[data-turnstile]')!;
          const ts = document.createElement('input');
          ts.type = 'hidden';
          ts.name = 'cf-turnstile-response';
          ts.value = 'turnstile-sentinel';
          slot.append(ts);
        });

        await discard.click();
        await expect(notice).toBeHidden();
        await expect(messageInput).toHaveValue('');
        await expect(fullNameInput).toHaveValue('Prepopulated Buyer');
        await expect(emailInput).toHaveValue('bad-prepopulated-email');
        await expect(page.locator('#email-error')).toBeVisible();
        await expect(emailInput).toHaveAttribute('aria-invalid', 'true');
        await expect(page.locator('[data-message-counter]')).toHaveText(expectedCounter(0));
        await expect(messageInput).toBeFocused();
        expect(
          await page.evaluate(() => ({
            website: (document.getElementById('website') as HTMLInputElement).value,
            turnstile: (
              document.querySelector(
                'input[name="cf-turnstile-response"]',
              ) as HTMLInputElement | null
            )?.value,
            draft: JSON.parse(sessionStorage.getItem('inquiry-draft') || 'null'),
            other: sessionStorage.getItem('unrelated-app-key'),
          })),
        ).toEqual({
          website: 'honeypot-sentinel',
          turnstile: 'turnstile-sentinel',
          draft: {
            fullName: 'Prepopulated Buyer',
            email: 'bad-prepopulated-email',
            message: '',
          },
          other: 'keep-intact',
        });

        // Reload: preserved fields survive and discarded message is not re-injected.
        await page.reload();
        await expect(fullNameInput).toHaveValue('Prepopulated Buyer');
        await expect(emailInput).toHaveValue('bad-prepopulated-email');
        await expect(messageInput).toHaveValue('');
        expect(await page.evaluate(() => sessionStorage.getItem('unrelated-app-key'))).toBe(
          'keep-intact',
        );
      } else {
        await expect(notice).toHaveCount(0);
        await expect(discard).toHaveCount(0);
      }

      // (ii) User edits a restored field or adds another field after restore:
      // notice retires immediately (when present), newer edits persist across reload, unrelated errors & hidden inputs stay intact.
      await page.evaluate(() => {
        sessionStorage.setItem(
          'inquiry-draft',
          JSON.stringify({
            fullName: 'Restored Name',
            email: '',
            message: 'Restored Note',
          }),
        );
      });
      await page.reload();
      if (f.draft) await expect(notice).toBeVisible();
      else await expect(notice).toHaveCount(0);

      await page.evaluate(() => {
        const email = document.getElementById('email') as HTMLInputElement;
        email.value = 'invalid-email';
        const website = document.getElementById('website') as HTMLInputElement;
        website.value = 'hp-after-edit';
        const slot = document.querySelector('[data-turnstile]')!;
        const ts = document.createElement('input');
        ts.type = 'hidden';
        ts.name = 'cf-turnstile-response';
        ts.value = 'ts-after-edit';
        slot.append(ts);
      });
      await emailInput.focus();
      await emailInput.blur();
      await expect(page.locator('#email-error')).toBeVisible();

      // Editing a restored field retires the notice without clearing unrelated error or hidden inputs.
      await fullNameInput.fill('Edited Buyer Name');
      await expect(notice).toBeHidden();
      await expect(page.locator('#email-error')).toBeVisible();
      expect(
        await page.evaluate(() => ({
          website: (document.getElementById('website') as HTMLInputElement).value,
          turnstile: (
            document.querySelector('input[name="cf-turnstile-response"]') as HTMLInputElement | null
          )?.value,
        })),
      ).toEqual({ website: 'hp-after-edit', turnstile: 'ts-after-edit' });

      // Reload preserves newer edit; then adding input to another empty field also retires notice.
      await page.reload();
      await expect(fullNameInput).toHaveValue('Edited Buyer Name');
      await expect(messageInput).toHaveValue('Restored Note');
      if (f.draft) await expect(notice).toBeVisible();
      else await expect(notice).toHaveCount(0);

      await emailInput.fill('added.buyer@example.test');
      await expect(notice).toBeHidden();
      await page.reload();
      await expect(fullNameInput).toHaveValue('Edited Buyer Name');
      await expect(emailInput).toHaveValue('added.buyer@example.test');
      await expect(messageInput).toHaveValue('Restored Note');
      expect(await page.evaluate(() => sessionStorage.getItem('unrelated-app-key'))).toBe(
        'keep-intact',
      );

      // (iv) Uncertain delivery (DELIVERY_UNCONFIRMED) preserves edits with no automatic retry.
      await request.post(controlURL, {
        data: { reset: true, email: 'reject', airtable: 'reject' },
      });
      await page.getByRole('button', { name: f.submit, exact: true }).click();
      await expect(page.locator('[data-form-status]')).toHaveAttribute('data-state', 'warning');
      await page.waitForTimeout(400);
      const afterUncertain = await (await request.get(controlURL)).json();
      expect(
        afterUncertain.calls.filter((call: { url: string }) => call.url.includes('api.resend.com')),
      ).toHaveLength(1);
      await expect(fullNameInput).toHaveValue('Edited Buyer Name');
      await expect(emailInput).toHaveValue('added.buyer@example.test');
      await expect(messageInput).toHaveValue('Restored Note');
      expect(
        await page.evaluate(() => ({
          draft: JSON.parse(sessionStorage.getItem('inquiry-draft') || 'null'),
          other: sessionStorage.getItem('unrelated-app-key'),
        })),
      ).toEqual({
        draft: {
          fullName: 'Edited Buyer Name',
          email: 'added.buyer@example.test',
          message: 'Restored Note',
        },
        other: 'keep-intact',
      });
      await context.close();

      // (iii) Disabled sessionStorage: no bogus draft notice and submission still works normally.
      await request.post(controlURL, {
        data: { reset: true, email: 'accept', airtable: 'accept' },
      });
      const noStorageContext = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const noStoragePage = await noStorageContext.newPage();
      await noStoragePage.addInitScript(() => {
        const denied = () => {
          throw new DOMException('Storage disabled', 'SecurityError');
        };
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          value: {
            getItem: denied,
            setItem: denied,
            removeItem: denied,
            clear: denied,
            key: () => null,
            length: 0,
          },
        });
      });
      await mockWidget(noStoragePage);
      await noStoragePage.goto(routePath);
      await dismissConsent(noStoragePage, site);
      await expect(noStoragePage.locator('[data-draft-notice]')).toBeHidden();
      await noStoragePage.getByLabel(f.fullName, { exact: true }).fill('No Storage Buyer');
      await noStoragePage.getByLabel(f.email, { exact: true }).fill('nostorage@example.test');
      await noStoragePage
        .getByLabel(messageLabel(site, locale), { exact: true })
        .fill('Submitting with storage denied.');
      await noStoragePage.getByRole('button', { name: f.submit, exact: true }).click();
      await expect(noStoragePage.locator('[data-form-status]')).toHaveAttribute(
        'data-state',
        'success',
      );
      await expect(noStoragePage.locator('[data-form-status]')).toContainText(
        `${f.referenceLabel}: INQ-`,
      );
      await noStorageContext.close();
    }
  }
});

test('change event alone without input does not save inquiry draft or restore values on reload across desktop and mobile', async ({
  browser,
  baseURL,
  site,
}) => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    const routePath = contactPath(site, locale);
    for (const viewport of viewports) {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await mockWidget(page);
      await page.goto(routePath);
      await dismissConsent(page, site);

      const notice = page.locator('[data-draft-notice]');
      const fullNameInput = page.getByLabel(f.fullName, { exact: true });
      const emailInput = page.getByLabel(f.email, { exact: true });
      const messageInput = page.getByLabel(messageLabel(site, locale), { exact: true });

      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();
      await expect(fullNameInput).toHaveValue('');
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');

      await page.evaluate(() => {
        const fullName = document.getElementById('fullName') as HTMLInputElement;
        const email = document.getElementById('email') as HTMLInputElement;
        fullName.value = 'Synthetic Buyer';
        email.value = 'synthetic.buyer@example.test';
        email.dispatchEvent(new Event('change', { bubbles: true }));
      });

      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();
      if (f.draft) await expect(notice).toBeHidden();
      else await expect(notice).toHaveCount(0);

      await page.reload();
      await expect(fullNameInput).toHaveValue('');
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();
      if (f.draft) await expect(notice).toBeHidden();
      else await expect(notice).toHaveCount(0);

      await context.close();
    }
  }
});

test('post-restore SecurityError on removeItem keeps draft notice retryable until storage recovers across desktop and mobile', async ({
  browser,
  baseURL,
  site,
}) => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    const routePath = contactPath(site, locale);
    const numberFormat = new Intl.NumberFormat(locale);
    const expectedCounter = (count: number) =>
      f.messageCounter
        .replace('{count}', numberFormat.format(count))
        .replace('{max}', numberFormat.format(2000));
    for (const viewport of viewports) {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await mockWidget(page);
      await page.goto(routePath);
      await dismissConsent(page, site);

      const notice = page.locator('[data-draft-notice]');
      const discard = page.locator('[data-draft-discard]');
      const draftError = page.locator('[data-draft-error]');
      const fullNameInput = page.getByLabel(f.fullName, { exact: true });
      const emailInput = page.getByLabel(f.email, { exact: true });
      const messageInput = page.getByLabel(messageLabel(site, locale), { exact: true });

      const seededDraft = {
        fullName: 'Privacy Buyer',
        email: 'privacy.buyer@example.test',
        message: 'Sensitive draft message',
      };
      await page.evaluate((draft) => {
        sessionStorage.setItem('unrelated-app-key', 'keep-intact');
        sessionStorage.setItem('inquiry-draft', JSON.stringify(draft));
      }, seededDraft);
      await page.reload();

      await expect(fullNameInput).toHaveValue(seededDraft.fullName);
      await expect(emailInput).toHaveValue(seededDraft.email);
      await expect(messageInput).toHaveValue(seededDraft.message);

      if (!f.draft) {
        await expect(notice).toHaveCount(0);
        await expect(discard).toHaveCount(0);
        await context.close();
        continue;
      }

      await expect(notice).toBeVisible();
      await expect(discard).not.toHaveAttribute('aria-describedby');
      await expect(draftError).toHaveText('');
      expect(
        await draftError.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            hidden: (el as HTMLElement).hidden,
            display: style.display,
            marginTop: style.marginTop,
            height: el.getBoundingClientRect().height,
          };
        }),
        `${locale} collapsed empty draft-error`,
      ).toEqual({ hidden: false, display: 'block', marginTop: '0px', height: 0 });

      // Only after restoring, fail removeItem('inquiry-draft') with SecurityError.
      await page.evaluate(() => {
        const w = window as unknown as { __origRemoveItem?: typeof Storage.prototype.removeItem };
        w.__origRemoveItem = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function (key: string) {
          if (this === window.sessionStorage && key === 'inquiry-draft') {
            throw new DOMException('Storage removal denied', 'SecurityError');
          }
          return w.__origRemoveItem!.call(this, key);
        };
      });

      await discard.click();

      // Must not pretend the draft was cleared: keep notice, retryable focus, fields, and storage intact.
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('data-state', 'error');
      await expect(discard).toBeVisible();
      await expect(discard).toBeEnabled();
      await expect(discard).toBeFocused();
      await expect(draftError).toBeVisible();
      await expect(draftError).toHaveAttribute('role', 'alert');
      await expect(draftError).toHaveText(
        `${f.statusPrefix.error} ${f.draft.discardFailed ?? f.draft.discard}`,
      );
      await expect(discard).toHaveAttribute('aria-describedby', 'draft-error');
      await expect(fullNameInput).toHaveValue(seededDraft.fullName);
      await expect(emailInput).toHaveValue(seededDraft.email);
      await expect(messageInput).toHaveValue(seededDraft.message);
      expect(
        await page.evaluate(() => ({
          draft: JSON.parse(sessionStorage.getItem('inquiry-draft') || 'null'),
          other: sessionStorage.getItem('unrelated-app-key'),
        })),
      ).toEqual({ draft: seededDraft, other: 'keep-intact' });

      // Fix storage and retry via keyboard while discard button is focused.
      await page.evaluate(() => {
        const w = window as unknown as { __origRemoveItem?: typeof Storage.prototype.removeItem };
        if (w.__origRemoveItem) {
          Storage.prototype.removeItem = w.__origRemoveItem;
          delete w.__origRemoveItem;
        }
      });

      await page.keyboard.press('Enter');

      await expect(notice).toBeHidden();
      await expect(draftError).toBeHidden();
      await expect(draftError).toHaveText('');
      await expect(discard).not.toHaveAttribute('aria-describedby', /.+/);
      await expect(fullNameInput).toHaveValue('');
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      await expect(page.locator('[data-message-counter]')).toHaveText(expectedCounter(0));
      await expect(fullNameInput).toBeFocused();
      expect(
        await page.evaluate(() => ({
          draft: sessionStorage.getItem('inquiry-draft'),
          other: sessionStorage.getItem('unrelated-app-key'),
        })),
      ).toEqual({ draft: null, other: 'keep-intact' });

      // Reload confirms discarded fields do not return.
      await page.reload();
      await expect(fullNameInput).toHaveValue('');
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      await expect(notice).toBeHidden();
      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();

      // Also verify the two-key locale branch (draft.restored + draft.discard without discardFailed).
      if (f.draft.discardFailed) {
        const contactRouteUrl = new URL(routePath, baseURL).href;
        await page.route(contactRouteUrl, async (route) => {
          const response = await route.fetch();
          const html = await response.text();
          const patched = html.replace(/data-copy="([^"]*)"/, (_match, encoded: string) => {
            const decoded = encoded
              .replaceAll('&quot;', '"')
              .replaceAll('&amp;', '&')
              .replaceAll('&lt;', '<')
              .replaceAll('&gt;', '>')
              .replaceAll('&#39;', "'");
            const parsed = JSON.parse(decoded) as {
              draft?: { restored: string; discard: string; discardFailed?: string };
            };
            if (parsed.draft) delete parsed.draft.discardFailed;
            const reencoded = JSON.stringify(parsed)
              .replaceAll('&', '&amp;')
              .replaceAll('"', '&quot;')
              .replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;');
            return `data-copy="${reencoded}"`;
          });
          await route.fulfill({ response, body: patched });
        });

        await page.evaluate((draft) => {
          sessionStorage.setItem('inquiry-draft', JSON.stringify(draft));
        }, seededDraft);
        await page.reload();
        await expect(notice).toBeVisible();

        await page.evaluate(() => {
          const w = window as unknown as {
            __origRemoveItem?: typeof Storage.prototype.removeItem;
          };
          w.__origRemoveItem = Storage.prototype.removeItem;
          Storage.prototype.removeItem = function (key: string) {
            if (this === window.sessionStorage && key === 'inquiry-draft') {
              throw new DOMException('Storage removal denied', 'SecurityError');
            }
            return w.__origRemoveItem!.call(this, key);
          };
        });

        await discard.click();

        await expect(notice).toBeVisible();
        await expect(notice).toHaveAttribute('data-state', 'error');
        await expect(draftError).toBeVisible();
        await expect(draftError).toHaveAttribute('role', 'alert');
        await expect(draftError).toHaveText(`${f.statusPrefix.error} ${f.draft.discard}`);
        await expect(discard).toHaveAttribute('aria-describedby', 'draft-error');
        await expect(discard).toBeFocused();

        await page.evaluate(() => {
          const w = window as unknown as {
            __origRemoveItem?: typeof Storage.prototype.removeItem;
          };
          if (w.__origRemoveItem) {
            Storage.prototype.removeItem = w.__origRemoveItem;
            delete w.__origRemoveItem;
          }
        });

        await page.keyboard.press('Enter');

        await expect(notice).toBeHidden();
        await expect(draftError).toBeHidden();
        await expect(draftError).toHaveText('');
        await expect(discard).not.toHaveAttribute('aria-describedby', /.+/);
        await expect(fullNameInput).toHaveValue('');
        await expect(fullNameInput).toBeFocused();
        expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();

        await page.unroute(contactRouteUrl);
      }

      await context.close();
    }
  }
});

test('post-restore QuotaExceededError on setItem during partial discard keeps independent field and retries cleanly across desktop and mobile', async ({
  browser,
  baseURL,
  site,
}) => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    const routePath = contactPath(site, locale);
    const numberFormat = new Intl.NumberFormat(locale);
    const expectedCounter = (count: number) =>
      f.messageCounter
        .replace('{count}', numberFormat.format(count))
        .replace('{max}', numberFormat.format(2000));
    for (const viewport of viewports) {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await mockWidget(page);
      await page.goto(routePath);
      await dismissConsent(page, site);

      const notice = page.locator('[data-draft-notice]');
      const discard = page.locator('[data-draft-discard]');
      const draftError = page.locator('[data-draft-error]');
      const fullNameInput = page.getByLabel(f.fullName, { exact: true });
      const emailInput = page.getByLabel(f.email, { exact: true });
      const messageInput = page.getByLabel(messageLabel(site, locale), { exact: true });

      const partialDraft = {
        fullName: 'Partial Buyer',
        email: '',
        message: 'Partial draft message',
      };
      await page.evaluate((draft) => {
        sessionStorage.setItem('unrelated-app-key', 'keep-intact');
        sessionStorage.setItem('inquiry-draft', JSON.stringify(draft));
      }, partialDraft);
      await page.reload();

      await expect(fullNameInput).toHaveValue(partialDraft.fullName);
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue(partialDraft.message);

      if (!f.draft) {
        await expect(notice).toHaveCount(0);
        await expect(discard).toHaveCount(0);
        await context.close();
        continue;
      }

      await expect(notice).toBeVisible();

      // Fill a separate email via the control without input/change events, plus trigger validation error on it.
      await page.evaluate(() => {
        const email = document.getElementById('email') as HTMLInputElement;
        email.value = 'bad-independent-email';
      });
      await emailInput.focus();
      await emailInput.blur();
      await expect(page.locator('#email-error')).toBeVisible();
      await expect(emailInput).toHaveAttribute('aria-invalid', 'true');

      // Only now fail setItem('inquiry-draft', ...) with QuotaExceededError.
      await page.evaluate(() => {
        const w = window as unknown as { __origSetItem?: typeof Storage.prototype.setItem };
        w.__origSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (this === window.sessionStorage && key === 'inquiry-draft') {
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
          }
          return w.__origSetItem!.call(this, key, value);
        };
      });

      await discard.click();

      // Must keep notice/retry UI, untouched restored fields, independent field + validation error, and storage intact.
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('data-state', 'error');
      await expect(discard).toBeVisible();
      await expect(discard).toBeEnabled();
      await expect(discard).toBeFocused();
      await expect(draftError).toBeVisible();
      await expect(draftError).toHaveAttribute('role', 'alert');
      await expect(draftError).toHaveText(
        `${f.statusPrefix.error} ${f.draft.discardFailed ?? f.draft.discard}`,
      );
      await expect(discard).toHaveAttribute('aria-describedby', 'draft-error');
      await expect(fullNameInput).toHaveValue(partialDraft.fullName);
      await expect(messageInput).toHaveValue(partialDraft.message);
      await expect(emailInput).toHaveValue('bad-independent-email');
      await expect(page.locator('#email-error')).toBeVisible();
      await expect(emailInput).toHaveAttribute('aria-invalid', 'true');
      expect(
        await page.evaluate(() => JSON.parse(sessionStorage.getItem('inquiry-draft') || 'null')),
      ).toEqual(partialDraft);

      // Fix storage and retry discard via keyboard.
      await page.evaluate(() => {
        const w = window as unknown as { __origSetItem?: typeof Storage.prototype.setItem };
        if (w.__origSetItem) {
          Storage.prototype.setItem = w.__origSetItem;
          delete w.__origSetItem;
        }
      });

      await page.keyboard.press('Enter');

      await expect(notice).toBeHidden();
      await expect(draftError).toBeHidden();
      await expect(draftError).toHaveText('');
      await expect(discard).not.toHaveAttribute('aria-describedby', /.+/);
      await expect(fullNameInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      await expect(emailInput).toHaveValue('bad-independent-email');
      await expect(page.locator('#email-error')).toBeVisible();
      await expect(emailInput).toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('[data-message-counter]')).toHaveText(expectedCounter(0));
      await expect(fullNameInput).toBeFocused();
      expect(
        await page.evaluate(() => ({
          draft: JSON.parse(sessionStorage.getItem('inquiry-draft') || 'null'),
          other: sessionStorage.getItem('unrelated-app-key'),
        })),
      ).toEqual({
        draft: { fullName: '', email: 'bad-independent-email', message: '' },
        other: 'keep-intact',
      });

      // Reload confirms discarded fields do not return while independent email survives.
      await page.reload();
      await expect(fullNameInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      await expect(emailInput).toHaveValue('bad-independent-email');

      await context.close();
    }
  }
});

test('discard clears normalized restored email whitespace and CRLF message on first click across desktop and mobile', async ({
  browser,
  baseURL,
  site,
}) => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 375, height: 812 },
  ] as const;

  for (const locale of site.locales) {
    const f = form(site, locale);
    const routePath = contactPath(site, locale);
    const numberFormat = new Intl.NumberFormat(locale);
    const expectedCounter = (count: number) =>
      f.messageCounter
        .replace('{count}', numberFormat.format(count))
        .replace('{max}', numberFormat.format(2000));
    for (const viewport of viewports) {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      await mockWidget(page);
      await page.goto(routePath);
      await dismissConsent(page, site);

      const notice = page.locator('[data-draft-notice]');
      const discard = page.locator('[data-draft-discard]');
      const fullNameInput = page.getByLabel(f.fullName, { exact: true });
      const emailInput = page.getByLabel(f.email, { exact: true });
      const messageInput = page.getByLabel(messageLabel(site, locale), { exact: true });

      await page.evaluate(() => {
        sessionStorage.setItem(
          'inquiry-draft',
          JSON.stringify({
            fullName: 'Legacy Buyer',
            email: '  buyer@example.test  ',
            message: 'Line 1\r\nLine 2',
          }),
        );
      });
      await page.reload();

      await expect(fullNameInput).toHaveValue('Legacy Buyer');
      await expect(emailInput).toHaveValue('buyer@example.test');
      await expect(messageInput).toHaveValue('Line 1\nLine 2');

      if (!f.draft) {
        await expect(notice).toHaveCount(0);
        await expect(discard).toHaveCount(0);
        await context.close();
        continue;
      }

      await expect(notice).toBeVisible();
      await discard.click();

      await expect(notice).toBeHidden();
      await expect(fullNameInput).toHaveValue('');
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      await expect(page.locator('[data-message-counter]')).toHaveText(expectedCounter(0));
      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();

      // Reload confirms normalized email and CRLF message do not return.
      await page.reload();
      await expect(fullNameInput).toHaveValue('');
      await expect(emailInput).toHaveValue('');
      await expect(messageInput).toHaveValue('');
      await expect(notice).toBeHidden();
      expect(await page.evaluate(() => sessionStorage.getItem('inquiry-draft'))).toBeNull();

      await context.close();
    }
  }
});

async function withBuiltLongSubmenuFixture(
  run: (ctx: {
    fixtureSite: Awaited<ReturnType<typeof loadSite>>;
    homeUrl: string;
    locale: ReturnType<typeof homeLocale>;
    shortMenuKey: string;
    longMenuKey: string;
    lastLongLinkLabel: string;
  }) => Promise<void>,
) {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-long-submenu-fixture-'));
  let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
  try {
    stageFixtureSite(fixture);
    const baseSite = await loadSite(fixture);

    const identity = JSON.parse(readFileSync(join(fixture, 'src/site-data.json'), 'utf8'));
    writeOwnedFile(
      fixture,
      join(fixture, 'src/site-data.json'),
      JSON.stringify(
        {
          ...identity,
          name: 'Harborline Systems',
          description: 'Marine telemetry and harbour automation components.',
        },
        null,
        2,
      ),
    );

    const shortMenuKey = 'fixture-short-menu';
    const longMenuKey = 'fixture-long-menu';
    const longLinkCount = 18;
    const longExternalLinks = Array.from({ length: longLinkCount }, (_, index) => ({
      key: `entry-${index + 1}`,
      href: `https://catalog.harborline.example.invalid/item-${index + 1}`,
      external: true as const,
    }));
    const lastLongLinkLabel = `Catalog Entry ${longLinkCount}`;
    const fixtureMenus = [
      {
        key: shortMenuKey,
        groups: [{ key: 'brief', links: [{ page: 'privacy' }, { page: 'terms' }] }],
      },
      {
        key: longMenuKey,
        groups: [{ key: 'catalog', links: longExternalLinks }],
      },
    ];

    const routesPath = join(fixture, 'src/site-routes.ts');
    const routesSource = readFileSync(routesPath, 'utf8');
    const updatedRoutes = replaceExportedArrayInitializer(
      routesPath,
      routesSource,
      'navMenus',
      JSON.stringify(fixtureMenus, null, 2),
    );
    writeOwnedFile(fixture, routesPath, updatedRoutes);

    const longLinksLabels = Object.fromEntries(
      longExternalLinks.map((link, index) => [link.key, `Catalog Entry ${index + 1}`]),
    );
    for (const locale of baseSite.locales) {
      const msgPath = join(fixture, `src/content/${locale}/messages.json`);
      const messages = JSON.parse(readFileSync(msgPath, 'utf8'));
      const existingMenus =
        messages.navigation.menus && typeof messages.navigation.menus === 'object'
          ? messages.navigation.menus
          : {};
      messages.navigation.menus = {
        ...existingMenus,
        [shortMenuKey]: {
          label: 'Quick Links',
          groups: { brief: 'Overview' },
        },
        [longMenuKey]: {
          label: 'Catalog Directory',
          groups: { catalog: 'All Product Lines' },
          links: longLinksLabels,
        },
      };
      // Long suggestion copy so the language notice wraps to multiple lines even on desktop.
      if (messages.languageSuggestion?.message) {
        messages.languageSuggestion.message =
          'This Harbourline Systems regional catalogue is also available in another language with complete technical specifications, port integration guides, vessel telemetry datasheets, installation checklists, spare-parts reference tables, and regional compliance documentation prepared for engineering and procurement teams worldwide.';
      }
      writeOwnedFile(fixture, msgPath, JSON.stringify(messages, null, 2));
    }

    const build = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
      {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          PUBLIC_APP_ENV: 'experiment',
          PUBLIC_SITE_URL: 'https://example.invalid',
          ...testOfflineEnv,
        },
        ...testBuildSpawnOptions,
      },
    );
    expect(build.error).toBeUndefined();
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

    harness = await startHarness({ root: fixture });
    const fixtureSite = await loadSite(fixture);
    const locale = homeLocale(fixtureSite);
    const homeUrl = `${harness.url}${fixtureSite.pathFor(locale, 'home')}`;
    await run({
      fixtureSite,
      homeUrl,
      locale,
      shortMenuKey,
      longMenuKey,
      lastLongLinkLabel,
    });
  } finally {
    if (harness) await harness.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}

test('long submenus scroll within the viewport on desktop and no-JS mobile without regressing short menus or drawer', async ({
  page,
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'derived', 'isolated long-submenu fixture runs once');
  test.setTimeout(90_000);

  const hitTest = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return {
        inViewport:
          rect.top >= 0 &&
          rect.left >= 0 &&
          rect.bottom <= window.innerHeight + 1 &&
          rect.right <= window.innerWidth + 1,
        hit: top !== null && (el === top || el.contains(top)),
        rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        viewportHeight: window.innerHeight,
      };
    });

  await withBuiltLongSubmenuFixture(
    async ({ fixtureSite, homeUrl, locale, shortMenuKey, longMenuKey, lastLongLinkLabel }) => {
      const t = fixtureSite.messages(locale);
      const shortMenu = fixtureSite.navMenus.find((m) => m.key === shortMenuKey)!;
      const longMenu = fixtureSite.navMenus.find((m) => m.key === longMenuKey)!;
      const shortLabel = fixtureSite.menuLabels(locale, shortMenu).label;
      const longLabel = fixtureSite.menuLabels(locale, longMenu).label;
      const lastLinkName = `${lastLongLinkLabel} (${t.accessibility.opensInNewTab})`;

      // 1. Desktop 1100x530 and 1100x320: long menu scrolls within viewport; short menu stays natural.
      for (const viewport of [
        { width: 1100, height: 530 },
        { width: 1100, height: 320 },
      ]) {
        await page.setViewportSize(viewport);
        await page.goto(homeUrl);
        await dismissConsent(page, fixtureSite);

        const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
        const longTrigger = nav.getByRole('button', { name: longLabel, exact: true });
        const longPanel = page.locator(`#${await longTrigger.getAttribute('aria-controls')}`);
        const shortTrigger = nav.getByRole('button', { name: shortLabel, exact: true });
        const shortPanel = page.locator(`#${await shortTrigger.getAttribute('aria-controls')}`);
        const shortInner = shortPanel.locator('.nav-panel-inner');

        // Pointer hover opens the long submenu and preserves hover bridge (::before) and backdrop (::after).
        await longTrigger.hover();
        await expect(longPanel).toBeVisible();
        const panelMetrics = await longPanel.evaluate((panelEl) => {
          const inner = panelEl.querySelector<HTMLElement>('.nav-panel-inner')!;
          const panelRect = panelEl.getBoundingClientRect();
          const beforeHeight = parseFloat(getComputedStyle(panelEl, '::before').height);
          const afterAlpha = window.rgba(getComputedStyle(panelEl, '::after').backgroundColor)[3]!;
          return {
            panelBottom: panelRect.bottom,
            viewportHeight: window.innerHeight,
            scrollHeight: inner.scrollHeight,
            clientHeight: inner.clientHeight,
            beforeHeight,
            afterAlpha,
          };
        });
        expect(
          panelMetrics.panelBottom,
          `desktop ${viewport.width}x${viewport.height} panel fits in viewport`,
        ).toBeLessThanOrEqual(panelMetrics.viewportHeight + 1);
        expect(
          panelMetrics.scrollHeight,
          `desktop ${viewport.width}x${viewport.height} long menu scrolls`,
        ).toBeGreaterThan(panelMetrics.clientHeight);
        expect(panelMetrics.beforeHeight).toBeGreaterThanOrEqual(16);
        expect(Math.abs(panelMetrics.afterAlpha - 128)).toBeLessThanOrEqual(1);

        // Close hover panel by moving pointer outside the nav menu, then test keyboard flow.
        await page.mouse.move(5, 5);
        await expect(longPanel).toBeHidden();
        await longTrigger.focus();
        await page.keyboard.press('ArrowDown');
        await expect(longPanel).toBeVisible();
        const links = longPanel.getByRole('link');
        await expect(links.first()).toBeFocused();
        await page.keyboard.press('End');
        const lastLink = longPanel.getByRole('link', { name: lastLinkName, exact: true });
        await expect(lastLink).toBeFocused();

        const lastLinkState = await lastLink.evaluate((el) => {
          const inner = el.closest<HTMLElement>('.nav-panel-inner')!;
          const innerRect = inner.getBoundingClientRect();
          const linkRect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const outlineExtent =
            (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0);
          return {
            scrollTop: inner.scrollTop,
            outlineNotClipped:
              linkRect.left - outlineExtent >= innerRect.left - 1 &&
              linkRect.right + outlineExtent <= innerRect.right + 1 &&
              linkRect.top - outlineExtent >= innerRect.top - 1 &&
              linkRect.bottom + outlineExtent <= innerRect.bottom + 1,
          };
        });
        expect(
          lastLinkState.scrollTop,
          `desktop ${viewport.width}x${viewport.height} scrolled to last link`,
        ).toBeGreaterThan(0);
        expect(
          lastLinkState.outlineNotClipped,
          `desktop ${viewport.width}x${viewport.height} focus outline not clipped`,
        ).toBe(true);

        const lastHit = await hitTest(lastLink);
        expect(
          lastHit.inViewport,
          `desktop ${viewport.width}x${viewport.height} last link in viewport`,
        ).toBe(true);
        expect(lastHit.hit, `desktop ${viewport.width}x${viewport.height} last link hit test`).toBe(
          true,
        );

        await page.keyboard.press('Escape');
        await expect(longPanel).toBeHidden();
        await expect(longTrigger).toBeFocused();

        // Tab through panel: opening via Enter and pressing End then Tab leaves nav and closes panel.
        await page.keyboard.press('Enter');
        await expect(longPanel).toBeVisible();
        await page.keyboard.press('End');
        await expect(lastLink).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(longPanel).toBeHidden();

        // Short menu keeps natural height without forcing a scrollbar.
        await shortTrigger.click();
        await expect(shortPanel).toBeVisible();
        const shortMetrics = await shortInner.evaluate((inner) => ({
          scrollHeight: inner.scrollHeight,
          clientHeight: inner.clientHeight,
          panelBottom: inner.closest('.nav-panel')!.getBoundingClientRect().bottom,
        }));
        expect(
          shortMetrics.scrollHeight,
          `desktop ${viewport.width}x${viewport.height} short menu needs no scroll`,
        ).toBeLessThanOrEqual(shortMetrics.clientHeight + 1);
        expect(shortMetrics.panelBottom).toBeLessThan(viewport.height);
        await page.keyboard.press('Escape');
        await expect(shortPanel).toBeHidden();
      }

      // 2. Desktop 1100x530 with wrapped language suggestion bar visible at scrollY = 0.
      const altLocale = secondLocale(fixtureSite);
      if (altLocale) {
        await page.setViewportSize({ width: 1100, height: 530 });
        await page.goto(homeUrl);
        await page.evaluate((lang) => {
          localStorage.setItem('preferred-locale', lang);
          localStorage.setItem(
            'cookie-consent',
            JSON.stringify({ v: 1, analytics: false, advertising: false }),
          );
        }, altLocale);
        await page.reload();

        const notice = page.locator(`[data-language-suggestion="${altLocale}"]`);
        await expect(notice).toBeVisible();
        const noticeBox = (await notice.boundingBox())!;
        expect(noticeBox.height, 'wrapped language notice height').toBeGreaterThan(50);

        const nav = page.getByRole('navigation', { name: t.accessibility.mainNavigation });
        const longTrigger = nav.getByRole('button', { name: longLabel, exact: true });
        const longPanel = page.locator(`#${await longTrigger.getAttribute('aria-controls')}`);
        await longTrigger.focus();
        await page.keyboard.press('ArrowDown');
        await expect(longPanel).toBeVisible();
        await page.keyboard.press('End');

        const lastLink = longPanel.getByRole('link', { name: lastLinkName, exact: true });
        await expect(lastLink).toBeFocused();
        const panelBottom = await longPanel.evaluate((el) => el.getBoundingClientRect().bottom);
        expect(panelBottom, 'panel fits below wrapped language notice').toBeLessThanOrEqual(
          530 + 1,
        );
        const lastHit = await hitTest(lastLink);
        expect(lastHit.inViewport, 'last link in viewport below wrapped notice').toBe(true);
        expect(lastHit.hit, 'last link hit test below wrapped notice').toBe(true);
        await page.keyboard.press('Escape');
        await expect(longPanel).toBeHidden();
      }

      // 3. Native no-JS mobile fallback: 320x568 at 20px user font size and 568x320 landscape.
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const noJsPage = await noJsContext.newPage();
        const cdp = await noJsContext.newCDPSession(noJsPage);

        for (const scenario of [
          { name: '320x568 @20px', width: 320, height: 568, fontSize: 20 },
          { name: '568x320 landscape', width: 568, height: 320, fontSize: 16 },
        ]) {
          await cdp.send('Page.setFontSizes', { fontSizes: { standard: scenario.fontSize } });
          await noJsPage.setViewportSize({ width: scenario.width, height: scenario.height });
          await noJsPage.goto(homeUrl);

          const fallbackSummary = noJsPage
            .getByRole('banner')
            .locator('[data-mobile-fallback] > summary');
          await fallbackSummary.click();
          const fallbackPanel = noJsPage.locator('[data-mobile-fallback-panel]');
          await expect(fallbackPanel).toBeVisible();

          const longGroupSummary = fallbackPanel.locator('details.mobile-group > summary', {
            hasText: longLabel,
          });
          await longGroupSummary.click();

          const fallbackMetrics = await fallbackPanel.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return {
              bottom: rect.bottom,
              viewportHeight: window.innerHeight,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
            };
          });
          expect(
            fallbackMetrics.bottom,
            `no-JS ${scenario.name} fallback panel fits in viewport`,
          ).toBeLessThanOrEqual(fallbackMetrics.viewportHeight + 1);
          expect(
            fallbackMetrics.scrollHeight,
            `no-JS ${scenario.name} fallback panel scrolls`,
          ).toBeGreaterThan(fallbackMetrics.clientHeight);
          expect(fallbackMetrics.overflowX, `no-JS ${scenario.name} no horizontal overflow`).toBe(
            false,
          );

          const lastNoJsLink = fallbackPanel.getByRole('link', {
            name: lastLinkName,
            exact: true,
          });
          await lastNoJsLink.scrollIntoViewIfNeeded();
          const lastLinkHit = await hitTest(lastNoJsLink);
          expect(lastLinkHit.inViewport, `no-JS ${scenario.name} last link in viewport`).toBe(true);
          expect(lastLinkHit.hit, `no-JS ${scenario.name} last link hit test`).toBe(true);

          const mobileCta = fallbackPanel.getByRole('link', {
            name: t.navigation.contactSales,
            exact: true,
          });
          await mobileCta.scrollIntoViewIfNeeded();
          const ctaHit = await hitTest(mobileCta);
          expect(ctaHit.inViewport, `no-JS ${scenario.name} CTA in viewport`).toBe(true);
          expect(ctaHit.hit, `no-JS ${scenario.name} CTA hit test`).toBe(true);
        }
      } finally {
        await noJsContext.close();
      }

      // 4. JS-on .drawer regression on 320x568.
      await page.setViewportSize({ width: 320, height: 568 });
      await page.goto(homeUrl);
      await dismissConsent(page, fixtureSite);
      await page.getByRole('button', { name: t.accessibility.openMenu, exact: true }).click();
      const drawer = page.getByRole('dialog', { name: t.accessibility.mobileNavigation });
      await expect(drawer).toBeVisible();
      const drawerGroup = drawer.locator('details.mobile-group', {
        has: page.locator('summary', { hasText: longLabel }),
      });
      await drawerGroup.locator('summary').click();
      const drawerLastLink = drawer.getByRole('link', { name: lastLinkName, exact: true });
      await drawerLastLink.scrollIntoViewIfNeeded();
      const drawerLastHit = await hitTest(drawerLastLink);
      expect(drawerLastHit.inViewport, 'JS drawer last link in viewport').toBe(true);
      expect(drawerLastHit.hit, 'JS drawer last link hit test').toBe(true);
      const drawerCta = drawer.getByRole('link', { name: t.navigation.contactSales, exact: true });
      await drawerCta.scrollIntoViewIfNeeded();
      const drawerCtaHit = await hitTest(drawerCta);
      expect(drawerCtaHit.inViewport, 'JS drawer CTA in viewport').toBe(true);
      expect(drawerCtaHit.hit, 'JS drawer CTA hit test').toBe(true);
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();

      // 5. Print media hides desktop and mobile nav chrome cleanly.
      await page.emulateMedia({ media: 'print' });
      await expect(page.locator('.header-nav')).toBeHidden();
      await expect(page.locator('.mobile-menu')).toBeHidden();
      await page.emulateMedia({ media: 'screen' });
    },
  );
});

test('inquiry form does not flag untouched empty fields on blur, validates interacted/autofilled/submitted/rejected values, and resets cleanly', async ({
  page,
  site,
}) => {
  for (const locale of site.locales) {
    const f = form(site, locale);
    const fullName = page.getByLabel(f.fullName, { exact: true });
    const email = page.getByLabel(f.email, { exact: true });
    const message = page.getByLabel(messageLabel(site, locale), { exact: true });
    const fullNameError = page.locator('#fullName-error');
    const emailError = page.locator('#email-error');
    const messageError = page.locator('#message-error');
    const submit = page.getByRole('button', { name: f.submit, exact: true });
    const status = page.locator('[data-form-status]');

    await page.goto(contactPath(site, locale));
    await dismissConsent(page, site);
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();

    // 1. Real keyboard Tab through untouched empty required fields produces zero fresh errors.
    await fullName.focus();
    await page.keyboard.press('Tab');
    await expect(email).toBeFocused();
    await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeHidden();
    await expect(fullNameError).toHaveText('');

    await page.keyboard.press('Tab');
    await expect(message).toBeFocused();
    await expect(email).not.toHaveAttribute('aria-invalid', 'true');
    await expect(emailError).toBeHidden();
    await expect(emailError).toHaveText('');

    await page.keyboard.press('Tab');
    await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
    await expect(email).not.toHaveAttribute('aria-invalid', 'true');
    await expect(message).not.toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeHidden();
    await expect(emailError).toBeHidden();
    await expect(messageError).toBeHidden();

    // 2. Autofill-like non-empty programmatic change (without input/change) validates on blur.
    await email.evaluate((el: HTMLInputElement) => {
      el.value = 'autofill-invalid';
    });
    await email.focus();
    await page.keyboard.press('Tab');
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(emailError).toBeVisible();
    await expect(emailError).toHaveText(f.errors.email.invalid);

    // Correcting the error clears it immediately.
    await email.fill('autofill.valid@example.test');
    await expect(email).not.toHaveAttribute('aria-invalid', 'true');
    await expect(emailError).toBeHidden();

    // 3. Edit-to-empty after interaction + blur validates immediately.
    await email.clear();
    await email.press('Tab');
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(emailError).toBeVisible();
    await expect(emailError).toHaveText(f.errors.email.required);

    // Malformed edit (whitespace-only) + blur validates immediately, and valid edit clears it.
    await fullName.fill('   ');
    await fullName.press('Tab');
    await expect(fullName).toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeVisible();
    await expect(fullNameError).toHaveText(f.errors.fullName.required);

    await fullName.fill('Recovered Buyer');
    await email.fill('recovered.local@example.test');
    await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
    await expect(email).not.toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeHidden();
    await expect(emailError).toBeHidden();

    // 4. Invalid local submission validates all fields and focuses the first invalid control.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await submit.click();
    await expect(fullName).toHaveAttribute('aria-invalid', 'true');
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(fullNameError).toBeVisible();
    await expect(fullNameError).toHaveText(f.errors.fullName.required);
    await expect(emailError).toBeVisible();
    await expect(emailError).toHaveText(f.errors.email.required);
    await expect(fullName).toBeFocused();
    await expect(status).toContainText(f.errors.fieldSummary);

    // 5. Server-rejected value keeps error on unedited blur, clears on edit, succeeds on re-submit,
    // and resetting after success restores clean untouched blur behavior.
    let posts = 0;
    const actionRoute = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      posts += 1;
      if (posts === 1) {
        const payload = route.request().postDataJSON() as Record<string, unknown>;
        await route.continue({
          postData: JSON.stringify({ ...payload, email: '+rejected@example.test' }),
        });
        return;
      }
      await route.continue();
    };
    await page.route('**/_actions/inquiry', actionRoute);
    try {
      await fullName.fill('Lifecycle Buyer');
      await email.fill('first.attempt@example.test');
      await submit.click();
      await expect(email).toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeVisible();
      await expect(emailError).toHaveText(f.errors.email.invalid);
      await expect(email).toBeFocused();

      // Unedited blur keeps the server-rejected error.
      await email.press('Tab');
      await expect(email).toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeVisible();
      await expect(emailError).toHaveText(f.errors.email.invalid);

      // Valid edit clears error; manual re-submit succeeds and resets the form.
      await email.fill('second.attempt@example.test');
      await expect(email).not.toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeHidden();
      await page.getByRole('button', { name: '[Test] Complete verification', exact: true }).click();
      await submit.click();
      await expect(status).toContainText('INQ-');
      await expect(fullName).toHaveValue('');
      await expect(email).toHaveValue('');
      expect(posts).toBe(2);

      // After reset, tabbing through untouched empty fields must not trigger errors.
      await fullName.focus();
      await page.keyboard.press('Tab');
      await expect(email).toBeFocused();
      await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
      await expect(fullNameError).toBeHidden();
      await page.keyboard.press('Tab');
      await expect(message).toBeFocused();
      await expect(email).not.toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeHidden();
    } finally {
      await page.unroute('**/_actions/inquiry', actionRoute);
    }

    // 6. Full draft discard clears interactedFields and resets submitAttempted.
    if (f.draft) {
      await page.evaluate(() => {
        sessionStorage.setItem(
          'inquiry-draft',
          JSON.stringify({
            fullName: 'Restored Draft Buyer',
            email: 'bad-draft-email',
            message: '',
          }),
        );
      });
      await page.reload();
      await submit.click();
      await expect(email).toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeVisible();

      await page.locator('[data-draft-discard]').click();
      await expect(fullName).toHaveValue('');
      await expect(email).toHaveValue('');
      await expect(email).not.toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeHidden();
      await expect(fullName).toBeFocused();

      await page.keyboard.press('Tab');
      await expect(email).toBeFocused();
      await expect(fullName).not.toHaveAttribute('aria-invalid', 'true');
      await expect(fullNameError).toBeHidden();
      await page.keyboard.press('Tab');
      await expect(message).toBeFocused();
      await expect(email).not.toHaveAttribute('aria-invalid', 'true');
      await expect(emailError).toBeHidden();
    }
  }
});

test('inquiry form marks required fields visibly and programmatically with JS on and JS off', async ({
  page,
  browser,
  site,
  baseURL,
}) => {
  for (const locale of site.locales) {
    const f = form(site, locale);
    const url = contactPath(site, locale);

    // JS on: light, dark, and forced-colors modes.
    await page.goto(url);
    await dismissConsent(page, site);

    const fullName = page.getByLabel(f.fullName, { exact: true });
    const email = page.getByLabel(f.email, { exact: true });
    const message = page.getByLabel(messageLabel(site, locale), { exact: true });
    await expect(fullName).toHaveAttribute('id', 'fullName');
    await expect(email).toHaveAttribute('id', 'email');
    await expect(page.getByRole('textbox', { name: f.fullName, exact: true })).toHaveAttribute(
      'id',
      'fullName',
    );
    await expect(page.getByRole('textbox', { name: f.email, exact: true })).toHaveAttribute(
      'id',
      'email',
    );
    await expect(fullName).toHaveAttribute('required', '');
    await expect(email).toHaveAttribute('required', '');
    await expect(message).not.toHaveAttribute('required', '');

    const markers = [
      page.locator('.field:has(#fullName) .required-marker'),
      page.locator('.field:has(#email) .required-marker'),
    ];
    for (const marker of markers) {
      await expect(marker).toBeVisible();
      await expect(marker).toHaveText('*');
      await expect(marker).toHaveAttribute('aria-hidden', 'true');
    }
    await expect(page.locator('.field:has(#message) .required-marker')).toHaveCount(0);

    // Verify required marker text-to-background contrast in light and dark themes
    // (valid derived themes may reuse a single color that meets contrast on both surfaces).
    const measureMarkerColors = (marker: ReturnType<Page['locator']>) =>
      marker.evaluate((el) => {
        const blend = (fg: number[], bg: number[]) => {
          const alpha = fg[3]! / 255;
          return [
            fg[0]! * alpha + bg[0]! * (1 - alpha),
            fg[1]! * alpha + bg[1]! * (1 - alpha),
            fg[2]! * alpha + bg[2]! * (1 - alpha),
            255,
          ];
        };
        const layers: number[][] = [];
        for (let node: Element | null = el; node; node = node.parentElement) {
          const bg = window.rgba(getComputedStyle(node).backgroundColor);
          if (bg[3]! > 0) {
            layers.push(bg);
            if (bg[3] === 255) break;
          }
        }
        let surface = [255, 255, 255, 255];
        for (let i = layers.length - 1; i >= 0; i -= 1) {
          surface = blend(layers[i]!, surface);
        }
        const style = getComputedStyle(el);
        const rawFg = window.rgba(style.color);
        const effectiveFgAlpha = rawFg[3]! * Number(style.opacity);
        const fg = blend([rawFg[0]!, rawFg[1]!, rawFg[2]!, effectiveFgAlpha], surface);
        return { alpha: effectiveFgAlpha, fg, bg: surface };
      });

    for (const theme of ['light', 'dark'] as const) {
      await themeButton(page, site, locale, theme).click();
      await settled(page);
      for (const marker of markers) {
        const metrics = await measureMarkerColors(marker);
        expect(metrics.alpha, `${locale} ${theme} marker alpha`).toBeGreaterThan(0);
        expect(
          contrastRatio(metrics.fg, metrics.bg),
          `${locale} ${theme} marker contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    await page.emulateMedia({ forcedColors: 'active' });
    for (const marker of markers) {
      const forcedColor = await marker.evaluate((el) => getComputedStyle(el).color);
      expect(forcedColor).not.toBe('rgba(0, 0, 0, 0)');
    }
    await page.emulateMedia({ forcedColors: 'none' });

    // JS off: required controls stay visibly and programmatically marked, and <noscript> stays intact.
    const noJsContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const noJsPage = await noJsContext.newPage();
      await noJsPage.goto(new URL(url, baseURL).toString());
      await expect(noJsPage.locator('.fallback')).toBeVisible();
      await expect(noJsPage.locator('.fallback')).toContainText(f.noJsExplanation);

      const noJsFullName = noJsPage.getByLabel(f.fullName, { exact: true });
      const noJsEmail = noJsPage.getByLabel(f.email, { exact: true });
      await expect(noJsFullName).toHaveAttribute('required', '');
      await expect(noJsEmail).toHaveAttribute('required', '');

      for (const fieldId of ['fullName', 'email']) {
        const marker = noJsPage.locator(`.field:has(#${fieldId}) .required-marker`);
        await expect(marker).toBeVisible();
        await expect(marker).toHaveText('*');
        await expect(marker).toHaveAttribute('aria-hidden', 'true');
      }
    } finally {
      await noJsContext.close();
    }
  }
});
