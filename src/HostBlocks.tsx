import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { fencedBlocks, type FencedBlock } from './hostBlocks';
import { formatVisibleIds } from './activityPresentation';
import type { HostBlockMessage, HostBlockState } from './hostComposer';

/** What a host asked Chat to do with fenced blocks, and what Chat has handed over. */
export interface HostBlocks {
  readonly cardLanguages: readonly string[];
  readonly foldLanguages: readonly string[];
  /** Finished agent messages whose blocks were handed to the host, by message ID. */
  readonly messages: ReadonlyMap<string, HostBlockMessage>;
  readonly states: ReadonlyMap<string, HostBlockState>;
  readonly toggle: (messageId: string, index: number) => void;
}

export const hostBlockKey = (messageId: string, index: number): string => JSON.stringify([messageId, index]);

export const HostBlocksContext = createContext<HostBlocks | undefined>(undefined);

/** Whose words are being rendered: an agent message gets cards, the reader's own gets folded lines. */
export const HostBlockMessageContext = createContext<
  { readonly side: 'agent' | 'human'; readonly messageId?: string } | undefined>(undefined);

interface RenderedBlocks {
  readonly side: 'agent' | 'human';
  readonly messageId?: string;
  readonly blocks: readonly FencedBlock[];
}

const RenderedBlocksContext = createContext<RenderedBlocks | undefined>(undefined);

/** Finds the host's blocks in one rendered body; adds nothing when there are none. */
export function HostBlockBody({ content, children }: { content: string; children: ReactNode }) {
  const host = useContext(HostBlocksContext);
  const message = useContext(HostBlockMessageContext);
  const languages = message?.side === 'agent' ? host?.cardLanguages : message ? host?.foldLanguages : undefined;
  const rendered = useMemo(() => message && languages?.length
    ? { side: message.side, messageId: message.messageId, blocks: fencedBlocks(content, languages) } : undefined,
  [content, languages, message?.side, message?.messageId]);
  return <RenderedBlocksContext.Provider value={rendered}>{children}</RenderedBlocksContext.Provider>;
}

const sameBlock = (a: FencedBlock, b: FencedBlock) =>
  a.language === b.language && a.info === b.info && a.content === b.content;

/** The card or folded line for the code block starting at `offset`, or the ordinary block. */
export function HostCodeBlock({ offset, children }: { offset?: number; children: ReactNode }) {
  const host = useContext(HostBlocksContext);
  const rendered = useContext(RenderedBlocksContext);
  const position = rendered?.blocks.findIndex(block => block.offset === offset) ?? -1;
  if (!host || !rendered || position < 0) return <>{children}</>;
  const block = rendered.blocks[position];
  const name = formatVisibleIds(block.info || block.language);
  if (rendered.side === 'human') {
    return <details className="tb-chat-folded-block">
      <summary>{name}</summary>
      {children}
    </details>;
  }
  // A rendered body can be one segment of its message, so the index is the message's.
  const message = rendered.messageId === undefined ? undefined : host.messages.get(rendered.messageId);
  const earlier = rendered.blocks.slice(0, position).filter(other => sameBlock(other, block)).length;
  const index = message?.blocks.flatMap((other, at) => sameBlock(other, block) ? [at] : [])[earlier];
  const state = index === undefined ? undefined : host.states.get(hostBlockKey(rendered.messageId!, index));
  return <div className="tb-chat-block-card">
    <div className="tb-chat-block-card-row">
      <span className="tb-chat-block-card-name">{name}</span>
      {/* No button until the message is finished: there is nothing to hand over yet. */}
      {index !== undefined && <button type="button" aria-label={`${state?.state === 'shown' ? 'Hide' : 'Show'} ${name}`}
        onClick={() => host.toggle(rendered.messageId!, index)}>{state?.state === 'shown' ? 'Hide' : 'Show'}</button>}
    </div>
    {state?.error && <p className="tb-chat-block-card-error" role="alert">{formatVisibleIds(state.error)}</p>}
    <details><summary>Code</summary>{children}</details>
  </div>;
}
