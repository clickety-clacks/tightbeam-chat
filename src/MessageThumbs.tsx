import { formatVisibleIds } from './activityPresentation';
import { thumbLabel, thumbQuoteLine, type Thumb, type ThumbReply } from './thumbReply';

export function ThumbIcon({ thumb }: { readonly thumb: Thumb }) {
  return <svg className={`tb-chat-thumb-icon tb-chat-thumb-icon-${thumb}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    <path d="M7 10v12" />
  </svg>;
}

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
