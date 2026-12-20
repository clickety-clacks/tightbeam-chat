import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

/** One fenced code block whose language a host asked about. */
export interface FencedBlock {
  readonly language: string;
  /** The rest of the fence line; empty when there is none. */
  readonly info: string;
  /** The exact text between the fences. */
  readonly content: string;
  /** Where the block starts in the parsed Markdown. */
  readonly offset: number;
}

const parser = unified().use(remarkParse).use(remarkGfm);

interface MarkdownNode {
  readonly type: string;
  readonly lang?: string | null;
  readonly meta?: string | null;
  readonly value?: string;
  readonly position?: { readonly start: { readonly offset?: number } };
  readonly children?: readonly MarkdownNode[];
}

/** The blocks in these fence languages, in reading order, parsed as Chat renders them. */
export function fencedBlocks(markdown: string, languages: readonly string[]): readonly FencedBlock[] {
  if (!languages.some(language => markdown.includes(language))) return [];
  const blocks: FencedBlock[] = [];
  const visit = (node: MarkdownNode): void => {
    if (node.type === 'code' && node.lang && languages.includes(node.lang)) {
      blocks.push(Object.freeze({ language: node.lang, info: node.meta ?? '', content: node.value ?? '',
        offset: node.position?.start.offset ?? -1 }));
    }
    node.children?.forEach(visit);
  };
  visit(parser.parse(markdown) as MarkdownNode);
  return blocks;
}
