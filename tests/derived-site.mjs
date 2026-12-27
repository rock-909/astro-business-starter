// A derived site as owners usually configure one: contact methods, a logo, social
// links, company facts and rewritten copy. It also makes the two structural changes an
// owner makes in src/site-routes.ts: it drops Spanish (English only), adds a generic
// About page and configures a header submenu, so a single-language site with an extra page
// and grouped navigation must build and pass. Tests run against its build as well as the
// template's, so neither the layouts only derived sites render nor template wording can
// hide from CI. Sentinel domains only; nothing here is contacted.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { stringify as stringifyYaml } from 'yaml';
import ts from 'typescript';

export const derivedRoot = 'dist/derived-site';

const createIdentity = (keptLocales) => ({
  name: 'Northwind Valves',
  description: 'Industrial valve supplier for water utilities',
  contact: {
    email: 'sales@northwind.example.com',
    phone: '+44 20 7946 0000',
    whatsapp: '+44 7700 900123',
  },
  social: {
    linkedin: 'https://www.linkedin.com/company/northwind-valves-example',
    twitter: 'https://x.com/northwind_valves_example',
  },
  company: {
    name: 'Northwind Valves Ltd',
    established: 2004,
    location: { city: 'Leeds', country: 'GB' },
  },
  brandAssets: {
    ogImage: '/brand/share.png',
    favicon: '/brand/favicon.svg',
    logo: { status: 'ready', horizontal: '/brand/logo.svg', width: 160, height: 40 },
  },
  readiness: {
    ownerConfirmedIdentity: false,
    legalReviewed: Object.fromEntries(keptLocales.map((locale) => [locale, false])),
  },
  seo: {
    titleTemplate: '%s | Northwind Valves',
    defaultTitle: 'Northwind Valves',
    defaultDescription: 'Gate, ball and check valves for water utilities.',
  },
});
const logo =
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="160" height="40" rx="6" fill="#123"/><text x="12" y="26" fill="#fff" font-family="sans-serif" font-size="16">Northwind</text></svg>\n';
const favicon =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#123"/></svg>\n';
// A minimal valid PNG (1x1, opaque) generated here so no template image is reused.
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0);
header.writeUInt32BE(1, 4);
header.set([8, 2, 0, 0, 0], 8);
export const minimalPng = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(Buffer.from([0, 0x11, 0x22, 0x33]))),
  chunk('IEND', Buffer.alloc(0)),
]);
// The template's own brand files, left out so the fixture cannot pass on them.
const templateBrandFiles = ['opengraph-image.png', 'opengraph-image.svg', 'icon.svg'];
const aboutPage = {
  metadata: {
    title: 'About Northwind Valves',
    description: 'A family workshop making valves for water networks.',
    updatedAt: '2026-10-01',
    seo: {
      title: 'About us',
      description: 'Who makes Northwind valves and where they ship from.',
    },
    faq: [
      {
        question: 'How long does an order take?',
        answer: 'Stock sizes ship in five working days.\nMade-to-order valves take six weeks.',
      },
      {
        question: 'Are the valves certified for drinking water?',
        answer: 'Yes, every valve carries WRAS approval.',
      },
    ],
  },
  content:
    '## Our workshop\n\nNorthwind Valves has machined valves in Leeds since 2004.\n\n## Where we ship\n\nWater utilities across the UK. [Ask for a quote](/contact).',
};
// Unwraps `as const`, `satisfies ...`, and parenthesised initialisers in site-routes.ts.
const unwrapExpression = (node) => {
  let current = node;
  while (
    current &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current))
  )
    current = current.expression;
  return current;
};
const findExportedInitializer = (sourceFile, name) => {
  for (const statement of sourceFile.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        const initializer = unwrapExpression(declaration.initializer);
        if (initializer) return initializer;
      }
    }
  }
  throw new Error(`Derived fixture cannot find exported ${name} in site-routes`);
};
const propertyNameText = (name) =>
  ts.isIdentifier(name) ||
  ts.isStringLiteral(name) ||
  ts.isNumericLiteral(name) ||
  ts.isNoSubstitutionTemplateLiteral(name)
    ? name.text
    : null;
const objectStringProperty = (objectLiteral, keyName) => {
  for (const prop of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(prop) || propertyNameText(prop.name) !== keyName) continue;
    const value = unwrapExpression(prop.initializer);
    if (value && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)))
      return value.text;
  }
  return null;
};
const appendArrayElement = (sourceFile, arrayLiteral, itemText) => {
  if (arrayLiteral.elements.length === 0)
    return {
      start: arrayLiteral.getStart(sourceFile),
      end: arrayLiteral.getEnd(),
      text: `[${itemText}]`,
    };
  if (arrayLiteral.elements.hasTrailingComma) {
    const closeBracket = arrayLiteral.getEnd() - 1;
    return { start: closeBracket, end: closeBracket, text: `\n  ${itemText},\n` };
  }
  const lastEnd = arrayLiteral.elements[arrayLiteral.elements.length - 1].getEnd();
  return { start: lastEnd, end: lastEnd, text: `, ${itemText}` };
};
const removeObjectProperty = (text, prop) => {
  const comma = text.slice(prop.getEnd()).match(/^\s*,/);
  return {
    start: prop.getFullStart(),
    end: prop.getEnd() + (comma ? comma[0].length : 0),
    text: '',
  };
};
const applyEdits = (text, edits) =>
  [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end),
      text,
    );
