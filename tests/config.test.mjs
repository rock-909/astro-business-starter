import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify as stringifyYaml } from 'yaml';
import ts from 'typescript';
import { assertValidMessages, assertValidSiteConfig } from '../src/site-schema.ts';
import { locales, navMenuIssues, pages as registeredPages } from '../src/site-routes.ts';
import { launchEnv, readinessIssues } from '../scripts/readiness.mjs';
import { startHarness } from './harness.mjs';
import {
  astroBuildFlags,
  astroConfigFlags,
  clearTestBuildRoots,
  derivedRoot,
  minimalPng,
  stageFixtureSite,
  templateRoot,
  testBuildDir,
  writeDerivedSite,
  writeOwnedFile,
  writeTemplateSite,
} from './derived-site.mjs';
import {
  loadSite,
  publishedArticles,
  testBuildEnv,
  testBuildSpawnOptions,
  testOfflineEnv,
} from './site-config.mjs';
import {
  buildSitemapFixture,
  createFixtureCanonical,
  createSitemapFixture,
} from './sitemap-fixture.mjs';
import { isSafeImageSrc, rehypeContent, resolveMarkdownHref } from '../src/lib/rehype-content.ts';

const identity = JSON.parse(
  readFileSync(new URL('../src/site-data.json', import.meta.url), 'utf8'),
);
// Owner-rewritten copy for every template phrase a derived site must replace before launch,
// plus its own share image and Worker name.
const launchCopy = 'Owner approved copy';
const unwrapTypeExpression = (node) => {
  while (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
  ) {
    node = node.expression;
  }
  return node;
};
// Enabled locales in declared order from a checkout/fixture's `src/site-routes.ts`,
// ignoring disabled locale directories that may remain on disk under `src/content/`.
const contentLocales = (root) => {
  const routesPath = join(root, 'src/site-routes.ts');
  const source = ts.createSourceFile(
    routesPath,
    readFileSync(routesPath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  let table;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'localeTable' &&
      node.initializer
    ) {
      table = unwrapTypeExpression(node.initializer);
      return;
    }
    if (!table) ts.forEachChild(node, visit);
  };
  visit(source);
  if (!table || !ts.isObjectLiteralExpression(table)) {
    throw new Error(`Cannot read localeTable object literal from ${routesPath}`);
  }
  const enabled = table.properties.map((prop) => {
    if (
      !ts.isPropertyAssignment(prop) ||
      (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))
    ) {
      throw new Error(`Unsupported localeTable entry in ${routesPath}`);
    }
    return prop.name.text;
  });
  if (!enabled.length)
    throw new Error(`localeTable in ${routesPath} must define at least one locale`);
  return enabled;
};
const readStringProperty = (obj, propName) => {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (name !== propName) continue;
    const val = unwrapTypeExpression(prop.initializer);
    if (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) return val.text;
  }
  return undefined;
};
// Registered non-home pages in declared order from a checkout/fixture's `src/site-routes.ts`,
// independent of object property order.
const contentPages = (root) => {
  const routesPath = join(root, 'src/site-routes.ts');
  const source = ts.createSourceFile(
    routesPath,
    readFileSync(routesPath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  let table;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'pages' &&
      node.initializer
    ) {
      table = unwrapTypeExpression(node.initializer);
      return;
    }
    if (!table) ts.forEachChild(node, visit);
  };
  visit(source);
  if (!table || !ts.isArrayLiteralExpression(table)) {
    throw new Error(`Cannot read pages array literal from ${routesPath}`);
  }
  return table.elements
    .filter(ts.isObjectLiteralExpression)
    .map((element) => ({
      key: readStringProperty(element, 'key'),
      kind: readStringProperty(element, 'kind'),
    }))
    .filter((entry) => entry.key && entry.kind && entry.kind !== 'home');
};
const readArrayProperty = (obj, propName) => {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (name !== propName) continue;
    const val = unwrapTypeExpression(prop.initializer);
    if (ts.isArrayLiteralExpression(val)) return val;
  }
  return undefined;
};
// Registered header submenus from a checkout/fixture's `src/site-routes.ts`,
// independent of object property order.
const contentNavMenus = (root) => {
  const routesPath = join(root, 'src/site-routes.ts');
  const source = ts.createSourceFile(
    routesPath,
    readFileSync(routesPath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  let table;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'navMenus' &&
      node.initializer
    ) {
      table = unwrapTypeExpression(node.initializer);
      return;
    }
    if (!table) ts.forEachChild(node, visit);
  };
  visit(source);
  if (!table || !ts.isArrayLiteralExpression(table)) {
    throw new Error(`Cannot read navMenus array literal from ${routesPath}`);
  }
  return table.elements
    .filter(ts.isObjectLiteralExpression)
    .map((menuObj) => {
      const key = readStringProperty(menuObj, 'key');
      const groupsArr = readArrayProperty(menuObj, 'groups');
      if (!key || !groupsArr) return null;
      const groups = groupsArr.elements
        .filter(ts.isObjectLiteralExpression)
        .map((groupObj) => {
          const groupKey = readStringProperty(groupObj, 'key');
          const linksArr = readArrayProperty(groupObj, 'links');
          if (!groupKey || !linksArr) return null;
          const links = linksArr.elements
            .filter(ts.isObjectLiteralExpression)
            .map((linkObj) => {
              const page = readStringProperty(linkObj, 'page');
              if (page !== undefined) return { page };
              const linkKey = readStringProperty(linkObj, 'key');
              if (linkKey !== undefined) return { key: linkKey };
              return null;
            })
            .filter(Boolean);
          return { key: groupKey, links };
        })
        .filter(Boolean);
      return { key, groups };
    })
    .filter(Boolean);
};
const defaultMenuLabels = (menus) =>
  menus.length
    ? Object.fromEntries(
        menus.map((menu, menuIndex) => {
          let linkIndex = 0;
          return [
            menu.key,
            {
              label: `Menu ${menuIndex + 1}`,
              groups: Object.fromEntries(
                menu.groups.map((group, groupIndex) => [group.key, `Group ${groupIndex + 1}`]),
              ),
              links: Object.fromEntries(
                menu.groups.flatMap((group) =>
                  group.links
                    .filter((link) => 'key' in link)
                    .map((link) => [link.key, `Link ${++linkIndex}`]),
                ),
              ),
            },
          ];
        }),
      )
    : undefined;
// Independent minimal launch-ready messages satisfying messagesSchema without importing
// production matchers or copying live repository content. Includes valid business terms
// ("Contact Northwind Valves", "Reference", "Send inquiry") and keeps experiment.label
// to verify templateOnlyKeys exemption.
const createLaunchMessages = (menus) => ({
  theme: { system: 'System', light: 'Light', dark: 'Dark' },
  accessibility: {
    skipToContent: 'Skip to main content',
    mainNavigation: 'Main navigation',
    themeSelector: 'Theme selector',
    opensInNewTab: 'opens in a new tab',
    footerNavigation: 'Footer navigation',
    openMenu: 'Open navigation menu',
    closeMenu: 'Close navigation menu',
    mobileNavigation: 'Mobile navigation menu',
    language: 'Languages: {language}',
  },
  cookie: {
    title: 'Cookie preferences',
    description: 'Choose optional cookie preferences for site analytics and advertising.',
    analytics: 'Analytics',
    advertising: 'Advertising',
    learnMore: 'Privacy Policy',
    acceptAll: 'Allow all',
    saveChoices: 'Save choices',
    customize: 'Customize',
    rejectAll: 'Reject all',
    settings: 'Cookie settings',
  },
  languageSuggestion: {
    label: 'Language suggestion',
    message: 'This page is available in another language.',
    switchAction: 'Switch language',
    dismiss: 'Close',
  },
  'structured-data': {
    website: { description: 'Industrial valve supplier for water utilities.' },
  },
  errors: {
    notFound: {
      title: 'Page not found',
      description: 'The requested page could not be found.',
      goHome: 'Back to homepage',
    },
  },
  legal: { tableOfContents: 'Table of Contents', faq: 'Frequently asked questions' },
  articles: {
    title: 'Articles',
    description: 'Technical notes and updates from Northwind Valves.',
    readMore: 'Read article',
    backToArticles: 'Back to articles',
    publishedOn: 'Published on',
    updatedOn: 'Updated on',
    byAuthor: 'By {author}',
    rssFeed: 'RSS feed',
    empty: 'No articles published yet.',
  },
  navigation: {
    home: 'Home',
    contactSales: 'Contact Northwind Valves',
    language: 'Languages',
    ...(menus ? { menus } : {}),
  },
  footer: {
    columns: { navigation: 'Site', support: 'Legal', social: 'Connect' },
    sections: {
      navigation: { home: 'Home', contact: 'Contact' },
      support: { privacy: 'Privacy Policy', terms: 'Terms of Service' },
    },
  },
  home: {
    metadata: {
      title: 'Northwind Valves — Industrial Valves',
      description: 'Gate, ball and check valves for water utilities.',
    },
    title: 'Valves for water networks',
    description: 'Gate, ball and check valves shipped directly from our Leeds workshop.',
    contactLink: 'Contact Northwind Valves',
  },
  contact: { panel: { contactTitle: 'Contact Northwind Valves' } },
  inquiry: {
    form: {
      optional: 'optional',
      fullName: 'Full name',
      email: 'Email address',
      message: 'Message',
      messageHint: 'Share your valve specification, delivery schedule, or project details.',
      messageCounter: '{count} / {max}',
      submit: 'Send inquiry',
      submitting: 'Sending…',
      submitHelper: {
        verificationLoading: 'Waiting for security verification to load.',
        verificationRequired: 'Complete security verification to enable sending.',
        verificationExpired: 'Complete security verification again to enable sending.',
        verificationUnavailable: 'Security verification is unavailable right now.',
        submitting: 'Sending your inquiry…',
        cooldown: 'Wait about a minute before sending another inquiry.',
      },
      success: 'Received. Our engineering team will review your inquiry and reply shortly.',
      referenceLabel: 'Reference',
      statusPrefix: { success: 'Done:', warning: 'Notice:', error: 'Error:' },
      privacyNotice: 'By submitting this form, you agree to our {privacy} and {terms}.',
      noJsExplanation: 'The secure inquiry form requires JavaScript for bot verification.',
      noJsEmailPrefix: 'Email us directly at',
      contactAriaLabel: 'Contact Northwind Valves',
      turnstile: {
        loading: 'Loading security check…',
        unavailable: 'Security verification is temporarily unavailable.',
        loadFailed: 'Security check did not load.',
        retry: 'Retry security check',
        expired: 'Security verification expired. Please complete it again.',
        rescueAfterEmail: 'Include your requirement and contact details.',
      },
      errors: {
        fieldSummary: 'Please review the highlighted fields and try again.',
        securitySummary: 'Security verification did not complete. Please try again.',
        fullName: {
          required: 'Full name is required',
          invalid: 'Full name contains invalid characters',
          tooLong: 'Full name must be 100 characters or fewer',
        },
        email: {
          required: 'Email address is required',
          invalid: 'Please enter a valid email address',
          tooLong: 'Email must be 254 characters or fewer',
        },
        message: {
          invalid: 'Message contains invalid characters',
          tooLong: 'Message must be 2000 characters or fewer',
        },
        rateLimitSummary: 'Too many attempts. Wait about a minute, then send your inquiry again.',
        rateLimitReady: 'You can send your inquiry again now.',
      },
      website: 'Website',
      unknown: 'We could not confirm the result. Your details are kept below.',
      unknownNoEmail: 'We could not confirm the result. Your details are kept below.',
      localePending: 'Wait for the inquiry result before switching language.',
      localeStorageUnavailable: 'Your browser cannot preserve this draft across a language change.',
    },
  },
  experiment: {
    label: 'REFERENCE SITE',
    description: 'Isolated preview build',
  },
});
const removePage = (root, locale, page) => {
  for (const ext of ['md', 'mdx']) {
    rmSync(join(root, `src/content/pages/${locale}/${page}.${ext}`), { force: true });
  }
};
const writePage = (
  root,
  locale,
  page,
  text,
  comment = '',
  seoTitle = 'Northwind Valves Overview',
  title = 'Northwind Valves Overview',
  ext = 'md',
) => {
  removePage(root, locale, page);
  const frontmatter = stringifyYaml({
    title,
    updatedAt: '2026-10-25',
    seo: { title: seoTitle, description: text },
  }).trimEnd();
  writeOwnedFile(
    root,
    join(root, `src/content/pages/${locale}/${page}.${ext}`),
    `---\n${frontmatter}\n---\n\n${comment}${text}\n`,
  );
};
// Writes independent launch-ready copy for every active locale and registered non-home page,
// plus the launch identity's own brand files and Worker name.
function writeLaunchCopy(root) {
  for (const path of Object.values(launchBrandAssets)) {
    writeOwnedFile(root, join(root, 'public', path), minimalPng);
  }
  // The site's own Worker name, whatever the checkout ships.
  const wrangler = join(root, 'wrangler.jsonc');
  if (existsSync(wrangler)) {
    writeOwnedFile(
      root,
      wrangler,
      readFileSync(wrangler, 'utf8').replace(/"name": "[^"]*"/, '"name": "configured-business"'),
    );
  } else {
    writeOwnedFile(root, wrangler, JSON.stringify({ name: 'configured-business' }, null, 2));
  }
  const nonHomePages = contentPages(root);
  const menuLabels = defaultMenuLabels(contentNavMenus(root));
  for (const locale of contentLocales(root)) {
    const file = join(root, `src/content/${locale}/messages.json`);
    writeOwnedFile(root, file, JSON.stringify(createLaunchMessages(menuLabels)));
    for (const { key, kind } of nonHomePages) {
      if (kind === 'legal') {
        writePage(
          root,
          locale,
          key,
          'Owner approved legal copy',
          '',
          'Owner approved legal copy',
          'Owner approved legal copy',
        );
      } else if (key === 'contact') {
        // A leftover HTML comment naming the starter is not page copy.
        writePage(
          root,
          locale,
          key,
          'Contact Northwind Valves for industrial valve inquiries.',
          '<!-- Replaced reference site copy -->\n',
          'Contact Northwind Valves',
          'Contact Northwind Valves',
        );
      } else {
        writePage(
          root,
          locale,
          key,
          launchCopy,
          '',
          'Northwind Valves Overview',
          'Northwind Valves Overview',
        );
      }
    }
  }
}
// An independent minimal launch-ready fixture derived only from registered routes/locales,
// without copying live repository content, public assets, or wrangler.jsonc.
function launchFixture() {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-copy-'));
  mkdirSync(join(fixture, 'src'), { recursive: true });
  cpSync(resolve('src/site-routes.ts'), join(fixture, 'src/site-routes.ts'));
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
  // Validate every enabled language against the executable message contract and keep key shapes equal.
  const shapes = (value, path = '') =>
    value && typeof value === 'object'
      ? Object.entries(value).flatMap(([key, child]) => shapes(child, `${path}/${key}`))
      : [`${path}: ${typeof value}`];
  const [reference, ...others] = locales.map((locale) => {
    const raw = JSON.parse(
      readFileSync(new URL(`../src/content/${locale}/messages.json`, import.meta.url), 'utf8'),
    );
    assertValidMessages(locale, raw);
    return { locale, keys: shapes(raw).sort() };
  });
  for (const { locale, keys } of others) assert.deepEqual(keys, reference.keys, locale);
});

