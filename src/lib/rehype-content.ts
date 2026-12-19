import {
  defaultLocale,
  locales,
  localeOfPath,
  localizedPath,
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

function localeFromFile(file?: VFileLike): Locale {
  const filePath = file?.path ?? file?.history?.[0] ?? '';
  const match = CONTENT_LOCALE_PATTERN.exec(filePath);
  const candidate = match?.[1];
  if (candidate && (locales as readonly string[]).includes(candidate)) {
    return candidate as Locale;
  }
  return defaultLocale;
}

/**
 * Validates and transforms a Markdown link href for the given locale.
 * Returns undefined for disallowed schemes or malformed URLs.
 */
export function resolveMarkdownHref(href: string, locale: Locale): string | undefined {
  // eslint-disable-next-line no-control-regex -- rejects control characters in links on purpose
  if (/[\\\u0000-\u0020]/u.test(href) || href.startsWith('//')) return undefined;
  if (href.startsWith('#')) return href;
  if (/^https?:\/\//i.test(href)) return href;
  if (!href.startsWith('/')) return undefined;
  // Files and links that already name a language stay as written.
  if (
    /^\/[^?#]*\.[a-z0-9]+(?:[?#]|$)/i.test(href) ||
    locale === defaultLocale ||
    localeOfPath(href.replace(/[?#].*$/s, '')) !== defaultLocale
  ) {
    return href;
  }
  return localizedPath(locale, href);
}

function isSafeImageSrc(src: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejects control characters in image src on purpose
  if (/[\\\u0000-\u0020]/u.test(src) || src.startsWith('//')) return false;
  if (
    /^https?:\/\//i.test(src) ||
    src.startsWith('/') ||
    src.startsWith('./') ||
    src.startsWith('../')
  ) {
    return true;
  }
  return false;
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

function transformChildren(parent: { children?: HastNode[] }, locale: Locale): void {
  if (!Array.isArray(parent.children)) return;
  for (let i = 0; i < parent.children.length; i += 1) {
    const node = parent.children[i]!;
    if (node.type !== 'element' || !('tagName' in node)) {
      if ('children' in node && Array.isArray(node.children)) {
        transformChildren(node, locale);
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
        if (/^https?:\/\//i.test(resolved)) {
          element.properties.target = '_blank';
          element.properties.rel = 'noopener noreferrer';
        }
      }
    } else if (element.tagName === 'img' && typeof element.properties.src === 'string') {
      if (!isSafeImageSrc(element.properties.src)) {
        delete element.properties.src;
      }
    } else if (element.tagName === 'table') {
      transformChildren(element, locale);
      parent.children[i] = enhanceTable(element);
      continue;
    }

    transformChildren(element, locale);
  }
}

/**
 * Rehype plugin that applies locale prefixing to root-relative Markdown links,
 * adds `target="_blank" rel="noopener noreferrer"` to external links, strips unsafe
 * link/image URLs, and wraps tables in an accessible scrollable region.
 */
export function rehypeContent() {
  return (tree: HastRoot, file?: VFileLike) => {
    const locale = localeFromFile(file);
    transformChildren(tree, locale);
  };
}