/**
 * Replaces the array literal initialiser of an exported binding in a TypeScript file
 * without depending on its type annotation or `as const` / `satisfies` syntax.
 * @param {string} filePath
 * @param {string} text
 * @param {string} name
 * @param {string} replacement
 * @returns {string}
 */
export const replaceExportedArrayInitializer = (filePath, text, name, replacement) => {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const initializer = findExportedInitializer(sourceFile, name);
  if (!ts.isArrayLiteralExpression(initializer))
    throw new Error(`Derived fixture expects ${name} in site-routes to be an array literal`);
  return applyEdits(text, [
    { start: initializer.getStart(sourceFile), end: initializer.getEnd(), text: replacement },
  ]);
};
/**
 * Appends an element to the array literal initialiser of an exported binding in a
 * TypeScript file using the TypeScript AST so comments and formatting cannot break insertion.
 * @param {string} filePath
 * @param {string} text
 * @param {string} name
 * @param {string} itemText
 * @returns {string}
 */
export const appendExportedArrayElement = (filePath, text, name, itemText) => {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const initializer = findExportedInitializer(sourceFile, name);
  if (!ts.isArrayLiteralExpression(initializer))
    throw new Error(`Derived fixture expects ${name} in site-routes to be an array literal`);
  return applyEdits(text, [appendArrayElement(sourceFile, initializer, itemText)]);
};
/**
 * Replaces the object literal initialiser of an exported binding in a TypeScript file
 * without depending on its type annotation or `as const` / `satisfies` syntax.
 * @param {string} filePath
 * @param {string} text
 * @param {string} name
 * @param {string} replacement
 * @returns {string}
 */
export const replaceExportedObjectInitializer = (filePath, text, name, replacement) => {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const initializer = findExportedInitializer(sourceFile, name);
  if (!ts.isObjectLiteralExpression(initializer))
    throw new Error(`Derived fixture expects ${name} in site-routes to be an object literal`);
  return applyEdits(text, [
    { start: initializer.getStart(sourceFile), end: initializer.getEnd(), text: replacement },
  ]);
};
/**
 * When a derived copy drops a locale that `src/site.ts` imports for `Messages` (for example,
 * an `es, en` bilingual site keeping the default `en` type import), point the copy at a kept locale.
 * @param {string} filePath
 * @param {string} removedLocale
 * @param {string} fallbackLocale
 * @returns {void}
 */
export const rewriteRemovedLocaleImports = (filePath, removedLocale, fallbackLocale) => {
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const removedSpecifier = `./content/${removedLocale}/messages.json`;
  const replacementSpecifier = `./content/${fallbackLocale}/messages.json`;
  const edits = [];
  for (const statement of sourceFile.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === removedSpecifier
    ) {
      const start = statement.moduleSpecifier.getStart(sourceFile);
      const end = statement.moduleSpecifier.getEnd();
      const quote = text[start] === '"' ? '"' : "'";
      edits.push({ start, end, text: `${quote}${replacementSpecifier}${quote}` });
    }
  }
  if (edits.length > 0) writeFileSync(filePath, applyEdits(text, edits));
};
const normalizePagePath = (path) => (path.length > 1 ? path.replace(/\/+$/, '') : path);
const pickMenuKey = (existingKeys, preferred) => {
  if (!existingKeys.has(preferred)) return preferred;
  const base = `fixture-${preferred}`;
  if (!existingKeys.has(base)) return base;
  let suffix = 2;
  while (existingKeys.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
};
const pickFixturePage = (existingPages, keptLocales, repo) => {
  const existingKeys = new Set(existingPages.map((page) => page.key).filter(Boolean));
  const existingPaths = new Set(
    existingPages
      .map((page) => (page.path !== null ? normalizePagePath(page.path) : null))
      .filter(Boolean),
  );
  const existingContentStems = new Set();
  for (const locale of keptLocales) {
    for (const dir of [
      resolve(repo, 'src/content/pages', locale),
      resolve(repo, 'src/content', locale),
    ]) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        const dot = entry.indexOf('.');
        existingContentStems.add(dot === -1 ? entry : entry.slice(0, dot));
        existingContentStems.add(parse(entry).name);
      }
    }
  }
  const isFree = (slug) =>
    !existingKeys.has(slug) && !existingPaths.has(`/${slug}`) && !existingContentStems.has(slug);
  if (isFree('about')) return { key: 'about', path: '/about' };
  const fallback = 'fixture-guide';
  if (isFree(fallback)) return { key: fallback, path: `/${fallback}` };
  let suffix = 2;
  while (!isFree(`${fallback}-${suffix}`)) suffix += 1;
  return { key: `${fallback}-${suffix}`, path: `/${fallback}-${suffix}` };
};
// One header submenu with two groups: registered pages and an external catalogue link.
export const derivedMenu = {
  key: 'resources',
  groups: [
    {
      key: 'company',
      links: [
        { page: 'about' },
        { key: 'catalogue', href: 'https://catalogue.northwind.example.com/', external: true },
      ],
    },
    { key: 'legal', links: [{ page: 'terms' }] },
  ],
};
const menuLabels = {
  label: 'Resources',
  groups: { company: 'Company', legal: 'Legal' },
  links: { catalogue: 'Valve catalogue' },
};
const copy = {
  en: {
    messages: {
      'home.metadata.title': 'Northwind Valves — valves for water networks',
      'home.title': 'Valves for water networks',
      'home.description': 'Gate, ball and check valves, shipped from Leeds.',
      'inquiry.form.statusPrefix.success': 'Sent:',
      'inquiry.form.statusPrefix.error': 'Problem:',
      'navigation.contactSales': 'Request a quote',
      'inquiry.form.fullName': 'Your name',
      'inquiry.form.submit': 'Send request',
      'cookie.rejectAll': 'Decline optional cookies',
    },
    pages: { contact: 'Talk to our sales team', privacy: 'Privacy notice', terms: 'Terms of sale' },
  },
};

