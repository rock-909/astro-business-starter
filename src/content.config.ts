import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { isSafeImageSrc } from './lib/rehype-content';

const isoDate = z.union([
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date string'),
  z.date().transform((date) => date.toISOString().slice(0, 10)),
]);

const faqItem = z.object({
  question: z.string().trim().min(1, 'FAQ question must be non-empty text'),
  answer: z.string().trim().min(1, 'FAQ answer must be non-empty text'),
});

const contentEntryId = ({ entry }: { entry: string }) =>
  entry.replace(/\\/g, '/').replace(/\.(?:md|mdx)$/i, '');

const pages = defineCollection({
  loader: glob({
    pattern: '**/*.{md,mdx}',
    base: './src/content/pages',
    generateId: contentEntryId,
  }),
  schema: z.object({
    title: z.string().trim().min(1),
    description: z.string().trim().min(1).optional(),
    updatedAt: isoDate,
    seo: z.object({
      title: z.string().trim().optional(),
      description: z.string().trim().min(1),
    }),
    faq: z.array(faqItem).optional(),
  }),
});

const imageSrc = z
  .string()
  .trim()
  .refine(
    isSafeImageSrc,
    'Image URL must be an http(s):// URL or a root-relative path starting with /',
  );

const articleImage = z.union([
  imageSrc,
  z.object({
    src: imageSrc,
    alt: z.string().trim().min(1),
  }),
]);

const articles = defineCollection({
  loader: glob({
    pattern: '**/*.{md,mdx}',
    base: './src/content/articles',
    generateId: contentEntryId,
  }),
  schema: z.object({
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    publishDate: z.coerce.date(),
    updatedAt: z.coerce.date().optional(),
    draft: z.boolean().default(false),
    author: z.string().trim().min(1),
    tags: z.array(z.string().trim().min(1)).default([]),
    image: articleImage.optional(),
  }),
});

export const collections = { pages, articles };
