import { resolve } from 'node:path';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { getViteConfig } from 'astro/config';
import { createServer } from 'vite';
import { test, expect, type Page, type Site } from './site-test';

type Locale = Site['locales'][number];

const LONG_PROSE_TOKEN =
  'https://specifications.example.com/catalog/2026/industrial-valves/assembly-reference-identifier-99887766554433221100';

const PRIMARY_MARKDOWN = [
  '## Technical Specifications',
  '',
  `Reference specification archive at ${LONG_PROSE_TOKEN} for buyers reviewing tolerances outside tabular layouts.`,
  '',
  '| Part Code | Material | Tolerance | Standard | Lead Time |',
  '| --- | --- | --- | --- | --- |',
  '| SKU-2048 | Stainless Steel | 12.5 mm | ISO-9001 | 14 days |',
  '| SKU-4096 | Anodized Aluminum | 8.0 mm | ISO-14001 | 21 days |',
  '',
  '## Packaging Summary',
  '',
  '| Unit | Weight |',
  '| --- | --- |',
  '| Box | 2.4 kg |',
  '| Crate | 18.0 kg |',
].join('\n');

// Alternate realistic 6-column B2B input (different columns, values, and structure) to prove
// assertions are not hardcoded to a single fixture.
const ALTERNATE_MARKDOWN = [
  '## Logistics Schedule',
  '',
  '| Corridor | Incoterms | Container | Transit | Customs | Allocation |',
  '| --- | --- | --- | --- | --- | --- |',
  '| Rotterdam | CIF | 40HC | 18 days | Cleared | LOT-8821 |',
  '| Monterrey | DAP | 20GP | 6 days | Brokered | LOT-9940 |',
  '',
  '## Handling Notes',
  '',
  '| Class | Temp |',
  '| --- | --- |',
  '| Dry | 20 C |',
].join('\n');

const PRINT_LONG_TOKEN =
  'SPEC-UNBROKEN-IDENTIFIER-2026-VALVE-ASSEMBLY-99887766554433221100AABBCCDDEEFF';

const PRINT_MULTI_ROW_MARKDOWN = [
  '## Compliance Matrix',
  '',
  'Summary paragraph before the print table verification.',
  '',
  '| Part Code | Material | Tolerance | Standard | Traceability Token | Lead Time |',
  '| --- | --- | --- | --- | --- | --- |',
  `| SKU-2048 | Stainless Steel | 12.5 mm | ISO-9001 | ${PRINT_LONG_TOKEN} | 14 days |`,
  ...Array.from(
    { length: 18 },
    (_, i) =>
      `| SKU-${3000 + i} | Carbon Alloy | ${(4.5 + i * 0.5).toFixed(1)} mm | ISO-9001 | BATCH-${1000 + i} | ${10 + (i % 15)} days |`,
  ),
  '',
  '## Audit Notes',
  '',
  'Closing section so the table of contents renders multiple navigation entries.',
].join('\n');

const renderedCache = new Map<string, Promise<string>>();

async function renderStaticContent(
  siteRoot: string,
  locale: Locale,
  content: string,
  showToc: boolean,
): Promise<string> {
  const absoluteRoot = resolve(siteRoot);
  const cacheKey = `${absoluteRoot}::${locale}::${showToc ? 'toc' : 'notoc'}::${content.slice(0, 48)}`;
  const cached = renderedCache.get(cacheKey);
  if (cached) return cached;

  const task = (async () => {
    const config = await getViteConfig(
      {
        root: absoluteRoot,
        logLevel: 'silent',
        server: { middlewareMode: true, hmr: false },
      },
      {
        root: absoluteRoot,
        adapter: undefined,
        output: 'static',
        configFile: false,
      },
    )({ mode: 'production', command: 'serve' });
    const server = await createServer(config);
    try {
      const mod = (await server.ssrLoadModule(
        '/src/components/content/StaticContent.astro',
      )) as unknown as {
        default: Parameters<Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']>[0];
      };
      const container = await AstroContainer.create();
      return await container.renderToString(mod.default, {
        props: {
          content,
          locale,
          showToc,
        },
      });
    } finally {
      await server.close();
    }
  })();

  renderedCache.set(cacheKey, task);
  return task;
}

function pickContentPagePath(site: Site, locale: Locale): string {
  const key =
    site.pages.find((entry) => entry.key === 'privacy')?.key ??
    site.pages.find((entry) => entry.key === 'terms')?.key ??
    site.pages[0]?.key;
  if (!key) throw new Error('Expected at least one configured page');
  return site.pathFor(locale, key);
}

