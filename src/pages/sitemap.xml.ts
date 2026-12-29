import { getCollection } from 'astro:content';
import { pages, locales, defaultLocale, canonical } from '../site';
import {
  articleAlternates,
  articleCanonical,
  articleIndexAlternates,
  articleIndexCanonical,
  getPublishedArticles,
  xDefaultHref,
} from '../lib/articles';

export const prerender = true;
const xml = (value: string) =>
  value.replace(
    /[<>&"']/g,
    (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!,
  );
const W3C_DATETIME =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):(\d{2})))?)?)?$/;
const isLeapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysInMonth = (year: number, month: number) =>
  month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
const validLastmod = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = W3C_DATETIME.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] !== undefined ? Number(match[2]) : null;
  const day = match[3] !== undefined ? Number(match[3]) : null;
  const hour = match[4] !== undefined ? Number(match[4]) : null;
  const minute = match[5] !== undefined ? Number(match[5]) : null;
  const second = match[6] !== undefined ? Number(match[6]) : null;
  const tzHour = match[8] !== undefined ? Number(match[8]) : null;
  const tzMinute = match[9] !== undefined ? Number(match[9]) : null;
  if (month !== null && (month < 1 || month > 12)) return null;
  if (day !== null && (day < 1 || day > daysInMonth(year, month!))) return null;
  if (hour !== null && (hour > 23 || minute! > 59)) return null;
  if (second !== null && second > 59) return null;
  if (tzHour !== null && (tzHour > 23 || tzMinute! > 59)) return null;
  return trimmed;
};

function alternateLinks(alternates: readonly { locale: string; href: string }[], xDefault: string) {
  return [
    ...alternates.map(
      (alt) =>
        `<xhtml:link rel="alternate" hreflang="${xml(alt.locale)}" href="${xml(alt.href)}"/>`,
    ),
    `<xhtml:link rel="alternate" hreflang="x-default" href="${xml(xDefault)}"/>`,
  ].join('');
}

export async function GET() {
  const pageEntries = new Map(
    (await getCollection('pages')).map((entry) => [entry.id, entry.data]),
  );
  const pageUrls = locales.flatMap((locale) =>
    pages
      .filter((page) => page.sitemap)
      .map((page) => {
        const alternates = locales.map((language) => ({
          locale: language,
          href: canonical(language, page.key),
        }));
        const lastmod =
          page.key === 'home'
            ? null
            : validLastmod(pageEntries.get(`${locale}/${page.key}`)?.updatedAt);
        const updated = lastmod ? `<lastmod>${xml(lastmod)}</lastmod>` : '';
        return `<url><loc>${xml(canonical(locale, page.key))}</loc>${updated}${alternateLinks(
          alternates,
          canonical(defaultLocale, page.key),
        )}</url>`;
      }),
  );

  const publishedArticles = await getPublishedArticles();
  const indexAlternates = articleIndexAlternates(publishedArticles);
  const articleIndexUrls = indexAlternates.map((alt) => {
    const latest = publishedArticles.find((item) => item.locale === alt.locale);
    const updatedDate = latest
      ? (latest.entry.data.updatedAt ?? latest.entry.data.publishDate).toISOString().slice(0, 10)
      : '';
    const updated = updatedDate ? `<lastmod>${updatedDate}</lastmod>` : '';
    return `<url><loc>${xml(articleIndexCanonical(alt.locale))}</loc>${updated}${alternateLinks(
      indexAlternates,
      xDefaultHref(indexAlternates),
    )}</url>`;
  });

  const articleUrls = publishedArticles.map(({ entry, locale, slug }) => {
    const alternates = articleAlternates(publishedArticles, slug);
    const lastmod = (entry.data.updatedAt ?? entry.data.publishDate).toISOString().slice(0, 10);
    return `<url><loc>${xml(articleCanonical(locale, slug))}</loc><lastmod>${lastmod}</lastmod>${alternateLinks(
      alternates,
      xDefaultHref(alternates),
    )}</url>`;
  });

  const entries = [...pageUrls, ...articleIndexUrls, ...articleUrls];
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${entries.join('')}</urlset>`,
    { headers: { 'content-type': 'application/xml; charset=utf-8' } },
  );
}
