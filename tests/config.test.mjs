import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify as stringifyYaml } from 'yaml';
import { createServer } from 'vite';
import { assertValidSiteConfig } from '../src/site-schema.ts';
import { locales, navMenuIssues } from '../src/site-routes.ts';
import {
  launchEnv,
  readinessIssues,
  templateCopy,
  templateOnlyKeys,
} from '../scripts/readiness.mjs';
import { startHarness } from './harness.mjs';
import { derivedRoot, minimalPng } from './derived-site.mjs';
import { loadSite, publishedArticles } from './site-config.mjs';
import { isSafeImageSrc, rehypeContent, resolveMarkdownHref } from '../src/lib/rehype-content.ts';

const identity = JSON.parse(
  readFileSync(new URL('../src/site-data.json', import.meta.url), 'utf8'),
);
// Owner-rewritten copy for every template phrase a derived site must replace before launch,
// plus its own share image and Worker name.
const launchCopy = 'Owner approved copy';
const contentLocales = (root) =>
  readdirSync(join(root, 'src/content')).filter((name) =>
    existsSync(join(root, 'src/content', name, 'messages.json')),
  );
const rewriteTemplateLeaves = (node, path = '') => {
  for (const [key, value] of Object.entries(node)) {
    const leaf = path ? `${path}.${key}` : key;
    if (typeof value !== 'string') rewriteTemplateLeaves(value, leaf);
    else if (!templateOnlyKeys.test(leaf) && templateCopy.test(value)) node[key] = launchCopy;
  }
};
const removePage = (root, locale, page) => {
  for (const ext of ['md', 'mdx']) {
    rmSync(join(root, `src/content/pages/${locale}/${page}.${ext}`), { force: true });
  }
};
const writePage = (root, locale, page, text, comment = '', seoTitle = page, ext = 'md') => {
  removePage(root, locale, page);
  const file = join(root, `src/content/pages/${locale}/${page}.${ext}`);
  mkdirSync(dirname(file), { recursive: true });
  const frontmatter = stringifyYaml({
    title: page,
    updatedAt: '2026-10-25',
    seo: { title: seoTitle, description: text },
  }).trimEnd();
  writeFileSync(file, `---\n${frontmatter}\n---\n\n${comment}${text}\n`);
};
// Works on whatever copy the checkout has, template or derived. Writes the launch
// identity's own brand files too, so nothing rests on the checkout's public/ files.
function writeLaunchCopy(root) {
  for (const path of Object.values(launchBrandAssets)) {
    const file = join(root, 'public', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, minimalPng);
  }
  // The site's own Worker name, whatever the checkout ships.
  const wrangler = join(root, 'wrangler.jsonc');
  writeFileSync(
    wrangler,
    readFileSync(wrangler, 'utf8').replace(/"name": "[^"]*"/, '"name": "configured-business"'),
  );
  for (const locale of contentLocales(root)) {
    const file = join(root, `src/content/${locale}/messages.json`);
    const messages = JSON.parse(readFileSync(file, 'utf8'));
    rewriteTemplateLeaves(messages);
    writeFileSync(file, JSON.stringify(messages));
    // A leftover HTML comment naming the starter is not page copy.
    writePage(root, locale, 'contact', launchCopy, '<!-- Replaced reference site copy -->\n');
    for (const page of ['privacy', 'terms'])
      writePage(root, locale, page, 'Owner approved legal copy');
  }
}
// A disposable copy of the checkout's content and public files with launch-ready copy.
function launchFixture() {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-copy-'));
  cpSync(resolve('src/content'), join(fixture, 'src/content'), { recursive: true });
  cpSync(resolve('public'), join(fixture, 'public'), { recursive: true });
  cpSync(resolve('wrangler.jsonc'), join(fixture, 'wrangler.jsonc'));
  writeLaunchCopy(fixture);
  return fixture;
}
// A derived site may ship a raster favicon instead of the template SVG.
const launchBrandAssets = { ogImage: '/brand/share.png', favicon: '/brand/icon.png' };
const launchIdentity = {
  ...identity,
  brandAssets: launchBrandAssets,
  name: 'Configured business',
  description: 'Owner confirmed business identity',
  seo: {
    titleTemplate: '%s | Configured business',
    defaultTitle: 'Configured business',
    defaultDescription: launchCopy,
  },
  company: { established: 2004 },
  contact: { email: 'sales@supplier.co.uk' },
  readiness: {
    ownerConfirmedIdentity: true,
    legalReviewed: Object.fromEntries(locales.map((locale) => [locale, true])),
  },
};
const htmlEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
// Built HTML text or attribute value with HTML character references undone.
const decodeHtml = (text) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (entity, decimal, hex, name) =>
    decimal
      ? String.fromCodePoint(Number(decimal))
      : hex
        ? String.fromCodePoint(parseInt(hex, 16))
        : (htmlEntities[name] ?? entity),
  );
// The favicon href a built page declares, with HTML attribute escaping undone.
const faviconHref = (html) => {
  const href = html.match(/<link rel="icon" href="([^"]*)"/)?.[1];
  return href === undefined ? href : decodeHtml(href);
};
// Inert syntax-only prerequisites; no request is made to these hosts/providers.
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

test('every registered language defines the same message keys with the same value shapes', () => {
  // Copy is typed from EN only, so a missing key in another language would pass `npm run check`.
  const shapes = (value, path = '') =>
    value && typeof value === 'object'
      ? Object.entries(value).flatMap(([key, child]) => shapes(child, `${path}/${key}`))
      : [`${path}: ${typeof value}`];
  const [reference, ...others] = locales.map((locale) => ({
    locale,
    keys: shapes(
      JSON.parse(
        readFileSync(new URL(`../src/content/${locale}/messages.json`, import.meta.url), 'utf8'),
      ),
    ).sort(),
  }));
  for (const { locale, keys } of others) assert.deepEqual(keys, reference.keys, locale);
});

test('header submenus need registered pages, https links and labels in every language', () => {
  const menu = {
    key: 'products',
    groups: [
      {
        key: 'machines',
        links: [
          { page: 'contact' },
          { key: 'catalogue', href: 'https://catalogue.supplier.co.uk/', external: true },
        ],
      },
    ],
  };
  const labels = {
    navigation: {
      menus: {
        products: {
          label: 'Products',
          groups: { machines: 'Machines' },
          links: { catalogue: 'Catalogue' },
        },
      },
    },
  };
  assert.deepEqual(navMenuIssues('en', labels, [menu]), []);
  // The template configures none, so its own messages need no submenu labels.
  for (const locale of locales)
    assert.deepEqual(
      navMenuIssues(
        locale,
        JSON.parse(
          readFileSync(new URL(`../src/content/${locale}/messages.json`, import.meta.url), 'utf8'),
        ),
      ),
      [],
    );
  // A language missing its labels is named, label by label, instead of rendering blanks.
  assert.deepEqual(navMenuIssues('es', { navigation: {} }, [menu]), [
    'es/messages navigation.menus.products.label is missing',
    'es/messages navigation.menus.products.groups.machines is missing',
    'es/messages navigation.menus.products.links.catalogue is missing',
  ]);
  const blank = structuredClone(labels);
  blank.navigation.menus.products.label = '  ';
  assert.deepEqual(navMenuIssues('en', blank, [menu]), [
    'en/messages navigation.menus.products.label is missing',
  ]);
  const broken = {
    key: 'Products',
    groups: [
      {
        key: 'machines',
        links: [
          { page: 'catalogue' },
          { key: 'catalogue', href: 'javascript:alert(1)', external: true },
        ],
      },
    ],
  };
  assert.deepEqual(navMenuIssues('en', labels, [broken, { ...menu, groups: [] }, menu]), [
    'Submenu key "Products" must be unique lowercase letters, digits and -',
    'en/messages navigation.menus.Products.label is missing',
    'en/messages navigation.menus.Products.groups.machines is missing',
    'Submenu Products links unregistered page "catalogue"',
    'Submenu link Products.catalogue must be an https URL',
    'en/messages navigation.menus.Products.links.catalogue is missing',
    'Submenu products needs at least one group',
    'Submenu key "products" must be unique lowercase letters, digits and -',
  ]);
});

