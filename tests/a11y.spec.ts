import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Locator } from '@playwright/test';
import { test, expect, type Page, type Site } from './site-test';
import { axeViolations, violatedRules } from './axe';
import { installColorProbe, measureContrast } from './color-contrast';
import { startHarness } from './harness.mjs';
import { testBuildEnv, testBuildSpawnOptions, testOfflineEnv } from './site-config.mjs';

// Every page and every state a visitor meets passes axe's WCAG 2.2 A/AA rules, in both
// themes, on a phone and on a desktop. The template and the derived-site fixture each run
// this file through their own Playwright project.
const widgetScript = `window.turnstile={render(el,options){el.style.display='block';el.style.width='300px';options.callback('fixture-token');return 'fixture-widget';},reset(){}};`;
const viewports = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
};
const themes = ['light', 'dark'] as const;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function rejectCookies(page: Page, site: Site) {
  const names = site.locales.map((locale) => escapeRegExp(site.messages(locale).cookie.rejectAll));
  await page.getByRole('button', { name: new RegExp(`^(${names.join('|')})$`) }).click();
}
async function expectAccessible(page: Page, state: string) {
  expect(await axeViolations(page), state).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await page.route(
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    (route) =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: widgetScript }),
  );
});

for (const [device, viewport] of Object.entries(viewports))
  for (const theme of themes)
    test.describe(`${device}, ${theme} theme`, () => {
      test.use({ viewport, colorScheme: theme });
      test.beforeEach(async ({ page }) => {
        // The stored choice the footer switcher would save; a first visit follows the system.
        await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
      });
      const at = async (page: Page, path: string) => {
        await page.goto(path);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      };

      test('every page and the not-found page pass axe', async ({ page, site }) => {
        await at(page, site.pathFor(site.locales[0], 'home'));
        await rejectCookies(page, site);
        for (const locale of site.locales) {
          for (const { key } of site.pages) {
            const path = site.pathFor(locale, key);
            await at(page, path);
            await expectAccessible(page, path);
          }
          const missing = `${site.pathFor(locale, 'home').replace(/\/$/, '')}/no-such-page`;
          await at(page, missing);
          await expectAccessible(page, missing);
        }
      });

      test('the cookie card and its customize options pass axe', async ({ page, site }) => {
        for (const locale of site.locales) {
          const { cookie } = site.messages(locale);
          await at(page, site.pathFor(locale, 'home'));
          await expect(page.getByRole('region', { name: cookie.title })).toBeVisible();
          await expectAccessible(page, `${locale} cookie card`);
          const customize = page.getByRole('button', { name: cookie.customize, exact: true });
          await customize.click();
          await expect(customize).toHaveAttribute('aria-expanded', 'true');
          await expect(page.getByRole('checkbox', { name: cookie.analytics })).toBeVisible();
          await expectAccessible(page, `${locale} cookie options`);
        }
      });

      test('the open menu, its submenus and the language menu pass axe', async ({ page, site }) => {
        await at(page, site.pathFor(site.locales[0], 'home'));
        await rejectCookies(page, site);
        for (const locale of site.locales) {
          const t = site.messages(locale).accessibility;
          await at(page, site.pathFor(locale, 'home'));
          const banner = page.getByRole('banner');
          const expectGroupsVisible = async (
            within: ReturnType<Page['locator']>,
            labels: ReturnType<Site['menuLabels']>,
          ) => {
            for (const name of Object.values(labels.groups)) {
              const list = within.getByRole('list', { name, exact: true });
              await expect(list).toBeVisible();
              const links = await list.getByRole('link').all();
              expect(links.length, `${locale} ${labels.label} ${name} links`).toBeGreaterThan(0);
              for (const link of links) await expect(link).toBeVisible();
            }
          };
          if (device === 'phone') {
            await banner.getByRole('button', { name: t.openMenu, exact: true }).click();
            const drawer = page.getByRole('dialog', { name: t.mobileNavigation });
            await expect(drawer).toBeVisible();
            await expectAccessible(page, `${locale} menu drawer`);
            for (const menu of site.navMenus) {
              const labels = site.menuLabels(locale, menu);
              await drawer.getByText(labels.label, { exact: true }).click();
              await expectGroupsVisible(drawer, labels);
              await expectAccessible(page, `${locale} ${labels.label} drawer group`);
            }
          } else {
            const nav = banner.getByRole('navigation', { name: t.mainNavigation });
            for (const menu of site.navMenus) {
              const labels = site.menuLabels(locale, menu);
              const trigger = nav.getByRole('button', { name: labels.label, exact: true });
              await trigger.click();
              await expect(trigger).toHaveAttribute('aria-expanded', 'true');
              await expectGroupsVisible(nav, labels);
              await expectAccessible(page, `${locale} ${labels.label} submenu`);
              await page.keyboard.press('Escape');
              await expect(trigger).toHaveAttribute('aria-expanded', 'false');
            }
          }
          const other = site.locales.find((code): boolean => code !== locale);
          if (!other) continue;
          const trigger = banner
            .getByLabel(t.language.replace('{language}', site.localeTable[locale].name), {
              exact: true,
            })
            .filter({ visible: true });
          await trigger.click();
          await expect(
            page.getByRole('link', { name: site.localeTable[other].name, exact: true }),
          ).toBeVisible();
          await expectAccessible(page, `${locale} language menu`);
        }
      });

      test('the inquiry form with validation errors passes axe', async ({ page, site }) => {
        await at(page, site.pathFor(site.locales[0], 'home'));
        await rejectCookies(page, site);
        for (const locale of site.locales) {
          const f = site.messages(locale).inquiry.form;
          await at(page, site.pathFor(locale, 'contact'));
          const email = page.getByLabel(f.email, { exact: true });
          await email.fill('not-an-email');
          await email.blur();
          await expect(page.getByText(f.errors.email.invalid, { exact: true })).toBeVisible();
          await expectAccessible(page, `${locale} inquiry blur error`);
          await page.getByRole('button', { name: f.submit, exact: true }).click();
          await expect(page.getByText(f.errors.fullName.required, { exact: true })).toBeVisible();
          await expect(page.getByText(f.errors.email.invalid, { exact: true })).toBeVisible();
          await expectAccessible(page, `${locale} inquiry errors`);
        }
      });
    });

test('inquiry form toggles aria-describedby and clears error text on recovery', async ({
  page,
  site,
}) => {
  await page.goto(site.pathFor(site.locales[0], 'home'));
  await rejectCookies(page, site);
  for (const locale of site.locales) {
    const f = site.messages(locale).inquiry.form;
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(site.pathFor(locale, 'contact'));

    const fullName = page.getByLabel(f.fullName, { exact: true });
    const email = page.getByLabel(f.email, { exact: true });
    const message = page.getByLabel(`${f.message} (${f.optional})`, { exact: true });
    const fullNameError = page.locator('#fullName-error');
    const emailError = page.locator('#email-error');
    const messageError = page.locator('#message-error');
    const submit = page.getByRole('button', { name: f.submit, exact: true });

    // Initial state: no error IDs bound in aria-describedby; message keeps its hint.
    await expect(fullName).not.toHaveAttribute('aria-describedby');
    await expect(email).not.toHaveAttribute('aria-describedby');
    await expect(message).toHaveAttribute('aria-describedby', 'message-hint');
    await expect(fullNameError).toBeHidden();
    await expect(fullNameError).toHaveText('');
    await expect(emailError).toBeHidden();
    await expect(emailError).toHaveText('');
    await expect(messageError).toBeHidden();
    await expect(messageError).toHaveText('');

    // Trigger validation errors on all three fields.
    await email.fill('not-an-email');
    const maxMessageLength = Number(await message.getAttribute('maxlength'));
    await message.evaluate((el) => el.removeAttribute('maxlength'));
    await message.fill('x'.repeat(maxMessageLength + 1));
    await submit.click();

    await expect(fullName).toHaveAttribute('aria-invalid', 'true');
    await expect(fullName).toHaveAttribute('aria-describedby', 'fullName-error');
    await expect(fullNameError).toBeVisible();
    await expect(fullNameError).toHaveText(f.errors.fullName.required);

    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(email).toHaveAttribute('aria-describedby', 'email-error');
    await expect(emailError).toBeVisible();
    await expect(emailError).toHaveText(f.errors.email.invalid);

    await expect(message).toHaveAttribute('aria-invalid', 'true');
    await expect(message).toHaveAttribute('aria-describedby', 'message-hint message-error');
    await expect(messageError).toBeVisible();
    await expect(messageError).toHaveText(f.errors.message.tooLong);

    // Repeated invalid submission must not duplicate tokens in aria-describedby.
    await submit.click();
    await expect(fullName).toHaveAttribute('aria-describedby', 'fullName-error');
    await expect(email).toHaveAttribute('aria-describedby', 'email-error');
    await expect(message).toHaveAttribute('aria-describedby', 'message-hint message-error');

    // Recover fullName and message while keeping email invalid.
    await fullName.fill('Jane Doe');
    await message.fill('Valid inquiry message');
    await submit.click();

    await expect(fullName).not.toHaveAttribute('aria-invalid');
    await expect(fullName).not.toHaveAttribute('aria-describedby');
    await expect(fullNameError).toBeHidden();
    await expect(fullNameError).toHaveText('');

    await expect(message).not.toHaveAttribute('aria-invalid');
    await expect(message).toHaveAttribute('aria-describedby', 'message-hint');
    await expect(messageError).toBeHidden();
    await expect(messageError).toHaveText('');

    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(email).toHaveAttribute('aria-describedby', 'email-error');
    await expect(emailError).toBeVisible();
    await expect(emailError).toHaveText(f.errors.email.invalid);
  }
});

