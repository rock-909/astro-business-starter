import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { getViteConfig } from 'astro/config';
import { createServer, type PluginOption } from 'vite';
import { contrastRatio, installColorProbe } from './color-contrast';
import { test, expect, type Page, type Site } from './site-test';

type Locale = Site['locales'][number];
type PageKey = Site['pages'][number]['key'];
type ThemeChoice = 'dark' | 'light';

const SYNTHETIC_GA_ID = 'G-E2ETEST000';
const WHITE_RGB: readonly [number, number, number] = [255, 255, 255];
const MIN_TEXT_CONTRAST = 4.5;

const PRINT_PROBE_COLUMNS = Array.from({ length: 20 }, (_, index) => `Col${index + 1}`);
const PRINT_PROBE_MARKDOWN = [
  '## Scope and definitions',
  '',
  'Summary paragraph used to verify print layout behavior independently of site copy.',
  '',
  '## Data retention schedule',
  '',
  `| ${PRINT_PROBE_COLUMNS.join(' | ')} |`,
  `| ${PRINT_PROBE_COLUMNS.map(() => '---').join(' | ')} |`,
  `| ${PRINT_PROBE_COLUMNS.map((_, index) => `Value${index + 1}`).join(' | ')} |`,
  '',
  '## Contact and escalation',
  '',
  'Closing section so the table of contents renders multiple navigation entries.',
].join('\n');

const renderedProbeCache = new Map<string, Promise<string>>();

async function renderStaticContentProbe(
  siteRoot: string,
  locale: Locale,
  markdown = PRINT_PROBE_MARKDOWN,
  cacheSuffix = 'default',
): Promise<string> {
  const absoluteRoot = resolve(siteRoot);
  const cacheKey = `${absoluteRoot}::${locale}::${cacheSuffix}`;
  const cached = renderedProbeCache.get(cacheKey);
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
          content: markdown,
          locale,
          showToc: true,
        },
      });
    } finally {
      await server.close();
    }
  })();

  renderedProbeCache.set(cacheKey, task);
  return task;
}

const renderedIsolatedContactCache = new Map<string, Promise<Map<Locale, string>>>();
const VIRTUAL_SITE_DATA_ID = '\0isolated-print-site-data';
const ORIG_CONTACT_QUERY = '?__isolated_orig_contact';

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

async function renderIsolatedContactMains(
  siteRoot: string,
  siteOrigin: string,
  locales: readonly Locale[],
  contactPageKey: PageKey,
  mutateSiteData: (data: Record<string, unknown>) => void,
  cacheSuffix: string,
  prependContactMarkdown?: (locale: Locale) => string,
): Promise<Map<Locale, string>> {
  const absoluteRoot = resolve(siteRoot);
  const cacheKey = `${absoluteRoot}::${siteOrigin}::${locales.join(',')}::${contactPageKey}::${cacheSuffix}`;
  const cached = renderedIsolatedContactCache.get(cacheKey);
  if (cached) return cached;

  const task = (async () => {
    // Read-only in-memory overlay: never copy src/ or write to any file in siteRoot
    // (eliminating any possibility of write-through across symlinks/hardlinks or mode changes),
    // and keep wrapped contact modules anchored to their original directory via query forwarding
    // so relative imports like `./contact.md?raw` or `./messages.json` resolve identically.
    const siteDataPath = resolve(absoluteRoot, 'src', 'site-data.json');
    const siteDataRealPath = safeRealpath(siteDataPath);
    const siteData = JSON.parse(readFileSync(siteDataPath, 'utf8')) as Record<string, unknown>;
    mutateSiteData(siteData);
    const mutatedSiteDataModule = `export default ${JSON.stringify(siteData)};\n`;

    const contactOverridesByPath = new Map<
      string,
      { virtualId: string; origPath: string; prefix: string }
    >();
    const contactOverridesByVirtualId = new Map<string, { origPath: string; prefix: string }>();
    if (prependContactMarkdown) {
      for (const locale of locales) {
        const prefix = prependContactMarkdown(locale);
        if (!prefix) continue;
        const contactPath = resolve(absoluteRoot, 'src', 'content', locale, `${contactPageKey}.ts`);
        const contactRealPath = safeRealpath(contactPath);
        const virtualId = `\0isolated-print-contact:${locale}`;
        const entry = { virtualId, origPath: contactPath, prefix };
        contactOverridesByPath.set(contactPath, entry);
        contactOverridesByPath.set(contactRealPath, entry);
        contactOverridesByVirtualId.set(virtualId, { origPath: contactPath, prefix });
      }
    }

    const overlayPlugin: PluginOption = {
      name: 'isolated-contact-print-overlay',
      enforce: 'pre',
      async resolveId(source, importer, options) {
        if (source === VIRTUAL_SITE_DATA_ID) return VIRTUAL_SITE_DATA_ID;
        if (contactOverridesByVirtualId.has(source)) return source;
        if (source.endsWith(ORIG_CONTACT_QUERY)) return source;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (!resolved) return null;
        const queryIdx = resolved.id.indexOf('?');
        const cleanId = queryIdx >= 0 ? resolved.id.slice(0, queryIdx) : resolved.id;
        if (queryIdx < 0 && (cleanId === siteDataPath || cleanId === siteDataRealPath)) {
          return VIRTUAL_SITE_DATA_ID;
        }
        const contactOverride = contactOverridesByPath.get(cleanId);
        if (contactOverride && !resolved.id.endsWith(ORIG_CONTACT_QUERY)) {
          contactOverridesByVirtualId.set(contactOverride.virtualId, {
            origPath: cleanId,
            prefix: contactOverride.prefix,
          });
          return contactOverride.virtualId;
        }
        return null;
      },
      load(id) {
        if (id === VIRTUAL_SITE_DATA_ID) {
          return mutatedSiteDataModule;
        }
        const override = contactOverridesByVirtualId.get(id);
        if (override) {
          return [
            `import orig from ${JSON.stringify(`${override.origPath}${ORIG_CONTACT_QUERY}`)};`,
            `export default { ...orig, content: ${JSON.stringify(override.prefix)} + '\\n\\n' + orig.content };`,
          ].join('\n');
        }
        if (id.endsWith(ORIG_CONTACT_QUERY)) {
          const barePath = id.slice(0, -ORIG_CONTACT_QUERY.length);
          return readFileSync(barePath, 'utf8');
        }
        return null;
      },
    };

    const tempCacheDir = mkdtempSync(join(tmpdir(), 'astro-print-contact-cache-'));
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      const config = await getViteConfig(
        {
          root: absoluteRoot,
          publicDir: false,
          cacheDir: join(tempCacheDir, '.vite'),
          logLevel: 'silent',
          plugins: [overlayPlugin],
          define: {
            // Inject only the already-resolved public origin; never copy dotenv files with secrets.
            'import.meta.env.PUBLIC_SITE_URL': JSON.stringify(siteOrigin),
          },
          server: { middlewareMode: true, hmr: false },
        },
        {
          root: absoluteRoot,
          cacheDir: join(tempCacheDir, '.astro'),
          adapter: undefined,
          output: 'static',
          configFile: false,
        },
      )({ mode: 'production', command: 'serve' });
      server = await createServer(config);
      const mod = (await server.ssrLoadModule('/src/pages/[...path].astro')) as unknown as {
        default: Parameters<Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']>[0];
      };
      const container = await AstroContainer.create();
      const renderedByLocale = new Map<Locale, string>();
      for (const locale of locales) {
        const html = await container.renderToString(mod.default, {
          props: {
            locale,
            page: contactPageKey,
          },
        });
        const mainMatch = /<main\b[^>]*>[\s\S]*?<\/main>/.exec(html);
        if (!mainMatch) {
          throw new Error(
            `Isolated contact render did not produce <main> for ${cacheSuffix} (${locale})`,
          );
        }
        renderedByLocale.set(locale, mainMatch[0]);
      }
      return renderedByLocale;
    } finally {
      if (server) await server.close();
      rmSync(tempCacheDir, { recursive: true, force: true });
    }
  })();

  renderedIsolatedContactCache.set(cacheKey, task);
  return task;
}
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

const normalizePdfText = (text: string) => text.replace(/\s+/g, '');

type FontCMap = {
  map: Map<string, string>;
  codeLengths: number[];
};

function decodeUtf16BeHex(hex: string): string {
  if (hex.length <= 2) return String.fromCharCode(parseInt(hex, 16));
  const padded = hex.length % 4 === 0 ? hex : hex.padStart(Math.ceil(hex.length / 4) * 4, '0');
  let out = '';
  for (let i = 0; i < padded.length; i += 4) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 4), 16));
  }
  return out;
}

