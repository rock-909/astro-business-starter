import { getCollection, type CollectionEntry } from 'astro:content';
import { defaultLocale, locales, localizedPath, site, type Locale } from '../site';

export type ArticleEntry = CollectionEntry<'articles'>;

export interface ParsedArticle {
  entry: ArticleEntry;
  locale: Locale;
  slug: string;
}

/** Parses a Content Collection article ID (`<locale>/<slug>`) into locale and slug. */
export function parseArticleId(id: string): { locale: Locale; slug: string } | undefined {
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) return undefined;
  const candidate = id.slice(0, slash);
  if (!(locales as readonly string[]).includes(candidate)) return undefined;
  return { locale: candidate as Locale, slug: id.slice(slash + 1) };
}

export function articleIndexPath(locale: Locale): string {
  return localizedPath(locale, '/articles');
}

export function articlePath(locale: Locale, slug: string): string {
  return localizedPath(locale, `/articles/${slug}`);
}

export function articleIndexCanonical(locale: Locale): string {
  return new URL(articleIndexPath(locale), site.baseUrl).href;
}

export function articleCanonical(locale: Locale, slug: string): string {
  return new URL(articlePath(locale, slug), site.baseUrl).href;
}

/** Returns all published (non-draft) articles for registered locales, newest first. */
export async function getPublishedArticles(locale?: Locale): Promise<ParsedArticle[]> {
  const entries = await getCollection('articles', (entry) => !entry.data.draft);
  const parsed: ParsedArticle[] = [];
  for (const entry of entries) {
    const info = parseArticleId(entry.id);
    if (!info) continue;
    if (locale && info.locale !== locale) continue;
    parsed.push({ entry, ...info });
  }
  return parsed.sort(
    (a, b) =>
      b.entry.data.publishDate.getTime() - a.entry.data.publishDate.getTime() ||
      a.slug.localeCompare(b.slug),
  );
}

/** Computes reciprocal hreflang alternates for a given article slug across available locales. */
export function articleAlternates(
  allArticles: readonly ParsedArticle[],
  slug: string,
): { locale: Locale; path: string; href: string }[] {
  const matching = allArticles.filter((item) => item.slug === slug);
  return locales
    .filter((loc) => matching.some((item) => item.locale === loc))
    .map((loc) => ({
      locale: loc,
      path: articlePath(loc, slug),
      href: articleCanonical(loc, slug),
    }));
}

/** Computes reciprocal hreflang alternates for the articles index across locales that have published articles. */
export function articleIndexAlternates(
  allArticles: readonly ParsedArticle[],
): { locale: Locale; path: string; href: string }[] {
  const activeLocales = locales.filter((loc) => allArticles.some((item) => item.locale === loc));
  return activeLocales.map((loc) => ({
    locale: loc,
    path: articleIndexPath(loc),
    href: articleIndexCanonical(loc),
  }));
}

/** Computes alternates for the articles index across every registered locale (used even when empty). */
export function allArticleIndexAlternates(): { locale: Locale; path: string; href: string }[] {
  return locales.map((loc) => ({
    locale: loc,
    path: articleIndexPath(loc),
    href: articleIndexCanonical(loc),
  }));
}

/** Picks the x-default alternate URL: prefers defaultLocale when present, else first alternate. */
export function xDefaultHref(alternates: readonly { locale: Locale; href: string }[]): string {
  return alternates.find((alt) => alt.locale === defaultLocale)?.href ?? alternates[0]?.href ?? '';
}