test('inquiry form keeps #submit-helper and #draft-error live regions mounted in the accessibility tree', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  const controllableWidgetScript = `window.turnstile={render(el,options){window.__turnstileOptions=options;el.style.display='block';el.style.width='300px';options.callback('fixture-token');return 'fixture-widget';},reset(){}};`;
  await page.route(
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: controllableWidgetScript,
      }),
  );

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('Accessibility.enable');

  const axLiveNode = async (selector: string) => {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) return null;
    const { node } = await cdp.send('DOM.describeNode', { nodeId });
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const axNode = nodes.find((entry) => entry.backendDOMNodeId === node.backendNodeId);
    if (!axNode) return null;
    const live = axNode.properties?.find((prop) => prop.name === 'live')?.value?.value;
    return {
      role: axNode.role?.value,
      ignored: Boolean(axNode.ignored),
      live: typeof live === 'string' ? live : null,
    };
  };

  const liveRegionBox = (selector: string) =>
    page.locator(selector).evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        hidden: (el as HTMLElement).hidden,
        display: style.display,
        marginTop: style.marginTop,
        height: rect.height,
      };
    });

  await page.goto(site.pathFor(site.locales[0], 'home'));
  await rejectCookies(page, site);

  for (const locale of site.locales) {
    const f = site.messages(locale).inquiry.form;
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(site.pathFor(locale, 'contact'));

    const submit = page.locator('[data-submit]');
    const submitHelper = page.locator('#submit-helper');

    // No draft, Turnstile ready: #submit-helper is mounted in AX tree with collapsed spacing.
    await expect(submit).toBeEnabled();
    await expect(submit).not.toHaveAttribute('aria-describedby');
    await expect(submitHelper).toHaveText('');
    expect(await liveRegionBox('#submit-helper'), `${locale} empty submit-helper box`).toEqual({
      hidden: false,
      display: 'block',
      marginTop: '0px',
      height: 0,
    });
    expect(await axLiveNode('#submit-helper'), `${locale} empty submit-helper AX`).toEqual({
      role: 'status',
      ignored: false,
      live: 'polite',
    });

    if (f.draft) {
      await expect(page.locator('[data-draft-notice]')).toBeHidden();
      const hiddenDraftAx = await axLiveNode('#draft-error');
      expect(
        hiddenDraftAx === null || hiddenDraftAx.ignored,
        `${locale} #draft-error hidden while no draft exists`,
      ).toBe(true);
    }

    // Populating #submit-helper attaches aria-describedby when helper copy is non-empty;
    // an empty configured helper omits aria-describedby while keeping #submit-helper in AX.
    await page.evaluate(() =>
      (window as unknown as { __turnstileOptions: Record<string, () => void> }).__turnstileOptions[
        'expired-callback'
      ]!(),
    );
    await expect(submit).toBeDisabled();
    await expect(page.locator('[data-verification-status]')).toHaveText(f.turnstile.expired);
    if (f.submitHelper.verificationExpired) {
      await expect(submit).toHaveAttribute('aria-describedby', 'submit-helper');
    } else {
      await expect(submit).not.toHaveAttribute('aria-describedby');
      expect(
        await liveRegionBox('#submit-helper'),
        `${locale} empty expired submit-helper box`,
      ).toEqual({
        hidden: false,
        display: 'block',
        marginTop: '0px',
        height: 0,
      });
    }
    await expect(submitHelper).toHaveText(f.submitHelper.verificationExpired);
    expect(await axLiveNode('#submit-helper'), `${locale} expired submit-helper AX`).toEqual({
      role: 'status',
      ignored: false,
      live: 'polite',
    });

    await page.evaluate(() =>
      (
        window as unknown as { __turnstileOptions: { callback: (token: string) => void } }
      ).__turnstileOptions.callback('fixture-token'),
    );
    await expect(submit).toBeEnabled();
    await expect(submit).not.toHaveAttribute('aria-describedby');
    await expect(submitHelper).toHaveText('');
    expect(await axLiveNode('#submit-helper'), `${locale} cleared submit-helper AX`).toEqual({
      role: 'status',
      ignored: false,
      live: 'polite',
    });

    // Pending submission keeps #submit-helper mounted and empty without stale aria-describedby.
    await request.post(controlURL, { data: { delay: 800 } });
    try {
      await page.getByLabel(f.fullName, { exact: true }).fill('Clara Mendoza');
      await page.getByLabel(f.email, { exact: true }).fill('clara.mendoza@northstar.test');
      await page
        .getByLabel(`${f.message} (${f.optional})`, { exact: true })
        .fill('Checking pending live region state.');
      await submit.click();

      await expect(page.locator('[data-inquiry-form]')).toHaveAttribute('aria-busy', 'true');
      await expect(submit).not.toHaveAttribute('aria-describedby');
      await expect(submitHelper).toHaveText('');
      expect(await liveRegionBox('#submit-helper'), `${locale} pending submit-helper box`).toEqual({
        hidden: false,
        display: 'block',
        marginTop: '0px',
        height: 0,
      });
      expect(await axLiveNode('#submit-helper'), `${locale} pending submit-helper AX`).toEqual({
        role: 'status',
        ignored: false,
        live: 'polite',
      });
      await expect(page.locator('[data-inquiry-form]')).toHaveAttribute('aria-busy', 'false');
    } finally {
      await request.post(controlURL, { data: { delay: 0 } });
    }

    if (!f.draft) continue;

    // Restored draft: #draft-error is mounted in AX tree BEFORE any discard failure.
    await page.evaluate(() => {
      sessionStorage.setItem(
        'inquiry-draft',
        JSON.stringify({
          fullName: 'Clara Mendoza',
          email: 'clara.mendoza@northstar.test',
          message: 'Restored draft message.',
        }),
      );
    });
    await page.reload();

    const notice = page.locator('[data-draft-notice]');
    const draftError = page.locator('#draft-error');
    const discard = page.locator('[data-draft-discard]');

    await expect(notice).toBeVisible();
    await expect(discard).not.toHaveAttribute('aria-describedby');
    await expect(draftError).toHaveText('');
    expect(await liveRegionBox('#draft-error'), `${locale} empty draft-error box`).toEqual({
      hidden: false,
      display: 'block',
      marginTop: '0px',
      height: 0,
    });
    expect(await axLiveNode('#draft-error'), `${locale} pre-error draft-error AX`).toEqual({
      role: 'alert',
      ignored: false,
      live: 'assertive',
    });

    // Trigger discard failure: populates alert and attaches aria-describedby on discard button.
    await page.evaluate(() => {
      const w = window as unknown as { __origRemoveItem?: typeof Storage.prototype.removeItem };
      w.__origRemoveItem = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key: string) {
        if (this === window.sessionStorage && key === 'inquiry-draft') {
          throw new DOMException('Storage removal denied', 'SecurityError');
        }
        return w.__origRemoveItem!.call(this, key);
      };
    });
    await discard.click();

    await expect(draftError).toHaveText(
      `${f.statusPrefix.error} ${f.draft.discardFailed ?? f.draft.discard}`,
    );
    await expect(discard).toHaveAttribute('aria-describedby', 'draft-error');
    await expect(discard).toBeFocused();
    expect(await axLiveNode('#draft-error'), `${locale} failed draft-error AX`).toEqual({
      role: 'alert',
      ignored: false,
      live: 'assertive',
    });

    // Retry succeeds: notice hides, #draft-error leaves AX tree, aria-describedby clears.
    await page.evaluate(() => {
      const w = window as unknown as { __origRemoveItem?: typeof Storage.prototype.removeItem };
      if (w.__origRemoveItem) {
        Storage.prototype.removeItem = w.__origRemoveItem;
        delete w.__origRemoveItem;
      }
    });
    await page.keyboard.press('Enter');

    await expect(notice).toBeHidden();
    await expect(draftError).toHaveText('');
    await expect(discard).not.toHaveAttribute('aria-describedby');
    const clearedDraftAx = await axLiveNode('#draft-error');
    expect(
      clearedDraftAx === null || clearedDraftAx.ignored,
      `${locale} #draft-error hidden after discard succeeds`,
    ).toBe(true);
  }
});

// The check above is only worth something if it fails: a field that loses its label and
// text that loses its contrast must both be reported.
test('axe reports a field without a label and text without contrast', async ({ page, site }) => {
  const locale = site.locales[0];
  const f = site.messages(locale).inquiry.form;
  await page.goto(site.pathFor(locale, 'contact'));
  await rejectCookies(page, site);
  await page.evaluate(() => window.scrollTo(0, 0));
  expect(await violatedRules(page)).toEqual([]);
  const field = page.getByLabel(f.fullName, { exact: true });
  await field.evaluate((input) => {
    for (const label of (input as HTMLInputElement).labels ?? []) label.remove();
    input.removeAttribute('aria-label');
    input.removeAttribute('aria-labelledby');
  });
  // Pale grey on the light theme's near-white page: about 1.3:1, far below 4.5:1.
  await page
    .getByRole('heading', { level: 1 })
    .evaluate((heading) => heading.style.setProperty('color', '#e5e5e5'));
  const rules = await violatedRules(page);
  expect(rules).toContain('label');
  expect(rules).toContain('color-contrast');
});

