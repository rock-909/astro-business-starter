import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { locales, pages } from '../src/site-routes.ts';
import {
  readinessIssues,
  templateCopy,
  templateFavicons,
  templateOnlyKeys,
} from '../scripts/readiness.mjs';

// Pinned starter favicon fixture bytes, decoupled from the live public/icon.svg on disk.
const starterFaviconSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#174d48"/><path d="M15 18h34v23H29l-11 9V41h-3z" fill="none" stroke="#fffdf7" stroke-width="4"/><path d="M24 27h16M24 33h10" stroke="#fffdf7" stroke-width="3"/></svg>\n';
const starterFaviconSha256 = '1168856d98cbc261193018066cd10f2704cb3c2ee3a80bf5046fe81bf84b4989';

const customFaviconSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#0f172a"/></svg>\n';
// Minimal valid 1x1 PNG and 1x1 ICO byte fixtures.
const customPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const customIco = Buffer.from(
  'AAABAAEAAQEAAAEAIAAwAAAAFgAAACgAAAABAAAAAgAAAAEAIAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP///wAAAAAA',
  'base64',
);

const productionPrerequisites = {
  PUBLIC_APP_ENV: 'production',
  PUBLIC_SITE_URL: 'https://supplier.co.uk',
  PUBLIC_TURNSTILE_SITE_KEY: 'opaque-public-key',
  TURNSTILE_SECRET_KEY: 'opaque-verification-value',
  RESEND_API_KEY: 'opaque-email-value',
  RESEND_FROM_EMAIL: 'sales@supplier.co.uk',
  INQUIRY_TO_EMAIL: 'sales@supplier.co.uk',
  AIRTABLE_API_KEY: 'opaque-crm-value',
  AIRTABLE_BASE_ID: 'app01234567890',
  AIRTABLE_TABLE_NAME: 'Leads',
  UPSTASH_REDIS_REST_URL: 'https://redis.supplier.co.uk',
  UPSTASH_REDIS_REST_TOKEN: 'opaque-rate-value',
  RATE_LIMIT_PEPPER: 'abcdefghijklmnopqrstuvwxyz0123456789',
};

const launchCopy = 'Owner approved copy';

const rewriteTemplateLeaves = (node, path = '') => {
  for (const [key, value] of Object.entries(node)) {
    const leaf = path ? `${path}.${key}` : key;
    if (typeof value !== 'string') rewriteTemplateLeaves(value, leaf);
    else if (!templateOnlyKeys.test(leaf) && templateCopy.test(value)) node[key] = launchCopy;
  }
};

