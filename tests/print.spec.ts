import { test, expect, type Page, type Site } from './site-test';

type Locale = Site['locales'][number];
type ThemeChoice = 'dark' | 'light';

const SYNTHETIC_GA_ID = 'G-E2ETEST000';
const WHITE_RGB: readonly [number, number, number] = [255, 255, 255];
const MIN_TEXT_CONTRAST = 4.5;

declare global {
  interface Window {
    printRgba(color: string): number[];
  }
}

const installColorProbe = (page: Page) =>
  page.addInitScript(() => {
    const context = document
      .createElement('canvas')
      .getContext('2d', { willReadFrequently: true })!;
    window.printRgba = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
  });

const relativeLuminance = ([r, g, b]: readonly [number, number, number]) => {
  const linear = [r, g, b].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
};

const contrastRatio = (
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
) => {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

// Injects a synthetic GA ID into document HTML without touching site config or external networks.
async function routeSyntheticAnalytics(page: Page) {
  await page.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    const contentType = response.headers()['content-type'] ?? '';
    if (!contentType.includes('text/html')) return route.fulfill({ response });
    const html = (await response.text()).replace(
      /data-ga-id(?:="[^"]*")?/,
      `data-ga-id="${SYNTHETIC_GA_ID}"`,
    );
    await route.fulfill({ response, body: html });
  });
  // Registered after the wildcard so Playwright's LIFO matching aborts GTM first.
  await page.route('https://www.googletagmanager.com/**', (route) => route.abort());
}

const pickPrintablePageKey = (site: Site) =>
  site.pages.find((entry) => entry.key === 'privacy')?.key ??
  site.pages.find(
    (entry) => (entry.kind as string) === 'legal' || (entry.kind as string) === 'content',
  )?.key ??
  site.pages[0].key;

const countPdfPages = (pdf: Buffer) => {
  const matches = pdf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g);
  return matches?.length ?? 0;
};

async function measureContrastOnWhite(page: Page, selector: string) {
  const rgba = await page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const color = getComputedStyle(element).color;
      return window.printRgba(color);
    });
  return contrastRatio([rgba[0], rgba[1], rgba[2]], WHITE_RGB);
}

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  (page as unknown as { unexpectedErrors: string[] }).unexpectedErrors = errors;
  await installColorProbe(page);
  await routeSyntheticAnalytics(page);
});

test.afterEach(async ({ page }) => {
  expect((page as unknown as { unexpectedErrors: string[] }).unexpectedErrors).toEqual([]);
});

