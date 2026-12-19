---
title: Publishing updates with Markdown and RSS
description: How editors author bilingual articles in Markdown and syndicate them through the RSS feed.
publishDate: 2026-09-01
updatedAt: 2026-09-01
draft: false
author: Editorial Team
tags:
  - announcements
  - guides
---

## Authoring workflow

Editors write pages and articles in standard Markdown or MDX with *validated frontmatter*. Every published article is prerendered as static HTML and syndicated automatically to the RSS feed.

> Structured frontmatter catches missing titles, dates, or authors at build time before anything reaches production.

### Supported formatting

- Headings from `h2` through `h6` with automatic table-of-contents anchors
- Rich inline styles including **bold**, *italics*, and `inline code`
  - Nested list items for step-by-step checklists
- External references such as the [Astro documentation](https://docs.astro.build/) and internal links to the [contact page](/contact)

```ts
export const article = {
  locale: 'en',
  draft: false,
};
```

## Publication checklist

| Field | Purpose | Required |
| --- | --- | --- |
| `title` | Visible headline and feed title | Yes |
| `publishDate` | Chronological ordering and RSS `pubDate` | Yes |
| `draft` | Keeps work-in-progress entries unpublished | Optional |
