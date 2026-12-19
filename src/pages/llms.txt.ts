import { getCollection } from 'astro:content';
import { site, pages, locales, localeTable, canonical, messages } from '../site';
import { articleCanonical, articleIndexCanonical, getPublishedArticles } from '../lib/articles';

export const prerender = true;

export async function GET() {
  const pageEntries = new Map(
    (await getCollection('pages')).map((entry) => [entry.id, entry.data]),
  );
  const publishedArticles = await getPublishedArticles();
  const lines = [`# ${site.name}`, '', `> ${site.description}`, ''];
  for (const locale of locales) {
    lines.push(`## ${localeTable[locale].name}`, '');
    for (const page of pages.filter((page) => page.sitemap)) {
      const content =
        page.key === 'home'
          ? {
              title: messages(locale).home.metadata.title || site.seo.defaultTitle,
              description: messages(locale).home.metadata.description,
            }
          : pageEntries.get(`${locale}/${page.key}`)!.seo;
      lines.push(`- [${content.title}](${canonical(locale, page.key)}): ${content.description}`);
    }
    const localeArticles = publishedArticles.filter((item) => item.locale === locale);
    if (localeArticles.length > 0) {
      const t = messages(locale).articles;
      lines.push(`- [${t.title}](${articleIndexCanonical(locale)}): ${t.description}`);
      for (const { entry, slug } of localeArticles) {
        lines.push(
          `- [${entry.data.title}](${articleCanonical(locale, slug)}): ${entry.data.description}`,
        );
      }
    }
    lines.push('');
  }
  return new Response(lines.join('\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