for (const theme of themes) {
  test.describe(`control borders and non-text contrast, ${theme} theme`, () => {
    test.use({ viewport: { width: 1280, height: 800 }, colorScheme: theme });
    test.beforeEach(async ({ page }) => {
      await installColorProbe(page);
      await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
    });

    test('--control-border meets >= 3:1 contrast on all surfaces and scales in prefers-contrast', async ({
      page,
      site,
    }) => {
      await page.goto(site.pathFor(site.locales[0], 'home'));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

      const tokens = await page.evaluate(() => {
        const s = getComputedStyle(document.documentElement);
        return {
          controlBorder: s.getPropertyValue('--control-border').trim(),
          foreground: s.getPropertyValue('--foreground').trim(),
          background: s.getPropertyValue('--background').trim(),
          card: s.getPropertyValue('--card').trim(),
          popover: s.getPropertyValue('--popover').trim(),
          muted: s.getPropertyValue('--muted').trim(),
        };
      });

      for (const surface of ['background', 'card', 'popover', 'muted'] as const) {
        const ratio = await measureContrast(page, tokens.controlBorder, tokens[surface]);
        expect(ratio, `${theme} --control-border vs --${surface}`).toBeGreaterThanOrEqual(3);
      }

      // Skip link renders a 2px --control-border border on focus.
      const skipLink = page.locator('.skip-link');
      await skipLink.focus();
      const skipStyles = await skipLink.evaluate((el) => {
        const s = getComputedStyle(el);
        return {
          borderTopWidth: s.borderTopWidth,
          borderTopStyle: s.borderTopStyle,
          borderTopColor: s.borderTopColor,
        };
      });
      expect(skipStyles.borderTopWidth).toBe('2px');
      expect(skipStyles.borderTopStyle).toBe('solid');
      const skipRatio = await measureContrast(page, skipStyles.borderTopColor, tokens.background);
      expect(skipRatio, `${theme} .skip-link border vs --background`).toBeGreaterThanOrEqual(3);

      // prefers-contrast: more maps --control-border to --foreground in both themes.
      await page.emulateMedia({ contrast: 'more' });
      const highContrast = await page.evaluate(() => {
        const s = getComputedStyle(document.documentElement);
        return {
          controlBorder: s.getPropertyValue('--control-border').trim(),
          foreground: s.getPropertyValue('--foreground').trim(),
        };
      });
      const hcRatio = await measureContrast(page, highContrast.controlBorder, tokens.background);
      const fgRatio = await measureContrast(page, highContrast.foreground, tokens.background);
      expect(hcRatio).toBeCloseTo(fgRatio, 2);
    });

    test('outline buttons, cookie customize chevron, and theme switcher borders pass checks', async ({
      page,
      site,
    }) => {
      const locale = site.locales[0];
      const { cookie } = site.messages(locale);
      await page.goto(site.pathFor(locale, 'home'));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

      // Cookie banner outline buttons meet >= 3:1 contrast against --popover.
      const bannerBg = await page
        .locator('.cookie-banner')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      const cookieOutlines = page.locator('.cookie-banner .button.outline');
      const count = await cookieOutlines.count();
      expect(count).toBeGreaterThanOrEqual(3);
      for (let i = 0; i < count; i++) {
        const btn = cookieOutlines.nth(i);
        if (!(await btn.isVisible())) continue;
        const borderColor = await btn.evaluate((el) => getComputedStyle(el).borderTopColor);
        const ratio = await measureContrast(page, borderColor, bannerBg);
        expect(ratio, `${theme} cookie .button.outline[${i}]`).toBeGreaterThanOrEqual(3);
      }

      // Expanded cookie-customize shows --foreground border and rotated chevron on desktop.
      const customize = page.getByRole('button', { name: cookie.customize, exact: true });
      const chevron = customize.locator('> .chevron');
      await expect(chevron).toBeVisible();
      await customize.click();
      await expect(customize).toHaveAttribute('aria-expanded', 'true');
      await expect(async () => {
        const expanded = await customize.evaluate((el) => {
          const btnStyle = getComputedStyle(el);
          const rootStyle = getComputedStyle(document.documentElement);
          const svg = el.querySelector('.chevron')!;
          return {
            borderColor: btnStyle.borderTopColor,
            foreground: rootStyle.getPropertyValue('--foreground').trim(),
            chevronRotate: getComputedStyle(svg).rotate,
          };
        });
        const expandedRatio = await measureContrast(page, expanded.borderColor, bannerBg);
        const fgRatio = await measureContrast(page, expanded.foreground, bannerBg);
        expect(expandedRatio).toBeCloseTo(fgRatio, 2);
        expect(expanded.chevronRotate).toBe('180deg');
      }).toPass();

      // Theme switcher uses real CSS borders, no ring box-shadow, and keeps 40x40 buttons.
      const switcher = page.locator('.theme-switcher');
      const switcherStyles = await switcher.evaluate((el) => {
        const s = getComputedStyle(el);
        const buttons = [...el.querySelectorAll('button')].map((b) => {
          const bs = getComputedStyle(b);
          const rect = b.getBoundingClientRect();
          return {
            pressed: b.getAttribute('aria-pressed'),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            borderWidth: bs.borderTopWidth,
            borderStyle: bs.borderTopStyle,
            borderColor: bs.borderTopColor,
            boxShadow: bs.boxShadow,
          };
        });
        return {
          borderWidth: s.borderTopWidth,
          borderStyle: s.borderTopStyle,
          borderColor: s.borderTopColor,
          boxShadow: s.boxShadow,
          buttons,
        };
      });
      expect(switcherStyles.borderWidth).toBe('1px');
      expect(switcherStyles.borderStyle).toBe('solid');
      expect(switcherStyles.boxShadow).toBe('none');
      const bg = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
      );
      expect(await measureContrast(page, switcherStyles.borderColor, bg)).toBeGreaterThanOrEqual(3);
      for (const b of switcherStyles.buttons) {
        expect(b.width).toBe(40);
        expect(b.height).toBe(40);
        expect(b.borderWidth).toBe('1px');
        expect(b.borderStyle).toBe('solid');
        if (b.pressed === 'true') {
          expect(await measureContrast(page, b.borderColor, bg)).toBeGreaterThanOrEqual(3);
        }
      }

      // /404 outline button meets >= 3:1 contrast on desktop and mobile.
      const missing = `${site.pathFor(locale, 'home').replace(/\/$/, '')}/no-such-page`;
      await page.goto(missing);
      for (const vp of [
        { width: 1280, height: 800 },
        { width: 375, height: 812 },
      ]) {
        await page.setViewportSize(vp);
        const outlineBtn = page.locator('.not-found-actions .button.outline').first();
        await expect(outlineBtn).toBeVisible();
        const borderColor = await outlineBtn.evaluate((el) => getComputedStyle(el).borderTopColor);
        const ratio = await measureContrast(page, borderColor, bg);
        expect(
          ratio,
          `${theme} /404 .button.outline at ${vp.width}x${vp.height}`,
        ).toBeGreaterThanOrEqual(3);
      }
    });
  });
}

test('forced-colors: active preserves theme switcher and expanded cookie-customize borders', async ({
  page,
  site,
}) => {
  const locale = site.locales[0];
  const { cookie } = site.messages(locale);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto(site.pathFor(locale, 'home'));

  const switcher = page.locator('.theme-switcher');
  const pressed = switcher.locator("button[aria-pressed='true']");
  const customize = page.getByRole('button', { name: cookie.customize, exact: true });
  await customize.click();
  await expect(customize).toHaveAttribute('aria-expanded', 'true');

  const styles = await page.evaluate(() => {
    const sw = getComputedStyle(document.querySelector('.theme-switcher')!);
    const active = getComputedStyle(
      document.querySelector(".theme-switcher button[aria-pressed='true']")!,
    );
    const cust = getComputedStyle(
      document.querySelector(".cookie-customize[aria-expanded='true']")!,
    );
    return {
      switcherBorderWidth: sw.borderTopWidth,
      switcherBorderStyle: sw.borderTopStyle,
      switcherBorderColor: sw.borderTopColor,
      activeBorderWidth: active.borderTopWidth,
      activeBorderStyle: active.borderTopStyle,
      activeBorderColor: active.borderTopColor,
      activeBackground: active.backgroundColor,
      activeColor: active.color,
      customizeBorderWidth: cust.borderTopWidth,
      customizeBorderStyle: cust.borderTopStyle,
      customizeBorderColor: cust.borderTopColor,
    };
  });

  expect(styles.switcherBorderWidth).toBe('1px');
  expect(styles.switcherBorderStyle).toBe('solid');
  expect(styles.activeBorderWidth).toBe('1px');
  expect(styles.activeBorderStyle).toBe('solid');
  expect(styles.activeBackground).not.toBe('rgba(0, 0, 0, 0)');
  expect(styles.activeColor).not.toBe(styles.activeBackground);
  expect(styles.customizeBorderWidth).toBe('1px');
  expect(styles.customizeBorderStyle).toBe('solid');
  await expect(pressed).toBeVisible();
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`cookie-customize chevron expands and collapses cleanly (${reducedMotion})`, async ({
    page,
    site,
  }) => {
    const locale = site.locales[0];
    const { cookie } = site.messages(locale);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ reducedMotion });
    await page.goto(site.pathFor(locale, 'home'));

    const customize = page.getByRole('button', { name: cookie.customize, exact: true });
    const chevron = customize.locator('> .chevron');
    await expect(chevron).toBeVisible();

    const readState = () =>
      customize.evaluate((el) => {
        const svg = el.querySelector('.chevron')!;
        const style = getComputedStyle(svg);
        const btnRect = el.getBoundingClientRect();
        return {
          expanded: el.getAttribute('aria-expanded'),
          rotate: style.rotate,
          transitionDuration: style.transitionDuration,
          width: Math.round(btnRect.width),
          height: Math.round(btnRect.height),
        };
      });

    const initial = await readState();
    expect(initial.expanded).toBe('false');
    expect(['none', '0deg']).toContain(initial.rotate);
    const durationSec = Number.parseFloat(initial.transitionDuration);
    if (reducedMotion === 'reduce') {
      expect(durationSec).toBeLessThanOrEqual(0.0001);
    } else {
      expect(durationSec).toBeCloseTo(0.15, 3);
    }

    // Expand: pre-trigger -> settled 180deg without button size shift.
    await customize.click();
    await expect(customize).toHaveAttribute('aria-expanded', 'true');
    await expect(async () => {
      const state = await readState();
      expect(state.rotate).toBe('180deg');
      expect(state.width).toBe(initial.width);
      expect(state.height).toBe(initial.height);
    }).toPass();

    // Collapse: expanded -> settled 0deg/none without button size shift.
    await customize.click();
    await expect(customize).toHaveAttribute('aria-expanded', 'false');
    await expect(async () => {
      const state = await readState();
      expect(['none', '0deg']).toContain(state.rotate);
      expect(state.width).toBe(initial.width);
      expect(state.height).toBe(initial.height);
    }).toPass();
  });
}
test('inquiry form status banner shows focus-visible outline in default and forced-colors modes', async ({
  page,
  request,
  controlURL,
  site,
}) => {
  await request.post(controlURL, { data: { reset: true } });
  const locale = site.locales[0];
  const f = site.messages(locale).inquiry.form;
  await page.goto(site.pathFor(locale, 'contact'));
  await rejectCookies(page, site);

  await page.getByLabel(f.fullName, { exact: true }).fill('Keyboard Buyer');
  await page.getByLabel(f.email, { exact: true }).fill('keyboard+focus@example.test');
  const submit = page.getByRole('button', { name: f.submit, exact: true });
  await expect(submit).toBeEnabled();

  // Trigger submission via keyboard so Chromium keeps keyboard focus-visible modality.
  await submit.focus();
  await page.keyboard.press('Enter');

  const status = page.locator('[data-form-status]');
  await expect(status).toHaveAttribute('data-state', 'success');
  await expect(status).toContainText('INQ-');
  await expect(status).toBeFocused();

  const readFocusOutline = () =>
    status.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        focusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
      };
    });

  const defaultOutline = await readFocusOutline();
  expect(defaultOutline.focusVisible).toBe(true);
  expect(defaultOutline.outlineStyle).toBe('solid');
  expect(parseFloat(defaultOutline.outlineWidth)).toBeGreaterThanOrEqual(2);
  expect(defaultOutline.outlineOffset).toBe('2px');

  await page.emulateMedia({ forcedColors: 'active' });
  await status.evaluate((el) => {
    (el as HTMLElement).blur();
    (el as HTMLElement).focus();
  });
  await expect(status).toBeFocused();

  const forcedColorsOutline = await readFocusOutline();
  expect(forcedColorsOutline.focusVisible).toBe(true);
  expect(forcedColorsOutline.outlineStyle).toBe('solid');
  expect(forcedColorsOutline.outlineWidth).toBe('3px');
});

