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

function alternateLinks(alternates: readonly { locale: string; href: string }[], xDefault: string) {
  return [
    ...alternates.map(
      (alt) => `<xhtml:link rel="alternate" hreflang="${alt.locale}" href="${xml(alt.href)}"/>`,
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
        const updated =
          page.key === 'home'
            ? ''
            : `<lastmod>${pageEntries.get(`${locale}/${page.key}`)!.updatedAt}</lastmod>`;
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
