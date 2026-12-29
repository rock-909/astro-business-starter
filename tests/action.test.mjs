import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'devalue';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import {
  startHarness,
  action,
  validInput,
  deliveries,
  fixtureEnv,
  logsMatching,
  defaultState,
} from './harness.mjs';
import { derivedRoot, minimalPng, templateRoot } from './derived-site.mjs';
import { loadSite, publishedArticles, testOfflineEnv } from './site-config.mjs';
import {
  buildSitemapFixture,
  createFixtureCanonical,
  createSitemapFixture,
} from './sitemap-fixture.mjs';
import { readinessIssues } from '../scripts/readiness.mjs';
import { isTurnstileTestSecret } from '../src/lib/turnstile-keys.ts';
import {
  ipv4ToInteger,
  ipv6ToBigInt,
  ipv6NetworkPrefix64,
  ipv4MappedEmbeddedAddress,
} from '../src/lib/ip-range.ts';
import { securityHeaders } from '../src/security-headers.ts';
import { isValidBuyerEmail } from '../src/lib/inquiry-limits.ts';
import { locales as siteLocales, localizedPath } from '../src/site-routes.ts';

function invalidLocale(activeLocales) {
  let candidate = 'zz-invalid';
  while (activeLocales.includes(candidate)) candidate += '-x';
  return candidate;
}

async function data(response) {
  const text = await response.text();
  return response.ok ? parse(text) : JSON.parse(text);
}

