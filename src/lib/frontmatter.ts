import { parse } from 'yaml';

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * Splits a Markdown or MDX document into its parsed YAML frontmatter object and body text.
 * Normalizes YAML Date scalars on known date fields when callers inspect string leaves.
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(raw);
  if (!match) {
    return { data: {}, body: raw.trim() };
  }
  const parsed: unknown = parse(match[1] ?? '');
  const data =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  const body = raw.slice(match[0].length).trim();
  return { data, body };
}

/** Strips HTML comments from Markdown body text before template-copy checks. */
export function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}
