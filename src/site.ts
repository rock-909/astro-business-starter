/** Site identity, copy and page content, resolved from the registry in `site-routes.ts`. */
import identity from './site-data.json';
import { assertValidMessages, assertValidSiteConfig, type Messages } from './site-schema';
import { parseFrontmatter } from './lib/frontmatter';
import {
  locales,
  pages,
  localizedPath,
  navMenuIssues,
  type Locale,
  type NavMenu,
  type PageKey,
} from './site-routes';

export {
  locales,
  pages,
  defaultLocale,
  localeTable,
  localeOfPath,
  navMenus,
  type NavMenu,
  type NavMenuLink,
  localizedPath,
  unlocalizedPath,
  type Locale,
  type PageKey,
  type PageKind,
} from './site-routes';
export interface FaqItem {
  question: string;
  answer: string;
}
export interface ContentPage {
  metadata: {
    title: string;
    /** One visible sentence under the page title. */
    description?: string;
    updatedAt: string;
    seo: { title?: string; description: string };
    /** Shown as plain questions and answers after the body, and as FAQPage structured data. */
    faq?: FaqItem[];
  };
  content: string;
}
export const site = {
  ...assertValidSiteConfig(identity),
  baseUrl: (import.meta.env.PUBLIC_SITE_URL || 'https://example.invalid').replace(/\/+$/, ''),
};
// Validate the actual public identity at build time; launch readiness is a separate gate.
const base = new URL(site.baseUrl);
if (
  !['https:', 'http:'].includes(base.protocol) ||
  base.username ||
  base.password ||
  base.search ||
  base.hash ||
  base.pathname !== '/'
)
  throw new Error('PUBLIC_SITE_URL must be an http(s) origin');
export function pathFor(locale: Locale, page: PageKey): string {
  return localizedPath(locale, pages.find((item) => item.key === page)!.path);
}
export function canonical(locale: Locale, page: PageKey): string {
  return new URL(pathFor(locale, page), site.baseUrl).href;
}
// Every registered language and page must ship its own copy: a missing file fails the
// build here instead of falling back to another language or rendering an empty page.
// Every enabled language's dictionary is validated against `messagesSchema` in `site-schema.ts`.
export type { Messages };
const messageFiles = import.meta.glob<unknown>('./content/*/messages.json', {
  eager: true,
  import: 'default',
});
const rawPageFiles = import.meta.glob<string>('./content/pages/*/*.{md,mdx}', {
  eager: true,
  query: '?raw',
  import: 'default',
});
function parsePageEntry(raw: string): ContentPage {
  const { data, body } = parseFrontmatter(raw);
  const seo = (data.seo ?? {}) as { title?: unknown; description?: unknown };
  const rawUpdatedAt = data.updatedAt;
  const updatedAt =
    rawUpdatedAt instanceof Date
      ? rawUpdatedAt.toISOString().slice(0, 10)
      : typeof rawUpdatedAt === 'string'
        ? rawUpdatedAt
        : '';
  const faq = data.faq as FaqItem[] | undefined;
  return {
    metadata: {
      title: typeof data.title === 'string' ? data.title : '',
      ...(typeof data.description === 'string' ? { description: data.description } : {}),
      updatedAt,
      seo: {
        ...(typeof seo.title === 'string' ? { title: seo.title } : {}),
        description: typeof seo.description === 'string' ? seo.description : '',
      },
      ...(faq !== undefined ? { faq } : {}),
    },
    content: body,
  };
}
const pageEntries = new Map<string, { file: string; page: ContentPage }>();
for (const [file, raw] of Object.entries(rawPageFiles)) {
  const match = /^\.\/content\/pages\/([^/]+)\/([^/]+)\.(?:md|mdx)$/.exec(file);
  if (!match) continue;
  const key = `${match[1]}/${match[2]}`;
  pageEntries.set(key, { file, page: parsePageEntry(raw) });
}
const missing = locales.flatMap((locale) => [
  ...(messageFiles[`./content/${locale}/messages.json`]
    ? []
    : [`src/content/${locale}/messages.json`]),
  ...pages
    .filter((page) => page.key !== 'home' && !pageEntries.has(`${locale}/${page.key}`))
    .map((page) => `src/content/pages/${locale}/${page.key}.md`),
]);
if (missing.length)
  throw new Error(`Registered languages and pages need their content:\n${missing.join('\n')}`);
// Every enabled non-home page needs a visible title; an empty one would build an empty <h1>.
const titleProblems = locales.flatMap((locale) =>
  pages
    .filter((page) => page.key !== 'home')
    .flatMap((page) => {
      const entry = pageEntries.get(`${locale}/${page.key}`);
      const title: unknown = entry?.page.metadata?.title;
      return typeof title === 'string' && title.trim() !== ''
        ? []
        : [
            `${entry?.file ?? `src/content/pages/${locale}/${page.key}.md`}: metadata.title must be non-empty text`,
          ];
    }),
);
if (titleProblems.length) throw new Error(`Invalid page title:\n${titleProblems.join('\n')}`);
const validatedMessages = Object.fromEntries(
  locales.map((locale) => [
    locale,
    assertValidMessages(locale, messageFiles[`./content/${locale}/messages.json`]),
  ]),
) as Record<Locale, Messages>;
// Validate FAQ frontmatter shape so an empty question or answer cannot publish empty JSON-LD.
const faqProblems = [...pageEntries.values()].flatMap(({ file, page }) => {
  const faq: unknown = page.metadata.faq;
  if (faq === undefined) return [];
  if (!Array.isArray(faq)) return [`${file}: metadata.faq must be a list`];
  return faq.flatMap((item: Partial<Record<keyof FaqItem, unknown>>, index) =>
    (['question', 'answer'] as const)
      .filter((key) => typeof item?.[key] !== 'string' || (item[key] as string).trim() === '')
      .map((key) => `${file}: metadata.faq[${index}].${key} must be non-empty text`),
  );
});
if (faqProblems.length) throw new Error(`Invalid page FAQ:\n${faqProblems.join('\n')}`);
export function messages(locale: Locale): Messages {
  return validatedMessages[locale];
}
// A submenu without its labels in some language, or linking an unknown page, fails the build.
const menuIssues = locales.flatMap((locale) => navMenuIssues(locale, messages(locale)));
if (menuIssues.length)
  throw new Error(`Header submenus are misconfigured:\n${menuIssues.join('\n')}`);
