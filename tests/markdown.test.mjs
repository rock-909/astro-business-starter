import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';
import { derivedRoot } from './derived-site.mjs';
import { loadSite } from './site-config.mjs';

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
  const { locales, pathFor, messages } = await loadSite(derivedRoot);
  for (const locale of locales) {
    const file = join(pathFor(locale, 'about'), 'index.html').slice(1);
    const html = readFileSync(join(derivedRoot, 'dist/client', file), 'utf8');
    const newTab = messages(locale).accessibility.opensInNewTab;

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

    // Internal link stays in-tab with no external arrow, no opensInNewTab, and no trailing space.
    const internal = html.match(/<a class="text-link" href="\/contact"[^>]*>([\s\S]*?)<\/a>/);
    assert.ok(internal, `${file} links /contact`);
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
});
