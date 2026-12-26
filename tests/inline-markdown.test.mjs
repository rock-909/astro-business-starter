import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { loadSite, testBuildEnv } from './site-config.mjs';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function loadInlineMarkdown() {
  const server = await createServer({
    root: process.cwd(),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    return await server.ssrLoadModule('/src/components/content/inline-markdown.ts');
  } finally {
    await server.close();
  }
}

test('resolveInlineLink distinguishes registered dotted routes from static files and supports #anchors', async () => {
  const { resolveInlineLink } = await loadInlineMarkdown();
  const { locales, defaultLocale, localizedPath } = await loadSite('.');
  const nonDefault = locales.find((locale) => locale !== defaultLocale);
  const registeredPages = [
    { path: '/' },
    { path: '/contact' },
    { path: '/products/sample.v2' },
    { path: '/docs/release.2026.1' },
  ];

  // Default locale keeps registered dotted routes unprefixed.
  assert.deepEqual(resolveInlineLink('/products/sample.v2', defaultLocale, registeredPages), {
    href: '/products/sample.v2',
    external: false,
  });

  if (nonDefault) {
    // B39: registered dotted routes localize properly on non-default locales.
    assert.deepEqual(resolveInlineLink('/products/sample.v2', nonDefault, registeredPages), {
      href: localizedPath(nonDefault, '/products/sample.v2'),
      external: false,
    });
    assert.deepEqual(
      resolveInlineLink('/products/sample.v2?topic=valve#specs', nonDefault, registeredPages),
      {
        href: localizedPath(nonDefault, '/products/sample.v2?topic=valve#specs'),
        external: false,
      },
    );
    assert.deepEqual(resolveInlineLink('/products/sample.v2/', nonDefault, registeredPages), {
      href: localizedPath(nonDefault, '/products/sample.v2/'),
      external: false,
    });
    assert.deepEqual(resolveInlineLink('/docs/release.2026.1', nonDefault, registeredPages), {
      href: localizedPath(nonDefault, '/docs/release.2026.1'),
      external: false,
    });

    // Already-localized paths (dotted or plain) are never double-prefixed.
    const prefixedDotted = localizedPath(nonDefault, '/products/sample.v2?topic=quote#specs');
    assert.deepEqual(resolveInlineLink(prefixedDotted, nonDefault, registeredPages), {
      href: prefixedDotted,
      external: false,
    });

    // Real static files (unregistered dotted paths) stay non-localized.
    assert.deepEqual(resolveInlineLink('/files/brochure.pdf', nonDefault, registeredPages), {
      href: '/files/brochure.pdf',
      external: false,
    });
    assert.deepEqual(
      resolveInlineLink('/downloads/spec.v2.pdf?v=2#page=1', nonDefault, registeredPages),
      {
        href: '/downloads/spec.v2.pdf?v=2#page=1',
        external: false,
      },
    );

    // Standard registered routes preserve query and hash.
    assert.deepEqual(
      resolveInlineLink('/contact?topic=sales#contact-methods', nonDefault, registeredPages),
      {
        href: localizedPath(nonDefault, '/contact?topic=sales#contact-methods'),
        external: false,
      },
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
      assert.deepEqual(
        resolveInlineLink(anchor, locale, registeredPages),
        { href: anchor, external: false },
        `${locale} ${anchor}`,
      );
    }
  }

  // External http(s) links stay external.
  assert.deepEqual(resolveInlineLink('https://example.com/docs', defaultLocale, registeredPages), {
    href: 'https://example.com/docs',
    external: true,
  });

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
      resolveInlineLink(invalid, defaultLocale, registeredPages),
      undefined,
      `should reject ${JSON.stringify(invalid)}`,
    );
  }
});

