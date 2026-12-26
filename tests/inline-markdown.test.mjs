import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { createServer } from 'vite';
import { loadSite, testBuildEnv } from './site-config.mjs';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeRoutePath = (pathname) =>
  pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
const markdownPage = (metadata, content) =>
  `---\n${stringifyYaml(metadata).trimEnd()}\n---\n\n${content}\n`;

function collectPublicPaths(dir, prefix = '', out = new Set()) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) collectPublicPaths(join(dir, entry.name), rel, out);
    else out.add(normalizeRoutePath(rel));
  }
  return out;
}

function pickUnusedKey(base, usedKeys) {
  let candidate = base;
  let suffix = 2;
  while (usedKeys.has(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  usedKeys.add(candidate);
  return candidate;
}

function pickUnusedDottedPath(dir, stem, ext, usedPaths, locales, localizedPath) {
  let candidate = `${dir}/${stem}.${ext}`;
  let suffix = 2;
  const conflicts = (path) =>
    usedPaths.has(normalizeRoutePath(path)) ||
    locales.some((locale) => usedPaths.has(normalizeRoutePath(localizedPath(locale, path))));
  while (conflicts(candidate)) {
    candidate = `${dir}/${stem}-${suffix++}.${ext}`;
  }
  usedPaths.add(normalizeRoutePath(candidate));
  for (const locale of locales) {
    usedPaths.add(normalizeRoutePath(localizedPath(locale, candidate)));
  }
  return candidate;
}

async function loadRehypeContent() {
  const server = await createServer({
    root: process.cwd(),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    return await server.ssrLoadModule('/src/lib/rehype-content.ts');
  } finally {
    await server.close();
  }
}

test('resolveMarkdownHref distinguishes registered dotted routes from static files and supports #anchors', async () => {
  const { resolveMarkdownHref } = await loadRehypeContent();
  const { locales, defaultLocale, localizedPath } = await loadSite('.');
  const nonDefault = locales.find((locale) => locale !== defaultLocale);
  const registeredPages = [
    { path: '/' },
    { path: '/contact' },
    { path: '/products/sample.v2' },
    { path: '/docs/release.2026.1' },
    { path: '/docs/datasheet.pdf' },
  ];

  // Default locale keeps registered dotted routes unprefixed.
  assert.equal(
    resolveMarkdownHref('/products/sample.v2', defaultLocale, registeredPages),
    '/products/sample.v2',
  );
  assert.equal(
    resolveMarkdownHref('/docs/datasheet.pdf', defaultLocale, registeredPages),
    '/docs/datasheet.pdf',
  );

  if (nonDefault) {
    // B39: registered dotted routes (including static-looking pages) localize properly on non-default locales.
    assert.equal(
      resolveMarkdownHref('/products/sample.v2', nonDefault, registeredPages),
      localizedPath(nonDefault, '/products/sample.v2'),
    );
    assert.equal(
      resolveMarkdownHref('/products/sample.v2?topic=valve#specs', nonDefault, registeredPages),
      localizedPath(nonDefault, '/products/sample.v2?topic=valve#specs'),
    );
    assert.equal(
      resolveMarkdownHref('/products/sample.v2/', nonDefault, registeredPages),
      localizedPath(nonDefault, '/products/sample.v2/'),
    );
    assert.equal(
      resolveMarkdownHref('/docs/release.2026.1', nonDefault, registeredPages),
      localizedPath(nonDefault, '/docs/release.2026.1'),
    );
    assert.equal(
      resolveMarkdownHref('/docs/datasheet.pdf?rev=3#specs', nonDefault, registeredPages),
      localizedPath(nonDefault, '/docs/datasheet.pdf?rev=3#specs'),
    );

    // Already-localized paths (dotted or plain) are never double-prefixed.
    const prefixedDotted = localizedPath(nonDefault, '/products/sample.v2?topic=quote#specs');
    assert.equal(resolveMarkdownHref(prefixedDotted, nonDefault, registeredPages), prefixedDotted);

    // Real static files (unregistered dotted paths) stay non-localized.
    assert.equal(
      resolveMarkdownHref('/files/brochure.pdf', nonDefault, registeredPages),
      '/files/brochure.pdf',
    );
    assert.equal(
      resolveMarkdownHref('/downloads/spec.v2.pdf?v=2#page=1', nonDefault, registeredPages),
      '/downloads/spec.v2.pdf?v=2#page=1',
    );

    // Standard registered routes preserve query and hash.
    assert.equal(
      resolveMarkdownHref('/contact?topic=sales#contact-methods', nonDefault, registeredPages),
      localizedPath(nonDefault, '/contact?topic=sales#contact-methods'),
    );
  }

  // B63: valid in-page #anchor links render as native same-page jumps (not external, not localized).
  for (const locale of locales) {
    for (const anchor of [
      '#page-faq',
      '#overview',
      '#contact-methods',
      '#section_2',
      '#常见问题',
    ]) {
      assert.equal(
        resolveMarkdownHref(anchor, locale, registeredPages),
        anchor,
        `${locale} ${anchor}`,
      );
    }
  }

  // External http(s) links stay as written.
  assert.equal(
    resolveMarkdownHref('https://example.com/docs', defaultLocale, registeredPages),
    'https://example.com/docs',
  );

  // Security boundaries: invalid anchors, protocols, control chars, and protocol-relative URLs are rejected.
  for (const invalid of [
    '#',
    '##double',
    '#javascript:alert(1)',
    '#a/b',
    '#a?b',
    'javascript:alert(1)',
    'data:text/html,hi',
    'mailto:sales@example.com',
    '//evil.example.com/path',
    '/bad\\path',
    '/bad\npath',
  ]) {
    assert.equal(
      resolveMarkdownHref(invalid, defaultLocale, registeredPages),
      undefined,
      `should reject ${JSON.stringify(invalid)}`,
    );
  }
});

test('rendered Content Collections pages localize registered dotted routes, preserve static PDFs, and render #anchor links', async () => {
  const checkout = resolve('.');
  const { locales, defaultLocale, localizedPath, pages: ownerPages } = await loadSite(checkout);
  const nonDefault = locales.find((locale) => locale !== defaultLocale);
  const fixture = mkdtempSync(join(tmpdir(), 'astro-inline-markdown-'));

  try {
    for (const name of [
      'src',
      'public',
      'scripts',
      'astro.config.mjs',
      'wrangler.jsonc',
      'tsconfig.json',
      'package.json',
    ]) {
      cpSync(join(checkout, name), join(fixture, name), { recursive: true });
    }
    symlinkSync(join(checkout, 'node_modules'), join(fixture, 'node_modules'), 'dir');

    // Collect every owner key, content file, registered route, and public file so fixture additions never collide.
    const usedKeys = new Set(ownerPages.map((page) => page.key));
    for (const locale of locales) {
      const contentDir = join(fixture, 'src/content/pages', locale);
      if (!existsSync(contentDir)) continue;
      for (const file of readdirSync(contentDir)) {
        if (file.endsWith('.md')) usedKeys.add(file.slice(0, -3));
        else if (file.endsWith('.mdx')) usedKeys.add(file.slice(0, -4));
      }
    }
    const usedPaths = collectPublicPaths(join(fixture, 'public'));
    for (const page of ownerPages) {
      usedPaths.add(normalizeRoutePath(page.path));
      for (const locale of locales) {
        usedPaths.add(normalizeRoutePath(localizedPath(locale, page.path)));
      }
    }

    const dottedKey = pickUnusedKey('sample-v2', usedKeys);
    const dottedPath = pickUnusedDottedPath(
      '/products',
      'sample',
      'v2',
      usedPaths,
      locales,
      localizedPath,
    );
    const staticLookingKey = pickUnusedKey('datasheet-pdf', usedKeys);
    const staticLookingPath = pickUnusedDottedPath(
      '/docs',
      'datasheet',
      'pdf',
      usedPaths,
      locales,
      localizedPath,
    );
    const unregisteredPdfPath = pickUnusedDottedPath(
      '/files',
      'brochure',
      'pdf',
      usedPaths,
      locales,
      localizedPath,
    );
    const unregisteredDottedPdfPath = pickUnusedDottedPath(
      '/downloads',
      'spec.v2',
      'pdf',
      usedPaths,
      locales,
      localizedPath,
    );

    // Wrap the owner registry without relying on src/site-routes.ts text layout.
    const routesPath = join(fixture, 'src/site-routes.ts');
    const ownerRoutesPath = join(fixture, 'src/site-routes.owner.ts');
    renameSync(routesPath, ownerRoutesPath);
    const extraPages = [
      { key: dottedKey, path: dottedPath, kind: 'content', sitemap: true },
      { key: staticLookingKey, path: staticLookingPath, kind: 'content', sitemap: true },
    ];
    writeFileSync(
      routesPath,
      [
        `import { pages as ownerPages } from './site-routes.owner.ts';`,
        `export {`,
        `  localeTable,`,
        `  locales,`,
        `  defaultLocale,`,
        `  navMenus,`,
        `  navMenuIssues,`,
        `  localizedPath,`,
        `  localeOfPath,`,
        `  unlocalizedPath,`,
        `  type Locale,`,
        `  type PageKind,`,
        `  type NavMenu,`,
        `  type NavMenuLink,`,
        `} from './site-routes.owner.ts';`,
        `export const pages = [...ownerPages, ...${JSON.stringify(extraPages)}] as const;`,
        `export type PageKey = (typeof pages)[number]['key'];`,
        '',
      ].join('\n'),
    );

    const prefixedSampleHref = nonDefault
      ? localizedPath(nonDefault, `${dottedPath}?prefixed=1#overview`)
      : `${dottedPath}?prefixed=1#overview`;

    for (const locale of locales) {
      const dottedFile = join(fixture, `src/content/pages/${locale}/${dottedKey}.md`);
      mkdirSync(dirname(dottedFile), { recursive: true });
      writeFileSync(
        dottedFile,
        markdownPage(
          {
            title: `Sample v2 (${locale})`,
            updatedAt: '2026-10-01',
            seo: { title: `Sample v2 (${locale})`, description: 'Sample v2 product specs' },
            faq: [{ question: 'How is v2 supplied?', answer: 'Tested to ISO standards.' }],
          },
          [
            '## Overview',
            '',
            `Visit [Sample v2](${dottedPath}), [Sample v2 specs](${dottedPath}?topic=valve#overview), [Datasheet page](${staticLookingPath}), [Datasheet rev](${staticLookingPath}?rev=3#specs), and [Prefixed sample](${prefixedSampleHref}).`,
            '',
            `Download [Brochure](${unregisteredPdfPath}) or [Spec sheet](${unregisteredDottedPdfPath}?v=2#page=1).`,
            '',
            'Jump to [FAQ](#page-faq), [Overview](#overview), or **[Bold FAQ](#page-faq)**.',
            '',
            'Unsafe links stripped: [Empty](#), [Double](##faq), [Proto](javascript:alert(1)), [Bad anchor](#javascript:alert(1)).',
            '',
            'External reference: [External docs](https://example.com/docs).',
          ].join('\n'),
        ),
      );
      const staticFile = join(fixture, `src/content/pages/${locale}/${staticLookingKey}.md`);
      writeFileSync(
        staticFile,
        markdownPage(
          {
            title: `Datasheet (${locale})`,
            updatedAt: '2026-10-01',
            seo: {
              title: `Datasheet (${locale})`,
              description: 'Registered static-looking page',
            },
          },
          `## Specs\n\nBack to [Sample v2](${dottedPath}).`,
        ),
      );
    }

    const result = spawnSync(
      process.execPath,
      [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build'],
      {
        cwd: fixture,
        env: {
          ...process.env,
          ...testBuildEnv,
          ASTRO_TELEMETRY_DISABLED: '1',
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_HIDE_BANNER: 'true',
          npm_config_offline: 'true',
          npm_config_update_notifier: 'false',
        },
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);

    for (const locale of locales) {
      const routePath = localizedPath(locale, dottedPath).slice(1);
      const html = readFileSync(join(fixture, 'dist/client', routePath, 'index.html'), 'utf8');
      const staticLookingRoutePath = localizedPath(locale, staticLookingPath).slice(1);
      const staticLookingHtml = readFileSync(
        join(fixture, 'dist/client', staticLookingRoutePath, 'index.html'),
        'utf8',
      );

      // B39: registered dotted routes (including static-looking registered pages) localize properly on non-default locales.
      const expectedSample = localizedPath(locale, dottedPath);
      const expectedSampleQuery = localizedPath(locale, `${dottedPath}?topic=valve#overview`);
      const expectedDatasheet = localizedPath(locale, staticLookingPath);
      const expectedDatasheetQuery = localizedPath(locale, `${staticLookingPath}?rev=3#specs`);
      assert.match(
        html,
        new RegExp(`<a href="${escapeRegExp(expectedSample)}" class="text-link">Sample v2</a>`),
        `${locale} dotted route`,
      );
      assert.match(
        html,
        new RegExp(
          `<a href="${escapeRegExp(expectedSampleQuery)}" class="text-link">Sample v2 specs</a>`,
        ),
        `${locale} dotted route with query/hash`,
      );
      assert.match(
        html,
        new RegExp(
          `<a href="${escapeRegExp(expectedDatasheet)}" class="text-link">Datasheet page</a>`,
        ),
        `${locale} static-looking registered page`,
      );
      assert.match(
        html,
        new RegExp(
          `<a href="${escapeRegExp(expectedDatasheetQuery)}" class="text-link">Datasheet rev</a>`,
        ),
        `${locale} static-looking registered page with query/hash`,
      );
      assert.match(
        staticLookingHtml,
        new RegExp(`<a href="${escapeRegExp(expectedSample)}" class="text-link">Sample v2</a>`),
        `${locale} built static-looking registered page links back to localized dotted route`,
      );
      assert.match(
        html,
        new RegExp(
          `<a href="${escapeRegExp(prefixedSampleHref)}" class="text-link">Prefixed sample</a>`,
        ),
        `${locale} already-localized dotted route`,
      );

      // Unregistered static files keep non-localized paths.
      assert.match(
        html,
        new RegExp(`<a href="${escapeRegExp(unregisteredPdfPath)}" class="text-link">Brochure</a>`),
        `${locale} static PDF`,
      );
      assert.match(
        html,
        new RegExp(
          `<a href="${escapeRegExp(`${unregisteredDottedPdfPath}?v=2#page=1`)}" class="text-link">Spec sheet</a>`,
        ),
        `${locale} dotted static PDF`,
      );

      // B63: in-page #anchor links render as native same-page jumps without target/rel or locale prefix.
      assert.match(
        html,
        /<a href="#page-faq" class="text-link">FAQ<\/a>/,
        `${locale} #page-faq anchor`,
      );
      assert.match(
        html,
        /<a href="#overview" class="text-link">Overview<\/a>/,
        `${locale} #overview anchor`,
      );
      assert.match(
        html,
        /<strong>\s*<a href="#page-faq" class="text-link">Bold FAQ<\/a>\s*<\/strong>/,
        `${locale} bold #page-faq anchor`,
      );

      // Unsafe / invalid links have href stripped.
      assert.doesNotMatch(html, /href="#"/, `${locale} empty anchor stripped`);
      assert.doesNotMatch(html, /href="##faq"/, `${locale} double hash anchor stripped`);
      assert.doesNotMatch(html, /href="javascript:/i, `${locale} javascript protocol stripped`);
      assert.doesNotMatch(html, /href="#javascript:/i, `${locale} bad anchor with colon stripped`);

      // External links retain target="_blank" and rel="noopener noreferrer".
      assert.match(
        html,
        /<a href="https:\/\/example\.com\/docs" class="text-link" target="_blank" rel="noopener noreferrer">[\s\S]*?External docs[\s\S]*?<\/a>/,
        `${locale} external link`,
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