function parseToUnicodeCMap(cmapText: string): FontCMap {
  const countMatches = (re: RegExp) => (cmapText.match(re) ?? []).length;
  if (
    countMatches(/\bbegincodespacerange\b/g) !== countMatches(/\bendcodespacerange\b/g) ||
    countMatches(/\bbeginbfchar\b/g) !== countMatches(/\bendbfchar\b/g) ||
    countMatches(/\bbeginbfrange\b/g) !== countMatches(/\bendbfrange\b/g)
  ) {
    throw new Error('Truncated /ToUnicode CMap: unbalanced begin/end block');
  }

  const map = new Map<string, string>();
  const lengths = new Set<number>();

  for (const cs of cmapText.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const pair of cs[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      if (pair[1].length > 0) lengths.add(pair[1].length);
      if (pair[2].length > 0) lengths.add(pair[2].length);
    }
  }

  for (const bfchar of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of bfchar[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const src = pair[1].toUpperCase();
      lengths.add(src.length);
      map.set(src, decodeUtf16BeHex(pair[2]));
    }
  }

  // Single combined regex so `[...]` array targets cannot be mis-parsed as `<start> <end> <dst>`.
  const rangeRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
  for (const bfrange of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const entry of bfrange[1].matchAll(rangeRe)) {
      const start = parseInt(entry[1], 16);
      const end = parseInt(entry[2], 16);
      const width = entry[1].length;
      lengths.add(width);

      if (entry[3] !== undefined) {
        const dstHex = entry[3];
        const prefix = dstHex.length > 4 ? decodeUtf16BeHex(dstHex.slice(0, -4)) : '';
        let lastUnit = parseInt(dstHex.slice(-Math.min(4, dstHex.length)), 16);
        for (let code = start; code <= end; code++, lastUnit++) {
          map.set(
            code.toString(16).toUpperCase().padStart(width, '0'),
            prefix + String.fromCharCode(lastUnit),
          );
        }
      } else if (entry[4] !== undefined) {
        const targets = [...entry[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((item) => item[1]);
        targets.forEach((dstHex, idx) => {
          map.set(
            (start + idx).toString(16).toUpperCase().padStart(width, '0'),
            decodeUtf16BeHex(dstHex),
          );
        });
      }
    }
  }

  const codeLengths = [...lengths].sort((a, b) => b - a);
  return { map, codeLengths: codeLengths.length > 0 ? codeLengths : [4, 2] };
}

function extractBalancedPdfDict(text: string, openIndex: number): string {
  if (text.slice(openIndex, openIndex + 2) !== '<<') return '';
  let depth = 0;
  for (let i = openIndex; i < text.length - 1; i++) {
    const pair = text.slice(i, i + 2);
    if (pair === '<<') {
      depth++;
      i++;
    } else if (pair === '>>') {
      depth--;
      i++;
      if (depth === 0) return text.slice(openIndex + 2, i - 1);
    }
  }
  return '';
}

function unescapePdfLiteral(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const next = raw[i];
    if (next === '\r') {
      if (raw[i + 1] === '\n') i++;
    } else if (next === '\n') {
      // Line continuation
    } else if (next === 'n') {
      out += '\n';
    } else if (next === 'r') {
      out += '\r';
    } else if (next === 't') {
      out += '\t';
    } else if (next === 'b') {
      out += '\b';
    } else if (next === 'f') {
      out += '\f';
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) {
        oct += raw[++i];
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else {
      out += next;
    }
  }
  return out;
}

function decodeHexWithFont(rawHex: string, font: FontCMap | null): string {
  const clean = rawHex.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';
  const hex = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (!font) {
    let out = '';
    for (let i = 0; i < hex.length; i += 2) {
      out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    }
    return out;
  }
  let out = '';
  let i = 0;
  while (i < hex.length) {
    let matched = false;
    for (const len of font.codeLengths) {
      if (i + len <= hex.length) {
        const mapped = font.map.get(hex.slice(i, i + len));
        if (mapped !== undefined) {
          out += mapped;
          i += len;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      const step = font.codeLengths.find((len) => i + len <= hex.length) ?? 2;
      i += step;
    }
  }
  return out;
}

// Extracts per-page visible text from Chromium FlateDecode PDFs using each font's ToUnicode CMap.
function extractPdfPagesText(pdf: Buffer): string[] {
  const latin = pdf.toString('latin1');
  const objects = new Map<number, { body: string; bodyStart: number }>();
  const objRegex = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
  let match: RegExpExecArray | null;
  while ((match = objRegex.exec(latin)) !== null) {
    const bodyStart = match.index + match[0].length - match[2].length - 'endobj'.length;
    objects.set(Number(match[1]), { body: match[2], bodyStart });
  }

  const resolveStreamLength = (dictHeader: string, objNum: number): number | null => {
    const indirect = /\/Length\s+(\d+)\s+\d+\s+R\b/.exec(dictHeader);
    if (indirect) {
      const refObjNum = Number(indirect[1]);
      const refObj = objects.get(refObjNum);
      if (!refObj) {
        throw new Error(
          `PDF stream object ${objNum} references missing /Length object ${refObjNum} 0 R`,
        );
      }
      const intMatch = /^\s*(\d+)\s*$/.exec(refObj.body);
      if (!intMatch) {
        throw new Error(`PDF /Length object ${refObjNum} 0 R is not an integer`);
      }
      return Number(intMatch[1]);
    }
    const direct = /\/Length\s+(\d+)\b/.exec(dictHeader);
    if (direct) {
      return Number(direct[1]);
    }
    return null;
  };

  const decodeStream = (objNum: number): string => {
    const entry = objects.get(objNum);
    if (!entry) {
      throw new Error(`Missing PDF stream object ${objNum} 0 R`);
    }
    const streamMatch = /\bstream(?:\r\n|\n)/.exec(entry.body);
    if (!streamMatch) {
      throw new Error(`PDF object ${objNum} 0 R does not contain a stream`);
    }
    const dictHeader = entry.body.slice(0, streamMatch.index);
    const streamStart = entry.bodyStart + streamMatch.index + streamMatch[0].length;
    const declaredLength = resolveStreamLength(dictHeader, objNum);

    let rawBytes: Uint8Array;
    if (declaredLength !== null) {
      if (declaredLength < 0 || streamStart + declaredLength > pdf.length) {
        throw new Error(
          `PDF stream object ${objNum} 0 R declared /Length ${declaredLength} exceeds buffer bounds`,
        );
      }
      // Preserve stream payload byte-for-byte via resolved /Length without trimming trailing CR/LF.
      rawBytes = pdf.subarray(streamStart, streamStart + declaredLength);
    } else {
      const endStreamIdx = entry.body.lastIndexOf('endstream');
      if (endStreamIdx < 0 || entry.bodyStart + endStreamIdx < streamStart) {
        throw new Error(`PDF stream object ${objNum} 0 R is missing endstream`);
      }
      let streamEnd = entry.bodyStart + endStreamIdx;
      // Fallback when /Length is absent: strip at most the single PDF EOL preceding endstream.
      if (
        streamEnd >= streamStart + 2 &&
        pdf[streamEnd - 2] === 0x0d &&
        pdf[streamEnd - 1] === 0x0a
      ) {
        streamEnd -= 2;
      } else if (
        streamEnd > streamStart &&
        (pdf[streamEnd - 1] === 0x0a || pdf[streamEnd - 1] === 0x0d)
      ) {
        streamEnd -= 1;
      }
      rawBytes = pdf.subarray(streamStart, streamEnd);
    }

    if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(dictHeader)) {
      try {
        return inflateSync(rawBytes).toString('latin1');
      } catch (error) {
        throw new Error(
          `Failed to inflate FlateDecode stream in PDF object ${objNum} 0 R: ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    return Buffer.from(rawBytes).toString('latin1');
  };

  const fontCMaps = new Map<number, FontCMap>();
  for (const [objNum, entry] of objects) {
    const toUnicode = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(entry.body);
    if (!toUnicode) continue;
    const cmapObjNum = Number(toUnicode[1]);
    const cmapText = decodeStream(cmapObjNum);
    if (!cmapText.trim()) {
      throw new Error(
        `Empty /ToUnicode CMap stream ${cmapObjNum} 0 R referenced by font ${objNum} 0 R`,
      );
    }
    const cmap = parseToUnicodeCMap(cmapText);
    if (cmap.map.size === 0) {
      throw new Error(
        `Parsed empty /ToUnicode CMap stream ${cmapObjNum} 0 R referenced by font ${objNum} 0 R`,
      );
    }
    fontCMaps.set(objNum, cmap);
  }

  const resolveSubDict = (container: string, key: string): string | null => {
    const inlineRe = new RegExp(`\\/${key}\\s*<<`);
    const inlineMatch = inlineRe.exec(container);
    if (inlineMatch) {
      return extractBalancedPdfDict(container, inlineMatch.index + inlineMatch[0].length - 2);
    }
    const refRe = new RegExp(`\\/${key}\\s+(\\d+)\\s+\\d+\\s+R`);
    const refMatch = refRe.exec(container);
    if (refMatch) {
      return objects.get(Number(refMatch[1]))?.body ?? '';
    }
    return null;
  };

  // Per-resource font CMap scoping: an explicit /Resources dictionary starts fresh so parent
  // font CMaps never leak onto child Form XObjects or pages redefining the same font name.
  const resolveResourceMaps = (
    dictBody: string,
    parentFonts?: Map<string, FontCMap>,
    parentXObjs?: Map<string, number>,
  ) => {
    const resText = resolveSubDict(dictBody, 'Resources');
    if (resText === null) {
      return {
        fontNameToCMap: new Map<string, FontCMap>(parentFonts),
        xobjMap: new Map<string, number>(parentXObjs),
      };
    }
    const fontSource = resolveSubDict(resText, 'Font');
    const xobjSource = resolveSubDict(resText, 'XObject');
    const fontNameToCMap = new Map<string, FontCMap>();
    const xobjMap = new Map<string, number>();
    if (fontSource !== null) {
      for (const fm of fontSource.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
        const cmap = fontCMaps.get(Number(fm[2]));
        if (cmap) fontNameToCMap.set(fm[1], cmap);
        else fontNameToCMap.delete(fm[1]);
      }
    }
    if (xobjSource !== null) {
      for (const xm of xobjSource.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
        xobjMap.set(xm[1], Number(xm[2]));
      }
    }
    return { fontNameToCMap, xobjMap };
  };

  const extractFromStream = (
    streamText: string,
    fontNameToCMap: Map<string, FontCMap>,
    xobjMap: Map<string, number>,
    visited = new Set<number>(),
  ): string => {
    let currentFont: FontCMap | null = null;
    const chunks: string[] = [];
    let i = 0;

    while (i < streamText.length) {
      const ch = streamText[i];
      if (ch === '<') {
        if (streamText[i + 1] === '<') {
          i += 2;
          continue;
        }
        const close = streamText.indexOf('>', i + 1);
        if (close < 0) break;
        const inner = streamText.slice(i + 1, close);
        if (/^[0-9A-Fa-f\s]*$/.test(inner)) {
          chunks.push(decodeHexWithFont(inner, currentFont));
        }
        i = close + 1;
        continue;
      }
      if (ch === '(') {
        let depth = 1;
        let j = i + 1;
        while (j < streamText.length && depth > 0) {
          if (streamText[j] === '\\') {
            j += 2;
            continue;
          }
          if (streamText[j] === '(') depth++;
          else if (streamText[j] === ')') depth--;
          j++;
        }
        const unescaped = unescapePdfLiteral(streamText.slice(i + 1, j - 1));
        if (currentFont) {
          let hex = '';
          for (let k = 0; k < unescaped.length; k++) {
            hex += (unescaped.charCodeAt(k) & 0xff).toString(16).toUpperCase().padStart(2, '0');
          }
          chunks.push(decodeHexWithFont(hex, currentFont));
        } else {
          chunks.push(unescaped);
        }
        i = j;
        continue;
      }
      if (ch === '/') {
        const slice = streamText.slice(i);
        const tfMatch =
          /^\/([^\s/<>[\]()]+)\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?\s+Tf\b/.exec(slice);
        if (tfMatch) {
          currentFont = fontNameToCMap.get(tfMatch[1]) ?? null;
          i += tfMatch[0].length;
          continue;
        }
        const doMatch = /^\/([^\s/<>[\]()]+)\s+Do\b/.exec(slice);
        if (doMatch) {
          const xobjNum = xobjMap.get(doMatch[1]);
          if (xobjNum && !visited.has(xobjNum)) {
            visited.add(xobjNum);
            try {
              const xBody = objects.get(xobjNum)?.body ?? '';
              const { fontNameToCMap: xFonts, xobjMap: xObjs } = resolveResourceMaps(
                xBody,
                fontNameToCMap,
                xobjMap,
              );
              chunks.push(extractFromStream(decodeStream(xobjNum), xFonts, xObjs, visited));
            } finally {
              visited.delete(xobjNum);
            }
          }
          i += doMatch[0].length;
          continue;
        }
      }
      if (ch === 'T' && streamText[i + 1] === '*') {
        chunks.push(' ');
        i += 2;
        continue;
      }
      i++;
    }
    return chunks.join('');
  };

  const pages: string[] = [];
  for (const [, entry] of objects) {
    if (!/\/Type\s*\/Page\b(?!s)/.test(entry.body)) continue;
    const pageBody = entry.body;
    const { fontNameToCMap, xobjMap } = resolveResourceMaps(pageBody);

    let streamText = '';
    const singleContent = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageBody);
    const arrayContent = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageBody);
    if (singleContent) {
      streamText = decodeStream(Number(singleContent[1]));
    } else if (arrayContent) {
      for (const ref of arrayContent[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        streamText += '\n' + decodeStream(Number(ref[1]));
      }
    }
    pages.push(extractFromStream(streamText, fontNameToCMap, xobjMap).replace(/\s+/g, ' ').trim());
  }
  return pages;
}

async function measureContrastOnWhite(page: Page, selector: string) {
  const rgba = await page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const color = getComputedStyle(element).color;
      return window.rgba(color);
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

      const hasHeaderNav =
        site.pages.some(
          (entry) => 'nav' in entry && entry.nav === 'main' && entry.key !== 'contact',
        ) || site.navMenus.length > 0;
      const requiredChromeSelectors = [
        '[data-cookie-banner]',
        '.theme-switcher',
        '.skip-link',
        '.header-right',
        ...(hasHeaderNav ? ['.header-nav'] : []),
        ...(otherLocale ? [`[data-language-suggestion="${otherLocale}"]`] : []),
      ];
      const conditionalChromeSelectors = [
        ...(otherLocale ? [] : ['[data-language-suggestion]']),
        '.experiment-strip',
        '.mobile-menu',
        '[data-open-consent-item]',
      ];

      // Precondition: every required chrome control exists and has positive screen geometry before print.
      for (const selector of requiredChromeSelectors) {
        const locator = page.locator(selector);
        const count = await locator.count();
        expect(count, `${targetPath} (${theme}) required screen ${selector} count`).toBeGreaterThan(
          0,
        );
        for (let index = 0; index < count; index++) {
          const metrics = await locator.nth(index).evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return {
              display: getComputedStyle(element).display,
              width: rect.width,
              height: rect.height,
            };
          });
          expect(
            metrics.display,
            `${targetPath} (${theme}) screen ${selector}[${index}] display`,
          ).not.toBe('none');
          expect(
            metrics.width,
            `${targetPath} (${theme}) screen ${selector}[${index}] width`,
          ).toBeGreaterThan(0);
          expect(
            metrics.height,
            `${targetPath} (${theme}) screen ${selector}[${index}] height`,
          ).toBeGreaterThan(0);
        }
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
      for (const selector of requiredChromeSelectors) {
        const locator = page.locator(selector);
        const count = await locator.count();
        expect(count, `${targetPath} (${theme}) required print ${selector} count`).toBeGreaterThan(
          0,
        );
        for (let index = 0; index < count; index++) {
          const metrics = await locator.nth(index).evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return {
              display: getComputedStyle(element).display,
              width: rect.width,
              height: rect.height,
            };
          });
          expect(metrics.display, `${targetPath} (${theme}) ${selector}[${index}]`).toBe('none');
          expect(metrics.width, `${targetPath} (${theme}) ${selector}[${index}] width`).toBe(0);
          expect(metrics.height, `${targetPath} (${theme}) ${selector}[${index}] height`).toBe(0);
        }
      }

      for (const selector of conditionalChromeSelectors) {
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

    const expectedHeading = (await page.locator('main h1').textContent())?.trim() ?? '';
    expect(expectedHeading.length, `${targetPath} non-empty heading`).toBeGreaterThan(0);

    const pdf = await page.pdf({ format: 'A4', printBackground: false });
    expect(pdf.subarray(0, 5).toString('ascii'), `${targetPath} PDF header`).toBe('%PDF-');
    expect(pdf.length, `${targetPath} PDF bytes`).toBeGreaterThan(1024);
    expect(countPdfPages(pdf), `${targetPath} PDF page count`).toBeGreaterThanOrEqual(1);
    const pdfText = normalizePdfText(extractPdfPagesText(pdf).join('\n'));
    expect(pdfText.length, `${targetPath} decoded PDF text non-empty`).toBeGreaterThan(0);
    expect(pdfText, `${targetPath} decoded PDF preserves heading`).toContain(
      normalizePdfText(expectedHeading),
    );
  }
});

test('real StaticContent.astro print probe hides visible TOC, ungrids has-toc, and unclips overflowing tables', async ({
  page,
  site,
  siteRoot,
}) => {
  const locale = site.locales[0] as Locale;
  const pageKey = pickPrintablePageKey(site);
  const targetPath = site.pathFor(locale, pageKey);
  const probePath = '/__print-static-content-probe';
  const renderedStaticContent = await renderStaticContentProbe(siteRoot, locale);

  // Serve a loopback temporary document that reuses the built page's real stylesheet and shell
  // while replacing <main> with real StaticContent.astro output (multi-## TOC + wide table).
  await page.route(`**${probePath}`, async (route) => {
    const baseResponse = await route.fetch({
      url: new URL(targetPath, route.request().url()).href,
    });
    const baseHtml = await baseResponse.text();
    const probeMain = [
      '<main id="main-content" tabindex="-1">',
      '<div class="page-narrow">',
      '<div class="page-main">',
      '<header class="page-header"><h1>Print Layout Probe</h1></header>',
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

  await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
  const response = await page.goto(probePath);
  expect(response?.status(), probePath).toBe(200);

  // Screen preconditions: TOC is visible with positive geometry, layout is grid, table overflows.
  const screenProbe = await page.evaluate(() => {
    const wrapper = document.querySelector<HTMLElement>('.static-content.has-toc');
    const toc = document.querySelector<HTMLElement>('.content-toc');
    const table = document.querySelector<HTMLElement>('.content-table');
    const wrapperRect = wrapper?.getBoundingClientRect();
    const tocRect = toc?.getBoundingClientRect();
    return {
      hasWrapper: !!wrapper,
      wrapperDisplay: wrapper ? getComputedStyle(wrapper).display : null,
      wrapperWidth: wrapperRect?.width ?? 0,
      wrapperHeight: wrapperRect?.height ?? 0,
      hasToc: !!toc,
      tocDisplay: toc ? getComputedStyle(toc).display : null,
      tocWidth: tocRect?.width ?? 0,
      tocHeight: tocRect?.height ?? 0,
      hasTable: !!table,
      tableOverflowX: table ? getComputedStyle(table).overflowX : null,
      tableScrollWidth: table?.scrollWidth ?? 0,
      tableClientWidth: table?.clientWidth ?? 0,
    };
  });

  expect(screenProbe.hasWrapper, 'screen .static-content.has-toc exists').toBe(true);
  expect(screenProbe.wrapperDisplay, 'screen .static-content.has-toc display').toBe('grid');
  expect(screenProbe.wrapperWidth, 'screen .static-content.has-toc width').toBeGreaterThan(0);
  expect(screenProbe.wrapperHeight, 'screen .static-content.has-toc height').toBeGreaterThan(0);
  expect(screenProbe.hasToc, 'screen .content-toc exists').toBe(true);
  expect(screenProbe.tocDisplay, 'screen .content-toc display').not.toBe('none');
  expect(screenProbe.tocWidth, 'screen .content-toc width').toBeGreaterThan(0);
  expect(screenProbe.tocHeight, 'screen .content-toc height').toBeGreaterThan(0);
  expect(screenProbe.hasTable, 'screen .content-table exists').toBe(true);
  expect(screenProbe.tableOverflowX, 'screen .content-table overflow-x').toBe('auto');
  expect(
    screenProbe.tableScrollWidth,
    'screen .content-table actually overflows horizontally',
  ).toBeGreaterThan(screenProbe.tableClientWidth);

  // Print assertions: TOC hidden with zero geometry, has-toc switches to block, table unclips.
  await page.emulateMedia({ media: 'print', colorScheme: 'light' });
  const printProbe = await page.evaluate(() => {
    const wrapper = document.querySelector<HTMLElement>('.static-content.has-toc');
    const toc = document.querySelector<HTMLElement>('.content-toc');
    const table = document.querySelector<HTMLElement>('.content-table');
    const tocRect = toc?.getBoundingClientRect();
    return {
      wrapperDisplay: wrapper ? getComputedStyle(wrapper).display : null,
      tocDisplay: toc ? getComputedStyle(toc).display : null,
      tocWidth: tocRect?.width ?? -1,
      tocHeight: tocRect?.height ?? -1,
      tableOverflowX: table ? getComputedStyle(table).overflowX : null,
    };
  });

  expect(printProbe.tocDisplay, 'print .content-toc display').toBe('none');
  expect(printProbe.tocWidth, 'print .content-toc width').toBe(0);
  expect(printProbe.tocHeight, 'print .content-toc height').toBe(0);
  expect(printProbe.wrapperDisplay, 'print .static-content.has-toc display').toBe('block');
  expect(printProbe.tableOverflowX, 'print .content-table overflow-x').toBe('visible');
});

const SEMANTIC_BRAND_TOKENS = [
  { key: 'primaryText', cssVar: '--primary-text' },
  { key: 'accent', cssVar: '--accent' },
  { key: 'accentForeground', cssVar: '--accent-foreground' },
  { key: 'infoBorder', cssVar: '--info-border' },
  { key: 'infoForeground', cssVar: '--info-foreground' },
  { key: 'buttonPrimaryBg', cssVar: '--button-primary-bg' },
] as const;

type SemanticBrandKey = (typeof SEMANTIC_BRAND_TOKENS)[number]['key'];
type SemanticBrandSnapshot = Record<SemanticBrandKey, number[]> & {
  primaryButtonComputedBg: number[] | null;
};

// Three mutually distinct candidate colors per semantic token so the controlled synthetic probe
// is mathematically guaranteed to differ from both the site's light-screen and dark-screen colors.
const SYNTHETIC_SEMANTIC_CANDIDATES: Record<SemanticBrandKey, readonly [string, string, string]> = {
  primaryText: ['rgb(14, 116, 144)', 'rgb(134, 25, 143)', 'rgb(180, 83, 9)'],
  accent: ['rgb(207, 250, 254)', 'rgb(250, 232, 255)', 'rgb(254, 243, 199)'],
  accentForeground: ['rgb(22, 78, 99)', 'rgb(74, 4, 78)', 'rgb(120, 53, 15)'],
  infoBorder: ['rgb(34, 211, 238)', 'rgb(217, 70, 239)', 'rgb(245, 158, 11)'],
  infoForeground: ['rgb(21, 94, 117)', 'rgb(112, 26, 117)', 'rgb(146, 64, 14)'],
  buttonPrimaryBg: ['rgb(15, 118, 110)', 'rgb(159, 18, 57)', 'rgb(161, 98, 7)'],
};

async function readScreenThemeState(page: Page) {
  return page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const readRgba = (prop: string) => window.rgba(style.getPropertyValue(prop).trim());
    return {
      background: readRgba('--background'),
      foreground: readRgba('--foreground'),
      primaryText: readRgba('--primary-text'),
      accent: readRgba('--accent'),
      buttonPrimaryBg: readRgba('--button-primary-bg'),
      logoFilter: style.getPropertyValue('--logo-filter').trim(),
      dataTheme: document.documentElement.getAttribute('data-theme'),
    };
  });
}

async function readSemanticBrandTokens(page: Page): Promise<SemanticBrandSnapshot> {
  return page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const readRgba = (prop: string) => window.rgba(style.getPropertyValue(prop).trim());
    const primaryButton = document.querySelector<HTMLElement>(
      '.header-cta, .button:not(.outline):not(.ghost)',
    );
    return {
      primaryText: readRgba('--primary-text'),
      accent: readRgba('--accent'),
      accentForeground: readRgba('--accent-foreground'),
      infoBorder: readRgba('--info-border'),
      infoForeground: readRgba('--info-foreground'),
      buttonPrimaryBg: readRgba('--button-primary-bg'),
      primaryButtonComputedBg: primaryButton
        ? window.rgba(getComputedStyle(primaryButton).backgroundColor)
        : null,
    };
  });
}

async function patchNonPrintRootRules(page: Page, tokens: Record<string, string>): Promise<number> {
  return page.evaluate((semanticTokens) => {
    let patchedCount = 0;
    const walk = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) {
          const mediaText = rule.conditionText || rule.media.mediaText || '';
          if (/\bprint\b/i.test(mediaText) || /prefers-color-scheme\s*:\s*dark/i.test(mediaText)) {
            continue;
          }
          walk(rule.cssRules);
          continue;
        }
        if (rule instanceof CSSGroupingRule) {
          walk(rule.cssRules);
          continue;
        }
        if (rule instanceof CSSStyleRule) {
          const selectors = rule.selectorText.split(',').map((part) => part.trim());
          if (selectors.includes(':root') && !selectors.some((part) => part.includes('dark'))) {
            for (const [name, value] of Object.entries(semanticTokens)) {
              rule.style.setProperty(name, value);
            }
            patchedCount += 1;
          }
        }
      }
    };

    for (const sheet of document.styleSheets) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      walk(rules);
    }
    return patchedCount;
  }, tokens);
}

test('print preserves configured light-screen semantic brand tokens and restores screen themes', async ({
  page,
  site,
}) => {
  const pageKey = pickPrintablePageKey(site);
  const targetPath = site.pathFor(site.locales[0] as Locale, pageKey);

  // Sample the site's actual light-screen semantic tokens without mutating any raw brand tokens.
  await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'light');
  });
  const baselineResponse = await page.goto(targetPath);
  expect(baselineResponse?.status(), `${targetPath} (light baseline)`).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  const expectedLightBaseline = await readSemanticBrandTokens(page);
  if (expectedLightBaseline.primaryButtonComputedBg) {
    await expect
      .poll(async () => (await readSemanticBrandTokens(page)).primaryButtonComputedBg, {
        message: 'primary button background matches --button-primary-bg on light screen',
      })
      .toEqual(expectedLightBaseline.buttonPrimaryBg);
  }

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

    const beforeScreen = await readScreenThemeState(page);

    // Switch to print media: all screen themes must match the configured light-screen semantic baseline.
    await page.emulateMedia({ media: 'print', colorScheme: scenario.colorScheme });
    const inPrint = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const readRgba = (prop: string) => window.rgba(style.getPropertyValue(prop).trim());
      return {
        background: readRgba('--background'),
        logoFilter: style.getPropertyValue('--logo-filter').trim(),
      };
    });
    const inPrintSemantic = await readSemanticBrandTokens(page);

    expect(inPrint.background.slice(0, 3), `${scenario.label} print paper`).toEqual([
      255, 255, 255,
    ]);
    for (const { key, cssVar } of SEMANTIC_BRAND_TOKENS) {
      expect(inPrintSemantic[key], `${scenario.label} print ${cssVar}`).toEqual(
        expectedLightBaseline[key],
      );
    }
    if (inPrintSemantic.primaryButtonComputedBg) {
      await expect
        .poll(async () => (await readSemanticBrandTokens(page)).primaryButtonComputedBg, {
          message: `${scenario.label} print primary button background`,
        })
        .toEqual(expectedLightBaseline.buttonPrimaryBg);
    }
    expect(inPrint.logoFilter, `${scenario.label} print --logo-filter`).toBe('none');

    // Return to screen media: both explicit and system screen themes must restore identically.
    await page.emulateMedia({ media: 'screen', colorScheme: scenario.colorScheme });
    const afterScreen = await readScreenThemeState(page);

    expect(afterScreen, `${scenario.label} screen restoration`).toEqual(beforeScreen);
    if (scenario.expectDarkScreen) {
      expect(afterScreen.logoFilter, `${scenario.label} dark logo filter`).toBe('invert(1)');
    } else {
      expect(afterScreen.primaryText, `${scenario.label} light brand`).toEqual(
        expectedLightBaseline.primaryText,
      );
      expect(afterScreen.logoFilter, `${scenario.label} light logo filter`).toBe('none');
    }
  }
});

test('print tracks synthetic light-screen semantic brand tokens rather than hardcoded print colors', async ({
  page,
  site,
}) => {
  const pageKey = pickPrintablePageKey(site);
  const targetPath = site.pathFor(site.locales[0] as Locale, pageKey);

  // Sample both dark-screen and light-screen semantic colors first so every chosen synthetic
  // semantic color is guaranteed to differ from both screen themes regardless of site palette.
  await page.emulateMedia({ media: 'screen', colorScheme: 'dark' });
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'dark');
  });
  const darkBaselineResponse = await page.goto(targetPath);
  expect(darkBaselineResponse?.status(), `${targetPath} (synthetic dark baseline)`).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const unpatchedDark = await readSemanticBrandTokens(page);
  if (unpatchedDark.primaryButtonComputedBg) {
    await expect
      .poll(async () => (await readSemanticBrandTokens(page)).primaryButtonComputedBg, {
        message: 'primary button background settles on dark screen before synthetic patch',
      })
      .toEqual(unpatchedDark.buttonPrimaryBg);
  }
  const settledUnpatchedDark = await readSemanticBrandTokens(page);

  await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
  await page.addInitScript(() => {
    localStorage.setItem('theme', 'light');
  });
  const lightBaselineResponse = await page.goto(targetPath);
  expect(lightBaselineResponse?.status(), `${targetPath} (synthetic light baseline)`).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const unpatchedLight = await readSemanticBrandTokens(page);
  if (unpatchedLight.primaryButtonComputedBg) {
    await expect
      .poll(async () => (await readSemanticBrandTokens(page)).primaryButtonComputedBg, {
        message: 'primary button background settles on light screen before synthetic patch',
      })
      .toEqual(unpatchedLight.buttonPrimaryBg);
  }
  const settledUnpatchedLight = await readSemanticBrandTokens(page);

  const syntheticSemanticTokens = await page.evaluate(
    ({ light, dark, candidates, tokenSpecs }) => {
      const sameRgba = (a: number[], b: number[]) =>
        a.length === b.length && a.every((channel, index) => channel === b[index]);
      const chosen: Record<string, string> = {};
      for (const { key, cssVar } of tokenSpecs) {
        const picked = candidates[key].find((candidate) => {
          const rgba = window.rgba(candidate);
          return !sameRgba(light[key], rgba) && !sameRgba(dark[key], rgba);
        });
        if (!picked) {
          throw new Error(`No distinct synthetic candidate found for ${cssVar}`);
        }
        chosen[cssVar] = picked;
      }
      return chosen;
    },
    {
      light: settledUnpatchedLight,
      dark: settledUnpatchedDark,
      candidates: SYNTHETIC_SEMANTIC_CANDIDATES,
      tokenSpecs: SEMANTIC_BRAND_TOKENS,
    },
  );

  const baselinePatchedCount = await patchNonPrintRootRules(page, syntheticSemanticTokens);
  expect(baselinePatchedCount, 'patched non-print :root rules').toBeGreaterThan(0);

  const syntheticLightBaseline = await readSemanticBrandTokens(page);
  for (const { key, cssVar } of SEMANTIC_BRAND_TOKENS) {
    expect(
      syntheticLightBaseline[key],
      `synthetic light ${cssVar} must differ from original light`,
    ).not.toEqual(settledUnpatchedLight[key]);
    expect(
      syntheticLightBaseline[key],
      `synthetic light ${cssVar} must differ from original dark`,
    ).not.toEqual(settledUnpatchedDark[key]);
  }
  if (syntheticLightBaseline.primaryButtonComputedBg) {
    await expect
      .poll(async () => (await readSemanticBrandTokens(page)).primaryButtonComputedBg, {
        message: 'primary button background tracks synthetic --button-primary-bg on light screen',
      })
      .toEqual(syntheticLightBaseline.buttonPrimaryBg);
    const settledPrimaryButtonBg = (await readSemanticBrandTokens(page)).primaryButtonComputedBg;
    expect(
      settledPrimaryButtonBg,
      'synthetic primary button background must differ from original light',
    ).not.toEqual(settledUnpatchedLight.primaryButtonComputedBg);
    expect(
      settledPrimaryButtonBg,
      'synthetic primary button background must differ from original dark',
    ).not.toEqual(settledUnpatchedDark.primaryButtonComputedBg);
  }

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
    expect(response?.status(), `${targetPath} (synthetic ${scenario.label})`).toBe(200);

    const patchedCount = await patchNonPrintRootRules(page, syntheticSemanticTokens);
    expect(
      patchedCount,
      `synthetic ${scenario.label} patched non-print :root rules`,
    ).toBeGreaterThan(0);

    const beforeScreen = await readScreenThemeState(page);

    await page.emulateMedia({ media: 'print', colorScheme: scenario.colorScheme });
    const inPrintSemantic = await readSemanticBrandTokens(page);

    for (const { key, cssVar } of SEMANTIC_BRAND_TOKENS) {
      expect(inPrintSemantic[key], `synthetic ${scenario.label} print ${cssVar}`).toEqual(
        syntheticLightBaseline[key],
      );
    }
    if (inPrintSemantic.primaryButtonComputedBg) {
      await expect
        .poll(async () => (await readSemanticBrandTokens(page)).primaryButtonComputedBg, {
          message: `synthetic ${scenario.label} print primary button background`,
        })
        .toEqual(syntheticLightBaseline.buttonPrimaryBg);
    }

    await page.emulateMedia({ media: 'screen', colorScheme: scenario.colorScheme });
    const afterScreen = await readScreenThemeState(page);
    expect(afterScreen, `synthetic ${scenario.label} screen restoration`).toEqual(beforeScreen);
    if (scenario.expectDarkScreen) {
      expect(afterScreen.logoFilter, `synthetic ${scenario.label} dark logo filter`).toBe(
        'invert(1)',
      );
    } else {
      expect(afterScreen.primaryText, `synthetic ${scenario.label} light brand`).toEqual(
        syntheticLightBaseline.primaryText,
      );
      expect(afterScreen.logoFilter, `synthetic ${scenario.label} light logo filter`).toBe('none');
    }
  }
});

test('print hides inquiry form chrome and errors, prevents data leakage, preserves receipt/legal/contact info, and collapses page-split', async ({
  page,
  site,
}) => {
  const contactPage = site.pages.find((entry) => (entry.kind as string) === 'contact');
  if (!contactPage) return;

  const address = [
    site.site.company?.location?.address,
    site.site.company?.location?.city,
    site.site.company?.location?.country,
  ]
    .filter(Boolean)
    .join(', ');
  const hasActionableContactChannel = Boolean(
    site.site.contact.email || site.site.contact.phone || site.site.contact.whatsapp,
  );
  const hasContactMethods = Boolean(hasActionableContactChannel || address);

  const syntheticLeakStrings = [
    'SYNTH_BUYER_NAME',
    'synth.buyer@example.invalid',
    'SYNTH_MESSAGE_BODY',
    'SYNTH_FIELD_ERR',
    'SYNTH_FORM_ERR',
    'SYNTH_LEAK_QUERY',
    'SYNTH_LEAK_TOKEN',
    'SYNTH_LEAK_HASH',
  ] as const;

  for (const locale of site.locales as readonly Locale[]) {
    const contactPath = site.pathFor(locale, contactPage.key);
    const expectedCanonicalUrl = site.canonical(locale, contactPage.key);

    await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
    const response = await page.goto(
      `${contactPath}?utm_source=SYNTH_LEAK_QUERY&token=SYNTH_LEAK_TOKEN#SYNTH_LEAK_HASH`,
    );
    expect(response?.status(), contactPath).toBe(200);

    const contactHeading = (await page.locator('main h1').textContent())?.trim() ?? '';
    expect(contactHeading.length, `${contactPath} non-empty heading`).toBeGreaterThan(0);

    // Screen preconditions: form controls visible; print-only fallback URL hidden on screen.
    await expect(page.locator('#fullName')).toBeVisible();
    await expect(page.locator('#email')).toBeVisible();
    await expect(page.locator('#message')).toBeVisible();
    await expect(page.locator('[data-submit]')).toBeVisible();
    if (hasContactMethods) {
      await expect(page.locator('.contact-methods')).toBeVisible();
    } else {
      expect(await page.locator('.contact-methods').count()).toBe(0);
    }
    if (hasActionableContactChannel) {
      expect(await page.locator('.contact-print-url').count()).toBe(0);
    } else {
      const printUrlScreen = await page.locator('.contact-print-url').evaluate((el) => ({
        display: getComputedStyle(el).display,
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height,
      }));
      expect(printUrlScreen.display, `${contactPath} screen .contact-print-url`).toBe('none');
      expect(printUrlScreen.width).toBe(0);
      expect(printUrlScreen.height).toBe(0);
    }

    // Empty form in print: empty .form-status collapses with zero geometry.
    await page.emulateMedia({ media: 'print', colorScheme: 'light' });
    const emptyStatusPrint = await page.locator('[data-form-status]').evaluate((el) => ({
      display: getComputedStyle(el).display,
      height: el.getBoundingClientRect().height,
    }));
    expect(emptyStatusPrint.display, `${contactPath} empty .form-status in print`).toBe('none');
    expect(emptyStatusPrint.height, `${contactPath} empty .form-status height`).toBe(0);

    // Populate synthetic form values, draft notice, field error, and error status.
    await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
    await page.fill('#fullName', 'SYNTH_BUYER_NAME');
    await page.fill('#email', 'synth.buyer@example.invalid');
    await page.fill('#message', 'SYNTH_MESSAGE_BODY');
    await page.evaluate(() => {
      const draftNotice = document.querySelector<HTMLElement>('[data-draft-notice]');
      if (draftNotice) draftNotice.hidden = false;
      const fieldError = document.querySelector<HTMLElement>('#fullName-error');
      if (fieldError) {
        fieldError.textContent = 'SYNTH_FIELD_ERR';
        fieldError.hidden = false;
      }
      const status = document.querySelector<HTMLElement>('[data-form-status]');
      if (status) {
        status.dataset.state = 'error';
        status.textContent = 'Error: SYNTH_FORM_ERR';
      }
    });

    await page.emulateMedia({ media: 'print', colorScheme: 'light' });

    const t = site.messages(locale);
    const hasDraftNotice = Boolean(t.inquiry.form.draft);
    const { privacy, terms } = t.footer.sections.support;
    const legalLinks = {
      '{privacy}': { text: privacy, href: site.pathFor(locale, 'privacy') },
      '{terms}': { text: terms, href: site.pathFor(locale, 'terms') },
    } as const;
    const expectedPrivacyText = t.inquiry.form.privacyNotice.replace(
      /\{privacy\}|\{terms\}/g,
      (token) => legalLinks[token as keyof typeof legalLinks].text,
    );
    const expectedPrivacyLinks = (
      t.inquiry.form.privacyNotice.match(/\{privacy\}|\{terms\}/g) ?? []
    ).map((token) => legalLinks[token as keyof typeof legalLinks]);

    const draftNoticeLocator = page.locator('.draft-notice');
    if (hasDraftNotice) {
      expect(
        await draftNoticeLocator.count(),
        `${contactPath} .draft-notice count`,
      ).toBeGreaterThan(0);
      const draftMetrics = await draftNoticeLocator.first().evaluate((el) => ({
        display: getComputedStyle(el).display,
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height,
      }));
      expect(draftMetrics.display, `${contactPath} print .draft-notice`).toBe('none');
      expect(draftMetrics.width, `${contactPath} print .draft-notice width`).toBe(0);
      expect(draftMetrics.height, `${contactPath} print .draft-notice height`).toBe(0);
    } else {
      expect(await draftNoticeLocator.count(), `${contactPath} .draft-notice count`).toBe(0);
    }

    const hiddenFormSelectors = [
      '.field-pair',
      '.field',
      'input',
      'textarea',
      'button',
      '.honeypot',
      '.verification',
      '.field-error',
      '.field-counter',
      '.submit-actions',
      '[data-form-status]',
    ];
    for (const selector of hiddenFormSelectors) {
      const locator = page.locator(selector);
      const count = await locator.count();
      expect(count, `${contactPath} ${selector} count`).toBeGreaterThan(0);
      for (let index = 0; index < count; index++) {
        const metrics = await locator.nth(index).evaluate((el) => ({
          display: getComputedStyle(el).display,
          width: el.getBoundingClientRect().width,
          height: el.getBoundingClientRect().height,
        }));
        expect(metrics.display, `${contactPath} print ${selector}[${index}]`).toBe('none');
        expect(metrics.width, `${contactPath} print ${selector}[${index}] width`).toBe(0);
        expect(metrics.height, `${contactPath} print ${selector}[${index}] height`).toBe(0);
      }
    }

    const splitDisplay = await page
      .locator('.page-split')
      .evaluate((el) => getComputedStyle(el).display);
    expect(splitDisplay, `${contactPath} print .page-split display`).toBe('block');

    if (expectedPrivacyText.trim()) {
      await expect(page.locator('.privacy-notice')).toBeVisible();
    }
    await expect(page.locator('.privacy-notice')).toHaveText(expectedPrivacyText);
    const privacyLinks = page.locator('.privacy-notice a[href]');
    await expect(privacyLinks).toHaveCount(expectedPrivacyLinks.length);
    await expect(privacyLinks).toHaveText(expectedPrivacyLinks.map((item) => item.text));
    for (let index = 0; index < expectedPrivacyLinks.length; index++) {
      await expect(privacyLinks.nth(index)).toBeVisible();
      await expect(privacyLinks.nth(index)).toHaveAttribute(
        'href',
        expectedPrivacyLinks[index].href,
      );
    }

    if (hasContactMethods) {
      await expect(page.locator('.contact-methods')).toBeVisible();
      if (site.site.contact.email) {
        await expect(page.locator('.contact-methods')).toContainText(site.site.contact.email);
      }
      if (site.site.contact.phone) {
        await expect(page.locator('.contact-methods')).toContainText(site.site.contact.phone);
      }
      if (site.site.contact.whatsapp) {
        await expect(page.locator('.contact-methods')).toContainText(site.site.contact.whatsapp);
      }
      if (address) {
        await expect(page.locator('.contact-methods address')).toContainText(address);
      }
    }
    if (hasActionableContactChannel) {
      expect(await page.locator('.contact-print-url').count()).toBe(0);
    } else {
      await expect(page.locator('.contact-print-url')).toBeVisible();
      await expect(page.locator('.contact-print-url a')).toHaveAttribute(
        'href',
        expectedCanonicalUrl,
      );
      await expect(page.locator('.contact-print-url')).toContainText(expectedCanonicalUrl);
    }

    // Verify real A4 PDF decodes known-visible content BEFORE checking privacy negatives.
    const errorStatePdf = await page.pdf({ format: 'A4', printBackground: false });
    const errorStateText = normalizePdfText(extractPdfPagesText(errorStatePdf).join('\n'));
    expect(errorStateText.length, `${contactPath} error-state PDF decoded text`).toBeGreaterThan(0);
    expect(errorStateText, `${contactPath} PDF preserves contact heading`).toContain(
      normalizePdfText(contactHeading),
    );
    if (expectedPrivacyText.trim()) {
      expect(errorStateText, `${contactPath} PDF preserves privacy notice`).toContain(
        normalizePdfText(expectedPrivacyText),
      );
    }
    if (site.site.contact.email) {
      expect(errorStateText, `${contactPath} PDF preserves contact email`).toContain(
        normalizePdfText(site.site.contact.email),
      );
    }
    if (site.site.contact.phone) {
      expect(errorStateText, `${contactPath} PDF preserves contact phone`).toContain(
        normalizePdfText(site.site.contact.phone),
      );
    }
    if (site.site.contact.whatsapp) {
      expect(errorStateText, `${contactPath} PDF preserves contact whatsapp`).toContain(
        normalizePdfText(site.site.contact.whatsapp),
      );
    }
    if (address) {
      expect(errorStateText, `${contactPath} PDF preserves company address/location`).toContain(
        normalizePdfText(address),
      );
    }
    if (!hasActionableContactChannel) {
      expect(errorStateText, `${contactPath} PDF includes canonical contact URL`).toContain(
        normalizePdfText(expectedCanonicalUrl),
      );
    }
    for (const forbidden of syntheticLeakStrings) {
      expect(errorStateText, `${contactPath} PDF must not leak ${forbidden}`).not.toContain(
        forbidden,
      );
    }

    // Warning and info statuses stay hidden in print; populated success receipt is preserved without focus ring.
    for (const nonSuccessState of ['warning', 'info'] as const) {
      const hiddenDisplay = await page.evaluate((state) => {
        const status = document.querySelector<HTMLElement>('[data-form-status]')!;
        status.dataset.state = state;
        status.textContent = `SYNTH_${state.toUpperCase()}_STATUS`;
        return getComputedStyle(status).display;
      }, nonSuccessState);
      expect(
        hiddenDisplay,
        `${contactPath} print .form-status[data-state=${nonSuccessState}]`,
      ).toBe('none');
    }

    const receiptMetrics = await page.evaluate(() => {
      const status = document.querySelector<HTMLElement>('[data-form-status]')!;
      status.dataset.state = 'success';
      status.innerHTML = '<strong>Done:</strong> Reference: INQ-SYNTH-7788';
      status.focus();
      const style = getComputedStyle(status);
      return {
        display: style.display,
        breakInside: style.breakInside,
        outlineStyle: style.outlineStyle,
        height: status.getBoundingClientRect().height,
      };
    });
    expect(receiptMetrics.display, `${contactPath} print success receipt display`).not.toBe('none');
    expect(receiptMetrics.height, `${contactPath} print success receipt height`).toBeGreaterThan(0);
    expect(receiptMetrics.breakInside, `${contactPath} print success receipt break-inside`).toBe(
      'avoid',
    );
    expect(receiptMetrics.outlineStyle, `${contactPath} print success receipt focus ring`).toBe(
      'none',
    );

    const receiptPdf = await page.pdf({ format: 'A4', printBackground: false });
    const receiptText = normalizePdfText(extractPdfPagesText(receiptPdf).join('\n'));
    expect(receiptText.length, `${contactPath} receipt PDF decoded text`).toBeGreaterThan(0);
    expect(receiptText, `${contactPath} receipt PDF preserves contact heading`).toContain(
      normalizePdfText(contactHeading),
    );
    expect(receiptText, `${contactPath} PDF preserves success receipt reference`).toContain(
      'INQ-SYNTH-7788',
    );
    if (site.site.contact.phone) {
      expect(receiptText, `${contactPath} receipt PDF preserves contact phone`).toContain(
        normalizePdfText(site.site.contact.phone),
      );
    }
    if (!hasActionableContactChannel) {
      expect(receiptText, `${contactPath} receipt PDF includes canonical contact URL`).toContain(
        normalizePdfText(expectedCanonicalUrl),
      );
    }
    for (const forbidden of syntheticLeakStrings) {
      expect(receiptText, `${contactPath} receipt PDF must not leak ${forbidden}`).not.toContain(
        forbidden,
      );
    }

    await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
    await expect(page.locator('#fullName')).toBeVisible();
  }
});

test('fixture-owned inquiry draft notice stays hidden while privacy notice links remain visible in print and A4 PDF', async ({
  page,
  site,
}) => {
  const locale = site.locales[0] as Locale;
  const targetPath = site.pathFor(locale, pickPrintablePageKey(site));
  const probePath = '/__print-inquiry-fixture-probe';
  const privacyHref = site.pathFor(locale, 'privacy');
  const termsHref = site.pathFor(locale, 'terms');

  await page.route(`**${probePath}`, async (route) => {
    const baseResponse = await route.fetch({
      url: new URL(targetPath, route.request().url()).href,
    });
    const baseHtml = await baseResponse.text();
    const probeMain = [
      '<main id="main-content" tabindex="-1">',
      '<div class="page-split">',
      '<div class="page-main">',
      '<header class="page-header"><h1>Inquiry Print Fixture</h1></header>',
      '<section class="inquiry" id="inquiry" aria-label="Contact form">',
      '<form data-inquiry-form novalidate>',
      '<div class="draft-notice" data-draft-notice>',
      '<div class="draft-notice-copy">',
      '<p>SYNTH_FIXTURE_DRAFT_RESTORED</p>',
      '<p class="draft-notice-error" id="draft-error" data-draft-error role="alert">SYNTH_FIXTURE_DRAFT_ERROR</p>',
      '</div>',
      '<button type="button" class="button outline draft-discard" data-draft-discard>SYNTH_FIXTURE_DRAFT_DISCARD</button>',
      '</div>',
      `<p class="privacy-notice">SYNTH_FIXTURE_PRIVACY_PREFIX <a class="text-link" href="${privacyHref}">SYNTH_FIXTURE_PRIVACY_LINK</a> / <a class="text-link" href="${termsHref}">SYNTH_FIXTURE_TERMS_LINK</a>.</p>`,
      '</form>',
      '</section>',
      '</div>',
      '</div>',
      '</main>',
    ].join('');
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: baseHtml.replace(/<main\b[^>]*>[\s\S]*?<\/main>/, probeMain),
    });
  });

  await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
  const response = await page.goto(probePath);
  expect(response?.status(), probePath).toBe(200);

  // Screen preconditions: both draft notice and privacy links are visible.
  await expect(page.locator('.draft-notice')).toBeVisible();
  await expect(page.locator('.privacy-notice')).toBeVisible();
  await expect(page.locator('.privacy-notice a[href]')).toHaveCount(2);

  // Print media: draft notice collapses completely while privacy notice and both links stay visible.
  await page.emulateMedia({ media: 'print', colorScheme: 'light' });
  const draftMetrics = await page.locator('.draft-notice').evaluate((el) => ({
    display: getComputedStyle(el).display,
    width: el.getBoundingClientRect().width,
    height: el.getBoundingClientRect().height,
  }));
  expect(draftMetrics.display, 'fixture print .draft-notice display').toBe('none');
  expect(draftMetrics.width, 'fixture print .draft-notice width').toBe(0);
  expect(draftMetrics.height, 'fixture print .draft-notice height').toBe(0);

  await expect(page.locator('.privacy-notice')).toBeVisible();
  const fixtureLinks = page.locator('.privacy-notice a[href]');
  await expect(fixtureLinks).toHaveCount(2);
  await expect(fixtureLinks).toHaveText(['SYNTH_FIXTURE_PRIVACY_LINK', 'SYNTH_FIXTURE_TERMS_LINK']);
  await expect(fixtureLinks.nth(0)).toBeVisible();
  await expect(fixtureLinks.nth(0)).toHaveAttribute('href', privacyHref);
  await expect(fixtureLinks.nth(1)).toBeVisible();
  await expect(fixtureLinks.nth(1)).toHaveAttribute('href', termsHref);

  // Real A4 PDF: positively verify visible heading & privacy links BEFORE privacy negatives.
  const pdf = await page.pdf({ format: 'A4', printBackground: false });
  const pdfText = normalizePdfText(extractPdfPagesText(pdf).join('\n'));
  expect(pdfText.length, 'fixture PDF decoded text non-empty').toBeGreaterThan(0);
  for (const required of [
    'InquiryPrintFixture',
    'SYNTH_FIXTURE_PRIVACY_PREFIX',
    'SYNTH_FIXTURE_PRIVACY_LINK',
    'SYNTH_FIXTURE_TERMS_LINK',
  ]) {
    expect(pdfText, `fixture PDF preserves ${required}`).toContain(required);
  }
  for (const forbidden of [
    'SYNTH_FIXTURE_DRAFT_RESTORED',
    'SYNTH_FIXTURE_DRAFT_ERROR',
    'SYNTH_FIXTURE_DRAFT_DISCARD',
  ]) {
    expect(pdfText, `fixture PDF must not leak ${forbidden}`).not.toContain(forbidden);
  }
});

test('isolated country-only and phone-only site configs render real contact print channels and pass positive A4 PDF checks', async ({
  page,
  site,
  siteRoot,
}) => {
  const contactPage = site.pages.find((entry) => (entry.kind as string) === 'contact');
  test.skip(!contactPage, 'Site has no contact page');
  if (!contactPage) return;

  const locales = site.locales as Locale[];

  const syntheticLeakStrings = [
    'SYNTH_BUYER_NAME',
    'synth.buyer@example.invalid',
    'SYNTH_MESSAGE_BODY',
    'SYNTH_FIELD_ERR',
    'SYNTH_FORM_ERR',
    'SYNTH_DRAFT_MARKER',
    'SYNTH_LEAK_QUERY',
    'SYNTH_LEAK_TOKEN',
    'SYNTH_LEAK_HASH',
  ] as const;

  const scenarios: readonly {
    name: string;
    expectPrintUrl: boolean;
    mutateSiteData: (data: Record<string, unknown>) => void;
    prependContactMarkdown?: (locale: Locale) => string;
    requiredPdfTokens: (canonicalUrl: string) => string[];
  }[] = [
    {
      name: 'country-only',
      expectPrintUrl: true,
      mutateSiteData: (data: Record<string, unknown>) => {
        data.contact = {};
        const existingCompany =
          data.company && typeof data.company === 'object'
            ? { ...(data.company as Record<string, unknown>) }
            : {};
        data.company = {
          ...existingCompany,
          location: { country: 'SynthCountryOnly' },
        };
      },
      requiredPdfTokens: (canonicalUrl: string) => [
        'SynthCountryOnly',
        normalizePdfText(canonicalUrl),
      ],
    },
    {
      name: 'phone-only',
      expectPrintUrl: false,
      mutateSiteData: (data: Record<string, unknown>) => {
        data.contact = { phone: '+1-555-0199' };
        if (data.company && typeof data.company === 'object') {
          const company = { ...(data.company as Record<string, unknown>) };
          delete company.location;
          data.company = company;
        }
      },
      requiredPdfTokens: () => ['+1-555-0199'],
    },
    {
      name: 'phone-only-with-body-url',
      expectPrintUrl: false,
      mutateSiteData: (data: Record<string, unknown>) => {
        data.contact = { phone: '+1-555-0199' };
        if (data.company && typeof data.company === 'object') {
          const company = { ...(data.company as Record<string, unknown>) };
          delete company.location;
          data.company = company;
        }
      },
      prependContactMarkdown: (locale: Locale) => site.canonical(locale, contactPage.key),
      requiredPdfTokens: (canonicalUrl: string) => ['+1-555-0199', normalizePdfText(canonicalUrl)],
    },
  ];

  for (const scenario of scenarios) {
    const renderedMains = await renderIsolatedContactMains(
      siteRoot,
      site.site.baseUrl,
      locales,
      contactPage.key,
      scenario.mutateSiteData,
      scenario.name,
      scenario.prependContactMarkdown,
    );

    for (const locale of locales) {
      const label = `${scenario.name} (${locale})`;
      const contactPath = site.pathFor(locale, contactPage.key);
      const canonicalContactUrl = site.canonical(locale, contactPage.key);
      const probePath = `/__print-contact-${scenario.name}-${locale}-real`;
      const renderedMain = renderedMains.get(locale)!;

      await page.route(`**${probePath}*`, async (route) => {
        const baseResponse = await route.fetch({
          url: new URL(contactPath, route.request().url()).href,
        });
        const baseHtml = await baseResponse.text();
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: baseHtml.replace(/<main\b[^>]*>[\s\S]*?<\/main>/, renderedMain),
        });
      });

      await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
      const response = await page.goto(
        `${probePath}?utm_source=SYNTH_LEAK_QUERY&token=SYNTH_LEAK_TOKEN#SYNTH_LEAK_HASH`,
      );
      expect(response?.status(), label).toBe(200);

      const contactHeading = (await page.locator('main h1').textContent())?.trim() ?? '';
      expect(contactHeading.length, `${label} non-empty heading`).toBeGreaterThan(0);
      const privacyNoticeText = (await page.locator('.privacy-notice').textContent())?.trim() ?? '';
      expect(privacyNoticeText.length, `${label} non-empty privacy notice`).toBeGreaterThan(0);

      // Screen preconditions: real rendered .contact-methods visible; .contact-print-url hidden on screen when rendered.
      await expect(page.locator('.contact-methods')).toBeVisible();
      if (scenario.expectPrintUrl) {
        expect(
          await page.locator('.contact-print-url').count(),
          `${label} renders .contact-print-url`,
        ).toBe(1);
        const printUrlScreen = await page.locator('.contact-print-url').evaluate((el) => ({
          display: getComputedStyle(el).display,
          width: el.getBoundingClientRect().width,
          height: el.getBoundingClientRect().height,
        }));
        expect(printUrlScreen.display, `${label} screen .contact-print-url`).toBe('none');
        expect(printUrlScreen.width).toBe(0);
        expect(printUrlScreen.height).toBe(0);
      } else {
        expect(
          await page.locator('.contact-print-url').count(),
          `${label} no .contact-print-url`,
        ).toBe(0);
      }

      // Populate real rendered form controls with synthetic buyer values and error probes.
      await page.fill('#fullName', 'SYNTH_BUYER_NAME');
      await page.fill('#email', 'synth.buyer@example.invalid');
      await page.fill('#message', 'SYNTH_MESSAGE_BODY');
      await page.evaluate(() => {
        const draftNotice = document.querySelector<HTMLElement>('[data-draft-notice]');
        if (draftNotice) {
          draftNotice.hidden = false;
          const draftError = draftNotice.querySelector<HTMLElement>('[data-draft-error]');
          if (draftError) draftError.textContent = 'SYNTH_DRAFT_MARKER';
        }
        const fieldError = document.querySelector<HTMLElement>('#fullName-error');
        if (fieldError) {
          fieldError.textContent = 'SYNTH_FIELD_ERR';
          fieldError.hidden = false;
        }
        const status = document.querySelector<HTMLElement>('[data-form-status]');
        if (status) {
          status.dataset.state = 'error';
          status.textContent = 'Error: SYNTH_FORM_ERR';
        }
      });

      // Print media assertions against the real rendered [...path].astro output.
      await page.emulateMedia({ media: 'print', colorScheme: 'light' });
      await expect(page.locator('.contact-methods')).toBeVisible();
      if (scenario.expectPrintUrl) {
        await expect(page.locator('.contact-print-url')).toBeVisible();
        await expect(page.locator('.contact-print-url a')).toHaveAttribute(
          'href',
          canonicalContactUrl,
        );
      } else {
        expect(
          await page.locator('.contact-print-url').count(),
          `${label} print no .contact-print-url`,
        ).toBe(0);
      }

      // Real A4 PDF: positive non-empty decoder & visible body assertions MUST run before privacy negatives.
      const pdf = await page.pdf({ format: 'A4', printBackground: false });
      const pdfText = normalizePdfText(extractPdfPagesText(pdf).join('\n'));
      expect(pdfText.length, `${label} PDF decoded text non-empty`).toBeGreaterThan(0);
      expect(pdfText, `${label} PDF preserves heading`).toContain(normalizePdfText(contactHeading));
      expect(pdfText, `${label} PDF preserves privacy notice`).toContain(
        normalizePdfText(privacyNoticeText),
      );
      for (const required of scenario.requiredPdfTokens(canonicalContactUrl)) {
        expect(pdfText, `${label} PDF preserves ${required}`).toContain(required);
      }
      for (const forbidden of syntheticLeakStrings) {
        expect(pdfText, `${label} PDF must not leak ${forbidden}`).not.toContain(forbidden);
      }
    }
  }
});

