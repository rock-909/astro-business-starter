import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { createMarkdownProcessor } from '@astrojs/markdown-remark';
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

const PRINT_42_CHAR_TOKEN = 'ID20260123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const PRINT_256_CHAR_TOKEN = `TRACE2026VALVE${'0123456789ABCDEF'.repeat(15)}Z9`;

const PRINT_MULTI_ROW_MARKDOWN = [
  '## Compliance Matrix',
  '',
  'Summary paragraph before the print table verification.',
  '',
  '| Part Code | Material | Tolerance | Standard | Traceability Token | Final Column |',
  '| --- | --- | --- | --- | --- | --- |',
  `| SKU-2048 | Stainless Steel | 12.5 mm | ISO-9001 | ${PRINT_42_CHAR_TOKEN} | RIGHTEDGE1 |`,
  `| SKU-4096 | Anodized Aluminum | 8.0 mm | ISO-14001 | ${PRINT_256_CHAR_TOKEN} | RIGHTEDGE2 |`,
  ...Array.from(
    { length: 17 },
    (_, i) =>
      `| SKU-${3000 + i} | Carbon Alloy | ${(4.5 + i * 0.5).toFixed(1)} mm | ISO-9001 | BATCH-${1000 + i} | ${10 + (i % 15)} days |`,
  ),
  '',
  '## Audit Notes',
  '',
  'Closing section so the table of contents renders multiple navigation entries.',
].join('\n');