test('message contract rejects missing keys and wrong types across bilingual and en-less single-locale sites', async () => {
  const sampleLocale = locales[0];
  const sample = JSON.parse(
    readFileSync(new URL(`../src/content/${sampleLocale}/messages.json`, import.meta.url), 'utf8'),
  );
  // Optional siteDescription may be omitted; configured navigation.menus are preserved.
  const withMenus = structuredClone(sample);
  delete withMenus.navigation.siteDescription;
  withMenus.navigation.menus = {
    products: {
      label: 'Products',
      groups: { machines: 'Machines' },
      links: { catalogue: 'Catalogue' },
    },
  };
  assert.deepEqual(
    assertValidMessages(sampleLocale, withMenus).navigation.menus,
    withMenus.navigation.menus,
  );
  // Direct schema negative checks: missing required key and wrong value type.
  const missingKey = structuredClone(sample);
  delete missingKey.inquiry.form.privacyNotice;
  assert.throws(
    () => assertValidMessages(sampleLocale, missingKey),
    /Invalid messages[\s\S]*privacyNotice/,
  );
  const wrongType = structuredClone(sample);
  wrongType.inquiry.form.privacyNotice = 123;
  assert.throws(
    () => assertValidMessages(sampleLocale, wrongType),
    /Invalid messages[\s\S]*privacyNotice/,
  );
  // Real src/site.ts load: simultaneous deletion or type mutation across all enabled locales fails.
  const fixture = mkdtempSync(join(tmpdir(), 'astro-messages-'));
  try {
    cpSync(resolve('src'), join(fixture, 'src'), { recursive: true });
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');
    const mutateAll = (mutate) => {
      for (const locale of locales) {
        const file = join(fixture, `src/content/${locale}/messages.json`);
        const copy = JSON.parse(readFileSync(file, 'utf8'));
        mutate(copy);
        writeFileSync(file, JSON.stringify(copy));
      }
    };
    mutateAll((copy) => {
      delete copy.inquiry.form.privacyNotice;
    });
    await assert.rejects(loadSite(fixture), /Invalid messages[\s\S]*privacyNotice/);
    mutateAll((copy) => {
      copy.inquiry.form.privacyNotice = 123;
    });
    await assert.rejects(loadSite(fixture), /Invalid messages[\s\S]*privacyNotice/);
    // Single-locale site without en: valid es passes, missing required key in es fails.
    const nonEnLocale = locales.find((locale) => locale !== 'en') ?? sampleLocale;
    if (existsSync(join(fixture, 'src/content/en')) && nonEnLocale !== 'en') {
      rmSync(join(fixture, 'src/content/en'), { recursive: true, force: true });
    }
    const routesFile = join(fixture, 'src/site-routes.ts');
    const singleLocaleTable = JSON.stringify(
      { [nonEnLocale]: { name: nonEnLocale, ogLocale: 'es_ES' } },
      null,
      2,
    );
    writeFileSync(
      routesFile,
      readFileSync(routesFile, 'utf8').replace(
        /export const localeTable = \{[\s\S]*?\} as const/,
        `export const localeTable = ${singleLocaleTable} as const`,
      ),
    );
    const dataFile = join(fixture, 'src/site-data.json');
    const siteData = JSON.parse(readFileSync(dataFile, 'utf8'));
    siteData.readiness.legalReviewed = { [nonEnLocale]: false };
    writeFileSync(dataFile, JSON.stringify(siteData));
    const singleMsgFile = join(fixture, `src/content/${nonEnLocale}/messages.json`);
    const freshSingle = JSON.parse(
      readFileSync(new URL(`../src/content/${nonEnLocale}/messages.json`, import.meta.url), 'utf8'),
    );
    writeFileSync(singleMsgFile, JSON.stringify(freshSingle));
    const loaded = await loadSite(fixture);
    assert.equal(
      loaded.messages(nonEnLocale).inquiry.form.privacyNotice,
      freshSingle.inquiry.form.privacyNotice,
    );
    delete freshSingle.inquiry.form.privacyNotice;
    writeFileSync(singleMsgFile, JSON.stringify(freshSingle));
    const escapedLocale = nonEnLocale.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await assert.rejects(
      loadSite(fixture),
      new RegExp(`Invalid messages for "${escapedLocale}"[\\s\\S]*privacyNotice`),
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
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
    writePage(fixture, locale, 'terms', 'Owner approved legal copy', '', 'terms', 'terms', 'mdx');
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
  const { site, jsonLd, defaultLocale } = await loadSite();
  for (const company of [undefined, {}, { established: 2000 }, { name: '' }]) {
    assertValidSiteConfig({ ...identity, company });
    site.company = company;
    const graph = JSON.parse(jsonLd(defaultLocale, 'home', 'Title', 'Description'))['@graph'];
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
  const organization = JSON.parse(jsonLd(defaultLocale, 'home', 'Title', 'Description'))[
    '@graph'
  ].find((item) => item['@type'] === 'Organization');
  assert.equal(organization.name, company.name);
  assert.equal(organization.address.addressLocality, 'Madrid');
  assert.equal(organization.foundingDate, '2000');
});

test('jsonLd stays inert inside a script element and round-trips hostile names', async () => {
  const { site, jsonLd, defaultLocale } = await loadSite();
  const hostile = `A&B "Co" 'Ltd' <b>x</b> </script><script>alert(1)</script>\u2028`;
  site.name = hostile;
  site.company = { name: hostile };
  const output = jsonLd(defaultLocale, 'contact', hostile, hostile);
  for (const raw of ['<', '>', '&', '\u2028']) {
    assert.ok(!output.includes(raw), `raw ${JSON.stringify(raw)} in JSON-LD`);
  }
  const graph = JSON.parse(output)['@graph'];
  const byType = (type) => graph.find((item) => item['@type'] === type);
  assert.equal(byType('Organization').name, hostile);
  assert.equal(byType('WebSite').name, hostile);
  assert.equal(byType('WebPage').name, hostile);
  assert.equal(byType('WebPage').description, hostile);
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

test('readiness rejects template copy wherever it renders and accepts owner-rewritten copy', async () => {
  const ready = launchFixture();
  try {
    for (const locale of contentLocales(ready)) {
      const messages = JSON.parse(
        readFileSync(join(ready, `src/content/${locale}/messages.json`), 'utf8'),
      );
      assertValidMessages(locale, messages);
      assert.equal(messages.home.contactLink, 'Contact Northwind Valves');
      assert.equal(messages.inquiry.form.referenceLabel, 'Reference');
      assert.equal(messages.inquiry.form.submit, 'Send inquiry');
      assert.equal(messages.experiment.label, 'REFERENCE SITE');
    }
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
      messages.navigation.contactSales = starter;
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
          `${locale}/messages navigation.contactSales still contains template copy`,
          `${locale}/contact metadata.seo.title still contains template copy`,
          `${locale}/contact metadata.seo.description still contains template copy`,
          `${locale}/contact content still contains template copy`,
          `${locale}/privacy still contains template legal text`,
        ].toSorted(),
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    // Explicit negative check for residual template copy in contact.md metadata.seo.description.
    const contactResidual = launchFixture();
    try {
      const contactFrontmatter = stringifyYaml({
        title: 'Contact Northwind Valves',
        updatedAt: '2026-10-25',
        seo: {
          title: 'Contact Northwind Valves',
          description: 'This reference site is not ready.',
        },
      }).trimEnd();
      writeFileSync(
        join(contactResidual, `src/content/pages/${locale}/contact.md`),
        `---\n${contactFrontmatter}\n---\n\nContact Northwind Valves for industrial valve inquiries.\n`,
      );
      assert.deepEqual(
        readinessIssues(
          productionPrerequisites,
          launchIdentity,
          pathToFileURL(`${contactResidual}/`),
        ),
        [`${locale}/contact metadata.seo.description still contains template copy`],
      );
    } finally {
      rmSync(contactResidual, { recursive: true, force: true });
    }
  }
  // Independent extra registered route (about, kind: 'content'): passes cleanly with owner copy,
  // and fails when residual template copy remains in metadata.seo.description.
  const makeExtraRouteFixture = () => {
    const fixture = mkdtempSync(join(tmpdir(), 'astro-extra-route-'));
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'src/lib'), { recursive: true });
    cpSync(resolve('scripts/readiness.mjs'), join(fixture, 'scripts/readiness.mjs'));
    cpSync(resolve('src/lib/frontmatter.ts'), join(fixture, 'src/lib/frontmatter.ts'));
    cpSync(resolve('src/lib/inquiry-hosts.ts'), join(fixture, 'src/lib/inquiry-hosts.ts'));
    cpSync(resolve('src/lib/turnstile-keys.ts'), join(fixture, 'src/lib/turnstile-keys.ts'));
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');
    writeFileSync(
      join(fixture, 'src/site-routes.ts'),
      `export const localeTable = { en: { name: 'English', ogLocale: 'en_US' } } as const;
export const locales = Object.keys(localeTable);
export const defaultLocale = locales[0];
export const pages = [
  { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
  { key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: true },
  { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },
  { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },
  { path: '/about', key: 'about', kind: 'content', nav: 'main', sitemap: true },
] as const;
export const navMenus = [];
export function navMenuIssues() { return []; }
`,
    );
    writeLaunchCopy(fixture);
    return fixture;
  };
  const extraIdentity = {
    ...launchIdentity,
    readiness: { ownerConfirmedIdentity: true, legalReviewed: { en: true } },
  };
  const extraClean = makeExtraRouteFixture();
  const extraResidual = makeExtraRouteFixture();
  try {
    const { readinessIssues: extraReadinessIssues } = await import(
      pathToFileURL(join(extraClean, 'scripts/readiness.mjs')).href
    );
    assert.deepEqual(
      extraReadinessIssues(productionPrerequisites, extraIdentity, pathToFileURL(`${extraClean}/`)),
      [],
    );
    const aboutFrontmatter = stringifyYaml({
      title: 'About Northwind Valves',
      updatedAt: '2026-10-25',
      seo: {
        title: 'About Northwind Valves',
        description: 'This reference site is not ready.',
      },
    }).trimEnd();
    writeFileSync(
      join(extraResidual, 'src/content/pages/en/about.md'),
      `---\n${aboutFrontmatter}\n---\n\nNorthwind Valves manufactures industrial valves.\n`,
    );
    assert.deepEqual(
      extraReadinessIssues(
        productionPrerequisites,
        extraIdentity,
        pathToFileURL(`${extraResidual}/`),
      ),
      ['en/about metadata.seo.description still contains template copy'],
    );
  } finally {
    rmSync(extraClean, { recursive: true, force: true });
    rmSync(extraResidual, { recursive: true, force: true });
  }
  // Spanish-only (en-absent) derived fixture with arbitrary menu/page keys ("sentinel") and
  // group ("catalogo"): neutral fixture-owned labels pass readiness and schema validation,
  // while missing registered groups or actual starter residue fail as expected.
  const makeSpanishMenuFixture = () => {
    const fixture = mkdtempSync(join(tmpdir(), 'astro-es-sentinel-'));
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'src/lib'), { recursive: true });
    cpSync(resolve('scripts/readiness.mjs'), join(fixture, 'scripts/readiness.mjs'));
    cpSync(resolve('src/lib/frontmatter.ts'), join(fixture, 'src/lib/frontmatter.ts'));
    cpSync(resolve('src/lib/inquiry-hosts.ts'), join(fixture, 'src/lib/inquiry-hosts.ts'));
    cpSync(resolve('src/lib/turnstile-keys.ts'), join(fixture, 'src/lib/turnstile-keys.ts'));
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');
    writeFileSync(
      join(fixture, 'src/site-routes.ts'),
      frozenSiteRoutes({
        localeTableCode: `{ es: { name: 'Español', ogLocale: 'es_ES' } }`,
        extraPagesCode: `{ key: 'sentinel', path: '/sentinel', kind: 'content', nav: 'main', sitemap: true }`,
        navMenusCode: `[
  {
    key: 'sentinel',
    groups: [
      {
        key: 'catalogo',
        links: [{ page: 'contact' }],
      },
    ],
  },
]`,
      }),
    );
    writeLaunchCopy(fixture);
    return fixture;
  };
  const spanishIdentity = {
    ...launchIdentity,
    readiness: { ownerConfirmedIdentity: true, legalReviewed: { es: true } },
  };
  const esClean = makeSpanishMenuFixture();
  const esMissingGroup = makeSpanishMenuFixture();
  const esResidual = makeSpanishMenuFixture();
  try {
    const { readinessIssues: esReadinessIssues } = await import(
      pathToFileURL(join(esClean, 'scripts/readiness.mjs')).href
    );
    const cleanMessages = JSON.parse(
      readFileSync(join(esClean, 'src/content/es/messages.json'), 'utf8'),
    );
    assertValidMessages('es', cleanMessages);
    assert.equal(cleanMessages.navigation.menus.sentinel.label, 'Menu 1');
    assert.equal(cleanMessages.navigation.menus.sentinel.groups.catalogo, 'Group 1');
    assert.equal(cleanMessages.home.contactLink, 'Contact Northwind Valves');
    assert.deepEqual(
      esReadinessIssues(productionPrerequisites, spanishIdentity, pathToFileURL(`${esClean}/`)),
      [],
    );
    // Missing registered group in navigation.menus fails readiness; missing groups object fails schema.
    const missingGroupFile = join(esMissingGroup, 'src/content/es/messages.json');
    const missingGroupMessages = JSON.parse(readFileSync(missingGroupFile, 'utf8'));
    delete missingGroupMessages.navigation.menus.sentinel.groups.catalogo;
    writeFileSync(missingGroupFile, JSON.stringify(missingGroupMessages));
    assert.deepEqual(
      esReadinessIssues(
        productionPrerequisites,
        spanishIdentity,
        pathToFileURL(`${esMissingGroup}/`),
      ),
      ['es/messages navigation.menus.sentinel.groups.catalogo is missing'],
    );
    const missingGroupsSchema = structuredClone(cleanMessages);
    delete missingGroupsSchema.navigation.menus.sentinel.groups;
    assert.throws(
      () => assertValidMessages('es', missingGroupsSchema),
      /Invalid messages for "es"[\s\S]*groups/,
    );
    // Actual starter residue in Spanish-only derived copy fails readiness.
    const residualFile = join(esResidual, 'src/content/es/messages.json');
    const residualMessages = JSON.parse(readFileSync(residualFile, 'utf8'));
    residualMessages.home.description = 'This reference site is not ready.';
    writeFileSync(residualFile, JSON.stringify(residualMessages));
    assert.deepEqual(
      esReadinessIssues(productionPrerequisites, spanishIdentity, pathToFileURL(`${esResidual}/`)),
      ['es/messages home.description still contains template copy'],
    );
  } finally {
    rmSync(esClean, { recursive: true, force: true });
    rmSync(esMissingGroup, { recursive: true, force: true });
    rmSync(esResidual, { recursive: true, force: true });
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
        const env = {
          ...process.env,
          ...testOfflineEnv,
        };
        delete env.PUBLIC_APP_ENV;
        delete env.PUBLIC_SITE_URL;
        Object.assign(env, scenario.env);
        stageFixtureSite(fixture, root, {
          env,
          mode: scenario.mode,
          files: scenario.files,
          ...(scenario.root ? { publicSourceRepo: checkout } : {}),
        });
        if (scenario.ready) {
          // Approves exactly the languages this copy ships.
          const legalReviewed = Object.fromEntries(contentLocales(fixture).map((l) => [l, true]));
          writeOwnedFile(
            fixture,
            join(fixture, 'src/site-data.json'),
            JSON.stringify({
              ...launchIdentity,
              readiness: { ...launchIdentity.readiness, legalReviewed },
            }),
          );
          writeLaunchCopy(fixture);
        }
        const args = [
          join(root, 'node_modules/astro/bin/astro.mjs'),
          'build',
          ...astroBuildFlags(fixture),
          ...(scenario.mode ? ['--mode', scenario.mode] : []),
        ];
        const result = spawnSync(process.execPath, args, {
          cwd: fixture,
          env,
          encoding: 'utf8',
          ...testBuildSpawnOptions,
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
              for (const path of locales.map(
                (locale) => `${pathFor(locale, 'home').replace(/\/$/, '')}/missing`,
              ))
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

test('build and readiness reject blank metadata.title on enabled non-home pages while leaving home and unenabled content unaffected', async () => {
  const fixture = launchFixture();
  try {
    cpSync(resolve('src/site.ts'), join(fixture, 'src/site.ts'));
    cpSync(resolve('src/site-routes.ts'), join(fixture, 'src/site-routes.ts'));
    cpSync(resolve('src/site-schema.ts'), join(fixture, 'src/site-schema.ts'));
    cpSync(resolve('src/site-data.json'), join(fixture, 'src/site-data.json'));
    mkdirSync(join(fixture, 'src/lib'), { recursive: true });
    cpSync(resolve('src/lib/frontmatter.ts'), join(fixture, 'src/lib/frontmatter.ts'));
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');

    // Unenabled page and unenabled locale with blank titles must not block build or readiness.
    // Pick keys not occupied by the checkout's registry so derived sites with e.g. a `draft`
    // page do not get overwritten.
    const registeredPageKeys = new Set(registeredPages.map(({ key }) => key));
    let unenabledPage = 'unregistered-draft';
    for (
      let i = 0;
      registeredPageKeys.has(unenabledPage) ||
      existsSync(join(fixture, `src/content/pages/${locales[0]}/${unenabledPage}.md`));
      i += 1
    ) {
      unenabledPage = `unregistered-draft-${i}`;
    }
    const registeredLocaleKeys = new Set(locales);
    let unenabledLocale = 'zz';
    for (
      let i = 0;
      registeredLocaleKeys.has(unenabledLocale) ||
      existsSync(join(fixture, `src/content/pages/${unenabledLocale}`));
      i += 1
    ) {
      unenabledLocale = `zz-${i}`;
    }
    mkdirSync(join(fixture, `src/content/pages/${locales[0]}`), { recursive: true });
    writeFileSync(
      join(fixture, `src/content/pages/${locales[0]}/${unenabledPage}.md`),
      `---\n${stringifyYaml({
        title: '',
        updatedAt: '2026-10-25',
        seo: { description: 'Draft' },
      }).trimEnd()}\n---\n\nDraft\n`,
    );
    mkdirSync(join(fixture, `src/content/pages/${unenabledLocale}`), { recursive: true });
    writeFileSync(
      join(fixture, `src/content/pages/${unenabledLocale}/contact.md`),
      `---\n${stringifyYaml({
        title: '   ',
        updatedAt: '2026-10-25',
        seo: { description: 'Unused' },
      }).trimEnd()}\n---\n\nUnused\n`,
    );

    assert.deepEqual(
      readinessIssues(productionPrerequisites, launchIdentity, pathToFileURL(`${fixture}/`)),
      [],
    );
    const initial = await loadSite(fixture);

    for (const locale of locales) {
      for (const page of ['contact', 'privacy']) {
        const file = join(fixture, `src/content/pages/${locale}/${page}.md`);
        const original = readFileSync(file, 'utf8');
        try {
          for (const blank of ['', '   ']) {
            writeFileSync(
              file,
              `---\n${stringifyYaml({
                title: blank,
                updatedAt: '2026-10-25',
                seo: { title: 'Valid SEO', description: launchCopy },
              }).trimEnd()}\n---\n\n${launchCopy}\n`,
            );
            await assert.rejects(
              loadSite(fixture),
              new RegExp(
                `content/pages/${locale}/${page}\\.md: metadata\\.title must be non-empty text`,
              ),
            );
            const readyCheck = launchFixture();
            try {
              writeFileSync(
                join(readyCheck, `src/content/pages/${locale}/${page}.md`),
                `---\n${stringifyYaml({
                  title: blank,
                  updatedAt: '2026-10-25',
                  seo: { title: 'Valid SEO', description: launchCopy },
                }).trimEnd()}\n---\n\n${launchCopy}\n`,
              );
              assert.deepEqual(
                readinessIssues(
                  productionPrerequisites,
                  launchIdentity,
                  pathToFileURL(`${readyCheck}/`),
                ),
                [`${locale}/${page} metadata.title must contain nonblank text`],
              );
            } finally {
              rmSync(readyCheck, { recursive: true, force: true });
            }
          }
          // Restoring a valid non-empty title succeeds again.
          writeFileSync(file, original);
          const loaded = await loadSite(fixture);
          assert.equal(
            loaded.pageContent(locale, page).metadata.title,
            initial.pageContent(locale, page).metadata.title,
          );
        } finally {
          writeFileSync(file, original);
        }
      }
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('optional metadata.seo.title falls back to localized metadata.title without home fallback or duplicated brand name', async () => {
  const checkout = resolve('.');
  const fixture = mkdtempSync(join(tmpdir(), 'astro-seo-title-'));
  try {
    stageFixtureSite(fixture, checkout);

    // Freeze only the local fixture's brand/template and three regression pages so an owner
    // checkout's custom titleTemplate, &-bearing copy, or extra pages (e.g. about/product) still verify.
    const fixtureBrand = 'Fixture Brand';
    const fixtureSite = JSON.parse(readFileSync(join(fixture, 'src/site-data.json'), 'utf8'));
    fixtureSite.name = fixtureBrand;
    fixtureSite.seo = {
      ...fixtureSite.seo,
      titleTemplate: `%s | ${fixtureBrand}`,
      defaultTitle: `Home | ${fixtureBrand}`,
    };
    writeFileSync(join(fixture, 'src/site-data.json'), JSON.stringify(fixtureSite, null, 2));

    const titlesByLocale = {
      en: {
        contactTitle: 'Direct Contact & Support',
        privacyTitle: 'Privacy Notice',
        termsTitle: 'Terms',
        termsSeoTitle: 'Commercial Terms & Conditions',
      },
      es: {
        contactTitle: 'Contacto Directo y Soporte',
        privacyTitle: 'Aviso de Privacidad',
        termsTitle: 'Términos',
        termsSeoTitle: 'Condiciones Comerciales',
      },
    };
    const frozenTitles = (locale) => titlesByLocale[locale] ?? titlesByLocale.en;

    for (const locale of locales) {
      const titles = frozenTitles(locale);
      mkdirSync(join(fixture, `src/content/pages/${locale}`), { recursive: true });
      for (const page of ['contact', 'privacy', 'terms']) removePage(fixture, locale, page);
      // Omitted metadata.seo.title
      writeFileSync(
        join(fixture, `src/content/pages/${locale}/contact.md`),
        `---\n${stringifyYaml({
          title: titles.contactTitle,
          updatedAt: '2026-10-25',
          seo: { description: 'Contact description' },
        }).trimEnd()}\n---\n\nContact body\n`,
      );
      // Whitespace-only metadata.seo.title
      writeFileSync(
        join(fixture, `src/content/pages/${locale}/privacy.md`),
        `---\n${stringifyYaml({
          title: titles.privacyTitle,
          updatedAt: '2026-10-25',
          seo: { title: '   ', description: 'Privacy description' },
        }).trimEnd()}\n---\n\nPrivacy body\n`,
      );
      // Explicit valid metadata.seo.title
      writeFileSync(
        join(fixture, `src/content/pages/${locale}/terms.md`),
        `---\n${stringifyYaml({
          title: titles.termsTitle,
          updatedAt: '2026-10-25',
          seo: { title: titles.termsSeoTitle, description: 'Terms description' },
        }).trimEnd()}\n---\n\nTerms body\n`,
      );
    }

    const env = {
      ...process.env,
      PUBLIC_APP_ENV: 'experiment',
      ...testOfflineEnv,
    };
    const build = spawnSync(
      process.execPath,
      [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
      { cwd: fixture, env, encoding: 'utf8', ...testBuildSpawnOptions },
    );
    assert.ifError(build.error);
    assert.equal(build.status, 0, build.stdout + build.stderr);

    const { site, pages, pathFor, canonical, messages, pageContent } = await loadSite(fixture, env);
    const built = (file) => readFileSync(join(fixture, 'dist/client', file), 'utf8');
    const llms = built('llms.txt');
    const htmlText = (html, tag) => {
      const match = html.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      assert.ok(match, `missing <${tag}>`);
      return decodeHtml(match[1].replace(/<[^>]+>/g, '')).trim();
    };
    const metaContent = (html, attr, value) => {
      const match = html.match(
        new RegExp(
          `<meta\\b[^>]*\\b${attr}="${value}"[^>]*\\bcontent="([^"]*)"|<meta\\b[^>]*\\bcontent="([^"]*)"[^>]*\\b${attr}="${value}"`,
          'i',
        ),
      );
      assert.ok(match, `missing <meta ${attr}="${value}">`);
      return decodeHtml(match[1] ?? match[2]);
    };

    for (const locale of locales) {
      const titles = frozenTitles(locale);
      const frozenExpected = {
        contact: { h1: titles.contactTitle, seoBase: titles.contactTitle },
        privacy: { h1: titles.privacyTitle, seoBase: titles.privacyTitle },
        terms: { h1: titles.termsTitle, seoBase: titles.termsSeoTitle },
      };
      const homeTitle = (messages(locale).home.metadata.title || site.seo.defaultTitle).trim();

      // Home page stays unaffected; decode HTML text so real copy with & matches cleanly.
      const homeHtml = built(join(pathFor(locale, 'home'), 'index.html').slice(1));
      assert.equal(htmlText(homeHtml, 'title'), homeTitle);
      assert.equal(htmlText(homeHtml, 'h1'), messages(locale).home.title.trim());

      for (const { key, sitemap } of pages.filter((p) => p.key !== 'home')) {
        const html = built(join(pathFor(locale, key), 'index.html').slice(1));
        const h1 = htmlText(html, 'h1');
        const titleTag = htmlText(html, 'title');
        const ogTitle = metaContent(html, 'property', 'og:title');
        const twitterTitle = metaContent(html, 'name', 'twitter:title');
        const ld = JSON.parse(
          html.match(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i)[1],
        );
        const webPage = ld['@graph'].find((item) => item['@type'] === 'WebPage');

        const content = pageContent(locale, key);
        const expectedH1 = content.metadata.title.trim();
        const expectedBase =
          (typeof content.metadata.seo?.title === 'string'
            ? content.metadata.seo.title.trim()
            : '') || expectedH1;

        assert.ok(h1.length > 0, `${locale}/${key} must not render an empty <h1>`);
        assert.equal(h1, expectedH1, `${locale}/${key} <h1> must match metadata.title`);

        if (key in frozenExpected) {
          assert.equal(expectedH1, frozenExpected[key].h1);
          assert.equal(expectedBase, frozenExpected[key].seoBase);
          assert.equal(
            titleTag.split(fixtureBrand).length - 1,
            1,
            `${locale}/${key} <title> must not duplicate brand name: ${titleTag}`,
          );
        }

        assert.equal(titleTag, site.seo.titleTemplate.replace('%s', expectedBase));
        assert.equal(ogTitle, expectedBase);
        assert.equal(twitterTitle, expectedBase);
        assert.equal(webPage.name, expectedBase);

        if (sitemap) {
          const expectedUrl = canonical(locale, key);
          assert.ok(
            llms
              .split('\n')
              .some((line) => line.startsWith(`- [${expectedBase}](${expectedUrl}):`)),
            `llms.txt should list ${locale}/${key} (${expectedUrl}) with its resolved SEO title`,
          );
        }
      }
    }

    // Real Astro build must fail when an enabled non-home page has whitespace-only metadata.title.
    rmSync(join(fixture, 'dist'), { recursive: true, force: true });
    writeFileSync(
      join(fixture, `src/content/pages/${locales[0]}/contact.md`),
      `---\n${stringifyYaml({
        title: '   ',
        updatedAt: '2026-10-25',
        seo: { title: 'Contact', description: 'Contact description' },
      }).trimEnd()}\n---\n\nContact body\n`,
    );
    const failedBuild = spawnSync(
      process.execPath,
      [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
      { cwd: fixture, env, encoding: 'utf8', ...testBuildSpawnOptions },
    );
    assert.ifError(failedBuild.error);
    assert.notEqual(failedBuild.status, 0, 'build must fail on whitespace-only metadata.title');
    assert.match(
      failedBuild.stdout + failedBuild.stderr,
      new RegExp(
        `(?:content/pages/${locales[0]}/contact\\.md: metadata\\.title must be non-empty text|${locales[0]}/contact[\\s\\S]*title)`,
      ),
    );
    assert.ok(
      !existsSync(
        join(fixture, 'dist/client', pathFor(locales[0], 'contact').slice(1), 'index.html'),
      ),
    );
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
    assert.doesNotMatch(brand, /data-invert-in-dark/, file);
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

test('readiness fixture locale detection follows enabled site-routes locales and order even with disabled content directories on disk', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'astro-locales-'));
  try {
    mkdirSync(join(fixture, 'src/content/en'), { recursive: true });
    mkdirSync(join(fixture, 'src/content/es'), { recursive: true });
    mkdirSync(join(fixture, 'src/content/zz-disabled'), { recursive: true });
    const writeRoutes = (entries) =>
      writeFileSync(
        join(fixture, 'src/site-routes.ts'),
        `export const localeTable = {\n${entries}\n} as const satisfies Record<string, { name: string; ogLocale: string }>;\n`,
      );
    writeRoutes("  en: { name: 'English', ogLocale: 'en_US' },");
    assert.deepEqual(contentLocales(fixture), ['en']);
    writeRoutes("  es: { name: 'Español', ogLocale: 'es_ES' },");
    assert.deepEqual(contentLocales(fixture), ['es']);
    writeRoutes(
      "  es: { name: 'Español', ogLocale: 'es_ES' },\n  en: { name: 'English', ogLocale: 'en_US' },",
    );
    assert.deepEqual(contentLocales(fixture), ['es', 'en']);
    writeRoutes(
      "  en: { name: 'English', ogLocale: 'en_US' },\n  'fr-CA': { name: 'Français (Canada)', ogLocale: 'fr_CA' },",
    );
    assert.deepEqual(contentLocales(fixture), ['en', 'fr-CA']);
    writeRoutes('');
    assert.throws(() => contentLocales(fixture), /must define at least one locale/);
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

  // Freeze messages.json for en and es using independent launch-ready copy.
  const baseMessages = createLaunchMessages();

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
          ...testOfflineEnv,
          ...env,
        },
        encoding: 'utf8',
        ...testBuildSpawnOptions,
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

    // Legacy messages.json without `articles` must fail messagesSchema validation in astro build even with zero articles.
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
    assert.match(failedBuild.stdout + failedBuild.stderr, /Invalid messages[\s\S]*articles/);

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
    writePage(fixture, 'fr', 'terms', 'Owner approved legal copy', '', 'terms', 'terms', 'mdx');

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

    // Without `articles`, messagesSchema validation in astro build must fail.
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
    assert.match(failedBuild.stdout + failedBuild.stderr, /Invalid messages[\s\S]*articles/);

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

const frozenSiteRoutes = ({
  localeTableCode,
  extraPagesCode = '',
  navMenusCode = '[]',
  exportNavMenus = true,
  contactPageCode = "{ key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: true }",
  termsPageCode = "{ key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false }",
}) => `export const localeTable = ${localeTableCode} as const satisfies Record<string, { name: string; ogLocale: string }>;
export type Locale = keyof typeof localeTable;
export const locales = Object.keys(localeTable) as [Locale, ...Locale[]];
export const defaultLocale = locales[0];
export type PageKind = 'home' | 'contact' | 'legal' | 'content';
export const pages = [
  { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
  ${contactPageCode},
  { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },
  ${termsPageCode},${extraPagesCode ? `\n  ${extraPagesCode}` : ''}
] as const satisfies readonly {
  key: string;
  path: string;
  kind: PageKind;
  nav?: 'main' | 'support';
  sitemap: boolean;
}[];
export type PageKey = (typeof pages)[number]['key'];
export type NavMenuLink = { page: PageKey } | { key: string; href: string; external: true };
export interface NavMenu {
  key: string;
  groups: readonly { key: string; links: readonly NavMenuLink[] }[];
}
${exportNavMenus ? 'export ' : ''}const navMenus: readonly NavMenu[] = ${navMenusCode};
const menuKey = /^[a-z][a-z0-9-]*$/;
export function navMenuIssues(
  locale: string,
  messages: unknown,
  menus: readonly NavMenu[] = navMenus,
): string[] {
  const issues: string[] = [];
  const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  type Labels = {
    label?: unknown;
    groups?: Record<string, unknown>;
    links?: Record<string, unknown>;
  };
  const labels = (messages as { navigation?: { menus?: Record<string, Labels> } } | null)
    ?.navigation?.menus;
  const seen = new Set<string>();
  for (const menu of menus) {
    const where = \`navigation.menus.\${menu.key}\`;
    if (!menuKey.test(menu.key) || seen.has(menu.key))
      issues.push(\`Submenu key "\${menu.key}" must be unique lowercase letters, digits and -\`);
    seen.add(menu.key);
    if (!menu.groups.length) issues.push(\`Submenu \${menu.key} needs at least one group\`);
    const own = labels?.[menu.key];
    if (!text(own?.label)) issues.push(\`\${locale}/messages \${where}.label is missing\`);
    for (const group of menu.groups) {
      if (!group.links.length) issues.push(\`Submenu group \${menu.key}.\${group.key} has no links\`);
      if (!text(own?.groups?.[group.key]))
        issues.push(\`\${locale}/messages \${where}.groups.\${group.key} is missing\`);
      for (const link of group.links) {
        if ('page' in link) {
          if (!pages.some(({ key }) => key === link.page))
            issues.push(\`Submenu \${menu.key} links unregistered page "\${link.page}"\`);
          continue;
        }
        let https = false;
        try {
          https = new URL(link.href).protocol === 'https:';
        } catch {
          /* Reported below. */
        }
        if (!https) issues.push(\`Submenu link \${menu.key}.\${link.key} must be an https URL\`);
        if (!text(own?.links?.[link.key]))
          issues.push(\`\${locale}/messages \${where}.links.\${link.key} is missing\`);
      }
    }
  }
  return issues;
}
export function localizedPath(locale: Locale, path: string): string {
  return locale === defaultLocale ? path : \`/\${locale}\${path === '/' ? '' : path}\`;
}
export function localeOfPath(pathname: string): Locale {
  return (
    locales.find(
      (locale) =>
        locale !== defaultLocale &&
        (pathname === \`/\${locale}\` || pathname.startsWith(\`/\${locale}/\`)),
    ) ?? defaultLocale
  );
}
export function unlocalizedPath(pathname: string): string {
  const prefix = localizedPath(localeOfPath(pathname), '/');
  return prefix === '/' ? pathname : pathname.slice(prefix.length) || '/';
}
`;

test('writeDerivedSite adapts to existing navMenus, menu key collisions, non-es locales, and single-language sites', async (suite) => {
  // Deep-clone the active default locale's dictionary only for untested required message fields
  // (keeping compatibility with full-schema message validation), while overriding all tested
  // navigation, home, cookie, structured-data, and inquiry fields with independent frozen values.
  const baseMessages = JSON.parse(
    readFileSync(new URL(`../src/content/${locales[0]}/messages.json`, import.meta.url), 'utf8'),
  );
  const frozenMessages = (menus = {}, source = baseMessages) => {
    const copy = structuredClone(source);
    delete copy.navigation?.menus;
    copy.cookie = { ...copy.cookie, rejectAll: 'Reject all' };
    copy['structured-data'] = {
      ...copy['structured-data'],
      website: {
        ...copy['structured-data']?.website,
        description: 'Frozen site',
      },
    };
    copy.navigation = {
      ...copy.navigation,
      home: 'Home',
      contactSales: 'Start an inquiry',
      language: 'Languages',
      siteDescription: 'Frozen site',
      ...(Object.keys(menus).length > 0 ? { menus: structuredClone(menus) } : {}),
    };
    copy.home = {
      ...copy.home,
      metadata: {
        ...copy.home?.metadata,
        title: 'Frozen home',
        description: 'Frozen home description',
      },
      title: 'Frozen home',
      description: 'Frozen home description',
    };
    copy.inquiry = {
      ...copy.inquiry,
      form: {
        ...copy.inquiry?.form,
        fullName: 'Full name',
        submit: 'Send inquiry',
        statusPrefix: {
          ...copy.inquiry?.form?.statusPrefix,
          success: 'Done:',
          error: 'Error:',
        },
      },
    };
    return copy;
  };

  // Independent frozen input tree so these regression tests never depend on the current
  // checkout's locales, empty navMenus, content files, or site-routes formatting.
  const makeFrozenSite = ({
    siteLocales,
    localeTableCode,
    extraPagesCode = '',
    extraPagesByLocale = {},
    navMenusCode = '[]',
    exportNavMenus = true,
    menusByLocale = {},
    typeSourceLocale = siteLocales[0] ?? 'en',
    ensureTypeSourceImport = false,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'astro-derived-unit-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'public'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    const sourceSiteTs = readFileSync(resolve('src/site.ts'), 'utf8');
    const typeImportPattern =
      /^import type defaultMessages from ['"]\.\/content\/[^'"]+\/messages\.json['"];$/m;
    const siteTs = typeImportPattern.test(sourceSiteTs)
      ? sourceSiteTs.replace(
          typeImportPattern,
          `import type defaultMessages from './content/${typeSourceLocale}/messages.json';`,
        )
      : ensureTypeSourceImport
        ? `import type _fixtureMessagesType from './content/${typeSourceLocale}/messages.json';\n${sourceSiteTs}`
        : sourceSiteTs;
    writeFileSync(join(dir, 'src/site.ts'), siteTs);
    cpSync(resolve('src/site-schema.ts'), join(dir, 'src/site-schema.ts'));
    mkdirSync(join(dir, 'src/lib'), { recursive: true });
    cpSync(resolve('src/lib/frontmatter.ts'), join(dir, 'src/lib/frontmatter.ts'));
    writeFileSync(
      join(dir, 'src/site-routes.ts'),
      frozenSiteRoutes({ localeTableCode, extraPagesCode, navMenusCode, exportNavMenus }),
    );
    writeFileSync(
      join(dir, 'src/site-data.json'),
      JSON.stringify(
        {
          name: 'Frozen Test Site',
          description: 'Frozen synthetic site for derived-site fixture tests',
          contact: { email: 'sales@frozen.example.com' },
          social: { twitter: '', linkedin: '' },
          brandAssets: { ogImage: '/opengraph-image.png', favicon: '/icon.svg' },
          readiness: {
            ownerConfirmedIdentity: false,
            legalReviewed: Object.fromEntries(siteLocales.map((locale) => [locale, false])),
          },
          seo: {
            titleTemplate: '%s | Frozen Test Site',
            defaultTitle: 'Frozen Test Site',
            defaultDescription: 'Frozen synthetic site description.',
          },
        },
        null,
        2,
      ),
    );
    for (const locale of siteLocales) {
      mkdirSync(join(dir, `src/content/${locale}`), { recursive: true });
      writeFileSync(
        join(dir, `src/content/${locale}/messages.json`),
        JSON.stringify(frozenMessages(menusByLocale[locale]), null, 2),
      );
      for (const page of ['contact', 'privacy', 'terms'])
        writePage(dir, locale, page, `Frozen ${locale} ${page} copy.`);
      for (const [pageKey, title] of Object.entries(extraPagesByLocale[locale] ?? {})) {
        const pageFile = join(dir, `src/content/pages/${locale}/${pageKey}.md`);
        mkdirSync(dirname(pageFile), { recursive: true });
        writeFileSync(
          pageFile,
          `---\n${stringifyYaml({
            title,
            updatedAt: '2026-10-01',
            seo: { title, description: `${title} description.` },
          }).trimEnd()}\n---\n\n## ${title}\n\nOwner-written ${pageKey} copy.\n`,
        );
      }
    }
    writeFileSync(join(dir, 'astro.config.mjs'), 'export default {};\n');
    writeFileSync(join(dir, 'wrangler.jsonc'), '{ "name": "frozen-test" }\n');
    writeFileSync(join(dir, 'tsconfig.json'), '{}\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', private: true }));
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir');
    return dir;
  };

  await suite.test(
    'appends to multi-line navMenus while preserving existing menus and labels',
    async () => {
      const ownerMenus = { products: { label: 'Products', groups: { valves: 'Valves' } } };
      const dir = makeFrozenSite({
        siteLocales: ['en', 'es'],
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
        navMenusCode: `[
  // Owner-defined submenu
  {
    key: 'products',
    groups: [
      { key: 'valves', links: [{ page: 'contact' }] },
    ],
  },
]`,
        menusByLocale: { en: ownerMenus, es: ownerMenus },
      });
      try {
        const derived = writeDerivedSite(dir);
        const loaded = await loadSite(derived);
        assert.deepEqual(loaded.locales, ['en']);
        assert.deepEqual(
          loaded.navMenus.map((menu) => menu.key),
          ['products', 'resources'],
        );
        assert.equal(loaded.menuLabels('en', loaded.navMenus[0]).label, 'Products');
        assert.equal(loaded.menuLabels('en', loaded.navMenus[1]).label, 'Resources');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'reuses existing company page at /about without duplicating routes and points fixture navMenus to company',
    async () => {
      const dir = makeFrozenSite({
        siteLocales: ['en', 'es'],
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
        extraPagesCode:
          "{ key: 'company', path: '/about', kind: 'content', nav: 'main', sitemap: true },",
        extraPagesByLocale: {
          en: { company: 'Company Profile' },
          es: { company: 'Perfil de Empresa' },
        },
      });
      try {
        const derived = writeDerivedSite(dir);
        assert.equal(existsSync(join(derived, 'src/content/pages/en/about.md')), false);
        assert.equal(existsSync(join(derived, 'src/content/pages/en/company.md')), true);
        const loaded = await loadSite(derived);
        assert.deepEqual(loaded.locales, ['en']);
        const aboutPathPages = loaded.pages.filter((page) => page.path === '/about');
        assert.equal(aboutPathPages.length, 1);
        assert.equal(aboutPathPages[0].key, 'company');
        assert.equal(
          loaded.pages.some((page) => page.key === 'about'),
          false,
        );
        const uniquePaths = new Set(loaded.pages.map((page) => page.path));
        assert.equal(uniquePaths.size, loaded.pages.length);
        assert.equal(loaded.pageContent('en', 'company').metadata.title, 'Company Profile');
        assert.equal(loaded.pageContent('en', 'company').metadata.faq, undefined);
        const fixtureGuide = loaded.pages.find((page) => page.key === 'fixture-guide');
        assert.ok(fixtureGuide, 'dedicated fixture page is added when /about already exists');
        assert.equal(fixtureGuide.path, '/fixture-guide');
        assert.equal(fixtureGuide.kind, 'content');
        assert.equal('nav' in fixtureGuide ? fixtureGuide.nav : undefined, undefined);
        const fixtureGuideContent = loaded.pageContent('en', 'fixture-guide');
        assert.ok(
          [...fixtureGuideContent.content.matchAll(/^## (.+)$/gm)].length > 0,
          'dedicated fixture page has h2 sections for TOC',
        );
        assert.ok(
          (fixtureGuideContent.metadata.faq?.length ?? 0) > 0,
          'dedicated fixture page has FAQ items for FAQPage verification',
        );
        const fixtureMenu = loaded.navMenus.find((menu) => menu.key === 'resources');
        assert.ok(fixtureMenu, 'fixture resources menu is added');
        const pageLinks = fixtureMenu.groups.flatMap((group) =>
          group.links.filter((link) => 'page' in link).map((link) => link.page),
        );
        assert.deepEqual(pageLinks, ['company', 'terms']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'avoids fixture-guide key and path collisions when /about and fixture-guide already exist',
    async () => {
      const dir = makeFrozenSite({
        siteLocales: ['en', 'es'],
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
        extraPagesCode: [
          "{ key: 'company', path: '/about', kind: 'content', nav: 'main', sitemap: true },",
          "{ key: 'fixture-guide', path: '/fixture-guide', kind: 'content', sitemap: true },",
          "{ key: 'other', path: '/fixture-guide-2', kind: 'content', sitemap: true },",
        ].join('\n  '),
        extraPagesByLocale: {
          en: {
            company: 'Company Profile',
            'fixture-guide': 'Owner Guide',
            other: 'Owner Other',
          },
          es: {
            company: 'Perfil de Empresa',
            'fixture-guide': 'Guía Propia',
            other: 'Otra Página',
          },
        },
      });
      try {
        const derived = writeDerivedSite(dir);
        const loaded = await loadSite(derived);
        const uniqueKeys = new Set(loaded.pages.map((page) => page.key));
        const uniquePaths = new Set(loaded.pages.map((page) => page.path));
        assert.equal(uniqueKeys.size, loaded.pages.length);
        assert.equal(uniquePaths.size, loaded.pages.length);
        assert.equal(loaded.pageContent('en', 'company').metadata.title, 'Company Profile');
        assert.equal(loaded.pageContent('en', 'fixture-guide').metadata.title, 'Owner Guide');
        assert.equal(loaded.pageContent('en', 'other').metadata.title, 'Owner Other');
        const dedicated = loaded.pages.find((page) => page.key === 'fixture-guide-3');
        assert.ok(dedicated, 'picks first non-colliding key and path');
        assert.equal(dedicated.path, '/fixture-guide-3');
        assert.equal(dedicated.kind, 'content');
        const content = loaded.pageContent('en', 'fixture-guide-3');
        assert.ok([...content.content.matchAll(/^## (.+)$/gm)].length > 0);
        assert.ok((content.metadata.faq?.length ?? 0) > 0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'preserves unregistered about.md draft untouched and unregistered while creating a main-nav fixture page',
    async () => {
      const dir = makeFrozenSite({
        siteLocales: ['en', 'es'],
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
      });
      const draftBody = `---\n${stringifyYaml({
        title: 'Unregistered About Draft',
        description: 'Draft without headings or FAQ.',
        updatedAt: '2026-10-01',
        seo: { title: 'Unregistered About Draft', description: 'Draft SEO description.' },
      }).trimEnd()}\n---\n\nPlain draft body with no secondary headings.\n`;
      const sourceDraft = join(dir, 'src/content/pages/en/about.md');
      writeFileSync(sourceDraft, draftBody);
      try {
        const derived = writeDerivedSite(dir);
        const derivedDraft = join(derived, 'src/content/pages/en/about.md');
        assert.equal(readFileSync(sourceDraft, 'utf8'), draftBody);
        assert.equal(readFileSync(derivedDraft, 'utf8'), draftBody);
        const loaded = await loadSite(derived);
        assert.equal(
          loaded.pages.some((page) => page.key === 'about' || page.path === '/about'),
          false,
          'unregistered about.md draft must stay unregistered in site-routes.ts',
        );
        const fixtureGuide = loaded.pages.find((page) => page.key === 'fixture-guide');
        assert.ok(fixtureGuide, 'selects fixture-guide when unregistered about.md exists');
        assert.equal(fixtureGuide.path, '/fixture-guide');
        assert.equal(fixtureGuide.kind, 'content');
        assert.equal(fixtureGuide.nav, 'main');
        const content = loaded.pageContent('en', 'fixture-guide');
        assert.ok([...content.content.matchAll(/^## (.+)$/gm)].length > 0);
        assert.ok((content.metadata.faq?.length ?? 0) > 0);
        const fixtureMenu = loaded.navMenus.find((menu) => menu.key === 'resources');
        assert.ok(fixtureMenu, 'fixture resources menu is added');
        const pageLinks = fixtureMenu.groups.flatMap((group) =>
          group.links.filter((link) => 'page' in link).map((link) => link.page),
        );
        assert.deepEqual(pageLinks, ['fixture-guide', 'terms']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'skips unregistered about and fixture-guide content files across extensions and preserves their exact bytes',
    async () => {
      const dir = makeFrozenSite({
        siteLocales: ['en', 'es'],
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
      });
      const aboutDraft = `---\n${stringifyYaml({
        title: 'Draft About',
        updatedAt: '2026-10-01',
        seo: { title: 'Draft About', description: 'Unregistered about draft.' },
      }).trimEnd()}\n---\n\nUnregistered about draft content.\n`;
      const guideDraft = `---\n${stringifyYaml({
        title: 'Draft Guide',
        updatedAt: '2026-10-01',
        seo: { title: 'Draft Guide', description: 'Unregistered fixture-guide draft.' },
      }).trimEnd()}\n---\n\nUnregistered fixture-guide draft content.\n`;
      const guide2MdxDraft = '# Unregistered MDX draft\n\nKeep exact bytes.\n';
      const draftFiles = [
        ['src/content/pages/en/about.md', aboutDraft],
        ['src/content/pages/en/fixture-guide.md', guideDraft],
        ['src/content/pages/en/fixture-guide-2.mdx', guide2MdxDraft],
      ];
      for (const [relPath, bytes] of draftFiles) writeFileSync(join(dir, relPath), bytes);
      try {
        const derived = writeDerivedSite(dir);
        for (const [relPath, bytes] of draftFiles) {
          assert.equal(readFileSync(join(dir, relPath), 'utf8'), bytes);
          assert.equal(readFileSync(join(derived, relPath), 'utf8'), bytes);
        }
        const loaded = await loadSite(derived);
        for (const slug of ['about', 'fixture-guide', 'fixture-guide-2']) {
          assert.equal(
            loaded.pages.some((page) => page.key === slug || page.path === `/${slug}`),
            false,
            `unregistered ${slug} draft must stay unregistered`,
          );
        }
        const fixtureGuide3 = loaded.pages.find((page) => page.key === 'fixture-guide-3');
        assert.ok(fixtureGuide3, 'picks first free synthetic page after unregistered collisions');
        assert.equal(fixtureGuide3.path, '/fixture-guide-3');
        assert.equal(fixtureGuide3.kind, 'content');
        assert.equal(fixtureGuide3.nav, 'main');
        const content = loaded.pageContent('en', 'fixture-guide-3');
        assert.ok([...content.content.matchAll(/^## (.+)$/gm)].length > 0);
        assert.ok((content.metadata.faq?.length ?? 0) > 0);
        const fixtureMenu = loaded.navMenus.find((menu) => menu.key === 'resources');
        const pageLinks = fixtureMenu.groups.flatMap((group) =>
          group.links.filter((link) => 'page' in link).map((link) => link.page),
        );
        assert.deepEqual(pageLinks, ['fixture-guide-3', 'terms']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test('avoids menu key collision when resources is already configured', async () => {
    const ownerMenus = {
      resources: { label: 'Owner Resources', groups: { docs: 'Docs' } },
    };
    const dir = makeFrozenSite({
      siteLocales: ['en', 'es'],
      localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
      navMenusCode: `[
  { key: 'resources', groups: [{ key: 'docs', links: [{ page: 'contact' }] }] }
]`,
      menusByLocale: { en: ownerMenus, es: ownerMenus },
    });
    try {
      const derived = writeDerivedSite(dir);
      const loaded = await loadSite(derived);
      assert.deepEqual(
        loaded.navMenus.map((menu) => menu.key),
        ['resources', 'fixture-resources'],
      );
      assert.equal(loaded.menuLabels('en', loaded.navMenus[0]).label, 'Owner Resources');
      assert.equal(loaded.menuLabels('en', loaded.navMenus[1]).label, 'Resources');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await suite.test(
    'dynamically drops the last non-default locale and injects menu labels into all kept locales',
    async () => {
      const dir = makeFrozenSite({
        siteLocales: ['en', 'fr', 'zh'],
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  fr: { name: 'Français', ogLocale: 'fr_FR' },
  zh: { name: '中文', ogLocale: 'zh_CN' },
}`,
      });
      try {
        const derived = writeDerivedSite(dir);
        assert.equal(existsSync(join(derived, 'src/content/zh')), false);
        assert.equal(existsSync(join(derived, 'src/content/pages/zh')), false);
        assert.equal(existsSync(join(derived, 'src/content/pages/fr/about.md')), true);
        const loaded = await loadSite(derived);
        assert.deepEqual(loaded.locales, ['en', 'fr']);
        assert.equal(loaded.menuLabels('en', loaded.navMenus[0]).label, 'Resources');
        assert.equal(loaded.menuLabels('fr', loaded.navMenus[0]).label, 'Resources');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'rewrites removed-locale Messages type import in derived copy for es,en bilingual sites',
    async () => {
      const dir = makeFrozenSite({
        siteLocales: ['es', 'en'],
        localeTableCode: `{
  es: { name: 'Español', ogLocale: 'es_ES' },
  en: { name: 'English', ogLocale: 'en_US' },
}`,
        typeSourceLocale: 'en',
        ensureTypeSourceImport: true,
      });
      try {
        const derived = writeDerivedSite(dir);
        assert.equal(existsSync(join(derived, 'src/content/en')), false);
        assert.equal(existsSync(join(derived, 'src/content/pages/en')), false);
        assert.equal(existsSync(join(derived, 'src/content/pages/es/about.md')), true);
        const derivedSiteTs = readFileSync(join(derived, 'src/site.ts'), 'utf8');
        assert.doesNotMatch(derivedSiteTs, /\.\/content\/en\/messages\.json/);
        assert.match(derivedSiteTs, /\.\/content\/es\/messages\.json/);
        assert.equal(existsSync(join(derived, 'src/content/es/messages.json')), true);
        const loaded = await loadSite(derived);
        assert.deepEqual(loaded.locales, ['es']);
        assert.equal(loaded.menuLabels('es', loaded.navMenus[0]).label, 'Resources');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'skips locale removal on single-language en-only and zh-only sites and keeps navMenuIssues valid',
    async () => {
      for (const [locale, name, ogLocale] of [
        ['en', 'English', 'en_US'],
        ['zh', '中文', 'zh_CN'],
      ]) {
        const dir = makeFrozenSite({
          siteLocales: [locale],
          localeTableCode: `{\n  ${locale}: { name: '${name}', ogLocale: '${ogLocale}' },\n}`,
        });
        try {
          const derived = writeDerivedSite(dir);
          assert.equal(existsSync(join(derived, `src/content/pages/${locale}/about.md`)), true);
          const loaded = await loadSite(derived);
          assert.deepEqual(loaded.locales, [locale]);
          assert.equal(loaded.menuLabels(locale, loaded.navMenus[0]).label, 'Resources');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  await suite.test(
    'fails loudly if site-routes.ts is missing navMenus or has an empty localeTable',
    () => {
      const missingNavMenusDir = makeFrozenSite({
        siteLocales: ['en'],
        localeTableCode: `{ en: { name: 'English', ogLocale: 'en_US' } }`,
        exportNavMenus: false,
      });
      const emptyLocalesDir = makeFrozenSite({
        siteLocales: ['en'],
        localeTableCode: '{}',
      });
      try {
        assert.throws(() => writeDerivedSite(missingNavMenusDir), /cannot find exported navMenus/);
        assert.throws(() => writeDerivedSite(emptyLocalesDir), /at least one locale/);
      } finally {
        rmSync(missingNavMenusDir, { recursive: true, force: true });
        rmSync(emptyLocalesDir, { recursive: true, force: true });
      }
    },
  );

  await suite.test(
    'frozenMessages preserves untested nested fields and isolates separate calls',
    () => {
      const syntheticSource = structuredClone(baseMessages);
      syntheticSource.navigation.menus = {
        stale: { label: 'Stale', groups: { g: 'G' } },
      };
      syntheticSource['structured-data'].extraSection = { note: 'keep-section' };
      syntheticSource['structured-data'].website.extraWebsiteField = 'keep-website';
      syntheticSource.home.metadata.extraMetadataField = 'keep-metadata';
      syntheticSource.inquiry.form.statusPrefix.extraPrefix = 'keep-prefix';

      const callerMenus = {
        products: { label: 'Products', groups: { valves: 'Valves' } },
      };
      const first = frozenMessages(callerMenus, syntheticSource);
      const second = frozenMessages({}, syntheticSource);

      assert.equal(first.inquiry.form.statusPrefix.success, 'Done:');
      assert.equal(first.inquiry.form.statusPrefix.error, 'Error:');
      assert.equal(first.inquiry.form.statusPrefix.extraPrefix, 'keep-prefix');
      assert.equal(first['structured-data'].website.description, 'Frozen site');
      assert.equal(first['structured-data'].website.extraWebsiteField, 'keep-website');
      assert.equal(first['structured-data'].extraSection.note, 'keep-section');
      assert.equal(first.home.metadata.title, 'Frozen home');
      assert.equal(first.home.metadata.description, 'Frozen home description');
      assert.equal(first.home.metadata.extraMetadataField, 'keep-metadata');
      assert.equal(first.navigation.menus.products.label, 'Products');
      assert.equal(first.navigation.menus.stale, undefined);
      assert.equal(second.navigation.menus, undefined);

      first.inquiry.form.statusPrefix.extraPrefix = 'mutated';
      first['structured-data'].website.extraWebsiteField = 'mutated';
      first['structured-data'].extraSection.note = 'mutated';
      first.home.metadata.extraMetadataField = 'mutated';
      first.navigation.menus.products.label = 'Mutated';

      assert.equal(second.inquiry.form.statusPrefix.extraPrefix, 'keep-prefix');
      assert.equal(second['structured-data'].website.extraWebsiteField, 'keep-website');
      assert.equal(second['structured-data'].extraSection.note, 'keep-section');
      assert.equal(second.home.metadata.extraMetadataField, 'keep-metadata');
      assert.equal(syntheticSource.inquiry.form.statusPrefix.extraPrefix, 'keep-prefix');
      assert.equal(callerMenus.products.label, 'Products');
    },
  );
});

// Frozen independent copy ensures unknown-outcome email selection stays tested even if
// a derived checkout sets identical or overlapping unknown / unknownNoEmail strings.
test('inquiry form selects unknownNoEmail only when contact email is unset, and unknown when configured', async () => {
  const frozenUnknown = 'Frozen unknown with email fallback: email us at the address on this page.';
  const frozenUnknownNoEmail = 'Frozen unknown without email fallback: please try again shortly.';
  const checkout = resolve('.');
  for (const [email, expected, unexpected] of [
    ['', frozenUnknownNoEmail, frozenUnknown],
    ['sales@supplier.co.uk', frozenUnknown, frozenUnknownNoEmail],
  ]) {
    const fixture = mkdtempSync(join(tmpdir(), 'astro-unknown-copy-'));
    try {
      const env = {
        ...process.env,
        ...testOfflineEnv,
      };
      delete env.PUBLIC_APP_ENV;
      delete env.PUBLIC_SITE_URL;
      stageFixtureSite(fixture, checkout, { env });
      writeOwnedFile(
        fixture,
        join(fixture, 'src/site-data.json'),
        JSON.stringify({ ...identity, contact: { ...identity.contact, email } }),
      );
      for (const locale of contentLocales(fixture)) {
        const file = join(fixture, `src/content/${locale}/messages.json`);
        const messages = JSON.parse(readFileSync(file, 'utf8'));
        messages.inquiry.form.unknown = frozenUnknown;
        messages.inquiry.form.unknownNoEmail = frozenUnknownNoEmail;
        writeOwnedFile(fixture, file, JSON.stringify(messages));
      }
      const result = spawnSync(
        process.execPath,
        [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixture)],
        { cwd: fixture, env, encoding: 'utf8', ...testBuildSpawnOptions },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const { locales: fixtureLocales, pathFor } = await loadSite(fixture, env);
      for (const locale of fixtureLocales) {
        const file = join(pathFor(locale, 'contact'), 'index.html').slice(1);
        const html = readFileSync(join(fixture, 'dist/client', file), 'utf8');
        const rawCopy = html.match(/data-copy="([^"]*)"/)?.[1];
        assert.ok(rawCopy, `${file} renders data-copy`);
        const copy = JSON.parse(decodeHtml(rawCopy));
        assert.equal(copy.unknown, expected, `${email || 'empty email'} (${locale})`);
        assert.notEqual(copy.unknown, unexpected, `${email || 'empty email'} (${locale})`);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
});

test('brandAssets.logo.invertInDark is optional boolean and controls header data-invert-in-dark attribute', () => {
  const baseLogo = { status: 'ready', horizontal: '/brand/logo.svg', width: 160, height: 40 };
  const withLogo = (logo) => ({
    ...identity,
    brandAssets: { ...identity.brandAssets, logo },
  });
  assert.equal(assertValidSiteConfig(withLogo(baseLogo)).brandAssets.logo.invertInDark, undefined);
  assert.equal(
    assertValidSiteConfig(withLogo({ ...baseLogo, invertInDark: true })).brandAssets.logo
      .invertInDark,
    true,
  );
  assert.equal(
    assertValidSiteConfig(withLogo({ ...baseLogo, invertInDark: false })).brandAssets.logo
      .invertInDark,
    false,
  );
  for (const invalid of ['false', 0, null])
    assert.throws(
      () => assertValidSiteConfig(withLogo({ ...baseLogo, invertInDark: invalid })),
      /invertInDark/,
    );

  // Actual checkout build matches its own brandAssets.logo configuration.
  const checkoutHtml = readFileSync(resolve(templateRoot, 'dist/client/index.html'), 'utf8');
  if (identity.brandAssets.logo?.status === 'ready') {
    const brand = checkoutHtml.match(/<a class="brand"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? '';
    assert.match(brand, /<img\b[^>]*\bsrc="[^"]+"/);
    if (identity.brandAssets.logo.invertInDark === false)
      assert.match(brand, /data-invert-in-dark="false"/);
    else assert.doesNotMatch(brand, /data-invert-in-dark/);
  } else {
    assert.doesNotMatch(checkoutHtml, /<a class="brand"/);
  }

  // Independent frozen fixture builds verify all three fixed cases (no-logo, default, false)
  // regardless of how the top-level checkout configures brandAssets.logo.
  const fixture = mkdtempSync(join(tmpdir(), 'astro-logo-invert-'));
  try {
    const { publicDir } = stageFixtureSite(fixture);
    const fixtureIdentity = JSON.parse(readFileSync(join(fixture, 'src/site-data.json'), 'utf8'));
    const withFixtureLogo = (logo) => ({
      ...fixtureIdentity,
      brandAssets: { ...fixtureIdentity.brandAssets, logo },
    });
    writeOwnedFile(
      fixture,
      join(publicDir, 'brand/logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40"><rect width="80" height="40" fill="#e11d48"/><rect x="80" width="80" height="40" fill="#0284c7"/></svg>\n',
    );
    const buildFixture = (siteData) => {
      writeOwnedFile(
        fixture,
        join(fixture, 'src/site-data.json'),
        JSON.stringify(siteData, null, 2),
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
      assert.ifError(build.error);
      assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
      return readFileSync(join(fixture, 'dist/client/index.html'), 'utf8');
    };

    // 1. Fixed no-logo fixture renders no brand link.
    const { logo: _omitted, ...brandAssetsWithoutLogo } = fixtureIdentity.brandAssets;
    const noLogoHtml = buildFixture({ ...fixtureIdentity, brandAssets: brandAssetsWithoutLogo });
    assert.doesNotMatch(noLogoHtml, /<a class="brand"/);

    // 2. Fixed default (invertInDark omitted) ready logo omits data-invert-in-dark.
    const defaultLogoHtml = buildFixture(withFixtureLogo(baseLogo));
    const defaultBrand = defaultLogoHtml.match(/<a class="brand"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? '';
    assert.match(defaultBrand, /<img[^>]*src="\/brand\/logo\.svg"/);
    assert.doesNotMatch(defaultBrand, /data-invert-in-dark/);

    // 3. Fixed invertInDark: false ready logo emits data-invert-in-dark="false".
    const noInvertHtml = buildFixture(withFixtureLogo({ ...baseLogo, invertInDark: false }));
    const noInvertBrand = noInvertHtml.match(/<a class="brand"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? '';
    assert.match(
      noInvertBrand,
      /<img[^>]*src="\/brand\/logo\.svg"[^>]*data-invert-in-dark="false"/,
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('custom footer navigation and support labels are preserved, fall back when omitted, and reject wrong types', async () => {
  const sampleLocale = locales[0];
  const sample = JSON.parse(
    readFileSync(new URL(`../src/content/${sampleLocale}/messages.json`, import.meta.url), 'utf8'),
  );

  // Direct schema checks: required keys stay mandatory, extra string keys are preserved,
  // wrong types are rejected, and unrelated unknown keys stay stripped.
  const withCustomLabels = structuredClone(sample);
  withCustomLabels.footer.sections.navigation.about = 'About us';
  withCustomLabels.footer.sections.support.shipping = 'Shipping';
  withCustomLabels.footer.columns.unexpected = 'Should be stripped';
  const parsed = assertValidMessages(sampleLocale, withCustomLabels);
  assert.equal(parsed.footer.sections.navigation.about, 'About us');
  assert.equal(parsed.footer.sections.support.shipping, 'Shipping');
  assert.equal(parsed.footer.columns.unexpected, undefined);

  for (const [section, key] of [
    ['navigation', 'home'],
    ['navigation', 'contact'],
    ['support', 'privacy'],
    ['support', 'terms'],
  ]) {
    const missingRequired = structuredClone(sample);
    delete missingRequired.footer.sections[section][key];
    assert.throws(
      () => assertValidMessages(sampleLocale, missingRequired),
      new RegExp(`Invalid messages[\\s\\S]*${key}`),
      `missing required footer.sections.${section}.${key}`,
    );
  }

  for (const [section, key, badValue] of [
    ['navigation', 'about', 123],
    ['support', 'shipping', { label: 'Shipping' }],
  ]) {
    const wrongType = structuredClone(sample);
    wrongType.footer.sections[section][key] = badValue;
    assert.throws(
      () => assertValidMessages(sampleLocale, wrongType),
      new RegExp(`Invalid messages[\\s\\S]*${key}`),
      `wrong type for footer.sections.${section}.${key}`,
    );
  }

  // Real Astro build in a self-owned minimal fixture that owns its own src/site-routes.ts,
  // src/site-data.json, and src/content/ files rather than mutating or injecting routes into
  // arbitrary consumer checkout content.
  const fixtureLocales = ['en', 'es'];
  const customPages = {
    'fixture-main': { title: 'Our workshop', label: 'About us' },
    constructor: { title: 'Construction Services', label: 'Builders' },
    'fixture-support': { title: 'Shipping & Delivery', label: 'Shipping' },
  };
  const localeTitle = (locale, key) => `${customPages[key].title} (${locale})`;
  const env = {
    ...process.env,
    PUBLIC_APP_ENV: 'experiment',
    PUBLIC_SITE_URL: 'https://example.invalid',
    ...testOfflineEnv,
  };
  const buildFixture = (fixtureRoot) => {
    const result = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixtureRoot)],
      { cwd: fixtureRoot, env, encoding: 'utf8', ...testBuildSpawnOptions },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  };
  const footerLinkLabel = (html, href) => {
    const footer = html.match(/<footer class="site-footer"[\s\S]*?<\/footer>/)?.[0] ?? '';
    const escapedHref = href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = footer.match(
      new RegExp(`<a class="footer-link"[^>]*href="${escapedHref}"[^>]*>([\\s\\S]*?)<\\/a>`),
    );
    assert.ok(match, `footer renders link for ${href}`);
    return decodeHtml(match[1].replace(/\s+/g, ' ').trim());
  };
  const createFooterLabelsFixture = (sourceRoot = resolve('.')) => {
    const fixture = mkdtempSync(join(tmpdir(), 'astro-footer-labels-'));
    const { publicDir: fixturePublicDir } = stageFixtureSite(fixture, sourceRoot);
    rmSync(join(fixture, 'src/content'), { recursive: true, force: true });
    writeOwnedFile(fixture, join(fixturePublicDir, 'opengraph-image.png'), minimalPng);
    writeOwnedFile(
      fixture,
      join(fixturePublicDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>\n',
    );

    // Self-owned minimal route registry with multiline property-order-independent `terms`
    // (`path` before `key`) and fixed fixture pages including `constructor`.
    writeFileSync(
      join(fixture, 'src/site-routes.ts'),
      frozenSiteRoutes({
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
        termsPageCode: `{
    path: '/terms',
    key: 'terms',
    kind: 'legal',
    nav: 'support',
    sitemap: false,
  }`,
        extraPagesCode: [
          "{ key: 'fixture-main', path: '/fixture-main', kind: 'content', nav: 'main', sitemap: true },",
          "{ key: 'constructor', path: '/constructor', kind: 'content', nav: 'main', sitemap: true },",
          "{ key: 'fixture-support', path: '/fixture-support', kind: 'content', nav: 'support', sitemap: false },",
        ].join('\n  '),
      }),
    );
    writeFileSync(
      join(fixture, 'src/site-data.json'),
      JSON.stringify(
        {
          name: 'Frozen Footer Fixture',
          description: 'Self-owned minimal fixture for footer label rendering tests',
          contact: { email: 'sales@frozen.example.com' },
          social: { twitter: '', linkedin: '' },
          brandAssets: { ogImage: '/opengraph-image.png', favicon: '/icon.svg' },
          readiness: {
            ownerConfirmedIdentity: false,
            legalReviewed: Object.fromEntries(fixtureLocales.map((locale) => [locale, false])),
          },
          seo: {
            titleTemplate: '%s | Frozen Footer Fixture',
            defaultTitle: 'Frozen Footer Fixture',
            defaultDescription: 'Self-owned minimal fixture description.',
          },
        },
        null,
        2,
      ),
    );
    for (const locale of fixtureLocales) {
      mkdirSync(join(fixture, `src/content/${locale}`), { recursive: true });
      const msgs = structuredClone(sample);
      delete msgs.navigation?.menus;
      msgs.footer.sections.navigation = {
        home: sample.footer.sections.navigation.home,
        contact: sample.footer.sections.navigation.contact,
      };
      msgs.footer.sections.support = {
        privacy: sample.footer.sections.support.privacy,
        terms: sample.footer.sections.support.terms,
      };
      writeFileSync(join(fixture, `src/content/${locale}/messages.json`), JSON.stringify(msgs));
      for (const page of ['contact', 'privacy', 'terms'])
        writePage(fixture, locale, page, `Frozen ${locale} ${page} copy.`);
      for (const key of Object.keys(customPages)) {
        const title = localeTitle(locale, key);
        const pageFile = join(fixture, `src/content/pages/${locale}/${key}.md`);
        mkdirSync(dirname(pageFile), { recursive: true });
        writeFileSync(
          pageFile,
          `---\n${stringifyYaml({
            title,
            updatedAt: '2026-10-25',
            seo: { title, description: `${title} description` },
          }).trimEnd()}\n---\n\n## ${title}\n\nDetails for ${title}.\n`,
        );
      }
    }
    return fixture;
  };
  const setFooterOverrides = (fixtureRoot, overrides) => {
    for (const locale of fixtureLocales) {
      const msgFile = join(fixtureRoot, `src/content/${locale}/messages.json`);
      const msgs = JSON.parse(readFileSync(msgFile, 'utf8'));
      for (const section of ['navigation', 'support']) {
        for (const [key, value] of Object.entries(overrides[section] ?? {})) {
          if (value === undefined) delete msgs.footer.sections[section][key];
          else msgs.footer.sections[section][key] = value;
        }
      }
      writeFileSync(msgFile, JSON.stringify(msgs));
    }
  };

  const fixture = createFooterLabelsFixture();
  try {
    // 1. Dedicated custom labels configured in messages.json render in actual footer HTML,
    // always testing `constructor` directly alongside normal `navigation` and `support` keys.
    setFooterOverrides(fixture, {
      navigation: {
        'fixture-main': customPages['fixture-main'].label,
        constructor: customPages.constructor.label,
      },
      support: {
        'fixture-support': customPages['fixture-support'].label,
      },
    });
    buildFixture(fixture);
    const { pathFor } = await loadSite(fixture, env);
    for (const locale of fixtureLocales) {
      const indexFile = join(pathFor(locale, 'home'), 'index.html').slice(1);
      const html = readFileSync(join(fixture, 'dist/client', indexFile), 'utf8');
      assert.equal(
        footerLinkLabel(html, pathFor(locale, 'fixture-main')),
        customPages['fixture-main'].label,
        `${locale} main custom footer label`,
      );
      assert.equal(
        footerLinkLabel(html, pathFor(locale, 'constructor')),
        customPages.constructor.label,
        `${locale} constructor custom footer label`,
      );
      assert.equal(
        footerLinkLabel(html, pathFor(locale, 'fixture-support')),
        customPages['fixture-support'].label,
        `${locale} support custom footer label`,
      );
    }

    // 2. Omitting custom labels falls back to each locale's metadata.title in actual footer HTML,
    // without resolving inherited Object.prototype properties such as `constructor`.
    setFooterOverrides(fixture, {
      navigation: { 'fixture-main': undefined, constructor: undefined },
      support: { 'fixture-support': undefined },
    });
    buildFixture(fixture);
    for (const locale of fixtureLocales) {
      const indexFile = join(pathFor(locale, 'home'), 'index.html').slice(1);
      const html = readFileSync(join(fixture, 'dist/client', indexFile), 'utf8');
      assert.equal(
        footerLinkLabel(html, pathFor(locale, 'fixture-main')),
        localeTitle(locale, 'fixture-main'),
        `${locale} main fallback to metadata.title`,
      );
      assert.equal(
        footerLinkLabel(html, pathFor(locale, 'constructor')),
        localeTitle(locale, 'constructor'),
        `${locale} constructor fallback to metadata.title`,
      );
      assert.equal(
        footerLinkLabel(html, pathFor(locale, 'fixture-support')),
        localeTitle(locale, 'fixture-support'),
        `${locale} support fallback to metadata.title`,
      );
    }

    // 3. Empty and whitespace-only custom labels in both sections fall back to each locale's
    // metadata.title rather than rendering an empty focusable link.
    for (const [kind, blankValue] of [
      ['empty', ''],
      ['whitespace-only', '   '],
    ]) {
      setFooterOverrides(fixture, {
        navigation: { 'fixture-main': blankValue, constructor: blankValue },
        support: { 'fixture-support': blankValue },
      });
      buildFixture(fixture);
      for (const locale of fixtureLocales) {
        const indexFile = join(pathFor(locale, 'home'), 'index.html').slice(1);
        const html = readFileSync(join(fixture, 'dist/client', indexFile), 'utf8');
        assert.equal(
          footerLinkLabel(html, pathFor(locale, 'fixture-main')),
          localeTitle(locale, 'fixture-main'),
          `${locale} main ${kind} label falls back to metadata.title`,
        );
        assert.equal(
          footerLinkLabel(html, pathFor(locale, 'constructor')),
          localeTitle(locale, 'constructor'),
          `${locale} constructor ${kind} label falls back to metadata.title`,
        );
        assert.equal(
          footerLinkLabel(html, pathFor(locale, 'fixture-support')),
          localeTitle(locale, 'fixture-support'),
          `${locale} support ${kind} label falls back to metadata.title`,
        );
      }
    }

    // 4. Non-string custom footer labels are rejected by src/site.ts loading.
    for (const [section, key] of [
      ['navigation', 'fixture-main'],
      ['navigation', 'constructor'],
      ['support', 'fixture-support'],
    ]) {
      setFooterOverrides(fixture, {
        navigation: { 'fixture-main': undefined, constructor: undefined },
        support: { 'fixture-support': undefined },
      });
      setFooterOverrides(fixture, { [section]: { [key]: 42 } });
      await assert.rejects(
        loadSite(fixture, env),
        new RegExp(`Invalid messages[\\s\\S]*${key}`),
        `loadSite rejects non-string footer.sections.${section}.${key}`,
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }

  // 5. Conflict immunity & consumer-page preservation proof: even when a non-English consumer
  // checkout (with no `src/content/en` directory) already defines a prior
  // `{ key: 'builder', path: '/constructor' }` entry, preexisting `fixture-main` / `/fixture-main`
  // and `fixture-support` / `/fixture-support` pages, an existing `constructor` key, and multiline
  // `path`-before-`key` route entries, the self-owned footer fixture builds cleanly without
  // collisions and leaves every consumer file untouched.
  const consumerCheckout = mkdtempSync(join(tmpdir(), 'astro-footer-consumer-'));
  let isolatedFromConsumer;
  try {
    stageFixtureSite(consumerCheckout);
    rmSync(join(consumerCheckout, 'src/content'), { recursive: true, force: true });
    const consumerLocale = 'es';
    mkdirSync(join(consumerCheckout, `src/content/${consumerLocale}`), { recursive: true });
    const consumerRoutesPath = join(consumerCheckout, 'src/site-routes.ts');
    writeFileSync(
      consumerRoutesPath,
      frozenSiteRoutes({
        localeTableCode: `{
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
        termsPageCode: `{
    path: '/terms',
    key: 'terms',
    kind: 'legal',
    nav: 'support',
    sitemap: false,
  }`,
        extraPagesCode: [
          "{ key: 'builder', path: '/constructor', kind: 'content', nav: 'main', sitemap: true },",
          "{ key: 'fixture-main', path: '/fixture-main', kind: 'content', nav: 'main', sitemap: true },",
          "{ key: 'fixture-support', path: '/fixture-support', kind: 'content', nav: 'support', sitemap: false },",
          "{ key: 'constructor', path: '/custom-constructor', kind: 'content', nav: 'main', sitemap: true },",
        ].join('\n  '),
      }),
    );
    const consumerDataPath = join(consumerCheckout, 'src/site-data.json');
    const consumerDataText = JSON.stringify(
      {
        name: 'Consumer Non-English Fixture',
        description: 'Self-contained non-English consumer checkout fixture',
        contact: { email: 'sales@consumer.example.com' },
        social: { twitter: '', linkedin: '' },
        brandAssets: { ogImage: '/opengraph-image.png', favicon: '/icon.svg' },
        readiness: {
          ownerConfirmedIdentity: false,
          legalReviewed: { [consumerLocale]: false },
        },
        seo: {
          titleTemplate: '%s | Consumer Non-English Fixture',
          defaultTitle: 'Consumer Non-English Fixture',
          defaultDescription: 'Self-contained non-English consumer checkout fixture description.',
        },
      },
      null,
      2,
    );
    writeFileSync(consumerDataPath, consumerDataText);
    const consumerPages = {
      builder: 'Door configurator',
      'fixture-main': 'Consumer main page',
      'fixture-support': 'Consumer support page',
      constructor: 'Consumer constructor page',
    };
    const consumerSnapshot = new Map([
      [consumerRoutesPath, readFileSync(consumerRoutesPath, 'utf8')],
      [consumerDataPath, consumerDataText],
    ]);
    for (const page of ['contact', 'privacy', 'terms']) {
      writePage(consumerCheckout, consumerLocale, page, `Consumer ${consumerLocale} ${page} copy.`);
      const pageFile = join(consumerCheckout, `src/content/pages/${consumerLocale}/${page}.md`);
      consumerSnapshot.set(pageFile, readFileSync(pageFile, 'utf8'));
    }
    for (const [key, title] of Object.entries(consumerPages)) {
      const pageFile = join(consumerCheckout, `src/content/pages/${consumerLocale}/${key}.md`);
      mkdirSync(dirname(pageFile), { recursive: true });
      const body = `---\n${stringifyYaml({
        title,
        updatedAt: '2026-10-25',
        seo: { title, description: `${title} copy` },
      }).trimEnd()}\n---\n\n## ${title}\n\nConsumer content for ${key}.\n`;
      writeFileSync(pageFile, body);
      consumerSnapshot.set(pageFile, body);
    }
    const consumerMessagesPath = join(
      consumerCheckout,
      `src/content/${consumerLocale}/messages.json`,
    );
    const consumerMsgs = structuredClone(sample);
    consumerMsgs.footer.sections.navigation.builder = 'Configurator';
    consumerMsgs.footer.sections.navigation['fixture-main'] = 'Consumer main';
    consumerMsgs.footer.sections.navigation.constructor = 'Consumer constructor';
    consumerMsgs.footer.sections.support['fixture-support'] = 'Consumer support';
    const consumerMsgsText = JSON.stringify(consumerMsgs, null, 2);
    writeFileSync(consumerMessagesPath, consumerMsgsText);
    consumerSnapshot.set(consumerMessagesPath, consumerMsgsText);

    isolatedFromConsumer = createFooterLabelsFixture(consumerCheckout);
    setFooterOverrides(isolatedFromConsumer, {
      navigation: {
        'fixture-main': customPages['fixture-main'].label,
        constructor: customPages.constructor.label,
      },
      support: {
        'fixture-support': customPages['fixture-support'].label,
      },
    });
    buildFixture(isolatedFromConsumer);
    const { pathFor: consumerIsolatedPathFor } = await loadSite(isolatedFromConsumer, env);
    for (const locale of fixtureLocales) {
      const indexFile = join(consumerIsolatedPathFor(locale, 'home'), 'index.html').slice(1);
      const html = readFileSync(join(isolatedFromConsumer, 'dist/client', indexFile), 'utf8');
      assert.equal(
        footerLinkLabel(html, consumerIsolatedPathFor(locale, 'fixture-main')),
        customPages['fixture-main'].label,
      );
      assert.equal(
        footerLinkLabel(html, consumerIsolatedPathFor(locale, 'constructor')),
        customPages.constructor.label,
      );
      assert.equal(
        footerLinkLabel(html, consumerIsolatedPathFor(locale, 'fixture-support')),
        customPages['fixture-support'].label,
      );
    }

    setFooterOverrides(isolatedFromConsumer, {
      navigation: { 'fixture-main': undefined, constructor: undefined },
      support: { 'fixture-support': undefined },
    });
    buildFixture(isolatedFromConsumer);
    for (const locale of fixtureLocales) {
      const indexFile = join(consumerIsolatedPathFor(locale, 'home'), 'index.html').slice(1);
      const html = readFileSync(join(isolatedFromConsumer, 'dist/client', indexFile), 'utf8');
      assert.equal(
        footerLinkLabel(html, consumerIsolatedPathFor(locale, 'constructor')),
        localeTitle(locale, 'constructor'),
      );
    }

    for (const [filePath, expectedContent] of consumerSnapshot) {
      assert.equal(
        readFileSync(filePath, 'utf8'),
        expectedContent,
        `consumer file remains unchanged: ${filePath}`,
      );
    }
  } finally {
    if (isolatedFromConsumer) rmSync(isolatedFromConsumer, { recursive: true, force: true });
    rmSync(consumerCheckout, { recursive: true, force: true });
  }
});

test('writeTemplateSite isolates working-copy staging without touching dist, wrangler deploy config, or secrets', () => {
  const repo = mkdtempSync(join(tmpdir(), 'astro-template-stage-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'astro-template-external-'));
  const externalSentinel = join(externalDir, 'shared-config.txt');
  const externalSentinelBytes = 'external-sentinel-original-bytes\n';
  try {
    // Build a minimal synthetic checkout from scratch (never copying the live workspace).
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'public'), { recursive: true });
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'src/index.ts'), 'export const page = "v1";\n');
    writeFileSync(join(repo, 'scripts/check.mjs'), '// synthetic script\n');
    writeFileSync(join(repo, 'astro.config.mjs'), 'export default {};\n');
    writeFileSync(join(repo, 'wrangler.jsonc'), '{"name":"synthetic-site"}\n');
    writeFileSync(join(repo, 'tsconfig.json'), '{"compilerOptions":{}}\n');

    // Synthetic production output, wrangler redirect, and private dotfiles in the checkout.
    mkdirSync(join(repo, 'dist/client'), { recursive: true });
    mkdirSync(join(repo, '.wrangler/deploy'), { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, '.astro'), { recursive: true });
    const distSentinel = '<!doctype html><title>prod-dist-sentinel</title>\n';
    const wranglerSentinel = '{"configPath":"../../dist/server/wrangler.json"}\n';
    writeFileSync(join(repo, 'dist/client/index.html'), distSentinel);
    writeFileSync(join(repo, '.wrangler/deploy/config.json'), wranglerSentinel);
    writeFileSync(join(repo, '.env'), 'TURNSTILE_SECRET_KEY=top-secret-env\n');
    writeFileSync(join(repo, '.env.production'), 'RESEND_API_KEY=top-secret-prod\n');
    writeFileSync(join(repo, '.dev.vars'), 'AIRTABLE_API_KEY=top-secret-dev-vars\n');
    writeFileSync(join(repo, '.git/HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(repo, '.astro/types.d.ts'), '// synthetic\n');
    // Symlink a nested private file and non-public/external/escaping/dangling/directory symlinks
    // to verify staging blocks them without mutating or following external targets, while safely
    // materializing a legitimate in-public relative brand asset alias.
    writeFileSync(externalSentinel, externalSentinelBytes);
    chmodSync(externalSentinel, 0o444);
    symlinkSync(externalSentinel, join(repo, 'src/.env.local'), 'file');
    symlinkSync(externalSentinel, join(repo, 'src/external-code.ts'), 'file');
    mkdirSync(join(repo, 'public/brand'), { recursive: true });
    const brandLogoV2Bytes =
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40"><rect width="160" height="40"/></svg>\n';
    writeFileSync(join(repo, 'public/brand/logo-v2.svg'), brandLogoV2Bytes);
    writeFileSync(join(repo, 'public/.env'), 'PUBLIC_SECRET=never-stage\n');
    symlinkSync('./logo-v2.svg', join(repo, 'public/brand/logo.svg'), 'file');
    symlinkSync(externalSentinel, join(repo, 'public/brand/external-logo.svg'), 'file');
    symlinkSync('../../src/index.ts', join(repo, 'public/brand/escape.svg'), 'file');
    symlinkSync('../.env', join(repo, 'public/brand/private.svg'), 'file');
    symlinkSync('./missing.svg', join(repo, 'public/brand/dangling.svg'), 'file');
    symlinkSync('./cycle-b.svg', join(repo, 'public/brand/cycle-a.svg'), 'file');
    symlinkSync('./cycle-a.svg', join(repo, 'public/brand/cycle-b.svg'), 'file');
    symlinkSync('../brand', join(repo, 'public/brand/dir-alias'), 'dir');

    // Uncommitted new asset and modified content in the working copy.
    const uncommittedAsset = join(repo, 'public/uncommitted-check.txt');
    writeFileSync(uncommittedAsset, 'working-copy-v1\n');

    const staged = writeTemplateSite(repo);
    assert.equal(staged, resolve(repo, templateRoot));
    assert.equal(readFileSync(join(staged, 'src/index.ts'), 'utf8'), 'export const page = "v1";\n');
    assert.equal(
      readFileSync(join(staged, 'public/uncommitted-check.txt'), 'utf8'),
      'working-copy-v1\n',
    );
    const stagedLogoStat = lstatSync(join(staged, 'public/brand/logo.svg'));
    assert.equal(stagedLogoStat.isSymbolicLink(), false);
    assert.equal(stagedLogoStat.isFile(), true);
    assert.equal(readFileSync(join(staged, 'public/brand/logo.svg'), 'utf8'), brandLogoV2Bytes);
    assert.equal(readFileSync(join(staged, 'public/brand/logo-v2.svg'), 'utf8'), brandLogoV2Bytes);
    assert.equal(readFileSync(join(repo, 'public/brand/logo-v2.svg'), 'utf8'), brandLogoV2Bytes);
    assert.deepEqual(readdirSync(join(staged, 'public/brand')).sort(), ['logo-v2.svg', 'logo.svg']);
    assert.equal(readFileSync(join(staged, 'scripts/check.mjs'), 'utf8'), '// synthetic script\n');
    assert.equal(readFileSync(join(staged, 'astro.config.mjs'), 'utf8'), 'export default {};\n');
    assert.equal(
      readFileSync(join(staged, 'wrangler.jsonc'), 'utf8'),
      '{"name":"synthetic-site"}\n',
    );
    assert.equal(readFileSync(join(staged, 'tsconfig.json'), 'utf8'), '{"compilerOptions":{}}\n');
    for (const forbidden of [
      '.env',
      '.env.production',
      '.dev.vars',
      '.git',
      '.wrangler',
      '.astro',
      'dist',
      '.test-build',
      'src/.env.local',
      'src/external-code.ts',
      'public/.env',
      'public/brand/external-logo.svg',
      'public/brand/escape.svg',
      'public/brand/private.svg',
      'public/brand/dangling.svg',
      'public/brand/cycle-a.svg',
      'public/brand/cycle-b.svg',
      'public/brand/dir-alias',
    ])
      assert.ok(
        !existsSync(join(staged, forbidden)),
        `${forbidden} must not be copied into ${templateRoot}`,
      );
    assert.ok(
      !readdirSync(join(staged, 'src')).includes('.env.local'),
      'symlinked src/.env.local must not be staged',
    );
    assert.ok(
      !readdirSync(join(staged, 'src')).includes('external-code.ts'),
      'symlinked src/external-code.ts must not be staged',
    );

    // Pre-existing unrelated file inside .test-build/ outside templateRoot and derivedRoot.
    const unrelatedTestBuildFile = join(repo, testBuildDir, 'unrelated-keep.txt');
    const unrelatedTestBuildBytes = 'pre-existing-unrelated-test-build-file\n';
    mkdirSync(join(repo, testBuildDir), { recursive: true });
    writeFileSync(unrelatedTestBuildFile, unrelatedTestBuildBytes);

    // Re-staging and scoped cleanup reflect working-copy updates/deletions without stale
    // reuse, recursion, or removing unrelated files in .test-build/.
    writeFileSync(join(repo, 'src/index.ts'), 'export const page = "v2";\n');
    rmSync(uncommittedAsset);
    writeFileSync(join(staged, 'stale-marker.txt'), 'stale\n');
    mkdirSync(join(repo, derivedRoot), { recursive: true });
    writeFileSync(join(repo, derivedRoot, 'stale-derived.txt'), 'stale-derived\n');
    clearTestBuildRoots(repo);
    assert.ok(!existsSync(join(repo, templateRoot)));
    assert.ok(!existsSync(join(repo, derivedRoot)));
    assert.equal(readFileSync(unrelatedTestBuildFile, 'utf8'), unrelatedTestBuildBytes);
    const restaged = writeTemplateSite(repo);
    assert.equal(restaged, staged);
    assert.equal(
      readFileSync(join(restaged, 'src/index.ts'), 'utf8'),
      'export const page = "v2";\n',
    );
    assert.ok(!existsSync(join(restaged, 'public/uncommitted-check.txt')));
    assert.ok(!existsSync(join(restaged, 'stale-marker.txt')));
    assert.ok(!existsSync(join(restaged, '.test-build')));
    assert.ok(!readdirSync(join(restaged, 'src')).includes('.env.local'));
    assert.equal(readFileSync(unrelatedTestBuildFile, 'utf8'), unrelatedTestBuildBytes);

    // Local temp fixture staging (`stageFixtureSite` + `writeOwnedFile`) must never mutate an
    // owner's in-public symlink alias target (`public/brand/logo.svg -> ./logo-v2.svg`) or
    // read-only ordinary asset when overwriting the fixture's logo, even inside a 0555 folder.
    const localLogoFixture = mkdtempSync(join(tmpdir(), 'astro-local-logo-stage-'));
    const ownerBrandDir = join(repo, 'public/brand');
    const ordinaryLogoFile = join(ownerBrandDir, 'ordinary-logo.svg');
    const ordinaryLogoBytes =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="12" height="12"/></svg>\n';
    try {
      writeFileSync(ordinaryLogoFile, ordinaryLogoBytes);
      chmodSync(ordinaryLogoFile, 0o444);
      chmodSync(join(ownerBrandDir, 'logo-v2.svg'), 0o444);
      chmodSync(ownerBrandDir, 0o555);
      stageFixtureSite(localLogoFixture, repo);
      writeOwnedFile(
        localLogoFixture,
        join(localLogoFixture, 'public/brand/logo.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg"><title>fixture-logo</title></svg>\n',
      );
      writeOwnedFile(
        localLogoFixture,
        join(localLogoFixture, 'public/brand/ordinary-logo.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg"><title>fixture-ordinary</title></svg>\n',
      );
      assert.equal(
        lstatSync(join(localLogoFixture, 'public/brand/logo.svg')).isSymbolicLink(),
        false,
      );
      assert.equal(
        readFileSync(join(ownerBrandDir, 'logo-v2.svg'), 'utf8'),
        brandLogoV2Bytes,
        'stageFixtureSite + writeOwnedFile must not mutate owner logo-v2.svg through alias',
      );
      assert.equal(
        readFileSync(ordinaryLogoFile, 'utf8'),
        ordinaryLogoBytes,
        'stageFixtureSite + writeOwnedFile must not mutate owner ordinary-logo.svg',
      );
    } finally {
      try {
        chmodSync(ownerBrandDir, 0o755);
      } catch {
        // ignore
      }
      try {
        chmodSync(join(ownerBrandDir, 'logo-v2.svg'), 0o644);
      } catch {
        // ignore
      }
      try {
        chmodSync(ordinaryLogoFile, 0o644);
      } catch {
        // ignore
      }
      rmSync(localLogoFixture, { recursive: true, force: true });
    }

    // Checkout dist/, .wrangler/deploy/config.json, and external sentinel remain byte-for-byte untouched.
    assert.equal(readFileSync(join(repo, 'dist/client/index.html'), 'utf8'), distSentinel);
    assert.equal(
      readFileSync(join(repo, '.wrangler/deploy/config.json'), 'utf8'),
      wranglerSentinel,
    );
    assert.equal(readFileSync(externalSentinel, 'utf8'), externalSentinelBytes);

    // Removing the staged checkout temp dir also leaves the external sentinel untouched.
    rmSync(repo, { recursive: true, force: true });
    assert.equal(readFileSync(externalSentinel, 'utf8'), externalSentinelBytes);
  } finally {
    try {
      chmodSync(externalSentinel, 0o644);
    } catch {
      // Ignore if not created yet.
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('test build helpers fail closed on symlinked/dangling/non-dir .test-build and linked parent write paths while preserving write-protected siblings', () => {
  const linkedRepo = mkdtempSync(join(tmpdir(), 'astro-linked-build-repo-'));
  const externalBuildDir = mkdtempSync(join(tmpdir(), 'astro-external-build-dir-'));
  const danglingRepo = mkdtempSync(join(tmpdir(), 'astro-dangling-build-repo-'));
  const fileBuildRepo = mkdtempSync(join(tmpdir(), 'astro-file-build-repo-'));
  const brandRepo = mkdtempSync(join(tmpdir(), 'astro-linked-brand-repo-'));
  const externalBrandDir = mkdtempSync(join(tmpdir(), 'astro-external-brand-dir-'));
  const protectedRepo = mkdtempSync(join(tmpdir(), 'astro-protected-sibling-repo-'));
  const restoreWritable = (dirPath, filePaths = []) => {
    try {
      chmodSync(dirPath, 0o755);
    } catch {
      // Ignore if not created yet.
    }
    for (const filePath of filePaths) {
      try {
        chmodSync(filePath, 0o644);
      } catch {
        // Ignore if not created yet.
      }
    }
  };
  try {
    // 1. Symlinked `.test-build` parent pointing to an external read-only sentinel directory
    // must fail closed without removing or modifying anything in the external target.
    const extTemplateDir = join(externalBuildDir, 'template');
    const extDerivedDir = join(externalBuildDir, 'derived-site');
    const extTemplateFile = join(extTemplateDir, 'keep.txt');
    const extDerivedFile = join(extDerivedDir, 'keep.txt');
    const extSiblingFile = join(externalBuildDir, 'sibling.txt');
    mkdirSync(extTemplateDir, { recursive: true });
    mkdirSync(extDerivedDir, { recursive: true });
    const extTemplateBytes = 'external-template-sentinel\n';
    const extDerivedBytes = 'external-derived-sentinel\n';
    const extSiblingBytes = 'external-sibling-sentinel\n';
    writeFileSync(extTemplateFile, extTemplateBytes);
    writeFileSync(extDerivedFile, extDerivedBytes);
    writeFileSync(extSiblingFile, extSiblingBytes);
    chmodSync(extTemplateFile, 0o444);
    chmodSync(extDerivedFile, 0o444);
    chmodSync(extSiblingFile, 0o444);
    chmodSync(extTemplateDir, 0o555);
    chmodSync(extDerivedDir, 0o555);
    chmodSync(externalBuildDir, 0o555);
    symlinkSync(externalBuildDir, join(linkedRepo, testBuildDir), 'dir');

    assert.throws(() => clearTestBuildRoots(linkedRepo), /symlinked \.test-build/);
    assert.throws(() => writeTemplateSite(linkedRepo), /symlinked \.test-build/);
    assert.throws(() => writeDerivedSite(linkedRepo), /symlinked \.test-build/);

    assert.equal(lstatSync(join(linkedRepo, testBuildDir)).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(externalBuildDir).sort(), [
      'derived-site',
      'sibling.txt',
      'template',
    ]);
    assert.deepEqual(readdirSync(extTemplateDir), ['keep.txt']);
    assert.deepEqual(readdirSync(extDerivedDir), ['keep.txt']);
    assert.equal(readFileSync(extTemplateFile, 'utf8'), extTemplateBytes);
    assert.equal(readFileSync(extDerivedFile, 'utf8'), extDerivedBytes);
    assert.equal(readFileSync(extSiblingFile, 'utf8'), extSiblingBytes);

    // 2. Dangling `.test-build` symlink must also fail closed without removing or replacing
    // the symlink itself.
    symlinkSync(
      join(danglingRepo, 'missing-external-target'),
      join(danglingRepo, testBuildDir),
      'dir',
    );
    assert.throws(() => clearTestBuildRoots(danglingRepo), /symlinked \.test-build/);
    assert.throws(() => writeTemplateSite(danglingRepo), /symlinked \.test-build/);
    assert.throws(() => writeDerivedSite(danglingRepo), /symlinked \.test-build/);
    assert.equal(lstatSync(join(danglingRepo, testBuildDir)).isSymbolicLink(), true);

    // 3. Non-directory `.test-build` must also fail closed.
    const buildFileSentinel = 'not-a-directory\n';
    writeFileSync(join(fileBuildRepo, testBuildDir), buildFileSentinel);
    assert.throws(() => clearTestBuildRoots(fileBuildRepo), /non-directory \.test-build/);
    assert.throws(() => writeTemplateSite(fileBuildRepo), /non-directory \.test-build/);
    assert.throws(() => writeDerivedSite(fileBuildRepo), /non-directory \.test-build/);
    assert.equal(readFileSync(join(fileBuildRepo, testBuildDir), 'utf8'), buildFileSentinel);

    // 4. Symlinked directory inside `public/` (`public/brand` symlinked to a read-only external
    // directory containing `logo.svg` sentinel): `writeTemplateSite` must not follow or copy it,
    // and `writeDerivedSite` must write into an isolated real directory inside `.test-build/derived-site`
    // without removing or mutating the external sentinel.
    const extLogoFile = join(externalBrandDir, 'logo.svg');
    const extLogoBytes = '<svg>external-shared-brand-sentinel</svg>\n';
    writeFileSync(extLogoFile, extLogoBytes);
    chmodSync(extLogoFile, 0o444);
    chmodSync(externalBrandDir, 0o555);
    mkdirSync(join(brandRepo, 'src/content/fr'), { recursive: true });
    mkdirSync(join(brandRepo, 'public'), { recursive: true });
    mkdirSync(join(brandRepo, 'scripts'), { recursive: true });
    mkdirSync(join(brandRepo, 'node_modules'), { recursive: true });
    writeFileSync(
      join(brandRepo, 'src/site-routes.ts'),
      "export const localeTable = { fr: { label: 'Français' } } as const;\nexport const pages = [] as const;\nexport const navMenus = [] as const;\n",
    );
    writeFileSync(
      join(brandRepo, 'src/content/fr/messages.json'),
      JSON.stringify({ navigation: { menus: {} } }),
    );
    writeFileSync(join(brandRepo, 'astro.config.mjs'), 'export default {};\n');
    writeFileSync(join(brandRepo, 'wrangler.jsonc'), '{"name":"synthetic-brand-site"}\n');
    writeFileSync(join(brandRepo, 'tsconfig.json'), '{"compilerOptions":{}}\n');
    symlinkSync(externalBrandDir, join(brandRepo, 'public/brand'), 'dir');

    const stagedBrandTemplate = writeTemplateSite(brandRepo);
    assert.ok(
      !existsSync(join(stagedBrandTemplate, 'public/brand')),
      'external public/brand directory symlink must not be staged into templateRoot',
    );
    const stagedBrandDerived = writeDerivedSite(brandRepo);
    assert.equal(lstatSync(join(stagedBrandDerived, 'public/brand')).isSymbolicLink(), false);
    assert.ok(existsSync(join(stagedBrandDerived, 'public/brand/logo.svg')));
    assert.deepEqual(readdirSync(externalBrandDir), ['logo.svg']);
    assert.equal(readFileSync(extLogoFile, 'utf8'), extLogoBytes);

    // 5. Write-protected unrelated sibling `.test-build/owner-notes/keep.txt` + invalid Astro
    // config: `scripts/build-test.mjs` clears both stale test roots, preserves the write-protected
    // sibling, and reaches Astro's config error instead of failing during cleanup.
    const ownerNotesDir = join(protectedRepo, testBuildDir, 'owner-notes');
    const ownerNotesFile = join(ownerNotesDir, 'keep.txt');
    const ownerNotesBytes = 'write-protected-owner-sibling\n';
    mkdirSync(join(protectedRepo, 'src'), { recursive: true });
    mkdirSync(join(protectedRepo, 'public'), { recursive: true });
    mkdirSync(join(protectedRepo, 'scripts'), { recursive: true });
    symlinkSync(resolve('node_modules'), join(protectedRepo, 'node_modules'), 'dir');
    writeFileSync(
      join(protectedRepo, 'astro.config.mjs'),
      "throw new Error('SYNTHETIC_INVALID_ASTRO_CONFIG');\n",
    );
    writeFileSync(join(protectedRepo, 'wrangler.jsonc'), '{"name":"synthetic-protected"}\n');
    writeFileSync(join(protectedRepo, 'tsconfig.json'), '{"compilerOptions":{}}\n');
    mkdirSync(join(protectedRepo, templateRoot, 'dist'), { recursive: true });
    mkdirSync(join(protectedRepo, derivedRoot, 'dist'), { recursive: true });
    writeFileSync(join(protectedRepo, templateRoot, 'dist/stale-template.txt'), 'stale\n');
    writeFileSync(join(protectedRepo, derivedRoot, 'dist/stale-derived.txt'), 'stale\n');
    mkdirSync(ownerNotesDir, { recursive: true });
    writeFileSync(ownerNotesFile, ownerNotesBytes);
    chmodSync(ownerNotesFile, 0o444);
    chmodSync(ownerNotesDir, 0o555);

    const buildRun = spawnSync(process.execPath, [resolve('scripts/build-test.mjs')], {
      cwd: protectedRepo,
      encoding: 'utf8',
      ...testBuildSpawnOptions,
    });
    assert.ifError(buildRun.error);
    assert.notEqual(buildRun.status, 0);
    assert.match(
      `${buildRun.stdout}\n${buildRun.stderr}`,
      /SYNTHETIC_INVALID_ASTRO_CONFIG/,
      'build-test should clear owned roots and reach Astro config evaluation',
    );
    assert.ok(!existsSync(join(protectedRepo, templateRoot, 'dist/stale-template.txt')));
    assert.ok(!existsSync(join(protectedRepo, derivedRoot, 'dist/stale-derived.txt')));
    assert.equal(readFileSync(ownerNotesFile, 'utf8'), ownerNotesBytes);
  } finally {
    restoreWritable(externalBuildDir, [join(externalBuildDir, 'sibling.txt')]);
    restoreWritable(join(externalBuildDir, 'template'), [
      join(externalBuildDir, 'template/keep.txt'),
    ]);
    restoreWritable(join(externalBuildDir, 'derived-site'), [
      join(externalBuildDir, 'derived-site/keep.txt'),
    ]);
    restoreWritable(externalBrandDir, [join(externalBrandDir, 'logo.svg')]);
    restoreWritable(join(protectedRepo, testBuildDir, 'owner-notes'), [
      join(protectedRepo, testBuildDir, 'owner-notes/keep.txt'),
    ]);
    rmSync(linkedRepo, { recursive: true, force: true });
    rmSync(externalBuildDir, { recursive: true, force: true });
    rmSync(danglingRepo, { recursive: true, force: true });
    rmSync(fileBuildRepo, { recursive: true, force: true });
    rmSync(brandRepo, { recursive: true, force: true });
    rmSync(externalBrandDir, { recursive: true, force: true });
    rmSync(protectedRepo, { recursive: true, force: true });
  }
});

test('writeTemplateSite serves in-public relative brand asset alias with HTTP 200 and matching bytes while blocking external symlinks in workerd', async () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'astro-brand-alias-repo-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'astro-brand-alias-ext-'));
  let harness;
  try {
    const { publicDir: tempPublicDir } = stageFixtureSite(tempRepo);
    const publicDirRel = relative(tempRepo, tempPublicDir);

    const logoV2Bytes =
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="160" height="40" fill="#0f4c81"/><text x="14" y="25" fill="#fff">AliasV2</text></svg>\n';
    writeOwnedFile(tempRepo, join(tempPublicDir, 'brand/logo-v2.svg'), logoV2Bytes);
    rmSync(join(tempPublicDir, 'brand/logo.svg'), { force: true });
    symlinkSync('logo-v2.svg', join(tempPublicDir, 'brand/logo.svg'), 'file');

    const externalSvg = join(externalDir, 'external-sentinel.svg');
    const externalSvgBytes =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n';
    writeFileSync(externalSvg, externalSvgBytes);
    rmSync(join(tempPublicDir, 'brand/external-sentinel.svg'), { force: true });
    symlinkSync(externalSvg, join(tempPublicDir, 'brand/external-sentinel.svg'), 'file');

    const siteData = JSON.parse(readFileSync(join(tempRepo, 'src/site-data.json'), 'utf8'));
    siteData.brandAssets.logo = {
      status: 'ready',
      horizontal: '/brand/logo.svg',
      width: 160,
      height: 40,
    };
    writeOwnedFile(
      tempRepo,
      join(tempRepo, 'src/site-data.json'),
      JSON.stringify(siteData, null, 2),
    );

    const staged = writeTemplateSite(tempRepo);
    const stagedPublicDir = join(staged, publicDirRel);
    assert.equal(lstatSync(join(stagedPublicDir, 'brand/logo.svg')).isSymbolicLink(), false);
    assert.equal(readFileSync(join(stagedPublicDir, 'brand/logo.svg'), 'utf8'), logoV2Bytes);
    assert.ok(!existsSync(join(stagedPublicDir, 'brand/external-sentinel.svg')));

    const astroBin = resolve('node_modules/astro/bin/astro.mjs');
    const build = spawnSync(process.execPath, [astroBin, 'build', ...astroBuildFlags(staged)], {
      cwd: staged,
      encoding: 'utf8',
      env: { ...process.env, ...testBuildEnv, ...testOfflineEnv },
      ...testBuildSpawnOptions,
    });
    assert.ifError(build.error);
    assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);

    harness = await startHarness({ root: staged });
    const aliasResponse = await harness.mf.dispatchFetch('http://localhost/brand/logo.svg');
    assert.equal(aliasResponse.status, 200);
    assert.match(aliasResponse.headers.get('content-type') ?? '', /^image\/svg\+xml/);
    assert.deepEqual(Buffer.from(await aliasResponse.arrayBuffer()), Buffer.from(logoV2Bytes));

    const externalResponse = await harness.mf.dispatchFetch(
      'http://localhost/brand/external-sentinel.svg',
    );
    assert.equal(externalResponse.status, 404);
    assert.equal(readFileSync(externalSvg, 'utf8'), externalSvgBytes);
  } finally {
    if (harness) await harness.close();
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('staged-tree reads fail cleanly when source files are skipped by staging filter and preserve safe package imports only', async () => {
  const baseRepo = mkdtempSync(join(tmpdir(), 'astro-staged-reads-ok-'));
  const symRoutesRepo = mkdtempSync(join(tmpdir(), 'astro-staged-reads-routes-'));
  const symMessagesRepo = mkdtempSync(join(tmpdir(), 'astro-staged-reads-msgs-'));
  const symDataRepo = mkdtempSync(join(tmpdir(), 'astro-staged-reads-data-'));
  const symPkgRepo = mkdtempSync(join(tmpdir(), 'astro-staged-reads-pkg-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'astro-staged-reads-ext-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'astro-staged-reads-fix-'));
  const seedRepo = (repo) => {
    mkdirSync(join(repo, 'src/content/fr'), { recursive: true });
    mkdirSync(join(repo, 'src/lib'), { recursive: true });
    mkdirSync(join(repo, 'public'), { recursive: true });
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    symlinkSync(resolve('node_modules'), join(repo, 'node_modules'), 'dir');
    writeFileSync(
      join(repo, 'src/site-routes.ts'),
      "export const localeTable = { fr: { label: 'Français' } } as const;\nexport const pages = [] as const;\nexport const navMenus = [] as const;\n",
    );
    writeFileSync(
      join(repo, 'src/content/fr/messages.json'),
      JSON.stringify({ navigation: { menus: {} } }),
    );
    writeFileSync(join(repo, 'src/site-data.json'), JSON.stringify({ name: 'Synthetic Co' }));
    writeFileSync(join(repo, 'src/lib/banner.mjs'), "export const label = 'synthetic-alias-ok';\n");
    writeFileSync(join(repo, 'src/owner-probe.mjs'), "export const probe = 'owner-probe-ok';\n");
    writeFileSync(join(repo, 'astro.config.mjs'), 'export default {};\n');
    writeFileSync(join(repo, 'wrangler.jsonc'), '{"name":"synthetic-staged-reads"}\n');
    writeFileSync(join(repo, 'tsconfig.json'), '{"compilerOptions":{}}\n');
  };
  try {
    // 1. True inputs present in staged tree succeed, and safe package.json metadata (`name`,
    // `version`, `imports`, `exports` including bare package specifiers in `imports` and exact
    // conditional/fallback order) are preserved while entries with any unsafe/unstaged branch
    // are omitted atomically without silent takeover.
    seedRepo(baseRepo);
    mkdirSync(join(baseRepo, 'docs'), { recursive: true });
    writeFileSync(join(baseRepo, 'docs/node-impl.mjs'), "export const label = 'from-docs';\n");
    writeFileSync(
      join(baseRepo, 'package.json'),
      JSON.stringify({
        name: 'derived-synthetic',
        version: '1.2.3',
        private: true,
        type: 'module',
        scripts: { build: 'evil' },
        dependencies: { astro: '7.5.2' },
        imports: {
          '#lib/*': './src/lib/*',
          '#site-data': { default: './src/site-data.json' },
          '#manifest': './package.json',
          '#astro-pkg': 'astro/package.json',
          '#cond-dep': { node: 'astro/package.json', default: './src/lib/banner.mjs' },
          '#array-dep': ['astro/package.json', './src/lib/banner.mjs'],
          '#blocked': null,
          '#cond-unsafe': { node: './docs/node-impl.mjs', default: './src/lib/banner.mjs' },
          '#array-unsafe': ['../outside.mjs', './src/lib/banner.mjs'],
          '#escape/*': '../external/*',
          '#traversal': './src/../.env',
          '#secret': './src/.env.local',
          '#unstaged': './docs/notes.md',
          '#file-url': 'file:///etc/passwd',
          '#abs': '/etc/passwd',
          notAHash: './src/lib/banner.mjs',
        },
        exports: {
          './owner-probe': './src/owner-probe.mjs',
          './lib/*': './src/lib/*',
          './pkg': './package.json',
          './cond-ok': { node: './src/owner-probe.mjs', default: './src/lib/banner.mjs' },
          './blocked': null,
          './cond-unsafe': { node: './docs/node-impl.mjs', default: './src/owner-probe.mjs' },
          './secret': './src/.env.local',
          './escape': '../outside.mjs',
          './bare': 'astro/package.json',
        },
      }),
    );
    const derivedOk = writeDerivedSite(baseRepo);
    assert.ok(existsSync(join(derivedOk, 'src/site-routes.ts')));
    assert.ok(existsSync(join(derivedOk, 'src/content/fr/messages.json')));

    const stagedTemplate = writeTemplateSite(baseRepo);
    const stagedPkg = JSON.parse(readFileSync(join(stagedTemplate, 'package.json'), 'utf8'));
    assert.deepEqual(stagedPkg, {
      name: 'derived-synthetic',
      version: '1.2.3',
      type: 'module',
      private: true,
      imports: {
        '#lib/*': './src/lib/*',
        '#site-data': { default: './src/site-data.json' },
        '#manifest': './package.json',
        '#astro-pkg': 'astro/package.json',
        '#cond-dep': { node: 'astro/package.json', default: './src/lib/banner.mjs' },
        '#array-dep': ['astro/package.json', './src/lib/banner.mjs'],
        '#blocked': null,
      },
      exports: {
        './owner-probe': './src/owner-probe.mjs',
        './lib/*': './src/lib/*',
        './pkg': './package.json',
        './cond-ok': { node: './src/owner-probe.mjs', default: './src/lib/banner.mjs' },
        './blocked': null,
      },
    });
    const runNode = (cwd, code) =>
      spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, encoding: 'utf8' });
    for (const [code, expected] of [
      ["import { label } from '#lib/banner.mjs'; console.log(label);", 'synthetic-alias-ok'],
      [
        "import pkg from '#manifest' with { type: 'json' }; console.log(pkg.name + '@' + pkg.version);",
        'derived-synthetic@1.2.3',
      ],
      ["import pkg from '#astro-pkg' with { type: 'json' }; console.log(pkg.name);", 'astro'],
      ["import pkg from '#cond-dep' with { type: 'json' }; console.log(pkg.name);", 'astro'],
      ["import pkg from '#array-dep' with { type: 'json' }; console.log(pkg.name);", 'astro'],
      [
        "import { probe } from 'derived-synthetic/owner-probe'; console.log(probe);",
        'owner-probe-ok',
      ],
      [
        "import { label } from 'derived-synthetic/lib/banner.mjs'; console.log(label);",
        'synthetic-alias-ok',
      ],
      ["import { probe } from 'derived-synthetic/cond-ok'; console.log(probe);", 'owner-probe-ok'],
      [
        "import pkg from 'derived-synthetic/pkg' with { type: 'json' }; console.log(pkg.version);",
        '1.2.3',
      ],
    ]) {
      const realRes = runNode(baseRepo, code);
      const stagedRes = runNode(stagedTemplate, code);
      assert.equal(realRes.status, 0, realRes.stderr);
      assert.equal(stagedRes.status, 0, stagedRes.stderr);
      assert.equal(stagedRes.stdout.trim(), expected);
      assert.equal(stagedRes.stdout.trim(), realRes.stdout.trim());
    }
    // `#manifest` resolves to the sanitized staged `package.json` without leaking non-test fields.
    const stagedManifestRes = runNode(
      stagedTemplate,
      "import pkg from '#manifest' with { type: 'json' }; console.log(JSON.stringify({ name: pkg.name, scripts: pkg.scripts ?? null, dependencies: pkg.dependencies ?? null }));",
    );
    assert.equal(stagedManifestRes.status, 0, stagedManifestRes.stderr);
    assert.deepEqual(JSON.parse(stagedManifestRes.stdout.trim()), {
      name: 'derived-synthetic',
      scripts: null,
      dependencies: null,
    });
    // Unstaged earlier condition must not silently fall through to `default` in the staged tree.
    const condUnsafeRes = runNode(
      stagedTemplate,
      "import { label } from '#cond-unsafe'; console.log(label);",
    );
    assert.notEqual(condUnsafeRes.status, 0);
    assert.match(condUnsafeRes.stderr, /ERR_PACKAGE_IMPORT_NOT_DEFINED/);
    const exportUnsafeRes = runNode(
      stagedTemplate,
      "import { probe } from 'derived-synthetic/cond-unsafe'; console.log(probe);",
    );
    assert.notEqual(exportUnsafeRes.status, 0);
    assert.match(exportUnsafeRes.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/);

    // 2. Symlinked src/site-routes.ts is skipped by staging, so writeDerivedSite fails with ENOENT
    // instead of silently reading the un-staged source path.
    seedRepo(symRoutesRepo);
    writeFileSync(
      join(externalDir, 'site-routes.ts'),
      "export const localeTable = { fr: { label: 'Français' } } as const;\nexport const pages = [] as const;\nexport const navMenus = [] as const;\n",
    );
    rmSync(join(symRoutesRepo, 'src/site-routes.ts'));
    symlinkSync(join(externalDir, 'site-routes.ts'), join(symRoutesRepo, 'src/site-routes.ts'));
    assert.throws(() => writeDerivedSite(symRoutesRepo), { code: 'ENOENT' });

    // 3. Symlinked src/content/<locale>/messages.json is skipped by staging, failing with ENOENT.
    seedRepo(symMessagesRepo);
    writeFileSync(
      join(externalDir, 'messages.json'),
      JSON.stringify({ navigation: { menus: {} } }),
    );
    rmSync(join(symMessagesRepo, 'src/content/fr/messages.json'));
    symlinkSync(
      join(externalDir, 'messages.json'),
      join(symMessagesRepo, 'src/content/fr/messages.json'),
    );
    assert.throws(() => writeDerivedSite(symMessagesRepo), { code: 'ENOENT' });

    // 4. Symlinked src/site-data.json is skipped by stageFixtureSite, so logo fixture staged reads
    // fail cleanly with ENOENT instead of silently reopening the un-staged source.
    seedRepo(symDataRepo);
    writeFileSync(join(externalDir, 'site-data.json'), JSON.stringify({ name: 'External' }));
    rmSync(join(symDataRepo, 'src/site-data.json'));
    symlinkSync(join(externalDir, 'site-data.json'), join(symDataRepo, 'src/site-data.json'));
    stageFixtureSite(fixtureDir, symDataRepo);
    assert.throws(() => readFileSync(join(fixtureDir, 'src/site-data.json'), 'utf8'), {
      code: 'ENOENT',
    });

    // 5. Symlinked package.json is never followed; staged manifest falls back to minimal defaults.
    seedRepo(symPkgRepo);
    writeFileSync(
      join(externalDir, 'package.json'),
      JSON.stringify({ imports: { '#lib/*': './src/lib/*' } }),
    );
    symlinkSync(join(externalDir, 'package.json'), join(symPkgRepo, 'package.json'));
    const stagedSymPkg = writeTemplateSite(symPkgRepo);
    assert.deepEqual(JSON.parse(readFileSync(join(stagedSymPkg, 'package.json'), 'utf8')), {
      type: 'module',
      private: true,
    });
  } finally {
    rmSync(baseRepo, { recursive: true, force: true });
    rmSync(symRoutesRepo, { recursive: true, force: true });
    rmSync(symMessagesRepo, { recursive: true, force: true });
    rmSync(symDataRepo, { recursive: true, force: true });
    rmSync(symPkgRepo, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

const hasEntry = (filePath) => {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
};

const saveBaseAstroConfig = (repoDir) => {
  let index = 0;
  let baseConfigFile = 'astro.fixture-base-config.mjs';
  while (hasEntry(join(repoDir, baseConfigFile))) {
    index += 1;
    baseConfigFile = `astro.fixture-base-config.${index}.mjs`;
  }
  const baseConfigSource = readFileSync(join(repoDir, 'astro.config.mjs'), 'utf8');
  writeOwnedFile(repoDir, join(repoDir, baseConfigFile), baseConfigSource);
  return baseConfigFile;
};

const writeWrappedAstroConfig = (
  repoDir,
  baseConfigFile,
  { imports = [], preamble = [], clearPublicDirs = false, body = '', viteOverrides = '' } = {},
) => {
  const lines = [
    `import baseConfig from ${JSON.stringify(`./${baseConfigFile}`)};`,
    ...imports,
    '',
    ...preamble,
    "const resolvedBase = typeof baseConfig === 'function' ? await baseConfig({ command: 'build', mode: 'production' }) : (baseConfig ?? {});",
  ];
  if (clearPublicDirs) {
    lines.push(
      'const { publicDir: _ignoredPublicDir, vite: baseVite, ...restBase } = resolvedBase;',
      "const { publicDir: _ignoredVitePublicDir, ...restVite } = baseVite && typeof baseVite === 'object' ? baseVite : {};",
    );
  } else {
    lines.push(
      'const restBase = resolvedBase;',
      "const restVite = resolvedBase.vite && typeof resolvedBase.vite === 'object' ? resolvedBase.vite : {};",
    );
  }
  lines.push('export default {', '  ...restBase,');
  if (body) lines.push(body);
  if (viteOverrides) {
    lines.push('  vite: {', '    ...restVite,', viteOverrides, '  },');
  } else if (clearPublicDirs) {
    lines.push('  vite: restVite,');
  }
  lines.push('};', '');
  writeOwnedFile(repoDir, join(repoDir, 'astro.config.mjs'), lines.join('\n'));
};

test('writeTemplateSite and writeDerivedSite stage ordinary local astro.config.mjs imports while rejecting symlinks, secrets, and external paths', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'astro-config-import-repo-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'astro-config-import-ext-'));
  try {
    stageFixtureSite(tempRepo);
    const baseConfigFile = saveBaseAstroConfig(tempRepo);
    mkdirSync(join(tempRepo, 'config'), { recursive: true });
    writeFileSync(
      join(tempRepo, 'config/settings.json'),
      JSON.stringify({ trailingSlash: 'never' }),
    );
    writeFileSync(join(tempRepo, 'config/brand.json'), JSON.stringify({ compressHTML: true }));
    writeFileSync(
      join(tempRepo, 'config/brand.mjs'),
      "import brand from './brand.json' with { type: 'json' };\nexport const brandCompressHtml = brand.compressHTML;\n",
    );
    writeFileSync(
      join(tempRepo, 'scripts/config-bridge.mjs'),
      "export { brandCompressHtml } from '../config/brand.mjs';\n",
    );
    writeFileSync(
      join(tempRepo, 'config/nested-helper.mjs'),
      "import settings from './settings.json' with { type: 'json' };\nexport const trailingSlashMode = settings.trailingSlash;\n",
    );
    writeFileSync(
      join(tempRepo, 'root-helper.mjs'),
      "export { trailingSlashMode } from './config/nested-helper.mjs';\n",
    );
    writeFileSync(join(tempRepo, '.env.local'), 'SECRET_KEY=do-not-stage\n');
    writeFileSync(join(externalDir, 'outside-helper.mjs'), 'export const leaked = true;\n');
    symlinkSync(join(externalDir, 'outside-helper.mjs'), join(tempRepo, 'linked-helper.mjs'));

    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      imports: [
        "import { trailingSlashMode } from './root-helper.mjs';",
        "import { brandCompressHtml } from './scripts/config-bridge.mjs';",
      ],
      body: '  trailingSlash: trailingSlashMode,\n  compressHTML: brandCompressHtml,',
    });

    const astroBin = resolve('node_modules/astro/bin/astro.mjs');
    const runSync = (cwd, useWrapper = false) =>
      spawnSync(
        process.execPath,
        [astroBin, 'sync', ...(useWrapper ? astroConfigFlags(cwd) : [])],
        {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, ...testBuildEnv, ...testOfflineEnv },
          ...testBuildSpawnOptions,
        },
      );

    const sourceSync = runSync(tempRepo);
    assert.ifError(sourceSync.error);
    assert.equal(sourceSync.status, 0, `${sourceSync.stdout}\n${sourceSync.stderr}`);

    const stagedTemplate = writeTemplateSite(tempRepo);
    const stagedDerived = writeDerivedSite(tempRepo);
    for (const staged of [stagedTemplate, stagedDerived]) {
      assert.ok(existsSync(join(staged, 'root-helper.mjs')));
      assert.ok(existsSync(join(staged, 'config/nested-helper.mjs')));
      assert.ok(existsSync(join(staged, 'config/settings.json')));
      assert.ok(existsSync(join(staged, 'scripts/config-bridge.mjs')));
      assert.ok(existsSync(join(staged, 'config/brand.mjs')));
      assert.ok(existsSync(join(staged, 'config/brand.json')));
      assert.ok(!existsSync(join(staged, '.env.local')));
      assert.ok(!existsSync(join(staged, 'linked-helper.mjs')));
      const syncRes = runSync(staged, true);
      assert.ifError(syncRes.error);
      assert.equal(syncRes.status, 0, `${syncRes.stdout}\n${syncRes.stderr}`);
    }

    // Same internal file (`config/brand.mjs`) imported via `#brand` in package.json `imports`
    // behaves identically to relative import, staging `config/brand.mjs` + transitive
    // `config/brand.json` while atomically omitting `#brand-unsafe` (which branches on a symlink).
    const pkg = JSON.parse(readFileSync(join(tempRepo, 'package.json'), 'utf8'));
    writeFileSync(
      join(tempRepo, 'package.json'),
      JSON.stringify(
        {
          ...pkg,
          imports: {
            '#brand': './config/brand.mjs',
            '#brand-unsafe': { node: './linked-helper.mjs', default: './config/brand.mjs' },
          },
        },
        null,
        2,
      ),
    );
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      imports: ["import { brandCompressHtml } from '#brand';"],
      body: '  compressHTML: brandCompressHtml,',
    });
    const hashSourceSync = runSync(tempRepo);
    assert.ifError(hashSourceSync.error);
    assert.equal(hashSourceSync.status, 0, `${hashSourceSync.stdout}\n${hashSourceSync.stderr}`);
    for (const staged of [writeTemplateSite(tempRepo), writeDerivedSite(tempRepo)]) {
      assert.ok(existsSync(join(staged, 'config/brand.mjs')));
      assert.ok(existsSync(join(staged, 'config/brand.json')));
      assert.ok(!existsSync(join(staged, 'linked-helper.mjs')));
      const stagedPkg = JSON.parse(readFileSync(join(staged, 'package.json'), 'utf8'));
      assert.deepEqual(stagedPkg.imports, { '#brand': './config/brand.mjs' });
      const syncRes = runSync(staged, true);
      assert.ifError(syncRes.error);
      assert.equal(syncRes.status, 0, `${syncRes.stdout}\n${syncRes.stderr}`);
    }

    // Negative check: symlinked local helper (including transitively via scripts/) is never staged,
    // so staged `astro sync` fails closed.
    writeFileSync(
      join(tempRepo, 'scripts/unsafe-bridge.mjs'),
      "export { leaked } from '../linked-helper.mjs';\n",
    );
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      imports: ["import { leaked } from './scripts/unsafe-bridge.mjs';"],
      preamble: ['void leaked;'],
    });
    const unsafeStaged = writeTemplateSite(tempRepo);
    assert.ok(!existsSync(join(unsafeStaged, 'linked-helper.mjs')));
    const unsafeSync = runSync(unsafeStaged, true);
    assert.ifError(unsafeSync.error);
    assert.notEqual(
      unsafeSync.status,
      0,
      'symlinked config helper imported via scripts/ must not resolve in staged root',
    );
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('scripts/build-test.mjs confines custom outDir, cacheDir, build.server, and build.client and fails closed on external publicDir', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'astro-custom-outdir-repo-'));
  const customOutDir = mkdtempSync(join(tmpdir(), 'astro-custom-outdir-target-'));
  const protectedCacheDir = mkdtempSync(join(tmpdir(), 'astro-custom-cache-target-'));
  const protectedServerDir = mkdtempSync(join(tmpdir(), 'astro-custom-server-target-'));
  const protectedClientDir = mkdtempSync(join(tmpdir(), 'astro-custom-client-target-'));
  const externalPublicDir = mkdtempSync(join(tmpdir(), 'astro-external-public-target-'));
  const outMarkerPath = join(customOutDir, 'marker.txt');
  const cacheMarkerPath = join(protectedCacheDir, 'cache-marker.txt');
  const serverMarkerPath = join(protectedServerDir, 'server-marker.txt');
  const clientMarkerPath = join(protectedClientDir, 'client-marker.txt');
  const markerBytes = 'harmless-custom-outdir-marker\n';
  try {
    const { publicDir: tempPublicDir } = stageFixtureSite(tempRepo);
    const baseConfigFile = saveBaseAstroConfig(tempRepo);
    writeFileSync(outMarkerPath, markerBytes);
    writeFileSync(cacheMarkerPath, markerBytes);
    writeFileSync(serverMarkerPath, markerBytes);
    writeFileSync(clientMarkerPath, markerBytes);
    writeFileSync(join(externalPublicDir, 'leaked-sentinel.txt'), 'external-public-sentinel\n');
    // Protect custom cache/server/client dirs so any attempted write (e.g. `vite-sync` or
    // `.prerender`) fails hard.
    chmodSync(protectedCacheDir, 0o555);
    chmodSync(protectedServerDir, 0o555);
    chmodSync(protectedClientDir, 0o555);

    const contactPagePath = existsSync(
      join(tempRepo, `src/content/pages/${locales[0]}/contact.mdx`),
    )
      ? join(tempRepo, `src/content/pages/${locales[0]}/contact.mdx`)
      : join(tempRepo, `src/content/pages/${locales[0]}/contact.md`);
    const validContactSource = readFileSync(contactPagePath, 'utf8');
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      body: [
        `  outDir: ${JSON.stringify(customOutDir)},`,
        `  cacheDir: ${JSON.stringify(protectedCacheDir)},`,
        `  build: { ...(restBase.build && typeof restBase.build === 'object' ? restBase.build : {}), server: ${JSON.stringify(protectedServerDir)}, client: ${JSON.stringify(protectedClientDir)} },`,
      ].join('\n'),
    });
    const buildTestScript = resolve('scripts/build-test.mjs');
    const astroBin = resolve('node_modules/astro/bin/astro.mjs');
    const runBuildTest = () =>
      spawnSync(process.execPath, [buildTestScript], {
        cwd: tempRepo,
        encoding: 'utf8',
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
      });

    // 1. Success path: custom outDir, protected cacheDir, protected build.server, and protected
    // build.client stay byte-for-byte untouched across build + check + sync while real adapter
    // outputs and active public assets land inside `.test-build/*/dist`.
    const defaultProbeBytes = 'default-public-probe-bytes-v1\n';
    writeOwnedFile(tempRepo, join(tempPublicDir, 'default-public-probe.txt'), defaultProbeBytes);
    const okRun = runBuildTest();
    assert.ifError(okRun.error);
    assert.equal(okRun.status, 0, `${okRun.stdout}\n${okRun.stderr}`);
    assert.equal(readFileSync(outMarkerPath, 'utf8'), markerBytes);
    assert.equal(readFileSync(cacheMarkerPath, 'utf8'), markerBytes);
    assert.deepEqual(readdirSync(protectedCacheDir), ['cache-marker.txt']);
    assert.equal(readFileSync(serverMarkerPath, 'utf8'), markerBytes);
    assert.equal(readFileSync(clientMarkerPath, 'utf8'), markerBytes);
    // Direct staged `astro sync` and `astro check` with `astroConfigFlags` must also keep
    // `protectedCacheDir` untouched.
    for (const subcommand of ['sync', 'check']) {
      const stagedTemplateDir = join(tempRepo, templateRoot);
      const res = spawnSync(
        process.execPath,
        [astroBin, subcommand, ...astroConfigFlags(stagedTemplateDir)],
        {
          cwd: stagedTemplateDir,
          encoding: 'utf8',
          env: { ...process.env, ...testBuildEnv, ...testOfflineEnv },
          ...testBuildSpawnOptions,
        },
      );
      assert.ifError(res.error);
      assert.equal(res.status, 0, `${subcommand}: ${res.stdout}\n${res.stderr}`);
      assert.deepEqual(readdirSync(protectedCacheDir), ['cache-marker.txt']);
    }
    assert.ok(!existsSync(join(customOutDir, 'client')));
    assert.ok(!existsSync(join(customOutDir, 'server')));
    assert.ok(!existsSync(join(protectedServerDir, '.prerender')));
    assert.ok(!existsSync(join(protectedServerDir, 'entry.mjs')));
    assert.ok(!existsSync(join(protectedClientDir, 'index.html')));
    assert.ok(existsSync(join(tempRepo, templateRoot, 'dist/client/index.html')));
    assert.ok(existsSync(join(tempRepo, templateRoot, 'dist/server/entry.mjs')));
    assert.ok(existsSync(join(tempRepo, derivedRoot, 'dist/client/index.html')));
    assert.ok(existsSync(join(tempRepo, derivedRoot, 'dist/server/entry.mjs')));
    assert.equal(
      readFileSync(join(tempRepo, templateRoot, 'dist/client/default-public-probe.txt'), 'utf8'),
      defaultProbeBytes,
    );
    assert.equal(
      readFileSync(join(tempRepo, derivedRoot, 'dist/client/default-public-probe.txt'), 'utf8'),
      defaultProbeBytes,
    );

    // 2. Failure path: deliberate invalid page metadata fails the build while still keeping
    // custom outDir, build.server, and build.client untouched.
    writeOwnedFile(
      tempRepo,
      contactPagePath,
      [
        '---',
        "title: '   '",
        "updatedAt: '2026-10-25'",
        'seo:',
        "  title: 'Contact'",
        "  description: 'Contact description'",
        '---',
        '',
        'Contact body',
        '',
      ].join('\n'),
    );
    const failRun = runBuildTest();
    assert.ifError(failRun.error);
    assert.notEqual(failRun.status, 0, 'invalid contact metadata must fail build:test');
    assert.equal(readFileSync(outMarkerPath, 'utf8'), markerBytes);
    assert.equal(readFileSync(serverMarkerPath, 'utf8'), markerBytes);
    assert.equal(readFileSync(clientMarkerPath, 'utf8'), markerBytes);
    assert.ok(!existsSync(join(customOutDir, 'client')));
    assert.ok(!existsSync(join(customOutDir, 'server')));

    // 3. External publicDir fails closed safely without copying external assets into build output.
    writeOwnedFile(tempRepo, contactPagePath, validContactSource);
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      clearPublicDirs: true,
      body: `  publicDir: ${JSON.stringify(externalPublicDir)},`,
    });
    const externalPublicRun = runBuildTest();
    assert.ifError(externalPublicRun.error);
    assert.notEqual(externalPublicRun.status, 0, 'external publicDir must fail closed');
    assert.match(
      `${externalPublicRun.stdout}\n${externalPublicRun.stderr}`,
      /Refusing to build with external publicDir outside staged test root/,
    );
    assert.ok(!existsSync(join(tempRepo, templateRoot, 'dist/client/leaked-sentinel.txt')));
  } finally {
    chmodSync(protectedCacheDir, 0o700);
    chmodSync(protectedServerDir, 0o700);
    chmodSync(protectedClientDir, 0o700);
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(customOutDir, { recursive: true, force: true });
    rmSync(protectedCacheDir, { recursive: true, force: true });
    rmSync(protectedServerDir, { recursive: true, force: true });
    rmSync(protectedClientDir, { recursive: true, force: true });
    rmSync(externalPublicDir, { recursive: true, force: true });
  }
});

test('scripts/build-test.mjs stages and emits custom publicDir and vite.publicDir while failing closed on unsafe inputs', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'astro-public-dir-repo-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'astro-public-dir-ext-'));
  const buildTestScript = resolve('scripts/build-test.mjs');
  const astroBin = resolve('node_modules/astro/bin/astro.mjs');
  const runBuildTest = () =>
    spawnSync(process.execPath, [buildTestScript], {
      cwd: tempRepo,
      encoding: 'utf8',
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  const runAstroBuild = (cwd) =>
    spawnSync(process.execPath, [astroBin, 'build', ...astroBuildFlags(cwd)], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...testBuildEnv, ...testOfflineEnv },
      ...testBuildSpawnOptions,
    });
  try {
    stageFixtureSite(tempRepo);
    const baseConfigFile = saveBaseAstroConfig(tempRepo);

    // Synthetic existing production outputs that must stay byte-for-byte untouched.
    const distSentinelPath = join(tempRepo, 'dist/client/prod-sentinel.txt');
    const distSentinelBytes = 'prod-dist-sentinel-unchanged\n';
    const wranglerSentinelPath = join(tempRepo, '.wrangler/deploy/config.json');
    const wranglerSentinelBytes = '{"configPath":"../../dist/server/wrangler.json"}\n';
    mkdirSync(join(tempRepo, 'dist/client'), { recursive: true });
    mkdirSync(join(tempRepo, '.wrangler/deploy'), { recursive: true });
    writeFileSync(distSentinelPath, distSentinelBytes);
    writeFileSync(wranglerSentinelPath, wranglerSentinelBytes);

    // 1. Custom harmless in-root `publicDir: './owner-public'` (even when default `public/` is
    // absent) is resolved, safely staged, and emitted into BOTH template and derived client
    // outputs with matching bytes, without mutating source `./owner-public` or `dist/`.
    rmSync(join(tempRepo, 'public'), { recursive: true, force: true });
    const ownerPublicDir = join(tempRepo, 'owner-public');
    rmSync(ownerPublicDir, { recursive: true, force: true });
    const probeBytes = 'root-public-probe-exact-bytes-v1\n';
    mkdirSync(ownerPublicDir, { recursive: true });
    writeFileSync(join(ownerPublicDir, 'root-public-probe.txt'), probeBytes);
    writeFileSync(join(ownerPublicDir, '.env'), 'PUBLIC_SECRET=never-emit\n');
    symlinkSync('./root-public-probe.txt', join(ownerPublicDir, 'probe-alias.txt'), 'file');
    writeFileSync(join(externalDir, 'leaked-sentinel.txt'), 'external-sentinel\n');
    symlinkSync(
      join(externalDir, 'leaked-sentinel.txt'),
      join(ownerPublicDir, 'escape-probe.txt'),
      'file',
    );
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      clearPublicDirs: true,
      body: "  publicDir: './owner-public',",
    });
    const customPublicRun = runBuildTest();
    assert.ifError(customPublicRun.error);
    assert.equal(customPublicRun.status, 0, `${customPublicRun.stdout}\n${customPublicRun.stderr}`);
    for (const buildRoot of [templateRoot, derivedRoot]) {
      assert.equal(
        readFileSync(join(tempRepo, buildRoot, 'dist/client/root-public-probe.txt'), 'utf8'),
        probeBytes,
      );
      assert.equal(
        readFileSync(join(tempRepo, buildRoot, 'dist/client/probe-alias.txt'), 'utf8'),
        probeBytes,
      );
      assert.ok(!existsSync(join(tempRepo, buildRoot, 'dist/client/.env')));
      assert.ok(!existsSync(join(tempRepo, buildRoot, 'dist/client/escape-probe.txt')));
    }
    assert.ok(existsSync(join(tempRepo, derivedRoot, 'dist/client/brand/logo.svg')));
    assert.ok(existsSync(join(tempRepo, derivedRoot, 'dist/client/brand/favicon.svg')));
    assert.ok(existsSync(join(tempRepo, derivedRoot, 'dist/client/brand/share.png')));
    assert.deepEqual(readdirSync(ownerPublicDir).sort(), [
      '.env',
      'escape-probe.txt',
      'probe-alias.txt',
      'root-public-probe.txt',
    ]);
    assert.equal(readFileSync(join(ownerPublicDir, 'root-public-probe.txt'), 'utf8'), probeBytes);
    assert.equal(readFileSync(distSentinelPath, 'utf8'), distSentinelBytes);
    assert.equal(readFileSync(wranglerSentinelPath, 'utf8'), wranglerSentinelBytes);

    // 1b. Keeping BOTH default `public/` AND custom in-root `publicDir: './owner-public'` stages
    // and emits `./owner-public` in both template and derived builds (ignoring unused `public/`),
    // and `stageFixtureSite` returns the configured private public directory so Node/UI logo
    // fixtures target `./owner-public` consistently without mutating source assets.
    mkdirSync(join(tempRepo, 'public'), { recursive: true });
    writeFileSync(join(tempRepo, 'public/unused-default-public.txt'), 'unused-default-public\n');
    const bothPublicRun = runBuildTest();
    assert.ifError(bothPublicRun.error);
    assert.equal(bothPublicRun.status, 0, `${bothPublicRun.stdout}\n${bothPublicRun.stderr}`);
    for (const buildRoot of [templateRoot, derivedRoot]) {
      assert.equal(
        readFileSync(join(tempRepo, buildRoot, 'dist/client/root-public-probe.txt'), 'utf8'),
        probeBytes,
      );
      assert.ok(!existsSync(join(tempRepo, buildRoot, 'dist/client/unused-default-public.txt')));
    }
    const logoFixture = mkdtempSync(join(tmpdir(), 'astro-custom-public-logo-'));
    try {
      const { publicDir: fixturePublicDir } = stageFixtureSite(logoFixture, tempRepo);
      assert.equal(fixturePublicDir, join(logoFixture, 'owner-public'));
      const fixtureLogoSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40"><title>custom-public-logo</title></svg>\n';
      writeOwnedFile(logoFixture, join(fixturePublicDir, 'brand/logo.svg'), fixtureLogoSvg);
      const fixtureIdentity = JSON.parse(
        readFileSync(join(logoFixture, 'src/site-data.json'), 'utf8'),
      );
      writeOwnedFile(
        logoFixture,
        join(logoFixture, 'src/site-data.json'),
        JSON.stringify(
          {
            ...fixtureIdentity,
            brandAssets: {
              ...fixtureIdentity.brandAssets,
              logo: { status: 'ready', horizontal: '/brand/logo.svg', width: 160, height: 40 },
            },
          },
          null,
          2,
        ),
      );
      const logoBuild = runAstroBuild(logoFixture);
      assert.ifError(logoBuild.error);
      assert.equal(logoBuild.status, 0, `${logoBuild.stdout}\n${logoBuild.stderr}`);
      assert.equal(
        readFileSync(join(logoFixture, 'dist/client/brand/logo.svg'), 'utf8'),
        fixtureLogoSvg,
      );
      assert.ok(!existsSync(join(logoFixture, 'dist/client/unused-default-public.txt')));
      assert.ok(!existsSync(join(ownerPublicDir, 'brand/logo.svg')));
    } finally {
      rmSync(logoFixture, { recursive: true, force: true });
    }

    // 2. Env-conditional `publicDir` choosing `./preview-public` only under
    // `PUBLIC_APP_ENV=experiment` (when both `public/` and `preview-public/` exist) must agree
    // between staging and test build even when `PUBLIC_APP_ENV` is absent or `production` in the
    // caller's shell.
    const previewPublicDir = join(tempRepo, 'preview-public');
    rmSync(previewPublicDir, { recursive: true, force: true });
    const previewProbeBytes = 'preview-public-only-bytes-v1\n';
    mkdirSync(previewPublicDir, { recursive: true });
    writeFileSync(join(previewPublicDir, 'preview-only.txt'), previewProbeBytes);
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      clearPublicDirs: true,
      body: "  publicDir: process.env.PUBLIC_APP_ENV === 'experiment' ? './preview-public' : './public',",
    });
    const envWithoutAppEnv = { ...process.env };
    delete envWithoutAppEnv.PUBLIC_APP_ENV;
    const envConditionalRun = spawnSync(process.execPath, [buildTestScript], {
      cwd: tempRepo,
      encoding: 'utf8',
      env: envWithoutAppEnv,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.ifError(envConditionalRun.error);
    assert.equal(
      envConditionalRun.status,
      0,
      `absent PUBLIC_APP_ENV: ${envConditionalRun.stdout}\n${envConditionalRun.stderr}`,
    );
    for (const buildRoot of [templateRoot, derivedRoot]) {
      assert.equal(
        readFileSync(join(tempRepo, buildRoot, 'dist/client/preview-only.txt'), 'utf8'),
        previewProbeBytes,
      );
      assert.ok(!existsSync(join(tempRepo, buildRoot, 'dist/client/unused-default-public.txt')));
    }
    const envFixtureDir = mkdtempSync(join(tmpdir(), 'astro-env-public-fixture-'));
    try {
      const stageProbe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { stageFixtureSite } from ${JSON.stringify(pathToFileURL(resolve('tests/derived-site.mjs')).href)};
           const { publicDir } = stageFixtureSite(${JSON.stringify(envFixtureDir)}, ${JSON.stringify(tempRepo)});
           process.stdout.write(publicDir);`,
        ],
        {
          cwd: tempRepo,
          encoding: 'utf8',
          env: { ...process.env, PUBLIC_APP_ENV: 'production' },
        },
      );
      assert.ifError(stageProbe.error);
      assert.equal(stageProbe.status, 0, `${stageProbe.stdout}\n${stageProbe.stderr}`);
      assert.equal(stageProbe.stdout.trim(), join(envFixtureDir, 'preview-public'));
      assert.equal(
        readFileSync(join(envFixtureDir, 'preview-public/preview-only.txt'), 'utf8'),
        previewProbeBytes,
      );
    } finally {
      rmSync(envFixtureDir, { recursive: true, force: true });
    }

    // 3. Custom harmless in-root `vite.publicDir: './owner-vite-public'` is resolved, safely
    // staged, and emitted into BOTH template and derived client outputs with matching bytes.
    const vitePublicDir = join(tempRepo, 'owner-vite-public');
    rmSync(vitePublicDir, { recursive: true, force: true });
    const viteProbeBytes = 'vite-public-probe-exact-bytes-v1\n';
    mkdirSync(vitePublicDir, { recursive: true });
    writeFileSync(join(vitePublicDir, 'root-public-probe.txt'), viteProbeBytes);
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      clearPublicDirs: true,
      viteOverrides: "    publicDir: './owner-vite-public',",
    });
    const viteTemplate = writeTemplateSite(tempRepo);
    const viteDerived = writeDerivedSite(tempRepo);
    for (const stagedRoot of [viteTemplate, viteDerived]) {
      const buildRes = runAstroBuild(stagedRoot);
      assert.ifError(buildRes.error);
      assert.equal(buildRes.status, 0, `${buildRes.stdout}\n${buildRes.stderr}`);
      assert.equal(
        readFileSync(join(stagedRoot, 'dist/client/root-public-probe.txt'), 'utf8'),
        viteProbeBytes,
      );
    }
    assert.ok(existsSync(join(viteDerived, 'dist/client/brand/logo.svg')));
    assert.deepEqual(readdirSync(vitePublicDir).sort(), ['root-public-probe.txt']);
    assert.equal(readFileSync(distSentinelPath, 'utf8'), distSentinelBytes);
    assert.equal(readFileSync(wranglerSentinelPath, 'utf8'), wranglerSentinelBytes);

    // 4. Missing, private/sensitive, symlink-escaping, non-directory, and out-of-root `publicDir`
    // and `vite.publicDir` inputs fail closed without silently succeeding or leaking files.
    symlinkSync(externalDir, join(tempRepo, 'linked-public'), 'dir');
    writeFileSync(join(tempRepo, 'not-a-dir-public'), 'plain-file\n');
    mkdirSync(join(tempRepo, '.env-public'), { recursive: true });
    writeFileSync(join(tempRepo, '.env-public/secret.txt'), 'private-secret\n');

    const failClosedCases = [
      {
        label: 'missing publicDir',
        options: { clearPublicDirs: true, body: "  publicDir: './missing-owner-public'," },
        pattern: /Refusing to build with missing publicDir/,
      },
      {
        label: 'missing vite.publicDir',
        options: {
          clearPublicDirs: true,
          viteOverrides: "    publicDir: './missing-vite-public',",
        },
        pattern: /Refusing to build with missing vite\.publicDir/,
      },
      {
        label: 'private publicDir',
        options: { clearPublicDirs: true, body: "  publicDir: './.env-public'," },
        pattern: /Refusing to build with private publicDir/,
      },
      {
        label: 'private vite.publicDir',
        options: { clearPublicDirs: true, viteOverrides: "    publicDir: './.wrangler'," },
        pattern: /Refusing to build with private vite\.publicDir/,
      },
      {
        label: 'symlink-escaping publicDir',
        options: { clearPublicDirs: true, body: "  publicDir: './linked-public'," },
        pattern: /Refusing to build with symlinked publicDir path/,
      },
      {
        label: 'symlink-escaping vite.publicDir',
        options: { clearPublicDirs: true, viteOverrides: "    publicDir: './linked-public'," },
        pattern: /Refusing to build with symlinked vite\.publicDir path/,
      },
      {
        label: 'non-directory publicDir',
        options: { clearPublicDirs: true, body: "  publicDir: './not-a-dir-public'," },
        pattern: /Refusing to build with non-directory publicDir/,
      },
      {
        label: 'out-of-root vite.publicDir',
        options: { clearPublicDirs: true, viteOverrides: "    publicDir: '../outside-public'," },
        pattern: /Refusing to build with external vite\.publicDir outside staged test root/,
      },
    ];

    for (const { label, options, pattern } of failClosedCases) {
      writeWrappedAstroConfig(tempRepo, baseConfigFile, options);
      assert.throws(
        () => writeTemplateSite(tempRepo),
        pattern,
        `${label} must fail template stage`,
      );
      assert.throws(() => writeDerivedSite(tempRepo), pattern, `${label} must fail derived stage`);
    }

    // End-to-end `scripts/build-test.mjs` fail-closed check on missing in-root publicDir.
    writeWrappedAstroConfig(tempRepo, baseConfigFile, {
      clearPublicDirs: true,
      body: "  publicDir: './missing-owner-public',",
    });
    const missingRun = runBuildTest();
    assert.ifError(missingRun.error);
    assert.notEqual(missingRun.status, 0, 'missing publicDir must fail scripts/build-test.mjs');
    assert.match(
      `${missingRun.stdout}\n${missingRun.stderr}`,
      /Refusing to build with missing publicDir/,
    );
    assert.equal(readFileSync(distSentinelPath, 'utf8'), distSentinelBytes);
    assert.equal(readFileSync(wranglerSentinelPath, 'utf8'), wranglerSentinelBytes);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('stageFixtureSite, writeLaunchCopy, and saveBaseAstroConfig preserve owner brand assets, dual env-conditional publicDirs, and existing astro.base-config.mjs', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'astro-p1-guards-repo-'));
  const ownerAssetDir = mkdtempSync(join(tmpdir(), 'astro-p1-owner-assets-'));
  const readyFixture = mkdtempSync(join(tmpdir(), 'astro-p1-ready-fixture-'));
  const expFixture = mkdtempSync(join(tmpdir(), 'astro-p1-exp-fixture-'));
  const prodFixture = mkdtempSync(join(tmpdir(), 'astro-p1-prod-fixture-'));
  const badFixture = mkdtempSync(join(tmpdir(), 'astro-p1-bad-fixture-'));
  try {
    stageFixtureSite(tempRepo);

    // 1. Owner config lives in `./astro.base-config.mjs` and re-exports it from `astro.config.mjs`,
    // choosing between two custom in-root public directories (`preview-public` vs `release-public`).
    const previewDir = join(tempRepo, 'preview-public');
    const releaseDir = join(tempRepo, 'release-public');
    rmSync(previewDir, { recursive: true, force: true });
    rmSync(releaseDir, { recursive: true, force: true });
    mkdirSync(previewDir, { recursive: true });
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(previewDir, 'env-probe.txt'), 'preview-public-bytes\n');
    writeFileSync(join(releaseDir, 'env-probe.txt'), 'release-public-bytes\n');

    // Unused legacy `public/brand/share.png` is an absolute symlink to an isolated synthetic
    // owner original image that must never be overwritten by `stageFixtureSite` or `writeLaunchCopy`.
    const ownerOriginalPath = join(ownerAssetDir, 'owner-share-original.png');
    const ownerOriginalBytes = Buffer.from('synthetic-owner-original-share-image-bytes\n');
    writeFileSync(ownerOriginalPath, ownerOriginalBytes);
    rmSync(join(tempRepo, 'public'), { recursive: true, force: true });
    mkdirSync(join(tempRepo, 'public/brand'), { recursive: true });
    symlinkSync(ownerOriginalPath, join(tempRepo, 'public/brand/share.png'));

    const existingBaseConfig = [
      "import cloudflare from '@astrojs/cloudflare';",
      "import { defineConfig } from 'astro/config';",
      '',
      'export default defineConfig({',
      '  adapter: cloudflare(),',
      "  publicDir: process.env.PUBLIC_APP_ENV === 'experiment' ? './preview-public' : './release-public',",
      '});',
      '',
    ].join('\n');
    writeOwnedFile(tempRepo, join(tempRepo, 'astro.base-config.mjs'), existingBaseConfig);
    writeOwnedFile(
      tempRepo,
      join(tempRepo, 'astro.config.mjs'),
      "export { default } from './astro.base-config.mjs';\n",
    );

    // 2. `stageFixtureSite` + `writeLaunchCopy` never copies unused `public/` symlinks and never
    // mutates the isolated synthetic owner original image.
    const prodEnv = { ...process.env, ...testOfflineEnv, PUBLIC_APP_ENV: 'production' };
    const { publicDir: readyPublicDir } = stageFixtureSite(readyFixture, tempRepo, {
      env: prodEnv,
    });
    assert.equal(readyPublicDir, join(readyFixture, 'release-public'));
    assert.ok(!existsSync(join(readyFixture, 'public/brand/share.png')));
    writeLaunchCopy(readyFixture);
    assert.ok(lstatSync(join(readyFixture, 'public/brand/share.png')).isFile());
    assert.ok(!lstatSync(join(readyFixture, 'public/brand/share.png')).isSymbolicLink());
    assert.deepEqual(
      readFileSync(ownerOriginalPath),
      ownerOriginalBytes,
      'writeLaunchCopy must not overwrite owner original image through unused public/ symlink',
    );

    // 3. `stageFixtureSite` stages the matching env-conditional custom publicDir for both
    // `experiment` (`preview-public`) and `production`/unset (`release-public`).
    const expEnv = { ...process.env, ...testOfflineEnv, PUBLIC_APP_ENV: 'experiment' };
    const { publicDir: expPublicDir } = stageFixtureSite(expFixture, tempRepo, { env: expEnv });
    assert.equal(expPublicDir, join(expFixture, 'preview-public'));
    assert.equal(
      readFileSync(join(expFixture, 'preview-public/env-probe.txt'), 'utf8'),
      'preview-public-bytes\n',
    );
    assert.ok(!existsSync(join(expFixture, 'release-public')));

    const unsetEnv = { ...process.env, ...testOfflineEnv };
    delete unsetEnv.PUBLIC_APP_ENV;
    const { publicDir: prodPublicDir } = stageFixtureSite(prodFixture, tempRepo, { env: unsetEnv });
    assert.equal(prodPublicDir, join(prodFixture, 'release-public'));
    assert.equal(
      readFileSync(join(prodFixture, 'release-public/env-probe.txt'), 'utf8'),
      'release-public-bytes\n',
    );
    assert.ok(!existsSync(join(prodFixture, 'preview-public')));

    // 4. `saveBaseAstroConfig` selects a non-colliding sibling filename so existing
    // `./astro.base-config.mjs` is preserved verbatim across `astro sync` while external/private
    // `publicDir` overrides still fail closed.
    const savedBaseFile = saveBaseAstroConfig(tempRepo);
    assert.notEqual(savedBaseFile, 'astro.base-config.mjs');
    assert.equal(
      readFileSync(join(tempRepo, 'astro.base-config.mjs'), 'utf8'),
      existingBaseConfig,
      'saveBaseAstroConfig must not overwrite an existing ./astro.base-config.mjs module',
    );
    writeWrappedAstroConfig(tempRepo, savedBaseFile, {
      body: "  trailingSlash: 'never',",
    });
    const astroBin = resolve('node_modules/astro/bin/astro.mjs');
    const stagedTemplate = writeTemplateSite(tempRepo);
    assert.ok(existsSync(join(stagedTemplate, 'astro.base-config.mjs')));
    assert.ok(existsSync(join(stagedTemplate, savedBaseFile)));
    const syncRes = spawnSync(
      process.execPath,
      [astroBin, 'sync', ...astroConfigFlags(stagedTemplate)],
      {
        cwd: stagedTemplate,
        encoding: 'utf8',
        env: { ...process.env, ...testBuildEnv, ...testOfflineEnv },
        ...testBuildSpawnOptions,
      },
    );
    assert.ifError(syncRes.error);
    assert.equal(syncRes.status, 0, `${syncRes.stdout}\n${syncRes.stderr}`);

    writeWrappedAstroConfig(tempRepo, savedBaseFile, {
      clearPublicDirs: true,
      body: `  publicDir: ${JSON.stringify(ownerAssetDir)},`,
    });
    assert.throws(
      () => stageFixtureSite(badFixture, tempRepo, { env: prodEnv }),
      /Refusing to build with external publicDir outside staged test root/,
    );
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(ownerAssetDir, { recursive: true, force: true });
    rmSync(readyFixture, { recursive: true, force: true });
    rmSync(expFixture, { recursive: true, force: true });
    rmSync(prodFixture, { recursive: true, force: true });
    rmSync(badFixture, { recursive: true, force: true });
  }
});

test('dotenv-only loadEnv publicDir aligns with readiness builds and CLI wrapper preserves owner astro.test-build.config.mjs across template and derived builds', () => {
  const checkout = resolve('.');
  const astroBin = resolve('node_modules/astro/bin/astro.mjs');
  const buildTestScript = resolve('scripts/build-test.mjs');
  const dotenvRepo = mkdtempSync(join(tmpdir(), 'astro-dotenv-public-repo-'));
  const blockedFixture = mkdtempSync(join(tmpdir(), 'astro-dotenv-blocked-'));
  const readyFixture = mkdtempSync(join(tmpdir(), 'astro-dotenv-ready-'));
  const shellOverrideFixture = mkdtempSync(join(tmpdir(), 'astro-dotenv-shell-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'astro-dotenv-external-'));
  const externalFixture = mkdtempSync(join(tmpdir(), 'astro-dotenv-external-fix-'));
  const wrapperRepo = mkdtempSync(join(tmpdir(), 'astro-wrapper-collision-repo-'));
  try {
    // 1. Owner config using Vite `loadEnv('production', process.cwd(), 'PUBLIC_')` to switch
    // between `release-public` (production) and `preview-public` (other), plus an owner `.env`
    // that must never be copied into staged fixtures.
    stageFixtureSite(dotenvRepo, checkout);
    mkdirSync(join(dotenvRepo, 'preview-public'), { recursive: true });
    mkdirSync(join(dotenvRepo, 'release-public'), { recursive: true });
    writeOwnedFile(dotenvRepo, join(dotenvRepo, 'preview-public/env-probe.txt'), 'preview-only\n');
    writeOwnedFile(dotenvRepo, join(dotenvRepo, 'release-public/env-probe.txt'), 'release-only\n');
    writeOwnedFile(
      dotenvRepo,
      join(dotenvRepo, '.env'),
      'PUBLIC_APP_ENV=production\nOWNER_PRIVATE_TOKEN=must-not-stage\n',
    );
    const savedBase = saveBaseAstroConfig(dotenvRepo);
    writeWrappedAstroConfig(dotenvRepo, savedBase, {
      imports: ["import { loadEnv } from 'vite';"],
      preamble: [
        "const loadedPublicEnv = loadEnv('production', process.cwd(), 'PUBLIC_');",
        "const resolvedPublicDir = loadedPublicEnv.PUBLIC_APP_ENV === 'production' ? './release-public' : './preview-public';",
      ],
      clearPublicDirs: true,
      body: '  publicDir: resolvedPublicDir,',
    });

    const baseEnv = { ...process.env, ...testOfflineEnv };
    delete baseEnv.PUBLIC_APP_ENV;
    delete baseEnv.PUBLIC_SITE_URL;

    // 1a. Dotenv-only production reaches the real readiness refusal (not missing publicDir).
    const { publicDir: blockedPublicDir } = stageFixtureSite(blockedFixture, dotenvRepo, {
      env: baseEnv,
      files: {
        '.env': 'PUBLIC_APP_ENV=production\nPUBLIC_SITE_URL=https://supplier.co.uk\n',
      },
    });
    assert.equal(blockedPublicDir, join(blockedFixture, 'release-public'));
    assert.doesNotMatch(readFileSync(join(blockedFixture, '.env'), 'utf8'), /OWNER_PRIVATE_TOKEN/);
    const blockedBuild = spawnSync(
      process.execPath,
      [astroBin, 'build', ...astroBuildFlags(blockedFixture)],
      { cwd: blockedFixture, env: baseEnv, encoding: 'utf8', ...testBuildSpawnOptions },
    );
    assert.ifError(blockedBuild.error);
    assert.notEqual(blockedBuild.status, 0);
    assert.match(blockedBuild.stdout + blockedBuild.stderr, /Production build blocked/);

    // 1b. Dotenv-only production with launch-ready prerequisites succeeds and emits release-public.
    const { publicDir: readyPublicDir } = stageFixtureSite(readyFixture, dotenvRepo, {
      env: baseEnv,
      files: {
        '.env': Object.entries(productionPrerequisites)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      },
    });
    assert.equal(readyPublicDir, join(readyFixture, 'release-public'));
    const legalReviewed = Object.fromEntries(contentLocales(readyFixture).map((l) => [l, true]));
    writeOwnedFile(
      readyFixture,
      join(readyFixture, 'src/site-data.json'),
      JSON.stringify({
        ...launchIdentity,
        readiness: { ...launchIdentity.readiness, legalReviewed },
      }),
    );
    writeLaunchCopy(readyFixture);
    const readyBuild = spawnSync(
      process.execPath,
      [astroBin, 'build', ...astroBuildFlags(readyFixture)],
      { cwd: readyFixture, env: baseEnv, encoding: 'utf8', ...testBuildSpawnOptions },
    );
    assert.ifError(readyBuild.error);
    assert.equal(readyBuild.status, 0, readyBuild.stdout + readyBuild.stderr);
    assert.equal(
      readFileSync(join(readyFixture, 'dist/client/env-probe.txt'), 'utf8'),
      'release-only\n',
    );

    // 1c. Shell `PUBLIC_APP_ENV=experiment` overrides dotenv `production` and stages preview-public.
    const shellExpEnv = {
      ...baseEnv,
      PUBLIC_APP_ENV: 'experiment',
      PUBLIC_SITE_URL: 'https://shell.supplier.co.uk',
    };
    const { publicDir: shellPublicDir } = stageFixtureSite(shellOverrideFixture, dotenvRepo, {
      env: shellExpEnv,
      files: {
        '.env': 'PUBLIC_APP_ENV=production\nPUBLIC_SITE_URL=https://dotenv.supplier.co.uk\n',
      },
    });
    assert.equal(shellPublicDir, join(shellOverrideFixture, 'preview-public'));
    const shellBuild = spawnSync(
      process.execPath,
      [astroBin, 'build', ...astroBuildFlags(shellOverrideFixture)],
      { cwd: shellOverrideFixture, env: shellExpEnv, encoding: 'utf8', ...testBuildSpawnOptions },
    );
    assert.ifError(shellBuild.error);
    assert.equal(shellBuild.status, 0, shellBuild.stdout + shellBuild.stderr);
    assert.equal(
      readFileSync(join(shellOverrideFixture, 'dist/client/env-probe.txt'), 'utf8'),
      'preview-only\n',
    );

    // 1d. External `publicDir` still fails closed even with synthetic dotenv present.
    writeWrappedAstroConfig(dotenvRepo, savedBase, {
      clearPublicDirs: true,
      body: `  publicDir: ${JSON.stringify(externalDir)},`,
    });
    assert.throws(
      () =>
        stageFixtureSite(externalFixture, dotenvRepo, {
          env: baseEnv,
          files: { '.env': 'PUBLIC_APP_ENV=production\n' },
        }),
      /Refusing to build with external publicDir outside staged test root/,
    );

    // 2. Owner `astro.config.mjs` re-exporting `./astro.test-build.config.mjs`: real
    // `scripts/build-test.mjs` (template + derived check/build) selects a non-colliding
    // CLI wrapper filename and preserves the owner's module verbatim in both staged roots.
    stageFixtureSite(wrapperRepo, checkout);
    let ownerWrapperModule;
    if (hasEntry(join(wrapperRepo, 'astro.test-build.config.mjs'))) {
      ownerWrapperModule = readFileSync(join(wrapperRepo, 'astro.test-build.config.mjs'), 'utf8');
    } else {
      const savedWrapperBase = saveBaseAstroConfig(wrapperRepo);
      ownerWrapperModule = `export { default } from ${JSON.stringify(`./${savedWrapperBase}`)};\n`;
      writeOwnedFile(
        wrapperRepo,
        join(wrapperRepo, 'astro.test-build.config.mjs'),
        ownerWrapperModule,
      );
      writeOwnedFile(
        wrapperRepo,
        join(wrapperRepo, 'astro.config.mjs'),
        "export { default } from './astro.test-build.config.mjs';\n",
      );
    }
    const buildTestRes = spawnSync(process.execPath, [buildTestScript], {
      cwd: wrapperRepo,
      env: { ...process.env, ...testOfflineEnv },
      encoding: 'utf8',
      ...testBuildSpawnOptions,
    });
    assert.ifError(buildTestRes.error);
    assert.equal(buildTestRes.status, 0, buildTestRes.stdout + buildTestRes.stderr);

    const stagedTemplate = join(wrapperRepo, templateRoot);
    const stagedDerived = join(wrapperRepo, derivedRoot);
    assert.equal(
      readFileSync(join(wrapperRepo, 'astro.test-build.config.mjs'), 'utf8'),
      ownerWrapperModule,
    );
    assert.equal(
      readFileSync(join(stagedTemplate, 'astro.test-build.config.mjs'), 'utf8'),
      ownerWrapperModule,
      'template build must preserve owner astro.test-build.config.mjs verbatim',
    );
    assert.equal(
      readFileSync(join(stagedDerived, 'astro.test-build.config.mjs'), 'utf8'),
      ownerWrapperModule,
      'derived build must preserve owner astro.test-build.config.mjs verbatim',
    );
    const [, templateWrapperFile] = astroConfigFlags(stagedTemplate);
    const [, derivedWrapperFile] = astroConfigFlags(stagedDerived);
    assert.notEqual(templateWrapperFile, 'astro.test-build.config.mjs');
    assert.notEqual(derivedWrapperFile, 'astro.test-build.config.mjs');
    assert.ok(existsSync(join(stagedTemplate, templateWrapperFile)));
    assert.ok(existsSync(join(stagedDerived, derivedWrapperFile)));
    assert.ok(existsSync(join(stagedTemplate, 'dist/client/index.html')));
    assert.ok(existsSync(join(stagedDerived, 'dist/client/index.html')));
  } finally {
    rmSync(dotenvRepo, { recursive: true, force: true });
    rmSync(blockedFixture, { recursive: true, force: true });
    rmSync(readyFixture, { recursive: true, force: true });
    rmSync(shellOverrideFixture, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
    rmSync(externalFixture, { recursive: true, force: true });
    rmSync(wrapperRepo, { recursive: true, force: true });
  }
});

test('inquiry.form.draft schema validation and derived-site fallback/custom-copy HTML scoping', async () => {
  const sampleLocale = locales[0];
  const sample = JSON.parse(
    readFileSync(new URL(`../src/content/${sampleLocale}/messages.json`, import.meta.url), 'utf8'),
  );
  const customDraft = structuredClone(sample);
  customDraft.inquiry.form.draft = {
    restored: 'Saved inquiry draft loaded.',
    discard: 'Clear saved draft',
  };
  assert.deepEqual(
    assertValidMessages(sampleLocale, customDraft).inquiry.form.draft,
    customDraft.inquiry.form.draft,
  );

  const customDraftWithError = structuredClone(sample);
  customDraftWithError.inquiry.form.draft = {
    restored: 'Saved inquiry draft loaded.',
    discard: 'Clear saved draft',
    discardFailed: 'Could not remove saved draft from browser storage.',
  };
  assert.deepEqual(
    assertValidMessages(sampleLocale, customDraftWithError).inquiry.form.draft,
    customDraftWithError.inquiry.form.draft,
  );

  // Legacy derived-site locale without inquiry.form.draft and with legacy submitHelper.submitting must remain valid.
  const legacyLocale = structuredClone(sample);
  delete legacyLocale.inquiry.form.draft;
  legacyLocale.inquiry.form.submitHelper.submitting = 'Sending your inquiry…';
  assert.equal(assertValidMessages(sampleLocale, legacyLocale).inquiry.form.draft, undefined);

  const missingRestored = structuredClone(customDraft);
  delete missingRestored.inquiry.form.draft.restored;
  assert.throws(
    () => assertValidMessages(sampleLocale, missingRestored),
    /Invalid messages[\s\S]*restored/,
  );

  const missingDiscard = structuredClone(customDraft);
  delete missingDiscard.inquiry.form.draft.discard;
  assert.throws(
    () => assertValidMessages(sampleLocale, missingDiscard),
    /Invalid messages[\s\S]*discard/,
  );

  for (const blank of ['', '   ']) {
    const blankRestored = structuredClone(customDraft);
    blankRestored.inquiry.form.draft.restored = blank;
    assert.throws(
      () => assertValidMessages(sampleLocale, blankRestored),
      /Invalid messages[\s\S]*restored/,
    );

    const blankDiscard = structuredClone(customDraft);
    blankDiscard.inquiry.form.draft.discard = blank;
    assert.throws(
      () => assertValidMessages(sampleLocale, blankDiscard),
      /Invalid messages[\s\S]*discard/,
    );

    const blankDiscardFailed = structuredClone(customDraftWithError);
    blankDiscardFailed.inquiry.form.draft.discardFailed = blank;
    assert.throws(
      () => assertValidMessages(sampleLocale, blankDiscardFailed),
      /Invalid messages[\s\S]*discardFailed/,
    );
  }

  const wrongType = structuredClone(customDraft);
  wrongType.inquiry.form.draft.discard = 42;
  assert.throws(
    () => assertValidMessages(sampleLocale, wrongType),
    /Invalid messages[\s\S]*discard/,
  );

  const wrongDiscardFailedType = structuredClone(customDraftWithError);
  wrongDiscardFailedType.inquiry.form.draft.discardFailed = 42;
  assert.throws(
    () => assertValidMessages(sampleLocale, wrongDiscardFailedType),
    /Invalid messages[\s\S]*discardFailed/,
  );

  // Derived-site HTML verification: configured .test email vs empty email vs single-locale custom/legacy draft copy.
  const env = {
    ...process.env,
    ...testBuildEnv,
    ...testOfflineEnv,
    PUBLIC_SITE_URL: 'https://alpine-pumps.test',
    PUBLIC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  };
  const buildInFixture = (fixtureRoot) => {
    const result = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build', ...astroBuildFlags(fixtureRoot)],
      {
        cwd: fixtureRoot,
        encoding: 'utf8',
        env,
        ...testBuildSpawnOptions,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  };
  const contactHtmlPath = (fixtureRoot, locale, pathFor) =>
    join(fixtureRoot, 'dist/client', join(pathFor(locale, 'contact'), 'index.html').slice(1));

  const fixture = mkdtempSync(join(tmpdir(), 'astro-form-fallback-'));
  const singleFixture = mkdtempSync(join(tmpdir(), 'astro-form-single-locale-'));
  try {
    stageFixtureSite(fixture);

    const siteDataPath = join(fixture, 'src/site-data.json');
    const siteData = JSON.parse(readFileSync(siteDataPath, 'utf8'));

    // 1. Configured .test email: mailto appears only inside <noscript>, [data-turnstile-fallback] (hidden),
    //    and .contact-methods (never as a trailing static <p class="fallback"> after </form>).
    siteData.contact = { ...siteData.contact, email: 'inquiries@alpine-pumps.test' };
    writeFileSync(siteDataPath, JSON.stringify(siteData, null, 2));
    buildInFixture(fixture);
    const { defaultLocale: fixtureDefaultLocale, pathFor: fixturePathFor } = await loadSite(
      fixture,
      env,
    );
    const fixtureContactHtmlFile = contactHtmlPath(fixture, fixtureDefaultLocale, fixturePathFor);
    const withEmailHtml = readFileSync(fixtureContactHtmlFile, 'utf8');
    const inquiryMatch = withEmailHtml.match(/<section class="inquiry"[\s\S]*?<\/section>/);
    assert.ok(inquiryMatch, 'contact page should render inquiry section');
    const inquiryHtml = inquiryMatch[0];
    assert.match(
      inquiryHtml,
      /<noscript>\s*<div class="fallback">[\s\S]*?mailto:inquiries@alpine-pumps\.test[\s\S]*?<\/div>\s*<\/noscript>/,
    );
    assert.match(
      inquiryHtml,
      /data-turnstile-fallback[^>]*hidden[\s\S]*?mailto:inquiries@alpine-pumps\.test/,
    );
    assert.equal(
      inquiryHtml.match(/<\/form>[\s\S]*?mailto:/),
      null,
      'must not render a static mailto fallback after </form>',
    );

    // 2. Empty email: 0 generated fallback mailto links in the inquiry section (without banning unrelated page content).
    siteData.contact = { ...siteData.contact, email: '' };
    writeFileSync(siteDataPath, JSON.stringify(siteData, null, 2));
    buildInFixture(fixture);
    const noEmailHtml = readFileSync(fixtureContactHtmlFile, 'utf8');
    const noEmailInquiryMatch = noEmailHtml.match(/<section class="inquiry"[\s\S]*?<\/section>/);
    assert.ok(
      noEmailInquiryMatch,
      'contact page should render inquiry section when email is empty',
    );
    assert.equal(
      noEmailInquiryMatch[0].includes('mailto:'),
      false,
      'must never fabricate a fallback email in the inquiry section',
    );

    // 3. Single-locale site with a self-owned registry (quoted locale key + custom contact path)
    //    and custom draft copy renders custom strings and scoped fallback in built contact HTML.
    const { publicDir: singlePublicDir } = stageFixtureSite(singleFixture);
    rmSync(join(singleFixture, 'src/content'), { recursive: true, force: true });
    writeOwnedFile(singleFixture, join(singlePublicDir, 'opengraph-image.png'), minimalPng);
    writeOwnedFile(
      singleFixture,
      join(singlePublicDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>\n',
    );

    const singleLocale = 'fr-CA';
    writeFileSync(
      join(singleFixture, 'src/site-routes.ts'),
      frozenSiteRoutes({
        localeTableCode: `{
  'fr-CA': { name: 'Français (Canada)', ogLocale: 'fr_CA' },
}`,
        contactPageCode:
          "{ key: 'contact', path: '/request-quote', kind: 'contact', nav: 'main', sitemap: true }",
      }),
    );
    writeFileSync(
      join(singleFixture, 'src/site-data.json'),
      JSON.stringify(
        {
          name: 'Alpine Pumps',
          description: 'Self-owned single-locale inquiry fixture',
          contact: { email: 'inquiries@alpine-pumps.test' },
          social: { twitter: '', linkedin: '' },
          brandAssets: { ogImage: '/opengraph-image.png', favicon: '/icon.svg' },
          readiness: {
            ownerConfirmedIdentity: false,
            legalReviewed: { [singleLocale]: false },
          },
          seo: {
            titleTemplate: '%s | Alpine Pumps',
            defaultTitle: 'Alpine Pumps',
            defaultDescription: 'Self-owned single-locale inquiry fixture description.',
          },
        },
        null,
        2,
      ),
    );
    mkdirSync(join(singleFixture, `src/content/${singleLocale}`), { recursive: true });
    const singleMessages = structuredClone(sample);
    delete singleMessages.navigation?.menus;
    singleMessages.footer.sections.navigation = {
      home: sample.footer.sections.navigation.home,
      contact: sample.footer.sections.navigation.contact,
    };
    singleMessages.footer.sections.support = {
      privacy: sample.footer.sections.support.privacy,
      terms: sample.footer.sections.support.terms,
    };
    singleMessages.inquiry.form.draft = {
      restored: 'Custom restored draft notice.',
      discard: 'Clear saved draft',
    };
    writeFileSync(
      join(singleFixture, `src/content/${singleLocale}/messages.json`),
      JSON.stringify(singleMessages, null, 2),
    );
    for (const page of ['contact', 'privacy', 'terms'])
      writePage(singleFixture, singleLocale, page, `Alpine ${singleLocale} ${page} copy.`);

    buildInFixture(singleFixture);
    const { defaultLocale: singleDefaultLocale, pathFor: singlePathFor } = await loadSite(
      singleFixture,
      env,
    );
    assert.equal(singleDefaultLocale, singleLocale);
    assert.equal(singlePathFor(singleDefaultLocale, 'contact'), '/request-quote');
    const singleContactHtml = readFileSync(
      contactHtmlPath(singleFixture, singleDefaultLocale, singlePathFor),
      'utf8',
    );
    assert.ok(singleContactHtml.includes('Custom restored draft notice.'));
    assert.ok(singleContactHtml.includes('Clear saved draft'));
    assert.equal(
      singleContactHtml.includes('Could not clear the saved draft'),
      false,
      'derived locale without inquiry.form.draft.discardFailed must not receive fallback English copy',
    );
    const singleInquiryMatch = singleContactHtml.match(
      /<section class="inquiry"[\s\S]*?<\/section>/,
    );
    assert.ok(singleInquiryMatch, 'single-locale custom-path contact page renders inquiry section');
    assert.match(
      singleInquiryMatch[0],
      /<noscript>\s*<div class="fallback">[\s\S]*?mailto:inquiries@alpine-pumps\.test[\s\S]*?<\/div>\s*<\/noscript>/,
    );
    assert.equal(
      singleInquiryMatch[0].match(/<\/form>[\s\S]*?mailto:/),
      null,
      'single-locale custom-path contact page must not render a static mailto fallback after </form>',
    );

    // 4. Legacy single-locale site without inquiry.form.draft (and with legacy submitHelper.submitting)
    //    builds cleanly and omits draft notice/discard controls instead of rendering blank or English fallback copy.
    const legacySingleMessages = structuredClone(singleMessages);
    delete legacySingleMessages.inquiry.form.draft;
    legacySingleMessages.inquiry.form.submitHelper.submitting = 'Envoi en cours…';
    writeFileSync(
      join(singleFixture, `src/content/${singleLocale}/messages.json`),
      JSON.stringify(legacySingleMessages, null, 2),
    );
    buildInFixture(singleFixture);
    const legacyContactHtml = readFileSync(
      contactHtmlPath(singleFixture, singleDefaultLocale, singlePathFor),
      'utf8',
    );
    const legacyInquiryMatch = legacyContactHtml.match(
      /<section class="inquiry"[\s\S]*?<\/section>/,
    );
    assert.ok(legacyInquiryMatch, 'legacy single-locale contact page renders inquiry section');
    assert.equal(
      legacyInquiryMatch[0].includes('data-draft-notice'),
      false,
      'must not render draft notice when inquiry.form.draft is absent',
    );
    assert.equal(
      legacyInquiryMatch[0].includes('data-draft-discard'),
      false,
      'must not render draft discard control when inquiry.form.draft is absent',
    );
    assert.equal(
      legacyInquiryMatch[0].includes('Draft restored'),
      false,
      'must not render fallback English draft copy when inquiry.form.draft is absent',
    );
  } finally {
    rmSync(singleFixture, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('sitemap.xml omits empty or invalid lastmod values and preserves valid W3C Datetime formats', async () => {
  const invalidCases = [
    { key: 'lastmod-blank', updatedAt: '   ' },
    { key: 'lastmod-absent', updatedAt: undefined },
    { key: 'lastmod-feb30', updatedAt: '2026-02-30' },
    { key: 'lastmod-feb29-nonleap', updatedAt: '2026-02-29' },
    { key: 'lastmod-feb29-century', updatedAt: '1900-02-29' },
    { key: 'lastmod-unsafe', updatedAt: 'not-a-date<&>' },
    { key: 'lastmod-no-tz', updatedAt: '2026-08-06T12:30:45' },
    { key: 'lastmod-bad-hour', updatedAt: '2026-08-06T24:00:00Z' },
    { key: 'lastmod-bad-offset', updatedAt: '2026-08-06T12:30:45+24:00' },
  ];
  const validCases = [
    { key: 'lastmod-year', updatedAt: '2026', expected: '2026' },
    { key: 'lastmod-month', updatedAt: '2026-08', expected: '2026-08' },
    { key: 'lastmod-leap', updatedAt: '2024-02-29', expected: '2024-02-29' },
    { key: 'lastmod-trimmed', updatedAt: '  2026-08-06  ', expected: '2026-08-06' },
    { key: 'lastmod-hm-z', updatedAt: '2026-08-06T12:30Z', expected: '2026-08-06T12:30Z' },
    { key: 'lastmod-hms-z', updatedAt: '2026-08-06T12:30:45Z', expected: '2026-08-06T12:30:45Z' },
    {
      key: 'lastmod-frac-offset',
      updatedAt: '2026-08-06T12:30:45.123+02:00',
      expected: '2026-08-06T12:30:45.123+02:00',
    },
  ];
  const extraCases = [...invalidCases, ...validCases];
  const siteUrl = 'https://supplier.co.uk';
  const { fixture, outDir } = createSitemapFixture({
    prefix: 'astro-sitemap-lastmod-',
    siteUrl,
  });
  try {
    writeFileSync(
      join(fixture, 'src/site-routes.ts'),
      frozenSiteRoutes({
        localeTableCode: `{
  en: { name: 'English', ogLocale: 'en_US' },
  es: { name: 'Español', ogLocale: 'es_ES' },
}`,
        extraPagesCode: extraCases
          .map(
            ({ key }) =>
              `{ key: '${key}', path: '/${key}', kind: 'content', nav: 'main', sitemap: true },`,
          )
          .join('\n  '),
      }),
    );
    writeFileSync(
      join(fixture, 'src/site-data.json'),
      JSON.stringify({
        ...launchIdentity,
        readiness: {
          ownerConfirmedIdentity: false,
          legalReviewed: { en: false, es: false },
        },
      }),
    );
    writeLaunchCopy(fixture);

    // Exact B42 reproduction: empty updatedAt on es/contact while en/contact stays valid.
    const writePageWithLastmod = (locale, key, updatedAt) => {
      const metadata = {
        title: `Page ${key}`,
        seo: { title: `Page ${key}`, description: `Description for ${key}` },
      };
      if (updatedAt !== undefined) metadata.updatedAt = updatedAt;
      const dir = join(fixture, `src/content/pages/${locale}`);
      mkdirSync(dir, { recursive: true });
      removePage(fixture, locale, key);
      const frontmatter = stringifyYaml(metadata, { defaultStringType: 'QUOTE_DOUBLE' }).trimEnd();
      writeFileSync(join(dir, `${key}.md`), `---\n${frontmatter}\n---\n\nContent for ${key}.\n`);
    };
    writePageWithLastmod('es', 'contact', '');
    for (const { key, updatedAt } of extraCases) {
      for (const locale of ['en', 'es']) {
        writePageWithLastmod(locale, key, updatedAt);
      }
    }

    const env = {
      ...process.env,
      PUBLIC_APP_ENV: 'experiment',
      PUBLIC_SITE_URL: siteUrl,
      ...testOfflineEnv,
    };
    buildSitemapFixture(fixture, { env, outDir });

    const sitemap = readFileSync(join(fixture, 'dist/client/sitemap.xml'), 'utf8');
    assert.ok(!sitemap.includes('<lastmod></lastmod>'), sitemap);
    assert.ok(!sitemap.includes('not-a-date'), sitemap);
    assert.ok(!sitemap.includes('<&>'), sitemap);

    const fixtureLocales = ['en', 'es'];
    const defaultLocale = fixtureLocales[0];
    const fixturePages = [
      { key: 'home', path: '/', sitemap: true },
      { key: 'contact', path: '/contact', sitemap: true },
      { key: 'privacy', path: '/privacy', sitemap: false },
      { key: 'terms', path: '/terms', sitemap: false },
      ...extraCases.map(({ key }) => ({ key, path: `/${key}`, sitemap: true })),
    ];
    const canonical = createFixtureCanonical({
      baseUrl: siteUrl,
      defaultLocale,
      pages: fixturePages,
    });
    const listed = fixturePages.filter((page) => page.sitemap);
    const entries = sitemap.match(/<url>.*?<\/url>/g) || [];
    assert.equal(entries.length, fixtureLocales.length * listed.length);

    const entryFor = (locale, key) => {
      const loc = `<loc>${canonical(locale, key)}</loc>`;
      const entry = entries.find((item) => item.includes(loc));
      assert.ok(entry, `missing sitemap entry for ${locale}/${key}`);
      for (const language of fixtureLocales) {
        assert.ok(
          entry.includes(`hreflang="${language}" href="${canonical(language, key)}"`),
          `${locale}/${key} alternate ${language}`,
        );
      }
      assert.ok(
        entry.includes(`hreflang="x-default" href="${canonical(defaultLocale, key)}"`),
        `${locale}/${key} alternate x-default`,
      );
      return entry;
    };

    // Home has no lastmod; en/contact keeps its valid lastmod; es/contact omits empty lastmod.
    for (const locale of fixtureLocales) {
      assert.ok(!entryFor(locale, 'home').includes('<lastmod>'), `${locale}/home omits lastmod`);
    }
    assert.ok(
      entryFor('en', 'contact').includes('<lastmod>2026-10-25</lastmod>'),
      'en/contact preserves valid lastmod',
    );
    assert.ok(
      !entryFor('es', 'contact').includes('<lastmod>'),
      `es/contact with empty updatedAt must omit <lastmod>: ${entryFor('es', 'contact')}`,
    );

    // Invalid updatedAt values omit <lastmod> completely across all locales.
    for (const { key } of invalidCases) {
      for (const locale of fixtureLocales) {
        const entry = entryFor(locale, key);
        assert.ok(!entry.includes('<lastmod>'), `${locale}/${key} must omit <lastmod>: ${entry}`);
      }
    }

    // Valid W3C Datetime formats are preserved (trimmed).
    for (const { key, expected } of validCases) {
      for (const locale of fixtureLocales) {
        const entry = entryFor(locale, key);
        assert.ok(
          entry.includes(`<lastmod>${expected}</lastmod>`),
          `${locale}/${key} must emit <lastmod>${expected}</lastmod>: ${entry}`,
        );
      }
    }

    // Verify strict XML structure of every <url> entry (no stray raw characters or malformed tags).
    assert.match(
      sitemap,
      /^<\?xml version="1\.0" encoding="UTF-8"\?><urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9" xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml">(?:<url><loc>[^<&>]+<\/loc>(?:<lastmod>[^<&>]+<\/lastmod>)?(?:<xhtml:link rel="alternate" hreflang="[^<&>"]+" href="[^<&>"]+"\/>)+<\/url>)+<\/urlset>$/,
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