test('print media enforces high contrast on white paper, hides interactive chrome, preserves footer/content, and keeps screen state intact', async ({
  page,
  site,
}) => {
  const pageKey = pickPrintablePageKey(site);

  for (const locale of site.locales as readonly Locale[]) {
    const targetPath = site.pathFor(locale, pageKey);
    const otherLocale = (site.locales as readonly Locale[]).find((code) => code !== locale);

    for (const theme of ['dark', 'light'] as readonly ThemeChoice[]) {
      await page.emulateMedia({ media: 'screen', colorScheme: theme });
      await page.addInitScript(
        ({ chosenTheme, suggested }) => {
          localStorage.setItem('theme', chosenTheme);
          localStorage.removeItem('cookie-consent');
          if (suggested) localStorage.setItem('preferred-locale', suggested);
          else localStorage.removeItem('preferred-locale');
        },
        { chosenTheme: theme, suggested: otherLocale ?? null },
      );

      const response = await page.goto(targetPath);
      expect(response?.status(), `${targetPath} (${theme})`).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('body')).toHaveAttribute('data-ga-id', SYNTHETIC_GA_ID);

      // Screen state: cookie banner is visible before consent; language suggestion shows when multilingual.
      await expect(page.locator('[data-cookie-banner]')).toBeVisible();
      if (otherLocale) {
        await expect(page.locator(`[data-language-suggestion="${otherLocale}"]`)).toBeVisible();
      }

      // Switch to print media and verify print contract.
      await page.emulateMedia({ media: 'print', colorScheme: theme });

      // 1. High contrast (>= 4.5:1) against #ffffff paper for h1, body paragraph, and footer link.
      const h1Contrast = await measureContrastOnWhite(page, 'main h1');
      const bodyContrast = await measureContrastOnWhite(page, 'main p');
      const footerLinkContrast = await measureContrastOnWhite(page, 'footer a.footer-link');

      expect(h1Contrast, `${targetPath} (${theme}) h1 contrast`).toBeGreaterThanOrEqual(
        MIN_TEXT_CONTRAST,
      );
      expect(bodyContrast, `${targetPath} (${theme}) main p contrast`).toBeGreaterThanOrEqual(
        MIN_TEXT_CONTRAST,
      );
      expect(
        footerLinkContrast,
        `${targetPath} (${theme}) footer link contrast`,
      ).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);

      // 2. Header is unpinned (position: static) and does not overlap main or footer.
      const layoutCheck = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('.site-header');
        const main = document.querySelector<HTMLElement>('main');
        const footer = document.querySelector<HTMLElement>('footer.site-footer');
        const banner = document.querySelector<HTMLElement>('[data-cookie-banner]');
        const headerStyle = header ? getComputedStyle(header) : null;
        const headerRect = header?.getBoundingClientRect();
        const mainRect = main?.getBoundingClientRect();
        const footerRect = footer?.getBoundingClientRect();
        const overlaps = (a?: DOMRect, b?: DOMRect) =>
          !!a &&
          !!b &&
          a.width > 0 &&
          a.height > 0 &&
          b.width > 0 &&
          b.height > 0 &&
          a.left < b.right &&
          a.right > b.left &&
          a.top < b.bottom &&
          a.bottom > b.top;

        return {
          headerPosition: headerStyle?.position ?? null,
          headerOverlapsMain: overlaps(headerRect, mainRect),
          headerOverlapsFooter: overlaps(headerRect, footerRect),
          bannerDisplay: banner ? getComputedStyle(banner).display : null,
          bannerOverlapsMain: overlaps(banner?.getBoundingClientRect(), mainRect),
          bannerOverlapsFooter: overlaps(banner?.getBoundingClientRect(), footerRect),
        };
      });

      expect(layoutCheck.headerPosition, `${targetPath} (${theme}) header position`).toBe('static');
      expect(layoutCheck.headerOverlapsMain, `${targetPath} (${theme}) header/main`).toBe(false);
      expect(layoutCheck.headerOverlapsFooter, `${targetPath} (${theme}) header/footer`).toBe(
        false,
      );
      expect(layoutCheck.bannerDisplay, `${targetPath} (${theme}) cookie banner`).toBe('none');
      expect(layoutCheck.bannerOverlapsMain, `${targetPath} (${theme}) banner/main`).toBe(false);
      expect(layoutCheck.bannerOverlapsFooter, `${targetPath} (${theme}) banner/footer`).toBe(
        false,
      );

      // 3. Pre-paint pending consent state also stays hidden in print.
      const pendingBannerDisplay = await page.evaluate(() => {
        const root = document.documentElement;
        const banner = document.querySelector<HTMLElement>('[data-cookie-banner]');
        if (!banner) return null;
        const prevHidden = banner.hidden;
        const hadPending = root.hasAttribute('data-consent-pending');
        banner.hidden = true;
        root.setAttribute('data-consent-pending', '');
        const display = getComputedStyle(banner).display;
        banner.hidden = prevHidden;
        if (!hadPending) root.removeAttribute('data-consent-pending');
        return display;
      });
      expect(pendingBannerDisplay, `${targetPath} (${theme}) pending cookie banner`).toBe('none');

      // 4. Interactive / preference / chrome UI hidden in print.
      for (const selector of [
        '[data-cookie-banner]',
        '[data-language-suggestion]',
        '.theme-switcher',
        '.skip-link',
        '.experiment-strip',
        '.mobile-menu',
        '.header-nav',
        '.header-right',
        '[data-open-consent-item]',
      ]) {
        const count = await page.locator(selector).count();
        for (let index = 0; index < count; index++) {
          const display = await page
            .locator(selector)
            .nth(index)
            .evaluate((element) => getComputedStyle(element).display);
          expect(display, `${targetPath} (${theme}) ${selector}[${index}]`).toBe('none');
        }
      }

      // 5. Whole content areas and meaningful footer links remain visible.
      await expect(page.locator('main')).toBeVisible();
      await expect(page.locator('main h1')).toBeVisible();
      await expect(page.locator('main p').first()).toBeVisible();
      await expect(page.locator('footer.site-footer')).toBeVisible();
      const visibleFooterLinks = await page
        .locator('footer a.footer-link')
        .evaluateAll(
          (links) => links.filter((el) => getComputedStyle(el).display !== 'none').length,
        );
      expect(visibleFooterLinks, `${targetPath} (${theme}) visible footer links`).toBeGreaterThan(
        0,
      );

      // 6. Scrollable tables unclip horizontally in print when present.
      const tableCount = await page.locator('.content-table').count();
      for (let index = 0; index < tableCount; index++) {
        const overflowX = await page
          .locator('.content-table')
          .nth(index)
          .evaluate((element) => getComputedStyle(element).overflowX);
        expect(overflowX, `${targetPath} (${theme}) .content-table[${index}]`).toBe('visible');
      }

      // 7. Switching back to screen media preserves theme and consent state untouched.
      await page.emulateMedia({ media: 'screen', colorScheme: theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const preservedState = await page.evaluate(() => ({
        theme: localStorage.getItem('theme'),
        consent: localStorage.getItem('cookie-consent'),
      }));
      expect(preservedState.theme).toBe(theme);
      expect(preservedState.consent).toBeNull();
      await expect(page.locator('[data-cookie-banner]')).toBeVisible();
    }
  }
});

