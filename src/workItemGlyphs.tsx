import type { ReactNode } from 'react';
import type { ChainEventKind, ChainGraph } from './workItemGraph';

export const viewIcons = {
  close: <path d="m6 6 12 12M18 6 6 18" />,
  chevron: <path d="m6 9 6 6 6-6" />,
  record: <path d="M6 3h9l4 4v14H5V3h1zm8 0v5h5M9 12h6M9 16h5" />,
  now: <path d="M8.5 5.5v13l10.5-6.5z" />,
  done: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  failed: <path d="M6 6l12 12M18 6 6 18" />,
  chat: <path d="M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-9l-6 4v-4H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8 9h8m-8 4h5" />,
  right: <path d="m14 5 7 7-7 7M3 12h18" />,
  target: <><circle cx="12" cy="12" r="7" /><path d="M12 2v4m0 12v4M2 12h4m12 0h4" /><circle cx="12" cy="12" r="1.5" /></>,
  copy: <path d="M9 9h11v11H9zM5 15H4V4h11v1" />,
} as const;

export const ViewIcon = ({ name }: { readonly name: keyof typeof viewIcons }) =>
  <svg className="tb-chat-wi-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{viewIcons[name]}</svg>;

export type GlyphInk = 'teak' | 'purple' | 'blue' | 'ok' | 'caution';
export interface Glyph { readonly ink: GlyphInk; readonly shape: ReactNode }

const line = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

/** The small signatures that tell one agent from another in the plan, the drawing and the readout. */
const AGENT_GLYPHS: readonly Glyph[] = [
  { ink: 'teak', shape: <><circle cx="12" cy="12" r="6.2" fill="none" stroke="currentColor" strokeWidth="2.2" />
    <ellipse cx="12" cy="12" rx="11.5" ry="3.8" transform="rotate(-34 12 12)" stroke="currentColor" strokeWidth="1.5" fill="none" />
    <circle cx="20" cy="5.1" r="2.4" /></> },
  { ink: 'purple', shape: <path d="M1 19 7.8 5h4.3L5.3 19zm6.6 0 6.8-14h4.3l-6.8 14zm6.6 0 5.1-10.5 2.3 4.5-3 6z" /> },
  { ink: 'blue', shape: <path d="M1 4.5 14.5 9 11 14.2 6.5 12zm6 15.7 9-14 6.8 1.4-4.1 2.3-2.5 6.4z" /> },
  { ink: 'ok', shape: <path d="M11.1 21C4.6 21 2 17.8 2 11.3c6.1 0 9.1 3 9.1 9.7zm1.8 0c0-6.7 3-9.7 9.1-9.7 0 6.5-2.6 9.7-9.1 9.7zM12 14c-5.1-4.9-3.3-8.5 0-12 3.3 3.5 5.1 7.1 0 12Z" /> },
  { ink: 'caution', shape: <path d="M3 10v5m4.5-9v12M12 3v18m4.5-14v10m4.5-7v4" {...line} strokeWidth="2.9" /> },
  { ink: 'teak', shape: <path d="M3 21A18 18 0 0 1 21 3M9 21A12 12 0 0 1 21 9M15.5 21a5.5 5.5 0 0 1 5.5-5.5" {...line} strokeWidth="2.6" /> },
  { ink: 'purple', shape: <path d="M12 2.5v19M3.8 7.25l16.4 9.5M3.8 16.75l16.4-9.5" {...line} strokeWidth="2.7" /> },
  { ink: 'blue', shape: <path d="M2 20.5h6.5V15H15V9.5h7V4" {...line} strokeWidth="2.8" /> },
  { ink: 'ok', shape: <g fill="none" stroke="currentColor" strokeWidth="2.4"><circle cx="8.6" cy="12" r="6" /><circle cx="15.4" cy="12" r="6" /></g> },
  { ink: 'caution', shape: <path d="M1.5 18.5 8 6l4.5 8 3-4.5 7 9z" /> },
];

const EVENT_GLYPHS: Readonly<Record<ChainEventKind, Glyph>> = {
  timer: { ink: 'purple', shape: <g {...line} strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></g> },
  notice: { ink: 'purple', shape: <path d="m12 2 9 5v10l-9 5-9-5V7l9-5zm0 10L3 7m9 5 9-5m-9 5v10" {...line} strokeWidth="1.8" /> },
  item: { ink: 'purple', shape: <path d="m12 3.5-9 5 9 5 9-5-9-5ZM3 13.5l9 5 9-5" {...line} strokeWidth="2" /> },
  answer: { ink: 'purple', shape: <path d="M20.5 11.5a8.5 8.5 0 0 1-12.4 7.5L3.5 20.5l1.5-4.6a8.5 8.5 0 1 1 15.5-4.4z" {...line} strokeWidth="2" /> },
  you: { ink: 'caution', shape: <g fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="7.5" r="4" /><path d="M4 21a8 7 0 0 1 16 0" /></g> },
};

function hash(text: string): number {
  let value = 0;
  for (let at = 0; at < text.length; at += 1) value = (value * 31 + text.charCodeAt(at)) >>> 0;
  return value;
}

export interface ChainGlyphs {
  /** By symbol. */
  readonly byNode: ReadonlyMap<string, Glyph>;
  /** By agent, for those named outside the drawing too. */
  readonly bySession: ReadonlyMap<string, Glyph>;
}

/**
 * One signature per agent: the one its session key picks, or the next one free when another
 * agent of this item already has it. The chain's agents come first, then any others a plan
 * step names.
 */
export function chainGlyphs(graph: ChainGraph, others: readonly string[] = []): ChainGlyphs {
  const bySession = new Map<string, Glyph>();
  const used = new Set<number>();
  const byNode = new Map<string, Glyph>();
  const sign = (key: string): Glyph => {
    let glyph = bySession.get(key);
    if (!glyph) {
      let at = hash(key) % AGENT_GLYPHS.length;
      for (let tries = 0; used.has(at) && tries < AGENT_GLYPHS.length; tries += 1) at = (at + 1) % AGENT_GLYPHS.length;
      used.add(at);
      glyph = AGENT_GLYPHS[at];
      bySession.set(key, glyph);
    }
    return glyph;
  };
  for (const id of graph.order) {
    const node = graph.nodes.get(id)!;
    byNode.set(id, node.kind === 'event' ? EVENT_GLYPHS[node.event!] : sign(node.sessionKey ?? id));
  }
  others.forEach(sign);
  return { byNode, bySession };
}

export const GlyphMark = ({ glyph }: { readonly glyph: Glyph }) =>
  <svg className="tb-chat-wi-glyph" viewBox="0 0 24 24" data-ink={glyph.ink} fill="currentColor" aria-hidden="true" focusable="false">{glyph.shape}</svg>;