test('cookie banner DOM order matches visual order and forward Tab sequence on first visit and reopen', async ({
  page,
  site,
}) => {
  const locale = site.locales[0];
  const { cookie } = site.messages(locale);
  await page.goto(site.pathFor(locale, 'home'));
  const banner = page.getByRole('region', { name: cookie.title });
  await expect(banner).toBeVisible();
  const customize = banner.getByRole('button', { name: cookie.customize, exact: true });
  const reject = banner.getByRole('button', { name: cookie.rejectAll, exact: true });
  const accept = banner.getByRole('button', { name: cookie.acceptAll, exact: true });

  expect(await customize.evaluate((el) => getComputedStyle(el).order)).toBe('0');
  const [cBox, rBox, aBox] = await Promise.all([
    customize.boundingBox(),
    reject.boundingBox(),
    accept.boundingBox(),
  ]);
  expect(cBox).not.toBeNull();
  expect(rBox).not.toBeNull();
  expect(aBox).not.toBeNull();
  expectVisualReadingOrder(cBox!, rBox!, `${locale} customize -> reject`);
  expectVisualReadingOrder(rBox!, aBox!, `${locale} reject -> accept`);

  // First visit: forward Tab moves Customize -> Reject all -> Allow all, and dismissal focuses #main-content.
  await customize.focus();
  await page.keyboard.press('Tab');
  await expect(reject).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(accept).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(banner).toBeHidden();
  await expect(page.locator('#main-content')).toBeFocused();

  // Reopen from footer: Customize is focused first, forward Tab reaches Reject all and Allow all,
  // and closing returns focus to the footer trigger.
  const trigger = page.getByRole('button', { name: cookie.settings, exact: true });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(banner).toBeVisible();
  await expect(customize).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(reject).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(accept).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(banner).toBeHidden();
  await expect(trigger).toBeFocused();
});

const cookieLayoutViewports = [
  { width: 320, height: 256 },
  { width: 640, height: 800 },
  { width: 840, height: 800 },
  { width: 960, height: 800 },
  { width: 1280, height: 800 },
] as const;

type CookieTextMode = 'normal' | 'resize200' | 'spacing';
const cookieTextModes: readonly CookieTextMode[] = ['normal', 'resize200', 'spacing'];

const wcagTextSpacingCss = `
  * {
    line-height: 1.5 !important;
    letter-spacing: 0.12em !important;
    word-spacing: 0.16em !important;
  }
  p {
    margin-bottom: 2em !important;
  }
`;

function expectVisualReadingOrder(
  first: { x: number; y: number; width: number; height: number },
  second: { x: number; y: number; width: number; height: number },
  label: string,
) {
  const onLaterRow = first.y + first.height <= second.y + 1;
  const sameRowToLeft =
    Math.abs(first.y - second.y) < Math.max(first.height, second.height) &&
    first.x + first.width <= second.x + 1;
  expect(
    onLaterRow || sameRowToLeft,
    `${label} visual reading order (${JSON.stringify(first)} -> ${JSON.stringify(second)})`,
  ).toBe(true);
}

async function assertControlReachable(
  page: Page,
  banner: Locator,
  control: Locator,
  label: string,
  viewportWidth: number,
) {
  await expect(control, `${label} visible`).toBeVisible();
  await control.scrollIntoViewIfNeeded();
  const [bannerBox, controlBox] = await Promise.all([banner.boundingBox(), control.boundingBox()]);
  expect(bannerBox, `${label} banner box`).not.toBeNull();
  expect(controlBox, `${label} control box`).not.toBeNull();
  expect(controlBox!.width, `${label} positive width`).toBeGreaterThan(0);
  expect(controlBox!.height, `${label} positive height`).toBeGreaterThan(0);
  expect(controlBox!.x, `${label} inside card left`).toBeGreaterThanOrEqual(bannerBox!.x - 0.5);
  expect(controlBox!.x + controlBox!.width, `${label} inside card right`).toBeLessThanOrEqual(
    bannerBox!.x + bannerBox!.width + 0.5,
  );
  expect(controlBox!.x + controlBox!.width, `${label} inside viewport right`).toBeLessThanOrEqual(
    viewportWidth + 0.5,
  );

  const hit = await control.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const target = document.elementFromPoint(cx, cy);
    return {
      ok: target !== null && (target === el || el.contains(target)),
      targetTag: target?.tagName ?? null,
      targetClass: target?.className ?? null,
    };
  });
  expect(hit.ok, `${label} pointer hit-test (got ${hit.targetTag}.${hit.targetClass})`).toBe(true);
}

async function assertBannerLayoutAndInteractions(
  page: Page,
  cookie: {
    title: string;
    customize: string;
    rejectAll: string;
    acceptAll: string;
    saveChoices: string;
    analytics: string;
    advertising: string;
  },
  viewport: { width: number; height: number },
  mode: CookieTextMode,
  contextLabel: string,
  checkCompactSingleRow: boolean,
) {
  const banner = page.getByRole('region', { name: cookie.title });
  await expect(banner, `${contextLabel} banner visible`).toBeVisible();

  const customize = banner.locator('[data-consent-customize]');
  const reject = banner.locator('[data-consent-reject]');
  const accept = banner.locator('[data-consent-accept]');
  const save = banner.locator('[data-consent-save]');
  const analytics = banner.getByRole('checkbox', { name: cookie.analytics, exact: true });
  const advertising = banner.getByRole('checkbox', { name: cookie.advertising, exact: true });

  await expect(customize).toHaveAccessibleName(cookie.customize);
  await expect(reject).toHaveAccessibleName(cookie.rejectAll);
  await expect(accept).toHaveAccessibleName(cookie.acceptAll);

  const checkOverflow = async (phase: string) => {
    const metrics = await banner.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const scrollWithBanner = document.documentElement.scrollWidth;
      const prevHidden = (el as HTMLElement).hidden;
      const prevDisplay = (el as HTMLElement).style.display;
      (el as HTMLElement).style.setProperty('display', 'none', 'important');
      const scrollWithoutBanner = document.documentElement.scrollWidth;
      (el as HTMLElement).style.display = prevDisplay;
      (el as HTMLElement).hidden = prevHidden;
      return {
        bannerScrollWidth: el.scrollWidth,
        bannerClientWidth: el.clientWidth,
        bannerLeft: rect.left,
        bannerRight: rect.right,
        viewportWidth: window.innerWidth,
        scrollWithBanner,
        scrollWithoutBanner,
      };
    });
    expect(
      metrics.bannerScrollWidth,
      `${contextLabel} (${phase}) .cookie-banner scrollWidth <= clientWidth`,
    ).toBeLessThanOrEqual(metrics.bannerClientWidth);
    expect(
      metrics.bannerLeft,
      `${contextLabel} (${phase}) .cookie-banner left >= 0`,
    ).toBeGreaterThanOrEqual(-0.5);
    expect(
      metrics.bannerRight,
      `${contextLabel} (${phase}) .cookie-banner right <= viewport`,
    ).toBeLessThanOrEqual(metrics.viewportWidth + 0.5);
    expect(
      metrics.scrollWithBanner,
      `${contextLabel} (${phase}) cookie banner must not cause page horizontal overflow`,
    ).toBeLessThanOrEqual(Math.max(metrics.viewportWidth, metrics.scrollWithoutBanner));
  };

  await checkOverflow('collapsed');

  const [cBox, rBox, aBox] = await Promise.all([
    customize.boundingBox(),
    reject.boundingBox(),
    accept.boundingBox(),
  ]);
  expect(cBox, `${contextLabel} customize box`).not.toBeNull();
  expect(rBox, `${contextLabel} reject box`).not.toBeNull();
  expect(aBox, `${contextLabel} accept box`).not.toBeNull();
  expectVisualReadingOrder(cBox!, rBox!, `${contextLabel} customize -> reject`);
  expectVisualReadingOrder(rBox!, aBox!, `${contextLabel} reject -> accept`);

  if (checkCompactSingleRow && mode === 'normal' && viewport.width === 1280) {
    expect(
      Math.abs(cBox!.y - rBox!.y),
      `${contextLabel} compact single-row customize/reject vertical alignment`,
    ).toBeLessThan(Math.max(cBox!.height, rBox!.height));
    expect(
      Math.abs(rBox!.y - aBox!.y),
      `${contextLabel} compact single-row reject/accept vertical alignment`,
    ).toBeLessThan(Math.max(rBox!.height, aBox!.height));
    expect(
      cBox!.x + cBox!.width,
      `${contextLabel} compact single-row customize < reject`,
    ).toBeLessThan(rBox!.x);
    expect(
      rBox!.x + rBox!.width,
      `${contextLabel} compact single-row reject < accept`,
    ).toBeLessThan(aBox!.x);
  }

  await assertControlReachable(
    page,
    banner,
    customize,
    `${contextLabel} customize`,
    viewport.width,
  );
  await assertControlReachable(page, banner, reject, `${contextLabel} reject`, viewport.width);
  await assertControlReachable(page, banner, accept, `${contextLabel} accept`, viewport.width);

  // Keyboard Tab reachability in DOM/visual order (collapsed).
  await customize.focus();
  await expect(customize, `${contextLabel} focus customize`).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(reject, `${contextLabel} Tab -> reject`).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(accept, `${contextLabel} Tab -> accept`).toBeFocused();

  // Expand choices and verify expanded controls and Tab order.
  await customize.scrollIntoViewIfNeeded();
  await customize.click();
  await expect(customize).toHaveAttribute('aria-expanded', 'true');
  await expect(save).toHaveAccessibleName(cookie.saveChoices);

  await checkOverflow('expanded');
  await assertControlReachable(page, banner, save, `${contextLabel} save`, viewport.width);

  await accept.focus();
  await page.keyboard.press('Tab');
  await expect(analytics, `${contextLabel} Tab -> analytics`).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(advertising, `${contextLabel} Tab -> advertising`).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(save, `${contextLabel} Tab -> save`).toBeFocused();
}