test('print collapses logo-less site-header to 0px while preserving configured brand logo', async ({
  page,
  site,
}) => {
  const targetPath = site.pathFor(site.locales[0] as Locale, pickPrintablePageKey(site));
  await page.emulateMedia({ media: 'screen', colorScheme: 'light' });
  const response = await page.goto(targetPath);
  expect(response?.status(), targetPath).toBe(200);

  const hasBrandLogo = (await page.locator('.site-header .brand').count()) > 0;

  await page.emulateMedia({ media: 'print', colorScheme: 'light' });
  const headerMetrics = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.site-header');
    const brand = document.querySelector<HTMLElement>('.site-header .brand');
    const headerRect = header?.getBoundingClientRect();
    const brandRect = brand?.getBoundingClientRect();
    return {
      headerDisplay: header ? getComputedStyle(header).display : null,
      headerHeight: headerRect?.height ?? -1,
      brandWidth: brandRect?.width ?? 0,
      brandHeight: brandRect?.height ?? 0,
    };
  });

  if (hasBrandLogo) {
    expect(headerMetrics.headerDisplay, 'branded .site-header display in print').not.toBe('none');
    expect(headerMetrics.headerHeight, 'branded .site-header height in print').toBeGreaterThan(0);
    expect(headerMetrics.brandWidth, 'branded .brand width in print').toBeGreaterThan(0);
    expect(headerMetrics.brandHeight, 'branded .brand height in print').toBeGreaterThan(0);
  } else {
    expect(headerMetrics.headerDisplay, 'logo-less .site-header display in print').toBe('none');
    expect(headerMetrics.headerHeight, 'logo-less .site-header height in print').toBe(0);
  }
});

