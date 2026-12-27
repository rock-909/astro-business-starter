import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { getViteConfig } from 'astro/config';
import { createServer } from 'vite';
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

function makeTreeWritable(targetPath: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(targetPath);
  } catch {
    return;
  }
  // Never follow or chmod symlinks (e.g., node_modules or linked owner assets).
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(targetPath, stat.mode | 0o700);
    for (const entry of readdirSync(targetPath)) {
      makeTreeWritable(join(targetPath, entry));
    }
    return;
  }
  if (stat.isFile()) {
    chmodSync(targetPath, stat.mode | 0o600);
  }
}

function writeOwnedTempFile(tempRealRoot: string, targetPath: string, content: string): void {
  const parentDir = dirname(targetPath);
  mkdirSync(parentDir, { recursive: true });
  const parentReal = realpathSync(parentDir);
  const rel = relative(tempRealRoot, parentReal);
  if (rel.startsWith('..') || resolve(tempRealRoot, rel) !== parentReal) {
    throw new Error(`Refusing to write outside isolated temp directory: ${targetPath}`);
  }
  rmSync(targetPath, { force: true });
  writeFileSync(targetPath, content);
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
    const tempDir = mkdtempSync(join(tmpdir(), 'astro-print-contact-'));
    const tempRealRoot = realpathSync(tempDir);
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      // Materialize only src/ from its real path with dereferenced copies inside tempDir;
      // never copy public/ or write through symlinks into the checkout/owner directory.
      const srcSource = realpathSync(resolve(absoluteRoot, 'src'));
      const tempSrc = join(tempDir, 'src');
      cpSync(srcSource, tempSrc, { recursive: true, dereference: true });
      const tempSrcStat = lstatSync(tempSrc);
      if (
        !tempSrcStat.isDirectory() ||
        tempSrcStat.isSymbolicLink() ||
        realpathSync(tempSrc) !== join(tempRealRoot, 'src')
      ) {
        throw new Error('Isolated contact fixture src must be a real directory inside tempDir');
      }
      makeTreeWritable(tempSrc);

      writeOwnedTempFile(
        tempRealRoot,
        join(tempDir, 'package.json'),
        JSON.stringify({ type: 'module', private: true }),
      );
      symlinkSync(resolve('node_modules'), join(tempDir, 'node_modules'), 'dir');

      const siteDataPath = join(tempSrc, 'site-data.json');
      const siteData = JSON.parse(readFileSync(siteDataPath, 'utf8')) as Record<string, unknown>;
      mutateSiteData(siteData);
      writeOwnedTempFile(tempRealRoot, siteDataPath, JSON.stringify(siteData, null, 2));

      if (prependContactMarkdown) {
        for (const locale of locales) {
          const prefix = prependContactMarkdown(locale);
          if (!prefix) continue;
          const contactModulePath = join(tempSrc, 'content', locale, `${contactPageKey}.ts`);
          // Keep the original copy in the same locale directory (with .mts so it is excluded from
          // src/site.ts's `./content/*/*.ts` glob) so sibling imports like `./contact.md?raw` or
          // `./messages.json` continue resolving at their original relative paths.
          const origModuleName = `__isolated_orig_${contactPageKey}.mts`;
          const origModulePath = join(tempSrc, 'content', locale, origModuleName);
          writeOwnedTempFile(tempRealRoot, origModulePath, readFileSync(contactModulePath, 'utf8'));
          writeOwnedTempFile(
            tempRealRoot,
            contactModulePath,
            `import orig from './${origModuleName}';\nexport default { ...orig, content: ${JSON.stringify(prefix)} + '\\n\\n' + orig.content };\n`,
          );
        }
      }

      const config = await getViteConfig(
        {
          root: tempDir,
          publicDir: false,
          cacheDir: join(tempDir, '.vite'),
          logLevel: 'silent',
          define: {
            // Inject only the already-resolved public origin; never copy dotenv files with secrets.
            'import.meta.env.PUBLIC_SITE_URL': JSON.stringify(siteOrigin),
          },
          server: { middlewareMode: true, hmr: false },
        },
        {
          root: tempDir,
          cacheDir: join(tempDir, '.astro'),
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
      // Ensure any read-only copied files/dirs inside tempDir are writable before removal,
      // while skipping symlinks (such as node_modules) so external targets are never touched.
      makeTreeWritable(tempDir);
      rmSync(tempDir, { recursive: true, force: true });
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

type CodeSpaceRange = {
  byteLen: number;
  lowBytes: Uint8Array;
  highBytes: Uint8Array;
};

type FontCMap = {
  map: Map<string, string>;
  codeSpaceRanges: CodeSpaceRange[];
  codeLengths: number[];
};

type PdfFont =
  { kind: 'cmap'; cmap: FontCMap } | { kind: 'encoding'; table: ReadonlyMap<number, string> };

type PdfDictValue =
  | { kind: 'dict'; value: string }
  | { kind: 'ref'; objNum: number }
  | { kind: 'name'; value: string }
  | { kind: 'array'; value: string }
  | { kind: 'other'; value: string };

type PdfStreamToken =
  | { type: 'hex'; bytes: Uint8Array }
  | { type: 'lit'; bytes: Uint8Array }
  | { type: 'name'; value: string }
  | { type: 'num'; value: number }
  | { type: 'array'; items: PdfStreamToken[] }
  | { type: 'op'; value: string };

const WIN_ANSI_HIGH: Readonly<Record<number, string>> = {
  0x80: '\u20AC',
  0x82: '\u201A',
  0x83: '\u0192',
  0x84: '\u201E',
  0x85: '\u2026',
  0x86: '\u2020',
  0x87: '\u2021',
  0x88: '\u02C6',
  0x89: '\u2030',
  0x8a: '\u0160',
  0x8b: '\u2039',
  0x8c: '\u0152',
  0x8e: '\u017D',
  0x91: '\u2018',
  0x92: '\u2019',
  0x93: '\u201C',
  0x94: '\u201D',
  0x95: '\u2022',
  0x96: '\u2013',
  0x97: '\u2014',
  0x98: '\u02DC',
  0x99: '\u2122',
  0x9a: '\u0161',
  0x9b: '\u203A',
  0x9c: '\u0153',
  0x9e: '\u017E',
  0x9f: '\u0178',
};

const MAC_ROMAN_HIGH =
  '\u00C4\u00C5\u00C7\u00C9\u00D1\u00D6\u00DC\u00E1\u00E0\u00E2\u00E4\u00E3\u00E5\u00E7\u00E9\u00E8' +
  '\u00EA\u00EB\u00ED\u00EC\u00EE\u00EF\u00F1\u00F3\u00F2\u00F4\u00F6\u00F5\u00FA\u00F9\u00FB\u00FC' +
  '\u2020\u00B0\u00A2\u00A3\u00A7\u2022\u00B6\u00DF\u00AE\u00A9\u2122\u00B4\u00A8\u2260\u00C6\u00D8' +
  '\u221E\u00B1\u2264\u2265\u00A5\u00B5\u2202\u2211\u220F\u03C0\u222B\u00AA\u00BA\u03A9\u00E6\u00F8' +
  '\u00BF\u00A1\u00AC\u221A\u0192\u2248\u2206\u00AB\u00BB\u2026\u00A0\u00C0\u00C3\u00D5\u0152\u0153' +
  '\u2013\u2014\u201C\u201D\u2018\u2019\u00F7\u25CA\u00FF\u0178\u2044\u20AC\u2039\u203A\uFB01\uFB02' +
  '\u2021\u00B7\u201A\u201E\u2030\u00C2\u00CA\u00C1\u00CB\u00C8\u00CD\u00CE\u00CF\u00CC\u00D3\u00D4' +
  '\uF8FF\u00D2\u00DA\u00DB\u00D9\u0131\u02C6\u02DC\u00AF\u02D8\u02D9\u02DA\u00B8\u02DD\u02DB\u02C7';

const ADOBE_GLYPH_MAP: Readonly<Record<string, string>> = {
  space: ' ',
  nbspace: '\u00A0',
  exclam: '!',
  quotedbl: '"',
  numbersign: '#',
  dollar: '$',
  percent: '%',
  ampersand: '&',
  quotesingle: "'",
  quoteright: '\u2019',
  quoteleft: '\u2018',
  quotedblleft: '\u201C',
  quotedblright: '\u201D',
  parenleft: '(',
  parenright: ')',
  asterisk: '*',
  plus: '+',
  comma: ',',
  hyphen: '-',
  minus: '-',
  period: '.',
  slash: '/',
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  colon: ':',
  semicolon: ';',
  less: '<',
  equal: '=',
  greater: '>',
  question: '?',
  at: '@',
  bracketleft: '[',
  backslash: '\\',
  bracketright: ']',
  asciicircum: '^',
  underscore: '_',
  grave: '`',
  braceleft: '{',
  bar: '|',
  braceright: '}',
  asciitilde: '~',
  endash: '\u2013',
  emdash: '\u2014',
  bullet: '\u2022',
  ellipsis: '\u2026',
  Euro: '\u20AC',
  copyright: '\u00A9',
  registered: '\u00AE',
  trademark: '\u2122',
  exclamdown: '\u00A1',
  questiondown: '\u00BF',
  aacute: '\u00E1',
  eacute: '\u00E9',
  iacute: '\u00ED',
  oacute: '\u00F3',
  uacute: '\u00FA',
  ntilde: '\u00F1',
  uuml: '\u00FC',
  Aacute: '\u00C1',
  Eacute: '\u00C9',
  Iacute: '\u00CD',
  Oacute: '\u00D3',
  Uacute: '\u00DA',
  Ntilde: '\u00D1',
  Uuml: '\u00DC',
  fi: 'fi',
  fl: 'fl',
};

function buildBaseEncodingTable(encodingName: string): Map<number, string> {
  const table = new Map<number, string>();
  for (let code = 0x20; code <= 0x7e; code++) {
    table.set(code, String.fromCharCode(code));
  }
  if (encodingName === 'MacRomanEncoding') {
    for (let code = 0x80; code <= 0xff; code++) {
      table.set(code, MAC_ROMAN_HIGH[code - 0x80]);
    }
    return table;
  }
  // WinAnsiEncoding, PDFDocEncoding, and StandardEncoding fallback
  for (let code = 0x80; code <= 0x9f; code++) {
    const mapped = WIN_ANSI_HIGH[code];
    if (mapped) table.set(code, mapped);
  }
  for (let code = 0xa0; code <= 0xff; code++) {
    table.set(code, String.fromCharCode(code));
  }
  return table;
}

function resolveAdobeGlyphName(glyphName: string): string | null {
  if (glyphName.length === 1) return glyphName;
  const known = ADOBE_GLYPH_MAP[glyphName];
  if (known !== undefined) return known;
  if (/^uni[0-9A-Fa-f]{4,}$/.test(glyphName)) {
    return decodeUtf16BeHex(glyphName.slice(3));
  }
  const uMatch = /^u([0-9A-Fa-f]{4,6})$/.exec(glyphName);
  if (uMatch) {
    const cp = parseInt(uMatch[1], 16);
    if (cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
  }
  return null;
}

function decodeUtf16BeHex(hex: string): string {
  if (hex.length <= 2) return String.fromCharCode(parseInt(hex, 16));
  const padded = hex.length % 4 === 0 ? hex : hex.padStart(Math.ceil(hex.length / 4) * 4, '0');
  let out = '';
  for (let i = 0; i < padded.length; i += 4) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 4), 16));
  }
  return out;
}