test('cookie banner stays unclipped and reachable across 200% text scaling, SC 1.4.12 text spacing, and viewports', async ({
  page,
  site,
}) => {
  test.setTimeout(90_000);
  const cdp = await page.context().newCDPSession(page);

  for (const mode of cookieTextModes) {
    if (mode === 'resize200') {
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 26 } });
    } else {
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16, fixed: 13 } });
    }

    for (const locale of site.locales) {
      const { cookie } = site.messages(locale);
      const url = site.pathFor(locale, 'home');

      for (const viewport of cookieLayoutViewports) {
        await page.setViewportSize(viewport);
        await page.goto(url);
        if (mode === 'spacing') {
          await page.addStyleTag({ content: wcagTextSpacingCss });
        }
        await assertBannerLayoutAndInteractions(
          page,
          cookie,
          viewport,
          mode,
          `${locale} ${mode} ${viewport.width}x${viewport.height}`,
          false,
        );
      }
    }
  }
});

type CookieCopyOverrides = {
  customize: string;
  rejectAll: string;
  acceptAll: string;
  saveChoices: string;
};

const shortCookieCopy: CookieCopyOverrides = {
  customize: 'Customize',
  rejectAll: 'Reject all',
  acceptAll: 'Allow all',
  saveChoices: 'Save choices',
};

const longCookieCopy: CookieCopyOverrides = {
  customize: 'Configure optional preferences',
  rejectAll: 'Decline all optional cookies',
  acceptAll: 'Accept all optional cookies',
  saveChoices: 'Save selected cookie preferences',
};

async function withIsolatedCookieCopyBuild(
  overridesByLocale: Record<string, CookieCopyOverrides>,
  run: (ctx: {
    url: string;
    cookieByLocale: Record<
      string,
      {
        title: string;
        customize: string;
        rejectAll: string;
        acceptAll: string;
        saveChoices: string;
        analytics: string;
        advertising: string;
      }
    >;
  }) => Promise<void>,
) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'astro-cookie-copy-fixture-'));
  let harness: Awaited<ReturnType<typeof startHarness>> | null = null;
  try {
    for (const name of [
      'src',
      'public',
      'scripts',
      'astro.config.mjs',
      'wrangler.jsonc',
      'tsconfig.json',
    ]) {
      cpSync(resolve('.', name), join(tempRoot, name), { recursive: true });
    }
    writeFileSync(
      join(tempRoot, 'package.json'),
      JSON.stringify({ type: 'module', private: true }),
    );
    symlinkSync(resolve('.', 'node_modules'), join(tempRoot, 'node_modules'), 'dir');

    const cookieByLocale: Record<
      string,
      {
        title: string;
        customize: string;
        rejectAll: string;
        acceptAll: string;
        saveChoices: string;
        analytics: string;
        advertising: string;
      }
    > = {};

    for (const [locale, overrides] of Object.entries(overridesByLocale)) {
      const messagesPath = join(tempRoot, `src/content/${locale}/messages.json`);
      const messages = JSON.parse(readFileSync(messagesPath, 'utf8')) as {
        cookie: {
          title: string;
          customize: string;
          rejectAll: string;
          acceptAll: string;
          saveChoices: string;
          analytics: string;
          advertising: string;
        };
      };
      messages.cookie.customize = overrides.customize;
      messages.cookie.rejectAll = overrides.rejectAll;
      messages.cookie.acceptAll = overrides.acceptAll;
      messages.cookie.saveChoices = overrides.saveChoices;
      writeFileSync(messagesPath, JSON.stringify(messages, null, 2));
      cookieByLocale[locale] = messages.cookie;
    }

    const build = spawnSync(
      process.execPath,
      [resolve('node_modules/astro/bin/astro.mjs'), 'build'],
      {
        cwd: tempRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...testBuildEnv,
          ...testOfflineEnv,
        },
        ...testBuildSpawnOptions,
      },
    );
    expect(build.error).toBeUndefined();
    expect(build.status, `isolated cookie copy build failed:\n${build.stderr}`).toBe(0);

    harness = await startHarness({ port: 0, root: tempRoot });
    await run({ url: harness.url, cookieByLocale });
  } finally {
    if (harness) await harness.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

test('cookie banner keeps short fixture single-row on desktop and wraps longer translated labels without clipping or overflow', async ({
  page,
  site,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'template', 'isolated cookie-copy fixture runs once');
  test.setTimeout(120_000);

  const cdp = await page.context().newCDPSession(page);
  type SiteLocale = (typeof site.locales)[number];
  const verifyShortFixture = async (
    baseUrl: string,
    locale: SiteLocale,
    cookie: {
      title: string;
      customize: string;
      rejectAll: string;
      acceptAll: string;
      saveChoices: string;
      analytics: string;
      advertising: string;
    },
  ) => {
    const desktop = { width: 1280, height: 800 };
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16, fixed: 13 } });
    await page.setViewportSize(desktop);
    await page.goto(`${baseUrl}${site.pathFor(locale, 'home')}`);
    await assertBannerLayoutAndInteractions(
      page,
      cookie,
      desktop,
      'normal',
      `short-copy (${locale}) normal 1280x800`,
      true,
    );
  };

  const verifyLongFixture = async (
    baseUrl: string,
    locale: SiteLocale,
    cookie: {
      title: string;
      customize: string;
      rejectAll: string;
      acceptAll: string;
      saveChoices: string;
      analytics: string;
      advertising: string;
    },
  ) => {
    const homeUrl = `${baseUrl}${site.pathFor(locale, 'home')}`;
    for (const mode of cookieTextModes) {
      if (mode === 'resize200') {
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 26 } });
      } else {
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16, fixed: 13 } });
      }
      for (const viewport of cookieLayoutViewports) {
        await page.setViewportSize(viewport);
        await page.goto(homeUrl);
        if (mode === 'spacing') {
          await page.addStyleTag({ content: wcagTextSpacingCss });
        }
        await assertBannerLayoutAndInteractions(
          page,
          cookie,
          viewport,
          mode,
          `long-copy (${locale}) ${mode} ${viewport.width}x${viewport.height}`,
          false,
        );
      }
    }
  };

  if (site.locales.length >= 2) {
    const [shortLocale, longLocale] = site.locales;
    await withIsolatedCookieCopyBuild(
      Object.fromEntries([
        [shortLocale, shortCookieCopy],
        [longLocale, longCookieCopy],
      ]),
      async ({ url, cookieByLocale }) => {
        await verifyShortFixture(url, shortLocale, cookieByLocale[shortLocale]);
        await verifyLongFixture(url, longLocale, cookieByLocale[longLocale]);
      },
    );
  } else {
    const locale = site.locales[0];
    await withIsolatedCookieCopyBuild(
      { [locale]: shortCookieCopy },
      async ({ url, cookieByLocale }) => {
        await verifyShortFixture(url, locale, cookieByLocale[locale]);
      },
    );
    await withIsolatedCookieCopyBuild(
      { [locale]: longCookieCopy },
      async ({ url, cookieByLocale }) => {
        await verifyLongFixture(url, locale, cookieByLocale[locale]);
      },
    );
  }
});

