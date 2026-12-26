import { defaultLocale, localeOfPath, localizedPath, pages, type Locale } from '../../site-routes';

export interface ResolvedInlineLink {
  href: string;
  external: boolean;
}

/** Matches root-relative paths, in-page #anchors, and http(s) URLs in inline Markdown links. */
export const INLINE_LINK_PATTERN = /\[([^\]]+)\]\((\/[^\s)]*|#[^\s)]+|https?:\/\/[^\s)]+)\)/g;

const STATIC_FILE_PATH = /^\/[^?#]*\.[a-z0-9]+(?:[?#]|$)/i;
const SAFE_ANCHOR_HREF = /^#[\p{L}\p{M}\p{N}_-]+$/u;

function normalizeRoutePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

const defaultRegisteredPaths = new Set(pages.map((page) => normalizeRoutePath(page.path)));

export function resolveInlineLink(
  href: string,
  locale: Locale,
  registeredPages?: readonly { path: string }[],
): ResolvedInlineLink | undefined {
  // eslint-disable-next-line no-control-regex -- rejects control characters in links on purpose
  if (/[\\\u0000-\u0020]/u.test(href) || href.startsWith('//')) return;
  if (/^https?:\/\//i.test(href)) return { href, external: true };
  if (SAFE_ANCHOR_HREF.test(href)) return { href, external: false };
  if (!href.startsWith('/')) return;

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
    return { href, external: false };
  }

  return { href: localizedPath(locale, href), external: false };
}