/** A submenu's labels in one language; `navMenuIssues` has checked they all exist. */
export function menuLabels(locale: Locale, menu: NavMenu) {
  return messages(locale).navigation.menus![menu.key]!;
}
export function pageContent(locale: Locale, page: Exclude<PageKey, 'home'>): ContentPage {
  return pageEntries.get(`${locale}/${page}`)!.page;
}
export function pageSeoTitle(locale: Locale, page: PageKey): string {
  if (page === 'home') return messages(locale).home.metadata.title || site.seo.defaultTitle;
  const { metadata } = pageContent(locale, page);
  const seoTitle = typeof metadata.seo?.title === 'string' ? metadata.seo.title.trim() : '';
  return seoTitle || metadata.title.trim();
}
export function shouldIndex(page: PageKey) {
  return (
    import.meta.env.PUBLIC_APP_ENV === 'production' &&
    pages.some((item) => item.key === page && item.sitemap)
  );
}
export interface ArticleJsonLd {
  url: string;
  publishDate: Date;
  updatedAt?: Date;
  author: string;
  tags?: string[];
}
export function jsonLd(
  locale: Locale,
  page: PageKey | undefined,
  title: string,
  description: string,
  options?: { faq?: FaqItem[]; article?: ArticleJsonLd; url?: string },
) {
  const company = site.company;
  const orgId = `${site.baseUrl}#organization`;
  const websiteId = `${site.baseUrl}#website`;
  const faq =
    options?.faq ?? (page && page !== 'home' ? pageContent(locale, page).metadata.faq : undefined);
  const organization = company?.name?.trim()
    ? {
        '@type': 'Organization',
        '@id': orgId,
        name: company.name,
        url: site.baseUrl,
        ...(site.contact.email ? { email: site.contact.email } : {}),
        ...(site.contact.phone ? { telephone: site.contact.phone } : {}),
        ...(company.established ? { foundingDate: String(company.established) } : {}),
        ...(company.location && Object.values(company.location).some(Boolean)
          ? {
              address: {
                '@type': 'PostalAddress',
                streetAddress: company.location.address,
                addressLocality: company.location.city,
                addressCountry: company.location.country,
              },
            }
          : {}),
        ...(site.brandAssets.logo?.status === 'ready'
          ? {
              logo: new URL(site.brandAssets.logo.horizontal, site.baseUrl).href,
            }
          : {}),
        ...(Object.values(site.social).some(Boolean)
          ? { sameAs: Object.values(site.social).filter(Boolean) }
          : {}),
      }
    : undefined;
  const pageUrl =
    options?.article?.url ?? options?.url ?? (page ? canonical(locale, page) : site.baseUrl);
  const pageNodes = options?.article
    ? [
        {
          '@type': 'BlogPosting',
          '@id': pageUrl,
          url: pageUrl,
          inLanguage: locale,
          headline: title,
          description,
          datePublished: options.article.publishDate.toISOString(),
          ...(options.article.updatedAt
            ? { dateModified: options.article.updatedAt.toISOString() }
            : {}),
          author: { '@type': 'Person', name: options.article.author },
          ...(options.article.tags?.length ? { keywords: options.article.tags.join(', ') } : {}),
          isPartOf: { '@id': websiteId },
          ...(organization ? { publisher: { '@id': orgId } } : {}),
        },
      ]
    : page && page !== 'home'
      ? [
          {
            '@type': 'WebPage',
            '@id': pageUrl,
            url: pageUrl,
            inLanguage: locale,
            name: title,
            description,
            isPartOf: { '@id': websiteId },
            ...(organization ? { about: { '@id': orgId } } : {}),
          },
          ...(faq?.length
            ? [
                {
                  '@type': 'FAQPage',
                  '@id': `${pageUrl}#faq`,
                  url: pageUrl,
                  inLanguage: locale,
                  mainEntity: faq.map((item) => ({
                    '@type': 'Question',
                    name: item.question,
                    acceptedAnswer: { '@type': 'Answer', text: item.answer },
                  })),
                },
              ]
            : []),
        ]
      : !page && options?.url
        ? [
            {
              '@type': 'CollectionPage',
              '@id': pageUrl,
              url: pageUrl,
              inLanguage: locale,
              name: title,
              description,
              isPartOf: { '@id': websiteId },
              ...(organization ? { about: { '@id': orgId } } : {}),
            },
          ]
        : [];
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      ...(organization ? [organization] : []),
      {
        '@type': 'WebSite',
        '@id': websiteId,
        name: site.name,
        description: messages(locale)['structured-data'].website.description,
        url: site.baseUrl,
        inLanguage: locales,
        ...(organization ? { publisher: { '@id': orgId } } : {}),
      },
      ...pageNodes,
    ],
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