test('footer columns and cookie settings control stay within visualViewport across 200% text scaling, viewports, and long localized copy', async ({
  browser,
  baseURL,
  site,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({
    baseURL,
    hasTouch: true,
    viewport: { width: 320, height: 568 },
  });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    const setRootFontPx = async (px: number) => {
      await cdp.send('Page.setFontSizes', {
        fontSizes: { standard: px, fixed: Math.round(px * 0.8125) },
      });
    };

    const readFooterMetrics = async () =>
      page.evaluate(() => {
        const vv = window.visualViewport!;
        const footer = document.querySelector<HTMLElement>('.site-footer')!;
        const footerTop = footer.querySelector<HTMLElement>('.footer-top')!;
        const footerColumns = footer.querySelector<HTMLElement>('.footer-columns')!;
        const columns = [...footerColumns.querySelectorAll<HTMLElement>(':scope > div')].map(
          (col) => {
            const r = col.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
          },
        );
        const controls = [...footer.querySelectorAll<HTMLElement>('.footer-link, .footer-title')]
          .filter((el) => getComputedStyle(el).display !== 'none')
          .map((el) => {
            const r = el.getBoundingClientRect();
            const col = el.closest<HTMLElement>('.footer-columns > div');
            const colRect = col?.getBoundingClientRect() ?? null;
            return {
              text: el.textContent?.trim() ?? '',
              isConsentTrigger: el.hasAttribute('data-open-consent'),
              left: r.left,
              right: r.right,
              width: r.width,
              height: r.height,
              columnRight: colRect ? colRect.right : null,
            };
          });
        return {
          rootFontSize: getComputedStyle(document.documentElement).fontSize,
          scrollWidth: document.documentElement.scrollWidth,
          visualViewportWidth: vv.width,
          visualViewportScale: vv.scale,
          footerScrollWidth: footer.scrollWidth,
          footerTopDirection: getComputedStyle(footerTop).flexDirection,
          gridTrackCount: getComputedStyle(footerColumns).gridTemplateColumns.split(' ').length,
          columns,
          controls,
        };
      });

    const assertNoFooterOverflow = async (
      viewport: { width: number; height: number },
      rootPx: number,
      label: string,
      expectedConsentLabel?: string,
    ) => {
      const m = await readFooterMetrics();
      expect(m.rootFontSize, `${label} root font size`).toBe(`${rootPx}px`);
      expect(m.visualViewportWidth, `${label} visualViewport.width`).toBe(viewport.width);
      expect(m.visualViewportScale, `${label} visualViewport.scale`).toBe(1);
      expect(
        m.scrollWidth,
        `${label} documentElement.scrollWidth <= visualViewport.width`,
      ).toBeLessThanOrEqual(m.visualViewportWidth);
      expect(
        m.footerScrollWidth,
        `${label} .site-footer scrollWidth <= visualViewport.width`,
      ).toBeLessThanOrEqual(m.visualViewportWidth);

      const consentControl = m.controls.find((c) => c.isConsentTrigger);
      expect(consentControl, `${label} [data-open-consent] rendered`).toBeDefined();
      if (expectedConsentLabel) {
        expect(consentControl!.text, `${label} [data-open-consent] label`).toBe(
          expectedConsentLabel,
        );
      }

      for (const control of m.controls) {
        expect(control.width, `${label} "${control.text}" width > 0`).toBeGreaterThan(0);
        expect(control.height, `${label} "${control.text}" height > 0`).toBeGreaterThan(0);
        expect(control.left, `${label} "${control.text}" left >= 0`).toBeGreaterThanOrEqual(-0.5);
        expect(
          control.right,
          `${label} "${control.text}" right <= visualViewport.width`,
        ).toBeLessThanOrEqual(m.visualViewportWidth + 0.5);
        if (control.columnRight !== null) {
          expect(
            control.right,
            `${label} "${control.text}" stays inside its column track`,
          ).toBeLessThanOrEqual(control.columnRight + 0.5);
        }
      }
      return m;
    };

    const assertBothBannerStates = async (
      locale: Site['locales'][number],
      viewport: { width: number; height: number },
      rootPx: number,
      label: string,
      expectedConsentLabel?: string,
    ) => {
      const { cookie } = site.messages(locale);
      const banner = page.getByRole('region', { name: cookie.title });
      await expect(banner, `${label} cookie banner visible`).toBeVisible();
      const collapsed = await assertNoFooterOverflow(
        viewport,
        rootPx,
        `${label} (collapsed banner)`,
        expectedConsentLabel,
      );

      const customize = banner.locator('[data-consent-customize]');
      await customize.click();
      await expect(customize).toHaveAttribute('aria-expanded', 'true');
      await assertNoFooterOverflow(
        viewport,
        rootPx,
        `${label} (expanded banner)`,
        expectedConsentLabel,
      );
      return collapsed;
    };

    const tabToFooterConsentTrigger = async (label: string) => {
      const firstFooterLink = page.locator('.footer-columns .footer-link').first();
      await firstFooterLink.focus();

      const maxTabs = await page.evaluate(() => {
        const footerColumns = document.querySelector('.footer-columns');
        if (!footerColumns) return 0;
        const focusables = footerColumns.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        return focusables.length + 1;
      });

      const readFocusState = async () =>
        page.evaluate(() => {
          const footerColumns = document.querySelector('.footer-columns');
          const active = document.activeElement;
          const isConsent =
            active instanceof HTMLElement &&
            active.hasAttribute('data-open-consent') &&
            active.tabIndex >= 0;
          const inFooterColumns = Boolean(
            footerColumns && active && footerColumns.contains(active),
          );
          const isFirstFooterLink = active === footerColumns?.querySelector('.footer-link');
          return { isConsent, inFooterColumns, isFirstFooterLink };
        });

      const initial = await readFocusState();
      let reachedConsent = initial.isConsent;

      if (!reachedConsent) {
        for (let step = 0; step < maxTabs; step += 1) {
          await page.keyboard.press('Tab');
          const state = await readFocusState();
          if (state.isConsent) {
            reachedConsent = true;
            break;
          }
          if (!state.inFooterColumns || state.isFirstFooterLink) {
            break;
          }
        }
      }

      expect(reachedConsent, `${label} Tab reaches [data-open-consent]`).toBe(true);
    };

    for (const locale of site.locales) {
      const { cookie } = site.messages(locale);
      const homeUrl = site.pathFor(locale, 'home');

      // 320x568 at 200% text (32px root): stacks cleanly to 1 column, zero overflow.
      await setRootFontPx(32);
      await page.setViewportSize({ width: 320, height: 568 });
      await page.goto(homeUrl);
      const narrow200 = await assertBothBannerStates(
        locale,
        { width: 320, height: 568 },
        32,
        `${locale} 320x568 @200%`,
        cookie.settings,
      );
      if (narrow200.columns.length >= 2) {
        expect(
          narrow200.columns[1].top,
          `${locale} 320x568 @200% footer columns stack vertically`,
        ).toBeGreaterThanOrEqual(narrow200.columns[0].bottom - 0.5);
      }

      // Real Tab/Enter keyboard focus on footer cookie settings control at 320x568 @200%.
      await page.getByRole('button', { name: cookie.rejectAll, exact: true }).click();
      const banner = page.getByRole('region', { name: cookie.title });
      await expect(banner).toBeHidden();
      await tabToFooterConsentTrigger(`${locale} 320x568 @200%`);
      await assertNoFooterOverflow(
        { width: 320, height: 568 },
        32,
        `${locale} 320x568 @200% focused [data-open-consent]`,
        cookie.settings,
      );
      await page.keyboard.press('Enter');
      await expect(banner, `${locale} Enter on [data-open-consent] opens banner`).toBeVisible();
      await expect(banner.locator('[data-consent-customize]')).toBeFocused();
      await page.evaluate(() => localStorage.removeItem('cookie-consent'));

      // 320x568 at 100% text (16px root): preserves 2-column mobile footer alignment.
      await setRootFontPx(16);
      await page.setViewportSize({ width: 320, height: 568 });
      await page.goto(homeUrl);
      const narrow100 = await assertBothBannerStates(
        locale,
        { width: 320, height: 568 },
        16,
        `${locale} 320x568 @100%`,
        cookie.settings,
      );
      if (narrow100.columns.length >= 2) {
        expect(
          Math.abs(narrow100.columns[0].top - narrow100.columns[1].top),
          `${locale} 320x568 @100% keeps 2 columns side-by-side`,
        ).toBeLessThan(2);
        expect(narrow100.columns[1].left).toBeGreaterThanOrEqual(narrow100.columns[0].right - 0.5);
      }

      // 390x844 at 100% (2 columns) and 200% (stacked, zero overflow).
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(homeUrl);
      const phone100 = await assertNoFooterOverflow(
        { width: 390, height: 844 },
        16,
        `${locale} 390x844 @100%`,
        cookie.settings,
      );
      if (phone100.columns.length >= 2) {
        expect(
          Math.abs(phone100.columns[0].top - phone100.columns[1].top),
          `${locale} 390x844 @100% keeps 2 columns side-by-side`,
        ).toBeLessThan(2);
      }
      await setRootFontPx(32);
      await page.goto(homeUrl);
      await assertNoFooterOverflow(
        { width: 390, height: 844 },
        32,
        `${locale} 390x844 @200%`,
        cookie.settings,
      );

      // 1280x800 desktop at 100% (3-column grid, row footer-top) and 200% (zero overflow).
      await setRootFontPx(16);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(homeUrl);
      const desktop100 = await assertNoFooterOverflow(
        { width: 1280, height: 800 },
        16,
        `${locale} 1280x800 @100%`,
        cookie.settings,
      );
      expect(desktop100.footerTopDirection, `${locale} desktop footer-top row`).toBe('row');
      expect(desktop100.gridTrackCount, `${locale} desktop 3-column footer`).toBe(3);

      await setRootFontPx(32);
      await page.goto(homeUrl);
      await assertNoFooterOverflow(
        { width: 1280, height: 800 },
        32,
        `${locale} 1280x800 @200%`,
        cookie.settings,
      );
    }

    // Long localized wording + analytics vs no-analytics configuration check (derived-site safe).
    const primaryLocale = site.locales[0];
    const primaryHome = site.pathFor(primaryLocale, 'home');
    await setRootFontPx(32);
    await page.setViewportSize({ width: 320, height: 568 });

    for (const variant of [
      {
        name: 'long-spanish-copy no-analytics',
        label: 'Configuración de cookies',
        gaId: '',
      },
      {
        name: 'long-unbroken-copy with-analytics',
        label: 'DatenschutzeinstellungenFürCookies',
        gaId: 'G-TEST123456',
      },
    ]) {
      const routeHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        if (route.request().resourceType() !== 'document') return route.continue();
        const response = await route.fetch();
        let html = await response.text();
        html = html.replace(/data-ga-id(?:="[^"]*")?/, `data-ga-id="${variant.gaId}"`);
        html = html.replace(
          /(<button[^>]*data-open-consent[^>]*>)[\s\S]*?(<\/button>)/,
          `$1${variant.label}$2`,
        );
        await route.fulfill({ response, body: html });
      };
      await page.route((url) => url.pathname === primaryHome, routeHandler);
      try {
        await page.goto(primaryHome);
        await expect(page.locator('body')).toHaveAttribute('data-ga-id', variant.gaId);
        await assertBothBannerStates(
          primaryLocale,
          { width: 320, height: 568 },
          32,
          `${primaryLocale} ${variant.name} 320x568 @200%`,
          variant.label,
        );
      } finally {
        await page.unroute((url) => url.pathname === primaryHome, routeHandler);
      }
    }

    // Derived sites may add arbitrary footer links (>20) before [data-open-consent].
    const primaryCookie = site.messages(primaryLocale).cookie;
    const manyLinksRouteHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      const extraSupportLinks = Array.from(
        { length: 20 },
        (_, i) =>
          `<li><a class="footer-link" href="#support-doc-${i + 1}">Support Guide ${i + 1}</a></li>`,
      ).join('');
      const html = (await response.text()).replace(
        '<li data-open-consent-item>',
        `${extraSupportLinks}<li data-open-consent-item>`,
      );
      await route.fulfill({ response, body: html });
    };
    await page.route((url) => url.pathname === primaryHome, manyLinksRouteHandler);
    try {
      await page.goto(primaryHome);
      const precedingLinksCount = await page.evaluate(() => {
        const links = [...document.querySelectorAll('.footer-columns .footer-link')];
        return links.findIndex((el) => el.hasAttribute('data-open-consent'));
      });
      expect(
        precedingLinksCount,
        `${primaryLocale} has >=20 preceding footer links before [data-open-consent]`,
      ).toBeGreaterThanOrEqual(20);

      await page.getByRole('button', { name: primaryCookie.rejectAll, exact: true }).click();
      const banner = page.getByRole('region', { name: primaryCookie.title });
      await expect(banner).toBeHidden();
      await tabToFooterConsentTrigger(`${primaryLocale} 20+ preceding links 320x568 @200%`);
      await assertNoFooterOverflow(
        { width: 320, height: 568 },
        32,
        `${primaryLocale} 20+ preceding links 320x568 @200% focused [data-open-consent]`,
        primaryCookie.settings,
      );
      await page.keyboard.press('Enter');
      await expect(
        banner,
        `${primaryLocale} 20+ preceding links Enter on [data-open-consent] opens banner`,
      ).toBeVisible();
      await expect(banner.locator('[data-consent-customize]')).toBeFocused();
      await page.evaluate(() => localStorage.removeItem('cookie-consent'));
    } finally {
      await page.unroute((url) => url.pathname === primaryHome, manyLinksRouteHandler);
    }
  } finally {
    await context.close();
  }
});