function hexToBytes(rawHex: string): Uint8Array {
  const clean = rawHex.replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  const hex = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function incrementBigEndianHex(hex: string, delta: number): string {
  const normalized = hex.length % 2 === 1 ? `0${hex}` : hex;
  const bytes = hexToBytes(normalized);
  let carry = delta;
  for (let i = bytes.length - 1; i >= 0 && carry > 0; i--) {
    const sum = bytes[i] + carry;
    bytes[i] = sum & 0xff;
    carry = sum >> 8;
  }
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

function parseToUnicodeCMap(cmapText: string): FontCMap {
  const map = new Map<string, string>();
  const codeSpaceRanges: CodeSpaceRange[] = [];
  const lengths = new Set<number>();

  for (const cs of cmapText.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const pair of cs[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lowHex = pair[1].length % 2 === 1 ? `0${pair[1]}` : pair[1];
      const highHex = pair[2].length % 2 === 1 ? `0${pair[2]}` : pair[2];
      if (lowHex.length > 0 && lowHex.length === highHex.length) {
        const byteLen = lowHex.length / 2;
        codeSpaceRanges.push({
          byteLen,
          lowBytes: hexToBytes(lowHex),
          highBytes: hexToBytes(highHex),
        });
        lengths.add(byteLen);
      }
    }
  }

  for (const bfchar of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of bfchar[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const src = pair[1].toUpperCase();
      if (src.length % 2 === 0) lengths.add(src.length / 2);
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
      if (width % 2 === 0) lengths.add(width / 2);

      if (entry[3] !== undefined) {
        const dstHex = entry[3];
        for (let code = start; code <= end; code++) {
          map.set(
            code.toString(16).toUpperCase().padStart(width, '0'),
            decodeUtf16BeHex(incrementBigEndianHex(dstHex, code - start)),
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

  // Sort codespace ranges by byteLen ascending (PDF CMap codespace ranges are prefix-free).
  codeSpaceRanges.sort((a, b) => a.byteLen - b.byteLen);
  const codeLengths = [...lengths].sort((a, b) => b - a);
  return { map, codeSpaceRanges, codeLengths: codeLengths.length > 0 ? codeLengths : [2, 1] };
}

function extractBalancedPdfDict(text: string, openIndex: number): { inner: string; end: number } {
  if (text.slice(openIndex, openIndex + 2) !== '<<') return { inner: '', end: openIndex };
  let depth = 0;
  for (let i = openIndex; i < text.length - 1; i++) {
    const ch = text[i];
    if (ch === '(') {
      let parenDepth = 1;
      i++;
      while (i < text.length && parenDepth > 0) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '(') parenDepth++;
        else if (text[i] === ')') parenDepth--;
        i++;
      }
      i--;
      continue;
    }
    const pair = text.slice(i, i + 2);
    if (pair === '<<') {
      depth++;
      i++;
    } else if (pair === '>>') {
      depth--;
      i++;
      if (depth === 0) return { inner: text.slice(openIndex + 2, i - 1), end: i + 1 };
    }
  }
  return { inner: '', end: openIndex };
}

function extractBalancedPdfArray(text: string, openIndex: number): { inner: string; end: number } {
  if (text[openIndex] !== '[') return { inner: '', end: openIndex };
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') {
      let parenDepth = 1;
      i++;
      while (i < text.length && parenDepth > 0) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '(') parenDepth++;
        else if (text[i] === ')') parenDepth--;
        i++;
      }
      i--;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return { inner: text.slice(openIndex + 1, i), end: i + 1 };
    }
  }
  return { inner: '', end: openIndex };
}

function parsePdfDictEntries(dictInner: string): Map<string, PdfDictValue> {
  const entries = new Map<string, PdfDictValue>();
  let i = 0;
  const skipWsAndComments = () => {
    while (i < dictInner.length) {
      const ch = dictInner[i];
      if (ch === '%') {
        while (i < dictInner.length && dictInner[i] !== '\n' && dictInner[i] !== '\r') i++;
      } else if (/\s/.test(ch)) {
        i++;
      } else {
        break;
      }
    }
  };
  const readName = (): string => {
    const start = i + 1;
    i++;
    while (i < dictInner.length && !/[\s/<>[\]()%]/.test(dictInner[i])) i++;
    return dictInner.slice(start, i);
  };

  while (i < dictInner.length) {
    skipWsAndComments();
    if (i >= dictInner.length) break;
    if (dictInner[i] !== '/') {
      i++;
      continue;
    }
    const key = readName();
    skipWsAndComments();
    if (i >= dictInner.length) break;

    if (dictInner.slice(i, i + 2) === '<<') {
      const { inner, end } = extractBalancedPdfDict(dictInner, i);
      entries.set(key, { kind: 'dict', value: inner });
      i = end > i ? end : i + 2;
      continue;
    }
    if (dictInner[i] === '[') {
      const { inner, end } = extractBalancedPdfArray(dictInner, i);
      entries.set(key, { kind: 'array', value: inner });
      i = end > i ? end : i + 1;
      continue;
    }
    if (dictInner[i] === '/') {
      entries.set(key, { kind: 'name', value: readName() });
      continue;
    }
    if (dictInner[i] === '(') {
      const start = i;
      let depth = 1;
      i++;
      while (i < dictInner.length && depth > 0) {
        if (dictInner[i] === '\\') {
          i += 2;
          continue;
        }
        if (dictInner[i] === '(') depth++;
        else if (dictInner[i] === ')') depth--;
        i++;
      }
      entries.set(key, { kind: 'other', value: dictInner.slice(start, i) });
      continue;
    }
    if (dictInner[i] === '<') {
      const close = dictInner.indexOf('>', i + 1);
      if (close < 0) break;
      entries.set(key, { kind: 'other', value: dictInner.slice(i, close + 1) });
      i = close + 1;
      continue;
    }
    const refMatch = /^(\d+)\s+\d+\s+R\b/.exec(dictInner.slice(i));
    if (refMatch) {
      entries.set(key, { kind: 'ref', objNum: Number(refMatch[1]) });
      i += refMatch[0].length;
      continue;
    }
    const tokenStart = i;
    while (i < dictInner.length && !/[\s/<>[\]()%]/.test(dictInner[i])) i++;
    entries.set(key, { kind: 'other', value: dictInner.slice(tokenStart, i) });
  }
  return entries;
}

function unescapePdfLiteralToBytes(raw: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out.push(ch.charCodeAt(0) & 0xff);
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
      out.push(0x0a);
    } else if (next === 'r') {
      out.push(0x0d);
    } else if (next === 't') {
      out.push(0x09);
    } else if (next === 'b') {
      out.push(0x08);
    } else if (next === 'f') {
      out.push(0x0c);
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) {
        oct += raw[++i];
      }
      out.push(parseInt(oct, 8) & 0xff);
    } else {
      out.push(next.charCodeAt(0) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

function matchesCodeSpaceRange(bytes: Uint8Array, pos: number, range: CodeSpaceRange): boolean {
  if (pos + range.byteLen > bytes.length) return false;
  for (let k = 0; k < range.byteLen; k++) {
    const b = bytes[pos + k];
    if (b < range.lowBytes[k] || b > range.highBytes[k]) return false;
  }
  return true;
}

function bytesToUpperHex(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += bytes[start + i].toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

function decodeBytesWithFont(bytes: Uint8Array, font: PdfFont | null): string {
  if (!font || bytes.length === 0) return '';
  if (font.kind === 'encoding') {
    let out = '';
    for (const byte of bytes) {
      const ch = font.table.get(byte);
      if (ch !== undefined) out += ch;
    }
    return out;
  }

  const { cmap } = font;
  let out = '';
  let pos = 0;
  while (pos < bytes.length) {
    if (cmap.codeSpaceRanges.length > 0) {
      let matchedLen = 0;
      for (const range of cmap.codeSpaceRanges) {
        if (matchesCodeSpaceRange(bytes, pos, range)) {
          matchedLen = range.byteLen;
          break;
        }
      }
      if (matchedLen > 0) {
        const key = bytesToUpperHex(bytes, pos, matchedLen);
        const mapped = cmap.map.get(key);
        if (mapped !== undefined) out += mapped;
        pos += matchedLen;
        continue;
      }
      // Byte sequence outside declared codespace: advance strictly by smallest declared width without emitting raw bytes.
      const fallbackStep = cmap.codeSpaceRanges[0]?.byteLen ?? 1;
      pos += Math.min(fallbackStep, bytes.length - pos);
      continue;
    }

    let matched = false;
    for (const byteLen of cmap.codeLengths) {
      if (pos + byteLen <= bytes.length) {
        const mapped = cmap.map.get(bytesToUpperHex(bytes, pos, byteLen));
        if (mapped !== undefined) {
          out += mapped;
          pos += byteLen;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      const minStep = cmap.codeLengths[cmap.codeLengths.length - 1] ?? 1;
      pos += Math.min(minStep, bytes.length - pos);
    }
  }
  return out;
}

function undoPngPredictor(data: Uint8Array, columns: number): Uint8Array {
  const rowStride = columns + 1;
  if (columns <= 0 || data.length < rowStride) return data;
  const rows = Math.floor(data.length / rowStride);
  const out = new Uint8Array(rows * columns);
  for (let row = 0; row < rows; row++) {
    const filter = data[row * rowStride];
    const srcOff = row * rowStride + 1;
    const dstOff = row * columns;
    for (let col = 0; col < columns; col++) {
      const raw = data[srcOff + col];
      const left = col > 0 ? out[dstOff + col - 1] : 0;
      const up = row > 0 ? out[dstOff - columns + col] : 0;
      const upLeft = row > 0 && col > 0 ? out[dstOff - columns + col - 1] : 0;
      let val = raw;
      if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        val = (raw + pr) & 0xff;
      }
      out[dstOff + col] = val;
    }
  }
  return out;
}

function tokenizePdfContentStream(streamText: string): PdfStreamToken[] {
  const tokens: PdfStreamToken[] = [];
  let i = 0;

  const readToken = (): PdfStreamToken | null => {
    while (i < streamText.length) {
      const ch = streamText[i];
      if (ch === '%') {
        while (i < streamText.length && streamText[i] !== '\n' && streamText[i] !== '\r') i++;
        continue;
      }
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      // Skip dictionary objects (e.g. marked-content property lists `<< /ActualText <...> >>`)
      if (ch === '<' && streamText[i + 1] === '<') {
        const { end } = extractBalancedPdfDict(streamText, i);
        i = end > i ? end : i + 2;
        continue;
      }
      if (ch === '<') {
        const close = streamText.indexOf('>', i + 1);
        if (close < 0) {
          i = streamText.length;
          return null;
        }
        const inner = streamText.slice(i + 1, close);
        i = close + 1;
        return { type: 'hex', bytes: hexToBytes(inner) };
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
        const raw = streamText.slice(i + 1, j - 1);
        i = j;
        return { type: 'lit', bytes: unescapePdfLiteralToBytes(raw) };
      }
      if (ch === '[') {
        i++;
        const items: PdfStreamToken[] = [];
        while (i < streamText.length) {
          while (i < streamText.length && /\s/.test(streamText[i])) i++;
          if (i >= streamText.length) break;
          if (streamText[i] === ']') {
            i++;
            break;
          }
          const item = readToken();
          if (item) items.push(item);
        }
        return { type: 'array', items };
      }
      if (ch === ']') {
        i++;
        continue;
      }
      if (ch === '/') {
        const start = i + 1;
        i++;
        while (i < streamText.length && !/[\s/<>[\]()%]/.test(streamText[i])) i++;
        return { type: 'name', value: streamText.slice(start, i) };
      }
      const start = i;
      while (i < streamText.length && !/[\s/<>[\]()%]/.test(streamText[i])) i++;
      const word = streamText.slice(start, i);
      if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
        return { type: 'num', value: Number(word) };
      }
      return { type: 'op', value: word };
    }
    return null;
  };

  while (i < streamText.length) {
    const token = readToken();
    if (token) tokens.push(token);
  }
  return tokens;
}

// Strict pure-JS PDF text extractor used as fallback when Poppler `pdftotext` is unavailable
// and directly verified by mixed-font control tests.
function extractPdfPagesTextJs(pdf: Buffer): string[] {
  const latin = pdf.toString('latin1');
  const objects = new Map<number, { dictInner: string; streamStart: number; streamEnd: number }>();

  const objStartRe = /(\d+)\s+\d+\s+obj\b/g;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objStartRe.exec(latin)) !== null) {
    const objNum = Number(objMatch[1]);
    const bodyStart = objMatch.index + objMatch[0].length;
    const endObjIdx = latin.indexOf('endobj', bodyStart);
    if (endObjIdx < 0) break;

    let dictInner = '';
    let dictEnd = bodyStart;
    const firstDictIdx = latin.indexOf('<<', bodyStart);
    if (firstDictIdx >= 0 && firstDictIdx < endObjIdx) {
      const parsedDict = extractBalancedPdfDict(latin, firstDictIdx);
      dictInner = parsedDict.inner;
      dictEnd = parsedDict.end;
    }

    let streamStart = -1;
    let streamEnd = -1;
    const afterDict = latin.slice(dictEnd, Math.min(latin.length, dictEnd + 64));
    const streamKw = /^\s*stream(\r\n|\n|\r)/.exec(afterDict);
    if (streamKw) {
      streamStart = dictEnd + streamKw[0].length;
      const inlineLen = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dictInner);
      const searchFrom = inlineLen ? streamStart + Number(inlineLen[1]) : streamStart;
      const endStreamIdx = latin.indexOf('endstream', Math.min(searchFrom, latin.length));
      if (endStreamIdx >= streamStart) {
        streamEnd = endStreamIdx;
        while (
          streamEnd > streamStart &&
          (pdf[streamEnd - 1] === 0x0a || pdf[streamEnd - 1] === 0x0d)
        ) {
          streamEnd--;
        }
        const realEndObj = latin.indexOf('endobj', endStreamIdx + 9);
        if (realEndObj >= 0) objStartRe.lastIndex = realEndObj + 6;
      }
    } else {
      objStartRe.lastIndex = endObjIdx + 6;
    }

    objects.set(objNum, { dictInner, streamStart, streamEnd });
  }

  const decodeStream = (objNum: number): string => {
    const entry = objects.get(objNum);
    if (!entry || entry.streamStart < 0 || entry.streamEnd < entry.streamStart) return '';
    let data: Uint8Array = pdf.subarray(entry.streamStart, entry.streamEnd);
    const dict = parsePdfDictEntries(entry.dictInner);
    const filterEntry = dict.get('Filter');
    const filters: string[] = [];
    if (filterEntry?.kind === 'name') {
      filters.push(filterEntry.value);
    } else if (filterEntry?.kind === 'array') {
      for (const fm of filterEntry.value.matchAll(/\/([^\s/<>[\]()%]+)/g)) {
        filters.push(fm[1]);
      }
    }

    for (const filter of filters) {
      if (filter === 'ASCIIHexDecode') {
        const text = Buffer.from(data)
          .toString('latin1')
          .replace(/>[\s\S]*$/, '');
        data = hexToBytes(text);
      } else if (filter === 'FlateDecode') {
        try {
          data = inflateSync(data);
        } catch {
          return '';
        }
      }
    }

    const decodeParms = dict.get('DecodeParms');
    const parmsInner =
      decodeParms?.kind === 'dict'
        ? decodeParms.value
        : decodeParms?.kind === 'ref'
          ? (objects.get(decodeParms.objNum)?.dictInner ?? '')
          : '';
    if (parmsInner) {
      const parms = parsePdfDictEntries(parmsInner);
      const predictorEntry = parms.get('Predictor');
      const columnsEntry = parms.get('Columns');
      const predictor = predictorEntry?.kind === 'other' ? Number(predictorEntry.value) : 0;
      const columns = columnsEntry?.kind === 'other' ? Number(columnsEntry.value) : 0;
      if (predictor >= 10 && predictor <= 15 && columns > 0) {
        data = undoPngPredictor(data, columns);
      }
    }

    return Buffer.from(data).toString('latin1');
  };

  const fontCache = new Map<number, PdfFont>();

  const parseFontDict = (fontDictInner: string): PdfFont => {
    const dict = parsePdfDictEntries(fontDictInner);
    const toUnicode = dict.get('ToUnicode');
    if (toUnicode?.kind === 'ref') {
      const cmapText = decodeStream(toUnicode.objNum);
      if (cmapText) return { kind: 'cmap', cmap: parseToUnicodeCMap(cmapText) };
    }

    let baseEncoding = 'WinAnsiEncoding';
    let differencesRaw = '';
    const enc = dict.get('Encoding');
    if (enc?.kind === 'name') {
      baseEncoding = enc.value;
    } else if (enc?.kind === 'dict' || enc?.kind === 'ref') {
      const encInner = enc.kind === 'dict' ? enc.value : (objects.get(enc.objNum)?.dictInner ?? '');
      const encDict = parsePdfDictEntries(encInner);
      const base = encDict.get('BaseEncoding');
      if (base?.kind === 'name') baseEncoding = base.value;
      const diffs = encDict.get('Differences');
      if (diffs?.kind === 'array') differencesRaw = diffs.value;
    }

    const table = buildBaseEncodingTable(baseEncoding);
    if (differencesRaw) {
      let currentCode = 0;
      for (const tok of differencesRaw.matchAll(/\/([^\s/<>[\]()%]+)|(\d+)/g)) {
        if (tok[2] !== undefined) {
          currentCode = Number(tok[2]);
        } else if (tok[1] !== undefined) {
          const glyph = resolveAdobeGlyphName(tok[1]);
          if (glyph !== null) table.set(currentCode, glyph);
          currentCode++;
        }
      }
    }
    return { kind: 'encoding', table };
  };

  const getFontByObjNum = (objNum: number): PdfFont => {
    const cached = fontCache.get(objNum);
    if (cached) return cached;
    const entry = objects.get(objNum);
    const parsed = parseFontDict(entry?.dictInner ?? '');
    fontCache.set(objNum, parsed);
    return parsed;
  };

  const resolveDictValue = (val: PdfDictValue | undefined): string | null => {
    if (!val) return null;
    if (val.kind === 'dict') return val.value;
    if (val.kind === 'ref') return objects.get(val.objNum)?.dictInner ?? '';
    return null;
  };

  type ResourceScope = {
    fonts: Map<string, PdfFont>;
    xobjs: Map<string, number>;
  };

  // Strict PDF resource scoping: an explicit `/Resources` dictionary starts fresh (never leaking
  // parent fonts into child Form XObjects or pages); parent resources are only inherited when
  // `/Resources` is omitted.
  const resolveResourceScope = (dictInner: string, parentScope?: ResourceScope): ResourceScope => {
    const dict = parsePdfDictEntries(dictInner);
    const resInner = resolveDictValue(dict.get('Resources'));
    if (resInner === null) {
      return parentScope ?? { fonts: new Map(), xobjs: new Map() };
    }

    const resDict = parsePdfDictEntries(resInner);
    const fonts = new Map<string, PdfFont>();
    const xobjs = new Map<string, number>();

    const fontDictInner = resolveDictValue(resDict.get('Font'));
    if (fontDictInner !== null) {
      for (const [fontName, fontVal] of parsePdfDictEntries(fontDictInner)) {
        if (fontVal.kind === 'ref') {
          fonts.set(fontName, getFontByObjNum(fontVal.objNum));
        } else if (fontVal.kind === 'dict') {
          fonts.set(fontName, parseFontDict(fontVal.value));
        }
      }
    }

    const xobjDictInner = resolveDictValue(resDict.get('XObject'));
    if (xobjDictInner !== null) {
      for (const [xobjName, xobjVal] of parsePdfDictEntries(xobjDictInner)) {
        if (xobjVal.kind === 'ref') {
          xobjs.set(xobjName, xobjVal.objNum);
        }
      }
    }

    return { fonts, xobjs };
  };

  const extractFromStream = (
    streamText: string,
    scope: ResourceScope,
    activeXObjs = new Set<number>(),
  ): string => {
    const tokens = tokenizePdfContentStream(streamText);
    const chunks: string[] = [];
    const fontStack: (PdfFont | null)[] = [];
    let currentFont: PdfFont | null = null;
    let inTextObject = false;
    let operands: PdfStreamToken[] = [];

    const appendSpace = () => {
      if (chunks.length > 0 && !chunks[chunks.length - 1].endsWith(' ')) {
        chunks.push(' ');
      }
    };

    for (const token of tokens) {
      if (token.type !== 'op') {
        operands.push(token);
        continue;
      }

      const op = token.value;
      if (op === 'q') {
        fontStack.push(currentFont);
      } else if (op === 'Q') {
        if (fontStack.length > 0) currentFont = fontStack.pop() ?? null;
      } else if (op === 'BT') {
        inTextObject = true;
      } else if (op === 'ET') {
        inTextObject = false;
        appendSpace();
      } else if (op === 'Tf') {
        const fontToken = operands[operands.length - 2];
        if (fontToken?.type === 'name') {
          currentFont = scope.fonts.get(fontToken.value) ?? null;
        }
      } else if (op === 'Do') {
        const xobjToken = operands[operands.length - 1];
        if (xobjToken?.type === 'name') {
          const xobjNum = scope.xobjs.get(xobjToken.value);
          if (xobjNum !== undefined && !activeXObjs.has(xobjNum)) {
            const xEntry = objects.get(xobjNum);
            const xDict = parsePdfDictEntries(xEntry?.dictInner ?? '');
            const subtype = xDict.get('Subtype');
            if (!subtype || (subtype.kind === 'name' && subtype.value === 'Form')) {
              activeXObjs.add(xobjNum);
              try {
                const xScope = resolveResourceScope(xEntry?.dictInner ?? '', scope);
                const xText = extractFromStream(decodeStream(xobjNum), xScope, activeXObjs);
                if (xText) {
                  appendSpace();
                  chunks.push(xText);
                  appendSpace();
                }
              } finally {
                activeXObjs.delete(xobjNum);
              }
            }
          }
        }
      } else if (inTextObject && (op === 'Tj' || op === "'" || op === '"')) {
        if (op === "'" || op === '"') appendSpace();
        const strToken = operands[operands.length - 1];
        if (strToken?.type === 'hex' || strToken?.type === 'lit') {
          chunks.push(decodeBytesWithFont(strToken.bytes, currentFont));
        }
      } else if (inTextObject && op === 'TJ') {
        const arrToken = operands[operands.length - 1];
        if (arrToken?.type === 'array') {
          for (const item of arrToken.items) {
            if (item.type === 'hex' || item.type === 'lit') {
              chunks.push(decodeBytesWithFont(item.bytes, currentFont));
            } else if (item.type === 'num' && item.value < -180) {
              appendSpace();
            }
          }
        }
      } else if (inTextObject && (op === 'T*' || op === 'Td' || op === 'TD' || op === 'Tm')) {
        appendSpace();
      }

      operands = [];
    }

    return chunks.join('');
  };

  const orderedPages: { dictInner: string; scope: ResourceScope }[] = [];
  const collectPagesFromTree = (
    nodeObjNum: number,
    inheritedScope?: ResourceScope,
    visitedNodes = new Set<number>(),
  ) => {
    if (visitedNodes.has(nodeObjNum)) return;
    visitedNodes.add(nodeObjNum);
    const entry = objects.get(nodeObjNum);
    if (!entry) return;
    const dict = parsePdfDictEntries(entry.dictInner);
    const type = dict.get('Type');
    const scope = resolveResourceScope(entry.dictInner, inheritedScope);

    if (type?.kind === 'name' && type.value === 'Pages') {
      const kids = dict.get('Kids');
      if (kids?.kind === 'array') {
        for (const km of kids.value.matchAll(/(\d+)\s+\d+\s+R/g)) {
          collectPagesFromTree(Number(km[1]), scope, visitedNodes);
        }
      }
      return;
    }
    if (type?.kind === 'name' && type.value === 'Page') {
      orderedPages.push({ dictInner: entry.dictInner, scope });
    }
  };

  let rootObjNum: number | null = null;
  const trailerRoot = /\/Root\s+(\d+)\s+\d+\s+R/.exec(latin);
  if (trailerRoot) {
    rootObjNum = Number(trailerRoot[1]);
  } else {
    for (const [objNum, entry] of objects) {
      const dict = parsePdfDictEntries(entry.dictInner);
      const type = dict.get('Type');
      if (type?.kind === 'name' && type.value === 'Catalog') {
        rootObjNum = objNum;
        break;
      }
    }
  }
  if (rootObjNum !== null) {
    const catalog = objects.get(rootObjNum);
    const pagesRef = parsePdfDictEntries(catalog?.dictInner ?? '').get('Pages');
    if (pagesRef?.kind === 'ref') {
      collectPagesFromTree(pagesRef.objNum);
    }
  }

  // Fallback only for minimal synthetic PDFs lacking a /Catalog -> /Pages tree.
  if (orderedPages.length === 0) {
    for (const [, entry] of objects) {
      const dict = parsePdfDictEntries(entry.dictInner);
      const type = dict.get('Type');
      if (type?.kind === 'name' && type.value === 'Page') {
        orderedPages.push({
          dictInner: entry.dictInner,
          scope: resolveResourceScope(entry.dictInner),
        });
      }
    }
  }

  const pages: string[] = [];
  for (const pageEntry of orderedPages) {
    const pageDict = parsePdfDictEntries(pageEntry.dictInner);
    const contents = pageDict.get('Contents');
    let streamText = '';
    if (contents?.kind === 'ref') {
      streamText = decodeStream(contents.objNum);
    } else if (contents?.kind === 'array') {
      for (const ref of contents.value.matchAll(/(\d+)\s+\d+\s+R/g)) {
        streamText += '\n' + decodeStream(Number(ref[1]));
      }
    }
    pages.push(extractFromStream(streamText, pageEntry.scope).replace(/\s+/g, ' ').trim());
  }
  return pages;
}