test('rendered InlineMarkdown localizes registered dotted routes, preserves static PDFs, and renders #anchor links', async () => {
  const checkout = resolve('.');
  const { locales, defaultLocale, localizedPath } = await loadSite(checkout);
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

    // Register a dotted route in the fixture's real route registry.
    const routesPath = join(fixture, 'src/site-routes.ts');
    const originalRoutes = readFileSync(routesPath, 'utf8');
    const updatedRoutes = originalRoutes.replace(
      /^( *\{ key: 'terms'.*\n)/m,
      `$1  { key: 'sample-v2', path: '/products/sample.v2', kind: 'content', sitemap: true },\n`,
    );
    assert.notEqual(updatedRoutes, originalRoutes, 'could not register dotted route in fixture');
    writeFileSync(routesPath, updatedRoutes);

    const prefixedSampleHref = nonDefault
      ? localizedPath(nonDefault, '/products/sample.v2?prefixed=1#overview')
      : '/products/sample.v2?prefixed=1#overview';

    for (const locale of locales) {
      writeFileSync(
        join(fixture, `src/content/${locale}/sample-v2.ts`),
        `export default ${JSON.stringify(
          {
            metadata: {
              title: `Sample v2 (${locale})`,
              updatedAt: '2026-10-01',
              seo: { title: `Sample v2 (${locale})`, description: 'Sample v2 product specs' },
              faq: [{ question: 'How is v2 supplied?', answer: 'Tested to ISO standards.' }],
            },
            content: [
              '## Overview {#overview}',
              '',
              `Visit [Sample v2](/products/sample.v2), [Sample v2 specs](/products/sample.v2?topic=valve#overview), and [Prefixed sample](${prefixedSampleHref}).`,
              '',
              'Download [Brochure](/files/brochure.pdf) or [Spec sheet](/downloads/spec.v2.pdf?v=2#page=1).',
              '',
              'Jump to [FAQ](#page-faq), [Overview](#overview), or **[Bold FAQ](#page-faq)**.',
              '',
              'Unsafe links stay text: [Empty](#), [Double](##faq), [Proto](javascript:alert(1)), [Bad anchor](#javascript:alert(1)).',
              '',
              'External reference: [External docs](https://example.com/docs).',
            ].join('\n'),
          },
          null,
          2,
        )};\n`,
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
      const routePath = localizedPath(locale, '/products/sample.v2').slice(1);
      const html = readFileSync(join(fixture, 'dist/client', routePath, 'index.html'), 'utf8');

      // B39: registered dotted routes localize properly on non-default locales.
      const expectedSample = localizedPath(locale, '/products/sample.v2');
      const expectedSampleQuery = localizedPath(locale, '/products/sample.v2?topic=valve#overview');
      assert.match(
        html,
        new RegExp(`<a class="text-link" href="${escapeRegExp(expectedSample)}">Sample v2</a>`),
        `${locale} dotted route`,
      );
      assert.match(
        html,
        new RegExp(
          `<a class="text-link" href="${escapeRegExp(expectedSampleQuery)}">Sample v2 specs</a>`,
        ),
        `${locale} dotted route with query/hash`,
      );
      assert.match(
        html,
        new RegExp(
          `<a class="text-link" href="${escapeRegExp(prefixedSampleHref)}">Prefixed sample</a>`,
        ),
        `${locale} already-localized dotted route`,
      );

      // Static files keep non-localized paths.
      assert.match(
        html,
        /<a class="text-link" href="\/files\/brochure\.pdf">Brochure<\/a>/,
        `${locale} static PDF`,
      );
      assert.match(
        html,
        /<a class="text-link" href="\/downloads\/spec\.v2\.pdf\?v=2#page=1">Spec sheet<\/a>/,
        `${locale} dotted static PDF`,
      );

      // B63: in-page #anchor links render as native same-page jumps without target/rel or locale prefix.
      assert.match(
        html,
        /<a class="text-link" href="#page-faq">FAQ<\/a>/,
        `${locale} #page-faq anchor`,
      );
      assert.match(
        html,
        /<a class="text-link" href="#overview">Overview<\/a>/,
        `${locale} #overview anchor`,
      );
      assert.match(
        html,
        /<strong>\s*<a class="text-link" href="#page-faq">Bold FAQ<\/a>\s*<\/strong>/,
        `${locale} bold #page-faq anchor`,
      );

      // Unsafe / invalid links remain plain text, not <a> tags.
      assert.match(
        html,
        /Unsafe links stay text: \[Empty\]\(#\), \[Double\]\(##faq\), \[Proto\]\(javascript:alert\(1\)\), \[Bad anchor\]\(#javascript:alert\(1\)\)\./,
        `${locale} unsafe links stay literal text`,
      );

      // External links retain target="_blank" and rel="noopener noreferrer".
      assert.match(
        html,
        /<a class="text-link" href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">[\s\S]*?External docs[\s\S]*?<\/a>/,
        `${locale} external link`,
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
