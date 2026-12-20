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
  // A web autolink that starts inside a tuner URL never contains its start, so it is no obstacle;
  // one that starts earlier holds the `tuner://` as part of its own address.
  const literal: (readonly [number, number])[] = [];
  const tables: (readonly [number, number])[] = [];
  const visit = (node: SyntaxNode): void => {
    if (node.position) {
      const range = [node.position.start.offset!, node.position.end.offset!] as const;
      if (literalNodes.has(node.type)) literal.push(range);
      if (node.type === 'table') tables.push(range);
    }
    node.children?.forEach(visit);
  };
  visit(processor.parse(markdown) as SyntaxNode);
  const within = (ranges: typeof literal, offset: number) => ranges.some(([start, end]) => offset >= start && offset < end);
  let linked = '';
  let done = 0;
  for (const { index } of markdown.matchAll(/(?<![A-Za-z0-9+.<-])tuner:\/\//gi)) {
    if (index < done || within(literal, index)) continue;
    // In a table an unescaped pipe ends the cell, with or without a space before it.
    const stop = within(tables, index) ? /[\s<>`]|(?<!\\)\|/g : /[\s<>`]/g;
    stop.lastIndex = index;
    const url = trimmedUrl(markdown.slice(index, stop.exec(markdown)?.index));
    linked += `${markdown.slice(done, index)}<${url}>`;
    done = index + url.length;
  }
  return linked + markdown.slice(done);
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