async function mountProbeRoute(
  page: Page,
  probePath: string,
  basePath: string,
  renderedStaticContent: string,
) {
  await page.route(`**${probePath}`, async (route) => {
    const baseResponse = await route.fetch({
      url: new URL(basePath, route.request().url()).href,
    });
    const baseHtml = await baseResponse.text();
    const probeMain = [
      '<main id="main-content" tabindex="-1">',
      '<div class="page-narrow">',
      '<div class="page-main">',
      '<header class="page-header"><h1>Prose Table Probe</h1></header>',
      renderedStaticContent,
      '</div>',
      '</div>',
      '</main>',
    ].join('');
    const probeHtml = baseHtml.replace(/<main\b[^>]*>[\s\S]*?<\/main>/, probeMain);
    expect(probeHtml, 'probe document replaced <main>').not.toBe(baseHtml);
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: probeHtml,
    });
  });
}

async function measureTableWordWrapping(page: Page, tableIndex: number) {
  return page.evaluate((index) => {
    const container = document.querySelectorAll<HTMLElement>('.content-table')[index];
    if (!container) throw new Error(`Missing .content-table[${index}]`);
    const cells = [...container.querySelectorAll<HTMLElement>('th, td')];
    const brokenTokens: Array<{ cellText: string; token: string; lines: number }> = [];

    for (const cell of cells) {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const text = node.textContent ?? '';
        // Split on spaces and hyphens to inspect each atomic word/code segment (e.g. "SKU",
        // "2048", "12.5", "mm", "ISO", "9001", "Tolerance", "Standard").
        const regex = /[^\s-]+/g;
        let match = regex.exec(text);
        while (match) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          const distinctTops = new Set(rects.map((r) => Math.round(r.top)));
          if (distinctTops.size > 1) {
            brokenTokens.push({
              cellText: cell.textContent?.trim() ?? '',
              token: match[0],
              lines: distinctTops.size,
            });
          }
          match = regex.exec(text);
        }
        node = walker.nextNode();
      }
    }

    return {
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      scrollWidth: container.scrollWidth,
      clientWidth: container.clientWidth,
      brokenTokens,
    };
  }, tableIndex);
}

async function verifyKeyboardScrollToLastCell(page: Page, tableIndex: number) {
  const container = page.locator('.content-table').nth(tableIndex);
  await container.focus();
  await expect(container).toBeFocused();

  const initialScrollLeft = await container.evaluate((el) => el.scrollLeft);
  expect(initialScrollLeft).toBe(0);

  // Press ArrowRight until the last header and last cell in the first body row are visible
  // inside the scroll container (instant under reduced motion).
  for (let step = 0; step < 30; step++) {
    const reached = await container.evaluate((el) => {
      const containerRect = el.getBoundingClientRect();
      const lastHeader = el.querySelector<HTMLElement>('thead th:last-child');
      const lastCell = el.querySelector<HTMLElement>('tbody tr:first-child td:last-child');
      if (!lastHeader || !lastCell) return false;
      const headerRect = lastHeader.getBoundingClientRect();
      const cellRect = lastCell.getBoundingClientRect();
      return (
        headerRect.right <= containerRect.right + 1 &&
        headerRect.left >= containerRect.left - 1 &&
        cellRect.right <= containerRect.right + 1 &&
        cellRect.left >= containerRect.left - 1
      );
    });
    if (reached) break;
    await page.keyboard.press('ArrowRight');
  }

  const finalState = await container.evaluate((el) => {
    const containerRect = el.getBoundingClientRect();
    const lastHeader = el.querySelector<HTMLElement>('thead th:last-child');
    const lastCell = el.querySelector<HTMLElement>('tbody tr:first-child td:last-child');
    const headerRect = lastHeader?.getBoundingClientRect();
    const cellRect = lastCell?.getBoundingClientRect();
    return {
      scrollLeft: el.scrollLeft,
      headerVisible:
        !!headerRect &&
        headerRect.right <= containerRect.right + 1 &&
        headerRect.left >= containerRect.left - 1,
      cellVisible:
        !!cellRect &&
        cellRect.right <= containerRect.right + 1 &&
        cellRect.left >= containerRect.left - 1,
    };
  });

  expect(finalState.scrollLeft, 'ArrowRight scrolled .content-table').toBeGreaterThan(0);
  expect(finalState.headerVisible, 'last header reachable via keyboard').toBe(true);
  expect(finalState.cellVisible, 'last cell reachable via keyboard').toBe(true);
}

