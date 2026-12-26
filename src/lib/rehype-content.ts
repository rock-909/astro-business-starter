import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  defaultLocale,
  locales,
  localeOfPath,
  localizedPath,
  pages,
  type Locale,
} from '../site-routes.ts';

interface HastText {
  type: 'text';
  value: string;
}

interface HastElement {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

interface HastRoot {
  type: 'root';
  children: HastNode[];
}

type HastNode = HastRoot | HastElement | HastText | { type: string; children?: HastNode[] };

interface VFileLike {
  path?: string;
  history?: string[];
}

const CONTENT_LOCALE_PATTERN = /[\\/]src[\\/]content[\\/](?:pages|articles)[\\/]([^\\/]+)[\\/]/;
const STATIC_FILE_PATH = /^\/[^?#]*\.[a-z0-9]+(?:[?#]|$)/i;
const SAFE_ANCHOR_HREF = /^#[\p{L}\p{M}\p{N}_-]+$/u;

function normalizeRoutePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

const defaultRegisteredPaths = new Set(pages.map((page) => normalizeRoutePath(page.path)));

function fileRootAndLocale(file?: VFileLike): { root: string; locale: Locale } {
  const filePath = file?.path ?? file?.history?.[0] ?? '';
  const match = CONTENT_LOCALE_PATTERN.exec(filePath);
  const candidate = match?.[1];
  const locale =
    candidate && (locales as readonly string[]).includes(candidate)
      ? (candidate as Locale)
      : defaultLocale;
  const root = match && match.index > 0 ? filePath.slice(0, match.index) : process.cwd();
  return { root, locale };
}

function opensInNewTabFor(root: string, locale: Locale): string {
  try {
    const raw = readFileSync(join(root, 'src', 'content', locale, 'messages.json'), 'utf8');
    const parsed = JSON.parse(raw) as { accessibility?: { opensInNewTab?: unknown } };
    return typeof parsed.accessibility?.opensInNewTab === 'string'
      ? parsed.accessibility.opensInNewTab
      : '';
  } catch {
    return '';
  }
}

function isHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validates and transforms a Markdown link href for the given locale.
 * Returns undefined for disallowed schemes or malformed URLs.
 */
export function resolveMarkdownHref(
  href: string,
  locale: Locale,
  registeredPages?: readonly { path: string }[],
): string | undefined {
  // eslint-disable-next-line no-control-regex -- rejects control characters and whitespace in links on purpose
  if (!href || /[\s\\\u0000-\u0020]/u.test(href) || href.startsWith('//')) return undefined;
  if (href.startsWith('#')) return SAFE_ANCHOR_HREF.test(href) ? href : undefined;
  if (isHttpUrl(href)) return href;
  if (!href.startsWith('/')) return undefined;
  const pathname = href.replace(/[?#].*$/s, '');
  const registeredPaths = registeredPages
    ? new Set(registeredPages.map((page) => normalizeRoutePath(page.path)))
    : defaultRegisteredPaths;
  const isRegisteredRoute = registeredPaths.has(normalizeRoutePath(pathname));
  // Real static files (not registered routes) and links that already name a language stay as written.
  if (
    locale === defaultLocale ||
    localeOfPath(pathname) !== defaultLocale ||
    (!isRegisteredRoute && STATIC_FILE_PATH.test(href))
  ) {
    return href;
  }
  return localizedPath(locale, href);
}

/**
 * Validates an image src URL against the content-config contract:
 * only `http(s)://` URLs or site root-relative paths starting with `/` are allowed.
 */
export function isSafeImageSrc(src: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejects control characters and whitespace in image src on purpose
  if (!src || /[\s\\\u0000-\u0020]/u.test(src) || src.startsWith('//')) return false;
  if (src.startsWith('/')) return true;
  return isHttpUrl(src);
}

function textContent(node: HastNode): string {
  if (node.type === 'text' && 'value' in node) return node.value;
  if ('children' in node && Array.isArray(node.children)) {
    return node.children.map(textContent).join('').trim();
  }
  return '';
}

function addClass(properties: Record<string, unknown>, className: string): void {
  const existing = properties.className;
  if (Array.isArray(existing)) {
    if (!existing.includes(className)) existing.push(className);
  } else if (typeof existing === 'string') {
    const parts = existing.split(/\s+/).filter(Boolean);
    if (!parts.includes(className)) parts.push(className);
    properties.className = parts;
  } else {
    properties.className = [className];
  }
}

function enhanceTable(table: HastElement): HastElement {
  const headers: string[] = [];
  for (const child of table.children ?? []) {
    if (child.type === 'element' && 'tagName' in child && child.tagName === 'thead') {
      for (const row of child.children ?? []) {
        if (row.type === 'element' && 'tagName' in row && row.tagName === 'tr') {
          for (const cell of row.children ?? []) {
            if (cell.type === 'element' && 'tagName' in cell && cell.tagName === 'th') {
              cell.properties ??= {};
              cell.properties.scope = 'col';
              const label = textContent(cell);
              if (label) headers.push(label);
            }
          }
        }
      }
    }
  }
  return {
    type: 'element',
    tagName: 'div',
    properties: {
      className: ['content-table'],
      role: 'region',
      ariaLabel: headers.join(', ') || 'Table',
      tabIndex: 0,
    },
    children: [table],
  };
}

function transformChildren(
  parent: { children?: HastNode[] },
  locale: Locale,
  opensInNewTab: string,
): void {
  if (!Array.isArray(parent.children)) return;
  for (let i = 0; i < parent.children.length; i += 1) {
    const node = parent.children[i]!;
    if (node.type !== 'element' || !('tagName' in node)) {
      if ('children' in node && Array.isArray(node.children)) {
        transformChildren(node, locale, opensInNewTab);
      }
      continue;
    }

    const element = node as HastElement;
    element.properties ??= {};

    if (element.tagName === 'a' && typeof element.properties.href === 'string') {
      const resolved = resolveMarkdownHref(element.properties.href, locale);
      if (!resolved) {
        delete element.properties.href;
        delete element.properties.target;
        delete element.properties.rel;
      } else {
        element.properties.href = resolved;
        addClass(element.properties, 'text-link');
        if (isHttpUrl(resolved)) {
          element.properties.target = '_blank';
          element.properties.rel = 'noopener noreferrer';
          element.children ??= [];
          element.children.push(
            { type: 'text', value: ' ' },
            {
              type: 'element',
              tagName: 'span',
              properties: { ariaHidden: 'true' },
              children: [{ type: 'text', value: '↗' }],
            },
            ...(opensInNewTab
              ? [
                  {
                    type: 'element' as const,
                    tagName: 'span',
                    properties: { className: ['visually-hidden'] },
                    children: [{ type: 'text' as const, value: `(${opensInNewTab})` }],
                  },
                ]
              : []),
          );
        }
      }
    } else if (element.tagName === 'img' && typeof element.properties.src === 'string') {
      if (!isSafeImageSrc(element.properties.src)) {
        delete element.properties.src;
      }
    } else if (element.tagName === 'table') {
      transformChildren(element, locale, opensInNewTab);
      parent.children[i] = enhanceTable(element);
      continue;
    }

    transformChildren(element, locale, opensInNewTab);
  }
}

/**
 * Rehype plugin that applies locale prefixing to root-relative Markdown links,
 * adds `target="_blank" rel="noopener noreferrer"` and accessible cues to external links,
 * strips unsafe link/image URLs, and wraps tables in an accessible scrollable region.
 */
export function rehypeContent() {
  return (tree: HastRoot, file?: VFileLike) => {
    const { root, locale } = fileRootAndLocale(file);
    const opensInNewTab = opensInNewTabFor(root, locale);
    transformChildren(tree, locale, opensInNewTab);
  };
}