test('actual built Astro Action in pinned workerd: security and delivery contract', async (suite) => {
  const h = await startHarness();
  const reset = () => Object.assign(h.state, defaultState());
  try {
    await suite.test(
      'normalized shared payload, explicit IDs, exact Airtable fields, no security/unknown leakage',
      async () => {
        reset();
        const { locales, localeTable } = await loadSite(templateRoot);
        const locale = locales.at(-1);
        const response = await action(h, {
          ...validInput,
          fullName: '  =Alex\tBuyer\u202e  ',
          email: 'Alex+Quote@EXAMPLE.COM',
          message: '  =SUM(A1)\r\n width < 900mm & "quoted"\n\n\nlast ',
          locale,
          utmSource: 'supplier',
          landingPage: '/contact',
          capturedAt: '2026-10-24T00:00:00.000Z',
          gclid: 'Click_123',
          unknown: 'do-not-deliver',
          website: '',
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const result = await data(response);
        assert.equal(result.success, true);
        assert.match(result.referenceId, /^INQ-/);
        assert.equal(h.state.calls.length, 4);
        const email = JSON.parse(deliveries(h.state)[0].body),
          airtable = JSON.parse(deliveries(h.state)[1].body).records[0].fields;
        assert.equal(email.reply_to, 'alex+quote@example.com');
        assert.equal(airtable.Email, email.reply_to);
        assert.equal(airtable['Reference ID'], result.referenceId);
        assert.match(email.subject, new RegExp(result.referenceId));
        assert.equal(airtable['First Name'], "'=Alex");
        assert.equal(airtable['Last Name'], 'Buyer');
        assert.equal(airtable.Requirements, '\'=SUM(A1)\nwidth < 900mm & "quoted"\n\nlast');
        assert.match(email.html, /width &lt; 900mm &amp; &quot;quoted&quot;/);
        assert.ok(email.text.includes(`Language: ${localeTable[locale].name}`), email.text);
        assert.match(email.text, /gclid: Click_123/);
        assert.equal(airtable.Source, 'Website Inquiry');
        assert.equal(airtable.Status, 'New');
        assert.equal(airtable['UTM Source'], 'supplier');
        assert.deepEqual(
          Object.keys(airtable).sort(),
          [
            'Captured At',
            'Email',
            'First Name',
            'Landing Page',
            'Last Name',
            'Message',
            'Reference ID',
            'Requirements',
            'Source',
            'Status',
            'Submitted At',
            'UTM Source',
          ].sort(),
        );
        for (const call of deliveries(h.state))
          assert.doesNotMatch(
            call.body,
            /fixture-token|do-not-deliver|turnstileToken|website|partialSuccess/,
          );
      },
    );

    await suite.test(
      'real canonical schema rejects buyer/locale/attribution errors without verification or delivery',
      async () => {
        for (const patch of [
          { fullName: '' },
          { fullName: 'x'.repeat(101) },
          { email: 'bad' },
          { email: '+buyer@example.test' },
          { email: '-buyer@example.test' },
          { email: '=buyer@example.test' },
          { email: 'buyer@localhost' },
          { email: 'x'.repeat(250) + '@example.com' },
          { message: 'x'.repeat(2001) },
          { message: 123 },
          { locale: invalidLocale(siteLocales) },
          { gclid: 'has spaces' },
          { utmSource: 'x'.repeat(257) },
        ]) {
          reset();
          const response = await action(h, { ...validInput, ...patch });
          assert.equal(response.status, 400);
          const error = await data(response);
          const detail = JSON.parse(error.message);
          assert.equal(detail.code, 'INQUIRY_VALIDATION_FAILED');
          assert.deepEqual(detail.fields, Object.keys(patch));
          assert.equal(h.state.calls.length, 1);
          assert.equal(deliveries(h.state).length, 0);
        }
      },
    );

    await suite.test(
      'unsafe attribution discarded rather than rejecting a valid lead; optional message allowed',
      async () => {
        reset();
        const response = await action(h, {
          ...validInput,
          message: undefined,
          utmSource: '<script>',
          utmCampaign: 123,
          unknown: true,
        });
        assert.equal(response.status, 200);
        const fields = JSON.parse(deliveries(h.state)[1].body).records[0].fields;
        assert.equal(fields.Requirements, undefined);
        assert.equal(fields['UTM Source'], undefined);
        assert.equal(fields['UTM Campaign'], undefined);
        assert.equal(fields.Message, 'General inquiry');
      },
    );

    await suite.test(
      'origin, media type, malformed and non-object JSON rejected before rate storage',
      async () => {
        const cases = [
          {
            payload: validInput,
            headers: { origin: 'https://attacker.invalid' },
            status: 403,
          },
          { payload: validInput, headers: { origin: 'null' }, status: 403 },
          {
            payload: validInput,
            headers: { origin: 'http://localhost/path' },
            status: 403,
          },
          {
            payload: validInput,
            headers: { 'content-type': 'text/plain' },
            status: 415,
          },
          {
            payload: validInput,
            headers: { 'content-type': 'application/jsonx' },
            status: 415,
          },
          ...['{', '[]', 'null', '42', '"text"', ''].map((payload) => ({
            payload,
            status: 400,
          })),
        ];
        for (const item of cases) {
          reset();
          const response = await action(h, item.payload, {
            headers: item.headers,
          });
          assert.equal(response.status, item.status);
          assert.equal(h.state.calls.length, 0);
        }
        reset();
        assert.equal(
          (
            await action(h, validInput, {
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          ).status,
          200,
        );
        // Static assets do not execute native form Actions: the asset router rejects
        // POST with 405 before reaching Astro (dynamic routes use the origin gate).
        reset();
        const { locales, pathFor } = await loadSite(templateRoot);
        assert.equal(
          (
            await action(h, validInput, {
              path: `${pathFor(locales[0], 'contact')}?_action=inquiry`,
              headers: { origin: 'https://attacker.invalid' },
            })
          ).status,
          405,
        );
        assert.equal(h.state.calls.length, 0);
      },
    );

    await suite.test(
      'native ?_action= form calls on on-demand routes are refused before any processing',
      async () => {
        for (const path of [
          ...siteLocales.map((locale) => `${localizedPath(locale, '/missing')}?_action=inquiry`),
          '/api/health?_action=inquiry',
        ]) {
          reset();
          h.state.rateCount = 11;
          const response = await action(h, validInput, { path });
          assert.equal(response.status, 404, path);
          assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(response.headers.get('retry-after'), null);
          assert.equal(h.state.calls.length, 0, path);
        }
      },
    );

    await suite.test(
      'actual body byte limit protects streamed ASCII and UTF-8 before parsing',
      async () => {
        for (const body of [
          JSON.stringify({ ...validInput, message: 'a'.repeat(65536) }),
          JSON.stringify({ ...validInput, message: '世'.repeat(23000) }),
        ]) {
          reset();
          const response = await action(h, body);
          assert.equal(response.status, 413);
          assert.equal(h.state.calls.length, 0);
        }
      },
    );

    await suite.test('declared lengths cannot bypass the actual 65536-byte boundary', async () => {
      const empty = JSON.stringify({ ...validInput, padding: '' });
      const body = JSON.stringify({
        ...validInput,
        padding: 'x'.repeat(65536 - Buffer.byteLength(empty)),
      });
      assert.equal(Buffer.byteLength(body), 65536);
      for (const declared of [undefined, '65536', '2', '-1', 'NaN']) {
        reset();
        const headers = declared === undefined ? {} : { 'x-test-content-length': declared };
        const response = await action(h, body, { headers });
        assert.equal(response.status, 200, `accepted boundary; declared ${declared}`);
        assert.equal(deliveries(h.state).length, 2);
      }
      for (const declared of [undefined, '65537', '2', '0', '-1', 'NaN']) {
        reset();
        const headers = declared === undefined ? {} : { 'x-test-content-length': declared };
        const response = await action(h, body + ' ', { headers });
        assert.equal(response.status, 413, `oversized body; declared ${declared}`);
        assert.equal(h.state.calls.length, 0);
      }
    });

    await suite.test('edge IP rate buckets retain IPv6 /64 and mapped IPv4 semantics', async () => {
      const keys = [];
      for (const ip of [
        '2001:db8:1234:5678::1',
        '2001:0DB8:1234:5678:ffff::99',
        '2001:db8:1234:5679::1',
        '203.0.113.20',
        '::ffff:203.0.113.20',
      ]) {
        reset();
        const response = await action(
          h,
          { website: 'bot' },
          { headers: { 'cf-connecting-ip': ip } },
        );
        assert.equal(response.status, 200);
        const key = JSON.parse(h.state.calls[0].body)[0][1];
        assert.ok(!key.includes(ip));
        keys.push(key);
      }
      assert.equal(keys[0], keys[1]);
      assert.notEqual(keys[1], keys[2]);
      assert.equal(keys[3], keys[4]);
    });

    await suite.test('X-Forwarded-For cannot choose or change the rate bucket', async () => {
      const bucket = async (headers) => {
        reset();
        const response = await action(h, { website: 'bot' }, { headers });
        assert.equal(response.status, 200);
        return JSON.parse(h.state.calls[0].body)[0][1];
      };
      const edge = await bucket({ 'cf-connecting-ip': '203.0.113.20' });
      const spoofTarget = await bucket({ 'cf-connecting-ip': '198.51.100.7' });
      const noIdentity = await bucket({ 'cf-connecting-ip': '' });
      assert.notEqual(edge, spoofTarget);
      for (const forwarded of ['198.51.100.7', '198.51.100.7, 203.0.113.20', '2001:db8::1'])
        assert.equal(
          await bucket({ 'cf-connecting-ip': '203.0.113.20', 'x-forwarded-for': forwarded }),
          edge,
          `same edge IP keeps its bucket; x-forwarded-for ${forwarded}`,
        );
      const forwardedOnly = await bucket({
        'cf-connecting-ip': '',
        'x-forwarded-for': '198.51.100.7',
      });
      assert.notEqual(forwardedOnly, spoofTarget);
      assert.equal(forwardedOnly, noIdentity);
    });

    await suite.test(
      'true overlimit returns Retry-After; store outage is logged and continues Turnstile (not bypass)',
      async () => {
        reset();
        h.state.rateCount = 11;
        h.state.rateTtl = 12500;
        let response = await action(h);
        assert.equal(response.status, 429);
        assert.equal(response.headers.get('retry-after'), '13');
        assert.equal(h.state.calls.length, 1);
        reset();
        h.state.rate = 'malformed';
        h.state.turnstile = 'reject';
        response = await action(h);
        assert.equal(response.status, 400);
        assert.equal((await data(response)).message, 'TURNSTILE_REJECTED');
        assert.equal(h.state.calls.length, 2);
        assert.equal(deliveries(h.state).length, 0);
        assert.deepEqual(await logsMatching(h.state, /rate_limit_unavailable/), [
          "inquiry.rate_limit_unavailable { reason: 'storage' }",
        ]);
        reset();
        h.state.rate = 'malformed';
        assert.equal((await action(h)).status, 200);
        assert.equal(deliveries(h.state).length, 2);
      },
    );

    await suite.test(
      'honeypot synthetic reference skips verification and providers even with invalid buyer fields',
      async () => {
        reset();
        const response = await action(h, { website: 'bot.invalid' });
        assert.equal(response.status, 200);
        assert.match((await data(response)).referenceId, /^INQ-/);
        assert.equal(h.state.calls.length, 1);
      },
    );

    await suite.test(
      'Turnstile missing, rejection, hostname/action and provider outages stay distinct',
      async () => {
        reset();
        let response = await action(h, { ...validInput, turnstileToken: '' });
        assert.equal(response.status, 400);
        assert.equal((await data(response)).message, 'TURNSTILE_REQUIRED');
        assert.equal(h.state.calls.length, 1);
        for (const mode of [
          'reject',
          'wrong-host',
          'missing-host',
          'wrong-action',
          'missing-action',
          'malformed',
          'unavailable',
        ]) {
          reset();
          h.state.turnstile = mode;
          response = await action(h);
          const unavailable = ['malformed', 'unavailable'].includes(mode);
          assert.equal(response.status, unavailable ? 503 : 400);
          assert.equal(
            (await data(response)).message,
            unavailable ? 'TURNSTILE_UNAVAILABLE' : 'TURNSTILE_REJECTED',
          );
          assert.equal(deliveries(h.state).length, 0);
          if (unavailable)
            assert.deepEqual(await logsMatching(h.state, /turnstile_unavailable/), [
              "inquiry.turnstile_unavailable { reason: 'provider' }",
            ]);
        }
      },
    );

    await suite.test(
      'delivery matrix, 2xx without IDs, response loss and parallel independent starts',
      async () => {
        for (const [email, airtable, status] of [
          ['accept', 'accept', 200],
          ['accept', 'reject', 200],
          ['reject', 'accept', 200],
          ['reject', 'reject', 503],
          ['missing-id', 'missing-id', 503],
          ['blank-id', 'blank-id', 503],
          ['accept', 'throw', 200],
          ['throw', 'throw', 503],
        ]) {
          reset();
          h.state.email = email;
          h.state.airtable = airtable;
          let started = 0,
            release;
          const gate = new Promise((resolve) => {
            release = resolve;
          });
          h.state.onDelivery = async () => {
            if (++started === 2) release();
            await gate;
          };
          const response = await action(h);
          assert.equal(response.status, status);
          assert.equal(started, 2);
          assert.equal(deliveries(h.state).length, 2);
          if (status === 503) assert.equal((await data(response)).message, 'DELIVERY_UNCONFIRMED');
        }
      },
    );

    await suite.test(
      'duplicate submissions remain accepted independent leads (no fake idempotency promise)',
      async () => {
        reset();
        const first = await data(await action(h));
        const second = await data(await action(h));
        assert.notEqual(first.referenceId, second.referenceId);
        assert.equal(deliveries(h.state).length, 4);
      },
    );
  } finally {
    await h.close();
  }
});

test('absent production credentials/test secret cannot enable a verification bypass', async () => {
  for (const bindings of [
    { TURNSTILE_SECRET_KEY: '' },
    { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' },
    { TURNSTILE_SECRET_KEY: ' 1x0000000000000000000000000000000AA ' },
    { TURNSTILE_ALLOWED_HOSTS: '', PUBLIC_SITE_URL: '' },
    { TURNSTILE_ALLOWED_HOSTS: '*.example.invalid' },
  ]) {
    const h = await startHarness({ bindings });
    try {
      const response = await action(h);
      assert.equal(response.status, 503);
      assert.equal((await data(response)).message, 'TURNSTILE_UNAVAILABLE');
      assert.equal(deliveries(h.state).length, 0);
      assert.deepEqual(await logsMatching(h.state, /turnstile_unavailable/), [
        "inquiry.turnstile_unavailable { reason: 'configuration' }",
      ]);
    } finally {
      await h.close();
    }
  }
});

test('TURNSTILE_ALLOWED_HOSTS written as URLs, with a port or other separators still verifies', async () => {
  for (const hosts of [
    'https://example.invalid',
    'https://example.invalid/',
    'example.invalid:443',
    'www.example.invalid example.invalid',
    'www.example.invalid;EXAMPLE.invalid',
  ]) {
    const h = await startHarness({ bindings: { TURNSTILE_ALLOWED_HOSTS: hosts } });
    try {
      const response = await action(h);
      assert.equal(response.status, 200, hosts);
      assert.equal(deliveries(h.state).length, 2, hosts);
    } finally {
      await h.close();
    }
  }
});

test('rate-limit misconfiguration is logged apart from storage outages and still fails open', async () => {
  for (const bindings of [
    { RATE_LIMIT_PEPPER: 'too-short' },
    { UPSTASH_REDIS_REST_URL: '' },
    { UPSTASH_REDIS_REST_TOKEN: '' },
  ]) {
    const h = await startHarness({ bindings });
    try {
      const response = await action(h);
      assert.equal(response.status, 200);
      assert.equal(deliveries(h.state).length, 2);
      assert.ok(!h.state.calls.some((call) => call.url.startsWith('https://rate-limit.invalid')));
      assert.deepEqual(await logsMatching(h.state, /rate_limit_unavailable/), [
        "inquiry.rate_limit_unavailable { reason: 'configuration' }",
      ]);
    } finally {
      await h.close();
    }
  }
});

test('acceptance_unconfirmed logs emit only referenceId and fixed reason enum across all failure modes without leaking sensitive data', async () => {
  const validReferenceIdPattern = 'INQ-[0-9a-z]+-[0-9a-f]{8}';
  const exactUnconfirmedPattern = (channel, expectedReason) =>
    new RegExp(
      `^inquiry\\.${channel}_acceptance_unconfirmed \\{ referenceId: '(${validReferenceIdPattern})', reason: '${expectedReason}' \\}$`,
    );
  const validUnconfirmedLogLine = new RegExp(
    `^(inquiry\\.(?:email|airtable)_acceptance_unconfirmed \\{ referenceId: ')(${validReferenceIdPattern})(', reason: '(?:configuration|http_status|invalid_response|network|timeout)' \\})$`,
  );

  // 1. Missing configuration for each channel independently (partial success) and both (503).
  for (const [bindings, expectedStatus, expectedEmailReason, expectedAirtableReason] of [
    [{ RESEND_API_KEY: '' }, 200, 'configuration', null],
    [{ RESEND_FROM_EMAIL: '' }, 200, 'configuration', null],
    [{ INQUIRY_TO_EMAIL: '' }, 200, 'configuration', null],
    [{ AIRTABLE_API_KEY: '' }, 200, null, 'configuration'],
    [{ AIRTABLE_BASE_ID: '' }, 200, null, 'configuration'],
    [{ AIRTABLE_TABLE_NAME: '' }, 200, null, 'configuration'],
    [{ RESEND_API_KEY: '', AIRTABLE_API_KEY: '' }, 503, 'configuration', 'configuration'],
  ]) {
    const h = await startHarness({ bindings });
    try {
      const response = await action(h);
      assert.equal(response.status, expectedStatus);
      const body = await data(response);
      if (expectedStatus === 503) assert.equal(body.message, 'DELIVERY_UNCONFIRMED');
      if (expectedEmailReason) {
        const emailLogs = await logsMatching(h.state, /email_acceptance_unconfirmed/);
        assert.equal(emailLogs.length, 1);
        const match = emailLogs[0].match(exactUnconfirmedPattern('email', expectedEmailReason));
        assert.ok(match, emailLogs[0]);
        if (expectedStatus === 200) assert.equal(match[1], body.referenceId);
      }
      if (expectedAirtableReason) {
        const airtableLogs = await logsMatching(h.state, /airtable_acceptance_unconfirmed/);
        assert.equal(airtableLogs.length, 1);
        const match = airtableLogs[0].match(
          exactUnconfirmedPattern('airtable', expectedAirtableReason),
        );
        assert.ok(match, airtableLogs[0]);
        if (expectedStatus === 200) assert.equal(match[1], body.referenceId);
      }
    } finally {
      await h.close();
    }
  }

  // 2. HTTP status (3xx/4xx/5xx), invalid response (malformed JSON / missing ID / blank ID),
  //    network errors, and sensitive data non-leakage on both channels.
  const h = await startHarness();
  try {
    const sensitiveInput = {
      ...validInput,
      fullName: 'Canary Buyer',
      email: 'secret.buyer@example.com',
      message: 'Private quote 998877',
    };
    const forbiddenSensitiveSubstrings = [
      fixtureEnv.RESEND_API_KEY,
      fixtureEnv.AIRTABLE_API_KEY,
      'secret.buyer@example.com',
      'Canary Buyer',
      'Private quote 998877',
      'Unauthorized',
      'Upstream failure',
      'provider raw html',
      'steal-token',
    ];
    const forbiddenStatusSubstrings = ['401', '503', '302'];
    const assertNoLogLeakage = (logs, label) => {
      for (const { message } of logs) {
        for (const forbidden of forbiddenSensitiveSubstrings)
          assert.ok(
            !message.includes(forbidden),
            `${label}: log must not contain "${forbidden}": ${message}`,
          );
        // Exclude bare status digits only when they appear inside a strictly validated
        // random referenceId on an exact two-field acceptance_unconfirmed log line.
        const statusCheckTarget = message.replace(validUnconfirmedLogLine, '$1INQ-REDACTED$3');
        for (const statusCode of forbiddenStatusSubstrings)
          assert.ok(
            !statusCheckTarget.includes(statusCode),
            `${label}: log must not contain status "${statusCode}": ${message}`,
          );
      }
    };

    // Synthetic valid referenceIds containing 401/503/302 must pass, while extra status
    // fields, malformed referenceIds, or raw provider error text must still fail.
    assert.doesNotThrow(() =>
      assertNoLogLeakage(
        [
          {
            message:
              "inquiry.email_acceptance_unconfirmed { referenceId: 'INQ-m5401503-302a401b', reason: 'http_status' }",
          },
          {
            message:
              "inquiry.airtable_acceptance_unconfirmed { referenceId: 'INQ-m5302401-503f302c', reason: 'http_status' }",
          },
        ],
        'synthetic-valid-ref',
      ),
    );
    for (const leakyMessage of [
      "inquiry.email_acceptance_unconfirmed { referenceId: 'INQ-m5401503-302a401b', reason: 'http_status', status: 503 }",
      "inquiry.airtable_acceptance_unconfirmed { referenceId: 'INQ-m5abcdef-12345678', reason: 'http_status', status: 401 }",
      "inquiry.email_acceptance_unconfirmed { referenceId: 'INQ-m5abcdef-12345678', reason: 'http_status' } 302",
      'provider returned 503 Unauthorized',
      `provider error: ${fixtureEnv.RESEND_API_KEY}`,
      "inquiry.email_acceptance_unconfirmed { referenceId: 'INQ-BAD-503', reason: 'http_status' }",
    ]) {
      assert.throws(
        () => assertNoLogLeakage([{ message: leakyMessage }], 'synthetic-leaky'),
        /log must not contain/,
        `expected leakage check to fail for: ${leakyMessage}`,
      );
    }

    for (const [mode, expectedReason] of [
      ['reject', 'http_status'],
      ['reject-sensitive', 'http_status'],
      ['redirect', 'http_status'],
      ['malformed-json', 'invalid_response'],
      ['missing-id', 'invalid_response'],
      ['blank-id', 'invalid_response'],
    ]) {
      Object.assign(h.state, defaultState(), { email: mode, airtable: mode });
      const response = await action(h, sensitiveInput);
      assert.equal(response.status, 503, mode);
      assert.equal((await data(response)).message, 'DELIVERY_UNCONFIRMED', mode);
      // No automatic retries: exactly 1 outbound attempt per channel.
      assert.equal(deliveries(h.state).length, 2, mode);

      const emailLogs = await logsMatching(h.state, /email_acceptance_unconfirmed/);
      const airtableLogs = await logsMatching(h.state, /airtable_acceptance_unconfirmed/);
      assert.equal(emailLogs.length, 1, mode);
      assert.equal(airtableLogs.length, 1, mode);
      const emailMatch = emailLogs[0].match(exactUnconfirmedPattern('email', expectedReason));
      const airtableMatch = airtableLogs[0].match(
        exactUnconfirmedPattern('airtable', expectedReason),
      );
      assert.ok(emailMatch, `${mode} email: ${emailLogs[0]}`);
      assert.ok(airtableMatch, `${mode} airtable: ${airtableLogs[0]}`);
      assert.equal(emailMatch[1], airtableMatch[1], `${mode} shared referenceId`);

      assertNoLogLeakage(h.state.logs, mode);
    }

    // 3. Real fetch() network rejection inside workerd (without leaking exception text).
    Object.assign(h.state, defaultState());
    const networkResponse = await action(h, sensitiveInput, {
      headers: {
        'x-test-fetch-fault': `Upstream failure Bearer ${fixtureEnv.RESEND_API_KEY} ${fixtureEnv.AIRTABLE_API_KEY} secret.buyer@example.com`,
      },
    });
    assert.equal(networkResponse.status, 503);
    assert.equal((await data(networkResponse)).message, 'DELIVERY_UNCONFIRMED');
    const emailNetworkLogs = await logsMatching(h.state, /email_acceptance_unconfirmed/);
    const airtableNetworkLogs = await logsMatching(h.state, /airtable_acceptance_unconfirmed/);
    assert.equal(emailNetworkLogs.length, 1);
    assert.equal(airtableNetworkLogs.length, 1);
    assert.match(emailNetworkLogs[0], exactUnconfirmedPattern('email', 'network'));
    assert.match(airtableNetworkLogs[0], exactUnconfirmedPattern('airtable', 'network'));
    assertNoLogLeakage(h.state.logs, 'network');

    // 4. Timeout classification on both channels (runs in parallel, ~5s total).
    Object.assign(h.state, defaultState(), { delay: 5200 });
    const timeoutResponse = await action(h, sensitiveInput);
    assert.equal(timeoutResponse.status, 503);
    assert.equal((await data(timeoutResponse)).message, 'DELIVERY_UNCONFIRMED');
    assert.equal(deliveries(h.state).length, 2);
    const emailTimeoutLogs = await logsMatching(h.state, /email_acceptance_unconfirmed/);
    const airtableTimeoutLogs = await logsMatching(h.state, /airtable_acceptance_unconfirmed/);
    assert.equal(emailTimeoutLogs.length, 1);
    assert.equal(airtableTimeoutLogs.length, 1);
    assert.match(emailTimeoutLogs[0], exactUnconfirmedPattern('email', 'timeout'));
    assert.match(airtableTimeoutLogs[0], exactUnconfirmedPattern('airtable', 'timeout'));
    assertNoLogLeakage(h.state.logs, 'timeout');
  } finally {
    await h.close();
  }
});

test('an unexpected handler exception returns INTERNAL_ERROR without leaking its message', async () => {
  const h = await startHarness();
  const marker = 'Invalid API key re_FIXTURE_CANARY';
  try {
    const response = await action(
      h,
      { website: 'bot.invalid' },
      { headers: { 'x-test-platform-fault': marker } },
    );
    const body = await response.text();
    assert.equal(response.status, 500);
    assert.equal(JSON.parse(body).message, 'INTERNAL_ERROR');
    assert.ok(!body.includes('re_FIXTURE_CANARY'), body);
    assert.deepEqual(await logsMatching(h.state, /inquiry\.unexpected_error/), [
      'inquiry.unexpected_error',
    ]);
    assert.ok(!h.state.logs.some(({ message }) => message.includes('re_FIXTURE_CANARY')));

    const expected = await action(h, { ...validInput, turnstileToken: '' });
    assert.equal(expected.status, 400);
    assert.equal((await data(expected)).message, 'TURNSTILE_REQUIRED');
    assert.equal(deliveries(h.state).length, 0);
  } finally {
    await h.close();
  }
});

test('native rate-limit pre-check refuses an over-limit IP before the paid Upstash call', async () => {
  const h = await startHarness({ nativeLimit: 'deployed' });
  try {
    const statuses = [];
    for (let i = 0; i < 21; i++) {
      const response = await action(h, { website: 'bot' });
      statuses.push(response.status);
      if (response.status === 429) assert.equal(response.headers.get('retry-after'), '60');
    }
    const upstash = () =>
      h.state.calls.filter((call) => call.url.startsWith('https://rate-limit.invalid')).length;
    // The Upstash fixture never reports over-limit, so every 429 is the native pre-check.
    // 21 requests span at most two one-minute windows, so at most 20 pass.
    assert.equal(statuses[0], 200);
    assert.ok(statuses.includes(429), String(statuses));
    assert.equal(upstash(), statuses.filter((status) => status === 200).length);
    const before = upstash();
    const other = await action(
      h,
      { website: 'bot' },
      { headers: { 'cf-connecting-ip': '198.51.100.7' } },
    );
    assert.equal(other.status, 200);
    assert.equal(upstash(), before + 1);
  } finally {
    await h.close();
  }
});

// HSTS covers only the serving host; includeSubDomains/preload stay the domain owner's choice.
function assertIsolationHeaders(response) {
  assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000');
}

// The browser runs an inline script only when its exact text hashes to a source the
// response's CSP lists, so an edited script without a new hash would silently not run.
function assertInlineScriptsAllowed(response, html, path) {
  const scriptSrc = response.headers
    .get('content-security-policy')
    .split(';')
    .map((directive) => directive.trim().split(/\s+/))
    .find(([name]) => name === 'script-src');
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), `${path} script-src`);
  const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter(
    ([, attributes]) => !/\bsrc=/.test(attributes) && !/application\/ld\+json/.test(attributes),
  );
  assert.ok(inline.length > 0, `${path} has the inline pre-paint script`);
  for (const [, , text] of inline) {
    const hash = `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
    assert.ok(scriptSrc.includes(hash), `${path}: CSP script-src must list ${hash}`);
  }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const ICO_SIGNATURE = [0x00, 0x00, 0x01, 0x00];

function xmlEscape(value) {
  return value.replace(
    /[<>&"']/g,
    (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char],
  );
}

function localBrandAssetPaths(brandAssets) {
  return [
    brandAssets.ogImage,
    brandAssets.favicon,
    brandAssets.logo?.status === 'ready' ? brandAssets.logo.horizontal : undefined,
  ].filter((path) => path?.startsWith('/'));
}

function hasByteSignature(bytes, signature) {
  return bytes.length >= signature.length && signature.every((byte, i) => bytes[i] === byte);
}

function hasAsciiAt(bytes, offset, text) {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function assertBrandAssetResponse(path, contentType, bytes, baseUrl) {
  const pathname = new URL(path, baseUrl).pathname.toLowerCase();
  assert.ok(bytes.length > 0, `${path} must not be empty`);
  const header = contentType ?? '';
  if (pathname.endsWith('.png')) {
    assert.match(header, /^image\/png/, `${path} content-type`);
    assert.ok(hasByteSignature(bytes, PNG_SIGNATURE), `${path} PNG signature`);
  } else if (pathname.endsWith('.svg')) {
    assert.match(header, /^image\/svg\+xml/, `${path} content-type`);
    const markup = new TextDecoder('utf-8').decode(bytes);
    assert.match(markup, /<svg\b/i, `${path} SVG markup`);
  } else if (pathname.endsWith('.webp')) {
    assert.match(header, /^image\/webp/, `${path} content-type`);
    assert.ok(
      bytes.length >= 12 && hasAsciiAt(bytes, 0, 'RIFF') && hasAsciiAt(bytes, 8, 'WEBP'),
      `${path} WebP signature`,
    );
  } else if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) {
    assert.match(header, /^image\/jpeg/, `${path} content-type`);
    assert.ok(hasByteSignature(bytes, JPEG_SIGNATURE), `${path} JPEG signature`);
  } else if (pathname.endsWith('.ico')) {
    assert.match(header, /^image\/(?:x-icon|vnd\.microsoft\.icon)/, `${path} content-type`);
    assert.ok(
      hasByteSignature(bytes, ICO_SIGNATURE) || hasByteSignature(bytes, PNG_SIGNATURE),
      `${path} ICO signature`,
    );
  }
}

function assertSitemapEntryLastmod(entry, locale, key, pageContent) {
  assert.ok(!entry.includes('<lastmod></lastmod>'), `${locale} ${key} no empty lastmod`);
  if (key === 'home') {
    assert.ok(!entry.includes('<lastmod>'), `${locale} home omits lastmod`);
    return;
  }
  const rawUpdatedAt = pageContent(locale, key).metadata.updatedAt;
  const updatedAt = typeof rawUpdatedAt === 'string' ? rawUpdatedAt.trim() : '';
  const lastmodTagCount = (entry.match(/<lastmod>/g) || []).length;
  assert.ok(lastmodTagCount <= 1, `${locale} ${key} has at most one lastmod`);
  const lastmodMatch = entry.match(/<lastmod>([^<]*)<\/lastmod>/);
  assert.equal(
    Boolean(lastmodMatch),
    lastmodTagCount === 1,
    `${locale} ${key} lastmod tag is well-formed`,
  );
  if (lastmodMatch) {
    assert.ok(lastmodMatch[1].length > 0, `${locale} ${key} lastmod is non-empty`);
    assert.equal(
      lastmodMatch[1],
      xmlEscape(updatedAt),
      `${locale} ${key} lastmod matches updatedAt`,
    );
  }
}

// The template and a derived site (contact methods, logo, social links, company, own
// copy) run the same Worker paths; expectations come from each build's own site config.
for (const root of [templateRoot, derivedRoot]) {
  test(`static assets, SEO endpoints, health, 404 and client secret boundary (${root})`, async () => {
    const { site, locales, defaultLocale, pages, pathFor, canonical, pageContent } =
      await loadSite(root);
    const h = await startHarness({ root });
    const get = (path, init) => h.mf.dispatchFetch(`http://localhost${path}`, init);
    try {
      for (const locale of locales) {
        for (const { key } of pages) {
          const path = pathFor(locale, key);
          // Canonical, hreflang and sitemap URLs must answer 200 themselves, not via a redirect.
          const response = await get(path, { redirect: 'manual' });
          assert.equal(response.status, 200, `${path} must not redirect`);
          if (path !== '/') {
            const slashed = await get(`${path}/`, { redirect: 'manual' });
            assert.equal(slashed.status, 307, `${path}/`);
            assert.equal(
              new URL(slashed.headers.get('location'), 'http://localhost').pathname,
              path,
            );
          }
          assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
          assertIsolationHeaders(response);
          const html = await response.text();
          assertInlineScriptsAllowed(response, html, path);
          assert.match(html, /noindex,nofollow/);
          assert.equal((html.match(/<main\b/g) || []).length, 1);
        }
      }
      // Every link and alternate a built page declares answers 200 itself, so a page that
      // is linked but not registered in src/site-routes.ts fails here instead of shipping
      // as a dead link.
      const linked = new Set();
      for (const file of readdirSync(`${root}/dist/client`, { recursive: true }).filter((file) =>
        file.endsWith('.html'),
      ))
        for (const [, href] of readFileSync(`${root}/dist/client/${file}`, 'utf8').matchAll(
          /<(?:a|link)\b[^>]*?\shref="([^"]+)"/g,
        )) {
          const url = new URL(
            href.replaceAll('&amp;', '&'),
            `${site.baseUrl}/${file.replace(/(?:^|\/)index\.html$/, '')}`,
          );
          if (url.origin === site.baseUrl) linked.add(url.pathname);
        }
      assert.ok(linked.has(pathFor(locales[0], 'contact')), 'collects internal links');
      for (const path of linked) {
        const response = await get(path, { redirect: 'manual' });
        assert.equal(response.status, 200, `${path} is linked from a built page`);
      }
      const listed = pages.filter((page) => page.sitemap);
      const sitemap = await (await get('/sitemap.xml')).text();
      const entries = sitemap.match(/<url>.*?<\/url>/g) || [];
      assert.ok(entries.length >= locales.length * listed.length, sitemap);
      for (const locale of locales)
        for (const { key, sitemap: shown } of pages) {
          const entry = entries.find((url) =>
            url.includes(`<loc>${xmlEscape(canonical(locale, key))}</loc>`),
          );
          if (!shown) {
            assert.equal(entry, undefined, `${key} stays out of the sitemap`);
            continue;
          }
          assert.ok(entry, `${locale} ${key} is listed`);
          assertSitemapEntryLastmod(entry, locale, key, pageContent);
          // Every listed URL names all of its language versions and x-default targets defaultLocale.
          for (const language of locales)
            assert.ok(
              entry.includes(
                `hreflang="${language}" href="${xmlEscape(canonical(language, key))}"`,
              ),
              `${locale} ${key} alternate ${language}`,
            );
          assert.ok(
            entry.includes(
              `hreflang="x-default" href="${xmlEscape(canonical(defaultLocale, key))}"`,
            ),
            `${locale} ${key} alternate x-default`,
          );
        }
      // Published articles and their index are listed in sitemap, llms.txt, and /rss.xml;
      // zero-article locales keep /articles reachable (noindex) without leaking into manifests.
      const articles = publishedArticles(root, locales);
      for (const locale of locales) {
        const prefix = pathFor(locale, 'home') === '/' ? '' : pathFor(locale, 'home');
        const indexRoute = `${prefix}/articles`;
        const indexResponse = await get(indexRoute, { redirect: 'manual' });
        assert.equal(indexResponse.status, 200, `${indexRoute} must render`);
        const indexHtml = await indexResponse.text();
        // Even with zero published articles, hreflang and language switcher stay on /articles, not home.
        for (const other of locales) {
          const otherPrefix = pathFor(other, 'home') === '/' ? '' : pathFor(other, 'home');
          const otherHref = new URL(`${otherPrefix}/articles`, site.baseUrl).href;
          assert.ok(
            indexHtml.includes(`hreflang="${other}" href="${otherHref}"`),
            `${indexRoute} hreflang ${other} must point to ${otherHref}`,
          );
          if (other !== locale) {
            assert.ok(
              indexHtml.includes(`data-locale-link="${other}" href="${otherPrefix}/articles"`),
              `${indexRoute} language switcher for ${other} must stay on articles index`,
            );
          }
        }
        const localeArticles = articles.filter((item) => item.locale === locale);
        const indexUrl = new URL(indexRoute, site.baseUrl).href;
        assert.equal(
          entries.some((url) => url.includes(`<loc>${indexUrl}</loc>`)),
          localeArticles.length > 0,
          `${indexRoute} sitemap presence matches published articles`,
        );
        for (const { slug } of localeArticles) {
          const articleRoute = `${prefix}/articles/${slug}`;
          const response = await get(articleRoute, { redirect: 'manual' });
          assert.equal(response.status, 200, `${articleRoute} must render`);
          const articleUrl = new URL(articleRoute, site.baseUrl).href;
          assert.ok(
            entries.some((url) => url.includes(`<loc>${articleUrl}</loc>`)),
            `${articleRoute} is listed in sitemap.xml`,
          );
        }
      }
      const rssResponse = await get('/rss.xml', { redirect: 'manual' });
      assert.equal(rssResponse.status, 200, '/rss.xml must render');
      const rssXml = await rssResponse.text();
      assert.match(rssXml, /<rss\b[^>]*version="2\.0"/);
      assert.match(rssXml, /<channel>/);
      const rssItems = rssXml.match(/<item>[\s\S]*?<\/item>/g) || [];
      assert.equal(
        rssItems.length,
        articles.length,
        '/rss.xml item count matches published articles',
      );
      for (const { locale, slug } of articles) {
        const prefix = pathFor(locale, 'home') === '/' ? '' : pathFor(locale, 'home');
        const expectedLink = new URL(`${prefix}/articles/${slug}`, site.baseUrl).href;
        assert.ok(
          rssXml.includes(`<link>${expectedLink}</link>`),
          `/rss.xml includes ${expectedLink}`,
        );
      }
      const llms = await (await get('/llms.txt')).text();
      assert.equal((llms.match(/^## /gm) || []).length, locales.length);
      for (const locale of locales) {
        for (const { key, sitemap: shown } of pages)
          assert.equal(llms.includes(`](${canonical(locale, key)})`), shown, `${locale} ${key}`);
        const prefix = pathFor(locale, 'home') === '/' ? '' : pathFor(locale, 'home');
        const localeArticles = articles.filter((item) => item.locale === locale);
        assert.equal(
          llms.includes(`](${new URL(`${prefix}/articles`, site.baseUrl).href})`),
          localeArticles.length > 0,
          `${locale} articles index in llms.txt`,
        );
        for (const { slug } of localeArticles) {
          assert.ok(
            llms.includes(`](${new URL(`${prefix}/articles/${slug}`, site.baseUrl).href})`),
            `${locale} article ${slug} listed in llms.txt`,
          );
        }
      }
      assert.match(await (await get('/robots.txt')).text(), /Disallow: \/\n/);
      const health = await get('/api/health');
      assert.equal(health.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await health.json(), { status: 'ok' });
      const security = await get('/security-policy.txt');
      assert.equal(security.status, 404);
      assert.equal(await security.text(), '');
      for (const path of localBrandAssetPaths(site.brandAssets)) {
        const asset = await get(path);
        assert.equal(asset.status, 200, path);
        const bytes = new Uint8Array(await asset.arrayBuffer());
        assertBrandAssetResponse(path, asset.headers.get('content-type'), bytes, site.baseUrl);
      }
      const prefixed = (locale) => (pathFor(locale, 'home') === '/' ? '' : pathFor(locale, 'home'));
      for (const path of [
        ...locales.map((locale) => `${prefixed(locale)}/missing`),
        // The default language is never prefixed.
        `/${locales[0]}${pathFor(locales[0], 'contact')}`,
      ]) {
        const response = await get(path);
        assert.equal(response.status, 404, path);
        assertIsolationHeaders(response);
        // Rendered by the Worker, so this checks src/security-headers.ts, not public/_headers.
        const html = await response.text();
        assertInlineScriptsAllowed(response, html, path);
        assert.match(html, /<meta\s+name="robots"\s+content="noindex,nofollow"/, path);
        assert.ok(!html.includes('data-language-suggestion'), `${path} must not suggest languages`);
        const localeLinks = [...html.matchAll(/<a\b[^>]*\bdata-locale-link="([^"]+)"[^>]*>/g)];
        if (locales.length === 1) {
          assert.equal(localeLinks.length, 0, `${path} single-locale 404 has no locale links`);
          assert.ok(
            !html.includes('data-language-menu'),
            `${path} single-locale 404 has no language menu`,
          );
        } else {
          // Both desktop and mobile switchers render links for every other registered locale.
          assert.equal(
            localeLinks.length,
            (locales.length - 1) * 2,
            `${path} expected desktop and mobile locale links`,
          );
          for (const [tag, targetLocale] of localeLinks) {
            const href = tag.match(/\bhref="([^"]*)"/)?.[1];
            assert.equal(
              href,
              pathFor(targetLocale, 'home'),
              `${path} locale link for ${targetLocale} must target its homepage`,
            );
          }
        }
      }
      const client = readdirSync(`${root}/dist/client`, { recursive: true })
        .filter((file) => /\.(js|html)$/.test(file))
        .map((file) => readFileSync(`${root}/dist/client/${file}`, 'utf8'))
        .join('\n');
      for (const [key, value] of Object.entries(fixtureEnv).filter(([key]) =>
        /SECRET|TOKEN|API_KEY|PEPPER/.test(key),
      )) {
        assert.ok(!client.includes(value), `${key} must not appear in client assets`);
        assert.ok(!client.includes(key), `${key} binding name must not enter browser code`);
      }
      assert.equal(h.state.calls.length, 0);
      // The Action accepts exactly the registered languages; a removed or unknown one is invalid input.
      for (const locale of new Set([...locales, ...siteLocales, invalidLocale(locales)])) {
        const response = await action(h, { ...validInput, locale });
        assert.equal(response.status, locales.includes(locale) ? 200 : 400, locale);
      }
    } finally {
      await h.close();
    }
  });
}

test('workerd /sitemap.xml omits 2026-02-30 and retains 2024-02-29 on a derived site', async () => {
  const siteUrl = fixtureEnv.PUBLIC_SITE_URL;
  const { fixture, outDir } = createSitemapFixture({
    prefix: 'astro-workerd-sitemap-lastmod-',
    siteUrl,
  });
  let h;
  try {
    mkdirSync(join(fixture, 'public/brand'), { recursive: true });
    writeFileSync(join(fixture, 'public/brand/share.png'), minimalPng);
    writeFileSync(
      join(fixture, 'public/brand/favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>\n',
    );
    writeFileSync(
      join(fixture, 'public/brand/logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><rect width="160" height="40" fill="#123"/></svg>\n',
    );

    const invalidPageKey = 'lastmod-invalid';
    const validPageKey = 'lastmod-valid';
    writeFileSync(
      join(fixture, 'src/site-routes.ts'),
      `export const localeTable = {
  en: { name: 'English', ogLocale: 'en_US' },
} as const satisfies Record<string, { name: string; ogLocale: string }>;
export type Locale = keyof typeof localeTable;
export const locales = Object.keys(localeTable) as [Locale, ...Locale[]];
export const defaultLocale = locales[0];
export type PageKind = 'home' | 'contact' | 'legal' | 'content';
export const pages = [
  { key: 'home', path: '/', kind: 'home', nav: 'main', sitemap: true },
  { key: 'contact', path: '/contact', kind: 'contact', nav: 'main', sitemap: false },
  { key: 'privacy', path: '/privacy', kind: 'legal', nav: 'support', sitemap: false },
  { key: 'terms', path: '/terms', kind: 'legal', nav: 'support', sitemap: false },
  { key: '${invalidPageKey}', path: '/${invalidPageKey}', kind: 'content', nav: 'main', sitemap: true },
  { key: '${validPageKey}', path: '/${validPageKey}', kind: 'content', nav: 'main', sitemap: true },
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
export const navMenus: readonly NavMenu[] = [];
export function navMenuIssues(): string[] {
  return [];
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
`,
    );

    writeFileSync(
      join(fixture, 'src/site-data.json'),
      JSON.stringify({
        name: 'Sitemap Fixture Ltd',
        description: 'Isolated fixture for workerd sitemap lastmod verification.',
        contact: { email: 'contact@fixture.invalid' },
        social: {},
        company: {
          name: 'Sitemap Fixture Ltd',
          established: 2020,
          location: { city: 'Leeds', country: 'GB' },
        },
        brandAssets: {
          ogImage: '/brand/share.png',
          favicon: '/brand/favicon.svg',
          logo: { status: 'ready', horizontal: '/brand/logo.svg', width: 160, height: 40 },
        },
        readiness: {
          ownerConfirmedIdentity: false,
          legalReviewed: { en: false },
        },
        seo: {
          titleTemplate: '%s | Sitemap Fixture Ltd',
          defaultTitle: 'Sitemap Fixture Ltd',
          defaultDescription: 'Isolated fixture for workerd sitemap lastmod verification.',
        },
      }),
    );

    mkdirSync(join(fixture, 'src/content/en'), { recursive: true });
    writeFileSync(
      join(fixture, 'src/content/en/messages.json'),
      JSON.stringify({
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
          description: 'Choose optional cookie preferences.',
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
          website: { description: 'Isolated fixture for workerd sitemap lastmod verification.' },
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
          description: 'Company updates, guides, and announcements.',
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
          contactSales: 'Contact',
          language: 'Languages',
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
            title: 'Sitemap Fixture Ltd',
            description: 'Isolated fixture for workerd sitemap lastmod verification.',
          },
          title: 'Sitemap Fixture',
          description: 'Isolated fixture for workerd sitemap lastmod verification.',
          contactLink: 'Contact',
        },
        contact: { panel: { contactTitle: 'Contact' } },
        inquiry: {
          form: {
            optional: 'optional',
            fullName: 'Full name',
            email: 'Email address',
            message: 'Message',
            messageHint: 'Share your project details.',
            messageCounter: '{count} / {max}',
            submit: 'Send inquiry',
            submitting: 'Sending…',
            submitHelper: {
              verificationLoading: 'Waiting for verification.',
              verificationRequired: 'Complete verification.',
              verificationExpired: 'Complete verification again.',
              verificationUnavailable: 'Verification unavailable.',
              submitting: 'Sending inquiry…',
              cooldown: 'Please wait before sending again.',
            },
            success: 'Inquiry received.',
            referenceLabel: 'Reference',
            statusPrefix: { success: 'Done:', warning: 'Notice:', error: 'Error:' },
            privacyNotice: 'By submitting this form, you agree to our {privacy} and {terms}.',
            noJsExplanation: 'JavaScript is required for verification.',
            noJsEmailPrefix: 'Email us at',
            contactAriaLabel: 'Contact',
            turnstile: {
              loading: 'Loading security check…',
              unavailable: 'Security check unavailable.',
              loadFailed: 'Security check failed to load.',
              retry: 'Retry security check',
              expired: 'Security check expired.',
              rescueAfterEmail: 'Include your contact details.',
            },
            errors: {
              fieldSummary: 'Review the highlighted fields.',
              securitySummary: 'Security verification failed.',
              fullName: {
                required: 'Full name is required',
                invalid: 'Invalid full name',
                tooLong: 'Full name is too long',
              },
              email: {
                required: 'Email address is required',
                invalid: 'Invalid email address',
                tooLong: 'Email address is too long',
              },
              message: {
                invalid: 'Invalid message',
                tooLong: 'Message is too long',
              },
              rateLimitSummary: 'Too many attempts.',
              rateLimitReady: 'You can send your inquiry again now.',
            },
            website: 'Website',
            unknown: 'We could not confirm the result.',
            unknownNoEmail: 'We could not confirm the result.',
            localePending: 'Wait for the inquiry result before switching language.',
            localeStorageUnavailable: 'Draft storage unavailable.',
          },
        },
        experiment: {
          label: 'FIXTURE',
          description: 'Isolated fixture build',
        },
      }),
    );

    const pageUpdatedAt = new Map();
    mkdirSync(join(fixture, 'src/content/pages/en'), { recursive: true });
    const writeFixturePage = (key, updatedAt) => {
      pageUpdatedAt.set(key, updatedAt);
      const frontmatter = stringifyYaml(
        {
          title: `Page ${key}`,
          updatedAt,
          seo: { title: `Page ${key}`, description: `Description for ${key}.` },
        },
        { defaultStringType: 'QUOTE_DOUBLE' },
      ).trimEnd();
      writeFileSync(
        join(fixture, `src/content/pages/en/${key}.md`),
        `---\n${frontmatter}\n---\n\nContent for ${key}.\n`,
      );
    };
    writeFixturePage('contact', '2026-10-25');
    writeFixturePage('privacy', '2026-10-25');
    writeFixturePage('terms', '2026-10-25');
    writeFixturePage(invalidPageKey, '2026-02-30');
    writeFixturePage(validPageKey, '2024-02-29');

    const env = {
      ...process.env,
      PUBLIC_APP_ENV: 'experiment',
      PUBLIC_SITE_URL: siteUrl,
      ...testOfflineEnv,
    };
    buildSitemapFixture(fixture, { env, outDir });

    const fixtureLocales = ['en'];
    const fixturePages = [
      { key: 'home', path: '/', sitemap: true },
      { key: 'contact', path: '/contact', sitemap: false },
      { key: 'privacy', path: '/privacy', sitemap: false },
      { key: 'terms', path: '/terms', sitemap: false },
      { key: invalidPageKey, path: `/${invalidPageKey}`, sitemap: true },
      { key: validPageKey, path: `/${validPageKey}`, sitemap: true },
    ];
    const canonical = createFixtureCanonical({
      baseUrl: siteUrl,
      defaultLocale: fixtureLocales[0],
      pages: fixturePages,
    });
    const fixturePageContent = (_locale, key) => ({
      metadata: { updatedAt: pageUpdatedAt.get(key) },
    });
    h = await startHarness({ root: fixture, bindings: { PUBLIC_SITE_URL: siteUrl } });
    const response = await h.mf.dispatchFetch('http://localhost/sitemap.xml');
    assert.equal(response.status, 200);
    const sitemap = await response.text();
    const entries = sitemap.match(/<url>.*?<\/url>/g) || [];
    const listed = fixturePages.filter((page) => page.sitemap);
    assert.equal(entries.length, fixtureLocales.length * listed.length);

    for (const locale of fixtureLocales) {
      for (const { key, sitemap: shown } of fixturePages) {
        const entry = entries.find((url) =>
          url.includes(`<loc>${xmlEscape(canonical(locale, key))}</loc>`),
        );
        if (!shown) {
          assert.equal(entry, undefined, `${key} stays out of the sitemap`);
          continue;
        }
        assert.ok(entry, `${locale} ${key} is listed`);
        assertSitemapEntryLastmod(entry, locale, key, fixturePageContent);
      }
      const invalidEntry = entries.find((url) =>
        url.includes(`<loc>${xmlEscape(canonical(locale, invalidPageKey))}</loc>`),
      );
      assert.ok(
        invalidEntry && !invalidEntry.includes('<lastmod>'),
        `${locale} ${invalidPageKey} with 2026-02-30 must omit <lastmod>: ${invalidEntry}`,
      );
      const validEntry = entries.find((url) =>
        url.includes(`<loc>${xmlEscape(canonical(locale, validPageKey))}</loc>`),
      );
      assert.ok(
        validEntry && validEntry.includes('<lastmod>2024-02-29</lastmod>'),
        `${locale} ${validPageKey} with 2024-02-29 must retain <lastmod>: ${validEntry}`,
      );
    }
  } finally {
    if (h) await h.close();
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('unconfirmed identity, unreviewed legal copy and missing credentials fail readiness', () => {
  const identity = JSON.parse(readFileSync(new URL('../src/site-data.json', import.meta.url)));
  const issues = readinessIssues(
    {},
    {
      ...identity,
      readiness: {
        ownerConfirmedIdentity: false,
        legalReviewed: Object.fromEntries(siteLocales.map((locale) => [locale, false])),
      },
    },
  );
  assert.ok(issues.some((issue) => issue.includes('owner')));
  assert.ok(issues.some((issue) => issue.includes('legal')));
  assert.ok(issues.some((issue) => issue.includes('TURNSTILE_SECRET_KEY')));
});

test('readiness rejects present but malformed delivery/rate/public configuration', () => {
  const issues = readinessIssues(
    {
      ...fixtureEnv,
      PUBLIC_SITE_URL: 'https://internal',
      RESEND_FROM_EMAIL: 'not-an-email',
      INQUIRY_TO_EMAIL: 'also-not-an-email',
      UPSTASH_REDIS_REST_URL: 'http://internal',
      PUBLIC_TURNSTILE_SITE_KEY: 'key',
    },
    {
      name: 'Confirmed business',
      description: 'Confirmed identity',
      contact: { email: 'not-an-email' },
      readiness: {
        ownerConfirmedIdentity: true,
        legalReviewed: Object.fromEntries(siteLocales.map((locale) => [locale, true])),
      },
    },
  );
  for (const name of [
    'PUBLIC_SITE_URL',
    'RESEND_FROM_EMAIL',
    'INQUIRY_TO_EMAIL',
    'UPSTASH_REDIS_REST_URL',
    'contact.email',
    'TURNSTILE_ALLOWED_HOSTS',
  ])
    assert.ok(
      issues.some((issue) => issue.includes(name)),
      name,
    );
  assert.ok(
    !readinessIssues({
      RESEND_FROM_EMAIL: 'Sales Team <sales@supplier.co.uk>',
    }).some((issue) => issue.startsWith('RESEND_FROM_EMAIL')),
  );
});

test('readiness reads TURNSTILE_ALLOWED_HOSTS the way the Worker does', () => {
  const hostIssues = (TURNSTILE_ALLOWED_HOSTS) =>
    readinessIssues({ PUBLIC_SITE_URL: 'https://supplier.co.uk', TURNSTILE_ALLOWED_HOSTS }).filter(
      (issue) => issue.startsWith('TURNSTILE_ALLOWED_HOSTS'),
    );
  assert.deepEqual(hostIssues('https://supplier.co.uk/, www.supplier.co.uk:443'), []);
  assert.deepEqual(hostIssues('supplier.co.uk;www.supplier.co.uk'), []);
  assert.equal(hostIssues('supplier.co.uk, *.supplier.co.uk').length, 1);
  assert.equal(hostIssues('www.supplier.co.uk').length, 1);
});

test('readiness rejects Turnstile test secret keys the way the Worker does', () => {
  const testKeyIssue = 'Turnstile test keys are not production credentials';
  for (const secret of [
    '1x0000000000000000000000000000000AA',
    ' 1x0000000000000000000000000000000AA ',
    '2x0000000000000000000000000000000AA',
    '3x0000000000000000000000000000000AA',
  ]) {
    assert.equal(isTurnstileTestSecret(secret), true, JSON.stringify(secret));
    assert.ok(
      readinessIssues({ TURNSTILE_SECRET_KEY: secret }).includes(testKeyIssue),
      JSON.stringify(secret),
    );
  }
  for (const secret of ['', '1x0000000000000000000AA', '0x4AAAAAArealProductionSecretKey123']) {
    assert.equal(isTurnstileTestSecret(secret), false, JSON.stringify(secret));
    assert.ok(
      !readinessIssues({ TURNSTILE_SECRET_KEY: secret }).includes(testKeyIssue),
      JSON.stringify(secret),
    );
  }
});

test('IP parsing retains strict segments, compression and embedded IPv4', () => {
  for (const segment of ['0', '1', 'a', 'ABCD', 'ffff', '0001']) {
    assert.equal(ipv6ToBigInt(`::${segment}`), BigInt(`0x${segment}`));
  }
  for (const segment of [
    '',
    '00000',
    '10000',
    '-1',
    '+1',
    '0x1',
    ' 1',
    '1 ',
    '1\n',
    'g',
    'fffff',
    '１２',
    'é',
    'ß',
    '0.0',
    '1_0',
    '0XFF',
    '\0',
    '1\t',
  ]) {
    assert.equal(ipv6ToBigInt(`0:0:0:0:0:0:0:${segment}`), null, JSON.stringify(segment));
  }
  assert.equal(ipv6ToBigInt('::'), 0n);
  assert.equal(ipv6ToBigInt('1::2::3'), null);
  assert.equal(ipv6ToBigInt('1:2:3:4:5:6:7:8:9'), null);
  assert.equal(ipv6ToBigInt('1:2:3:4:5:6:7'), null);
  assert.equal(ipv4ToInteger('203.0.113.20'), 3405803796);
  for (const ip of ['203.00.113.20', '256.0.0.1', '1.2.3', '1.2.3.4x'])
    assert.equal(ipv4ToInteger(ip), null);
  assert.equal(ipv4MappedEmbeddedAddress('::ffff:203.0.113.20'), ipv4ToInteger('203.0.113.20'));
  assert.equal(ipv4MappedEmbeddedAddress('::ffff:cb00:7114'), ipv4ToInteger('203.0.113.20'));
  assert.equal(ipv4MappedEmbeddedAddress('2001:db8::1'), null);
  assert.equal(ipv6NetworkPrefix64('2001:db8:1234:5678::1'), 0x20010db812345678n);
  assert.equal(ipv6NetworkPrefix64('2001:db8:1234:5678:ffff::99'), 0x20010db812345678n);
  assert.equal(ipv6NetworkPrefix64('2001:db8:1234:5679::1'), 0x20010db812345679n);
  assert.notEqual(
    ipv6NetworkPrefix64('2001:db8:1234:5678::1'),
    ipv6NetworkPrefix64('2001:db8:1234:5679::1'),
  );
  assert.equal(ipv6NetworkPrefix64('::1'), 0n);
  assert.equal(ipv6NetworkPrefix64('not-an-ip'), null);
  assert.equal(ipv6NetworkPrefix64('1::2::3'), null);
});

function parseHeadersBlocks(content) {
  const blocks = new Map();
  let currentRoute = null;
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^[ \t]/.test(line)) {
      if (currentRoute === null)
        throw new Error(`_headers line ${index + 1}: header defined before any route block`);
      const separator = trimmed.indexOf(':');
      const name = separator > 0 ? trimmed.slice(0, separator).trim() : '';
      const value = separator > 0 ? trimmed.slice(separator + 1).trim() : '';
      if (separator <= 0 || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || !value)
        throw new Error(`_headers line ${index + 1}: malformed header line`);
      blocks.get(currentRoute).push([name, value]);
      continue;
    }
    if (!/^(?:\/\S*|https?:\/\/\S+)$/.test(trimmed))
      throw new Error(`_headers line ${index + 1}: malformed route line`);
    currentRoute = trimmed;
    if (!blocks.has(currentRoute)) blocks.set(currentRoute, []);
  }
  return blocks;
}

function assertGlobalSecurityHeaders(content, expected = securityHeaders) {
  const blocks = parseHeadersBlocks(content);
  const globalEntries = blocks.get('/*');
  assert.ok(globalEntries, '_headers must define a /* route block');
  const seen = new Set();
  for (const [name] of globalEntries) {
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`_headers /* block contains duplicate header: ${name}`);
    seen.add(key);
  }
  assert.deepEqual(Object.fromEntries(globalEntries), expected);
  const canonicalNames = new Set(Object.keys(expected).map((name) => name.toLowerCase()));
  for (const [route, entries] of blocks) {
    if (route === '/*') continue;
    for (const [name] of entries) {
      if (canonicalNames.has(name.toLowerCase())) {
        throw new Error(
          `_headers route "${route}" must not declare canonical security header: ${name}`,
        );
      }
    }
  }
}

test('static hosting and dynamic Worker security headers remain identical', () => {
  const content = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  assertGlobalSecurityHeaders(content, securityHeaders);
});

test('static _headers parser handles valid blocks and rejects missing, wrong, conflicting, or malformed headers', () => {
  const formatHeaders = (entries) =>
    entries.map(([name, value]) => `  ${name}: ${value}`).join('\n');
  const expectedEntries = Object.entries(securityHeaders);

  // Positive: comments, blank lines, CRLF, standalone root route /, and independent cache blocks.
  assertGlobalSecurityHeaders(
    [
      '# Top-level comment',
      '',
      '/*',
      '  # Global security headers',
      formatHeaders(expectedEntries.slice(0, 3)),
      '',
      '  # Additional isolation and CSP headers',
      formatHeaders(expectedEntries.slice(3)),
      '',
      '/fonts/*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '',
      '/_astro/*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '',
    ].join('\r\n'),
  );
  assertGlobalSecurityHeaders(
    [
      '/fonts/*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '',
      '/',
      '  Cache-Control: no-cache',
      '',
      '/*',
      formatHeaders(expectedEntries),
      '/_astro/*',
      '  Cache-Control: public, max-age=31536000, immutable',
    ].join('\n'),
  );

  // Negative: non-global route blocks declaring canonical security headers (any casing) fail even when /* is intact.
  for (const [route, headerName, headerValue] of [
    ['/fonts/*', 'Referrer-Policy', 'unsafe-url'],
    ['/_astro/*', 'X-Frame-Options', 'SAMEORIGIN'],
    ['/', 'Permissions-Policy', 'camera=(self)'],
    ['/fonts/*', 'referrer-policy', 'no-referrer'],
    ['/', 'X-Frame-Options', securityHeaders['X-Frame-Options']],
  ]) {
    assert.throws(
      () =>
        assertGlobalSecurityHeaders(
          ['/*', formatHeaders(expectedEntries), route, `  ${headerName}: ${headerValue}`].join(
            '\n',
          ),
        ),
      new RegExp(
        `_headers route "${route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" must not declare canonical security header: ${headerName}`,
      ),
    );
  }

  // Negative: missing required security header in /*, even when another route block defines it.
  const [missingName, missingValue] = expectedEntries[0];
  const withoutFirst = expectedEntries.slice(1);
  assert.throws(() => assertGlobalSecurityHeaders(['/*', formatHeaders(withoutFirst)].join('\n')), {
    code: 'ERR_ASSERTION',
  });
  assert.throws(
    () =>
      assertGlobalSecurityHeaders(
        [
          '/*',
          formatHeaders(withoutFirst),
          '/fonts/*',
          `  ${missingName}: ${missingValue}`,
          '/_astro/*',
          `  ${missingName}: ${missingValue}`,
        ].join('\n'),
      ),
    { code: 'ERR_ASSERTION' },
  );

  // Negative: wrong security header value in /*, even when another route block has the expected value.
  const withWrongValue = expectedEntries.map(([name, value]) =>
    name === 'X-Frame-Options' ? [name, 'SAMEORIGIN'] : [name, value],
  );
  assert.throws(
    () => assertGlobalSecurityHeaders(['/*', formatHeaders(withWrongValue)].join('\n')),
    { code: 'ERR_ASSERTION' },
  );
  assert.throws(
    () =>
      assertGlobalSecurityHeaders(
        [
          '/*',
          formatHeaders(withWrongValue),
          '/fonts/*',
          `  X-Frame-Options: ${securityHeaders['X-Frame-Options']}`,
          '/_astro/*',
          `  X-Frame-Options: ${securityHeaders['X-Frame-Options']}`,
        ].join('\n'),
      ),
    { code: 'ERR_ASSERTION' },
  );

  // Negative: missing /* block, malformed lines, or duplicate headers in /*.
  assert.throws(
    () => assertGlobalSecurityHeaders(['/fonts/*', formatHeaders(expectedEntries)].join('\n')),
    { code: 'ERR_ASSERTION' },
  );
  for (const malformed of [
    '  X-Frame-Options: DENY\n/*\n' + formatHeaders(expectedEntries),
    '/*\n  X-Frame-Options DENY\n' + formatHeaders(withoutFirst),
    '/*\nX-Frame-Options: DENY\n' + formatHeaders(withoutFirst),
    '/*\n' + formatHeaders([...expectedEntries, ['X-Frame-Options', 'DENY']]),
  ]) {
    assert.throws(() => assertGlobalSecurityHeaders(malformed), /_headers/);
  }
});

test('shared buyer email predicate matches server canonical rules', () => {
  for (const valid of [
    'buyer@example.test',
    'Alex+Quote@EXAMPLE.COM',
    'a&b#c@example.co.uk',
    'buyer@example.xn--p1ai',
  ]) {
    assert.equal(isValidBuyerEmail(valid), true, valid);
  }
  for (const invalid of [
    '',
    'bad',
    'buyer@localhost',
    '+buyer@example.test',
    '-buyer@example.test',
    '=buyer@example.test',
    '@buyer@example.test',
    'a..b@example.test',
    `${'x'.repeat(250)}@example.com`,
  ]) {
    assert.equal(isValidBuyerEmail(invalid), false, invalid);
  }
});

test('local brand asset validator accepts valid multi-format bytes with query strings and rejects corrupt assets', () => {
  assert.deepEqual(
    localBrandAssetPaths({
      ogImage: 'https://cdn.supplier.example/og.webp?v=2&size=large',
      favicon: 'https://cdn.supplier.example/favicon.ico?v=2&theme=dark',
    }),
    [],
  );
  assert.deepEqual(
    localBrandAssetPaths({
      ogImage: '/brand/og.webp?v=2',
      favicon: '/favicon.ico',
      logo: { status: 'pending', horizontal: '/brand/logo.svg' },
    }),
    ['/brand/og.webp?v=2', '/favicon.ico'],
  );

  const baseUrl = 'https://supplier.example';
  const enc = (text) => new TextEncoder().encode(text);
  const validPng = new Uint8Array([...PNG_SIGNATURE, 0x00, 0x00, 0x00, 0x0d]);
  const validSvg = enc('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>');
  const validWebp = new Uint8Array([
    ...enc('RIFF'),
    0x24,
    0x00,
    0x00,
    0x00,
    ...enc('WEBP'),
    0x56,
    0x50,
    0x38,
    0x20,
  ]);
  const validJpg = new Uint8Array([...JPEG_SIGNATURE, 0xe0, 0x00, 0x10]);
  const validIco = new Uint8Array([...ICO_SIGNATURE, 0x01, 0x00]);

  assertBrandAssetResponse('/brand/og.png?v=2', 'image/png', validPng, baseUrl);
  assertBrandAssetResponse(
    '/brand/icon.svg?v=2',
    'image/svg+xml; charset=utf-8',
    validSvg,
    baseUrl,
  );
  assertBrandAssetResponse('/brand/og.webp?v=2', 'image/webp', validWebp, baseUrl);
  assertBrandAssetResponse('/brand/og.jpg?v=2', 'image/jpeg', validJpg, baseUrl);
  assertBrandAssetResponse('/brand/og.jpeg', 'image/jpeg', validJpg, baseUrl);
  assertBrandAssetResponse('/favicon.ico?v=1', 'image/x-icon', validIco, baseUrl);
  assertBrandAssetResponse('/favicon.ico', 'image/vnd.microsoft.icon', validPng, baseUrl);
  assertBrandAssetResponse('/brand/custom.avif', 'image/avif', new Uint8Array([1, 2, 3]), baseUrl);

  for (const [label, path, contentType, bytes] of [
    ['empty png', '/brand/og.png?v=2', 'image/png', new Uint8Array(0)],
    ['corrupt png', '/brand/og.png?v=2', 'image/png', enc('not-a-png')],
    ['wrong png content-type', '/brand/og.png?v=2', 'text/plain', validPng],
    ['0-byte svg', '/icon.svg', 'image/svg+xml', new Uint8Array(0)],
    ['non-svg text', '/icon.svg', 'image/svg+xml', enc('<html>not svg</html>')],
    ['corrupt webp', '/brand/og.webp?v=2', 'image/webp', enc('RIFF1234AVI ')],
    ['short webp', '/brand/og.webp?v=2', 'image/webp', enc('RIFF')],
    ['corrupt jpg', '/brand/og.jpg', 'image/jpeg', enc('plain text')],
    ['corrupt ico', '/favicon.ico', 'image/x-icon', enc('not an ico')],
    ['wrong ico content-type', '/favicon.ico', 'image/png', validIco],
  ]) {
    assert.throws(
      () => assertBrandAssetResponse(path, contentType, bytes, baseUrl),
      { code: 'ERR_ASSERTION' },
      label,
    );
  }
});
