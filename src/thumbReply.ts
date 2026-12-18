/**
 * A thumb on an assistant message is an ordinary prompt from the reader. Its text names the
 * message by its ID and quotes the whole of it, so the agent can tell exactly what is being
 * answered whatever its harness still remembers. Chat reads the same text back from history to
 * draw the short reply and to light the thumb, so nothing else has to be stored.
 */
export type Thumb = 'yep' | 'nope';

export interface ThumbReply {
  readonly thumb: Thumb;
  /** The earlier answer this one replaces. */
  readonly changedFrom?: Thumb;
  readonly messageId: string;
  /** The text of the bubble that was answered. One message can show as several bubbles. */
  readonly quote: string;
}

const answers = { yep: { emoji: '👍', label: 'Yep' }, nope: { emoji: '👎', label: 'Nope' } } as const;

export function thumbLabel(thumb: Thumb): string {
  return answers[thumb].label;
}

/** The text as it is quoted, so a bubble and a reply about it compare equal. */
export function thumbQuote(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

function sentAt(value: string | undefined): string {
  const date = value ? new Date(value) : undefined;
  if (!date || !Number.isFinite(date.getTime())) return '';
  return `, sent ${new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(date).replace(/\s/g, ' ')}`;
}

/** The prompt the agent reads. */
export function formatThumbReply(reply: ThumbReply, messageTime?: string): string {
  const { emoji, label } = answers[reply.thumb];
  const changed = reply.changedFrom ? ` (changed from ${thumbLabel(reply.changedFrom)})` : '';
  const quote = thumbQuote(reply.quote).split('\n').map(line => line ? `> ${line}` : '>').join('\n');
  return `${emoji} ${label}${changed} — my answer to your whole message below\n` +
    `(message ${reply.messageId}${sentAt(messageTime)}):\n\n${quote}`;
}

const header = /^(?:👍 (Yep)|👎 (Nope))(?: \(changed from (Yep|Nope)\))? — my answer to your whole message below\n\(message (\S+?)(?:, sent [^\n]*)?\):\n\n/u;

/** Reads a prompt written by `formatThumbReply`; any other text is not a thumb. */
export function parseThumbReply(content: string): ThumbReply | undefined {
  const text = thumbQuote(content);
  const match = header.exec(text);
  if (!match) return undefined;
  const lines = text.slice(match[0].length).split('\n');
  if (!lines.every(line => line.startsWith('>'))) return undefined;
  return Object.freeze({
    thumb: match[1] ? 'yep' : 'nope',
    ...(match[3] ? { changedFrom: match[3] === 'Yep' ? 'yep' as const : 'nope' as const } : {}),
    messageId: match[4],
    quote: lines.map(line => line.replace(/^> ?/, '')).join('\n'),
  });
}

/** The quote's first line of words, without its markdown marks, for one-line display. */
export function thumbQuoteLine(quote: string): string {
  for (const line of quote.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) continue;
    const text = line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+|\|\s*)+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|~~|`/g, '').trim();
    if (/[\p{L}\p{N}]/u.test(text)) return text;
  }
  return quote.split('\n')[0] ?? '';
}

/** A thumb in plain words, where a prompt is shown as text. */
export function thumbReplyText(reply: ThumbReply): string {
  const changed = reply.changedFrom ? ` (changed from ${thumbLabel(reply.changedFrom)})` : '';
  return `${answers[reply.thumb].emoji} ${thumbLabel(reply.thumb)}${changed}: ${thumbQuoteLine(reply.quote)}`;
}