test('legal approval is recorded once per registered language, no more and no fewer', () => {
  const approved = (legalReviewed) => ({
    ...identity,
    readiness: { ownerConfirmedIdentity: true, legalReviewed },
  });
  const all = Object.fromEntries(locales.map((locale) => [locale, true]));
  assert.deepEqual(assertValidSiteConfig(approved(all)).readiness.legalReviewed, all);
  // A language left over after it was removed, or one never approved, is a config error.
  assert.throws(() => assertValidSiteConfig(approved({ ...all, xx: true })), /"xx"/);
  for (const locale of locales) {
    const { [locale]: _, ...rest } = all;
    assert.throws(
      () => assertValidSiteConfig(approved(rest)),
      new RegExp(`legalReviewed\\.${locale}`),
    );
    const issues = readinessIssues({}, approved({ ...all, [locale]: false }));
    assert.deepEqual(
      issues.filter((issue) => issue.includes('legal pages must')),
      [`The ${locale} legal pages must be reviewed and approved`],
    );
  }
});

test('readiness names a registered page or language whose content is missing instead of crashing', () => {
  const fixture = launchFixture();
  try {
    const [locale] = locales;
    // A valid .mdx legal page satisfies readiness when .md is absent.
    writePage(fixture, locale, 'terms', 'Owner approved legal copy', '', 'terms', 'mdx');
    assert.deepEqual(
      readinessIssues(productionPrerequisites, launchIdentity, pathToFileURL(`${fixture}/`)),
      [],
    );
    // Removing both .md and .mdx reports the page as missing.
    removePage(fixture, locale, 'terms');
    rmSync(join(fixture, `src/content/${locale}/messages.json`));
    const issues = readinessIssues(
      productionPrerequisites,
      launchIdentity,
      pathToFileURL(`${fixture}/`),
    );
    assert.deepEqual(issues, [
      `src/content/${locale}/messages.json is missing`,
      `src/content/pages/${locale}/terms.md is missing`,
    ]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('optional company facts are validated and consumed without requiring an organization', async () => {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
  });
  try {
    const { site, jsonLd } = await server.ssrLoadModule('/src/site.ts');
    for (const company of [undefined, {}, { established: 2000 }, { name: '' }]) {
      assertValidSiteConfig({ ...identity, company });
      site.company = company;
      const graph = JSON.parse(jsonLd('en', 'home', 'Title', 'Description'))['@graph'];
      assert.ok(!graph.some((item) => item['@type'] === 'Organization'));
    }
    const company = {
      name: 'Configured business',
      established: 2000,
      location: { address: '1 Main Street', city: 'Madrid', country: 'ES' },
    };
    const parsed = assertValidSiteConfig({
      ...identity,
      company,
      unknown: 'discard',
    });
    assert.deepEqual(parsed.company, company);
    assert.deepEqual(parsed.readiness, identity.readiness);
    assert.equal(parsed.unknown, undefined);
    site.company = parsed.company;
    const organization = JSON.parse(jsonLd('en', 'home', 'Title', 'Description'))['@graph'].find(
      (item) => item['@type'] === 'Organization',
    );
    assert.equal(organization.name, company.name);
    assert.equal(organization.address.addressLocality, 'Madrid');
    assert.equal(organization.foundingDate, '2000');
  } finally {
    await server.close();
  }
});

test('jsonLd stays inert inside a script element and round-trips hostile names', async () => {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
  });
  try {
    const { site, jsonLd } = await server.ssrLoadModule('/src/site.ts');
    const hostile = `A&B "Co" 'Ltd' <b>x</b> </script><script>alert(1)</script>\u2028`;
    site.name = hostile;
    site.company = { name: hostile };
    const output = jsonLd('en', 'contact', hostile, hostile);
    for (const raw of ['<', '>', '&', '\u2028']) {
      assert.ok(!output.includes(raw), `raw ${JSON.stringify(raw)} in JSON-LD`);
    }
    const graph = JSON.parse(output)['@graph'];
    const byType = (type) => graph.find((item) => item['@type'] === type);
    assert.equal(byType('Organization').name, hostile);
    assert.equal(byType('WebSite').name, hostile);
    assert.equal(byType('WebPage').name, hostile);
    assert.equal(byType('WebPage').description, hostile);
  } finally {
    await server.close();
  }
});

test('company consumer fields reject invalid types at the configuration boundary', () => {
  for (const [company, path] of [
    [{ name: 123 }, 'company.name'],
    [{ location: 'Madrid' }, 'company.location'],
    [{ location: { address: 42 } }, 'company.location.address'],
    [{ location: { city: 42 } }, 'company.location.city'],
    [{ location: { country: 42 } }, 'company.location.country'],
  ]) {
    assert.throws(
      () => assertValidSiteConfig({ ...identity, company }),
      (error) => error.message.includes(path),
      path,
    );
  }
});

test('readiness requires nonblank identity and SEO text even after owner confirmation', () => {
  for (const path of [
    'name',
    'description',
    'seo.titleTemplate',
    'seo.defaultTitle',
    'seo.defaultDescription',
  ]) {
    for (const blank of ['', '   ']) {
      const configured = structuredClone(identity);
      configured.readiness.ownerConfirmedIdentity = true;
      const [parent, key] = path.split('.');
      if (key) configured[parent][key] = blank;
      else configured[parent] = blank;
      assert.ok(
        readinessIssues({}, configured).includes(`${path} must contain nonblank text`),
        `${path}: ${JSON.stringify(blank)}`,
      );
    }
  }
});

