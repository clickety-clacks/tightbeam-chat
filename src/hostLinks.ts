import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);

/** The one scheme Chat keeps in links beyond react-markdown's safe set. */
export const tunerUrl = /^tuner:/i;

interface SyntaxNode {
  readonly type: string;
  readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } };
  readonly children?: readonly SyntaxNode[];
}

// Where a `tuner://` URL is already a link, or is meant to be read as written.
const literalNodes = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'image', 'html']);

function trimmedUrl(url: string): string {
  const count = (value: string, character: string) => value.split(character).length - 1;
  for (;;) {
    const last = url.slice(-1);
    if (/[.,:;!?*_~'"]/.test(last) || (last === ')' && count(url, ')') > count(url, '(')) ||
        (last === ']' && count(url, ']') > count(url, '['))) url = url.slice(0, -1);
    else return url;
  }
}

/**
 * Makes bare `tuner://` URLs links by writing them as `<tuner://…>`. GFM only autolinks web
 * addresses, and would otherwise link the address inside a `tuner://` URL on its own.
 */
export function linkBareTunerUrls(markdown: string): string {
  if (!/tuner:\/\//i.test(markdown)) return markdown;
  const literal: (readonly [number, number])[] = [];
  const visit = (node: SyntaxNode): void => {
    // A GFM web autolink starting inside a tuner URL is part of that URL, not a literal range.
    if (literalNodes.has(node.type) && node.position) {
      const { start, end } = node.position;
      if (!(node.type === 'link' && /^(https?:|www\.)/i.test(markdown.slice(start.offset!, end.offset!)))) {
        literal.push([start.offset!, end.offset!]);
      }
    }
    node.children?.forEach(visit);
  };
  visit(processor.parse(markdown) as SyntaxNode);
  return markdown.replace(/(?<![A-Za-z0-9+.<-])tuner:\/\/[^\s<>`]+/gi, (match, offset: number) => {
    if (literal.some(([start, end]) => offset >= start && offset < end)) return match;
    const url = trimmedUrl(match);
    return `<${url}>${match.slice(url.length)}`;
  });
}

export interface MessageHostLink {
  readonly href: string;
  readonly text: string;
}

interface RenderedNode {
  readonly type: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly children?: readonly RenderedNode[];
}

const textOf = (node: RenderedNode): string => node.type === 'text' ? node.value ?? ''
  : node.tagName === 'img' ? String(node.properties?.alt ?? '')
    : node.children?.map(textOf).join('') ?? '';

/** The links in these schemes, in reading order, with the `href` the rendered link has. */
export function hostLinks(markdown: string, schemes: readonly string[]): readonly MessageHostLink[] {
  const lower = markdown.toLowerCase();
  if (!schemes.some(scheme => lower.includes(`${scheme}:`))) return [];
  const links: MessageHostLink[] = [];
  const visit = (node: RenderedNode): void => {
    const href = node.tagName === 'a' ? node.properties?.href : undefined;
    if (typeof href === 'string' && schemes.includes(href.slice(0, href.indexOf(':')).toLowerCase())) {
      links.push(Object.freeze({ href, text: textOf(node) }));
    }
    node.children?.forEach(visit);
  };
  visit(processor.runSync(processor.parse(linkBareTunerUrls(markdown))) as unknown as RenderedNode);
  return links;
}

interface FenceNode extends SyntaxNode {
  readonly lang?: string | null;
  readonly meta?: string | null;
}

/** Plain text with each block in these fence languages written as its one-line name, for previews. */
export function foldedText(markdown: string, languages: readonly string[]): string {
  if (!languages.some(language => markdown.includes(language))) return markdown;
  const folds: { start: number; end: number; name: string }[] = [];
  const visit = (node: FenceNode): void => {
    if (node.type === 'code' && node.lang && languages.includes(node.lang) && node.position) {
      folds.push({ start: node.position.start.offset!, end: node.position.end.offset!, name: node.meta || node.lang });
    }
    node.children?.forEach(visit);
  };
  visit(processor.parse(markdown) as FenceNode);
  return folds.reduceRight((text, { start, end, name }) => text.slice(0, start) + name + text.slice(end), markdown);
}