test('fixture-owned 80-row table paginates from page 1 across multiple A4 pages with repeating thead and intact rows', async ({
  page,
  site,
  siteRoot,
}) => {
  const locale = site.locales[0] as Locale;
  const targetPath = site.pathFor(locale, pickPrintablePageKey(site));
  const probePath = '/__print-tall-table-probe';
  const tallTableMarkdown = [
    '## Multi-Page Table Probe',
    '',
    'Introductory paragraph before an 80-row fixture table.',
    '',
    '| TColAlpha | TColBeta | TColGamma | TColDelta |',
    '| --- | --- | --- | --- |',
    ...Array.from({ length: 80 }, (_, index) => {
      const n = String(index + 1).padStart(2, '0');
      return `| TROW_${n} | Fixture specification item ${n} | Standard | Rev ${n} |`;
    }),
    '',
    '## Closing Notes',
    '',
    'Final paragraph after the 80-row table.',
  ].join('\n');
  const renderedTableContent = await renderStaticContentProbe(
    siteRoot,
    locale,
    tallTableMarkdown,
    'tall-80-rows',
  );

  await page.route(`**${probePath}`, async (route) => {
    const baseResponse = await route.fetch({
      url: new URL(targetPath, route.request().url()).href,
    });
    const baseHtml = await baseResponse.text();
    const probeMain = [
      '<main id="main-content" tabindex="-1">',
      '<div class="page-narrow">',
      '<div class="page-main">',
      '<header class="page-header"><h1>80-Row Table Print Probe</h1></header>',
      renderedTableContent,
      '</div>',
      '</div>',
      '</main>',
    ].join('');
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: baseHtml.replace(/<main\b[^>]*>[\s\S]*?<\/main>/, probeMain),
    });
  });

  await page.emulateMedia({ media: 'print', colorScheme: 'light' });
  const response = await page.goto(probePath);
  expect(response?.status(), probePath).toBe(200);

  const tableStyles = await page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('.content-table')!;
    const table = wrap.querySelector<HTMLElement>('table')!;
    const thead = table.querySelector<HTMLElement>('thead')!;
    const firstRow = table.querySelector<HTMLElement>('tbody tr')!;
    return {
      wrapOverflowX: getComputedStyle(wrap).overflowX,
      wrapBreakInside: getComputedStyle(wrap).breakInside,
      tableBreakInside: getComputedStyle(table).breakInside,
      theadDisplay: getComputedStyle(thead).display,
      rowBreakInside: getComputedStyle(firstRow).breakInside,
    };
  });

  expect(tableStyles.wrapOverflowX).toBe('visible');
  expect(tableStyles.wrapBreakInside).toBe('auto');
  expect(tableStyles.tableBreakInside).toBe('auto');
  expect(tableStyles.theadDisplay).toBe('table-header-group');
  expect(tableStyles.rowBreakInside).toBe('avoid');

  const pdf = await page.pdf({ format: 'A4', printBackground: false });
  const pages = extractPdfPagesText(pdf).map(normalizePdfText);
  expect(pages.length, '80-row table spans multiple A4 pages').toBeGreaterThanOrEqual(2);
  expect(pages[0], '80-row table starts on page 1').toContain('TROW_01');

  const combined = pages.join('\n');
  for (let i = 1; i <= 80; i++) {
    const rowId = `TROW_${String(i).padStart(2, '0')}`;
    expect(combined, `PDF contains ${rowId}`).toContain(rowId);
  }

  const pagesWithHeader = pages.filter((text) => text.includes('TColAlpha')).length;
  expect(pagesWithHeader, 'thead repeats across continued A4 pages').toBeGreaterThanOrEqual(2);
});