test('real A4 PDF export (printBackground: false) succeeds cleanly for configured locales', async ({
  page,
  site,
}) => {
  const pageKey = pickPrintablePageKey(site);

  for (const locale of site.locales as readonly Locale[]) {
    const targetPath = site.pathFor(locale, pageKey);
    await page.emulateMedia({ media: 'screen', colorScheme: 'dark' });
    await page.addInitScript(() => {
      localStorage.setItem('theme', 'dark');
      localStorage.removeItem('cookie-consent');
    });

    const response = await page.goto(targetPath);
    expect(response?.status(), targetPath).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    const pdf = await page.pdf({ format: 'A4', printBackground: false });
    expect(pdf.subarray(0, 5).toString('ascii'), `${targetPath} PDF header`).toBe('%PDF-');
    expect(pdf.length, `${targetPath} PDF bytes`).toBeGreaterThan(1024);
    expect(countPdfPages(pdf), `${targetPath} PDF page count`).toBeGreaterThanOrEqual(1);
  }
});

test('print inherits non-template top :root brand tokens and restores dark, light, and system-dark screen themes', async ({
  page,
  site,
}) => {
  const pageKey = pickPrintablePageKey(site);
  const targetPath = site.pathFor(site.locales[0] as Locale, pageKey);
  // Distinct non-template emerald brand tokens applied only to the top :root block (DESIGN.md entry).
  const customBrand = {
    '--brand-3': 'oklch(0.94 0.04 150)',
    '--brand-7': 'oklch(0.75 0.11 150)',
    '--brand-11': 'oklch(0.42 0.14 150)',
    '--brand-12': 'oklch(0.28 0.09 150)',
  } as const;

  const scenarios: readonly {
    label: string;
    storedTheme: ThemeChoice | null;
    colorScheme: ThemeChoice;
    expectDarkScreen: boolean;
  }[] = [
    { label: 'dark', storedTheme: 'dark', colorScheme: 'dark', expectDarkScreen: true },
    { label: 'light', storedTheme: 'light', colorScheme: 'light', expectDarkScreen: false },
    { label: 'system-dark', storedTheme: null, colorScheme: 'dark', expectDarkScreen: true },
  ];

  for (const scenario of scenarios) {
    await page.emulateMedia({ media: 'screen', colorScheme: scenario.colorScheme });
    await page.addInitScript((storedTheme) => {
      if (storedTheme) localStorage.setItem('theme', storedTheme);
      else localStorage.removeItem('theme');
    }, scenario.storedTheme);

    const response = await page.goto(targetPath);
    expect(response?.status(), `${targetPath} (${scenario.label})`).toBe(200);

    // Mutate only the top-level :root rule (before any media-scoped rules), mirroring a derived site.
    const beforeScreen = await page.evaluate((tokens) => {
      let topRootRule: CSSStyleRule | null = null;
      for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules) {
          if (rule instanceof CSSStyleRule && rule.selectorText === ':root') {
            topRootRule = rule;
            break;
          }
        }
        if (topRootRule) break;
      }
      if (!topRootRule) throw new Error('Top :root rule not found');
      for (const [name, value] of Object.entries(tokens)) {
        topRootRule.style.setProperty(name, value);
      }

      const style = getComputedStyle(document.documentElement);
      const readRgba = (prop: string) => window.printRgba(style.getPropertyValue(prop).trim());
      return {
        expected: {
          brand3: window.printRgba(tokens['--brand-3']),
          brand7: window.printRgba(tokens['--brand-7']),
          brand11: window.printRgba(tokens['--brand-11']),
          brand12: window.printRgba(tokens['--brand-12']),
        },
        screen: {
          background: readRgba('--background'),
          foreground: readRgba('--foreground'),
          primaryText: readRgba('--primary-text'),
          accent: readRgba('--accent'),
          logoFilter: style.getPropertyValue('--logo-filter').trim(),
          dataTheme: document.documentElement.getAttribute('data-theme'),
        },
      };
    }, customBrand);

    // Switch to print media: all screen themes must inherit the derived site's top :root brand tokens.
    await page.emulateMedia({ media: 'print', colorScheme: scenario.colorScheme });
    const inPrint = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const readRgba = (prop: string) => window.printRgba(style.getPropertyValue(prop).trim());
      return {
        background: readRgba('--background'),
        primaryText: readRgba('--primary-text'),
        accent: readRgba('--accent'),
        accentForeground: readRgba('--accent-foreground'),
        infoBorder: readRgba('--info-border'),
        infoForeground: readRgba('--info-foreground'),
        buttonPrimaryBg: readRgba('--button-primary-bg'),
        logoFilter: style.getPropertyValue('--logo-filter').trim(),
      };
    });

    expect(inPrint.background.slice(0, 3), `${scenario.label} print paper`).toEqual([
      255, 255, 255,
    ]);
    expect(inPrint.primaryText, `${scenario.label} print --primary-text`).toEqual(
      beforeScreen.expected.brand11,
    );
    expect(inPrint.accent, `${scenario.label} print --accent`).toEqual(
      beforeScreen.expected.brand3,
    );
    expect(inPrint.accentForeground, `${scenario.label} print --accent-foreground`).toEqual(
      beforeScreen.expected.brand12,
    );
    expect(inPrint.infoBorder, `${scenario.label} print --info-border`).toEqual(
      beforeScreen.expected.brand7,
    );
    expect(inPrint.infoForeground, `${scenario.label} print --info-foreground`).toEqual(
      beforeScreen.expected.brand12,
    );
    expect(inPrint.buttonPrimaryBg, `${scenario.label} print --button-primary-bg`).toEqual(
      beforeScreen.expected.brand11,
    );
    expect(inPrint.logoFilter, `${scenario.label} print --logo-filter`).toBe('none');

    // Return to screen media: both explicit and system screen themes must restore identically.
    await page.emulateMedia({ media: 'screen', colorScheme: scenario.colorScheme });
    const afterScreen = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const readRgba = (prop: string) => window.printRgba(style.getPropertyValue(prop).trim());
      return {
        background: readRgba('--background'),
        foreground: readRgba('--foreground'),
        primaryText: readRgba('--primary-text'),
        accent: readRgba('--accent'),
        logoFilter: style.getPropertyValue('--logo-filter').trim(),
        dataTheme: document.documentElement.getAttribute('data-theme'),
      };
    });

    expect(afterScreen, `${scenario.label} screen restoration`).toEqual(beforeScreen.screen);
    if (scenario.expectDarkScreen) {
      expect(afterScreen.logoFilter, `${scenario.label} dark logo filter`).toBe('invert(1)');
    } else {
      expect(afterScreen.primaryText, `${scenario.label} light brand`).toEqual(
        beforeScreen.expected.brand11,
      );
      expect(afterScreen.logoFilter, `${scenario.label} light logo filter`).toBe('none');
    }
  }
});
