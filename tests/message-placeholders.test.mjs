import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { locales } from '../src/site-routes.ts';
import { assertValidMessages } from '../src/site-schema.ts';

// Minimal runtime-consumed placeholder contract:
// 1. inquiry.form.messageCounter -> {count}, {max} (always rendered by InquiryForm.astro & inquiry-browser.ts)
// 2. accessibility.language -> {language} (rendered by SiteHeader.astro only when locales.length > 1)
// inquiry.form.privacyNotice is intentionally not required to include {privacy} or {terms}:
// InquiryForm.astro renders plain text when tokens are absent, src/site-schema.ts imposes no
// token rule, and tests/ui.spec.ts explicitly supports 0, 1, or 2 legal link tokens.
const ALWAYS_REQUIRED_PLACEHOLDERS = [
  { path: ['inquiry', 'form', 'messageCounter'], tokens: ['{count}', '{max}'] },
];
const MULTILINGUAL_REQUIRED_PLACEHOLDERS = [
  { path: ['accessibility', 'language'], tokens: ['{language}'] },
];

const readPath = (obj, path) =>
  path.reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), obj);

function assertRequiredMessagePlaceholders(locale, messages, { multilingual = false } = {}) {
  const rules = multilingual
    ? [...ALWAYS_REQUIRED_PLACEHOLDERS, ...MULTILINGUAL_REQUIRED_PLACEHOLDERS]
    : ALWAYS_REQUIRED_PLACEHOLDERS;
  const issues = [];
  for (const { path, tokens } of rules) {
    const keyPath = path.join('.');
    const value = readPath(messages, path);
    if (typeof value !== 'string') {
      issues.push(
        `${locale}: ${keyPath} must be a string containing required placeholder(s): ${tokens.join(', ')}`,
      );
      continue;
    }
    const missing = tokens.filter((token) => !value.includes(token));
    if (missing.length > 0) {
      issues.push(
        `${locale}: ${keyPath} is missing required placeholder(s): ${missing.join(', ')}`,
      );
    }
  }
  if (issues.length > 0) {
    assert.fail(issues.join('\n'));
  }
}

function assertSiteMessagePlaceholders(siteLocales, getMessages) {
  assert.ok(siteLocales.length > 0, 'site-routes.ts must configure at least one locale');
  const multilingual = siteLocales.length > 1;
  for (const locale of siteLocales) {
    assertRequiredMessagePlaceholders(locale, getMessages(locale), { multilingual });
  }
}

const loadLocaleMessages = (locale) =>
  JSON.parse(
    readFileSync(new URL(`../src/content/${locale}/messages.json`, import.meta.url), 'utf8'),
  );

test('all configured locales in src/content preserve required runtime message placeholders', () => {
  assertSiteMessagePlaceholders(locales, loadLocaleMessages);
});

test('derived site messages omitting optional keys and using reordered or repeated tokens pass', () => {
  const locale = locales[0];
  const derived = structuredClone(loadLocaleMessages(locale));
  delete derived.navigation.siteDescription;
  delete derived.navigation.menus;
  delete derived.inquiry.form.draft;
  derived.accessibility.language = '{language} ({language})';
  derived.inquiry.form.messageCounter = '{max} max, {count} used ({count})';
  derived.inquiry.form.privacyNotice = '{terms} & {privacy}';

  assert.doesNotThrow(() => assertValidMessages(locale, derived));
  assert.doesNotThrow(() =>
    assertRequiredMessagePlaceholders(locale, derived, { multilingual: true }),
  );
  assert.doesNotThrow(() =>
    assertRequiredMessagePlaceholders(locale, derived, { multilingual: false }),
  );
});

test('multilingual sites enforce {language} and all sites enforce {count} and {max} with clear errors', () => {
  const base = {
    accessibility: {
      language: 'Idiomas: {language}',
    },
    inquiry: {
      form: {
        messageCounter: '{count} / {max}',
        privacyNotice: 'Al enviar este formulario, aceptas nuestra política.',
      },
    },
  };

  // Single-locale sites do not render a language switcher, so {language} is not required.
  const singleLocaleWithoutLanguageToken = structuredClone(base);
  singleLocaleWithoutLanguageToken.accessibility.language = 'Idioma';
  assert.doesNotThrow(() =>
    assertRequiredMessagePlaceholders('es', singleLocaleWithoutLanguageToken, {
      multilingual: false,
    }),
  );

  const cases = [
    {
      name: 'missing both {count} and {max} ("0 / 0")',
      locale: 'es',
      multilingual: false,
      mutate: (m) => {
        m.inquiry.form.messageCounter = '0 / 0';
      },
      expected: [/es/, /inquiry\.form\.messageCounter/, /\{count\}/, /\{max\}/],
    },
    {
      name: 'missing {count} only',
      locale: 'es',
      multilingual: false,
      mutate: (m) => {
        m.inquiry.form.messageCounter = '0 / {max}';
      },
      expected: [/es/, /inquiry\.form\.messageCounter/, /\{count\}/],
      notExpected: [/\{max\}/],
    },
    {
      name: 'missing {max} only',
      locale: 'es',
      multilingual: false,
      mutate: (m) => {
        m.inquiry.form.messageCounter = '{count} / 2000';
      },
      expected: [/es/, /inquiry\.form\.messageCounter/, /\{max\}/],
      notExpected: [/\{count\}/],
    },
    {
      name: 'missing {language} on multilingual site',
      locale: 'es',
      multilingual: true,
      mutate: (m) => {
        m.accessibility.language = 'Idioma';
      },
      expected: [/es/, /accessibility\.language/, /\{language\}/],
    },
  ];

  for (const { name, locale, multilingual, mutate, expected, notExpected = [] } of cases) {
    const mutated = structuredClone(base);
    mutate(mutated);
    assert.throws(
      () => assertRequiredMessagePlaceholders(locale, mutated, { multilingual }),
      (error) => {
        assert.ok(error instanceof Error, name);
        for (const pattern of expected) {
          assert.match(error.message, pattern, `${name}: expected ${pattern}`);
        }
        for (const pattern of notExpected) {
          assert.doesNotMatch(error.message, pattern, `${name}: did not expect ${pattern}`);
        }
        return true;
      },
      name,
    );
  }
});
