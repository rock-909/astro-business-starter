import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { appendExportedArrayElement, replaceExportedArrayInitializer } from './derived-site.mjs';
import { startHarness } from './harness.mjs';
import { loadSite, testBuildEnv } from './site-config.mjs';

const buildMultiMenuFixture = ({ reordered = false, omitLogo = false } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'astro-submenu-active-'));
  for (const name of [
    'src',
    'public',
    'scripts',
    'astro.config.mjs',
    'wrangler.jsonc',
    'tsconfig.json',
    'package.json',
  ]) {
    cpSync(resolve('.', name), join(dir, name), { recursive: true });
  }
  symlinkSync(resolve('.', 'node_modules'), join(dir, 'node_modules'), 'dir');

  if (omitLogo) {
    const siteDataPath = join(dir, 'src/site-data.json');
    const siteData = JSON.parse(readFileSync(siteDataPath, 'utf8'));
    if (siteData.brandAssets?.logo) delete siteData.brandAssets.logo;
    writeFileSync(siteDataPath, JSON.stringify(siteData, null, 2));
  }

  const routesPath = join(dir, 'src/site-routes.ts');
  let routesText = readFileSync(routesPath, 'utf8');

  // Add a synthetic submenu-only page without touching existing registered pages.
  const syntheticKey = 'fixture-specs';
  const baseMenus = [
    {
      key: 'section-alpha',
      groups: [
        { key: 'docs', links: [{ page: syntheticKey }, { page: 'terms' }] },
        {
          key: 'external',
          links: [{ key: 'portal', href: 'https://portal.example.invalid/', external: true }],
        },
      ],
    },
    {
      key: 'section-beta',
      groups: [{ key: 'shared', links: [{ page: 'terms' }, { page: 'home' }] }],
    },
  ];
  const menus = reordered ? [...baseMenus].reverse() : baseMenus;

  // Append synthetic page to `pages` array in site-routes.ts via TypeScript AST so comments
  // containing brackets (e.g. `// [legal] Footer pages`) or custom formatting never break insertion.
  const pagesInsert = `{ key: '${syntheticKey}', path: '/${syntheticKey}', kind: 'content', sitemap: true }`;
  routesText = appendExportedArrayElement(routesPath, routesText, 'pages', pagesInsert);
  routesText = replaceExportedArrayInitializer(
    routesPath,
    routesText,
    'navMenus',
    JSON.stringify(menus, null, 2),
  );
  writeFileSync(routesPath, routesText);

  // Add content and menu labels for every configured locale in the checkout.
  const baseSite = loadSite('.');
  return baseSite.then(async (templateSite) => {
    for (const locale of templateSite.locales) {
      const contentFile = join(dir, `src/content/${locale}/${syntheticKey}.ts`);
      if (!existsSync(contentFile)) {
        writeFileSync(
          contentFile,
          `export default ${JSON.stringify(
            {
              metadata: {
                title: `Specs (${locale})`,
                description: `Synthetic submenu-only page (${locale}).`,
                updatedAt: '2026-10-01',
                seo: { title: `Specs (${locale})`, description: `Synthetic page (${locale}).` },
              },
              content: `## Specs\n\nSynthetic submenu-only content for ${locale}.`,
            },
            null,
            2,
          )};\n`,
        );
      }
      const messagesPath = join(dir, `src/content/${locale}/messages.json`);
      const messages = JSON.parse(readFileSync(messagesPath, 'utf8'));
      messages.navigation.menus = {
        ...(messages.navigation.menus && typeof messages.navigation.menus === 'object'
          ? messages.navigation.menus
          : {}),
        'section-alpha': {
          label: `Alpha ${locale}`,
          groups: { docs: `Docs ${locale}`, external: `External ${locale}` },
          links: { portal: `Portal ${locale}` },
        },
        'section-beta': {
          label: `Beta ${locale}`,
          groups: { shared: `Shared ${locale}` },
        },
      };
      writeFileSync(messagesPath, JSON.stringify(messages, null, 2));
    }

    const astroBin = resolve('.', 'node_modules/.bin/astro');
    const build = spawnSync(astroBin, ['build'], {
      cwd: dir,
      env: { ...process.env, ...testBuildEnv },
      encoding: 'utf8',
    });
    assert.equal(build.status, 0, `fixture astro build failed:\n${build.stdout}\n${build.stderr}`);
    const site = await loadSite(dir, { ...process.env, ...testBuildEnv });
    return { dir, site };
  });
};

const desktopTriggerAttrs = (html, menuKey) => {
  const match = html.match(new RegExp(`<button[^>]*data-nav-trigger="${menuKey}"[^>]*>`, 'i'));
  assert.ok(match, `expected desktop trigger button for ${menuKey}`);
  return match[0];
};

const mobileGroupMatches = (html) => [
  ...html.matchAll(
    /<details\b([^>]*class="[^"]*\bmobile-group\b[^"]*"[^>]*)>\s*<summary\b([^>]*)>([\s\S]*?)<\/summary>/gi,
  ),
];

const assertAriaCurrentOnlyOnAnchors = (html, label) => {
  for (const match of html.matchAll(/<([a-z0-9-]+)\b[^>]*\baria-current="page"[^>]*>/gi)) {
    assert.equal(
      match[1].toLowerCase(),
      'a',
      `${label}: aria-current="page" must only appear on <a>, found <${match[1]}>`,
    );
  }
};

test('active-section markers handle submenu-only, duplicate navMenus/navPages destinations, all locales, no-logo, and 404', async () => {
  const { dir, site } = await buildMultiMenuFixture({ reordered: true, omitLogo: true });
  const harness = await startHarness({ root: dir });
  try {
    for (const locale of site.locales) {
      const alphaLabel = site.menuLabels(
        locale,
        site.navMenus.find((m) => m.key === 'section-alpha'),
      ).label;
      const betaLabel = site.menuLabels(
        locale,
        site.navMenus.find((m) => m.key === 'section-beta'),
      ).label;

      // 1. Submenu-only synthetic page: only section-alpha is active.
      const specRes = await harness.mf.dispatchFetch(
        `http://localhost${site.pathFor(locale, 'fixture-specs')}`,
      );
      assert.equal(specRes.status, 200);
      const specHtml = await specRes.text();
      assertAriaCurrentOnlyOnAnchors(specHtml, `${locale} fixture-specs`);
      assert.match(desktopTriggerAttrs(specHtml, 'section-alpha'), /data-active-section="true"/);
      assert.doesNotMatch(desktopTriggerAttrs(specHtml, 'section-beta'), /data-active-section=/);
      const specGroups = mobileGroupMatches(specHtml);
      assert.equal(specGroups.length, 2);
      for (const [, detailsAttrs, summaryAttrs, body] of specGroups) {
        assert.doesNotMatch(detailsAttrs, /\bopen\b/, 'mobile-group must start collapsed');
        if (body.includes(alphaLabel)) {
          assert.match(summaryAttrs, /data-active-section="true"/);
        } else {
          assert.doesNotMatch(summaryAttrs, /data-active-section=/);
        }
      }

      // 2. Duplicate destination across two navMenus ('terms'): both parent triggers & summaries active.
      const termsRes = await harness.mf.dispatchFetch(
        `http://localhost${site.pathFor(locale, 'terms')}`,
      );
      assert.equal(termsRes.status, 200);
      const termsHtml = await termsRes.text();
      assertAriaCurrentOnlyOnAnchors(termsHtml, `${locale} terms`);
      assert.match(desktopTriggerAttrs(termsHtml, 'section-alpha'), /data-active-section="true"/);
      assert.match(desktopTriggerAttrs(termsHtml, 'section-beta'), /data-active-section="true"/);
      for (const [, detailsAttrs, summaryAttrs] of mobileGroupMatches(termsHtml)) {
        assert.doesNotMatch(detailsAttrs, /\bopen\b/, 'mobile-group must start collapsed');
        assert.match(summaryAttrs, /data-active-section="true"/);
      }

      // 3. Duplicate destination across navPages and navMenus ('home'): <a> has aria-current="page" and section-beta has data-active-section="true".
      const homeRes = await harness.mf.dispatchFetch(
        `http://localhost${site.pathFor(locale, 'home')}`,
      );
      assert.equal(homeRes.status, 200);
      const homeHtml = await homeRes.text();
      assertAriaCurrentOnlyOnAnchors(homeHtml, `${locale} home`);
      assert.doesNotMatch(desktopTriggerAttrs(homeHtml, 'section-alpha'), /data-active-section=/);
      assert.match(desktopTriggerAttrs(homeHtml, 'section-beta'), /data-active-section="true"/);
      for (const [, detailsAttrs, summaryAttrs, body] of mobileGroupMatches(homeHtml)) {
        assert.doesNotMatch(detailsAttrs, /\bopen\b/);
        if (body.includes(betaLabel)) {
          assert.match(summaryAttrs, /data-active-section="true"/);
        } else {
          assert.doesNotMatch(summaryAttrs, /data-active-section=/);
        }
      }

      // 4. 404 (notFound): zero data-active-section attributes anywhere.
      const homePath = site.pathFor(locale, 'home');
      const notFoundRes = await harness.mf.dispatchFetch(
        `http://localhost${homePath === '/' ? '' : homePath}/missing-active-section-check`,
      );
      assert.equal(notFoundRes.status, 404);
      const notFoundHtml = await notFoundRes.text();
      assertAriaCurrentOnlyOnAnchors(notFoundHtml, `${locale} 404`);
      assert.doesNotMatch(notFoundHtml, /data-active-section=/);
    }
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendExportedArrayElement handles bracketed comments in site-routes.ts without syntax corruption', () => {
  const virtualPath = resolve('.', 'src/site-routes.ts');
  const fixtureSource = `export const pages = [
  { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
  // [legal] Footer pages
  { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },
  // [trailing] End of pages
] as const satisfies readonly { key: string; path: string; kind: string; nav?: string; sitemap: boolean }[];
`;
  const updated = appendExportedArrayElement(
    virtualPath,
    fixtureSource,
    'pages',
    "{ key: 'fixture-specs', path: '/fixture-specs', kind: 'content', sitemap: true }",
  );
  assert.match(updated, /\/\/ \[legal\] Footer pages/);
  assert.match(updated, /\/\/ \[trailing\] End of pages/);
  assert.match(updated, /key: 'fixture-specs'/);
  const parsed = ts.createSourceFile(
    virtualPath,
    updated,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  assert.equal(
    parsed.parseDiagnostics.length,
    0,
    `expected zero parse diagnostics, got: ${parsed.parseDiagnostics.map((d) => d.messageText).join('; ')}`,
  );
});
