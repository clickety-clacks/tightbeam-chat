/**
 * Replies: which conversations have an unread reply, and which are waiting for one after
 * a prompt sent from this browser. Plain data, so it survives reloads in localStorage.
 */
export interface RepliesMessage {
  readonly seq: number;
  readonly sessionKey: string;
  readonly role: string;
  readonly clientMessageId?: string | null;
  readonly turnIncludesHuman?: boolean;
  /** When the message was recorded, in epoch milliseconds, when known. */
  readonly at?: number;
}

export interface RepliesMarker {
  readonly userId: string;
  readonly scopeKey: string;
  readonly marker: number | null;
  readonly updatedAt: number;
}

interface PendingPrompt {
  readonly sessionKey: string;
  readonly promptSeq?: number;
  readonly assistantAtAcceptance?: number;
  readonly acceptedAt: number;
}

export interface RepliesState {
  readonly version: 1;
  /** Newest assistant reply in a turn that included a person, by conversation. */
  readonly latestReply: Record<string, number>;
  readonly latestReplyAt: Record<string, number>;
  readonly latestAssistant: Record<string, number>;
  /** The reader's read marker as Tightbeam records it, shared by every device. */
  readonly serverMarker: Record<string, { readonly marker: number | null; readonly updatedAt: number }>;
  /** How far this browser has seen, ahead of the shared marker. */
  readonly localMarker: Record<string, number>;
  readonly pending: Record<string, PendingPrompt>;
  /** Where each of this browser's prompts landed, by conversation, so a late acceptance is matched. */
  readonly promptSeq: Record<string, Record<string, number>>;
  readonly completed: Record<string, readonly string[]>;
  /** Prompts this browser submitted, by correlation, so the feed's copy of one counts as accepted. */
  readonly submitted: Record<string, string>;
  /** Each conversation's newest message number when last caught up; null before the first look. */
  readonly watermarks: Record<string, number> | null;
}

export const emptyReplies = (): RepliesState => ({ version: 1, latestReply: {}, latestReplyAt: {}, latestAssistant: {},
  serverMarker: {}, localMarker: {}, pending: {}, promptSeq: {}, completed: {}, submitted: {}, watermarks: null });

const RETAINED_PROMPTS = 128;
const READ_POSITION = ':session-read-position';

function withRetained(list: readonly string[], value: string): string[] {
  const next = list.includes(value) ? [...list] : [...list, value];
  return next.slice(Math.max(0, next.length - RETAINED_PROMPTS));
}

function removePending(state: RepliesState, cid: string): RepliesState {
  const prompt = state.pending[cid];
  if (!prompt) return state;
  const pending = { ...state.pending };
  delete pending[cid];
  return { ...state, pending, completed: { ...state.completed,
    [prompt.sessionKey]: withRetained(state.completed[prompt.sessionKey] ?? [], cid) } };
}

const markerOf = (state: RepliesState, key: string) =>
  Math.max(state.serverMarker[key]?.marker ?? -Infinity, state.localMarker[key] ?? -Infinity);

/** Applies one message from the change feed or a history read. */
export function applyMessage(state: RepliesState, message: RepliesMessage, shownSessionKey: string | undefined): RepliesState {
  const key = message.sessionKey;
  let next = state;
  if (message.role === 'user' && message.clientMessageId) {
    const cid = message.clientMessageId;
    const known = next.promptSeq[key]?.[cid];
    const seq = Math.min(known ?? message.seq, message.seq);
    if (known !== seq) {
      const entries = Object.entries({ ...next.promptSeq[key], [cid]: seq });
      next = { ...next, promptSeq: { ...next.promptSeq,
        [key]: Object.fromEntries(entries.slice(Math.max(0, entries.length - RETAINED_PROMPTS))) } };
    }
    const prompt = next.pending[cid];
    if (prompt?.sessionKey === key && prompt.promptSeq === undefined) {
      next = { ...next, pending: { ...next.pending, [cid]: { ...prompt, promptSeq: seq } } };
    }
    if (next.submitted[cid] === key) next = acceptPrompt(next, key, cid);
    if ((next.latestAssistant[key] ?? -Infinity) > seq) next = removePending(next, cid);
  }
  if (message.role !== 'assistant') return next;
  if ((next.latestAssistant[key] ?? -Infinity) < message.seq) {
    next = { ...next, latestAssistant: { ...next.latestAssistant, [key]: message.seq } };
  }
  for (const [cid, prompt] of Object.entries(next.pending)) {
    if (prompt.sessionKey !== key) continue;
    const after = prompt.promptSeq ?? prompt.assistantAtAcceptance;
    if (after !== undefined && message.seq > after) next = removePending(next, cid);
  }
  if (!message.turnIncludesHuman) return next;
  if ((next.latestReply[key] ?? -Infinity) < message.seq) {
    next = { ...next, latestReply: { ...next.latestReply, [key]: message.seq },
      latestReplyAt: { ...next.latestReplyAt, [key]: message.at ?? Date.now() } };
  }
  if (key === shownSessionKey && (next.localMarker[key] ?? -Infinity) < message.seq) {
    next = { ...next, localMarker: { ...next.localMarker, [key]: message.seq } };
  }
  return next;
}