function extractPdfText(pdfBuffer: Buffer): string {
  const pdftotext = spawnSync('pdftotext', ['-', '-'], {
    input: pdfBuffer,
    encoding: 'utf8',
  });
  if (pdftotext.status === 0 && pdftotext.stdout.trim().length > 0) {
    return pdftotext.stdout;
  }

  // Fallback for environments without poppler's pdftotext: inflate FlateDecode PDF streams
  // and decode Chromium/Skia ToUnicode CMap glyph sequences directly in Node.
  const raw = pdfBuffer.toString('latin1');
  const streams: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (let match = streamRe.exec(raw); match; match = streamRe.exec(raw)) {
    const bytes = Buffer.from(match[1], 'latin1');
    try {
      streams.push(inflateSync(bytes).toString('latin1'));
    } catch {
      streams.push(match[1]);
    }
  }

  const glyphToUnicode = new Map<string, string>();
  const decodeUtf16BeHex = (hex: string) => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 4), 16));
    }
    return out;
  };

  for (const text of streams) {
    if (!text.includes('beginbfchar') && !text.includes('beginbfrange')) continue;

    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const entry of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        glyphToUnicode.set(entry[1].toUpperCase(), decodeUtf16BeHex(entry[2]));
      }
    }

    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const entry of block[1].matchAll(
        /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g,
      )) {
        const start = Number.parseInt(entry[1], 16);
        const end = Number.parseInt(entry[2], 16);
        let codePoint = Number.parseInt(entry[3], 16);
        const keyWidth = entry[1].length;
        for (let gid = start; gid <= end; gid += 1, codePoint += 1) {
          glyphToUnicode.set(
            gid.toString(16).toUpperCase().padStart(keyWidth, '0'),
            String.fromCodePoint(codePoint),
          );
        }
      }
    }
  }

  const decodeHexString = (hex: string) => {
    const upper = hex.toUpperCase();
    let out = '';
    for (let i = 0; i + 4 <= upper.length; i += 4) {
      out += glyphToUnicode.get(upper.slice(i, i + 4)) ?? '';
    }
    return out;
  };

  const parts: string[] = [];
  for (const text of streams) {
    if (!text.includes('BT') || !text.includes('ET')) continue;
    for (const tjArray of text.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
      let run = '';
      for (const item of tjArray[1].matchAll(/<([0-9A-Fa-f]+)>|\(([^)]*)\)/g)) {
        if (item[1]) run += decodeHexString(item[1]);
        else if (item[2]) run += item[2];
      }
      if (run) parts.push(run);
    }
    for (const tjHex of text.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
      const decoded = decodeHexString(tjHex[1]);
      if (decoded) parts.push(decoded);
    }
  }

  return parts.join('\n');
}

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
      const [mod, rehypeMod] = (await Promise.all([
        server.ssrLoadModule('/src/components/content/StaticContent.astro'),
        server.ssrLoadModule('/src/lib/rehype-content.ts'),
      ])) as [
        {
          default: Parameters<
            Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
          >[0];
        },
        {
          rehypeContent: Parameters<typeof createMarkdownProcessor>[0] extends {
            rehypePlugins?: (infer P)[];
          }
            ? P
            : never;
        },
      ];
      const processor = await createMarkdownProcessor({
        rehypePlugins: [rehypeMod.rehypeContent],
      });
      const { code, metadata } = await processor.render(content);
      const container = await AstroContainer.create();
      return await container.renderToString(mod.default, {
        props: {
          headings: metadata.headings,
          locale,
          showToc,
        },
        slots: {
          default: code,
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

  const readState = () =>
    container.evaluate((el) => {
      const containerRect = el.getBoundingClientRect();
      const lastHeader = el.querySelector<HTMLElement>('thead th:last-child');
      const lastCell = el.querySelector<HTMLElement>('tbody tr:first-child td:last-child');
      const headerRect = lastHeader?.getBoundingClientRect();
      const cellRect = lastCell?.getBoundingClientRect();
      return {
        scrollLeft: el.scrollLeft,
        maxScrollLeft: Math.max(0, el.scrollWidth - el.clientWidth),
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

  let state = await readState();
  expect(state.scrollLeft, 'initial .content-table scrollLeft').toBe(0);
  expect(state.maxScrollLeft, '.content-table has horizontal overflow to scroll').toBeGreaterThan(
    0,
  );

  // Press ArrowRight and wait for each real scroll movement to advance and settle until both
  // the last header and last cell in the first body row enter the container's visible bounds.
  while (
    !(state.headerVisible && state.cellVisible) &&
    state.scrollLeft < state.maxScrollLeft - 1
  ) {
    const prevScrollLeft = state.scrollLeft;
    await container.evaluate((el) => {
      const tracked = el as HTMLElement & { __scrollSettled?: boolean };
      tracked.__scrollSettled = false;
      el.addEventListener(
        'scrollend',
        () => {
          tracked.__scrollSettled = true;
        },
        { once: true },
      );
    });

    await page.keyboard.press('ArrowRight');

    await expect
      .poll(
        () =>
          container.evaluate((el, previous) => {
            const tracked = el as HTMLElement & { __scrollSettled?: boolean };
            return tracked.__scrollSettled === true && el.scrollLeft > previous;
          }, prevScrollLeft),
        {
          message: 'ArrowRight advances and settles .content-table scrollLeft',
          intervals: [50, 100, 100],
        },
      )
      .toBe(true);

    state = await readState();
  }

  expect(state.scrollLeft, 'ArrowRight scrolled .content-table').toBeGreaterThan(0);
  expect(state.headerVisible, 'last header reachable via keyboard').toBe(true);
  expect(state.cellVisible, 'last cell reachable via keyboard').toBe(true);
}

test('wide prose tables scroll cleanly without crushing words or overflowing page across viewports, locales, and TOC modes', async ({
  page,
  site,
  siteRoot,
}) => {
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

  const printMetrics = await page.evaluate(
    ({ token42, token256 }) => {
      const wrapper = document.querySelector<HTMLElement>('.static-content.has-toc');
      const toc = document.querySelector<HTMLElement>('.content-toc');
      const prose = document.querySelector<HTMLElement>('.prose');
      const tableWrapper = document.querySelector<HTMLElement>('.content-table');
      const table = tableWrapper?.querySelector<HTMLTableElement>('table');
      const headers = [...(table?.querySelectorAll<HTMLElement>('thead th') ?? [])];
      const rows = [...(table?.querySelectorAll<HTMLTableRowElement>('tbody tr') ?? [])];
      const lastHeader = headers.at(-1) ?? null;

      const measureTextFragments = (element: HTMLElement | null) => {
        if (!element) return { fragmentCount: 0, maxRight: 0 };
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const rects: DOMRect[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            if (rect.width > 0 && rect.height > 0) rects.push(rect);
          }
        }
        return {
          fragmentCount: rects.length,
          maxRight: rects.reduce((max, rect) => Math.max(max, rect.right), 0),
        };
      };

      const measureTokenRow = (token: string) => {
        const row = rows.find((tr) => tr.textContent?.includes(token)) ?? null;
        const cells = [...(row?.querySelectorAll<HTMLElement>('td') ?? [])];
        const tokenCell = cells.find((td) => td.textContent?.includes(token)) ?? null;
        const finalCell = cells.at(-1) ?? null;
        const tokenFragments = measureTextFragments(tokenCell);
        const finalFragments = measureTextFragments(finalCell);
        return {
          tokenLength: token.length,
          tokenFragmentCount: tokenFragments.fragmentCount,
          tokenMaxRight: tokenFragments.maxRight,
          tokenCellRight: tokenCell ? tokenCell.getBoundingClientRect().right : null,
          finalCellText: finalCell?.textContent?.trim() ?? null,
          finalCellWidth: finalCell ? finalCell.getBoundingClientRect().width : 0,
          finalCellRight: finalCell ? finalCell.getBoundingClientRect().right : null,
          finalCellTextMaxRight: finalFragments.maxRight,
        };
      };

      const printableRight = Math.min(
        window.innerWidth,
        prose ? prose.getBoundingClientRect().right : window.innerWidth,
      );

      return {
        wrapperDisplay: wrapper ? getComputedStyle(wrapper).display : null,
        tocDisplay: toc ? getComputedStyle(toc).display : null,
        tableOverflowX: tableWrapper ? getComputedStyle(tableWrapper).overflowX : null,
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        printableRight,
        tableRight: table ? table.getBoundingClientRect().right : null,
        row42: measureTokenRow(token42),
        row256: measureTokenRow(token256),
        lastHeaderText: lastHeader?.textContent?.trim() ?? null,
        lastHeaderWidth: lastHeader ? lastHeader.getBoundingClientRect().width : 0,
        lastHeaderRight: lastHeader ? lastHeader.getBoundingClientRect().right : null,
        rowCount: rows.length,
      };
    },
    { token42: PRINT_42_CHAR_TOKEN, token256: PRINT_256_CHAR_TOKEN },
  );

  expect(printMetrics.wrapperDisplay, 'print .static-content.has-toc display').toBe('block');
  expect(printMetrics.tocDisplay, 'print .content-toc display').toBe('none');
  expect(printMetrics.tableOverflowX, 'print .content-table overflow-x').toBe('visible');
  expect(printMetrics.rowCount, 'multi-row table rendered all rows').toBe(19);
  expect(
    printMetrics.docScrollWidth,
    'print page does not overflow A4 width horizontally',
  ).toBeLessThanOrEqual(printMetrics.innerWidth);
  expect(printMetrics.tableRight, 'print table stays within A4 usable width').toBeLessThanOrEqual(
    printMetrics.printableRight + 1,
  );

  for (const [label, row, expectedLength, expectedEdge] of [
    ['42-char reference row', printMetrics.row42, 42, 'RIGHTEDGE1'],
    ['256-char traceability row', printMetrics.row256, 256, 'RIGHTEDGE2'],
  ] as const) {
    expect(row.tokenLength, `${label} token length`).toBe(expectedLength);
    if (expectedLength >= 256) {
      expect(
        row.tokenFragmentCount,
        `${label} wraps across multiple lines in print`,
      ).toBeGreaterThan(1);
    } else {
      expect(row.tokenFragmentCount, `${label} renders visible text in print`).toBeGreaterThan(0);
    }
    expect(
      row.tokenMaxRight,
      `${label} wrapped token fragments stay within A4 usable width`,
    ).toBeLessThanOrEqual(printMetrics.printableRight + 1);
    expect(
      row.tokenCellRight,
      `${label} token cell stays within A4 usable width`,
    ).toBeLessThanOrEqual(printMetrics.printableRight + 1);
    expect(row.finalCellText, `${label} final column cell text`).toBe(expectedEdge);
    expect(row.finalCellWidth, `${label} final column cell has positive width`).toBeGreaterThan(0);
    expect(
      row.finalCellRight,
      `${label} final column cell stays within A4 usable width`,
    ).toBeLessThanOrEqual(printMetrics.printableRight + 1);
    expect(
      row.finalCellTextMaxRight,
      `${label} final column cell text stays within A4 usable width`,
    ).toBeLessThanOrEqual(printMetrics.printableRight + 1);
  }

  expect(printMetrics.lastHeaderText, 'last column header present').toBe('Final Column');
  expect(printMetrics.lastHeaderWidth, 'last column header has positive width').toBeGreaterThan(0);
  expect(
    printMetrics.lastHeaderRight,
    'last column header stays within A4 usable width',
  ).toBeLessThanOrEqual(printMetrics.printableRight + 1);

  const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
  expect(pdfBuffer.byteLength, 'A4 PDF generated').toBeGreaterThan(1000);
  expect(pdfBuffer.subarray(0, 5).toString('ascii'), 'valid PDF header').toBe('%PDF-');
  const compactPdfText = extractPdfText(pdfBuffer).replace(/\s+/g, '');
  expect(compactPdfText, 'A4 PDF output contains full unclipped RIGHTEDGE1').toContain(
    'RIGHTEDGE1',
  );
  expect(compactPdfText, 'A4 PDF output contains full unclipped RIGHTEDGE2').toContain(
    'RIGHTEDGE2',
  );
});