test('PDF stream extractor preserves trailing 0x0A/0x0D bytes via direct and indirect /Length, scopes child resources, and fails closed on corrupt Flate streams', () => {
  const deflateEndingWithByte = (baseContent: string, targetLastByte: number): Buffer => {
    for (let i = 0; i < 512; i++) {
      // ASCII '!' (33) is coprime to 256, so Adler-32's final byte sweeps all 0x00..0xFF values.
      const compressed = deflateSync(Buffer.from(`${baseContent}\n% ${'!'.repeat(i)}\n`, 'latin1'));
      if (compressed[compressed.length - 1] === targetLastByte) {
        return compressed;
      }
    }
    throw new Error(`Could not produce Flate payload ending in 0x${targetLastByte.toString(16)}`);
  };

  const makeStreamObj = (
    num: number,
    dictExtra: string,
    payload: Buffer,
    lengthToken: string,
  ): Buffer =>
    Buffer.concat([
      Buffer.from(
        `${num} 0 obj\n<< ${dictExtra} /Filter /FlateDecode /Length ${lengthToken} >>\nstream\n`,
        'latin1',
      ),
      payload,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);

  // Controlled Flate stream #1: /ToUnicode CMap for /F11 whose compressed payload ends with 0x0A (LF)
  // followed by the `\nendstream` separator, declared via direct integer /Length.
  const cmapLfText = [
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    '1 beginbfchar',
    '<002E> <0056>',
    'endbfchar',
  ].join('\n');
  const cmapLfBytes = deflateEndingWithByte(cmapLfText, 0x0a);
  expect(cmapLfBytes[cmapLfBytes.length - 1], 'controlled LF payload ends with 0x0A').toBe(0x0a);

  // Controlled Flate stream #2: /ToUnicode CMap for /F26 whose compressed payload ends with 0x0D (CR)
  // followed by the `\nendstream` separator, declared via indirect reference /Length 9 0 R.
  const targetUrl = 'https://example.invalid/contact';
  const uniqueChars = [...new Set(targetUrl)];
  const charToHex = new Map<string, string>();
  const cmapCrLines = [
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    `${uniqueChars.length} beginbfchar`,
  ];
  uniqueChars.forEach((ch, idx) => {
    const code = (0x0040 + idx).toString(16).toUpperCase().padStart(4, '0');
    const uni = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    charToHex.set(ch, code);
    cmapCrLines.push(`<${code}> <${uni}>`);
  });
  cmapCrLines.push('endbfchar');
  const cmapCrBytes = deflateEndingWithByte(cmapCrLines.join('\n'), 0x0d);
  expect(cmapCrBytes[cmapCrBytes.length - 1], 'controlled CR payload ends with 0x0D').toBe(0x0d);

  const encodedUrlHex = [...targetUrl].map((ch) => charToHex.get(ch)!).join('');
  const pageStream = deflateSync(
    Buffer.from(
      [
        'BT',
        '/F11 12 Tf',
        '<002E> Tj',
        'T*',
        '/F26 10 Tf',
        `<${encodedUrlHex}> Tj`,
        'ET',
        '/X0 Do',
      ].join('\n'),
      'latin1',
    ),
  );
  // Child Form XObject redefines /F11 without /ToUnicode; parent /F11 CMap must not leak into it.
  const childXObjStream = deflateSync(
    Buffer.from(['BT', '/F11 10 Tf', '(ChildPlainF11) Tj', 'ET'].join('\n'), 'latin1'),
  );

  const validPdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    makeStreamObj(2, '', cmapLfBytes, String(cmapLfBytes.length)),
    Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from(`9 0 obj\n${cmapCrBytes.length}\nendobj\n`, 'latin1'),
    makeStreamObj(4, '', cmapCrBytes, '9 0 R'),
    Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 4 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('6 0 obj\n<< /Type /Font /Subtype /Type1 >>\nendobj\n', 'latin1'),
    makeStreamObj(
      7,
      '/Type /XObject /Subtype /Form /Resources << /Font << /F11 6 0 R >> >>',
      childXObjStream,
      String(childXObjStream.length),
    ),
    makeStreamObj(8, '', pageStream, String(pageStream.length)),
    Buffer.from(
      '1 0 obj\n<< /Type /Page /Resources << /Font << /F11 3 0 R /F26 5 0 R >> /XObject << /X0 7 0 R >> >> /Contents 8 0 R >>\nendobj\n',
      'latin1',
    ),
    Buffer.from('%%EOF\n', 'latin1'),
  ]);

  const pages = extractPdfPagesText(validPdf);
  expect(pages).toHaveLength(1);
  const decoded = normalizePdfText(pages[0]);
  expect(decoded, '0x0A-terminated Flate CMap decodes V cleanly').toContain('V');
  expect(decoded, '0x0D-terminated Flate CMap with indirect /Length decodes URL cleanly').toContain(
    targetUrl,
  );
  expect(decoded, 'child Form XObject /F11 does not inherit parent /F11 CMap').toContain(
    'ChildPlainF11',
  );

  // Truncated Flate stream must fail closed (throw) rather than silently emitting empty/corrupt text.
  const truncatedBytes = cmapLfBytes.subarray(0, cmapLfBytes.length - 1);
  const corruptPdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    makeStreamObj(2, '', truncatedBytes, String(truncatedBytes.length)),
    Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 2 0 R >>\nendobj\n', 'latin1'),
    makeStreamObj(8, '', pageStream, String(pageStream.length)),
    Buffer.from(
      '1 0 obj\n<< /Type /Page /Resources << /Font << /F11 3 0 R >> >> /Contents 8 0 R >>\nendobj\n',
      'latin1',
    ),
    Buffer.from('%%EOF\n', 'latin1'),
  ]);
  expect(
    () => extractPdfPagesText(corruptPdf),
    'truncated Flate stream must throw instead of silently falling back',
  ).toThrow(/Failed to inflate FlateDecode stream/);
});
