import {
  site,
  pages,
  locales,
  localeTable,
  canonical,
  messages,
  pageContent,
  pageSeoTitle,
} from '../site';
export const prerender = true;
export function GET() {
  const lines = [`# ${site.name}`, '', `> ${site.description}`, ''];
  for (const locale of locales) {
    lines.push(`## ${localeTable[locale].name}`, '');
    for (const page of pages.filter((page) => page.sitemap)) {
      const description =
        page.key === 'home'
          ? messages(locale).home.metadata.description
          : pageContent(locale, page.key).metadata.seo.description;
      lines.push(
        `- [${pageSeoTitle(locale, page.key)}](${canonical(locale, page.key)}): ${description}`,
      );
    }
    lines.push('');
  }
  return new Response(lines.join('\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
