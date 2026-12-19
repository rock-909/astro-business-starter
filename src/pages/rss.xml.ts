import rss from '@astrojs/rss';
import { defaultLocale, site } from '../site';
import { articlePath, getPublishedArticles } from '../lib/articles';

export const prerender = true;

export async function GET() {
  const articles = await getPublishedArticles();
  return rss({
    title: site.name,
    description: site.description,
    site: site.baseUrl,
    trailingSlash: false,
    customData: `<language>${defaultLocale}</language>`,
    items: articles.map(({ entry, locale, slug }) => ({
      title: entry.data.title,
      description: entry.data.description,
      pubDate: entry.data.publishDate,
      link: articlePath(locale, slug),
      author: entry.data.author,
      categories: entry.data.tags,
    })),
  });
}
