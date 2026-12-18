import { useLayoutEffect, type RefObject } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { thumbLabel, thumbQuoteLine, type Thumb, type ThumbReply } from './thumbReply';

export function ThumbIcon({ thumb }: { readonly thumb: Thumb }) {
  return <svg className={`tb-chat-thumb-icon tb-chat-thumb-icon-${thumb}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    <path d="M7 10v12" />
  </svg>;
}

/** Yep and Nope for one agent message. The lit one is the reader's current answer. */
export function MessageThumbs({ thumb, disabled, onThumb }: {
  readonly thumb?: Thumb;
  readonly disabled: boolean;
  readonly onThumb: (thumb: Thumb) => void;
}) {
  return <div className="tb-chat-thumbs">
    {(['yep', 'nope'] as const).map(answer => <button key={answer} type="button"
      className={`tb-chat-thumb tb-chat-thumb-${answer}`} aria-pressed={thumb === answer}
      aria-label={`${thumbLabel(answer)} to this message`} title={thumbLabel(answer)}
      disabled={disabled} onClick={() => onThumb(answer)}><ThumbIcon thumb={answer} /></button>)}
  </div>;
}

/**
 * Where the thumbs go: beside the bubble when the transcript is wide enough that its widest bubble leaves
 * them room, otherwise on the time line. Measured from the transcript, not the window, because a host can
 * put a narrow Chat in a wide page.
 */
export function useThumbPlacement(chat: RefObject<HTMLElement | null>, enabled: boolean): void {
  useLayoutEffect(() => {
    const box = chat.current;
    const content = box?.querySelector<HTMLElement>('.tb-chat-message-content');
    if (!enabled || !box || !content) return;
    const place = () => {
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      box.toggleAttribute('data-thumbs-beside', content.clientWidth >= BESIDE_MIN_REM * rem);
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    observer?.observe(content);
    return () => { observer?.disconnect(); box.removeAttribute('data-thumbs-beside'); };
  }, [enabled, chat]);
}

/** Bubbles take up to 86% of the transcript. From this width the rest fits both thumbs and their gap. */
const BESIDE_MIN_REM = 40;

/** The reader's thumb in the conversation: the answer, and one line of the message it answers. */
export function ThumbReplyBody({ reply }: { readonly reply: ThumbReply }) {
  return <div className="tb-chat-thumb-reply">
    <div className={`tb-chat-thumb-answer tb-chat-thumb-${reply.thumb}`}>
      <ThumbIcon thumb={reply.thumb} />
      <strong>{thumbLabel(reply.thumb)}</strong>
      {reply.changedFrom && <span className="tb-chat-thumb-changed">changed from {thumbLabel(reply.changedFrom)}</span>}
    </div>
    <div className="tb-chat-thumb-quote">{formatVisibleIds(thumbQuoteLine(reply.quote))}</div>
  </div>;
}