test('wide prose tables scroll cleanly without crushing words or overflowing page across viewports, locales, and TOC modes', async ({
  page,
  site,
  siteRoot,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });

  for (const locale of site.locales as Locale[]) {
    const basePath = pickContentPagePath(site, locale);

    for (const showToc of [true, false]) {
      const rendered = await renderStaticContent(siteRoot, locale, PRIMARY_MARKDOWN, showToc);
      const probePath = `/__prose-table-${locale}-${showToc ? 'toc' : 'notoc'}`;
      await mountProbeRoute(page, probePath, basePath, rendered);

      for (const width of [320, 390, 1024]) {
        await page.setViewportSize({ width, height: 844 });
        const response = await page.goto(probePath);
        expect(response?.status(), `${probePath} @ ${width}px`).toBe(200);

        const wide = await measureTableWordWrapping(page, 0);
        expect(
          wide.docScrollWidth,
          `${locale} showToc=${showToc} @ ${width}px page has no horizontal overflow`,
        ).toBeLessThanOrEqual(wide.innerWidth);
        expect(
          wide.brokenTokens,
          `${locale} showToc=${showToc} @ ${width}px wide table has no mid-word crushing`,
        ).toEqual([]);

        if (width < 1024) {
          expect(
            wide.scrollWidth,
            `${locale} showToc=${showToc} @ ${width}px wide table scrolls horizontally inside .content-table`,
          ).toBeGreaterThan(wide.clientWidth);
          await verifyKeyboardScrollToLastCell(page, 0);
        }

        // Short 2-column table must never introduce horizontal scrolling.
        const short = await measureTableWordWrapping(page, 1);
        expect(
          short.scrollWidth,
          `${locale} showToc=${showToc} @ ${width}px short table does not scroll`,
        ).toBeLessThanOrEqual(short.clientWidth);
        expect(
          short.brokenTokens,
          `${locale} showToc=${showToc} @ ${width}px short table has no mid-word crushing`,
        ).toEqual([]);

        // Long unbroken URL in ordinary prose wraps cleanly without causing page overflow.
        const proseOverflow = await page.evaluate(() => {
          const p = document.querySelector<HTMLElement>('.prose p');
          if (!p) return null;
          const pRect = p.getBoundingClientRect();
          return {
            right: pRect.right,
            innerWidth: window.innerWidth,
            height: pRect.height,
          };
        });
        expect(proseOverflow).not.toBeNull();
        expect(
          proseOverflow!.right,
          `${locale} showToc=${showToc} @ ${width}px prose paragraph stays inside viewport`,
        ).toBeLessThanOrEqual(proseOverflow!.innerWidth + 1);
      }

      await page.unroute(`**${probePath}`);
    }
  }
});

test('alternate 6-column B2B table scrolls cleanly without mid-word crushing across viewports', async ({
  page,
  site,
  siteRoot,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const locale = site.locales[0] as Locale;
  const basePath = pickContentPagePath(site, locale);
  const rendered = await renderStaticContent(siteRoot, locale, ALTERNATE_MARKDOWN, true);
  const probePath = '/__prose-table-alternate';
  await mountProbeRoute(page, probePath, basePath, rendered);

  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    const response = await page.goto(probePath);
    expect(response?.status()).toBe(200);

    const wide = await measureTableWordWrapping(page, 0);
    expect(wide.docScrollWidth, `alternate @ ${width}px no page overflow`).toBeLessThanOrEqual(
      wide.innerWidth,
    );
    expect(wide.brokenTokens, `alternate @ ${width}px no mid-word crushing`).toEqual([]);
    expect(
      wide.scrollWidth,
      `alternate @ ${width}px 6-column table scrolls inside .content-table`,
    ).toBeGreaterThan(wide.clientWidth);
    await verifyKeyboardScrollToLastCell(page, 0);

    const short = await measureTableWordWrapping(page, 1);
    expect(
      short.scrollWidth,
      `alternate @ ${width}px short table does not scroll`,
    ).toBeLessThanOrEqual(short.clientWidth);
  }
});