/** Applies the reader's read marker; another device reading a conversation clears it here too. */
export function applyMarker(state: RepliesState, marker: RepliesMarker, userId: string): RepliesState {
  if (marker.userId !== userId || !marker.scopeKey.endsWith(READ_POSITION)) return state;
  const key = marker.scopeKey.slice(0, -READ_POSITION.length);
  const current = state.serverMarker[key];
  if (current && (current.updatedAt > marker.updatedAt ||
    (current.updatedAt === marker.updatedAt && current.marker === marker.marker))) return state;
  return { ...state, serverMarker: { ...state.serverMarker, [key]: { marker: marker.marker, updatedAt: marker.updatedAt } } };
}

/** Opening or dismissing a conversation marks its newest reply seen on this browser. */
export function markSeen(state: RepliesState, key: string): RepliesState {
  const reply = state.latestReply[key];
  if (reply === undefined || (state.localMarker[key] ?? -Infinity) >= reply) return state;
  return { ...state, localMarker: { ...state.localMarker, [key]: reply } };
}

/** A prompt sent from this browser was accepted: its conversation waits for a reply. */
export function acceptPrompt(state: RepliesState, key: string, cid: string): RepliesState {
  if (state.pending[cid] || state.completed[key]?.includes(cid)) return state;
  const promptSeq = state.promptSeq[key]?.[cid];
  const latest = state.latestAssistant[key];
  if (promptSeq !== undefined && latest !== undefined && latest > promptSeq) return state;
  return { ...state, pending: { ...state.pending, [cid]: { sessionKey: key, acceptedAt: Date.now(),
    ...(promptSeq !== undefined ? { promptSeq } : {}),
    ...(latest !== undefined ? { assistantAtAcceptance: latest } : {}) } } };
}

/** A prompt this browser started sending; it waits once Tightbeam records or accepts it. */
export function notePrompt(state: RepliesState, key: string, cid: string): RepliesState {
  if (state.submitted[cid] === key) return state;
  const entries = Object.entries({ ...state.submitted, [cid]: key });
  return { ...state, submitted: Object.fromEntries(entries.slice(Math.max(0, entries.length - RETAINED_PROMPTS))) };
}

export function failPrompt(state: RepliesState, cid: string): RepliesState {
  if (!state.pending[cid]) return state;
  const pending = { ...state.pending };
  delete pending[cid];
  return { ...state, pending };
}

/** Dismissing stops waiting too: the reader no longer wants this row. */
export function dismiss(state: RepliesState, key: string): RepliesState {
  let next = markSeen(state, key);
  for (const [cid, prompt] of Object.entries(next.pending)) if (prompt.sessionKey === key) next = removePending(next, cid);
  return next;
}

export const isWaiting = (state: RepliesState, key: string) =>
  Object.values(state.pending).some(prompt => prompt.sessionKey === key);

export const hasUnread = (state: RepliesState, key: string) => {
  const reply = state.latestReply[key];
  return reply !== undefined && reply > markerOf(state, key);
};


/** Conversations in Replies, newest first: an unread reply or a prompt still waiting. */
export function repliesOrder(state: RepliesState, keys: Iterable<string>): string[] {
  const time = (key: string) => Math.max(hasUnread(state, key) ? state.latestReplyAt[key] ?? 0 : 0,
    ...Object.values(state.pending).filter(prompt => prompt.sessionKey === key).map(prompt => prompt.acceptedAt));
  return [...new Set(keys)].filter(key => isWaiting(state, key) || hasUnread(state, key))
    .sort((left, right) => time(right) - time(left) || (left < right ? -1 : 1));
}