let pdftotextAvailable: boolean | null = null;

function tryExtractPdfPagesWithPdftotext(pdf: Buffer): string[] | null {
  if (pdftotextAvailable === false) return null;
  try {
    const output = execFileSync('pdftotext', ['-layout', '-', '-'], {
      input: pdf,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    pdftotextAvailable = true;
    const rawPages = output.split('\f');
    if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim() === '') {
      rawPages.pop();
    }
    return rawPages.map((page) => page.replace(/\s+/g, ' ').trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      pdftotextAvailable = false;
    }
    return null;
  }
}

// Extracts per-page visible text from PDFs, preferring Poppler `pdftotext` when installed on the
// host and falling back to the strict pure-JS extractor.
function extractPdfPagesText(pdf: Buffer): string[] {
  return tryExtractPdfPagesWithPdftotext(pdf) ?? extractPdfPagesTextJs(pdf);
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

test('pure-JS PDF text extractor handles mixed-font CMaps, shadowed Form XObject resources, WinAnsi/Differences, non-text strings, and /Kids page order', () => {
  const makeStreamObj = (num: number, dictExtra: string, content: string): Buffer => {
    const compressed = deflateSync(Buffer.from(content, 'latin1'));
    const header = Buffer.from(
      `${num} 0 obj\n<< ${dictExtra} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
      'latin1',
    );
    const footer = Buffer.from('\nendstream\nendobj\n', 'latin1');
    return Buffer.concat([header, compressed, footer]);
  };

  // 2-byte ToUnicode CMap for /F0 (maps 0001..0003 -> 'O','w','n' via bfrange + bfchar, leaving 9999 unmapped)
  const cmapF0 = [
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    '1 beginbfrange',
    '<0001> <0005> <0041>',
    'endbfrange',
    '2 beginbfchar',
    '<0010> <004F>',
    '<0011> <004B>',
    'endbfchar',
  ].join('\n');

  // 1-byte ToUnicode CMap for inline /F1 encoding "https://example.invalid/contact"
  const targetUrl = 'https://example.invalid/contact';
  const cmapF1Lines = ['1 begincodespacerange', '<00> <FF>', 'endcodespacerange'];
  const uniqueChars = [...new Set(targetUrl)];
  const charToCode = new Map<string, string>();
  cmapF1Lines.push(`${uniqueChars.length} beginbfchar`);
  uniqueChars.forEach((ch, idx) => {
    const code = (0x20 + idx).toString(16).toUpperCase().padStart(2, '0');
    const uni = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    charToCode.set(ch, code);
    cmapF1Lines.push(`<${code}> <${uni}>`);
  });
  cmapF1Lines.push('endbfchar');
  const encodedUrlHex = [...targetUrl].map((ch) => charToCode.get(ch)!).join('');

  // Page 1 content:
  // - Non-text marked content property dict (`FAKE`) and stray literal outside BT..ET (`NON_TEXT_META`)
  // - /F0 (2-byte CMap) with an unmapped 2-byte glyph <9999> in the middle (must NOT desync or emit raw bytes)
  // - /F1 (inline 1-byte CMap) rendering https://example.invalid/contact
  // - /F2 (no ToUnicode, WinAnsiEncoding + /Differences) rendering PlainWinAnsi + Euro + endash
  // - /X0 Form XObject shadowing /F0 with a non-ToUnicode WinAnsi font rendering ShadowedChildF0
  const page1Stream = [
    '/Span << /MCID 0 /ActualText <46414B45> >> BDC',
    '(NON_TEXT_META)',
    'BT',
    '/F0 12 Tf',
    '<00010002999900100011> Tj',
    'T*',
    '/F1 10 Tf',
    `[<${encodedUrlHex.slice(0, 16)}> -10 <${encodedUrlHex.slice(16)}>] TJ`,
    'T*',
    '/F2 10 Tf',
    '(PlainWinAnsi\\200\\201) Tj',
    'ET',
    'EMC',
    'q /X0 Do Q',
  ].join('\n');

  // Form XObject /X0 defines its own /Resources with /F0 = WinAnsiEncoding (no /ToUnicode)
  // shadowing parent's 2-byte CMap /F0!
  const xobjStream = ['BT', '/F0 10 Tf', '(ShadowedChildF0) Tj', 'ET'].join('\n');
  const page2Stream = ['BT', '/F0 12 Tf', '(SecondPageText) Tj', 'ET'].join('\n');

  // Intentionally place Page 2 (obj 3) BEFORE Page 1 (obj 10) in object-number order,
  // while /Pages /Kids lists [10 0 R 3 0 R] to prove /Kids page order is honored.
  const parts: Buffer[] = [
    Buffer.from('%PDF-1.4\n', 'latin1'),
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [10 0 R 3 0 R] /Count 2 >>\nendobj\n', 'latin1'),
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F0 9 0 R >> >> /Contents 4 0 R >>\nendobj\n',
      'latin1',
    ),
    makeStreamObj(4, '', page2Stream),
    makeStreamObj(5, '', cmapF0),
    Buffer.from('6 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >>\nendobj\n', 'latin1'),
    makeStreamObj(7, '', cmapF1Lines.join('\n')),
    Buffer.from(
      '8 0 obj\n<< /Type /Font /Subtype /TrueType /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [ 128 /Euro 129 /endash ] >> >>\nendobj\n',
      'latin1',
    ),
    Buffer.from(
      '9 0 obj\n<< /Type /Font /Subtype /Type1 /Encoding /WinAnsiEncoding >>\nendobj\n',
      'latin1',
    ),
    Buffer.from(
      '10 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F0 6 0 R /F1 << /Type /Font /Subtype /Type1 /ToUnicode 7 0 R >> /F2 8 0 R >> /XObject << /X0 11 0 R >> >> /Contents 12 0 R >>\nendobj\n',
      'latin1',
    ),
    makeStreamObj(
      11,
      '/Type /XObject /Subtype /Form /Resources << /Font << /F0 9 0 R >> >>',
      xobjStream,
    ),
    makeStreamObj(12, '', page1Stream),
    Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
  ];
  const pdf = Buffer.concat(parts);

  const pages = extractPdfPagesTextJs(pdf);
  expect(pages, 'page count in /Kids order').toHaveLength(2);
  const page1 = normalizePdfText(pages[0]);
  const page2 = normalizePdfText(pages[1]);

  expect(page1, '2-byte CMap skips unmapped glyph without desync').toContain('ABOK');
  expect(page1, 'inline 1-byte CMap decodes canonical URL').toContain(targetUrl);
  expect(page1, 'WinAnsi + /Differences decodes without ToUnicode').toContain(
    'PlainWinAnsi\u20AC\u2013',
  );
  expect(page1, 'child Form XObject /F0 does not inherit parent CMap').toContain('ShadowedChildF0');
  expect(page1, 'non-text marked-content hex string excluded').not.toContain('FAKE');
  expect(page1, 'non-text literal outside BT..ET excluded').not.toContain('NON_TEXT_META');
  expect(page2, '/Kids order places page 2 second').toContain('SecondPageText');
});