test('prose table containment and scrolling hold with JavaScript disabled and at 200% text zoom', async ({
  browser,
  baseURL,
  site,
  siteRoot,
}) => {
  const locale = site.locales[0] as Locale;
  const basePath = pickContentPagePath(site, locale);
  const rendered = await renderStaticContent(siteRoot, locale, PRIMARY_MARKDOWN, true);
  const probePath = '/__prose-table-nojs-zoom';

  const context = await browser.newContext({
    baseURL,
    javaScriptEnabled: false,
    reducedMotion: 'reduce',
    viewport: { width: 390, height: 844 },
  });

  try {
    const page = await context.newPage();
    await mountProbeRoute(page, probePath, basePath, rendered);

    const response = await page.goto(probePath);
    expect(response?.status()).toBe(200);

    // JS-off check at 390px.
    const noJsWide = await measureTableWordWrapping(page, 0);
    expect(noJsWide.docScrollWidth, 'JS-off @ 390px no page overflow').toBeLessThanOrEqual(
      noJsWide.innerWidth,
    );
    expect(noJsWide.brokenTokens, 'JS-off @ 390px no mid-word crushing').toEqual([]);
    expect(noJsWide.scrollWidth, 'JS-off @ 390px wide table scrolls').toBeGreaterThan(
      noJsWide.clientWidth,
    );

    const noJsShort = await measureTableWordWrapping(page, 1);
    expect(noJsShort.scrollWidth, 'JS-off @ 390px short table does not scroll').toBeLessThanOrEqual(
      noJsShort.clientWidth,
    );

    // 200% text scaling / zoom check at 390px and 1024px.
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });

    for (const width of [390, 1024]) {
      await page.setViewportSize({ width, height: 844 });
      const zoomed = await measureTableWordWrapping(page, 0);
      expect(zoomed.docScrollWidth, `200% zoom @ ${width}px no page overflow`).toBeLessThanOrEqual(
        zoomed.innerWidth,
      );
      expect(zoomed.brokenTokens, `200% zoom @ ${width}px no mid-word crushing`).toEqual([]);
      expect(
        zoomed.scrollWidth,
        `200% zoom @ ${width}px wide table scrolls inside .content-table`,
      ).toBeGreaterThan(zoomed.clientWidth);
    }
  } finally {
    await context.close();
  }
});

test('A4 print output preserves print media rules for wide, long multi-row, and long-token prose tables', async ({
  page,
  site,
  siteRoot,
}) => {
  const locale = site.locales[0] as Locale;
  const basePath = pickContentPagePath(site, locale);
  const rendered = await renderStaticContent(siteRoot, locale, PRINT_MULTI_ROW_MARKDOWN, true);
  const probePath = '/__prose-table-print-a4';
  await mountProbeRoute(page, probePath, basePath, rendered);

  // A4 portrait width at 96dpi is ~794px.
  await page.setViewportSize({ width: 794, height: 1123 });
  const response = await page.goto(probePath);
  expect(response?.status()).toBe(200);

  await page.emulateMedia({ media: 'print', colorScheme: 'light' });

  const printMetrics = await page.evaluate((longToken) => {
    const wrapper = document.querySelector<HTMLElement>('.static-content.has-toc');
    const toc = document.querySelector<HTMLElement>('.content-toc');
    const tableWrapper = document.querySelector<HTMLElement>('.content-table');
    const rows = document.querySelectorAll('.content-table tbody tr');
    const tokenCell = [...document.querySelectorAll<HTMLElement>('.content-table td')].find((td) =>
      td.textContent?.includes(longToken),
    );
    return {
      wrapperDisplay: wrapper ? getComputedStyle(wrapper).display : null,
      tocDisplay: toc ? getComputedStyle(toc).display : null,
      tableOverflowX: tableWrapper ? getComputedStyle(tableWrapper).overflowX : null,
      tableOverflowWrap: tableWrapper ? getComputedStyle(tableWrapper).overflowWrap : null,
      rowCount: rows.length,
      hasLongTokenCell: !!tokenCell,
    };
  }, PRINT_LONG_TOKEN);

  expect(printMetrics.wrapperDisplay, 'print .static-content.has-toc display').toBe('block');
  expect(printMetrics.tocDisplay, 'print .content-toc display').toBe('none');
  expect(printMetrics.tableOverflowX, 'print .content-table overflow-x').toBe('visible');
  expect(printMetrics.tableOverflowWrap, 'print .content-table overflow-wrap').toBe('break-word');
  expect(printMetrics.rowCount, 'multi-row table rendered all rows').toBe(19);
  expect(printMetrics.hasLongTokenCell, 'long unbroken token cell rendered').toBe(true);

  const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
  expect(pdfBuffer.byteLength, 'A4 PDF generated').toBeGreaterThan(1000);
  expect(pdfBuffer.subarray(0, 5).toString('ascii'), 'valid PDF header').toBe('%PDF-');
});