test('readiness rejects template copy wherever it renders and accepts owner-rewritten copy', () => {
  const ready = launchFixture();
  try {
    assert.deepEqual(
      readinessIssues(productionPrerequisites, launchIdentity, pathToFileURL(`${ready}/`)),
      [],
    );
  } finally {
    rmSync(ready, { recursive: true, force: true });
  }
  // Frozen template wording, so the check does not depend on what this checkout ships.
  const starter = 'A non-production inquiry reference site that must be replaced before launch.';
  const starterTitle = { en: 'Inquiry site', es: 'Sitio de consultas' };
  const identityIssues = readinessIssues(productionPrerequisites, {
    ...launchIdentity,
    seo: {
      titleTemplate: '%s | Astro Business Starter',
      defaultTitle: 'Configured business',
      defaultDescription: starter,
    },
  });
  for (const issue of [
    'seo.titleTemplate still contains template copy',
    'seo.defaultDescription still contains template copy',
  ])
    assert.ok(identityIssues.includes(issue), issue);

  for (const locale of contentLocales('.')) {
    // readiness loads contact modules through require(), so each case gets a fresh copy.
    const fixture = launchFixture();
    try {
      const file = join(fixture, `src/content/${locale}/messages.json`);
      const messages = JSON.parse(readFileSync(file, 'utf8'));
      messages.home.title = starterTitle[locale] ?? starterTitle.en;
      messages.home.description = starter;
      messages.home.metadata.description = starter;
      messages['structured-data'].website.description = starter;
      messages.navigation.siteDescription = starter;
      // Only rendered in states readiness already blocks, or not template copy at all.
      messages.experiment.label = starter;
      messages.inquiry.form.referenceLabel = 'Reference';
      writeFileSync(file, JSON.stringify(messages));
      writePage(fixture, locale, 'contact', starter, '', starter);
      writePage(fixture, locale, 'privacy', 'Privacy policy — to be completed');
      const issues = readinessIssues(
        productionPrerequisites,
        launchIdentity,
        pathToFileURL(`${fixture}/`),
      );
      assert.deepEqual(
        issues.toSorted(),
        [
          `${locale}/messages home.title still contains template copy`,
          `${locale}/messages home.description still contains template copy`,
          `${locale}/messages home.metadata.description still contains template copy`,
          `${locale}/messages structured-data.website.description still contains template copy`,
          `${locale}/messages navigation.siteDescription still contains template copy`,
          `${locale}/contact metadata.seo.title still contains template copy`,
          `${locale}/contact metadata.seo.description still contains template copy`,
          `${locale}/contact content still contains template copy`,
          `${locale}/privacy still contains template legal text`,
        ].toSorted(),
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
  // The starter's Worker name, frozen, in an otherwise launch-ready copy.
  const named = launchFixture();
  try {
    const wrangler = join(named, 'wrangler.jsonc');
    writeFileSync(
      wrangler,
      readFileSync(wrangler, 'utf8').replace(/"name": "[^"]*"/, '"name": "astro-business-starter"'),
    );
    assert.deepEqual(
      readinessIssues(productionPrerequisites, launchIdentity, pathToFileURL(`${named}/`)),
      ["wrangler.jsonc name must be this site's own Worker name, not astro-business-starter"],
    );
  } finally {
    rmSync(named, { recursive: true, force: true });
  }
});

test('readiness rejects a founding year later than the current year', () => {
  const year = new Date().getFullYear();
  const issues = (established) =>
    readinessIssues(productionPrerequisites, {
      ...launchIdentity,
      company: { established },
    }).filter((issue) => issue.includes('company.established'));
  assert.deepEqual(issues(year), []);
  assert.equal(issues(year + 1).length, 1);
});

test('readiness rejects configured root-relative brand files missing from public/', () => {
  const fixture = launchFixture();
  try {
    for (const file of ['share.png', 'icon.svg', 'logo.svg'])
      writeFileSync(join(fixture, 'public', file), 'fixture');
    // A real file just outside public/ must not satisfy a traversal path.
    writeFileSync(join(fixture, 'package.json'), '{}');
    const issues = (brandAssets) =>
      readinessIssues({}, { ...identity, brandAssets }, pathToFileURL(`${fixture}/`)).filter(
        (issue) => issue.endsWith('does not exist under public/'),
      );
    const logo = { status: 'ready', width: 200, height: 40 };
    assert.deepEqual(
      issues({
        ogImage: '/missing-share.png',
        favicon: '/missing-icon.svg',
        logo: { ...logo, horizontal: '/missing-logo.svg' },
      }),
      [
        'brandAssets.ogImage /missing-share.png does not exist under public/',
        'brandAssets.favicon /missing-icon.svg does not exist under public/',
        'brandAssets.logo.horizontal /missing-logo.svg does not exist under public/',
      ],
    );
    assert.deepEqual(
      issues({
        ogImage: '/share.png',
        favicon: '/icon.svg',
        logo: { ...logo, horizontal: '/logo.svg' },
      }),
      [],
    );
    assert.deepEqual(
      issues({ ogImage: 'https://cdn.supplier.co.uk/share.png', favicon: '/icon.svg' }),
      [],
    );
    assert.deepEqual(issues({ ogImage: '/share.png', favicon: '/../package.json' }), [
      'brandAssets.favicon /../package.json does not exist under public/',
    ]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('both launch gates read Wrangler vars, mode dotenv files and the shell, never .dev.vars', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-env-'));
  try {
    writeFileSync(
      join(fixture, 'wrangler.jsonc'),
      `{
        // Deployed plain vars; a PUBLIC_* copy here is runtime-only, not the rendered value.
        "name": "configured-business",
        "vars": {
          "TURNSTILE_ALLOWED_HOSTS": "https://supplier.co.uk",
          "AIRTABLE_TABLE_NAME": "Vars table",
          "PUBLIC_SITE_URL": "https://vars.supplier.co.uk",
        },
      }`,
    );
    writeFileSync(
      join(fixture, '.env.production'),
      'AIRTABLE_TABLE_NAME=Dotenv table\nRESEND_API_KEY=from-dotenv\n',
    );
    writeFileSync(join(fixture, '.dev.vars'), 'RESEND_API_KEY=\nRATE_LIMIT_PEPPER=from-dev-vars\n');
    const env = launchEnv(
      'production',
      { RESEND_API_KEY: 'from-shell' },
      pathToFileURL(`${fixture}/`),
    );
    assert.equal(env.TURNSTILE_ALLOWED_HOSTS, 'https://supplier.co.uk');
    assert.equal(env.AIRTABLE_TABLE_NAME, 'Dotenv table');
    assert.equal(env.RESEND_API_KEY, 'from-shell');
    assert.equal(env.PUBLIC_SITE_URL, undefined);
    assert.equal(env.RATE_LIMIT_PEPPER, undefined);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('real Astro builds use dotenv, mode files and shell precedence for launch readiness', async (suite) => {
  const checkout = resolve('.');
  for (const scenario of [
    {
      name: 'dotenv-only production is refused',
      files: {
        '.env': 'PUBLIC_APP_ENV=production\nPUBLIC_SITE_URL=https://supplier.co.uk\n',
      },
      blocked: true,
    },
    {
      name: 'mode-specific production overrides base dotenv and is refused',
      files: {
        '.env': 'PUBLIC_APP_ENV=experiment\n',
        '.env.review': 'PUBLIC_APP_ENV=production\nPUBLIC_SITE_URL=https://supplier.co.uk\n',
      },
      mode: 'review',
      blocked: true,
    },
    {
      name: 'shell production overrides dotenv experiment and is refused',
      files: { '.env': 'PUBLIC_APP_ENV=experiment\n' },
      env: {
        PUBLIC_APP_ENV: 'production',
        PUBLIC_SITE_URL: 'https://supplier.co.uk',
      },
      blocked: true,
    },
    {
      name: 'shell experiment overrides dotenv production consistently in rendered output',
      files: {
        '.env': 'PUBLIC_APP_ENV=production\nPUBLIC_SITE_URL=https://dotenv.supplier.co.uk\n',
      },
      env: {
        PUBLIC_APP_ENV: 'experiment',
        PUBLIC_SITE_URL: 'https://shell.supplier.co.uk',
      },
      blocked: false,
    },
    {
      name: 'a PUBLIC_APP_ENV variant is refused instead of building a noindex site',
      files: { '.env': 'PUBLIC_APP_ENV=Production\n' },
      blocked: /PUBLIC_APP_ENV must be production or experiment, not "Production"/,
    },
    {
      name: 'a Wrangler var the deploy would ship reaches the production gate',
      files: {
        '.env': Object.entries(productionPrerequisites)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
        'wrangler.jsonc': JSON.stringify({
          name: 'configured-business',
          compatibility_date: '2026-10-19',
          compatibility_flags: ['nodejs_compat'],
          vars: { TURNSTILE_ALLOWED_HOSTS: 'other.co.uk' },
        }),
      },
      ready: true,
      blocked: /TURNSTILE_ALLOWED_HOSTS must include the public site hostname/,
    },
    {
      name: 'blank local .dev.vars do not hide production values from the gate',
      files: {
        '.env': Object.entries(productionPrerequisites)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
        '.dev.vars': 'TURNSTILE_SECRET_KEY=\nRATE_LIMIT_PEPPER=\n',
      },
      ready: true,
      blocked: false,
    },
    {
      name: 'complete syntax-only prerequisites allow a production build without exposing secrets',
      files: {
        '.env': Object.entries(productionPrerequisites)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      },
      ready: true,
      blocked: false,
    },
    {
      // The derived fixture registers English only and an extra About page.
      name: 'a single-language derived site with an added page passes the production gate',
      root: resolve(derivedRoot),
      files: {
        '.env': Object.entries(productionPrerequisites)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      },
      ready: true,
      blocked: false,
    },
  ]) {
    await suite.test(scenario.name, async () => {
      const fixture = mkdtempSync(join(tmpdir(), 'astro-config-'));
      const root = scenario.root ?? checkout;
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
          cpSync(join(root, name), join(fixture, name), { recursive: true });
        }
        symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
        for (const [file, text] of Object.entries(scenario.files))
          writeFileSync(join(fixture, file), text);
        if (scenario.ready) {
          // Approves exactly the languages this copy ships.
          const legalReviewed = Object.fromEntries(contentLocales(fixture).map((l) => [l, true]));
          writeFileSync(
            join(fixture, 'src/site-data.json'),
            JSON.stringify({
              ...launchIdentity,
              readiness: { ...launchIdentity.readiness, legalReviewed },
            }),
          );
          writeLaunchCopy(fixture);
        }
        const env = {
          ...process.env,
          ASTRO_TELEMETRY_DISABLED: '1',
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_HIDE_BANNER: 'true',
          npm_config_offline: 'true',
          npm_config_update_notifier: 'false',
        };
        delete env.PUBLIC_APP_ENV;
        delete env.PUBLIC_SITE_URL;
        Object.assign(env, scenario.env);
        const args = [
          join(root, 'node_modules/astro/bin/astro.mjs'),
          'build',
          ...(scenario.mode ? ['--mode', scenario.mode] : []),
        ];
        const result = spawnSync(process.execPath, args, {
          cwd: fixture,
          env,
          encoding: 'utf8',
          timeout: 120_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        assert.ifError(result.error);
        const output = result.stdout + result.stderr;
        if (scenario.blocked) {
          assert.notEqual(result.status, 0, output);
          assert.match(
            output,
            scenario.blocked === true ? /Production build blocked/ : scenario.blocked,
          );
          assert.ok(!existsSync(join(fixture, 'dist/client/index.html')));
        } else {
          assert.equal(result.status, 0, output);
          const html = readFileSync(join(fixture, 'dist/client/index.html'), 'utf8');
          if (scenario.ready) {
            assert.equal(faviconHref(html), launchBrandAssets.favicon);
            assert.doesNotMatch(html, /image\/svg\+xml/);
            assert.match(html, /index,follow,max-image-preview:large/);
            assert.match(html, /data-production="true"/);
            assert.match(html, /<link rel="canonical" href="https:\/\/supplier\.co\.uk\/"/);
            const built = (file) => readFileSync(join(fixture, 'dist/client', file), 'utf8');
            // Tests read the site config with the build's own env: the configured origin.
            const { locales, localeTable, pages, pathFor, canonical } = await loadSite(
              fixture,
              env,
            );
            for (const locale of locales)
              assert.equal(new URL(canonical(locale, 'home')).origin, 'https://supplier.co.uk');
            for (const locale of locales) {
              const page = built(join(pathFor(locale, 'home'), 'index.html').slice(1));
              assert.ok(
                page.includes(`<link rel="canonical" href="${canonical(locale, 'home')}"`),
                locale,
              );
              assert.ok(
                page.includes(
                  `<meta property="og:locale" content="${localeTable[locale].ogLocale}"`,
                ),
                locale,
              );
              // Alternates name the other registered languages only, none on a one-language site.
              assert.equal(
                page.match(/property="og:locale:alternate"/g)?.length ?? 0,
                locales.length - 1,
                locale,
              );
              for (const other of locales.filter((other) => other !== locale))
                assert.ok(
                  page.includes(
                    `<meta property="og:locale:alternate" content="${localeTable[other].ogLocale}"`,
                  ),
                  `${locale} alternate ${other}`,
                );
            }
            // A launched site must be crawlable everywhere except its endpoints.
            assert.deepEqual(built('robots.txt').trimEnd().split('\n'), [
              'User-agent: *',
              'Allow: /',
              'Disallow: /api/',
              'Disallow: /_actions/',
              'Sitemap: https://supplier.co.uk/sitemap.xml',
            ]);
            const sitemap = built('sitemap.xml');
            const entries = sitemap.match(/<url>.*?<\/url>/g) || [];
            const locs = entries.map((entry) => entry.match(/<loc>([^<]+)<\/loc>/)[1]);
            const expectedPageLocs = locales.flatMap((locale) =>
              pages.filter((page) => page.sitemap).map(({ key }) => canonical(locale, key)),
            );
            const articles = publishedArticles(fixture, locales);
            const expectedArticleLocs = locales.flatMap((locale) => {
              const localeArticles = articles.filter((item) => item.locale === locale);
              if (localeArticles.length === 0) return [];
              const prefix = pathFor(locale, 'home') === '/' ? '' : pathFor(locale, 'home');
              return [
                new URL(`${prefix}/articles`, 'https://supplier.co.uk').href,
                ...localeArticles.map(
                  ({ slug }) =>
                    new URL(`${prefix}/articles/${slug}`, 'https://supplier.co.uk').href,
                ),
              ];
            });
            assert.deepEqual(
              locs.toSorted(),
              [...expectedPageLocs, ...expectedArticleLocs].toSorted(),
            );
            assert.ok(
              locs.every((loc) => loc.startsWith('https://supplier.co.uk/')),
              sitemap,
            );
            // hreflang alternates are reciprocal: each one is itself a listed URL.
            for (const entry of entries) {
              const loc = entry.match(/<loc>([^<]+)<\/loc>/)[1];
              const alternates = [...entry.matchAll(/hreflang="([^"]+)" href="([^"]+)"/g)];
              assert.ok(
                alternates.some(([, language]) => language === 'x-default'),
                entry,
              );
              if (expectedPageLocs.includes(loc)) {
                assert.equal(alternates.length, locales.length + 1, entry);
              }
              for (const [, , href] of alternates) assert.ok(locs.includes(href), href);
            }
            const client = readdirSync(join(fixture, 'dist/client'), {
              recursive: true,
            })
              .filter((file) => /\.(html|js)$/.test(file))
              .map((file) => readFileSync(join(fixture, 'dist/client', file), 'utf8'))
              .join('\n');
            for (const [key, value] of Object.entries(productionPrerequisites).filter(([key]) =>
              /SECRET|TOKEN|API_KEY|PEPPER/.test(key),
            )) {
              assert.ok(!client.includes(value), `${key} must not appear in client assets`);
              assert.ok(!client.includes(key), `${key} must not appear in client assets`);
            }
            // On-demand routes import the site config in workerd, where module-scope time is 1970.
            const h = await startHarness({ root: fixture });
            try {
              for (const path of ['/missing', '/es/missing'])
                assert.equal(
                  (await h.mf.dispatchFetch(`http://localhost${path}`)).status,
                  404,
                  path,
                );
            } finally {
              await h.close();
            }
          } else {
            assert.equal(faviconHref(html), identity.brandAssets.favicon);
            assert.match(html, /noindex,nofollow/);
            assert.match(html, /data-production="false"/);
            assert.match(html, /https:\/\/shell\.supplier\.co\.uk/);
            assert.doesNotMatch(html, /https:\/\/dotenv\.supplier\.co\.uk/);
          }
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
  }
});

test('readiness also reads the visible description and FAQ of owner pages', () => {
  const fixture = launchFixture();
  const starter = 'A non-production inquiry reference site that must be replaced before launch.';
  try {
    const [locale] = contentLocales(fixture);
    writeFileSync(
      join(fixture, `src/content/pages/${locale}/contact.md`),
      `---\n${stringifyYaml({
        title: 'Contact',
        description: starter,
        updatedAt: '2026-10-25',
        seo: { title: 'Contact', description: launchCopy },
        faq: [{ question: 'When do you reply?', answer: starter }],
      }).trimEnd()}\n---\n\n${launchCopy}\n`,
    );
    assert.deepEqual(
      readinessIssues(productionPrerequisites, launchIdentity, pathToFileURL(`${fixture}/`)),
      [
        `${locale}/contact metadata.description still contains template copy`,
        `${locale}/contact metadata.faq.0.answer still contains template copy`,
      ],
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('the build refuses a page FAQ with an empty answer or that is not a list', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-faq-'));
  try {
    cpSync(resolve('src'), join(fixture, 'src'), { recursive: true });
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');
    const page = (faq) => {
      removePage(fixture, locales[0], 'contact');
      writeFileSync(
        join(fixture, `src/content/pages/${locales[0]}/contact.md`),
        `---\n${stringifyYaml({
          title: 'Contact',
          updatedAt: '2026-10-25',
          seo: { title: 'C', description: 'C' },
          faq,
        }).trimEnd()}\n---\n\nText\n`,
      );
    };
    const valid = { question: 'When do you reply?', answer: 'Within a day.' };
    page([valid]);
    const loaded = await loadSite(fixture);
    assert.deepEqual(loaded.pageContent(locales[0], 'contact').metadata.faq, [valid]);
    for (const [faq, problem] of [
      [[{ ...valid, answer: ' ' }], /metadata\.faq\[0\]\.answer must be non-empty text/],
      [[{ ...valid, question: undefined }], /metadata\.faq\[0\]\.question must be non-empty text/],
      [{ reply: valid }, /metadata\.faq must be a list/],
    ]) {
      page(faq);
      await assert.rejects(loadSite(fixture), problem);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

// Runs on the derived-site fixture build (`npm run build:test`), which configures a logo
// and social links the template leaves empty.
test('a derived site with its own logo and social links renders them without template leftovers', async () => {
  const { site, locales, pathFor, messages } = await loadSite(derivedRoot);
  const { logo } = site.brandAssets;
  assert.equal(logo?.status, 'ready', 'the derived fixture configures a logo');
  const social = Object.entries(site.social ?? {}).filter(([, href]) => href);
  assert.ok(social.length > 0, 'the derived fixture configures social links');
  const names = { linkedin: 'LinkedIn', twitter: 'X' };
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const locale of locales) {
    const file = join(pathFor(locale, 'home'), 'index.html').slice(1);
    const html = readFileSync(join(derivedRoot, 'dist/client', file), 'utf8');
    const newTab = messages(locale).accessibility.opensInNewTab;
    // The header shows the configured logo alone, not next to the template's chat mark.
    const brand = html.match(/<a class="brand"[^>]*>([\s\S]*?)<\/a>/)[1];
    assert.match(
      brand,
      new RegExp(`<img src="${escape(logo.horizontal)}"[^>]*alt="${escape(site.name)}"`),
    );
    assert.doesNotMatch(html, /brand-mark/, file);
    // Social links read as brand names; the arrow is decorative and the new tab is announced.
    const spoken = (href) => {
      const link = html.match(new RegExp(`<a [^>]*href="${escape(href)}"[^>]*>([\\s\\S]*?)</a>`));
      assert.ok(link, `${file} links ${href}`);
      assert.match(link[0], /target="_blank"/);
      assert.match(link[1], /<span aria-hidden="true">↗<\/span>/);
      return decodeHtml(
        link[1].replace(/<span aria-hidden="true">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, ''),
      )
        .replace(/\s+/g, ' ')
        .trim();
    };
    for (const [network, href] of social)
      assert.equal(spoken(href), `${names[network]} (${newTab})`, `${file} ${network}`);
  }
});

// A frozen byte copy of the starter share image, independent of what public/ ships.
test('readiness rejects the starter share image as a launch share image', () => {
  const fixture = launchFixture();
  try {
    cpSync(resolve('tests/fixtures/template-share.png'), join(fixture, 'public/starter-share.png'));
    assert.deepEqual(
      readinessIssues(
        productionPrerequisites,
        {
          ...launchIdentity,
          brandAssets: { ...launchIdentity.brandAssets, ogImage: '/starter-share.png' },
        },
        pathToFileURL(`${fixture}/`),
      ),
      ['brandAssets.ogImage /starter-share.png is still the template share image'],
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('browser tests refuse a server already on their port instead of testing it', async () => {
  // Stands in for a test server left running by another checkout or an older build.
  const stale = createHttpServer((request, response) => response.end('{"status":"ok"}'));
  await new Promise((done) => stale.listen(0, '127.0.0.1', done));
  const output = mkdtempSync(join(tmpdir(), 'astro-stale-'));
  try {
    const { port } = stale.address();
    if (port > 65532) return; // TEST_PORT needs three more ports above it
    const env = { ...process.env, TEST_PORT: String(port) };
    // The local default, outside CI and without the explicit opt-in.
    delete env.CI;
    delete env.PLAYWRIGHT_REUSE_EXISTING_SERVER;
    const result = await new Promise((done) => {
      const child = spawn(
        process.execPath,
        [
          'node_modules/@playwright/test/cli.js',
          'test',
          '--project=template',
          '--grep=unknown routes',
          '--reporter=line',
          `--output=${output}`,
        ],
        { env },
      );
      let text = '';
      child.stdout.on('data', (chunk) => (text += chunk));
      child.stderr.on('data', (chunk) => (text += chunk));
      child.on('close', (status) => done({ status, text }));
    });
    assert.notEqual(result.status, 0, result.text);
    assert.match(result.text, new RegExp(`127\\.0\\.0\\.1:${port}/api/health is already used`));
    assert.doesNotMatch(result.text, /passed/);
  } finally {
    stale.close();
    rmSync(output, { recursive: true, force: true });
  }
});

const replaceBlock = (text, pattern, replacement, label) => {
  if (!pattern.test(text)) throw new Error(`Frozen fixture cannot find ${label} in site-routes.ts`);
  return text.replace(pattern, replacement);
};

// Self-contained bilingual (en + es) Astro fixture independent of the checkout's
// languages, custom pages, articles directory, messages, or brand files.
function createFrozenBilingualFixture(prefix) {
  const checkout = resolve('.');
  const fixture = mkdtempSync(join(tmpdir(), prefix));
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

  // Freeze src/site-routes.ts to deterministic en + es, base pages, and no submenus.
  const routesFile = join(fixture, 'src/site-routes.ts');
  let routes = readFileSync(routesFile, 'utf8');
  routes = replaceBlock(
    routes,
    /export const localeTable = \{[\s\S]*?\} as const satisfies Record<string, \{ name: string; ogLocale: string \}>;/,
    `export const localeTable = {\n  en: { name: 'English', ogLocale: 'en_US' },\n  es: { name: 'Español', ogLocale: 'es_ES' },\n} as const satisfies Record<string, { name: string; ogLocale: string }>;`,
    'localeTable',
  );
  routes = replaceBlock(
    routes,
    /export const pages = \[[\s\S]*?\] as const satisfies readonly \{[\s\S]*?\}\[\];/,
    `export const pages = [\n  { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },\n  { key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: true },\n  { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },\n  { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },\n] as const satisfies readonly {\n  key: string;\n  path: string;\n  kind: PageKind;\n  nav?: 'main' | 'support';\n  sitemap: boolean;\n}[];`,
    'pages',
  );
  routes = replaceBlock(
    routes,
    /export const navMenus: readonly NavMenu\[\] = \[[\s\S]*?\];/,
    'export const navMenus: readonly NavMenu[] = [];',
    'navMenus',
  );
  writeFileSync(routesFile, routes);

  // Align src/site.ts Messages type source with the frozen 'en' default locale
  // (a derived site that dropped English may point defaultMessages to e.g. fr/messages.json).
  const siteFile = join(fixture, 'src/site.ts');
  writeFileSync(
    siteFile,
    replaceBlock(
      readFileSync(siteFile, 'utf8'),
      /^import type defaultMessages from ['"]\.\/content\/[^'"]+\/messages\.json['"];$/m,
      "import type defaultMessages from './content/en/messages.json';",
      'defaultMessages import',
    ),
  );

  // Freeze messages.json for en and es from whichever default locale messages exist in checkout.
  const sourceLocale = existsSync(join(checkout, 'src/content/en/messages.json'))
    ? 'en'
    : contentLocales(checkout)[0];
  const baseMessages = JSON.parse(
    readFileSync(join(checkout, `src/content/${sourceLocale}/messages.json`), 'utf8'),
  );
  if (baseMessages.navigation && 'menus' in baseMessages.navigation) {
    delete baseMessages.navigation.menus;
  }
  rewriteTemplateLeaves(baseMessages);

  // Reset src/content to frozen en/es messages, base pages, and empty articles dirs.
  rmSync(join(fixture, 'src/content'), { recursive: true, force: true });
  for (const locale of ['en', 'es']) {
    mkdirSync(join(fixture, `src/content/${locale}`), { recursive: true });
    writeFileSync(
      join(fixture, `src/content/${locale}/messages.json`),
      JSON.stringify(baseMessages, null, 2),
    );
    writePage(fixture, locale, 'contact', launchCopy, '<!-- Replaced reference site copy -->\n');
    for (const page of ['privacy', 'terms']) {
      writePage(fixture, locale, page, 'Owner approved legal copy');
    }
    mkdirSync(join(fixture, `src/content/articles/${locale}`), { recursive: true });
  }

  // Freeze brand assets, icon.svg, site-data.json, and wrangler.jsonc.
  for (const path of Object.values(launchBrandAssets)) {
    const file = join(fixture, 'public', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, minimalPng);
  }
  writeFileSync(
    join(fixture, 'public/icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>\n',
  );
  const wrangler = join(fixture, 'wrangler.jsonc');
  writeFileSync(
    wrangler,
    readFileSync(wrangler, 'utf8').replace(/"name": "[^"]*"/, '"name": "configured-business"'),
  );
  writeFileSync(
    join(fixture, 'src/site-data.json'),
    JSON.stringify(
      {
        ...launchIdentity,
        readiness: {
          ownerConfirmedIdentity: true,
          legalReviewed: { en: true, es: true },
        },
      },
      null,
      2,
    ),
  );

  return {
    fixture,
    runAstro: (args, env = {}) =>
      spawnSync(process.execPath, [join(checkout, 'node_modules/astro/bin/astro.mjs'), ...args], {
        cwd: fixture,
        env: {
          ...process.env,
          ASTRO_TELEMETRY_DISABLED: '1',
          WRANGLER_SEND_METRICS: 'false',
          ...env,
        },
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      }),
    runReadiness: (env = {}) =>
      spawnSync(process.execPath, [join(fixture, 'scripts/readiness.mjs')], {
        cwd: fixture,
        env: {
          ...process.env,
          ...productionPrerequisites,
          PUBLIC_APP_ENV: 'production',
          PUBLIC_SITE_URL: 'https://supplier.co.uk',
          ...env,
        },
        encoding: 'utf8',
      }),
  };
}

test('Content Collections render rich Markdown/MDX, transform links, exclude drafts, and validate frontmatter', async () => {
  const { fixture, runAstro } = createFrozenBilingualFixture('astro-collections-');
  try {
    // Add a rich MDX article in Spanish to test MDX + headings h2-h6 + italics + blockquote +
    // nested list + code block + table + image + locale link prefixing + external link rel + unsafe href.
    writeFileSync(
      join(fixture, 'src/content/articles/es/rich-mdx.mdx'),
      `---
title: Guía rica en MDX
description: Prueba de elementos Markdown y MDX.
publishDate: 2026-10-02
draft: false
author: Equipo Editorial
tags:
  - mdx
---

## Sección principal

Texto con *cursiva* y [enlace interno](/contact) y [enlace externo](https://astro.build) y [malo](javascript:alert(1)).

### Subsección H3

#### Nivel H4

##### Nivel H5

###### Nivel H6

> Una cita destacada.

- Elemento padre
  - Elemento anidado

\`\`\`js
const ok = true;
\`\`\`

| Columna | Valor |
| --- | --- |
| Estado | Activo |

![Ejemplo](/icon.svg)
`,
    );

    // Add a draft article in both locales; it must stay out of routes, sitemap, llms.txt, and rss.xml.
    for (const locale of ['en', 'es']) {
      writeFileSync(
        join(fixture, `src/content/articles/${locale}/secret-draft.md`),
        `---
title: Secret Draft ${locale}
description: Must never be published.
publishDate: 2026-10-03
draft: true
author: Editorial Team
tags:
  - internal
---

Unpublished draft body.
`,
      );
    }

    const runBuild = () =>
      runAstro(['build'], {
        PUBLIC_APP_ENV: 'experiment',
        PUBLIC_SITE_URL: 'https://example.invalid',
      });

    const ok = runBuild();
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);

    const mdxHtml = readFileSync(
      join(fixture, 'dist/client/es/articles/rich-mdx/index.html'),
      'utf8',
    );
    // H2 TOC entry + headings h2-h6
    assert.match(mdxHtml, /class="content-toc"/);
    assert.match(mdxHtml, /href="#secci/);
    for (const tag of [
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'em',
      'blockquote',
      'pre',
      'code',
      'table',
      'img',
    ]) {
      assert.match(mdxHtml, new RegExp(`<${tag}\\b`), `renders <${tag}>`);
    }
    // Nested list
    assert.match(mdxHtml, /<ul>[\s\S]*<ul>[\s\S]*Elemento anidado/);
    // Accessible table wrapper + scope="col"
    assert.match(mdxHtml, /class="content-table"[^>]*role="region"[^>]*tabindex="0"/);
    assert.match(mdxHtml, /<th[^>]*scope="col"/);
    // Locale prefixing on Spanish internal link, external link attributes, unsafe scheme stripped
    assert.match(mdxHtml, /href="\/es\/contact"/);
    assert.match(
      mdxHtml,
      /href="https:\/\/astro\.build"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/,
    );
    assert.doesNotMatch(mdxHtml, /javascript:alert/);

    // Draft article excluded everywhere
    assert.ok(!existsSync(join(fixture, 'dist/client/articles/secret-draft/index.html')));
    assert.ok(!existsSync(join(fixture, 'dist/client/es/articles/secret-draft/index.html')));
    for (const manifest of ['sitemap.xml', 'llms.txt', 'rss.xml']) {
      const content = readFileSync(join(fixture, 'dist/client', manifest), 'utf8');
      assert.doesNotMatch(content, /secret-draft|Secret Draft/, `${manifest} excludes drafts`);
    }
    const rss = readFileSync(join(fixture, 'dist/client/rss.xml'), 'utf8');
    assert.match(rss, /Guía rica en MDX/);
    assert.match(rss, /<link>https:\/\/example\.invalid\/es\/articles\/rich-mdx<\/link>/);

    // Invalid frontmatter fails the build via Zod schema validation
    writeFileSync(
      join(fixture, 'src/content/articles/en/broken.md'),
      `---
title: Broken Article
description: Missing publishDate and author
---

Body.
`,
    );
    const broken = runBuild();
    assert.notEqual(broken.status, 0, 'invalid frontmatter must fail build');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('image URLs in hero frontmatter and Markdown body enforce http(s):// or root-relative paths', async () => {
  // Unit check for both allowed forms and all disallowed forms (including schemeless authority).
  for (const allowed of [
    '/icon.svg',
    '/brand/hero.png',
    'https://cdn.example.com/hero.png',
    'http://cdn.example.com/hero.png',
  ]) {
    assert.equal(isSafeImageSrc(allowed), true, `allows ${allowed}`);
  }
  for (const disallowed of [
    '',
    'hero.png',
    './hero.png',
    '../hero.png',
    '//cdn.example.com/hero.png',
    'https:example.com',
    'http:example.com',
    'javascript:alert(1)',
    'data:image/svg+xml,<svg/>',
    '/bad path.png',
    'https://',
  ]) {
    assert.equal(isSafeImageSrc(disallowed), false, `rejects ${disallowed}`);
  }
  assert.equal(resolveMarkdownHref('https:example.com', 'en'), undefined);
  assert.equal(resolveMarkdownHref('http:example.com', 'en'), undefined);
  assert.equal(resolveMarkdownHref('https://example.com/docs', 'en'), 'https://example.com/docs');

  // Direct rehype plugin check on HAST <img> elements (including relative paths).
  const tree = {
    type: 'root',
    children: [
      { type: 'element', tagName: 'img', properties: { src: '/icon.svg', alt: 'root' } },
      {
        type: 'element',
        tagName: 'img',
        properties: { src: 'https://cdn.example.com/ok.png', alt: 'https' },
      },
      { type: 'element', tagName: 'img', properties: { src: './local.png', alt: 'dot' } },
      { type: 'element', tagName: 'img', properties: { src: '../parent.png', alt: 'parent' } },
      { type: 'element', tagName: 'img', properties: { src: 'bare.png', alt: 'bare' } },
      {
        type: 'element',
        tagName: 'img',
        properties: { src: '//cdn.example.com/bad.png', alt: 'proto' },
      },
      {
        type: 'element',
        tagName: 'img',
        properties: { src: 'https:example.com', alt: 'no-slash' },
      },
      { type: 'element', tagName: 'img', properties: { src: 'javascript:alert(1)', alt: 'js' } },
      {
        type: 'element',
        tagName: 'img',
        properties: { src: 'data:image/svg+xml,<svg/>', alt: 'data' },
      },
    ],
  };
  rehypeContent()(tree, { path: '/repo/src/content/articles/en/test.md' });
  assert.equal(tree.children[0].properties.src, '/icon.svg');
  assert.equal(tree.children[1].properties.src, 'https://cdn.example.com/ok.png');
  for (let i = 2; i < tree.children.length; i += 1) {
    assert.equal(tree.children[i].properties.src, undefined, `strips disallowed img #${i}`);
  }

  const { fixture, runAstro } = createFrozenBilingualFixture('astro-images-');
  try {
    const runBuild = () =>
      runAstro(['build'], {
        PUBLIC_APP_ENV: 'experiment',
        PUBLIC_SITE_URL: 'https://example.invalid',
      });

    // Allowed hero image forms: root-relative string and https:// object; body mixes allowed and disallowed img src.
    writeFileSync(
      join(fixture, 'src/content/articles/en/hero-root.md'),
      `---
title: Root-relative hero
description: Tests root-relative hero image and body image filtering.
publishDate: 2026-10-05
draft: false
author: Editorial Team
image: /icon.svg
---

![Root ok](/icon.svg)
![Https ok](https://cdn.example.com/body.png)
![Proto relative](//cdn.example.com/bad.png)
![Js scheme](javascript:alert(1))
![Data scheme](data:image/svg+xml,<svg/>)
`,
    );
    writeFileSync(
      join(fixture, 'src/content/articles/en/hero-https.md'),
      `---
title: HTTPS hero
description: Tests https hero image object.
publishDate: 2026-10-06
draft: false
author: Editorial Team
image:
  src: https://cdn.example.com/hero.png
  alt: Remote hero
---

Body text.
`,
    );

    const ok = runBuild();
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const rootHtml = readFileSync(
      join(fixture, 'dist/client/articles/hero-root/index.html'),
      'utf8',
    );
    assert.match(rootHtml, /<figure class="article-hero"><img src="\/icon\.svg"/);
    assert.match(rootHtml, /src="https:\/\/cdn\.example\.com\/body\.png"/);
    for (const bad of ['//cdn.example.com/bad.png', 'javascript:alert', 'data:image/svg+xml']) {
      assert.ok(!rootHtml.includes(bad), `body img must strip disallowed src: ${bad}`);
    }
    const httpsHtml = readFileSync(
      join(fixture, 'dist/client/articles/hero-https/index.html'),
      'utf8',
    );
    assert.match(
      httpsHtml,
      /<figure class="article-hero"><img src="https:\/\/cdn\.example\.com\/hero\.png" alt="Remote hero"/,
    );

    // Disallowed hero image forms must fail schema validation at build time.
    for (const [label, imageYaml] of [
      ['relative string', 'image: ./hero.png'],
      ['bare relative object', 'image:\n  src: images/hero.png\n  alt: Bad'],
      ['schemeless authority', 'image: https:example.com'],
      ['javascript scheme', 'image: javascript:alert(1)'],
      ['protocol-relative', 'image: //cdn.example.com/hero.png'],
    ]) {
      const badFile = join(fixture, 'src/content/articles/en/bad-hero.md');
      writeFileSync(
        badFile,
        `---
title: Bad hero
description: Must fail schema validation.
publishDate: 2026-10-07
draft: false
author: Editorial Team
${imageYaml}
---

Body.
`,
      );
      const res = runBuild();
      assert.notEqual(res.status, 0, `hero image (${label}) must fail build`);
      rmSync(badFile, { force: true });
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('derived sites handle zero articles, renamed slugs, new real articles, and README page additions', async () => {
  const { fixture, runAstro, runReadiness } =
    createFrozenBilingualFixture('astro-derived-articles-');
  try {
    const runBuild = () =>
      runAstro(['build'], {
        ...productionPrerequisites,
        PUBLIC_APP_ENV: 'production',
        PUBLIC_SITE_URL: 'https://supplier.co.uk',
      });

    // 1. Zero-article derived site: remove articles completely; build succeeds, manifests exclude /articles,
    //    /rss.xml has 0 items, and /articles & /es/articles hreflang/switcher stay on articles (not home).
    rmSync(join(fixture, 'src/content/articles'), { recursive: true, force: true });
    let res = runBuild();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const zeroSitemap = readFileSync(join(fixture, 'dist/client/sitemap.xml'), 'utf8');
    const zeroLlms = readFileSync(join(fixture, 'dist/client/llms.txt'), 'utf8');
    const zeroRss = readFileSync(join(fixture, 'dist/client/rss.xml'), 'utf8');
    assert.doesNotMatch(zeroSitemap, /\/articles/);
    assert.doesNotMatch(zeroLlms, /\/articles/);
    assert.doesNotMatch(zeroRss, /<item>/);
    const enIndex = readFileSync(join(fixture, 'dist/client/articles/index.html'), 'utf8');
    const esIndex = readFileSync(join(fixture, 'dist/client/es/articles/index.html'), 'utf8');
    assert.match(enIndex, /noindex,nofollow/);
    assert.match(enIndex, /hreflang="es" href="https:\/\/supplier\.co\.uk\/es\/articles"/);
    assert.match(enIndex, /data-locale-link="es" href="\/es\/articles"/);
    assert.match(esIndex, /hreflang="en" href="https:\/\/supplier\.co\.uk\/articles"/);
    assert.match(esIndex, /data-locale-link="en" href="\/articles"/);

    // 2. Rename/publish a custom slug and add a new single-locale real article.
    mkdirSync(join(fixture, 'src/content/articles/en'), { recursive: true });
    mkdirSync(join(fixture, 'src/content/articles/es'), { recursive: true });
    writeFileSync(
      join(fixture, 'src/content/articles/en/launch-notes.md'),
      `---
title: Launch Notes
description: First production release notes.
publishDate: 2026-10-10
draft: false
author: Operations
---

## Overview

Published launch notes.
`,
    );
    writeFileSync(
      join(fixture, 'src/content/articles/es/launch-notes.md'),
      `---
title: Notas de lanzamiento
description: Primeras notas de lanzamiento.
publishDate: 2026-10-10
draft: false
author: Operaciones
---

## Resumen

Notas publicadas.
`,
    );
    writeFileSync(
      join(fixture, 'src/content/articles/en/factory-tour.md'),
      `---
title: Factory Tour
description: Inside our Leeds workshop.
publishDate: 2026-10-12
draft: false
author: Operations
---

## Workshop

Real derived article in English only.
`,
    );

    // 3. Follow the updated README "加一个页面" recipe: register `services` in src/site-routes.ts
    //    and write src/content/pages/{en,es}/services.md; verify readiness and bilingual HTML.
    const routesFile = join(fixture, 'src/site-routes.ts');
    writeFileSync(
      routesFile,
      readFileSync(routesFile, 'utf8').replace(
        /^( *\{ key: 'contact'.*\n)/m,
        `$1  { key: 'services', path: '/services', kind: 'content', nav: 'main', sitemap: true },\n`,
      ),
    );
    writeFileSync(
      join(fixture, 'src/content/pages/en/services.md'),
      `---
title: Services
description: Engineering and supply services.
updatedAt: 2026-10-12
seo:
  title: Services
  description: Engineering and supply services.
---

## Capabilities

Custom machining and pressure testing.
`,
    );

    // Missing Spanish file must be caught by readiness before adding it.
    const missingReadiness = runReadiness();
    assert.notEqual(missingReadiness.status, 0, 'readiness fails when es/services.md is missing');
    assert.match(
      missingReadiness.stderr,
      /src\/content\/pages\/es\/services\.md is missing/,
      'readiness reports missing es/services.md',
    );
    writeFileSync(
      join(fixture, 'src/content/pages/es/services.md'),
      `---
title: Servicios
description: Servicios de ingeniería y suministro.
updatedAt: 2026-10-12
seo:
  title: Servicios
  description: Servicios de ingeniería y suministro.
---

## Capacidades

Mecanizado a medida y pruebas de presión.
`,
    );
    const okReadiness = runReadiness();
    assert.equal(okReadiness.status, 0, okReadiness.stdout + okReadiness.stderr);

    res = runBuild();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const sitemap = readFileSync(join(fixture, 'dist/client/sitemap.xml'), 'utf8');
    const rss = readFileSync(join(fixture, 'dist/client/rss.xml'), 'utf8');
    assert.match(sitemap, /<loc>https:\/\/supplier\.co\.uk\/articles\/launch-notes<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/supplier\.co\.uk\/es\/articles\/launch-notes<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/supplier\.co\.uk\/articles\/factory-tour<\/loc>/);
    assert.doesNotMatch(sitemap, /\/articles\/welcome/);
    assert.match(sitemap, /<loc>https:\/\/supplier\.co\.uk\/services<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/supplier\.co\.uk\/es\/services<\/loc>/);
    assert.equal((rss.match(/<item>/g) || []).length, 3);
    assert.match(
      readFileSync(join(fixture, 'dist/client/services/index.html'), 'utf8'),
      /Custom machining and pressure testing/,
    );
    assert.match(
      readFileSync(join(fixture, 'dist/client/es/services/index.html'), 'utf8'),
      /Mecanizado a medida y pruebas de presión/,
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('migrating legacy derived messages.json without articles fails until articles keys are merged without overwriting custom copy', async () => {
  const { fixture, runAstro, runReadiness } = createFrozenBilingualFixture('astro-legacy-msg-');
  try {
    const customHeadline = 'Northwind Custom Headline Preserved';
    const savedArticles = {};
    for (const locale of ['en', 'es']) {
      const file = join(fixture, `src/content/${locale}/messages.json`);
      const msg = JSON.parse(readFileSync(file, 'utf8'));
      savedArticles[locale] = msg.articles;
      delete msg.articles;
      msg.home.title = `${customHeadline} (${locale})`;
      writeFileSync(file, JSON.stringify(msg, null, 2));
    }

    // Legacy messages.json without `articles` must fail astro check and build even with zero articles.
    const failedCheck = runAstro(['check']);
    assert.notEqual(
      failedCheck.status,
      0,
      'astro check must fail when legacy messages.json lacks articles keys',
    );
    const failedBuild = runAstro(['build'], {
      ...productionPrerequisites,
      PUBLIC_APP_ENV: 'production',
      PUBLIC_SITE_URL: 'https://supplier.co.uk',
    });
    assert.notEqual(
      failedBuild.status,
      0,
      'astro build must fail when legacy messages.json lacks articles keys',
    );

    // Follow README migration step 2: merge only `articles` into each locale without overwriting custom copy.
    for (const locale of ['en', 'es']) {
      const file = join(fixture, `src/content/${locale}/messages.json`);
      const msg = JSON.parse(readFileSync(file, 'utf8'));
      msg.articles = savedArticles[locale];
      writeFileSync(file, JSON.stringify(msg, null, 2));
    }

    const okCheck = runAstro(['check']);
    assert.equal(okCheck.status, 0, okCheck.stdout + okCheck.stderr);
    const okReadiness = runReadiness();
    assert.equal(okReadiness.status, 0, okReadiness.stdout + okReadiness.stderr);
    const okBuild = runAstro(['build'], {
      ...productionPrerequisites,
      PUBLIC_APP_ENV: 'production',
      PUBLIC_SITE_URL: 'https://supplier.co.uk',
    });
    assert.equal(okBuild.status, 0, okBuild.stdout + okBuild.stderr);

    // Verify owner's custom copy survived migration alongside the new /articles routes.
    assert.match(
      readFileSync(join(fixture, 'dist/client/index.html'), 'utf8'),
      new RegExp(customHeadline),
    );
    assert.match(
      readFileSync(join(fixture, 'dist/client/es/index.html'), 'utf8'),
      new RegExp(customHeadline),
    );
    assert.ok(existsSync(join(fixture, 'dist/client/articles/index.html')));
    assert.ok(existsSync(join(fixture, 'dist/client/es/articles/index.html')));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('non-en/es default locale derived site (fr-only with .mdx terms) fails check/build without articles and passes after merging articles', async () => {
  const { fixture, runAstro, runReadiness } = createFrozenBilingualFixture('astro-fr-only-');
  try {
    // Reconfigure fixture to a valid fr-only derived site:
    // - src/site-routes.ts registers only `fr`
    // - src/site.ts points defaultMessages type source to ./content/fr/messages.json
    // - src/content/pages/fr/terms.mdx uses MDX instead of .md
    const routesFile = join(fixture, 'src/site-routes.ts');
    writeFileSync(
      routesFile,
      replaceBlock(
        readFileSync(routesFile, 'utf8'),
        /export const localeTable = \{[\s\S]*?\} as const satisfies Record<string, \{ name: string; ogLocale: string \}>;/,
        `export const localeTable = {\n  fr: { name: 'Français', ogLocale: 'fr_FR' },\n} as const satisfies Record<string, { name: string; ogLocale: string }>;`,
        'localeTable',
      ),
    );
    const siteFile = join(fixture, 'src/site.ts');
    writeFileSync(
      siteFile,
      replaceBlock(
        readFileSync(siteFile, 'utf8'),
        /^import type defaultMessages from ['"]\.\/content\/[^'"]+\/messages\.json['"];$/m,
        "import type defaultMessages from './content/fr/messages.json';",
        'defaultMessages import',
      ),
    );

    const frMessages = JSON.parse(
      readFileSync(join(fixture, 'src/content/en/messages.json'), 'utf8'),
    );
    const savedArticles = frMessages.articles;
    delete frMessages.articles;
    frMessages.home.title = 'Atelier Nordique — Titre Personnalisé';

    rmSync(join(fixture, 'src/content'), { recursive: true, force: true });
    mkdirSync(join(fixture, 'src/content/fr'), { recursive: true });
    writeFileSync(
      join(fixture, 'src/content/fr/messages.json'),
      JSON.stringify(frMessages, null, 2),
    );
    writePage(fixture, 'fr', 'contact', launchCopy);
    writePage(fixture, 'fr', 'privacy', 'Owner approved legal copy');
    writePage(fixture, 'fr', 'terms', 'Owner approved legal copy', '', 'terms', 'mdx');

    writeFileSync(
      join(fixture, 'src/site-data.json'),
      JSON.stringify(
        {
          ...launchIdentity,
          readiness: {
            ownerConfirmedIdentity: true,
            legalReviewed: { fr: true },
          },
        },
        null,
        2,
      ),
    );

    // Without `articles`, astro check and astro build must fail.
    const failedCheck = runAstro(['check']);
    assert.notEqual(
      failedCheck.status,
      0,
      'astro check must fail when fr/messages.json lacks articles',
    );
    const failedBuild = runAstro(['build'], {
      ...productionPrerequisites,
      PUBLIC_APP_ENV: 'production',
      PUBLIC_SITE_URL: 'https://supplier.co.uk',
    });
    assert.notEqual(
      failedBuild.status,
      0,
      'astro build must fail when fr/messages.json lacks articles',
    );

    // Merge `articles` without overwriting custom copy: check, readiness, and build must all pass.
    frMessages.articles = savedArticles;
    writeFileSync(
      join(fixture, 'src/content/fr/messages.json'),
      JSON.stringify(frMessages, null, 2),
    );
    const okCheck = runAstro(['check']);
    assert.equal(okCheck.status, 0, okCheck.stdout + okCheck.stderr);
    const okReadiness = runReadiness();
    assert.equal(okReadiness.status, 0, okReadiness.stdout + okReadiness.stderr);
    const okBuild = runAstro(['build'], {
      ...productionPrerequisites,
      PUBLIC_APP_ENV: 'production',
      PUBLIC_SITE_URL: 'https://supplier.co.uk',
    });
    assert.equal(okBuild.status, 0, okBuild.stdout + okBuild.stderr);
    assert.match(
      readFileSync(join(fixture, 'dist/client/index.html'), 'utf8'),
      /Atelier Nordique — Titre Personnalisé/,
    );
    assert.ok(existsSync(join(fixture, 'dist/client/terms/index.html')));
    assert.ok(existsSync(join(fixture, 'dist/client/articles/index.html')));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
