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
import ts from 'typescript';
import { assertValidMessages, assertValidSiteConfig } from '../src/site-schema.ts';
import { locales, navMenuIssues, pages as registeredPages } from '../src/site-routes.ts';
import { launchEnv, readinessIssues } from '../scripts/readiness.mjs';
import { startHarness } from './harness.mjs';
import { derivedRoot, minimalPng, writeDerivedSite } from './derived-site.mjs';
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
  const file = join(root, `src/content/pages/${locale}/${page}.${ext}`);
  mkdirSync(dirname(file), { recursive: true });
  const frontmatter = stringifyYaml({
    title,
    updatedAt: '2026-10-25',
    seo: { title: seoTitle, description: text },
  }).trimEnd();
  writeFileSync(file, `---\n${frontmatter}\n---\n\n${comment}${text}\n`);
};
// Writes independent launch-ready copy for every active locale and registered non-home page,
// plus the launch identity's own brand files and Worker name.
function writeLaunchCopy(root) {
  for (const path of Object.values(launchBrandAssets)) {
    const file = join(root, 'public', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, minimalPng);
  }
  // The site's own Worker name, whatever the checkout ships.
  const wrangler = join(root, 'wrangler.jsonc');
  if (existsSync(wrangler)) {
    writeFileSync(
      wrangler,
      readFileSync(wrangler, 'utf8').replace(/"name": "[^"]*"/, '"name": "configured-business"'),
    );
  } else {
    writeFileSync(wrangler, JSON.stringify({ name: 'configured-business' }, null, 2));
  }
  const nonHomePages = contentPages(root);
  const menuLabels = defaultMenuLabels(contentNavMenus(root));
  for (const locale of contentLocales(root)) {
    const localeDir = join(root, `src/content/${locale}`);
    mkdirSync(localeDir, { recursive: true });
    const file = join(localeDir, 'messages.json');
    writeFileSync(file, JSON.stringify(createLaunchMessages(menuLabels)));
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
          ...testOfflineEnv,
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
      [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build'],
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
      [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build'],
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
      writeFileSync(
        join(fixture, 'src/site-data.json'),
        JSON.stringify({ ...identity, contact: { ...identity.contact, email } }),
      );
      for (const locale of contentLocales(fixture)) {
        const file = join(fixture, `src/content/${locale}/messages.json`);
        const messages = JSON.parse(readFileSync(file, 'utf8'));
        messages.inquiry.form.unknown = frozenUnknown;
        messages.inquiry.form.unknownNoEmail = frozenUnknownNoEmail;
        writeFileSync(file, JSON.stringify(messages));
      }
      const env = {
        ...process.env,
        ...testOfflineEnv,
      };
      delete env.PUBLIC_APP_ENV;
      delete env.PUBLIC_SITE_URL;
      const result = spawnSync(
        process.execPath,
        [join(checkout, 'node_modules/astro/bin/astro.mjs'), 'build'],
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
  const checkoutHtml = readFileSync(resolve('dist/client/index.html'), 'utf8');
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
    for (const name of ['src', 'public', 'scripts', 'astro.config.mjs', 'wrangler.jsonc'])
      cpSync(resolve(name), join(fixture, name), { recursive: true });
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ type: 'module', private: true }));
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');
    mkdirSync(join(fixture, 'public/brand'), { recursive: true });
    writeFileSync(
      join(fixture, 'public/brand/logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40"><rect width="80" height="40" fill="#e11d48"/><rect x="80" width="80" height="40" fill="#0284c7"/></svg>\n',
    );
    const buildFixture = (siteData) => {
      writeFileSync(join(fixture, 'src/site-data.json'), JSON.stringify(siteData, null, 2));
      const build = spawnSync(
        process.execPath,
        [resolve('node_modules/astro/bin/astro.mjs'), 'build'],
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
    const { logo: _omitted, ...brandAssetsWithoutLogo } = identity.brandAssets;
    const noLogoHtml = buildFixture({ ...identity, brandAssets: brandAssetsWithoutLogo });
    assert.doesNotMatch(noLogoHtml, /<a class="brand"/);

    // 2. Fixed default (invertInDark omitted) ready logo omits data-invert-in-dark.
    const defaultLogoHtml = buildFixture(withLogo(baseLogo));
    const defaultBrand = defaultLogoHtml.match(/<a class="brand"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? '';
    assert.match(defaultBrand, /<img[^>]*src="\/brand\/logo\.svg"/);
    assert.doesNotMatch(defaultBrand, /data-invert-in-dark/);

    // 3. Fixed invertInDark: false ready logo emits data-invert-in-dark="false".
    const noInvertHtml = buildFixture(withLogo({ ...baseLogo, invertInDark: false }));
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
      [resolve('node_modules/astro/bin/astro.mjs'), 'build'],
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
    const excludedSrcPaths = new Set([
      resolve(sourceRoot, 'src/content'),
      resolve(sourceRoot, 'src/site-routes.ts'),
      resolve(sourceRoot, 'src/site-data.json'),
    ]);
    cpSync(resolve(sourceRoot, 'src'), join(fixture, 'src'), {
      recursive: true,
      filter: (source) => !excludedSrcPaths.has(source),
    });
    for (const name of ['scripts', 'astro.config.mjs', 'wrangler.jsonc'])
      cpSync(resolve(sourceRoot, name), join(fixture, name), { recursive: true });
    mkdirSync(join(fixture, 'public'), { recursive: true });
    writeFileSync(join(fixture, 'public/opengraph-image.png'), minimalPng);
    writeFileSync(
      join(fixture, 'public/icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>\n',
    );
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ type: 'module', private: true }));
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');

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
    const consumerExcludedSrcPaths = new Set([
      resolve('src/content'),
      resolve('src/site-routes.ts'),
      resolve('src/site-data.json'),
    ]);
    cpSync(resolve('src'), join(consumerCheckout, 'src'), {
      recursive: true,
      filter: (source) => !consumerExcludedSrcPaths.has(source),
    });
    for (const name of ['scripts', 'astro.config.mjs', 'wrangler.jsonc'])
      cpSync(resolve(name), join(consumerCheckout, name), { recursive: true });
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
      [resolve('node_modules/astro/bin/astro.mjs'), 'build'],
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
    for (const name of [
      'src',
      'public',
      'scripts',
      'astro.config.mjs',
      'wrangler.jsonc',
      'tsconfig.json',
    ])
      cpSync(resolve(name), join(fixture, name), { recursive: true });
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ type: 'module', private: true }));
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');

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
    const excludedSrcPaths = new Set([
      resolve('src/content'),
      resolve('src/site-routes.ts'),
      resolve('src/site-data.json'),
    ]);
    cpSync(resolve('src'), join(singleFixture, 'src'), {
      recursive: true,
      filter: (source) => !excludedSrcPaths.has(source),
    });
    for (const name of ['scripts', 'astro.config.mjs', 'wrangler.jsonc', 'tsconfig.json'])
      cpSync(resolve(name), join(singleFixture, name), { recursive: true });
    mkdirSync(join(singleFixture, 'public'), { recursive: true });
    writeFileSync(join(singleFixture, 'public/opengraph-image.png'), minimalPng);
    writeFileSync(
      join(singleFixture, 'public/icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>\n',
    );
    writeFileSync(
      join(singleFixture, 'package.json'),
      JSON.stringify({ type: 'module', private: true }),
    );
    symlinkSync(resolve('node_modules'), join(singleFixture, 'node_modules'), 'dir');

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
