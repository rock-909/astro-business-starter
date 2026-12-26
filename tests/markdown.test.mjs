import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { loadSite, testBuildEnv } from './site-config.mjs';

const decodeHtml = (text) =>
  text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function loadParser() {
  const server = await createServer({
    root: process.cwd(),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    return await server.ssrLoadModule('/src/components/content/static-markdown-blocks.ts');
  } finally {
    await server.close();
  }
}

test('parseStaticMarkdownBlocks preserves raw bold syntax for InlineMarkdown', async () => {
  const { parseStaticMarkdownBlocks } = await loadParser();
  const blocks = parseStaticMarkdownBlocks(
    [
      '## Overview',
      '',
      '**Important notice**',
      '',
      '**Note:** review our **privacy policy**',
      '',
      '****',
    ].join('\n'),
  );
  assert.deepEqual(blocks, [
    { kind: 'heading', level: 'h2', displayText: 'Overview', id: 'overview' },
    { kind: 'paragraph', text: '**Important notice**' },
    { kind: 'paragraph', text: '**Note:** review our **privacy policy**' },
    { kind: 'paragraph', text: '****' },
  ]);
});

test('rendered static markdown handles multi-bold paragraphs, ****, and external link cues', async () => {
  const checkout = resolve('.');
  const { locales, pages, localizedPath, messages } = await loadSite(checkout);
  const contactPath = pages.find(({ key }) => key === 'contact')?.path ?? '/contact';
  const fixtureMarkdown = [
    '## Markdown fixture',
    '',
    '**Direct workshop support.**',
    '',
    '**Note:** review our **privacy policy** before ordering.',
    '',
    '****',
    '',
    `[Ask for a quote](${contactPath}). See [WRAS guidance](https://www.wrasapprovals.co.uk/) and **[Product datasheet](https://catalogue.northwind.example.com/datasheet)**.`,
  ].join('\n');

  const fixture = mkdtempSync(join(tmpdir(), 'astro-markdown-'));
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

    const routeDir = join(fixture, 'src/pages/markdown-fixture');
    mkdirSync(routeDir, { recursive: true });
    writeFileSync(
      join(routeDir, '[locale].astro'),
      [
        '---',
        "import StaticContent from '../../components/content/StaticContent.astro';",
        "import { locales, type Locale } from '../../site';",
        'export const prerender = true;',
        'export function getStaticPaths() {',
        '  return locales.map((locale) => ({ params: { locale }, props: { locale } }));',
        '}',
        'const { locale } = Astro.props as { locale: Locale };',
        `const content = ${JSON.stringify(fixtureMarkdown)};`,
        '---',
        '<StaticContent content={content} locale={locale} />',
        '',
      ].join('\n'),
    );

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
      const file = join('markdown-fixture', locale, 'index.html');
      const html = readFileSync(join(fixture, 'dist/client', file), 'utf8');
      const newTab = messages(locale).accessibility.opensInNewTab;
      const expectedInternalHref = localizedPath(locale, contactPath);

      // Whole-paragraph bold renders inside a single <strong>.
      assert.match(html, /<p>\s*<strong>Direct workshop support\.<\/strong>\s*<\/p>/, file);

      // Multi-bold paragraph renders separate <strong> spans with no literal ** and no nested <strong>.
      assert.match(
        html,
        /<p>\s*<strong>Note:<\/strong> review our <strong>privacy policy<\/strong> before ordering\.\s*<\/p>/,
        file,
      );
      assert.doesNotMatch(html, /<strong>[^<]*<strong>/, file);

      // Degenerate **** stays plain text instead of producing an empty <strong>.
      assert.match(html, /<p>\s*\*\*\*\*\s*<\/p>/, file);
      assert.doesNotMatch(html, /<strong>\s*<\/strong>/, file);

      // Internal link stays in-tab with localized path, no external arrow, no opensInNewTab, and no trailing space.
      const internal = html.match(
        new RegExp(
          `<a class="text-link" href="${escapeRegExp(expectedInternalHref)}"[^>]*>([\\s\\S]*?)</a>`,
        ),
      );
      assert.ok(internal, `${file} links ${expectedInternalHref}`);
      assert.doesNotMatch(internal[0], /target="_blank"/, file);
      assert.doesNotMatch(internal[1], /↗/, file);
      assert.doesNotMatch(internal[1], new RegExp(escapeRegExp(newTab)), file);
      assert.equal(
        internal[1],
        'Ask for a quote',
        `${file} internal link text has no trailing space`,
      );

      // Both normal and bold external links render ↗ and announce opensInNewTab.
      const assertExternal = (href, label) => {
        const link = html.match(
          new RegExp(`<a [^>]*href="${escapeRegExp(href)}"[^>]*>([\\s\\S]*?)</a>`),
        );
        assert.ok(link, `${file} links ${href}`);
        assert.match(link[0], /target="_blank"/, file);
        assert.match(link[0], /rel="noopener noreferrer"/, file);
        assert.match(link[1], /<span aria-hidden="true">↗<\/span>/, file);
        const spoken = decodeHtml(
          link[1].replace(/<span aria-hidden="true">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, ''),
        )
          .replace(/\s+/g, ' ')
          .trim();
        assert.equal(spoken, `${label} (${newTab})`, `${file} ${href}`);
      };

      assertExternal('https://www.wrasapprovals.co.uk/', 'WRAS guidance');
      assertExternal('https://catalogue.northwind.example.com/datasheet', 'Product datasheet');

      // Bold external link keeps its <strong> wrapper around the anchor.
      assert.match(
        html,
        /<strong>\s*<a [^>]*href="https:\/\/catalogue\.northwind\.example\.com\/datasheet"[^>]*>[\s\S]*?<\/a>\s*<\/strong>/,
        file,
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