const mobileDrawerViewports = [
  { width: 320, height: 568 },
  { width: 375, height: 812 },
  { width: 390, height: 844 },
] as const;

const mobileDrawerFontSizes = [
  { label: '100%', standard: 16, fixed: 13 },
  { label: '200%', standard: 32, fixed: 26 },
] as const;

async function assertMobileDrawerGeometry(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => {
    const drawer = document.querySelector<HTMLDialogElement>('dialog[data-mobile-drawer]');
    if (!drawer) return null;
    const drawerRect = drawer.getBoundingClientRect();
    const drawerStyle = getComputedStyle(drawer);
    const borderLeft = parseFloat(drawerStyle.borderLeftWidth) || 0;
    const innerLeft = drawerRect.left + borderLeft;
    const innerRight = innerLeft + drawer.clientWidth;

    const ctaRow = drawer.querySelector<HTMLElement>('.mobile-cta');
    const ctaRowRect = ctaRow?.getBoundingClientRect() ?? null;
    const cta = drawer.querySelector<HTMLElement>('.mobile-cta .button');
    const ctaRect = cta?.getBoundingClientRect() ?? null;
    const ctaTextRects: { left: number; right: number; top: number; bottom: number }[] = [];
    if (cta) {
      const walker = document.createTreeWalker(cta, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        if (node.textContent?.trim()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            if (rect.width > 0 && rect.height > 0) {
              ctaTextRects.push({
                left: rect.left,
                right: rect.right,
                top: rect.top,
                bottom: rect.bottom,
              });
            }
          }
        }
        node = walker.nextNode();
      }
    }
    const controls = [
      ...drawer.querySelectorAll<Element>(
        '.mobile-nav-item, .mobile-language-label, .mobile-nav-item svg.chevron, .mobile-cta .button, .mobile-sub-link, .mobile-language-option',
      ),
    ]
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          selector: `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}`,
          text: el.textContent?.replace(/\s+/g, ' ').trim() ?? '',
          left: rect.left,
          right: rect.right,
          scrollWidth: el instanceof HTMLElement ? el.scrollWidth : 0,
          clientWidth: el instanceof HTMLElement ? el.clientWidth : 0,
        };
      });

    return {
      drawerScrollWidth: drawer.scrollWidth,
      drawerClientWidth: drawer.clientWidth,
      innerLeft,
      innerRight,
      ctaRowScrollWidth: ctaRow?.scrollWidth ?? 0,
      ctaRowClientWidth: ctaRow?.clientWidth ?? 0,
      ctaRowLeft: ctaRowRect?.left ?? 0,
      ctaRowRight: ctaRowRect?.right ?? 0,
      ctaScrollWidth: cta?.scrollWidth ?? 0,
      ctaClientWidth: cta?.clientWidth ?? 0,
      ctaLeft: ctaRect?.left ?? 0,
      ctaRight: ctaRect?.right ?? 0,
      ctaTextRects,
      controls,
    };
  });

  expect(metrics, `${contextLabel}: mobile drawer present`).not.toBeNull();
  if (!metrics) return;

  expect(
    metrics.drawerScrollWidth,
    `${contextLabel}: drawer scrollWidth (${metrics.drawerScrollWidth}) <= clientWidth (${metrics.drawerClientWidth})`,
  ).toBeLessThanOrEqual(metrics.drawerClientWidth);

  if (metrics.ctaRowClientWidth > 0) {
    expect(
      metrics.ctaRowScrollWidth,
      `${contextLabel}: .mobile-cta scrollWidth (${metrics.ctaRowScrollWidth}) <= clientWidth (${metrics.ctaRowClientWidth})`,
    ).toBeLessThanOrEqual(metrics.ctaRowClientWidth);
    expect(
      metrics.ctaRowLeft,
      `${contextLabel}: .mobile-cta left (${metrics.ctaRowLeft.toFixed(1)}) >= drawer innerLeft (${metrics.innerLeft.toFixed(1)})`,
    ).toBeGreaterThanOrEqual(metrics.innerLeft - 0.5);
    expect(
      metrics.ctaRowRight,
      `${contextLabel}: .mobile-cta right (${metrics.ctaRowRight.toFixed(1)}) <= drawer innerRight (${metrics.innerRight.toFixed(1)})`,
    ).toBeLessThanOrEqual(metrics.innerRight + 0.5);
  }

  expect(
    metrics.ctaScrollWidth,
    `${contextLabel}: .mobile-cta .button scrollWidth (${metrics.ctaScrollWidth}) <= clientWidth (${metrics.ctaClientWidth})`,
  ).toBeLessThanOrEqual(metrics.ctaClientWidth);

  if (metrics.ctaClientWidth > 0) {
    expect(
      metrics.ctaTextRects.length,
      `${contextLabel}: .mobile-cta .button renders visible text rects`,
    ).toBeGreaterThan(0);
    for (const [index, textRect] of metrics.ctaTextRects.entries()) {
      expect(
        textRect.left,
        `${contextLabel}: .mobile-cta .button text rect #${index} left (${textRect.left.toFixed(1)}) >= button left (${metrics.ctaLeft.toFixed(1)})`,
      ).toBeGreaterThanOrEqual(metrics.ctaLeft - 0.5);
      expect(
        textRect.right,
        `${contextLabel}: .mobile-cta .button text rect #${index} right (${textRect.right.toFixed(1)}) <= button right (${metrics.ctaRight.toFixed(1)})`,
      ).toBeLessThanOrEqual(metrics.ctaRight + 0.5);
      expect(
        textRect.left,
        `${contextLabel}: .mobile-cta .button text rect #${index} left (${textRect.left.toFixed(1)}) >= drawer innerLeft (${metrics.innerLeft.toFixed(1)})`,
      ).toBeGreaterThanOrEqual(metrics.innerLeft - 0.5);
      expect(
        textRect.right,
        `${contextLabel}: .mobile-cta .button text rect #${index} right (${textRect.right.toFixed(1)}) <= drawer innerRight (${metrics.innerRight.toFixed(1)})`,
      ).toBeLessThanOrEqual(metrics.innerRight + 0.5);
    }
  }

  expect(metrics.controls.length, `${contextLabel}: visible drawer controls`).toBeGreaterThan(0);
  for (const control of metrics.controls) {
    expect(
      control.left,
      `${contextLabel}: ${control.selector} ("${control.text}") left (${control.left.toFixed(1)}) >= drawer innerLeft (${metrics.innerLeft.toFixed(1)})`,
    ).toBeGreaterThanOrEqual(metrics.innerLeft - 0.5);
    expect(
      control.right,
      `${contextLabel}: ${control.selector} ("${control.text}") right (${control.right.toFixed(1)}) <= drawer innerRight (${metrics.innerRight.toFixed(1)})`,
    ).toBeLessThanOrEqual(metrics.innerRight + 0.5);
    if (control.clientWidth > 0) {
      expect(
        control.scrollWidth,
        `${contextLabel}: ${control.selector} ("${control.text}") scrollWidth (${control.scrollWidth}) <= clientWidth (${control.clientWidth})`,
      ).toBeLessThanOrEqual(control.clientWidth);
    }
  }
}