export function repliesFrom(value: unknown): RepliesState | undefined {
  if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1) return undefined;
  const empty = emptyReplies();
  const record = value as Record<string, unknown>;
  const object = (name: keyof RepliesState) => record[name] && typeof record[name] === 'object' ? record[name] : empty[name];
  return { ...empty, latestReply: object('latestReply'), latestReplyAt: object('latestReplyAt'),
    latestAssistant: object('latestAssistant'), serverMarker: object('serverMarker'), localMarker: object('localMarker'),
    pending: object('pending'), promptSeq: object('promptSeq'), completed: object('completed'), submitted: object('submitted'),
    watermarks: record.watermarks && typeof record.watermarks === 'object' ? record.watermarks as Record<string, number> : null,
  } as RepliesState;
}

export function messageFrom(value: unknown): RepliesMessage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (!Number.isSafeInteger(row.seq) || typeof row.sessionKey !== 'string' || typeof row.role !== 'string') return undefined;
  return { seq: row.seq as number, sessionKey: row.sessionKey, role: row.role,
    clientMessageId: typeof row.clientMessageId === 'string' ? row.clientMessageId : null,
    turnIncludesHuman: row.turnIncludesHuman === true,
    ...(typeof row.at === 'number' ? { at: row.at } : {}) };
}

export function markerFrom(value: unknown): RepliesMarker | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.userId !== 'string' || typeof row.scopeKey !== 'string' || typeof row.updatedAt !== 'number') return undefined;
  const marker = typeof row.marker === 'number' ? row.marker
    : typeof row.marker === 'string' && /^\d+$/.test(row.marker) ? Number(row.marker) : null;
  return { userId: row.userId, scopeKey: row.scopeKey, marker, updatedAt: row.updatedAt };
}

/** A message seen live moves its conversation's high-water mark, so the next catch-up skips it. */
export function advanceWatermark(state: RepliesState, key: string, seq: number): RepliesState {
  if (!state.watermarks || (state.watermarks[key] ?? -Infinity) >= seq) return state;
  return { ...state, watermarks: { ...state.watermarks, [key]: seq } };
}

/**
 * Settles this browser's waiting prompts from a conversation's newest message number alone: anything
 * after a recorded prompt is the agent answering it. Returns undefined when a prompt's place is unknown,
 * so only then do its messages need reading.
 */
export function settleBySequence(state: RepliesState, key: string, latest: number, at: number): RepliesState | undefined {
  const prompts = Object.entries(state.pending).filter(([, prompt]) => prompt.sessionKey === key);
  if (prompts.some(([cid, prompt]) => (prompt.promptSeq ?? state.promptSeq[key]?.[cid]) === undefined)) return undefined;
  let next = state;
  for (const [cid, prompt] of prompts) {
    const promptSeq = prompt.promptSeq ?? state.promptSeq[key]![cid];
    if (latest <= promptSeq) continue;
    next = removePending(next, cid);
    if ((next.latestReply[key] ?? -Infinity) < latest) {
      next = { ...next, latestReply: { ...next.latestReply, [key]: latest }, latestReplyAt: { ...next.latestReplyAt, [key]: at },
        latestAssistant: { ...next.latestAssistant, [key]: Math.max(next.latestAssistant[key] ?? -Infinity, latest) } };
    }
  }
  return next;
}

/** Drops what is kept for conversations no longer in the agent list. */
export function pruneReplies(state: RepliesState, listed: ReadonlySet<string>): RepliesState {
  const keep = <T>(record: Record<string, T>) => {
    const entries = Object.entries(record);
    const kept = entries.filter(([key]) => listed.has(key));
    return kept.length === entries.length ? record : Object.fromEntries(kept);
  };
  const pending = Object.entries(state.pending).filter(([, prompt]) => listed.has(prompt.sessionKey));
  const submitted = Object.entries(state.submitted).filter(([, key]) => listed.has(key));
  const next: RepliesState = { ...state, latestReply: keep(state.latestReply), latestReplyAt: keep(state.latestReplyAt),
    latestAssistant: keep(state.latestAssistant), serverMarker: keep(state.serverMarker), localMarker: keep(state.localMarker),
    promptSeq: keep(state.promptSeq), completed: keep(state.completed),
    pending: pending.length === Object.keys(state.pending).length ? state.pending : Object.fromEntries(pending),
    submitted: submitted.length === Object.keys(state.submitted).length ? state.submitted : Object.fromEntries(submitted),
    watermarks: state.watermarks && keep(state.watermarks) };
  return Object.keys(next).every(name => next[name as keyof RepliesState] === state[name as keyof RepliesState]) ? state : next;
}
