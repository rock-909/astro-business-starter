import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { locales } from '../src/site-routes.ts';
import { assertValidMessages } from '../src/site-schema.ts';

// Minimal runtime-consumed placeholder contract:
// 1. accessibility.language -> {language} (SiteHeader.astro)
// 2. inquiry.form.messageCounter -> {count}, {max} (InquiryForm.astro & inquiry-browser.ts)
// 3. inquiry.form.privacyNotice -> {privacy}, {terms} (InquiryForm.astro)
const REQUIRED_MESSAGE_PLACEHOLDERS = [
  { path: ['accessibility', 'language'], tokens: ['{language}'] },
  { path: ['inquiry', 'form', 'messageCounter'], tokens: ['{count}', '{max}'] },
  { path: ['inquiry', 'form', 'privacyNotice'], tokens: ['{privacy}', '{terms}'] },
];

const readPath = (obj, path) =>
  path.reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), obj);

function assertRequiredMessagePlaceholders(locale, messages) {
  const issues = [];
  for (const { path, tokens } of REQUIRED_MESSAGE_PLACEHOLDERS) {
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

const loadLocaleMessages = (locale) =>
  JSON.parse(
    readFileSync(new URL(`../src/content/${locale}/messages.json`, import.meta.url), 'utf8'),
  );

test('all configured locales in src/content preserve required runtime message placeholders', () => {
  assert.ok(locales.length > 0, 'site-routes.ts must configure at least one locale');
  for (const locale of locales) {
    assertRequiredMessagePlaceholders(locale, loadLocaleMessages(locale));
  }
});

test('single non-English locale passes with valid localized copy containing required placeholders', () => {
  const spanishOnly = {
    accessibility: {
      language: 'Idioma actual: {language}',
    },
    inquiry: {
      form: {
        messageCounter: '{count} de {max} caracteres',
        privacyNotice: 'Al enviar aceptas la {privacy} y los {terms}.',
      },
    },
  };
  const japaneseOnly = {
    accessibility: {
      language: '言語切り替え: {language}',
    },
    inquiry: {
      form: {
        messageCounter: '入力文字数 {count} / 最大 {max}',
        privacyNotice: '{privacy}および{terms}に同意の上送信してください。',
      },
    },
  };

  assert.doesNotThrow(() => assertRequiredMessagePlaceholders('es', spanishOnly));
  assert.doesNotThrow(() => assertRequiredMessagePlaceholders('ja', japaneseOnly));
});

test('derived site messages omitting optional keys pass both schema and placeholder checks', () => {
  const locale = locales[0];
  const derived = structuredClone(loadLocaleMessages(locale));
  delete derived.navigation.siteDescription;
  delete derived.navigation.menus;
  delete derived.inquiry.form.draft;

  assert.doesNotThrow(() => assertValidMessages(locale, derived));
  assert.doesNotThrow(() => assertRequiredMessagePlaceholders(locale, derived));
});

test('repeated or reordered valid placeholders pass the placeholder contract', () => {
  const reorderedAndRepeated = {
    accessibility: {
      language: '{language} ({language})',
    },
    inquiry: {
      form: {
        messageCounter: '{max} max, {count} used ({count})',
        privacyNotice: '{terms} & {privacy}',
      },
    },
  };

  assert.doesNotThrow(() => assertRequiredMessagePlaceholders('es', reorderedAndRepeated));
});

test('missing required placeholders fail with locale, key path, and missing token(s)', () => {
  const base = {
    accessibility: {
      language: 'Idiomas: {language}',
    },
    inquiry: {
      form: {
        messageCounter: '{count} / {max}',
        privacyNotice: 'Al enviar este formulario, aceptas nuestra {privacy} y las {terms}.',
      },
    },
  };

  const cases = [
    {
      name: 'missing both {count} and {max} ("0 / 0")',
      locale: 'es',
      mutate: (m) => {
        m.inquiry.form.messageCounter = '0 / 0';
      },
      expected: [/es/, /inquiry\.form\.messageCounter/, /\{count\}/, /\{max\}/],
    },
    {
      name: 'missing {count} only',
      locale: 'es',
      mutate: (m) => {
        m.inquiry.form.messageCounter = '0 / {max}';
      },
      expected: [/es/, /inquiry\.form\.messageCounter/, /\{count\}/],
      notExpected: [/\{max\}/],
    },
    {
      name: 'missing {max} only',
      locale: 'es',
      mutate: (m) => {
        m.inquiry.form.messageCounter = '{count} / 2000';
      },
      expected: [/es/, /inquiry\.form\.messageCounter/, /\{max\}/],
      notExpected: [/\{count\}/],
    },
    {
      name: 'missing {privacy}',
      locale: 'en',
      mutate: (m) => {
        m.inquiry.form.privacyNotice = 'By submitting, you agree to our {terms}.';
      },
      expected: [/en/, /inquiry\.form\.privacyNotice/, /\{privacy\}/],
      notExpected: [/\{terms\}/],
    },
    {
      name: 'missing {terms}',
      locale: 'en',
      mutate: (m) => {
        m.inquiry.form.privacyNotice = 'By submitting, you agree to our {privacy}.';
      },
      expected: [/en/, /inquiry\.form\.privacyNotice/, /\{terms\}/],
      notExpected: [/\{privacy\}/],
    },
    {
      name: 'missing {language}',
      locale: 'fr',
      mutate: (m) => {
        m.accessibility.language = 'Langues';
      },
      expected: [/fr/, /accessibility\.language/, /\{language\}/],
    },
  ];

  for (const { name, locale, mutate, expected, notExpected = [] } of cases) {
    const mutated = structuredClone(base);
    mutate(mutated);
    assert.throws(
      () => assertRequiredMessagePlaceholders(locale, mutated),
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