const setPath = (object, path, value) => {
  const keys = path.split('.');
  const parent = keys.slice(0, -1).reduce((node, key) => node[key], object);
  if (!(keys.at(-1) in parent)) throw new Error(`Derived fixture names a missing key: ${path}`);
  parent[keys.at(-1)] = value;
};

const markdownPage = (metadata, content) =>
  `---\n${stringifyYaml(metadata).trimEnd()}\n---\n\n${content}\n`;

// Recreates the fixture source tree from the current checkout; its build lands in
// `${derivedRoot}/dist`.
export function writeDerivedSite(repo = '.') {
  const sourceRoutes = resolve(repo, 'src/site-routes.ts');
  const registry = readFileSync(sourceRoutes, 'utf8');
  const sourceFile = ts.createSourceFile(
    sourceRoutes,
    registry,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const localeTableNode = findExportedInitializer(sourceFile, 'localeTable');
  if (!ts.isObjectLiteralExpression(localeTableNode))
    throw new Error('Derived fixture expects localeTable in site-routes to be an object literal');
  const localeEntries = localeTableNode.properties
    .filter(ts.isPropertyAssignment)
    .map((node) => ({ key: propertyNameText(node.name), node }))
    .filter((entry) => entry.key !== null);
  if (localeEntries.length === 0)
    throw new Error('Derived fixture expects at least one locale in site-routes localeTable');
  const pagesNode = findExportedInitializer(sourceFile, 'pages');
  if (!ts.isArrayLiteralExpression(pagesNode))
    throw new Error('Derived fixture expects pages in site-routes to be an array literal');
  const navMenusNode = findExportedInitializer(sourceFile, 'navMenus');
  if (!ts.isArrayLiteralExpression(navMenusNode))
    throw new Error('Derived fixture expects navMenus in site-routes to be an array literal');

  // Drop the last non-default locale when multiple languages are configured; keep the sole
  // language untouched on single-language derived sites.
  const removedEntry = localeEntries.length > 1 ? localeEntries.at(-1) : null;
  const removedLocale = removedEntry?.key ?? null;
  const keptLocales = (removedEntry ? localeEntries.slice(0, -1) : localeEntries).map(
    ({ key }) => key,
  );
  const existingPages = pagesNode.elements
    .filter(ts.isObjectLiteralExpression)
    .map((element) => ({
      key: objectStringProperty(element, 'key'),
      path: objectStringProperty(element, 'path'),
    }))
    .filter((entry) => entry.key !== null || entry.path !== null);
  const existingAboutPage =
    existingPages.find((page) => page.key === 'about') ??
    existingPages.find((page) => page.path !== null && normalizePagePath(page.path) === '/about');
  // Choose one collision-free synthetic page across registered keys, normalized paths, and
  // existing content files (including unregistered drafts) in every kept locale.
  const fixturePage = pickFixturePage(existingPages, keptLocales, repo);
  const menuAboutKey = existingAboutPage?.key ?? fixturePage.key;
  const existingMenuKeys = new Set(
    navMenusNode.elements
      .filter(ts.isObjectLiteralExpression)
      .map((element) => objectStringProperty(element, 'key'))
      .filter((key) => key !== null),
  );
  const fixtureMenu = {
    ...derivedMenu,
    key: pickMenuKey(existingMenuKeys, derivedMenu.key),
    groups: derivedMenu.groups.map((group) => ({
      ...group,
      links: group.links.map((link) =>
        'page' in link && link.page === 'about' ? { ...link, page: menuAboutKey } : link,
      ),
    })),
  };

  const edits = [];
  if (removedEntry) edits.push(removeObjectProperty(registry, removedEntry.node));
  const fixtureNav = existingAboutPage ? '' : " nav: 'main',";
  edits.push(
    appendArrayElement(
      sourceFile,
      pagesNode,
      `{ key: '${fixturePage.key}', path: '${fixturePage.path}', kind: 'content',${fixtureNav} sitemap: true }`,
    ),
  );
  edits.push(appendArrayElement(sourceFile, navMenusNode, JSON.stringify(fixtureMenu)));

  const root = resolve(repo, derivedRoot);
  rmSync(root, { recursive: true, force: true });
  const removedContentDir = removedLocale ? resolve(repo, 'src/content', removedLocale) : null;
  const removedPagesDir = removedLocale ? resolve(repo, 'src/content/pages', removedLocale) : null;
  const removedArticlesDir = removedLocale
    ? resolve(repo, 'src/content/articles', removedLocale)
    : null;
  for (const name of [
    'src',
    'public',
    'scripts',
    'astro.config.mjs',
    'wrangler.jsonc',
    'tsconfig.json',
  ])
    cpSync(resolve(repo, name), join(root, name), {
      recursive: true,
      filter: (source) =>
        source !== removedContentDir &&
        source !== removedPagesDir &&
        source !== removedArticlesDir &&
        (name !== 'public' ||
          !templateBrandFiles.some((file) => source === resolve(repo, 'public', file))),
    });
  writeFileSync(join(root, 'src/site-routes.ts'), applyEdits(registry, edits));
  if (removedLocale)
    rewriteRemovedLocaleImports(join(root, 'src/site.ts'), removedLocale, keptLocales[0]);
  for (const locale of keptLocales) {
    const file = join(root, `src/content/pages/${locale}/${fixturePage.key}.md`);
    const mdxFile = join(root, `src/content/pages/${locale}/${fixturePage.key}.mdx`);
    if (!existsSync(file) && !existsSync(mdxFile)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, markdownPage(aboutPage.metadata, aboutPage.content));
    }
  }
  const identity = createIdentity(keptLocales);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', private: true }));
  symlinkSync(resolve(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
  writeFileSync(join(root, 'src/site-data.json'), JSON.stringify(identity, null, 2));
  for (const [path, bytes] of [
    [identity.brandAssets.logo.horizontal, logo],
    [identity.brandAssets.favicon, favicon],
    [identity.brandAssets.ogImage, minimalPng],
  ]) {
    const file = join(root, 'public', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  for (const locale of keptLocales) {
    const file = join(root, `src/content/${locale}/messages.json`);
    const messages = JSON.parse(readFileSync(file, 'utf8'));
    if (locale in copy) {
      for (const [path, value] of Object.entries(copy[locale].messages))
        setPath(messages, path, value);
    }
    const existingMenus =
      messages.navigation.menus && typeof messages.navigation.menus === 'object'
        ? messages.navigation.menus
        : {};
    messages.navigation.menus = { ...existingMenus, [fixtureMenu.key]: menuLabels };
    writeFileSync(file, JSON.stringify(messages, null, 2));
    if (locale in copy) {
      for (const [page, title] of Object.entries(copy[locale].pages)) {
        for (const ext of ['md', 'mdx']) {
          rmSync(join(root, `src/content/pages/${locale}/${page}.${ext}`), { force: true });
        }
        const pageFile = join(root, `src/content/pages/${locale}/${page}.md`);
        mkdirSync(dirname(pageFile), { recursive: true });
        writeFileSync(
          pageFile,
          markdownPage(
            {
              title,
              description: `${identity.name} ${page} page.`,
              updatedAt: '2026-10-01',
              seo: { title, description: `${title} — ${identity.name}` },
            },
            `## ${title}\n\n${identity.name} owner-written ${page} copy.`,
          ),
        );
      }
    }
  }
  // Publish a frozen derived-site article with a custom slug while template drafts stay unpublished.
  for (const locale of keptLocales) {
    const fixtureDir = resolve(repo, 'tests/fixtures/articles', locale);
    if (existsSync(fixtureDir)) {
      const targetDir = join(root, 'src/content/articles', locale);
      mkdirSync(targetDir, { recursive: true });
      cpSync(fixtureDir, targetDir, { recursive: true });
    }
  }
  return root;
}