function createIsolatedDerivedFixture(publicFiles) {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-favicon-readiness-'));
  writeFileSync(
    join(fixture, 'wrangler.jsonc'),
    JSON.stringify({ name: 'configured-business' }, null, 2),
  );
  // Write only explicit public/ fixtures so tests never depend on live public/icon.svg.
  mkdirSync(join(fixture, 'public'), { recursive: true });
  for (const [relPath, content] of Object.entries({
    'brand/share.png': customPng,
    ...publicFiles,
  })) {
    const target = join(fixture, 'public', relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  for (const locale of locales) {
    const localeDir = join(fixture, 'src/content', locale);
    const pagesDir = join(fixture, 'src/content/pages', locale);
    mkdirSync(localeDir, { recursive: true });
    mkdirSync(pagesDir, { recursive: true });
    const messagesSrc = resolve(`src/content/${locale}/messages.json`);
    const messages = JSON.parse(readFileSync(messagesSrc, 'utf8'));
    rewriteTemplateLeaves(messages);
    writeFileSync(join(localeDir, 'messages.json'), JSON.stringify(messages));
    for (const { key, kind } of pages.filter((page) => page.kind !== 'home')) {
      const body = kind === 'legal' ? 'Owner approved legal copy' : launchCopy;
      writeFileSync(
        join(pagesDir, `${key}.md`),
        `---\ntitle: ${JSON.stringify(key)}\nupdatedAt: "2026-10-25"\nseo:\n  title: ${JSON.stringify(key)}\n  description: ${JSON.stringify(body)}\n---\n\n${body}\n`,
      );
    }
  }
  // Keep a real file outside public/ to verify traversal checks stay intact.
  cpSync(resolve('package.json'), join(fixture, 'package.json'));
  return fixture;
}

const launchIdentity = (brandAssets) => ({
  name: 'Configured business',
  description: 'Owner confirmed business identity',
  seo: {
    titleTemplate: '%s | Configured business',
    defaultTitle: 'Configured business',
    defaultDescription: launchCopy,
  },
  company: { established: 2004 },
  contact: { email: 'sales@supplier.co.uk' },
  brandAssets,
  readiness: {
    ownerConfirmedIdentity: true,
    legalReviewed: Object.fromEntries(locales.map((locale) => [locale, true])),
  },
});

test('pinned starter favicon fingerprint matches fixture bytes', () => {
  const actualHash = createHash('sha256').update(starterFaviconSvg).digest('hex');
  assert.equal(actualHash, starterFaviconSha256);
  assert.ok(templateFavicons.has(starterFaviconSha256));
});

test('readiness rejects starter favicon bytes at public/icon.svg and renamed copies', () => {
  const fixture = createIsolatedDerivedFixture({
    'icon.svg': starterFaviconSvg,
    'brand-mark.svg': starterFaviconSvg,
  });
  try {
    const root = pathToFileURL(`${fixture}/`);
    assert.deepEqual(
      readinessIssues(
        productionPrerequisites,
        launchIdentity({ ogImage: '/brand/share.png', favicon: '/icon.svg' }),
        root,
      ),
      [
        'brandAssets.favicon /icon.svg is still the template favicon; replace it with your own site icon',
      ],
    );
    assert.deepEqual(
      readinessIssues(
        productionPrerequisites,
        launchIdentity({ ogImage: '/brand/share.png', favicon: '/brand-mark.svg' }),
        root,
      ),
      [
        'brandAssets.favicon /brand-mark.svg is still the template favicon; replace it with your own site icon',
      ],
    );
    assert.deepEqual(
      readinessIssues(
        productionPrerequisites,
        launchIdentity({ ogImage: '/brand/share.png', favicon: '/brand-mark.svg?v=2' }),
        root,
      ),
      [
        'brandAssets.favicon /brand-mark.svg?v=2 is still the template favicon; replace it with your own site icon',
      ],
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('readiness accepts custom SVG, PNG, and ICO favicons', () => {
  const fixture = createIsolatedDerivedFixture({
    'icon.svg': customFaviconSvg,
    'brand/icon.png': customPng,
    'favicon.ico': customIco,
  });
  try {
    const root = pathToFileURL(`${fixture}/`);
    for (const favicon of ['/icon.svg', '/brand/icon.png', '/favicon.ico']) {
      assert.deepEqual(
        readinessIssues(
          productionPrerequisites,
          launchIdentity({ ogImage: '/brand/share.png', favicon }),
          root,
        ),
        [],
        favicon,
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('readiness does not block an unused starter public/icon.svg when favicon is custom, external, or omitted', () => {
  const fixture = createIsolatedDerivedFixture({
    'icon.svg': starterFaviconSvg,
    'brand/icon.png': customPng,
  });
  try {
    const root = pathToFileURL(`${fixture}/`);
    for (const brandAssets of [
      { ogImage: '/brand/share.png', favicon: '/brand/icon.png' },
      { ogImage: '/brand/share.png', favicon: 'https://cdn.supplier.co.uk/favicon.svg' },
      { ogImage: '/brand/share.png' },
    ]) {
      assert.deepEqual(
        readinessIssues(productionPrerequisites, launchIdentity(brandAssets), root),
        [],
        JSON.stringify(brandAssets),
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('readiness preserves missing-file and traversal checks for brandAssets.favicon', () => {
  const fixture = createIsolatedDerivedFixture({});
  try {
    const root = pathToFileURL(`${fixture}/`);
    assert.deepEqual(
      readinessIssues(
        productionPrerequisites,
        launchIdentity({ ogImage: '/brand/share.png', favicon: '/missing-icon.svg' }),
        root,
      ),
      ['brandAssets.favicon /missing-icon.svg does not exist under public/'],
    );
    assert.deepEqual(
      readinessIssues(
        productionPrerequisites,
        launchIdentity({ ogImage: '/brand/share.png', favicon: '/../package.json' }),
        root,
      ),
      ['brandAssets.favicon /../package.json does not exist under public/'],
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