async function assertMobileDrawerAtRoute(
  page: Page,
  site: Site,
  url: string,
  locale: (typeof site.locales)[number],
  label: string,
  inputMode: 'keyboard' | 'touch',
) {
  await page.goto(url);
  const openButton = page.locator('[data-mobile-open]');
  await expect(openButton, `${label}: mobile menu button visible`).toBeVisible();

  if (inputMode === 'keyboard') {
    await openButton.focus();
    await page.keyboard.press('Enter');
  } else {
    await openButton.tap();
  }

  const drawer = page.locator('dialog[data-mobile-drawer]');
  await expect(drawer, `${label}: mobile drawer visible`).toBeVisible();

  await assertMobileDrawerGeometry(page, `${label} (closed disclosures)`);

  const groups = drawer.locator('.mobile-group');
  await expect(groups, `${label}: submenu count matches site.navMenus`).toHaveCount(
    site.navMenus.length,
  );
  for (const [index, menu] of site.navMenus.entries()) {
    const group = groups.nth(index);
    const summary = group.locator('> summary.mobile-nav-item');
    await expect(summary, `${label}: submenu "${menu.key}" label`).toContainText(
      site.menuLabels(locale, menu).label,
    );
    if (inputMode === 'keyboard') {
      await summary.focus();
      await page.keyboard.press('Enter');
    } else {
      await summary.tap();
    }
    await expect(group, `${label}: submenu "${menu.key}" expanded`).toHaveAttribute('open', '');
    await summary.locator('.chevron').evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    await assertMobileDrawerGeometry(page, `${label} (submenu "${menu.key}" open)`);
  }

  if (site.locales.length > 1) {
    const langDetails = drawer.locator('.mobile-language');
    const langSummary = langDetails.locator('> summary.mobile-nav-item');
    await expect(langSummary, `${label}: language switcher visible`).toBeVisible();
    if (inputMode === 'keyboard') {
      await langSummary.focus();
      await page.keyboard.press('Enter');
    } else {
      await langSummary.tap();
    }
    await expect(langDetails, `${label}: language switcher expanded`).toHaveAttribute('open', '');
    await langSummary.locator('.chevron').evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    await assertMobileDrawerGeometry(page, `${label} (language switcher open)`);
  } else {
    await expect(
      drawer.locator('.mobile-language'),
      `${label}: language switcher omitted on single-locale site`,
    ).toHaveCount(0);
  }

  if (inputMode === 'keyboard') {
    const visibleFocusableCount = await drawer.evaluate((el) => {
      const candidates = [
        ...el.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
        ),
      ];
      return candidates.filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).length;
    });
    expect(visibleFocusableCount, `${label}: focusable controls in drawer`).toBeGreaterThan(0);

    const closeButton = drawer.locator('[data-mobile-close]');
    await closeButton.focus();
    const visited = new Set<string>();
    for (let step = 0; step < visibleFocusableCount; step += 1) {
      const activeKey = await drawer.evaluate((el) => {
        const active = document.activeElement;
        if (!active || !el.contains(active)) return null;
        return `${active.tagName}:${active.textContent?.replace(/\s+/g, ' ').trim() ?? ''}`;
      });
      expect(activeKey, `${label}: focus remains inside drawer at step ${step}`).not.toBeNull();
      if (activeKey) visited.add(activeKey);
      await page.keyboard.press('Tab');
    }
    expect(visited.size, `${label}: Tab traverses multiple drawer controls`).toBeGreaterThan(1);

    await page.keyboard.press('Escape');
    await expect(drawer, `${label}: Escape closes drawer`).toBeHidden();
    await expect(openButton, `${label}: Escape restores focus to [data-mobile-open]`).toBeFocused();
  } else {
    await drawer.locator('[data-mobile-close]').tap();
    await expect(drawer, `${label}: touch close hides drawer`).toBeHidden();
  }
}

test('mobile drawer wraps controls without clipping or horizontal overflow at 100% and 200% text resize across keyboard and touch', async ({
  browser,
  baseURL,
  site,
}) => {
  test.setTimeout(90_000);

  for (const inputMode of ['keyboard', 'touch'] as const) {
    const context = await browser.newContext({
      baseURL,
      hasTouch: inputMode === 'touch',
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    try {
      for (const fontSize of mobileDrawerFontSizes) {
        await cdp.send('Page.setFontSizes', {
          fontSizes: { standard: fontSize.standard, fixed: fontSize.fixed },
        });

        for (const viewport of mobileDrawerViewports) {
          await page.setViewportSize(viewport);
          for (const locale of site.locales) {
            const url = site.pathFor(locale, 'home');
            await assertMobileDrawerAtRoute(
              page,
              site,
              url,
              locale,
              `${locale} ${fontSize.label} ${viewport.width}x${viewport.height} ${inputMode}`,
              inputMode,
            );
          }
        }
      }
    } finally {
      await context.close();
    }
  }
});

test('mobile drawer wraps longer spaced and unbroken localized navigation, language, and CTA labels at 100% and 200% text resize', async ({
  browser,
  baseURL,
  site,
}) => {
  test.setTimeout(90_000);

  const variants = [
    {
      name: 'long-spaced',
      nav: 'Industrial Manufacturing Overview',
      cta: 'Request a Comprehensive Enterprise Quotation',
      language: 'Preferred Display Language',
    },
    {
      name: 'long-unbroken',
      nav: 'Industrieproduktionsübersicht',
      cta: 'Produktkonfigurationsanfrage',
      language: 'SpracheinstellungenAuswahl',
    },
  ] as const;

  const hasDirectNavLink = site.pages.some(
    (item) => 'nav' in item && item.nav === 'main' && item.key !== 'contact',
  );

  const rewriteDrawerHtml = (
    html: string,
    variant: (typeof variants)[number],
    routePath: string,
  ) => {
    let updated = hasDirectNavLink
      ? html.replace(
          /(<a[^>]*class="mobile-nav-item"[^>]*>)[\s\S]*?(<\/a>)/,
          (_, open: string, close: string) => `${open}${variant.nav}${close}`,
        )
      : html.replace(
          /(<nav[^>]*id="mobile-navigation"[^>]*>\s*<ul[^>]*>)/,
          (_, open: string) =>
            `${open}<li><a class="mobile-nav-item" href="${routePath}" data-test-fixture-nav-link="true">${variant.nav}</a></li>`,
        );
    updated = updated.replace(
      /(<li[^>]*class="mobile-cta"[^>]*>\s*<a[^>]*class="button"[^>]*>)[\s\S]*?(<\/a>)/,
      (_, open: string, close: string) => `${open}${variant.cta}${close}`,
    );
    updated = updated.replace(
      /(<details[^>]*class="mobile-language"[^>]*>[\s\S]*?<span[^>]*class="mobile-language-label"[^>]*>[\s\S]*?<\/svg>)[\s\S]*?(<\/span>)/,
      (_, open: string, close: string) => `${open}${variant.language}${close}`,
    );
    return updated;
  };

  for (const inputMode of ['keyboard', 'touch'] as const) {
    const context = await browser.newContext({
      baseURL,
      hasTouch: inputMode === 'touch',
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    try {
      for (const variant of variants) {
        const locale = site.locales[0];
        const routePath = site.pathFor(locale, 'home');
        const routeHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
          if (route.request().resourceType() !== 'document') return route.continue();
          const response = await route.fetch();
          const html = rewriteDrawerHtml(await response.text(), variant, routePath);
          await route.fulfill({ response, body: html });
        };

        await page.route((url) => url.pathname === routePath, routeHandler);
        try {
          for (const fontSize of mobileDrawerFontSizes) {
            await cdp.send('Page.setFontSizes', {
              fontSizes: { standard: fontSize.standard, fixed: fontSize.fixed },
            });
            for (const viewport of [
              { width: 320, height: 568 },
              { width: 390, height: 844 },
            ]) {
              await page.setViewportSize(viewport);
              const label = `${variant.name} (${locale}) ${fontSize.label} ${viewport.width}x${viewport.height} ${inputMode}`;
              await assertMobileDrawerAtRoute(page, site, routePath, locale, label, inputMode);

              // Confirm the document-route fixture actually applied to the rendered drawer.
              const drawer = page.locator('dialog[data-mobile-drawer]');
              await expect(drawer.locator('a.mobile-nav-item').first()).toHaveText(variant.nav);
              await expect(drawer.locator('.mobile-cta .button')).toHaveText(variant.cta);
              if (site.locales.length > 1) {
                await expect(
                  drawer.locator('.mobile-language > summary .mobile-language-label').first(),
                ).toContainText(variant.language);
              }
            }
          }
        } finally {
          await page.unroute((url) => url.pathname === routePath, routeHandler);
        }
      }
    } finally {
      await context.close();
    }
  }
});
