import { indexValues } from '../src/recordIndex';
import { describe, expect, it, vi } from 'vitest';
import { createTightbeamAdapter } from '../src/runtime';
import { decodeTurnEvent } from '../src/public019';
import { AuthorizationError, AttachmentUploadError, UnsupportedTargetError } from '../src/types';
import { ToolHistoryUnavailableError } from '../src/toolHistory';
import { projectTurnEvents } from '../src/turnEvents';
import type {
  RuntimeState, ToolCallRecord, ToolCallRange, CanonicalMessage, CanonicalTransition, CanonicalTurn, ChangeCallbacks, ChatTransport,
  AttachmentAssessmentResult,
  ConversationPage, ConversationRecord, HostIdentity, HumanSendResult,
  HistoryRailDenial, HumanSubmission, SessionRecord, TargetObservation, TargetProfile, TurnEventRecord,
} from '../src/types';

const sessionKey = 's1';
const capabilities = {
  newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
  orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
  humanSendDedupe: true, authoritativeTurnProvenance: true,
} as const;
const profile: TargetProfile = { identity: 'fixture:controlled', label: 'TEST FIXTURE', capabilities };

function message(seq: number, extra: Partial<CanonicalMessage> = {}): CanonicalMessage {
  return { kind: 'message', id: `m${seq}`, sessionKey, seq, rowVersion: 1,
    role: 'assistant', content: `message ${seq}`, raw: { fixture: true }, ...extra };
}
function switchAt(seq: number, transition: 'model' | 'harness'): CanonicalTransition {
  return { kind: 'transition', id: `t${seq}`, sessionKey, seq, rowVersion: 1,
    transition, from: 'A', to: 'B', raw: { stored: true } };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * The first load reads the transcript's tail alongside the session, so in these in-memory
 * tests it settles before the feed is ready and the runtime catches up from its cursor once
 * the feed opens. Let that finish (fake timers) before a scenario that starts from a
 * connected feed.
 */
async function settleInitialFeed(runtime: { getSnapshot(): RuntimeState }) {
  for (let step = 0; step < 100 && runtime.getSnapshot().liveConnectionState !== 'connected'; step++) {
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
}

class ControlledTransport implements ChatTransport {
  rows: ConversationRecord[] = [message(1), message(2), switchAt(3, 'harness'),
    message(4), message(5), switchAt(6, 'model'), message(7), message(8)];
  identity: HostIdentity = { principalKey: 'person', deviceId: 'device' };
  observation: TargetObservation = profile;
  callbacks?: ChangeCallbacks;
  readTailCalls = 0;
  tailFailures: Error[] = [];
  readOlderCalls = 0;
  olderFailures: Error[] = [];
  readAfterCalls: string[] = [];
  readMessageCalls: string[] = [];
  readSessionCalls = 0;
  readRoleSessionKey?: ChatTransport['readRoleSessionKey'];
  closed = 0;
  coverage = true;
  readReadMarker?: ChatTransport['readReadMarker'];
  writeReadMarker?: ChatTransport['writeReadMarker'];
  readMarkerOperatorPrincipalKey?: string;
  tailPage?: ConversationPage;
  railDenials?: readonly HistoryRailDenial[];
  afterHook?: (cursor: string) => ConversationPage | Promise<ConversationPage>;
  messageDetails = new Map<string, ConversationRecord>();
  resetBoundary = 0;
  openingFailures: Error[] = [];
  readyGate?: ReturnType<typeof deferred<void>>;
  tailHook?: () => void;
  readSessionHook?: (call: number) => Promise<void> | void;
  nextSend?: (submission: HumanSubmission) => Promise<HumanSendResult>;
  submissions: HumanSubmission[] = [];
  sendSignals: AbortSignal[] = [];

  currentIdentity = () => this.identity;
  inspectTarget = async () => this.observation;
  openChanges = async (_key: string, callbacks: ChangeCallbacks) => {
    this.callbacks = callbacks;
    const failure = this.openingFailures.shift();
    if (failure) {
      if (this.callbacks === callbacks) this.callbacks = undefined;
      throw failure;
    }
    if (this.readyGate) await this.readyGate.promise;
    return { close: () => { this.closed++; if (this.callbacks === callbacks) this.callbacks = undefined; } };
  };
  readSession = async (key = sessionKey, _signal?: AbortSignal): Promise<SessionRecord> => {
    this.readSessionCalls++;
    await this.readSessionHook?.(this.readSessionCalls);
    return { sessionKey: key, rowVersion: this.readSessionCalls, displayName: 'Fixture agent',
      clearedThroughSeq: this.resetBoundary, raw: { clearedThroughSeq: this.resetBoundary }, activity: 'idle' };
  };
  private page(rows: ConversationRecord[]): ConversationPage {
    const firstSeq = rows[0]?.seq;
    return { records: rows, oldestCursor: rows.length ? rows[0].id : null,
      newestCursor: rows.length ? `after:${rows.at(-1)!.seq}` : null, hasNewer: false,
      hasOlder: rows.length ? this.rows.some((row) => row.seq < firstSeq!) : false,
      ...(this.railDenials === undefined ? {} : { railDenials: this.railDenials }),
      coverage: 'controlled-fixture' };
  }
  readTail = async (): Promise<ConversationPage> => {
    this.readTailCalls++;
    const failure = this.tailFailures.shift();
    if (failure) throw failure;
    const page = this.tailPage ?? this.page(this.rows.slice(-3));
    this.tailHook?.();
    return page;
  };
  readAfter: ChatTransport['readAfter'] = async (_key: string, cursor: string): Promise<ConversationPage> => {
    this.readAfterCalls.push(cursor);
    if (this.afterHook) return this.afterHook(cursor);
    const afterSeq = Number(cursor.slice('after:'.length));
    const newer = this.rows.filter((row) => row.seq > afterSeq);
    const rows = newer.slice(0, 3);
    return { ...this.page(rows), hasNewer: newer.length > rows.length };
  };
  readOlder = async (_key: string, before: string): Promise<ConversationPage> => {
    this.readOlderCalls++;
    const failure = this.olderFailures.shift();
    if (failure) throw failure;
    const index = this.rows.findIndex((row) => row.id === before);
    if (index < 0) throw new Error('cursor missing');
    return this.page(this.rows.slice(Math.max(0, index - 3), index));
  };
  readMessage: ChatTransport['readMessage'] = async (_key: string, id: string): Promise<ConversationRecord> => {
    this.readMessageCalls.push(id);
    const detail = this.messageDetails.get(id) ?? this.rows.find((row) => row.id === id);
    if (!detail) throw new Error('message detail not found');
    return detail;
  };
  proveCoverage = () => this.coverage;
  sendHuman = async (submission: HumanSubmission, signal: AbortSignal, onSubmitted?: () => void): Promise<HumanSendResult> => {
    this.submissions.push(submission);
    this.sendSignals.push(signal);
    onSubmitted?.();
    return this.nextSend ? this.nextSend(submission) : { outcome: 'accepted' };
  };
  emit(record: ConversationRecord) { this.callbacks?.onNotice({ operation: 'upsert', record }); }
  reset() {
    this.callbacks?.onNotice({ operation: 'session', session: {
      sessionKey, rowVersion: 2, displayName: 'Fixture agent', raw: { clearedThroughSeq: this.resetBoundary }, activity: 'reset',
    } });
  }
  doubt() { this.callbacks?.onDoubt('connection lost'); }
}

class TurnEventTransport extends ControlledTransport {
  turnEventCallbacks?: ChangeCallbacks;
  eventRows: readonly TurnEventRecord[] = [];
  eventReadHook?: (turnSeqs: readonly number[]) => Promise<readonly TurnEventRecord[]>;
  openTurnEventChanges: NonNullable<ChatTransport['openTurnEventChanges']> = async (_key, callbacks) => {
    this.turnEventCallbacks = callbacks;
    return { close: () => { if (this.turnEventCallbacks === callbacks) this.turnEventCallbacks = undefined; } };
  };
  readTurnEvents: NonNullable<ChatTransport['readTurnEvents']> = async (_key, turnSeqs) => {
    return this.eventReadHook ? this.eventReadHook(turnSeqs) : this.eventRows;
  };
  emitTurnEvent(event: TurnEventRecord) {
    this.turnEventCallbacks?.onNotice({ operation: 'turn-event', event });
  }
}

function turnEventCall(status: ToolCallRecord['status'], rowVersion: number): ToolCallRecord {
  return { id: 'call-1', seq: 1, sessionKey, turnSeq: 7, afterMessageSeq: 11,
    harnessToolCallId: 'invocation-1', title: 'Read source', kind: 'read', toolName: 'read_file',
    status, rawInput: { path: 'source.ts' }, rawOutput: status === 'completed' ? { text: 'done' } : null,
    content: null, truncated: [], startedAt: 100, endedAt: status === 'completed' ? 200 : null, rowVersion };
}

function turnEvent(id: string, turnEventSeq: number, kind: TurnEventRecord['kind'],
  messageId: string | null, call?: ToolCallRecord, text?: string): TurnEventRecord {
  return { id, sessionKey, turnSeq: 7, turnEventSeq, kind, messageId,
    toolCallId: call?.id ?? null, content: kind === 'assistant.segment' ? { type: 'text', text } : null,
    toolCall: call ?? null, rowVersion: 1 };
}

class RunningModelTransport extends ControlledTransport {
  readSession = async (key = sessionKey): Promise<SessionRecord> => {
    this.readSessionCalls++;
    await this.readSessionHook?.(this.readSessionCalls);
    return { sessionKey: key, rowVersion: 1, displayName: 'Fixture agent', harness: 'h',
      runningModel: { id: 'base', label: null, harness: 'h' }, raw: {}, activity: 'idle' };
  };
  sessionNotice(rowVersion: number, id: string | null) {
    this.callbacks?.onNotice({ operation: 'session', session: { sessionKey, rowVersion, displayName: 'Fixture agent',
      harness: 'h', runningModel: id ? { id, label: null, harness: 'h' } : null, raw: {} } });
  }
}

async function settle() { await vi.waitFor(() => {}, { timeout: 50 }); }

function withoutRandomUUID() {
  const original = globalThis.crypto;
  vi.stubGlobal('crypto', { getRandomValues: (array: Uint8Array) => original.getRandomValues(array) });
}
const correlationV4 = /^c_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('framework-independent runtime', () => {
  it('retries transient history failures with jittered exponential backoff capped at thirty seconds', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const transport = new ControlledTransport();
    transport.tailFailures = Array.from({ length: 10 }, () =>
      new Error('Tightbeam REST request failed with HTTP 500.'));
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      expect(transport.readTailCalls).toBe(1);

      for (const [index, delay] of [125, 250, 500, 1000, 2000, 4000, 8000, 15000].entries()) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(transport.readTailCalls).toBe(index + 2);
      }
      expect(transport.readTailCalls).toBe(9);
      await vi.advanceTimersByTimeAsync(14999);
      expect(transport.readTailCalls).toBe(9);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.readTailCalls).toBe(10);
      expect(runtime.getSnapshot().conversationError).toContain('HTTP 500');
    } finally {
      runtime.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['HTTP 400', 'non-advancing cursor'])(
    'does not poll history again after a permanent older-history error (%s)', async (failure) => {
      vi.useFakeTimers();
      const transport = new ControlledTransport();
      const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
      try {
        await runtime.rebuild();
        await runtime.loadOlder();
        const readTailCalls = transport.readTailCalls;
        const readOlderCalls = transport.readOlderCalls;
        const readOlder = transport.readOlder;
        transport.readAfter = undefined;

        if (failure === 'HTTP 400') {
          transport.olderFailures.push(new Error('Tightbeam REST request failed with HTTP 400.'));
        } else {
          transport.readOlder = async (key, before) => ({
            ...(await readOlder.call(transport, key, before)),
            oldestCursor: before,
            hasOlder: true,
          });
        }

        await runtime.rebuild();
        expect(runtime.getSnapshot().historyError).toContain(
          failure === 'HTTP 400' ? 'HTTP 400' : 'Older cursor did not advance.',
        );
        expect(transport.readOlderCalls).toBe(readOlderCalls + 1);
        const tailCallsAfterFailure = transport.readTailCalls;

        await vi.advanceTimersByTimeAsync(60_000);

        expect(transport.readTailCalls).toBe(tailCallsAfterFailure);
        expect(transport.readOlderCalls).toBe(readOlderCalls + 1);
        expect(transport.readTailCalls).toBe(readTailCalls + 1);
        expect(tailCallsAfterFailure).toBe(readTailCalls + 1);
      } finally {
        runtime.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('snapshots submitter attribution with a prompt and retains it across a retry', async () => {
    const transport = new ControlledTransport();
    const captured = { identity: 'person@example.test', displayName: 'Riley' } as const;
    transport.identity = { ...transport.identity, submitter: captured };
    let attempts = 0;
    transport.nextSend = async () => ++attempts === 1
      ? { outcome: 'refused', reason: 'temporary refusal' }
      : { outcome: 'accepted' };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));

    const id = runtime.send('Attributed prompt')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('failed'));
    transport.identity = { ...transport.identity, submitter: { identity: 'changed@example.test', displayName: 'Changed' } };
    await runtime.retrySend(id);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));

    expect(transport.submissions.map(submission => submission.submitter)).toEqual([captured, captured]);
    runtime.dispose();
  });

  it('unions live turn events with the history read and reloads the same ordinal sequence', async () => {
    const transport = new TurnEventTransport();
    const prompt = message(10, { id: 'prompt-7', role: 'user', sender: 'user:person', turnSeq: 7 });
    const reply = message(11, { id: 'message-7', role: 'assistant', replyToMessageId: prompt.id, turnSeq: 7 });
    transport.rows = [prompt, reply];
    const started = turnEventCall('in_progress', 1);
    const completed = turnEventCall('completed', 2);
    const events = [
      turnEvent('segment-1', 1, 'assistant.segment', reply.id, undefined, 'Before'),
      turnEvent('tool-start', 2, 'tool.started', null, started),
      turnEvent('segment-3', 3, 'assistant.segment', reply.id, undefined, 'After'),
      turnEvent('tool-end', 4, 'tool.ended', null, completed),
    ];
    const snapshot = deferred<readonly TurnEventRecord[]>();
    let readCount = 0;
    transport.eventReadHook = () => {
      readCount++;
      return readCount === 1 ? snapshot.promise : Promise.resolve(events);
    };

    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(transport.turnEventCallbacks).toBeDefined());
    const liveCreatedAt = new Date(2_000).toISOString();
    transport.emitTurnEvent({ ...events[0], liveCreatedAt });
    transport.emitTurnEvent(events[3]);
    const [segment, ...history] = events.slice(0, 3);
    snapshot.resolve([decodeTurnEvent({
      ...segment, content: { ...segment.content, futureMetadata: { source: 'history' } },
    }, sessionKey), ...history]);
    await vi.waitFor(() => expect(runtime.getSnapshot().turnEvents).toHaveLength(4));

    const liveEntries = projectTurnEvents(runtime.getSnapshot().turnEvents!);
    expect(runtime.getSnapshot().turnEvents!.map(event => event.turnEventSeq)).toEqual([1, 2, 3, 4]);
    expect(liveEntries.map(entry => entry.kind)).toEqual(['assistant', 'tools', 'assistant']);
    expect(liveEntries[0]).toMatchObject({ liveCreatedAt });
    expect(liveEntries[1]).toMatchObject({ calls: [{ call: completed }] });

    await runtime.rebuild({ restart: true });
    await vi.waitFor(() => expect(readCount).toBe(2));
    const reloadEntries = projectTurnEvents(runtime.getSnapshot().turnEvents!);
    expect(runtime.getSnapshot().turnEvents!.map(event => event.turnEventSeq)).toEqual([1, 2, 3, 4]);
    expect(reloadEntries).toEqual(liveEntries);
    runtime.dispose();
  });

  it('records only the configured operator’s newest loaded message under the exact full session key when opened', async () => {
    const fullSessionKey = 'agent:sample assistant with space';
    const transport = new ControlledTransport();
    transport.identity = { principalKey: 'configured-operator', deviceId: 'fixture-device' };
    transport.readMarkerOperatorPrincipalKey = 'configured-operator';
    transport.rows = [message(18, { sessionKey: fullSessionKey }), message(21, { sessionKey: fullSessionKey }),
      { ...switchAt(25, 'model'), sessionKey: fullSessionKey }];
    transport.readSession = async (key = fullSessionKey) => ({ sessionKey: key, rowVersion: 1,
      displayName: 'Fixture agent', raw: {}, activity: 'idle' });
    transport.readTail = async (key = fullSessionKey) => ({ records: transport.rows,
      oldestCursor: 'm18', newestCursor: 'after:21', hasOlder: false, hasNewer: false, coverage: key });
    const read = vi.fn(async () => ({ supported: true as const, marker: null }));
    const write = vi.fn(async () => 'written' as const);
    transport.readReadMarker = read;
    transport.writeReadMarker = write;

    const runtime = createTightbeamAdapter(transport, profile).open(fullSessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await runtime.markReadPosition?.();

    const scopeKey = `${fullSessionKey}:session-read-position`;
    expect(read).toHaveBeenCalledWith(scopeKey, expect.any(AbortSignal));
    expect(write).toHaveBeenCalledWith({ userId: 'configured-operator', scopeKey, sequence: '21', expectedCurrent: null },
      expect.any(AbortSignal));
    runtime.dispose();
  });

  it('keeps the newest canonical message lookup current through paging, deletion, and reset', async () => {
    const transport = new ControlledTransport();
    transport.identity = { principalKey: 'configured-operator', deviceId: 'fixture-device' };
    transport.readMarkerOperatorPrincipalKey = 'configured-operator';
    transport.rows = [...Array.from({ length: 12 }, (_, index) => message(index + 1)), switchAt(13, 'model')];
    let storedMarker: string | null = null;
    const read = vi.fn(async () => ({ supported: true as const, marker: storedMarker }));
    const write = vi.fn(async (request: { sequence: string }) => {
      storedMarker = request.sequence;
      return 'written' as const;
    });
    transport.readReadMarker = read;
    transport.writeReadMarker = write;

    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    while (runtime.getSnapshot().hasOlder) await runtime.loadOlder();
    await runtime.markReadPosition?.();
    expect(write).toHaveBeenLastCalledWith({ userId: 'configured-operator', scopeKey: `${sessionKey}:session-read-position`,
      sequence: '12', expectedCurrent: null }, expect.any(AbortSignal));

    const newest = message(14);
    transport.emit(newest);
    await runtime.markReadPosition?.();
    expect(write).toHaveBeenLastCalledWith({ userId: 'configured-operator', scopeKey: `${sessionKey}:session-read-position`,
      sequence: '14', expectedCurrent: '12' }, expect.any(AbortSignal));

    transport.callbacks?.onNotice({ operation: 'delete', sessionKey, id: newest.id, rowVersion: 2 });
    const writesAfterNewest = write.mock.calls.length;
    await runtime.markReadPosition?.();
    expect(write).toHaveBeenCalledTimes(writesAfterNewest);

    transport.resetBoundary = 12;
    const afterReset = message(15);
    transport.emit(afterReset);
    const readsBeforeReset = read.mock.calls.length;
    const writesBeforeReset = write.mock.calls.length;
    transport.reset();
    expect(read).toHaveBeenCalledTimes(readsBeforeReset);
    expect(write).toHaveBeenCalledTimes(writesBeforeReset);
    await runtime.markReadPosition?.();
    expect(write).toHaveBeenLastCalledWith({ userId: 'configured-operator', scopeKey: `${sessionKey}:session-read-position`,
      sequence: '15', expectedCurrent: '14' }, expect.any(AbortSignal));

    transport.callbacks?.onNotice({ operation: 'delete', sessionKey, id: afterReset.id, rowVersion: 2 });
    const readsBeforeDeletedNewest = read.mock.calls.length;
    const writesBeforeDeletedNewest = write.mock.calls.length;
    await runtime.markReadPosition?.();
    expect(read).toHaveBeenCalledTimes(readsBeforeDeletedNewest + 1);
    expect(write).toHaveBeenCalledTimes(writesBeforeDeletedNewest);

    transport.emit(message(16));
    await runtime.markReadPosition?.();
    expect(write).toHaveBeenLastCalledWith({ userId: 'configured-operator', scopeKey: `${sessionKey}:session-read-position`,
      sequence: '16', expectedCurrent: '15' }, expect.any(AbortSignal));
    runtime.dispose();
  });

  it('records accepted sends and user-requested retries, while reply arrival alone stays passive', async () => {
    const fullSessionKey = 'agent:sample assistant with space';
    const transport = new ControlledTransport();
    transport.identity = { principalKey: 'configured-operator', deviceId: 'fixture-device' };
    transport.readMarkerOperatorPrincipalKey = 'configured-operator';
    transport.rows = [message(18, { sessionKey: fullSessionKey }), message(21, { sessionKey: fullSessionKey })];
    transport.readSession = async (key = fullSessionKey) => ({ sessionKey: key, rowVersion: 1,
      displayName: 'Fixture agent', raw: {}, activity: 'idle' });
    transport.readTail = async (key = fullSessionKey) => ({ records: transport.rows,
      oldestCursor: 'm18', newestCursor: `after:${transport.rows.at(-1)!.seq}`,
      hasOlder: false, hasNewer: false, coverage: key });
    let marker: string | number | null = null;
    const read = vi.fn(async () => ({ supported: true as const, marker }));
    const write = vi.fn(async (request: { sequence: string }) => {
      marker = request.sequence;
      return 'written' as const;
    });
    transport.readReadMarker = read;
    transport.writeReadMarker = write;
    const outcomes: HumanSendResult[] = [
      { outcome: 'refused', reason: 'The send was refused after Chat accepted it.' },
      { outcome: 'accepted' },
    ];
    transport.nextSend = async () => outcomes.shift()!;

    const runtime = createTightbeamAdapter(transport, profile).open(fullSessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    const clientMessageId = runtime.send('A message accepted by Chat');
    expect(clientMessageId).toBeTruthy();
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('failed'));
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(write).toHaveBeenLastCalledWith({ userId: 'configured-operator',
      scopeKey: `${fullSessionKey}:session-read-position`, sequence: '21', expectedCurrent: null },
    expect.any(AbortSignal));

    const reply = message(22, { sessionKey: fullSessionKey, role: 'assistant' });
    transport.rows.push(reply);
    transport.emit(reply);
    await vi.waitFor(() => expect(runtime.getSnapshot().records.some((record) => record.id === reply.id)).toBe(true));
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);

    await runtime.retrySend(clientMessageId!);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(write).toHaveBeenLastCalledWith({ userId: 'configured-operator',
      scopeKey: `${fullSessionKey}:session-read-position`, sequence: '22', expectedCurrent: '21' },
    expect.any(AbortSignal));
    runtime.dispose();
  });

  it('does not access read markers for a different authenticated principal', async () => {
    const transport = new ControlledTransport();
    transport.readMarkerOperatorPrincipalKey = 'configured-operator';
    const read = vi.fn(async () => ({ supported: true as const, marker: null }));
    const write = vi.fn(async () => 'written' as const);
    transport.readReadMarker = read;
    transport.writeReadMarker = write;

    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await runtime.markReadPosition?.();

    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('restores selected-session refused actions from history and deduplicates their live notice', async () => {
    const denial: HistoryRailDenial = { id: 'history-14', sessionKey, principal: `session:${sessionKey}`,
      origin: 'chat', verb: 'send', rule: 'owner-policy', payload: { verb: 'send', rule: 'owner-policy' },
      occurredAt: 10_000, afterMessageSeq: 2 };
    const transport = new ControlledTransport();
    transport.railDenials = [denial];
    const adapter = createTightbeamAdapter(transport, profile);
    const first = adapter.open(sessionKey);
    await vi.waitFor(() => expect(first.getSnapshot().status).toBe('ready'));
    expect(first.getSnapshot().historyRailDenials).toEqual([denial]);
    transport.callbacks?.onNotice({ operation: 'rail-denial', id: 'live-14', sessionKey,
      principal: `session:${sessionKey}`, origin: 'chat', verb: 'send', rule: 'owner-policy',
      payload: { rule: 'owner-policy', verb: 'send' }, occurredAt: 14_999 });
    expect(first.getSnapshot().liveRailDenials).toEqual([]);
    expect(first.getSnapshot().historyRailDenials).toEqual([denial]);
    first.dispose();

    const returned = adapter.open(sessionKey);
    await vi.waitFor(() => expect(returned.getSnapshot().status).toBe('ready'));
    expect(returned.getSnapshot().historyRailDenials).toEqual([denial]);
    returned.dispose();
  });

  it('retains deprecated live-activity snapshot fields as optional types without populating runtime state', async () => {
    const optionalLegacyFields: Pick<RuntimeState, 'liveActivityIds' | 'liveActivityEligibleIds'> = {};
    expect(optionalLegacyFields).toEqual({});

    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();

    const expectDeprecatedFieldsAbsent = () => {
      expect(runtime.getSnapshot()).not.toHaveProperty('liveActivityIds');
      expect(runtime.getSnapshot()).not.toHaveProperty('liveActivityEligibleIds');
    };
    expectDeprecatedFieldsAbsent();

    const unknownActivity = message(9, { sender: 'agent:helper', messageType: 'agent' });
    transport.emit(unknownActivity);
    expectDeprecatedFieldsAbsent();

    const runningTurn: CanonicalTurn = { seq: 81, sessionKey, status: 'running', messageId: 'm9',
      origin: 'user:person', triggerSource: 'human', raw: { rowVersion: 1 } };
    transport.callbacks?.onNotice({ operation: 'turn', turn: runningTurn });
    const runningActivity = message(11, { sender: 'session:worker', messageType: undefined });
    transport.emit(runningActivity);
    expectDeprecatedFieldsAbsent();

    await runtime.rebuild({ restart: true });
    expectDeprecatedFieldsAbsent();
    runtime.dispose();
  });

  it('treats retained rows as history after opening a replacement live subscription', async () => {
    const transport = new ControlledTransport();
    const settledTurn: CanonicalTurn = { seq: 80, sessionKey, status: 'completed', messageId: 'm8',
      origin: 'user:person', triggerSource: 'human', raw: { rowVersion: 1 } };
    transport.tailHook = () => transport.callbacks?.onNotice({ operation: 'turn', turn: settledTurn });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const activity = message(9, { role: 'user', sender: 'agent:helper', messageType: 'agent' });
    transport.emit(activity);
    expect(runtime.getSnapshot().records.some(record => record.id === activity.id)).toBe(true);
    const previousCallbacks = transport.callbacks;

    await runtime.rebuild({ restart: true });

    expect(transport.callbacks).not.toBe(previousCallbacks);
    expect(runtime.getSnapshot().records.some(record => record.id === activity.id)).toBe(true);
    runtime.dispose();
  });

  it.each(['live', 'running-first seed', 'queued-first seed'])(
    'keeps the running caption across queued successors (%s)', async (arrival) => {
      const transport = new ControlledTransport();
      transport.rows[7] = message(8, { role: 'user', sender: 'user:person', turnSeq: 90 });
      const running: CanonicalTurn = { seq: 90, sessionKey, status: 'running', messageId: 'm8',
        origin: 'user:person', triggerSource: 'human', raw: { rowVersion: 1 } };
      const queued: CanonicalTurn = { ...running, seq: 91, status: 'queued' };
      const emit = (turn: CanonicalTurn) => transport.callbacks?.onNotice({ operation: 'turn', turn });
      if (arrival !== 'live') transport.tailHook = () => {
        for (const turn of arrival === 'running-first seed' ? [running, queued] : [queued, running]) emit(turn);
      };
      const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
      await runtime.rebuild();
      if (arrival === 'live') { emit(running); emit(queued); }
      const caption = () => runtime.getSnapshot().activeTurn?.turn.seq;
      expect(caption()).toBe(90);
      emit({ ...queued, status: 'canceled', raw: { rowVersion: 2 } });
      expect(caption()).toBe(90);
      emit({ ...queued, seq: 92 });
      expect(caption()).toBe(90);
      emit({ ...running, status: 'completed', raw: { rowVersion: 2 } });
      expect(caption()).toBeUndefined();
      emit({ ...queued, seq: 92, status: 'running', raw: { rowVersion: 2 } });
      expect(caption()).toBe(92);
      emit({ ...running, status: 'completed', raw: { rowVersion: 3 } });
      expect(caption()).toBe(92);
      emit({ ...queued, seq: 92, status: 'completed', raw: { rowVersion: 3 } });
      expect(caption()).toBeUndefined();
      runtime.dispose();
    });

  it.each(['live', 'buffered rebuild', 'forward-page overlap', 'older-page race'])(
    'enriches a missing same-version turn link without replacing other message fields (%s)', async (arrival) => {
      const transport = new ControlledTransport();
      const index = arrival === 'older-page race' ? 4 : 7;
      const original = message(index + 1, { role: 'user', sender: 'user:person', content: 'Original human words',
        createdAt: new Date(1_000).toISOString(),
        attachments: [{ name: 'original.txt' }], raw: { turnSeq: null, preserved: 'metadata' } });
      transport.rows[index] = original;
      const enriched = { ...original, turnSeq: 90, content: 'Do not replace the stored words', sender: 'user:another',
        attachments: [], turnIncludesHuman: false, raw: { turnSeq: 90, unrelated: 'not a new version' } };
      const active: CanonicalTurn = { seq: 90, sessionKey, status: 'running', messageId: 'carrier',
        origin: 'process:notifications', triggerSource: 'batch', batchMemberCount: 1, raw: { rowVersion: 1 } };
      const emitTurn = () => transport.callbacks?.onNotice({ operation: 'turn', turn: active });
      if (arrival === 'buffered rebuild') transport.tailHook = () => { emitTurn(); transport.emit(enriched); };
      const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
      await runtime.rebuild();
      if (arrival === 'forward-page overlap') {
        await runtime.loadOlder();
        transport.afterHook = (cursor) => {
          emitTurn();
          transport.emit(enriched);
          return { records: [], oldestCursor: null, newestCursor: cursor, hasNewer: false,
            hasOlder: false, coverage: 'controlled-fixture' };
        };
        await runtime.rebuild();
      } else if (arrival !== 'buffered rebuild') {
        emitTurn();
        expect(runtime.getSnapshot().activeTurn?.sourceKind).toBe('unknown');
        if (arrival === 'older-page race') {
          // The original row arrives on the page after its enrichment notice.
          transport.emit(original);
          transport.emit(enriched);
          await runtime.loadOlder();
        } else transport.emit(enriched);
      }
      const stored = () => runtime.getSnapshot().records.find(row => row.id === original.id) as CanonicalMessage;
      expect(stored()).toEqual({ ...original, turnSeq: 90, raw: { ...original.raw, turnSeq: 90 } });
      expect(original.turnSeq).toBeUndefined();
      expect(runtime.getSnapshot().activeTurn?.sourceKind).toBe('human');
      transport.emit(original);
      transport.emit({ ...enriched, turnSeq: 91 });
      expect(stored().turnSeq).toBe(90);
      expect(stored().content).toBe(original.content);
      runtime.dispose();
    });

  it('clears stale caption state on reconnect and restores it from the replacement feed', async () => {
    const transport = new ControlledTransport();
    transport.rows[7] = message(8, { role: 'user', sender: 'user:person', turnSeq: 90 });
    const active: CanonicalTurn = { seq: 90, sessionKey, status: 'running', messageId: 'm8',
      origin: 'user:someone-else', triggerSource: 'human', raw: { rowVersion: 1 } };
    transport.tailHook = () => transport.callbacks?.onNotice({ operation: 'turn', turn: active });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    expect(runtime.getSnapshot().activeTurn?.sourceKind).toBe('human');
    await runtime.loadOlder();
    expect(runtime.getSnapshot().activeTurn?.turn.seq).toBe(90);
    const oldCallbacks = transport.callbacks!;
    transport.doubt();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(runtime.getSnapshot().activityTurnStateAvailable).toBe(false);
    // Freshness loss clears cached caption state. The active turn returns only
    // when the replacement subscription delivers its current turn records.
    transport.tailHook = undefined;
    await runtime.rebuild();
    const replacementCallbacks = transport.callbacks!;
    expect(replacementCallbacks).not.toBe(oldCallbacks);
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    replacementCallbacks.onNotice({ operation: 'turn', turn: active });
    expect(runtime.getSnapshot().activeTurn?.turn.seq).toBe(90);
    oldCallbacks.onNotice({ operation: 'turn', turn: active });
    expect(runtime.getSnapshot().activeTurn?.turn.seq).toBe(90);
    transport.callbacks?.onNotice({ operation: 'turn', turn: { ...active, sessionKey: 'another-session' } });
    expect(runtime.getSnapshot().activeTurn?.turn.seq).toBe(90);
    transport.callbacks?.onNotice({ operation: 'turn', turn: active });
    expect(runtime.getSnapshot().activeTurn?.sourceKind).toBe('human');
    for (const status of ['completed', 'failed', 'canceled']) {
      transport.callbacks?.onNotice({ operation: 'turn', turn: { ...active, status, raw: { rowVersion: 2 } } });
      expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    }
    // An older buffered seed must not resurrect a completed turn.
    transport.callbacks?.onNotice({ operation: 'turn', turn: active });
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    runtime.dispose();
  });

  it('retries an unavailable live stream without taking the conversation offline', async () => {
    vi.useFakeTimers();
    const transport = new ControlledTransport();
    const connect = transport.openChanges;
    const open = vi.fn(async (...args: Parameters<typeof connect>) => connect(...args));
    transport.openChanges = open;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      await settleInitialFeed(runtime);
      await runtime.loadOlder();
      const oldest = runtime.getSnapshot().records[0].id;
      open.mockRejectedValue(new Error('Connection unavailable'));
      transport.doubt();
      for (const delay of [250, 500, 1000]) await vi.advanceTimersByTimeAsync(delay);
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(runtime.getSnapshot().liveError).toBe('Connection unavailable');
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      expect(runtime.send('The conversation remains available while the feed is disconnected.')).toBeTruthy();
      expect(open).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(8250);
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      transport.rows.push(message(9));
      open.mockImplementation((...args) => connect(...args));
      await runtime.rebuild({ restart: true });
      expect(open).toHaveBeenCalledTimes(7);
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(runtime.getSnapshot().records.some(row => row.id === oldest)).toBe(true);
      expect(runtime.getSnapshot().records.at(-1)?.id).toBe('m9');
      await vi.advanceTimersByTimeAsync(1000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(open).toHaveBeenCalledTimes(7);
    } finally { runtime.dispose(); vi.useRealTimers(); }
  });

  it('keeps the connected indicator through a feed blip that recovers within a second', async () => {
    vi.useFakeTimers();
    const transport = new ControlledTransport();
    const connect = transport.openChanges;
    const open = vi.fn(async (...args: Parameters<typeof connect>) => connect(...args));
    transport.openChanges = open;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      await settleInitialFeed(runtime);
      await vi.advanceTimersByTimeAsync(1000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');

      const transitions: RuntimeState['liveConnectionState'][] = [];
      let priorState = runtime.getSnapshot().liveConnectionState;
      const unsubscribe = runtime.subscribe(() => {
        const nextState = runtime.getSnapshot().liveConnectionState;
        if (nextState !== priorState) transitions.push(nextState);
        priorState = nextState;
      });
      transport.doubt();
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(750);

      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      expect(runtime.getSnapshot().liveError).toBeUndefined();
      expect(transitions).toEqual([]);
      await vi.advanceTimersByTimeAsync(250);
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      expect(transitions).toEqual([]);
      unsubscribe();
    } finally { runtime.dispose(); vi.useRealTimers(); }
  });

  it('keeps flapping yellow, stays yellow through a long outage, and waits for a stable recovery', async () => {
    vi.useFakeTimers();
    const transport = new ControlledTransport();
    const connect = transport.openChanges;
    const open = vi.fn(async (...args: Parameters<typeof connect>) => connect(...args));
    transport.openChanges = open;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      await settleInitialFeed(runtime);
      await vi.advanceTimersByTimeAsync(1000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      const transitions: Array<{ state: RuntimeState['liveConnectionState']; at: number }> = [];
      let priorState = runtime.getSnapshot().liveConnectionState;
      const unsubscribe = runtime.subscribe(() => {
        const nextState = runtime.getSnapshot().liveConnectionState;
        if (nextState !== priorState) transitions.push({ state: nextState, at: Date.now() });
        priorState = nextState;
      });

      const outageStartedAt = Date.now();
      open.mockRejectedValue(new Error('Connection unavailable'));
      transport.doubt();
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      await vi.advanceTimersByTimeAsync(1000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');

      // A brief successful connection is not stable while the same outage is flapping.
      open.mockImplementation((...args) => connect(...args));
      await runtime.rebuild({ restart: true });
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(500);
      open.mockRejectedValue(new Error('Connection unavailable'));
      transport.doubt();
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(8500);

      expect(Date.now() - outageStartedAt).toBe(10_000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      // Chat is still retrying, so a long outage stays yellow rather than turning red.
      await vi.advanceTimersByTimeAsync(110_000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      expect(transitions.map(({ state }) => state)).toEqual(['reconnecting']);

      open.mockImplementation((...args) => connect(...args));
      await runtime.rebuild({ restart: true });
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(999);
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      expect(transitions.slice(1).every((change, index) =>
        change.at - transitions[index].at >= 1000)).toBe(true);
      unsubscribe();
    } finally { runtime.dispose(); vi.useRealTimers(); }
  });

  it('keeps repeated feed failures reconnecting and catches up immediately when the feed returns', async () => {
    vi.useFakeTimers();
    const transport = new ControlledTransport();
    const connect = transport.openChanges;
    const open = vi.fn(async (...args: Parameters<typeof connect>) => connect(...args));
    transport.openChanges = open;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      await settleInitialFeed(runtime);
      const oldest = runtime.getSnapshot().records[0].id;
      open.mockRejectedValue(new Error('Connection unavailable'));
      transport.doubt();
      for (const delay of [250, 500, 1000, 2000, 4000, 8000, 16000]) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      expect(runtime.getSnapshot().records.some(row => row.id === oldest)).toBe(true);

      const ready = deferred<{ close(): void }>();
      open.mockImplementation(async () => ready.promise);
      const latest = message(9);
      const recoveryReadStarted = deferred<void>();
      let recoveryReadSignaled = false;
      transport.afterHook = (cursor) => {
        const afterSeq = Number(cursor.slice('after:'.length));
        const records = transport.rows.filter(row => row.seq > afterSeq).slice(0, 3);
        if (open.mock.calls.length >= 9 && !recoveryReadSignaled) {
          recoveryReadSignaled = true;
          recoveryReadStarted.resolve();
        }
        return { records, oldestCursor: records[0]?.id ?? null,
          newestCursor: records.length ? `after:${records.at(-1)!.seq}` : cursor,
          hasNewer: false, hasOlder: false, coverage: 'controlled-fixture' };
      };
      await vi.advanceTimersByTimeAsync(30_000);
      expect(open).toHaveBeenCalledTimes(9);
      await recoveryReadStarted.promise;
      const readsBeforeOpen = transport.readAfterCalls.length;
      const caughtUp = deferred<void>();
      transport.afterHook = (cursor) => {
        if (transport.readAfterCalls.length > readsBeforeOpen) caughtUp.resolve();
        const afterSeq = Number(cursor.slice('after:'.length));
        const records = transport.rows.filter(row => row.seq > afterSeq).slice(0, 3);
        return { records, oldestCursor: records[0]?.id ?? null,
          newestCursor: records.length ? `after:${records.at(-1)!.seq}` : cursor,
          hasNewer: false, hasOlder: false, coverage: 'controlled-fixture' };
      };
      transport.rows.push(latest);
      ready.resolve({ close: vi.fn() });
      // Feed recovery schedules the held-cursor request on the reconnect
      // interval. Drive that timer explicitly before waiting for its response.
      await vi.advanceTimersByTimeAsync(250);
      await caughtUp.promise;
      for (let index = 0; index < 12; index++) await Promise.resolve();

      expect(transport.readAfterCalls.length).toBeGreaterThan(readsBeforeOpen);
      expect(runtime.getSnapshot().records.some(row => row.id === latest.id)).toBe(true);
      expect(runtime.getSnapshot().records.some(row => row.id === oldest)).toBe(true);
      expect(runtime.getSnapshot().liveConnectionState).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1000);
      expect(runtime.getSnapshot().liveConnectionState).toBe('connected');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(open).toHaveBeenCalledTimes(9);
    } finally { runtime.dispose(); vi.useRealTimers(); }
  });

  it('keeps conversation and sending available when only live-update authentication is refused', async () => {
    const transport = new ControlledTransport();
    transport.openChanges = async () => { throw new AuthorizationError('Live updates are not authorized.'); };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    expect(runtime.getSnapshot().liveError).toBe('Live updates are not authorized.');

    const id = runtime.send('Conversation and sending remain available.')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
      .toMatchObject({ status: 'accepted' }));
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    runtime.dispose();
  });

  it('keeps conversation and sending available when an established live stream loses authorization', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));

    transport.callbacks?.onAuthorizationLost?.('Live updates are not authorized.');
    await vi.waitFor(() => expect(runtime.getSnapshot().liveError).toBe('Live updates are not authorized.'));
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    const id = runtime.send('The conversation remains available.')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
      .toMatchObject({ status: 'accepted' }));
    runtime.dispose();
  });

  it('replaces a stalled recovery without hiding the existing conversation', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      const stalled = deferred<void>();
      const subscribed = deferred<void>();
      const history = deferred<void>();
      const connect = transport.openChanges;
      const readAfter = transport.readAfter!;
      let attempts = 0;
      let catchupAttempts = 0;
      let oldSignal: AbortSignal | undefined;
      transport.openChanges = async (key, callbacks, signal?: AbortSignal) => {
        attempts++;
        if (attempts === 1) { oldSignal = signal; await stalled.promise; }
        else await subscribed.promise;
        return connect(key, callbacks);
      };
      transport.readAfter = async (key, cursor, signal) => {
        catchupAttempts++;
        if (catchupAttempts <= 2) await history.promise;
        return readAfter(key, cursor, signal);
      };
      const pending = runtime.rebuild();
      await vi.waitFor(() => expect(attempts).toBe(1));
      await vi.waitFor(() => expect(catchupAttempts).toBe(1));
      const fresh = runtime.rebuild({ restart: true });
      await vi.waitFor(() => expect(attempts).toBe(2));
      expect(oldSignal?.aborted).toBe(true);
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(transport.readTailCalls).toBe(1);
      subscribed.resolve();
      await vi.waitFor(() => expect(transport.readSessionCalls).toBeGreaterThanOrEqual(3));
      await vi.waitFor(() => expect(catchupAttempts).toBe(2));
      expect(runtime.getSnapshot().status).toBe('ready');
      transport.rows.push(message(9));
      transport.emit(message(10));
      history.resolve();
      await fresh;
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(runtime.getSnapshot().records.map(row => row.id)).toContain('m9');
      expect(runtime.getSnapshot().records.map(row => row.id)).toContain('m10');
      const generation = runtime.getSnapshot().generation;
      stalled.resolve();
      await pending;
      expect(runtime.getSnapshot().generation).toBe(generation);
      expect(runtime.getSnapshot().status).toBe('ready');
    } finally { runtime.dispose(); }
  });

  it('opens a transcript with only selected-session metadata and paged history reads', async () => {
    const transport = new ControlledTransport();
    const trigger = message(1, { role: 'user', sender: 'user:person', content: 'Earlier source prompt' });
    const reply = message(4, { turnSeq: 44, replyToMessageId: trigger.id, messageType: 'assistant', content: 'Selected agent reply' });
    transport.rows = [trigger, message(2), message(3), reply];

    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m2', 'm3', 'm4']);
    expect(runtime.getSnapshot().provenance).toEqual([]);
    expect(runtime.getSnapshot().provenanceAvailable).toBe(false);
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);
    expect(transport.readOlderCalls).toBe(0);
    runtime.dispose();
  });

  it('resolves batched senders through existing session details without a prior direct message', async () => {
    const transport = new ControlledTransport();
    const senderSessionKey = 'agent:research helper s_sender';
    const sender = `agent:${senderSessionKey}`;
    const unresolvedSessionKey = 'agent:unknown helper s_missing';
    const unresolvedSender = `agent:${unresolvedSessionKey}`;
    const prompt = message(1, { role: 'user', sender: 'user:person', content: 'Review these updates.' });
    const carrier = message(2, {
      role: 'user', sender: 'process:notifications', messageType: 'substrate', isBatchCarrier: true,
      content: [
        '[from process:notifications]', '', '[batched notices: 2]', 'batchId=batch-senders', 'release=example',
        `[1] source=notice sender=${sender} cause=notice class=fyi`, 'A named helper update.', '',
        `[2] source=notice sender=${unresolvedSender} cause=notice class=fyi`, 'An unknown helper update.', '',
        'coalesced by notifications',
      ].join('\n'),
    });
    const answer = message(3, { role: 'assistant', sender: 'assistant-service', content: 'Here is the answer.' });
    transport.rows = [prompt, carrier, answer];
    const requestedSessionKeys: string[] = [];
    transport.readSession = async (key = sessionKey) => {
      transport.readSessionCalls++;
      requestedSessionKeys.push(key);
      if (key === unresolvedSessionKey) throw new Error('Sender details are unavailable.');
      return { sessionKey: key, rowVersion: 1,
        displayName: key === senderSessionKey ? 'Research helper' : 'Fixture agent', raw: {} };
    };

    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
      await vi.waitFor(() => expect(runtime.getSnapshot().activitySenderDisplayNames?.get(sender))
        .toBe('Research helper'));
      expect(runtime.getSnapshot().records.some((record) => record.kind === 'message' && record.sender === sender)).toBe(false);
      expect(requestedSessionKeys).toContain(senderSessionKey);
      expect(requestedSessionKeys).toContain(unresolvedSessionKey);
      expect(runtime.getSnapshot().activitySenderDisplayNames?.has(unresolvedSender)).toBe(false);
      expect(runtime.getSnapshot().status).toBe('ready');
    } finally {
      runtime.dispose();
    }
  });

  it('resolves role-named batched senders through existing role and session details', async () => {
    const transport = new ControlledTransport();
    const roleName = 'example:role';
    const roleSender = `agent:${roleName}`;
    const roleSessionKey = 'agent:example-host:example-role:main s_role';
    const unresolvedRoleName = 'missing:role';
    const unresolvedRoleSender = `agent:${unresolvedRoleName}`;
    const prompt = message(1, { role: 'user', sender: 'user:person', content: 'Review these updates.' });
    const carrier = message(2, {
      role: 'user', sender: 'process:notifications', messageType: 'substrate', isBatchCarrier: true,
      content: [
        '[from process:notifications]', '', '[batched notices: 2]', 'batchId=role-senders', 'release=example',
        `[1] source=notice sender=${roleSender} cause=notice class=fyi`, 'A role-named update.', '',
        `[2] source=notice sender=${unresolvedRoleSender} cause=notice class=fyi`, 'An unresolved role update.', '',
        'coalesced by notifications',
      ].join('\n'),
    });
    const answer = message(3, { role: 'assistant', sender: 'assistant-service', content: 'Here is the answer.' });
    transport.rows = [prompt, carrier, answer];
    const requestedRoleNames: string[] = [];
    const requestedSessionKeys: string[] = [];
    transport.readRoleSessionKey = async (name) => {
      requestedRoleNames.push(name);
      if (name === roleName) return roleSessionKey;
      throw new Error('Role details are unavailable.');
    };
    transport.readSession = async (key = sessionKey) => {
      transport.readSessionCalls++;
      requestedSessionKeys.push(key);
      if (key === roleSessionKey) return { sessionKey: key, rowVersion: 1,
        displayName: 'Example helper', raw: {} };
      if (key === sessionKey) return { sessionKey: key, rowVersion: 1,
        displayName: 'Fixture agent', raw: {} };
      throw new Error('Session details are unavailable.');
    };

    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
      await vi.waitFor(() => expect(runtime.getSnapshot().activitySenderDisplayNames?.get(roleSender))
        .toBe('Example helper'));
      expect(runtime.getSnapshot().records.some((record) => record.kind === 'message' && record.sender === roleSender)).toBe(false);
      expect(requestedRoleNames).toContain(roleName);
      expect(requestedRoleNames).toContain(unresolvedRoleName);
      expect(requestedSessionKeys).toContain(roleSessionKey);
      expect(requestedSessionKeys).toContain(unresolvedRoleName);
      expect(runtime.getSnapshot().activitySenderDisplayNames?.has(unresolvedRoleSender)).toBe(false);
      expect(runtime.getSnapshot().status).toBe('ready');
    } finally {
      runtime.dispose();
    }
  });

  it('keeps history and sending available without turn detail endpoints', async () => {
    const transport = new ControlledTransport();
    transport.rows = [message(7, { role: 'user', content: 'Can you help?' }),
      message(8, { content: 'The answer remains visible.', turnSeq: 44 })];
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);

    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m7', 'm8']);
    expect(runtime.getSnapshot().provenanceAvailable).toBe(false);
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);

    const live = message(9, { content: 'A live reply also appears.' });
    transport.rows.push(live);
    transport.emit(live);
    await vi.waitFor(() => expect(runtime.getSnapshot().records.at(-1)?.id).toBe('m9'));
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);

    const clientMessageId = runtime.send('Still available');
    expect(clientMessageId).toBeTruthy();
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
    expect(transport.submissions[0].content).toBe('Still available');
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('loads and sends while the optional live subscription is still connecting', async () => {
    const transport = new ControlledTransport();
    const liveReady = deferred<void>();
    transport.readyGate = liveReady;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);

    await runtime.rebuild();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    expect(runtime.getSnapshot().liveError).toBe('Live updates are connecting.');
    const id = runtime.send('sending does not wait for live updates');
    expect(id).toBeTruthy();
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));

    liveReady.resolve();
    await vi.waitFor(() => expect(runtime.getSnapshot().liveError).toBeUndefined(), { timeout: 1500 });
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);
    expect(transport.readAfterCalls).toEqual(['after:8']);
    runtime.dispose();
  });

  it('catches up a row committed after a fresh tail when the feed is ready before the session returns', async () => {
    const transport = new ControlledTransport();
    const sessionGate = deferred<void>();
    const tailSettled = deferred<void>();
    transport.readSessionHook = () => sessionGate.promise;
    transport.tailHook = () => tailSettled.resolve();
    transport.readyGate = deferred<void>();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      // The tail is read alongside the session and settles first.
      await tailSettled.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Committed after that snapshot and before subscription_ready: no change frame carries it.
      transport.rows.push(message(9, { content: 'committed between the tail and the feed' }));
      transport.readyGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The feed is ready now, but it was not when the snapshot was taken.
      sessionGate.resolve();
      await vi.waitFor(() => expect(runtime.getSnapshot().records.some((row) => row.id === 'm9')).toBe(true));
      expect(transport.readAfterCalls).toContain('after:8');
      expect(transport.readTailCalls).toBe(1);
    } finally { runtime.dispose(); }
  });

  it('catches up rows committed before initial feed readiness and restores older history', async () => {
    const transport = new ControlledTransport();
    const catchUpStarted = deferred<void>();
    const catchUpResponse = deferred<ConversationPage>();
    transport.afterHook = (cursor) => {
      expect(cursor).toBe('after:8');
      catchUpStarted.resolve();
      return catchUpResponse.promise;
    };
    transport.readyGate = deferred<void>();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(transport.readTailCalls).toBe(1);
    expect(runtime.getSnapshot().records.map((row) => row.id)).toEqual(['t6', 'm7', 'm8']);
    expect(runtime.getSnapshot().liveError).toBe('Live updates are connecting.');
    const recoveryRevisionBeforeCatchUp = runtime.getSnapshot().recoveryRevision ?? 0;

    // The row lands after the history response but before subscription_ready;
    // the server cannot replay it as a change frame, so cursor catch-up must.
    transport.rows.push(message(9, { content: 'committed during initial feed open' }));
    transport.readyGate.resolve();
    await catchUpStarted.promise;
    expect(runtime.getSnapshot().records.map((row) => row.id)).toEqual(['t6', 'm7', 'm8']);
    expect(runtime.getSnapshot().liveError).toBe('Live updates are connecting.');
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);

    const appended = message(9, { content: 'committed during initial feed open' });
    catchUpResponse.resolve({ records: [appended], oldestCursor: 'm9', newestCursor: 'after:9',
      hasOlder: false, hasNewer: false, coverage: 'controlled-fixture' });
    await vi.waitFor(() => expect(runtime.getSnapshot().records.some((row) => row.id === 'm9')).toBe(true));
    await vi.waitFor(() => expect(runtime.getSnapshot().liveError).toBeUndefined(), { timeout: 1500 });
    expect(runtime.getSnapshot().recoveryRevision).toBe(recoveryRevisionBeforeCatchUp + 1);
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);
    expect(transport.readAfterCalls).toEqual(['after:8']);
    expect(runtime.getSnapshot().session?.raw.clearedThroughSeq).toBe(0);
    while (runtime.getSnapshot().hasOlder) await runtime.loadOlder();
    expect(runtime.getSnapshot().records.map((row) => row.id)).toEqual(
      ['m1', 'm2', 't3', 'm4', 'm5', 't6', 'm7', 'm8', 'm9']);
    expect(transport.readOlderCalls).toBe(2);
    runtime.dispose();
  });

  it('keeps the first receipt from each catch-up page while a later page is pending', async () => {
    const transport = new ControlledTransport();
    const firstPage = deferred<ConversationPage>();
    const secondPage = deferred<ConversationPage>();
    const secondRequested = deferred<void>();
    transport.afterHook = (cursor) => {
      if (cursor === 'after:8') return firstPage.promise;
      expect(cursor).toBe('after:9');
      secondRequested.resolve();
      return secondPage.promise;
    };
    transport.readyGate = deferred<void>();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    const firstReceipt = Date.now();
    const secondReceipt = firstReceipt + 60_000;
    const clock = vi.spyOn(Date, 'now');
    try {
      await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
      const earlier = message(9);
      const later = message(10);
      const receipts = () => runtime.getSnapshot().records
        .filter((row): row is CanonicalMessage => row.kind === 'message' && row.seq >= 9)
        .map(row => row.receivedAt);
      clock.mockReturnValue(firstReceipt);
      firstPage.resolve({ records: [earlier], oldestCursor: earlier.id, newestCursor: 'after:9',
        hasOlder: false, hasNewer: true, coverage: 'controlled-fixture' });
      transport.readyGate.resolve();
      await secondRequested.promise;

      clock.mockReturnValue(secondReceipt);
      transport.emit({ ...earlier });
      secondPage.resolve({ records: [later], oldestCursor: later.id, newestCursor: 'after:10',
        hasOlder: false, hasNewer: false, coverage: 'controlled-fixture' });
      await vi.waitFor(() => expect(receipts()).toHaveLength(2));
      expect(receipts()).toEqual([
        new Date(firstReceipt).toISOString(), new Date(secondReceipt).toISOString(),
      ]);
    } finally {
      clock.mockRestore();
      runtime.dispose();
    }
  });

  it('publishes a committed startup-overlap row exactly once with the initial tail', async () => {
    const transport = new ControlledTransport();
    const appended = message(9, { content: 'assistant startup response' });
    transport.tailHook = () => {
      // The tail page was already captured when the row is committed and noticed.
      transport.rows.push(appended);
      transport.emit(appended);
    };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    const readyRecords: ConversationRecord[][] = [];
    runtime.subscribe(() => {
      const snapshot = runtime.getSnapshot();
      if (snapshot.status === 'ready') readyRecords.push([...snapshot.records]);
    });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(readyRecords[0].filter((row) => row.id === appended.id)).toHaveLength(1);
    expect(runtime.getSnapshot().records.map((row) => row.id)).toEqual(['t6', 'm7', 'm8', 'm9']);
    runtime.dispose();
  });

  it('ignores ordinary and unknown startup observations without refetching or losing buffered rows', async () => {
    const transport = new ControlledTransport();
    const appended = message(9, { role: 'user', sender: undefined, content: 'An unmarked user row' });
    transport.tailHook = () => {
      transport.callbacks?.onNotice({ operation: 'unknown', sessionKey, resource: 'wake.fired' });
      transport.callbacks?.onNotice({ operation: 'unknown', sessionKey, resource: 'future.event' });
      transport.emit(appended);
    };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(transport.readSessionCalls).toBe(1);
    expect(transport.readTailCalls).toBe(1);
    expect(runtime.getSnapshot().records.filter((row) => row.id === appended.id)).toHaveLength(1);
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('ignores ordinary and unknown ready-state events without interrupting continuity or future messages', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    const reads = transport.readTailCalls;
    const closes = transport.closed;
    transport.callbacks?.onNotice({ operation: 'unknown', sessionKey, resource: 'wake.scheduled' });
    transport.callbacks?.onNotice({ operation: 'unknown', sessionKey, resource: 'future.event' });
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(transport.readTailCalls).toBe(reads);
    expect(transport.closed).toBe(closes);

    const appended = message(9, { content: 'Still connected' });
    transport.rows.push(appended);
    transport.emit(appended);
    expect(runtime.getSnapshot().records.at(-1)?.id).toBe(appended.id);
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('keeps data and sending available when a constant profile or live coverage is unproved', async () => {
    const wrong = new ControlledTransport();
    wrong.observation = { ...profile, identity: 'unreviewed-build' };
    const runtime = createTightbeamAdapter(wrong, profile).open(sessionKey);
    await runtime.rebuild();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(wrong.readTailCalls).toBe(1);
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    expect(runtime.send('still available')).toBeTruthy();
    runtime.dispose();
    const noProof = new ControlledTransport();
    noProof.coverage = false;
    const second = createTightbeamAdapter(noProof, profile).open(sessionKey);
    await second.rebuild();
    expect(second.getSnapshot().status).toBe('ready');
    expect(second.getSnapshot().records.length).toBeGreaterThan(0);
    expect(second.getSnapshot().liveError).toContain('verify conversation updates');
    expect(second.send('send without live updates')).toBeTruthy();
    second.dispose();
  });

  it('ignores older versions, honors only canonical deletes, and does not infer a switch from message text', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    transport.emit(message(8, { rowVersion: 0, content: 'older revision' }));
    expect((runtime.getSnapshot().records.find((row) => row.id === 'm8') as CanonicalMessage).content).toBe('message 8');
    transport.reset();
    expect(runtime.getSnapshot().records.some((row) => row.id === 'm8')).toBe(true);
    transport.callbacks?.onNotice({ operation: 'delete', sessionKey, id: 'm8', rowVersion: 2 });
    expect(runtime.getSnapshot().records.some((row) => row.id === 'm8')).toBe(false);
    transport.emit(message(8, { rowVersion: 1, content: 'resurrected' }));
    expect(runtime.getSnapshot().records.some((row) => row.id === 'm8')).toBe(false);
    transport.emit(message(9, { content: 'harness switched to model-C', messageType: 'marker' }));
    expect(runtime.getSnapshot().records.filter((row) => row.kind === 'transition')).toHaveLength(1);
    runtime.dispose();
  });

  it('catches up after an initialization feed gap without repeating the settled tail', async () => {
    const transport = new ControlledTransport();
    let first = true;
    transport.tailHook = () => {
      if (first) {
        first = false;
        transport.rows.push(switchAt(9, 'model'));
        transport.doubt();
      }
    };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(transport.readAfterCalls).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'), { timeout: 1000 });
    expect(transport.readTailCalls).toBe(1);
    expect(transport.readAfterCalls).toEqual(['after:8']);
    expect(runtime.getSnapshot().records.at(-1)).toMatchObject({ id: 't9', kind: 'transition', transition: 'model' });
    runtime.dispose();
  });

  it('rebuilds after a connection gap and restores older history across a reset', async () => {
    vi.useFakeTimers();
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    await runtime.loadOlder();
    const before = runtime.getSnapshot().records[0].id;
    transport.rows.push(message(9), switchAt(10, 'harness'), message(11));
    transport.reset();
    transport.doubt();
    expect(runtime.getSnapshot().status).toBe('ready');
    await vi.advanceTimersByTimeAsync(300);
    await runtime.rebuild();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.some((row) => row.id === before)).toBe(true);
    expect(runtime.getSnapshot().records.some((row) => row.id === 't10')).toBe(true);
    while (runtime.getSnapshot().hasOlder) await runtime.loadOlder();
    expect(runtime.getSnapshot().records[0].id).toBe('m1');
    runtime.dispose();
    vi.useRealTimers();
  });

  it('keeps shown messages and older paging when a reconnect tail is temporarily incomplete', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    await runtime.loadOlder();
    const shownIds = runtime.getSnapshot().records.map((row) => row.id);
    expect(runtime.getSnapshot().hasOlder).toBe(true);

    // The bounded forward page is empty, so settled rows remain held and the
    // reader's existing older-page cursor stays usable.
    transport.doubt();
    await runtime.rebuild();

    const recovered = runtime.getSnapshot();
    expect(recovered.status).toBe('ready');
    expect(shownIds.every((id) => recovered.records.some((row) => row.id === id))).toBe(true);
    expect(recovered.hasOlder).toBe(true);

    await runtime.loadOlder();
    expect(runtime.getSnapshot().records.map((row) => row.id)).toContain('m1');
    expect(runtime.getSnapshot().records.map((row) => row.id)).toContain('m2');
    runtime.dispose();
  });

  it('catches up from the newest held cursor without rereading settled pages', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    await runtime.loadOlder();
    await runtime.loadOlder();
    const tailReads = transport.readTailCalls;
    const olderReads = transport.readOlderCalls;

    transport.rows.push(message(9), switchAt(10, 'harness'), message(11), message(12), message(13), message(14));
    transport.doubt();
    await vi.waitFor(() => expect(runtime.getSnapshot().records.some((row) => row.id === 'm14')).toBe(true));

    expect(transport.readAfterCalls).toEqual(['after:8', 'after:11']);
    expect(transport.readTailCalls).toBe(tailReads);
    expect(transport.readOlderCalls).toBe(olderReads);
    expect(runtime.getSnapshot().records.some((row) => row.id === 'm1')).toBe(true);

    transport.rows.push(message(15));
    transport.doubt();
    await vi.waitFor(() => expect(runtime.getSnapshot().records.some((row) => row.id === 'm15')).toBe(true));
    expect(transport.readAfterCalls).toEqual(['after:8', 'after:11', 'after:14']);
    expect(transport.readTailCalls).toBe(tailReads);
    runtime.dispose();
  });

  it('reconciles only high-attention substrate rows that Gateway can revise in place', async () => {
    const transport = new ControlledTransport();
    const original = message(6, { messageType: 'substrate', attentionTier: 1,
      clientMessageId: 'terminal-credential:tcf_test:person',
      createdAt: '2026-10-01T00:00:00.000Z' });
    transport.rows[5] = original;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const revised = { ...original, content: 'Revised source notice', createdAt: '2026-10-02T00:00:00.000Z' };
    transport.messageDetails.set(original.id, revised);
    transport.doubt();

    await vi.waitFor(() => expect((runtime.getSnapshot().records.find((row) => row.id === original.id) as CanonicalMessage)?.content)
      .toBe('Revised source notice'));
    expect(transport.readMessageCalls).toEqual([original.id]);
    expect(transport.readAfterCalls).toEqual(['after:8']);
    expect(transport.readTailCalls).toBe(1);
    runtime.dispose();
  });

  it('skips detail reads for immutable high-attention wake notices on reconnect', async () => {
    const transport = new ControlledTransport();
    transport.rows = transport.rows.map((record) => {
      if (record.kind !== 'message') return record;
      const clientMessageId = record.seq % 2 === 0
        ? `wake-undeliverable:${record.seq}` : `wake-undelivered:${record.seq}`;
      return { ...record, messageType: 'substrate', attentionTier: 1,
        clientMessageId };
    });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    while (runtime.getSnapshot().hasOlder) await runtime.loadOlder();
    const immutableIds = runtime.getSnapshot().records
      .filter((record): record is CanonicalMessage => record.kind === 'message' &&
        record.messageType === 'substrate' && record.attentionTier === 1 &&
        record.clientMessageId?.startsWith('wake-') === true)
      .map((record) => record.id);
    const tailReads = transport.readTailCalls;
    const olderReads = transport.readOlderCalls;
    expect(immutableIds).toHaveLength(6);

    transport.rows.push(message(9));
    transport.doubt();
    await vi.waitFor(() => expect(runtime.getSnapshot().records.some((row) => row.id === 'm9')).toBe(true));

    expect(transport.readMessageCalls).toEqual([]);
    expect(transport.readAfterCalls).toEqual(['after:8']);
    expect(transport.readTailCalls).toBe(tailReads);
    expect(transport.readOlderCalls).toBe(olderReads);
    expect(immutableIds.every((id) => runtime.getSnapshot().records.some((row) => row.id === id))).toBe(true);
    runtime.dispose();
  });

  it('loads retained pre-reset history and preserves its cursor and rows across a live reset', async () => {
    const transport = new ControlledTransport();
    transport.resetBoundary = 5;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    expect(runtime.getSnapshot().records.map((row) => row.seq)).toEqual([6, 7, 8]);
    await runtime.loadOlder();
    expect(runtime.getSnapshot().records.map((row) => row.seq)).toEqual([3, 4, 5, 6, 7, 8]);
    const shownIds = runtime.getSnapshot().records.map((row) => row.id);

    transport.resetBoundary = 7;
    transport.reset();
    expect(runtime.getSnapshot().records.map((row) => row.id)).toEqual(shownIds);
    expect(runtime.getSnapshot().session?.raw.clearedThroughSeq).toBe(7);

    const tailReads = transport.readTailCalls;
    transport.rows.push(message(9));
    transport.doubt();
    await runtime.rebuild();

    expect(transport.readTailCalls).toBe(tailReads);
    expect(transport.readAfterCalls).toEqual(['after:8']);
    expect(shownIds.every((id) => runtime.getSnapshot().records.some((row) => row.id === id))).toBe(true);
    expect(runtime.getSnapshot().records.map((row) => row.seq)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(runtime.getSnapshot().hasOlder).toBe(true);

    while (runtime.getSnapshot().hasOlder) await runtime.loadOlder();
    expect(runtime.getSnapshot().records.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    transport.callbacks?.onNotice({ operation: 'delete', sessionKey, id: 'm3', rowVersion: 2 });
    expect(runtime.getSnapshot().records.some((row) => row.id === 'm3')).toBe(false);
    runtime.dispose();
  });

  it('keeps shown messages when a replacement feed closes before readiness', async () => {
    vi.useFakeTimers();
    try {
      const transport = new ControlledTransport();
      transport.openingFailures.push(new Error('Firehose closed before subscription readiness.'));
      const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
      await runtime.rebuild();
      await runtime.loadOlder();
      const shownIds = runtime.getSnapshot().records.map((row) => row.id);
      expect(shownIds.length).toBeGreaterThan(3);
      expect(runtime.getSnapshot().hasOlder).toBe(true);

      // The next reconnect attempt also closes before readiness; the forward
      // read still preserves the already displayed rows.
      transport.openingFailures.push(new Error('Firehose closed before subscription readiness.'));
      await vi.advanceTimersByTimeAsync(250);

      const recovered = runtime.getSnapshot();
      expect(recovered.status).toBe('ready');
      expect(shownIds.every((id) => recovered.records.some((row) => row.id === id))).toBe(true);
      expect(recovered.hasOlder).toBe(true);
      runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps out-of-order live rows visible in sequence order while older history loads', async () => {
    const transport = new ControlledTransport();
    transport.rows = [message(10), message(20), switchAt(30, 'harness'), message(40), message(50),
      switchAt(60, 'model'), message(70), message(80)];
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const gate = deferred<void>();
    const readOlder = transport.readOlder;
    transport.readOlder = async (key, before) => {
      const stalePage = await readOlder(key, before);
      await gate.promise;
      return stalePage;
    };
    const loading = runtime.loadOlder();
    await vi.waitFor(() => expect(transport.readOlderCalls).toBe(1));
    const changed = message(50, { rowVersion: 2, content: 'updated during page read' });
    const inserted = message(55, { id: 'late-human', role: 'user', sender: 'user:person',
      content: 'Human row received after a later row' });
    const insertedRevision = { ...inserted, rowVersion: 2, content: 'Latest human row revision' };
    transport.rows = [...transport.rows.map((record) => record.id === changed.id ? changed : record), insertedRevision]
      .sort((a, b) => a.seq - b.seq);
    const appended = message(90, { content: 'appended during page read' });
    transport.rows.push(appended);
    transport.emit(appended);
    transport.emit(changed);
    transport.emit(insertedRevision);
    // A delayed lower rowVersion must not replace the latest canonical row.
    transport.emit(inserted);
    const inFlightRows = runtime.getSnapshot().records;
    expect(inFlightRows.map((record) => record.id)).toEqual(['m50', 'late-human', 't60', 'm70', 'm80', 'm90']);
    expect(inFlightRows.filter((record) => record.id === 'late-human')).toHaveLength(1);
    expect(inFlightRows.find((record) => record.id === 'late-human')).toMatchObject({
      rowVersion: 2, content: 'Latest human row revision',
    });
    transport.reset();
    gate.resolve();
    await loading;
    expect((runtime.getSnapshot().records.find((record) => record.id === 'm50') as CanonicalMessage).content)
      .toBe('updated during page read');
    const settledRows = runtime.getSnapshot().records;
    expect(settledRows.map((record) => record.id)).toEqual(['t30', 'm40', 'm50', 'late-human', 't60', 'm70', 'm80', 'm90']);
    expect(settledRows.filter((record) => record.id === 'late-human')).toHaveLength(1);
    expect(settledRows.find((record) => record.id === 'late-human')).toMatchObject({
      rowVersion: 2, content: 'Latest human row revision',
    });
    expect(runtime.getSnapshot().session?.activity).toBe('reset');
    runtime.dispose();
  });

  it('restores across the old reading coordinate when that anchor row was deleted', async () => {
    const transport = new ControlledTransport();
    transport.readAfter = undefined;
    transport.rows = Array.from({ length: 30 }, (_, index) => message(index + 1));
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    await runtime.loadOlder();
    const oldStart = runtime.getSnapshot().records[0];
    transport.rows = [
      ...transport.rows.filter((record) => record.id !== oldStart.id),
      ...Array.from({ length: 6 }, (_, index) => message(index + 31)),
    ];
    const before = transport.readOlderCalls;
    await runtime.rebuild();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records[0].seq).toBeLessThan(oldStart.seq);
    expect(transport.readOlderCalls - before).toBeLessThanOrEqual(5);
    runtime.dispose();
  });

  it('retains already shown history when forward catch-up fails', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    await runtime.loadOlder();
    const shownIds = runtime.getSnapshot().records.map((record) => record.id);

    transport.rows.push(message(9));
    transport.readAfter = async () => { throw new Error('Forward history is temporarily unavailable.'); };
    await runtime.rebuild();

    const state = runtime.getSnapshot();
    expect(state.status).toBe('ready');
    expect(state.conversationError).toBe('Forward history is temporarily unavailable.');
    expect(shownIds.every((id) => state.records.some((record) => record.id === id))).toBe(true);
    expect(state.records.some((record) => record.id === 'm9')).toBe(false);
    expect(runtime.send('sending remains available')).toBeTruthy();
    runtime.dispose();
  });

  it('keeps the conversation and sending available when an older page is invalid', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    transport.readOlder = async () => ({ records: [{ ...message(4), sessionKey: 'other' }],
      oldestCursor: 'bad', hasOlder: true, coverage: 'fixture' });
    await runtime.loadOlder();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    expect(runtime.getSnapshot().historyError).toContain('History page crossed session boundary');
    expect(runtime.send('still send')).toBeTruthy();
    expect(transport.closed).toBe(0);
    runtime.dispose();

    const thrown = new ControlledTransport();
    const second = createTightbeamAdapter(thrown, profile).open(sessionKey);
    await second.rebuild();
    thrown.readOlder = async () => { throw new UnsupportedTargetError('wire schema changed'); };
    await second.loadOlder();
    expect(second.getSnapshot().status).toBe('ready');
    expect(second.getSnapshot().records.length).toBeGreaterThan(0);
    expect(second.getSnapshot().historyError).toBe('wire schema changed');
    second.dispose();
  });

  it('keeps the conversation and sending available when older-page access is denied', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    transport.readOlder = async () => { throw new AuthorizationError('Older history is not authorized.'); };

    await runtime.loadOlder();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().historyError).toBe('Older history is not authorized.');
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    const id = runtime.send('The visible conversation can still send.')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
      .toMatchObject({ status: 'accepted' }));
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('preserves same-principal send recovery state when an older page becomes unsupported', async () => {
    const transport = new ControlledTransport();
    const pendingAck = deferred<HumanSendResult>();
    let attempt = 0;
    transport.nextSend = async () => ++attempt === 1 ? { outcome: 'accepted' } : pendingAck.promise;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const acceptedId = runtime.send('known accepted')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    const pendingId = runtime.send('  exact pending text  ')!;
    expect(transport.submissions).toHaveLength(2);
    transport.readOlder = async () => { throw new UnsupportedTargetError('history schema changed'); };
    await runtime.loadOlder();
    const state = runtime.getSnapshot();
    expect(state.status).toBe('ready');
    expect(state.historyError).toBe('history schema changed');
    expect(state.sends).toEqual([
      expect.objectContaining({ clientMessageId: acceptedId, content: 'known accepted', status: 'accepted' }),
      expect.objectContaining({ clientMessageId: pendingId, content: '  exact pending text  ',
        sessionKey, deviceId: 'device', status: 'pending' }),
    ]);
    expect(runtime.send('new send')).toBeTruthy();
    await runtime.retrySend(pendingId);
    pendingAck.resolve({ outcome: 'accepted' });
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[1].status).toBe('accepted'));
    expect(transport.submissions).toHaveLength(3);
    runtime.dispose();
  });

  it('keeps ack, canonical reconciliation, refusal, uncertainty and exact retry identity distinct', async () => {
    const transport = new ControlledTransport();
    const ack = deferred<HumanSendResult>();
    transport.nextSend = async () => ack.promise;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const id = runtime.send('  exact text  ')!;
    expect(id.startsWith('c_')).toBe(true);
    expect(runtime.getSnapshot().sends[0].status).toBe('pending');
    ack.resolve({ outcome: 'accepted' });
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(false);
    transport.emit(message(9, { clientMessageId: id, deviceId: 'device', content: '  exact text  ', role: 'user' }));
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(true);
    expect(runtime.getSnapshot().records.filter((row) => row.id === 'm9')).toHaveLength(1);

    transport.nextSend = async () => ({ outcome: 'refused', reason: 'not allowed' });
    const refused = runtime.send('refused')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === refused)?.status).toBe('failed'));
    transport.nextSend = async () => ({ outcome: 'accepted' });
    await runtime.retrySend(refused);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === refused)?.status).toBe('accepted'));
    const refusalAttempts = transport.submissions.filter((submission) => submission.clientMessageId === refused);
    expect(refusalAttempts).toHaveLength(2);
    expect(refusalAttempts[1]).toEqual(refusalAttempts[0]);

    transport.nextSend = async () => ({ outcome: 'uncertain', reason: 'connection-closed-before-acknowledgement' });
    const uncertain = runtime.send('retry unchanged')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === uncertain)?.status).toBe('uncertain'));
    transport.nextSend = async () => ({ outcome: 'accepted' });
    await runtime.retrySend(uncertain);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === uncertain)?.status).toBe('accepted'));
    const attempts = transport.submissions.filter((submission) => submission.clientMessageId === uncertain);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    runtime.dispose();
  });

  it('reconciles an accepted REST send only with the message ID returned by Gateway', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => ({ outcome: 'accepted', messageId: 'm_named' });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();

    const id = runtime.send('one REST send')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
      status: 'accepted', acceptedMessageId: 'm_named', reconciled: false,
    }));
    transport.emit(message(9, { id: 'm_other', clientMessageId: id, deviceId: 'device',
      content: 'one REST send', role: 'user' }));
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(false);
    transport.emit(message(10, { id: 'm_named', clientMessageId: id, deviceId: 'device',
      content: 'one REST send', role: 'user' }));

    expect(runtime.getSnapshot().sends[0]).toMatchObject({
      status: 'accepted', acceptedMessageId: 'm_named', reconciled: true,
    });
    runtime.dispose();
  });

  it('keeps a failed older cursor and its error through a successful rebuild until the retry settles', async () => {
    const transport = new ControlledTransport();
    const originalRead = transport.readOlder;
    const readOlder = vi.spyOn(transport, 'readOlder');
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      transport.olderFailures.push(new Error('Earlier page request failed'));
      await runtime.loadOlder();
      const failedCursor = readOlder.mock.calls[0][1];

      await runtime.rebuild({ restart: true });
      expect(runtime.getSnapshot().historyError).toBe('Earlier page request failed');

      const olderGate = deferred<void>();
      readOlder.mockImplementationOnce(async (key, before) => {
        await olderGate.promise;
        return originalRead(key, before);
      });
      const retry = runtime.loadOlder();
      expect(readOlder.mock.calls.at(-1)?.[1]).toBe(failedCursor);
      expect(runtime.getSnapshot()).toMatchObject({ historyError: 'Earlier page request failed', loadingOlder: true });
      olderGate.resolve();
      await retry;
      expect(runtime.getSnapshot().historyError).toBeUndefined();
      expect(runtime.getSnapshot().records.some(record => record.seq === 4)).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it('reconciles a late accepted message before an explicit uncertain-send retry', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => ({ outcome: 'uncertain', reason: 'connection-closed-before-acknowledgement' });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();

    const id = runtime.send('accepted after the socket closed')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'uncertain', reconciled: false }));
    const sent = transport.submissions[0];
    transport.rows.push(message(9, { clientMessageId: id, deviceId: transport.identity.deviceId,
      content: sent.content, role: 'user' }));

    await runtime.retrySend(id);

    expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
      .toMatchObject({ status: 'accepted', reconciled: true });
    expect(transport.submissions.filter((submission) => submission.clientMessageId === id)).toHaveLength(1);
    expect(runtime.getSnapshot().records.filter((record) => record.kind === 'message' && record.clientMessageId === id))
      .toHaveLength(1);
    runtime.dispose();
  });

  it('retries the same Gateway send key after acceptance with a dropped response and a stale history read', async () => {
    const transport = new ControlledTransport();
    const gatewayMessages = new Map<string, ConversationRecord>();
    transport.nextSend = async submission => {
      const key = JSON.stringify([submission.sessionKey, submission.deviceId, submission.clientMessageId]);
      const existing = gatewayMessages.get(key);
      if (!existing) {
        gatewayMessages.set(key, message(9, { id: 'm_accepted', clientMessageId: submission.clientMessageId,
          deviceId: submission.deviceId, content: submission.content, role: 'user' }));
        return { outcome: 'uncertain', reason: 'unknown outcome' };
      }
      return { outcome: 'accepted', messageId: existing.id };
    };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await runtime.rebuild();
      const id = runtime.send('accepted once')!;
      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
        status: 'uncertain', content: 'accepted once',
      }));
      await runtime.retrySend(id);
      expect(transport.submissions).toHaveLength(2);
      expect(transport.submissions[1]).toEqual(transport.submissions[0]);
      expect(gatewayMessages.size).toBe(1);
      transport.emit([...gatewayMessages.values()][0]);
      expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'accepted', reconciled: true });
      expect(runtime.getSnapshot().records.filter(row => row.id === 'm_accepted')).toHaveLength(1);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps an unconfirmed connection failure ghosted instead of treating it as a refusal', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => { throw new Error('connection timed out'); };
    const noReaskProfile = { ...profile, capabilities: { ...capabilities, humanSendDedupe: false } };
    const runtime = createTightbeamAdapter(transport, noReaskProfile).open(sessionKey);
    await runtime.rebuild();
    const signals: unknown[] = [];
    const id = runtime.send('uncertain connection')!;
    runtime.observeHostSend(id, (signal) => signals.push(signal));

    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
      .toMatchObject({ status: 'uncertain' }));
    expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id)?.status).not.toBe('failed');
    expect(signals).toEqual([{ kind: 'uncertain', reason: 'ack-lost' }]);
    expect(transport.submissions.filter((submission) => submission.clientMessageId === id)).toHaveLength(1);
    runtime.dispose();
  });

  it('reconciles a host retry from canonical history when session details are unavailable', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().session).toMatchObject({
      sessionKey, displayName: 'Fixture agent',
    });

    const clientMessageId = 'c_018f1a62-7c73-4c7d-8c05-e53d5c542a07';
    const content = 'A host-composed prompt';
    transport.rows.push(message(9, {
      role: 'user', sender: 'user:person', deviceId: transport.identity.deviceId,
      clientMessageId, content,
    }));
    transport.readSession = async () => {
      throw new Error('Session details are temporarily unavailable.');
    };

    const outcomes: string[] = [];
    runtime.observeHostSend(clientMessageId, signal => outcomes.push(signal.kind));
    runtime.retryHostSend(clientMessageId, content, { lifetimeId: 'host-page', attempt: 1 });

    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
      clientMessageId, content, status: 'accepted', reconciled: true,
    }));
    expect(outcomes).toContain('reconciled');
    expect(runtime.getSnapshot().records.some(record => record.kind === 'message' &&
      record.sessionKey === sessionKey && record.deviceId === transport.identity.deviceId &&
      record.clientMessageId === clientMessageId)).toBe(true);
    expect(transport.submissions).toHaveLength(0);
    runtime.dispose();
  });

  it('keeps the conversation available when canonical send reconciliation cannot read history', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    transport.readTail = async () => { throw new AuthorizationError('History refresh is not authorized.'); };

    await expect(runtime.refreshHostSend('c_018f1a62-7c73-4c7d-8c05-e53d5c542a07')).resolves.toBe('unavailable');
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    const id = runtime.send('Sending stays available when reconciliation is not.')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
      .toMatchObject({ status: 'accepted' }));
    runtime.dispose();
  });

  it('re-asks after an ambiguous send result with the exact same ID and content', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => transport.submissions.length === 1
      ? { outcome: 'retryable', reason: 'socket closed before acknowledgement' }
      : { outcome: 'accepted' };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();

    const id = runtime.send('  exact content  ')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
    const attempts = transport.submissions.filter((submission) => submission.clientMessageId === id);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ clientMessageId: id,
      content: '  exact content  ', status: 'accepted' });
    runtime.dispose();
  });

  it('keeps re-asking after reconnect failure until the same submission is acknowledged', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => transport.submissions.length === 1
      ? { outcome: 'retryable', reason: 'socket closed before acknowledgement' }
      : transport.submissions.length === 2
        ? { outcome: 'unreachable', reason: 'Not connected to the server.' }
        : { outcome: 'accepted' };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    vi.useFakeTimers();
    try {
      const id = 'c_018f1a62-7c73-4c7d-8c05-e53d5c542a07';
      const signals: unknown[] = [];
      runtime.observeHostSend(id, (signal) => signals.push(signal));
      runtime.send('  same retry content  ', id, { lifetimeId: 'test-lifetime', attempt: 1 });
      await Promise.resolve();
      await Promise.resolve();
      expect(transport.submissions).toHaveLength(1);
      expect(runtime.getSnapshot().sends[0]).toMatchObject({ clientMessageId: id, status: 'pending' });

      await vi.advanceTimersByTimeAsync(249);
      expect(transport.submissions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.submissions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(499);
      expect(transport.submissions).toHaveLength(2);
      expect(runtime.getSnapshot().sends[0]).toMatchObject({
        clientMessageId: id, content: '  same retry content  ', status: 'pending',
      });
      expect(signals).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
        clientMessageId: id, content: '  same retry content  ', status: 'accepted',
      }));
      const attempts = transport.submissions.filter((submission) => submission.clientMessageId === id);
      expect(attempts).toHaveLength(3);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(attempts[2]).toEqual(attempts[0]);
      expect(signals).toEqual([{ kind: 'accepted' }]);
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps a send unconfirmed when a re-ask after a database timeout is refused', async () => {
    const transport = new ControlledTransport();
    const answers: HumanSendResult[] = [
      { outcome: 'retryable', reason: 'db_timeout' },
      { outcome: 'refused', reason: 'client_message_conflict' },
    ];
    transport.nextSend = async () => answers.shift()!;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    vi.useFakeTimers();
    try {
      const id = runtime.send('Sample image upload')!;
      const signals: unknown[] = [];
      runtime.observeHostSend(id, (signal) => signals.push(signal));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.submissions).toHaveLength(2);
      expect(transport.submissions[1]).toEqual(transport.submissions[0]);
      // The first attempt may have been recorded, so the later refusal must not say it was not sent.
      expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id)).toMatchObject({
        status: 'uncertain', reason: 'db_timeout', reconciled: false,
      });
      expect(signals).toEqual([{ kind: 'uncertain', reason: 'ack-lost' }]);
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('still reports a refusal with no earlier unconfirmed attempt as not sent', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => ({ outcome: 'refused', reason: 'invalid_message' });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    try {
      const id = runtime.send('Sample image upload')!;
      const signals: unknown[] = [];
      runtime.observeHostSend(id, (signal) => signals.push(signal));
      await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id))
        .toMatchObject({ status: 'failed', reason: 'invalid_message' }));
      expect(transport.submissions).toHaveLength(1);
      expect(signals).toEqual([{ kind: 'failed', reason: 'refused', detail: 'invalid_message' }]);
    } finally {
      runtime.dispose();
    }
  });

  it('ends repeated connection failures as uncertain after a bounded number of exact retries', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => ({ outcome: 'unreachable', reason: 'Not connected to the server.' });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    vi.useFakeTimers();
    try {
      const id = runtime.send('Keep the full draft while delivery is unconfirmed')!;
      const signals: unknown[] = [];
      runtime.observeHostSend(id, (signal) => signals.push(signal));
      expect(transport.submissions).toHaveLength(1);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(250);
      expect(transport.submissions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(0);

      expect(transport.submissions).toHaveLength(3);
      expect(transport.submissions[1]).toEqual(transport.submissions[0]);
      expect(transport.submissions[2]).toEqual(transport.submissions[0]);
      expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === id)).toMatchObject({
        content: 'Keep the full draft while delivery is unconfirmed', status: 'uncertain',
        reason: 'connection-unconfirmed', reconciled: false,
      });
      expect(signals).toEqual([{ kind: 'uncertain', reason: 'ack-lost' }]);
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps the transcript usable when history cannot prove a safe send retry', async () => {
    const transport = new ControlledTransport();
    const firstSend = deferred<HumanSendResult>();
    transport.nextSend = () => firstSend.promise;
    const noRetryProfile = { ...profile, capabilities: { ...capabilities, humanSendDedupe: false } };
    const runtime = createTightbeamAdapter(transport, noRetryProfile).open(sessionKey);
    await runtime.rebuild();

    const id = runtime.send('  ambiguous after target change  ')!;
    const signals: unknown[] = [];
    runtime.observeHostSend(id, (signal) => signals.push(signal));
    transport.readOlder = async () => { throw new UnsupportedTargetError('target changed during send'); };
    await runtime.loadOlder();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().historyError).toBe('target changed during send');

    firstSend.resolve({ outcome: 'retryable', reason: 'socket closed before acknowledgement' });
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
      clientMessageId: id, content: '  ambiguous after target change  ',
      status: 'uncertain', reason: 'retry-unavailable',
    }));
    expect(transport.submissions).toHaveLength(1);
    expect(signals).toEqual([{ kind: 'uncertain', reason: 'ack-lost' }]);
    expect(runtime.send('still send')).toBeTruthy();
    runtime.dispose();
  });

  it('keeps an in-flight send pending and accepts its late ack across live-stream doubt and rebuild', async () => {
    const transport = new ControlledTransport();
    const acknowledgement = deferred<HumanSendResult>();
    transport.nextSend = () => acknowledgement.promise;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();

    const id = runtime.send('slow acknowledgement')!;
    const sendSignal = transport.sendSignals[0];
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ clientMessageId: id, status: 'pending' });
    transport.doubt();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'pending' });
    expect(sendSignal.aborted).toBe(false);

    await runtime.rebuild();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(sendSignal.aborted).toBe(false);
    acknowledgement.resolve({ outcome: 'accepted' });
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'accepted' }));
    expect(transport.submissions.filter((submission) => submission.clientMessageId === id)).toHaveLength(1);
    runtime.dispose();
  });

  it('keeps an initial connection failure nonterminal and re-asks with the same submission when connected', async () => {
    const transport = new ControlledTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();

    transport.nextSend = async () => ({ outcome: 'refused', reason: 'not allowed' });
    const refused = runtime.send('refused')!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === refused))
      .toMatchObject({ status: 'failed', reason: 'not allowed' }));
    expect(transport.submissions.filter((submission) => submission.clientMessageId === refused)).toHaveLength(1);

    const firstConnection = deferred<HumanSendResult>();
    const reconnectAck = deferred<HumanSendResult>();
    transport.nextSend = async () => {
      const offlineAttempts = transport.submissions.filter((submission) => submission.content === 'offline').length;
      return offlineAttempts === 1 ? firstConnection.promise : reconnectAck.promise;
    };
    const offline = runtime.send('offline')!;
    const signals: unknown[] = [];
    runtime.observeHostSend(offline, (signal) => signals.push(signal));
    await vi.waitFor(() => expect(transport.submissions.filter((submission) => submission.clientMessageId === offline))
      .toHaveLength(1));
    vi.useFakeTimers();
    try {
      firstConnection.resolve({ outcome: 'unreachable', reason: 'Not connected to the server.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === offline))
        .toMatchObject({ status: 'pending', reason: 'unreachable' });
      expect(signals).toEqual([]);
      const original = transport.submissions.find((submission) => submission.clientMessageId === offline)!;

      await vi.advanceTimersByTimeAsync(249);
      expect(transport.submissions.filter((submission) => submission.clientMessageId === offline)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const attempts = transport.submissions.filter((submission) => submission.clientMessageId === offline);
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(original);
      expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === offline))
        .toMatchObject({ status: 'pending', reason: undefined });

      reconnectAck.resolve({ outcome: 'accepted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getSnapshot().sends.find((send) => send.clientMessageId === offline))
        .toMatchObject({ status: 'accepted' });
      expect(signals).toEqual([{ kind: 'accepted' }]);
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects late work and clears old principal data after identity change', async () => {
    const transport = new ControlledTransport();
    const pending = deferred<HumanSendResult>();
    transport.nextSend = async () => pending.promise;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const id = runtime.send('private')!;
    transport.identity = { principalKey: 'different-person', deviceId: 'other-device' };
    await runtime.loadOlder();
    expect(runtime.getSnapshot().status).toBe('unauthorized');
    expect(runtime.getSnapshot().records).toHaveLength(0);
    pending.resolve({ outcome: 'accepted' });
    await settle();
    // The reader's own unconfirmed text stays, with its Restore action; a late reply changes nothing.
    expect(runtime.getSnapshot().sends).toMatchObject([{ clientMessageId: id, content: 'private', status: 'uncertain' }]);
    expect(transport.closed).toBeGreaterThan(0);
    runtime.dispose();
  });

  it('hides cached conversation when the human send transport reports authorization loss', async () => {
    const transport = new ControlledTransport();
    transport.nextSend = async () => { throw new AuthorizationError('human access revoked'); };
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    const id = runtime.send('private');
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('unauthorized'));
    expect(runtime.getSnapshot().records).toHaveLength(0);
    expect(runtime.getSnapshot().sends).toMatchObject([
      { clientMessageId: id, content: 'private', status: 'failed', reason: 'human access revoked' }]);
    runtime.dispose();
  });

  it.each(['pending', 'uncertain'] as const)('keeps the text of a %s send when rereading history loses authorization', async (status) => {
    const transport = new ControlledTransport();
    transport.nextSend = status === 'pending' ? () => new Promise<never>(() => {})
      : async () => ({ outcome: 'uncertain', reason: 'Socket dropped' });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await runtime.rebuild();
    const id = runtime.send('still mine');
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe(status));
    // A rebuild rereads either the newest page or the rows after the held cursor; refuse both.
    transport.readTail = transport.readAfter = async () => { throw new AuthorizationError('History is not authorized.'); };
    await runtime.rebuild();
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('unauthorized'));
    expect(runtime.getSnapshot().sends).toMatchObject([{ clientMessageId: id, content: 'still mine', status: 'uncertain' }]);
    runtime.dispose();
  });
});

function visibleTools(state: RuntimeState): ToolCallRecord[] {
  return [...indexValues(state.toolCallIndex)].flatMap(group => [...indexValues(group)]);
}

describe('optional tool history and live category', () => {
  const call = (id: string, anchor: number, patch: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
    id, seq: anchor, sessionKey, turnSeq: 1, afterMessageSeq: anchor, harnessToolCallId: id,
    title: 'Read source', kind: 'read', toolName: 'read_file', status: 'in_progress',
    rawInput: {}, rawOutput: null, content: null, truncated: [], startedAt: 1000, endedAt: null, rowVersion: 1, ...patch,
  });
  class ToolsTransport extends ControlledTransport {
    toolCallbacks?: ChangeCallbacks;
    toolClosed = 0;
    toolOpens = 0;
    toolReady = false;
    toolReadyGate?: ReturnType<typeof deferred<void>>;
    toolReadGate?: ReturnType<typeof deferred<void>>;
    ranges: ToolCallRange[] = [];
    calls = [call('tc_old', 3), call('tc_tail', 8)];
    toolHook?: () => void;
    toolError?: Error;
    openToolChanges = async (_key: string, callbacks: ChangeCallbacks) => {
      this.toolOpens++;
      this.toolCallbacks = callbacks;
      if (this.toolReadyGate) await this.toolReadyGate.promise;
      this.toolReady = true;
      return { close: () => { this.toolClosed++; if (this.toolCallbacks === callbacks) this.toolCallbacks = undefined; } };
    };
    readToolCalls = async (_key: string, range: ToolCallRange) => {
      expect(this.toolCallbacks).toBeDefined();
      expect(this.toolReady).toBe(true);
      this.ranges.push(range);
      await this.toolReadGate?.promise;
      const rows = this.calls.filter(call => call.afterMessageSeq >= range.fromInclusive &&
        (range.toExclusive === undefined || call.afterMessageSeq < range.toExclusive));
      this.toolHook?.();
      if (this.toolError) throw this.toolError;
      return rows;
    };
  }

  it('shows tool history by default, pages it by message anchors, and stops all tool reads while toggled off', async () => {
    const transport = new ToolsTransport();
    transport.toolHook = () => transport.toolCallbacks?.onNotice({ operation: 'tool',
      tool: call('tc_tail', 8, { status: 'completed', rowVersion: 2, endedAt: 2000, rawOutput: 'done' }) });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(transport.toolOpens).toBe(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(runtime.getSnapshot().toolCallsEnabled).toBe(true);
    expect(transport.ranges[0]).toEqual({ fromInclusive: 6 });
    expect(visibleTools(runtime.getSnapshot())).toMatchObject([{ id: 'tc_tail', status: 'completed' }]);
    await runtime.loadOlder();
    expect(transport.ranges[1]).toEqual({ fromInclusive: 3, toExclusive: 6 });
    expect(visibleTools(runtime.getSnapshot()).map(call => call.id)).toEqual(['tc_old', 'tc_tail']);
    runtime.setToolCallsEnabled!(false);
    expect(transport.toolCallbacks).toBeUndefined();
    expect(transport.toolClosed).toBe(1);
    expect(visibleTools(runtime.getSnapshot())).toEqual([]);
    expect(transport.closed).toBe(0);
    transport.emit(message(9));
    expect(runtime.getSnapshot().records.at(-1)?.id).toBe('m9');
    transport.calls.push(call('tc_while_off', 9));

    const toolReadsBeforeDisabledRebuild = transport.ranges.length;
    await runtime.rebuild();
    expect(transport.toolOpens).toBe(1);
    expect(transport.ranges).toHaveLength(toolReadsBeforeDisabledRebuild);
    const mainReadsAfterDisabledRebuild = transport.readAfterCalls.length;

    runtime.setToolCallsEnabled!(true);
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(visibleTools(runtime.getSnapshot()).at(-1)?.id).toBe('tc_while_off');
    expect(transport.toolOpens).toBe(2);
    expect(transport.readAfterCalls).toHaveLength(mainReadsAfterDisabledRebuild);
    transport.rows.push(message(9));
    await runtime.rebuild();
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(visibleTools(runtime.getSnapshot()).at(-1)?.id).toBe('tc_while_off');
    expect(transport.toolOpens).toBe(3);
    expect(transport.readAfterCalls).toHaveLength(mainReadsAfterDisabledRebuild + 1);
    runtime.dispose();
  });

  it('continues tool-row history when the prefix subscription also delivers tool turn events', async () => {
    const transport = new ToolsTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      transport.toolReadGate = deferred<void>();
      await vi.waitFor(() => expect(transport.ranges).toHaveLength(1));
      const initialRecords = runtime.getSnapshot().records;
      const live = call('tc_tail', 8, { rowVersion: 2, status: 'completed' });
      const callbacks = transport.toolCallbacks!;
      const turnEvent = {
        id: 'tool-end', sessionKey, turnSeq: 1, turnEventSeq: 2, kind: 'tool.ended' as const,
        messageId: null, toolCallId: live.id, content: null, toolCall: live, rowVersion: 1,
      };
      callbacks.onNotice({ operation: 'tool', tool: live });
      callbacks.onNotice({ operation: 'turn-event', event: turnEvent });
      transport.toolReadGate.resolve();
      await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
      expect(runtime.getSnapshot().toolCallsError).toBeUndefined();
      expect(visibleTools(runtime.getSnapshot())).toMatchObject([{ id: live.id, rowVersion: 2 }]);

      callbacks.onNotice({ operation: 'turn-event', event: turnEvent });
      expect(runtime.getSnapshot().toolCallsError).toBeUndefined();
      expect(runtime.getSnapshot().records).toBe(initialRecords);
      expect(transport.toolOpens).toBe(1);
      expect(transport.toolClosed).toBe(0);
      expect(transport.ranges).toHaveLength(1);
    } finally {
      runtime.dispose();
    }
  });

  it('retains tool rows and exposes real feed and retry failures until a fresh read succeeds', async () => {
    const transport = new ToolsTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    try {
      await vi.waitFor(() => expect(visibleTools(runtime.getSnapshot())).toHaveLength(1));
      const initialRecords = runtime.getSnapshot().records;
      transport.toolCallbacks!.onDoubt('Firehose sequence gap or regression.');
      expect(runtime.getSnapshot().toolCallsError).toBe('Firehose sequence gap or regression.');
      transport.toolError = new Error('Tool history read failed.');
      await runtime.retryToolCalls!();
      expect(runtime.getSnapshot().toolCallsError).toBe('Tool history read failed.');
      expect(visibleTools(runtime.getSnapshot())).toMatchObject([{ id: 'tc_tail' }]);
      expect(transport.toolOpens).toBe(2);

      transport.toolError = undefined;
      await runtime.retryToolCalls!();
      expect(runtime.getSnapshot().toolCallsError).toBeUndefined();
      expect(visibleTools(runtime.getSnapshot())).toMatchObject([{ id: 'tc_tail' }]);
      expect(runtime.getSnapshot().records).toBe(initialRecords);
      expect(transport.toolOpens).toBe(3);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps shown tool rows while an optional history refresh is pending or unavailable', async () => {
    const transport = new ToolsTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    const shown = visibleTools(runtime.getSnapshot());
    expect(shown.map(call => call.id)).toEqual(['tc_tail']);

    transport.calls = [call('tc_replacement', 8)];
    transport.toolReadGate = deferred<void>();
    transport.toolError = new Error('Tool history is unavailable.');
    runtime.retryToolCalls!();
    await vi.waitFor(() => expect(transport.ranges).toHaveLength(2));

    expect(runtime.getSnapshot().toolCallsLoading).toBe(false);
    expect(visibleTools(runtime.getSnapshot())).toEqual(shown);
    transport.toolCallbacks?.onNotice({ operation: 'tool', tool: call('tc_live', 8, { seq: 9 }) });
    transport.toolReadGate.resolve();
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsError).toBe('Tool history is unavailable.'));
    expect(new Set(visibleTools(runtime.getSnapshot()).map(call => call.id))).toEqual(new Set(['tc_tail', 'tc_live']));

    transport.toolReadGate = undefined;
    transport.toolError = undefined;
    runtime.retryToolCalls!();
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsError).toBeUndefined());
    expect(visibleTools(runtime.getSnapshot()).map(call => call.id)).toEqual(['tc_replacement']);
    runtime.dispose();
  });

  it('keeps the live tool feed without a history error when the history collection is absent', async () => {
    const transport = new ToolsTransport();
    transport.toolError = new ToolHistoryUnavailableError('Tool history is unavailable.');
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(transport.ranges).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));

    expect(runtime.getSnapshot()).toMatchObject({ status: 'ready', toolCallsEnabled: true });
    expect(runtime.getSnapshot().records.length).toBeGreaterThan(0);
    expect(runtime.getSnapshot().toolCallsError).toBeUndefined();
    expect(transport.toolClosed).toBe(0);
    expect(transport.toolCallbacks).toBeDefined();

    runtime.retryToolCalls!();
    await vi.waitFor(() => expect(transport.toolOpens).toBe(2));
    expect(transport.ranges).toHaveLength(1);
    expect(runtime.getSnapshot().toolCallsError).toBeUndefined();
    transport.toolCallbacks?.onNotice({ operation: 'tool', tool: call('tc_live_only', 8) });
    expect(visibleTools(runtime.getSnapshot()).map(tool => tool.id)).toEqual(['tc_live_only']);
    runtime.dispose();
  });

  it('waits for tool subscription readiness before reading an older slice', async () => {
    const transport = new ToolsTransport();
    transport.toolReadyGate = deferred<void>();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    runtime.setToolCallsEnabled!(true);
    await vi.waitFor(() => expect(transport.toolOpens).toBe(1));
    const older = runtime.loadOlder();
    expect(transport.ranges).toEqual([]);
    transport.toolReadyGate.resolve();
    await older;
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(visibleTools(runtime.getSnapshot()).map(call => call.id)).toEqual(['tc_old', 'tc_tail']);
    runtime.dispose();
  });

  it('updates a large retained tool history without revisiting its accumulated records', async () => {
    const transport = new ToolsTransport();
    let inspected = 0;
    transport.calls = Array.from({ length: 5000 }, (_, index) => {
      const record = call('tc_' + index, 8, { seq: index + 1 });
      return { ...record, get seq() { inspected++; return index + 1; },
        get afterMessageSeq() { inspected++; return 8; } };
    });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    runtime.setToolCallsEnabled!(true);
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    inspected = 0;
    for (let index = 0; index < 100; index++) {
      transport.toolCallbacks?.onNotice({ operation: 'tool', tool: call('tc_' + index, 8,
        { seq: index + 1, rowVersion: 2, status: 'completed', endedAt: 2000 }) });
      transport.toolCallbacks?.onNotice({ operation: 'tool', tool: call('tc_new_' + index, 8, { seq: 5001 + index }) });
    }
    expect(inspected).toBeLessThan(1000);
    const retained = visibleTools(runtime.getSnapshot());
    expect(retained).toHaveLength(5100);
    expect(retained[0].status).toBe('completed');
    expect(retained.at(-1)?.id).toBe('tc_new_99');
    runtime.dispose();
  });

  it('keeps conversation available on tool failure and removes captions only through their own turn lifecycle', async () => {
    const transport = new ToolsTransport();
    transport.toolError = new AuthorizationError('Tool history is not authorized.');
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    runtime.setToolCallsEnabled!(true);
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsError).toContain('not authorized'));
    expect(runtime.getSnapshot().status).toBe('ready');
    transport.toolError = undefined;
    runtime.retryToolCalls!();
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsError).toBeUndefined());
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    transport.toolCallbacks?.onAuthorizationLost?.('Tool updates are not authorized.');
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsError).toBe('Tool updates are not authorized.'));
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.retryToolCalls!();
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsError).toBeUndefined());
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    transport.callbacks?.onNotice({ operation: 'turn', turn: { seq: 1, sessionKey, status: 'completed', origin: 'user:person', raw: {} } });
    expect(visibleTools(runtime.getSnapshot())[0].status).toBe('in_progress');
    runtime.dispose();
    expect(transport.toolCallbacks).toBeUndefined();
  });
});

it('rebuilds record-event history after feed recovery, merges overlap and keeps a failed event read separate from sending', async () => {
  const transport = new ControlledTransport();
  const occurrence = { eventId: 'work_item.filed:example', sessionKey, kind: 'work_item.filed', at: 100,
    record: { type: 'work item', id: 'example', detail: '/api/work-items/example' },
    actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] };
  let reads = 0;
  let missing = false;
  let fail = false;
  const extended: ChatTransport = Object.assign(transport, { readRecordEvents: async () => {
    reads++;
    if (fail) throw new Error('Optional activity endpoint unavailable');
    return { items: missing ? [occurrence, { ...occurrence, eventId: 'assignment.opened:later', kind: 'assignment.opened', at: 200 }]
      : [occurrence], oldestCursor: null, hasOlder: false };
  } });
  const runtime = createTightbeamAdapter(extended, profile).open(sessionKey);
  await vi.waitFor(() => expect(runtime.getSnapshot().recordEvents).toHaveLength(1));
  transport.callbacks!.onNotice({ operation: 'record-event', event: occurrence });
  expect(runtime.getSnapshot().recordEvents).toHaveLength(1);
  missing = true;
  transport.doubt();
  await runtime.rebuild({ restart: true });
  await vi.waitFor(() => expect(runtime.getSnapshot().recordEvents).toHaveLength(2));
  expect(reads).toBeGreaterThan(1);
  fail = true;
  runtime.retryRecordEvents!();
  await vi.waitFor(() => expect(runtime.getSnapshot().recordEventsError).toContain('unavailable'));
  expect(runtime.getSnapshot().status).toBe('ready');
  expect(runtime.send('ordinary message')).not.toBeNull();
  runtime.dispose();
});

it('reports optional history to retry work without delaying rebuild completion', async () => {
  const transport = new ControlledTransport();
  const activity = vi.fn(async () => ({ items: [], oldestCursor: null, hasOlder: false }));
  const runtime = createTightbeamAdapter(Object.assign(transport, { readRecordEvents: activity }), profile).open(sessionKey);
  try {
    await runtime.rebuild();
    const gate = deferred<void>();
    activity.mockImplementationOnce(async () => {
      await gate.promise;
      return { items: [], oldestCursor: null, hasOlder: false };
    });
    let settled = false;
    const retryWork: Promise<unknown>[] = [];
    await runtime.rebuild({ restart: true, retryWork });
    const work = Promise.allSettled(retryWork).then(() => { settled = true; });
    expect(runtime.getSnapshot().recordEventsLoading).toBe(true);
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.resolve();
    await work;
    expect(runtime.getSnapshot().recordEventsLoading).toBe(false);
  } finally {
    runtime.dispose();
  }
});

it('keeps retry work pending while the feed opening is held after a failed session read', async () => {
  const transport = new ControlledTransport();
  const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
  try {
    await runtime.rebuild();
    transport.readyGate = deferred<void>();
    transport.readSessionHook = () => { throw new Error('Session unavailable'); };
    let settled = false;
    const retryWork: Promise<unknown>[] = [];
    await runtime.rebuild({ restart: true, retryWork });
    const work = Promise.allSettled(retryWork).then(() => { settled = true; });
    await vi.waitFor(() => expect(runtime.getSnapshot().sessionError).toBe('Session unavailable'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    transport.readyGate.resolve();
    await work;
    expect(settled).toBe(true);
  } finally {
    runtime.dispose();
  }
});

it('requests newest activity once when rebuilding a failed session with a recovered feed', async () => {
  const transport = new ControlledTransport();
  const activity = vi.fn(async () => ({ items: [], oldestCursor: null, hasOlder: false }));
  activity.mockRejectedValueOnce(new Error('Activity unavailable'));
  transport.readSessionHook = call => {
    if (call === 1) throw new Error('Session unavailable');
  };
  const runtime = createTightbeamAdapter(Object.assign(transport, { readRecordEvents: activity }), profile).open(sessionKey);
  try {
    await runtime.rebuild();
    await vi.waitFor(() => expect(runtime.getSnapshot()).toMatchObject({
      sessionError: 'Session unavailable', recordEventsError: 'Activity unavailable',
    }));
    expect(activity).toHaveBeenCalledTimes(1);

    await runtime.rebuild({ restart: true });
    await vi.waitFor(() => expect(runtime.getSnapshot().recordEventsError).toBeUndefined());
    expect(runtime.getSnapshot().sessionError).toBeUndefined();
    expect(activity).toHaveBeenCalledTimes(2);
  } finally {
    runtime.dispose();
  }
});

it.each([true, false])('shows events and stays ready while the one filed titles read is pending (succeeds: %s)', async succeeds => {
  const transport = new ControlledTransport();
  const occurrences = ['a', 'b', 'c'].map((id, index) => ({ eventId: `work_item.filed:${id}`, sessionKey, kind: 'work_item.filed',
    at: 100 + index, record: { type: 'work-item', id, workItemId: id, detail: '/api/work-items/' + id },
    actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] }));
  const gates: Array<ReturnType<typeof deferred<boolean>>> = [];
  const extended: ChatTransport = Object.assign(transport, {
    readRecordEvents: async () => ({ items: occurrences, oldestCursor: null, hasOlder: false }),
    readFiledWorkItems: async () => {
      const gate = deferred<boolean>();
      gates.push(gate);
      if (!await gate.promise) throw new Error('slow read failed');
      return { oldestCursor: null, hasOlder: false, items: occurrences.map(row => ({ id: row.record.id, title: 'Title ' + row.record.id,
        state: 'open', started: false, holders: [], failReason: null, createdAt: row.at, rowVersion: 1 })) };
    } });
  const runtime = createTightbeamAdapter(extended, profile).open(sessionKey);
  await vi.waitFor(() => expect(runtime.getSnapshot().recordEvents).toHaveLength(3));
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  expect(runtime.getSnapshot()).toMatchObject({ status: 'ready', recordEventsLoading: false });
  expect(runtime.getSnapshot().workItems).toBeUndefined();
  gates[0].resolve(succeeds);
  if (succeeds) await vi.waitFor(() => expect(runtime.getSnapshot().workItems?.get('c')?.title).toBe('Title c'));
  else await new Promise(resolve => setTimeout(resolve, 20));
  expect(runtime.getSnapshot()).toMatchObject({ status: 'ready', recordEventsError: undefined });
  if (!succeeds) expect(runtime.getSnapshot().workItems).toBeUndefined();
  expect(gates).toHaveLength(1);
  runtime.dispose();
});

it('keeps today\'s wording and makes at most one title read per settled load when the filed-items read keeps failing (HTTP 500)', async () => {
  const transport = new ControlledTransport();
  const filed = (n: number) => ({ eventId: `work_item.filed:wi_${n}`, sessionKey, kind: 'work_item.filed', at: n,
    record: { type: 'work-item', id: `wi_${n}`, workItemId: `wi_${n}`, detail: `/api/work-items/wi_${n}` },
    actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] });
  let titleReads = 0;
  const extended: ChatTransport = Object.assign(transport, {
    readRecordEvents: async (_key: string, before: string | undefined) => before
      ? { items: [97, 98, 99].map(filed), oldestCursor: null, hasOlder: false }
      : { items: [100, 101, 102].map(filed), oldestCursor: 'older-record-events', hasOlder: true },
    // The Gateway's recorded-merge failure: the list route answers 500, which the transport raises as an error.
    readFiledWorkItems: async () => { titleReads++; throw new Error('Tightbeam REST request failed with HTTP 500.'); },
  });
  const runtime = createTightbeamAdapter(extended, profile).open(sessionKey);
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  await vi.waitFor(() => expect(runtime.getSnapshot().recordEvents).toHaveLength(3));
  await settle();
  // One read for the newest load; the failure changes nothing the person sees.
  expect(titleReads).toBe(1);
  expect(runtime.getSnapshot()).toMatchObject({ status: 'ready', recordEventsError: undefined });
  expect(runtime.getSnapshot().workItems).toBeUndefined();
  // Paging in older history does not re-read the failed range.
  for (let attempt = 0; attempt < 6 && (runtime.getSnapshot().recordEvents?.length ?? 0) < 6; attempt++) { await runtime.loadOlder!(); await settle(); }
  expect(runtime.getSnapshot().recordEvents).toHaveLength(6);
  expect(titleReads).toBe(1);
  // A reconnect inside the 30 second cooldown makes no new read either.
  transport.doubt();
  await runtime.rebuild({ restart: true });
  await settle();
  expect(titleReads).toBe(1);
  // After the cooldown, a reconnect makes exactly one more read, still without any change in what is shown.
  const real = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + 31_000);
  transport.doubt();
  await runtime.rebuild({ restart: true });
  await settle();
  expect(titleReads).toBe(2);
  // Nothing re-reads on its own: no timer, no tight loop.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(titleReads).toBe(2);
  expect(runtime.getSnapshot()).toMatchObject({ status: 'ready', recordEventsError: undefined });
  expect(runtime.getSnapshot().workItems).toBeUndefined();
  expect(runtime.send('the conversation is unharmed')).not.toBeNull();
  vi.restoreAllMocks();
  runtime.dispose();
});

describe('attachment submission recovery', () => {
  const input = (id: string) => ({ id, filename: id + '.bin', bytes: new Blob([new Uint8Array([0, 128, 255])]) });
  class AttachmentsTransport extends ControlledTransport {
    uploads: string[] = [];
    assessmentRequests: Array<Pick<HumanSubmission, 'sessionKey' | 'clientMessageId' | 'attachments'>> = [];
    assessmentFactory?: (request: Pick<HumanSubmission, 'sessionKey' | 'clientMessageId' | 'attachments'>) =>
      AttachmentAssessmentResult | undefined | Promise<AttachmentAssessmentResult | undefined>;
    failItem?: string;
    uploadGate?: ReturnType<typeof deferred<void>>;
    uploadSignals: AbortSignal[] = [];
    uploadAttachment = async (item: import('../src/types').AttachmentInput, signal: AbortSignal) => {
      this.uploads.push(item.id);
      this.uploadSignals.push(signal);
      await this.uploadGate?.promise;
      if (this.failItem === item.id) throw new Error('Upload interrupted');
      return { assetId: 'asset_' + item.id, mimeType: 'application/octet-stream', filename: item.filename, size: item.bytes.size };
    };
    assessAttachments = async (request: Pick<HumanSubmission, 'sessionKey' | 'clientMessageId' | 'attachments'>) => {
      this.assessmentRequests.push(request);
      if (this.assessmentFactory) return await this.assessmentFactory(request);
      return { sessionKey: request.sessionKey, clientMessageId: request.clientMessageId,
        maxDeliverableAttachmentBytes: 25_000_000,
        attachments: (request.attachments ?? []).map(({ assetId }) => ({ assetId,
          assessment: 'will-deliver' as const, reason: null })),
      };
    };
  }
  async function ready(transport: AttachmentsTransport) {
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    return runtime;
  }
  it('advances the read marker once when the user sends photos or files, and not for an invalid attachment send', async () => {
    const transport = new AttachmentsTransport();
    const runtime = await ready(transport);
    const mark = vi.fn(async () => {});
    runtime.markReadPosition = mark;
    expect(runtime.sendAttachments!('with a file', [input('marked')])).toMatch(/^c_/);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(runtime.sendAttachments!('wrong session', [input('other')], { expectedSessionKey: 'another-session', clientMessageId: 'c_00000000-0000-4000-8000-000000000001' })).toBeNull();
    expect(mark).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });
  it('retains ordered bytes and successful references after a later upload fails; retries only missing preparation', async () => {
    const transport = new AttachmentsTransport(); transport.failItem = 'second';
    transport.identity = { ...transport.identity,
      submitter: { identity: 'person@example.test', displayName: 'Riley' } };
    const runtime = await ready(transport);
    const inputs = [input('first'), input('second')];
    const id = runtime.sendAttachments!(' exact text ', inputs)!;
    inputs.reverse(); inputs[0].filename = 'changed.bin';
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('failed'));
    expect(transport.submissions).toEqual([]);
    expect(runtime.getSnapshot().status).toBe('ready');
    const failed = runtime.getSnapshot().sends[0];
    expect(failed.attachmentItems?.map(item => [item.id, item.filename, item.status, item.bytes.size])).toEqual([
      ['first', 'first.bin', 'ready', 3], ['second', 'second.bin', 'failed', 3],
    ]);
    expect(failed.attachmentItems?.[0].reference?.assetId).toBe('asset_first');
    transport.failItem = undefined;
    await runtime.retrySend(id);
    expect(transport.uploads).toEqual(['first', 'second', 'second']);
    expect(transport.submissions).toHaveLength(1);
    expect(transport.submissions[0]).toMatchObject({ sessionKey, deviceId: 'device', clientMessageId: id, content: ' exact text ',
      submitter: { identity: 'person@example.test', displayName: 'Riley' },
      attachments: [{ assetId: 'asset_first', filename: 'first.bin' }, { assetId: 'asset_second', filename: 'second.bin' }] });
    expect(Object.isFrozen(transport.submissions[0].attachments)).toBe(true);
    expect(Object.isFrozen(transport.submissions[0].attachments![0])).toBe(true);
    expect(runtime.getSnapshot().sends[0].status).toBe('accepted');
    runtime.dispose();
  });
  it('warns on non-size non-delivery and unknown assessments, then posts only after explicit proceed', async () => {
    const transport = new AttachmentsTransport();
    transport.assessmentFactory = request => {
      const attachments = request.attachments ?? [];
      return { sessionKey: request.sessionKey, clientMessageId: request.clientMessageId,
        maxDeliverableAttachmentBytes: 25_000_000,
        attachments: [
          { assetId: attachments[0].assetId, assessment: 'will-not-deliver',
            reason: { code: 'unsupported-delivery', message: 'This file will not reach the agent.' } },
          { assetId: attachments[1].assetId, assessment: 'unknown',
            reason: { code: 'assessment-unavailable', message: 'Delivery could not be confirmed.' } },
        ],
      };
    };
    const runtime = await ready(transport);
    const id = runtime.sendAttachments!('caption', [input('first'), input('second')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].attachmentPhase).toBe('confirmation'));
    const staged = runtime.getSnapshot().sends[0];
    expect(transport.assessmentRequests[0]).toMatchObject({ sessionKey, clientMessageId: id,
      attachments: [{ assetId: 'asset_first' }, { assetId: 'asset_second' }] });
    expect(transport.submissions).toEqual([]);
    expect(staged.attachmentAssessment?.attachments.map(item => item.assessment))
      .toEqual(['will-not-deliver', 'unknown']);
    expect(runtime.confirmAttachmentSend!(id)).toBe(true);
    await vi.waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(transport.submissions[0]).toMatchObject({ sessionKey, clientMessageId: id,
      content: 'caption', attachments: [{ assetId: 'asset_first' }, { assetId: 'asset_second' }] });
    expect(transport.submissions[0].attachments).toBe(staged.attachments);
    runtime.dispose();
  });
  it('keeps legacy send behavior when the Gateway explicitly lacks the assessment verb', async () => {
    const transport = new AttachmentsTransport();
    transport.assessmentFactory = () => undefined;
    const runtime = await ready(transport);
    const id = runtime.sendAttachments!('legacy Gateway send', [input('legacy')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    const send = runtime.getSnapshot().sends[0];
    expect(transport.assessmentRequests).toHaveLength(1);
    expect(transport.submissions).toHaveLength(1);
    expect(transport.submissions[0].clientMessageId).toBe(id);
    expect(send.attachmentAssessment).toBeUndefined();
    expect(send.attachmentPhase).toBe('posted');
    runtime.dispose();
  });
  it('refuses the complete attachment set only for Gateway over-limit assessment', async () => {
    const transport = new AttachmentsTransport();
    transport.assessmentFactory = request => ({ sessionKey: request.sessionKey,
      clientMessageId: request.clientMessageId, maxDeliverableAttachmentBytes: 25_000_000,
      attachments: (request.attachments ?? []).map(({ assetId }, index) => index === 0
        ? { assetId, assessment: 'will-not-deliver' as const,
          reason: { code: 'over-limit', message: 'This file exceeds the delivery limit.' } }
        : { assetId, assessment: 'will-deliver' as const, reason: null }),
    });
    const runtime = await ready(transport);
    const id = runtime.sendAttachments!('caption', [input('large'), input('small')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('failed'));
    const refused = runtime.getSnapshot().sends[0];
    expect(refused.clientMessageId).toBe(id);
    expect(refused.attachmentPhase).toBe('failed');
    expect(refused.reason).toBe('This file exceeds the delivery limit.');
    expect(transport.submissions).toEqual([]);
    expect(runtime.confirmAttachmentSend!(id)).toBe(false);
    runtime.dispose();
  });
  it('keeps a known Gateway over-limit refusal blocking across retry', async () => {
    const transport = new AttachmentsTransport();
    transport.assessmentFactory = request => ({ sessionKey: request.sessionKey,
      clientMessageId: request.clientMessageId, maxDeliverableAttachmentBytes: 25_000_000,
      attachments: (request.attachments ?? []).map(({ assetId }) => ({ assetId,
        assessment: 'will-not-deliver' as const,
        reason: { code: 'over-limit', message: 'This file exceeds the delivery limit.' },
      })),
    });
    const runtime = await ready(transport);
    const id = runtime.sendAttachments!('caption', [input('large')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('failed'));
    transport.assessmentFactory = request => ({ sessionKey: request.sessionKey,
      clientMessageId: request.clientMessageId, attachments: (request.attachments ?? []).map(({ assetId }) => ({
        assetId, assessment: 'unknown' as const,
        reason: { code: 'assessment-unavailable', message: 'Delivery could not be confirmed.' },
      })),
    });

    await runtime.retryAttachmentSend!(id);
    await runtime.retrySend(id);

    expect(transport.assessmentRequests).toHaveLength(1);
    expect(transport.submissions).toEqual([]);
    expect(runtime.getSnapshot().sends[0].attachmentAssessment?.attachments[0].reason?.code).toBe('over-limit');
    runtime.dispose();
  });
  it('keeps a post-time Gateway over-limit refusal blocking and retains its file details', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async () => ({ outcome: 'refused', reason: 'attachment_over_limit',
      attachmentLimitRefusal: { offendingAssetIds: ['asset_large'],
        maxDeliverableAttachmentBytes: 25_000_000, message: 'This file exceeds the delivery limit.' },
    });
    const runtime = await ready(transport);
    const id = runtime.sendAttachments!('caption', [input('large')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].reason).toBe('attachment_over_limit'));

    await runtime.retryAttachmentSend!(id);
    await runtime.retrySend(id);

    expect(transport.submissions).toHaveLength(1);
    expect(runtime.getSnapshot().sends[0].attachmentLimitRefusal).toEqual({
      offendingAssetIds: ['asset_large'], maxDeliverableAttachmentBytes: 25_000_000,
      message: 'This file exceeds the delivery limit.',
    });
    runtime.dispose();
  });
  it('refreshes canonical attachment state when the delivery notice arrives as a delta', async () => {
    const transport = new AttachmentsTransport();
    const pendingAttachment = { assetId: 'asset_file', mimeType: 'application/zip', filename: 'sample.zip', size: 8,
      delivery: { outcome: 'pending', reason: null } };
    const pending = message(9, { role: 'user', clientMessageId: 'c_delivery', attachments: [pendingAttachment] });
    const delivered = { ...pending, rowVersion: 10,
      attachments: [{ ...pendingAttachment, delivery: { outcome: 'delivered', reason: null } }] };
    transport.rows.push(pending);
    transport.messageDetails.set(pending.id, delivered);
    const runtime = await ready(transport);
    await vi.waitFor(() => expect(runtime.getSnapshot().records.some(record => record.id === pending.id)).toBe(true));
    transport.callbacks!.onNotice({ operation: 'attachment-delivery-delta', sessionKey,
      messageId: pending.id, clientMessageId: 'c_delivery', assetId: 'asset_file' });
    await vi.waitFor(() => expect(transport.readMessageCalls).toContain(pending.id));
    await vi.waitFor(() => expect(runtime.getSnapshot().records.find(record => record.id === pending.id)
      ?.kind === 'message' && (runtime.getSnapshot().records.find(record => record.id === pending.id) as CanonicalMessage)
      .attachments?.[0]).toMatchObject({ delivery: { outcome: 'delivered', reason: null } }));
    runtime.dispose();
  });
  it('supports attachment-only posts and preserves the manifest after refusal without uploading again', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async () => ({ outcome: 'refused', reason: 'Try again' });
    const runtime = await ready(transport);
    expect(runtime.sendAttachments!('', [])).toBeNull();
    const id = runtime.sendAttachments!('', [input('photo')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('failed'));
    const first = transport.submissions[0];
    transport.nextSend = async () => ({ outcome: 'accepted' });
    await runtime.retrySend(id);
    expect(transport.uploads).toEqual(['photo']);
    expect(transport.submissions).toEqual([first, first]);
    expect(transport.submissions[1].attachments).toBe(first.attachments);
    expect(runtime.getSnapshot().sends[0].attachmentItems?.[0].bytes.size).toBe(3);
    runtime.dispose();
  });
  it('retains the files and references when the attachment post is refused authorization', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async () => { throw new AuthorizationError('Post authorization refused'); };
    const runtime = await ready(transport);
    const id = runtime.sendAttachments!('caption', [input('file')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('failed'));
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ clientMessageId: id, content: 'caption',
      attachments: [{ assetId: 'asset_file' }], attachmentItems: [{ filename: 'file.bin', status: 'ready' }] });
    expect(runtime.getSnapshot().sends[0].attachmentItems![0].bytes.size).toBe(3);
    expect(runtime.getSnapshot().status).toBe('ready');
    transport.nextSend = async () => ({ outcome: 'accepted' });
    await runtime.retrySend(id);
    expect(transport.uploads).toEqual(['file']);
    runtime.dispose();
  });
  it('refreshes after a lost acknowledgement and keeps uncertainty until an explicit identical retry or canonical match', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async () => ({ outcome: 'uncertain', reason: 'Socket dropped' });
    const runtime = await ready(transport);
    const reads = transport.readTailCalls;
    const id = runtime.sendAttachments!('caption', [input('photo')])!;
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('uncertain'));
    await vi.waitFor(() => expect(transport.readTailCalls).toBeGreaterThan(reads));
    expect(transport.submissions).toHaveLength(1);
    const submission = transport.submissions[0];
    transport.nextSend = async () => ({ outcome: 'accepted' });
    await runtime.retrySend(id);
    expect(transport.submissions).toEqual([submission, submission]);
    transport.emit(message(9, { role: 'user', content: 'caption', deviceId: 'device', clientMessageId: id,
      attachments: submission.attachments }));
    transport.emit(message(9, { role: 'user', content: 'caption', deviceId: 'device', clientMessageId: id,
      attachments: submission.attachments }));
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(true);
    expect(runtime.getSnapshot().records.filter(row => row.id === 'm9')).toHaveLength(1);
    await runtime.retrySend(id);
    expect(transport.submissions).toHaveLength(2);
    runtime.dispose();
  });
  it('reconciles row-before-ack without resending after a dropped socket', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async submission => {
      transport.rows.push(message(9, { role: 'user', content: submission.content, deviceId: submission.deviceId,
        clientMessageId: submission.clientMessageId, attachments: submission.attachments }));
      return { outcome: 'uncertain', reason: 'Ack lost' };
    };
    const runtime = await ready(transport);
    runtime.sendAttachments!('', [input('photo')]);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].reconciled).toBe(true));
    expect(runtime.getSnapshot().sends[0].status).toBe('accepted');
    expect(transport.submissions).toHaveLength(1);
    runtime.dispose();
  });
  it('keeps preparation during refresh and never posts after disposal or changed identity', async () => {
    for (const end of ['dispose', 'identity'] as const) {
      const transport = new AttachmentsTransport(); transport.uploadGate = deferred<void>();
      const runtime = await ready(transport);
      runtime.sendAttachments!('held', [input('file')]);
      await runtime.rebuild();
      await vi.waitFor(() => expect(transport.uploadSignals).toHaveLength(1));
      expect(runtime.getSnapshot().sends[0].attachmentItems?.[0].bytes.size).toBe(3);
      if (end === 'dispose') runtime.dispose();
      else transport.identity = { principalKey: 'person', deviceId: 'other-device' };
      transport.uploadGate.resolve();
      await vi.waitFor(() => expect(transport.uploadSignals[0].aborted).toBe(true));
      expect(transport.submissions).toEqual([]);
      runtime.dispose();
    }
  });

  const correlation = 'c_12345678-1234-4234-8234-123456789012';
  const context = { expectedSessionKey: sessionKey, clientMessageId: correlation,
    hostSend: { lifetimeId: 'attachment-lifetime', attempt: 1 } };
  it('shares caller identity capture with web input and rejects mismatched targets without starting work', async () => {
    const transport = new AttachmentsTransport();
    const runtime = await ready(transport);
    expect(runtime.getAttachmentCapabilities!()).toEqual({});
    expect(runtime.sendAttachments!('', [input('file')], { ...context, expectedSessionKey: 'another' })).toBeNull();
    expect(runtime.sendAttachments!('', [input('file')], { ...context, clientMessageId: 'invalid' })).toBeNull();
    expect(transport.uploads).toEqual([]);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    expect(runtime.sendAttachments!('', [input('file')], context)).toBe(correlation);
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ sessionKey, deviceId: 'device',
      clientMessageId: correlation, hostSend: context.hostSend, status: 'pending', postSubmitted: false });
    expect(events).toEqual([]);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    expect(events).toEqual([{ kind: 'accepted' }]);
    expect(runtime.getSnapshot().sends[0].postSubmitted).toBe(true);
    expect(runtime.sendAttachments!('duplicate', [input('file')], context)).toBeNull();
    expect(transport.submissions).toHaveLength(1);
    runtime.dispose();
  });

  it('reports upload failure with its code and retries retained preparation without requiring post dedupe', async () => {
    const transport = new AttachmentsTransport();
    const upload = transport.uploadAttachment;
    let fail = true;
    transport.uploadAttachment = async (item, signal) => {
      if (fail && item.id === 'second') throw new AttachmentUploadError('payload_too_large', 'Second file too large');
      return upload(item, signal);
    };
    const runtime = createTightbeamAdapter(transport,
      { ...profile, capabilities: { ...capabilities, humanSendDedupe: false } }).open(sessionKey);
    await runtime.rebuild();
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    runtime.sendAttachments!('', [input('first'), input('second')], context);
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'failed', reason: 'upload-failed', detail: 'payload_too_large', attachmentIndex: 1 }]));
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ postSubmitted: false,
      attachmentFailure: { reason: 'upload-failed', detail: 'payload_too_large' },
      attachmentItems: [{ filename: 'first.bin' }, { filename: 'second.bin', errorCode: 'payload_too_large' }] });
    expect(transport.submissions).toEqual([]);
    fail = false;
    await runtime.retryAttachmentSend!(correlation, { ...context, hostSend: { ...context.hostSend, attempt: 2 } });
    expect(transport.uploads).toEqual(['first', 'second']);
    expect(transport.submissions).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'accepted' });
    expect(runtime.getSnapshot().sends[0].hostSend?.attempt).toBe(2);
    runtime.dispose();
  });

  it('does not post a mismatched upload reference and identifies the affected file', async () => {
    for (const field of ['mimeType', 'size'] as const) {
      const transport = new AttachmentsTransport();
      transport.uploadAttachment = async item => ({ assetId: 'asset', filename: item.filename,
        mimeType: field === 'mimeType' ? 'image/png' : 'application/octet-stream',
        size: field === 'size' ? item.bytes.size + 1 : item.bytes.size });
      const runtime = await ready(transport);
      const events: unknown[] = [];
      runtime.observeHostSend(correlation, event => events.push(event));
      runtime.sendAttachments!('', [input('file')], context);
      await vi.waitFor(() => expect(events).toEqual([{ kind: 'failed', reason: 'upload-failed', detail: 'reference-mismatch', attachmentIndex: 0 }]));
      expect(transport.submissions).toEqual([]);
      expect(runtime.getSnapshot().sends[0].attachmentItems?.[0]).toMatchObject({
        filename: 'file.bin', errorCode: 'reference-mismatch', status: 'failed' });
      runtime.dispose();
    }
  });

  // Attachment preparation reads blobs, which settle on real event-loop turns rather than on timers.
  const fakeRetryTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  async function turns(until: () => boolean = () => false, limit = 50) {
    for (let index = 0; index < limit && !until(); index++) await new Promise(resolve => setImmediate(resolve));
  }

  it('retries a transient upload failure after 2, 8 and 20 seconds and attaches only the final reference', async () => {
    const cases = [
      new AttachmentUploadError('http-500', 'Attachment upload failed (HTTP 500): http-500', undefined, 500),
      new AttachmentUploadError('db_overloaded', 'Attachment upload failed (HTTP 503): db_overloaded', undefined, 503),
      new AttachmentUploadError('db_timeout', 'Attachment upload failed (HTTP 503): db_timeout', undefined, 503),
      new AttachmentUploadError('upload-unreachable', 'Attachment upload got no reply: Failed to fetch'),
    ];
    // The web composer sends without a host context; Tuner's composer sends with one.
    for (const [failure, sendContext] of cases.flatMap(failure => [[failure, undefined], [failure, context]] as const)) {
      const transport = new AttachmentsTransport();
      const upload = transport.uploadAttachment;
      let attempts = 0;
      transport.uploadAttachment = async (item, signal) => {
        const stored = await upload(item, signal);
        // Each attempt stores a distinct asset, as a lost reply would leave behind.
        if (++attempts < 4) throw failure;
        return { ...stored, assetId: 'asset_final' };
      };
      const runtime = await ready(transport);
      const events: unknown[] = [];
      runtime.observeHostSend(correlation, event => events.push(event));
      fakeRetryTimers();
      try {
        runtime.sendAttachments!('', [input('photo')], sendContext);
        await turns(() => attempts === 1, 1000);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1999);
        await turns();
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await turns(() => attempts === 2);
        expect(attempts).toBe(2);
        await vi.advanceTimersByTimeAsync(8000);
        await turns(() => attempts === 3);
        expect(attempts).toBe(3);
        expect(transport.submissions).toEqual([]);
        expect(runtime.getSnapshot().sends[0].status).not.toBe('failed');
        await vi.advanceTimersByTimeAsync(20000);
        await turns(() => attempts === 4);
        expect(attempts).toBe(4);
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
      if (sendContext) expect(events.at(-1)).toEqual({ kind: 'accepted' });
      expect(events.some(event => (event as { kind: string }).kind === 'failed')).toBe(false);
      expect(transport.submissions).toHaveLength(1);
      expect(transport.submissions[0].attachments?.map(item => item.assetId)).toEqual(['asset_final']);
      runtime.dispose();
    }
  });

  it('fails truthfully after the last upload retry, and a later Retry uploads again', async () => {
    const transport = new AttachmentsTransport();
    const upload = transport.uploadAttachment;
    let failing = true;
    let attempts = 0;
    transport.uploadAttachment = async (item, signal) => {
      attempts++;
      if (failing) throw new AttachmentUploadError('http-500', 'Attachment upload failed (HTTP 500): http-500', undefined, 500);
      return upload(item, signal);
    };
    const runtime = await ready(transport);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    fakeRetryTimers();
    try {
      runtime.sendAttachments!('', [input('photo')], context);
      await turns(() => attempts === 1, 1000);
      for (const [delay, attempt] of [[2000, 2], [8000, 3], [20000, 4]]) {
        await vi.advanceTimersByTimeAsync(delay);
        await turns(() => attempts === attempt);
      }
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'failed', reason: 'upload-failed', detail: 'http-500', attachmentIndex: 0 }]));
    expect(attempts).toBe(4);
    expect(transport.submissions).toEqual([]);
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'failed', postSubmitted: false,
      attachmentFailure: { reason: 'upload-failed', detail: 'http-500' } });
    failing = false;
    await runtime.retryAttachmentSend!(correlation, { ...context, hostSend: { ...context.hostSend, attempt: 2 } });
    expect(attempts).toBe(5);
    expect(transport.submissions).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'accepted' });
    runtime.dispose();
  });

  it('never retries a 4xx upload refusal such as too large', async () => {
    const transport = new AttachmentsTransport();
    let attempts = 0;
    transport.uploadAttachment = async () => {
      attempts++;
      throw new AttachmentUploadError('payload_too_large', 'Attachment upload failed (HTTP 413): payload_too_large', undefined, 413);
    };
    const runtime = await ready(transport);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    runtime.sendAttachments!('', [input('photo')], context);
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'failed', reason: 'upload-failed', detail: 'payload_too_large', attachmentIndex: 0 }]));
    expect(attempts).toBe(1);
    expect(transport.submissions).toEqual([]);
    runtime.dispose();
  });

  it('stops waiting to retry an upload when the send is cancelled', async () => {
    const transport = new AttachmentsTransport();
    let attempts = 0;
    transport.uploadAttachment = async () => {
      attempts++;
      throw new AttachmentUploadError('db_overloaded', 'Attachment upload failed (HTTP 503): db_overloaded', undefined, 503);
    };
    const runtime = await ready(transport);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    fakeRetryTimers();
    try {
      runtime.sendAttachments!('', [input('photo')], context);
      await turns(() => attempts === 1, 1000);
      runtime.dispose();
      await vi.advanceTimersByTimeAsync(30_000);
      await turns();
    } finally {
      vi.useRealTimers();
    }
    expect(attempts).toBe(1);
    expect(transport.submissions).toEqual([]);
  });

  it('cancels a web upload retry at page hide, keeps the file for Retry and never uploads or posts later', async () => {
    const transport = new AttachmentsTransport();
    const upload = transport.uploadAttachment;
    let attempts = 0;
    let failing = true;
    transport.uploadAttachment = async (item, signal) => {
      attempts++;
      if (failing) throw new AttachmentUploadError('db_overloaded', 'Attachment upload failed (HTTP 503): db_overloaded', undefined, 503);
      return upload(item, signal);
    };
    const runtime = await ready(transport);
    fakeRetryTimers();
    let id: string | null = null;
    try {
      // The web composer sends without a host context.
      id = runtime.sendAttachments!('a caption', [input('photo')]);
      await turns(() => attempts === 1, 1000);
      expect(attempts).toBe(1);
      window.dispatchEvent(new Event('pagehide'));
      expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'failed', postSubmitted: false,
        content: 'a caption', attachmentFailure: { reason: 'upload-failed', detail: 'db_overloaded' },
        attachmentItems: [{ filename: 'photo.bin', status: 'failed', errorCode: 'db_overloaded' }] });
      failing = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await turns();
      window.dispatchEvent(new Event('pageshow'));
      await vi.advanceTimersByTimeAsync(60_000);
      await turns();
    } finally {
      vi.useRealTimers();
    }
    expect(attempts).toBe(1);
    expect(transport.submissions).toEqual([]);
    expect(runtime.getSnapshot().sends[0].status).toBe('failed');
    // The person can still send the retained file.
    await runtime.retrySend(id!);
    await vi.waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(attempts).toBe(2);
    runtime.dispose();
  });

  it('cancels a web automatic upload retry that is in flight at page hide, even when it then succeeds', async () => {
    const transport = new AttachmentsTransport();
    const upload = transport.uploadAttachment;
    let attempts = 0;
    let finishRetry!: () => void;
    const retryRequest = new Promise<void>(resolve => { finishRetry = resolve; });
    let retrySignal: AbortSignal | undefined;
    transport.uploadAttachment = async (item, signal) => {
      attempts++;
      if (attempts === 1) throw new AttachmentUploadError('http-500', 'Attachment upload failed (HTTP 500): http-500', undefined, 500);
      if (attempts === 2) {
        retrySignal = signal;
        // The retried request completes after the page is hidden, ignoring the abort.
        await retryRequest;
      }
      return upload(item, signal);
    };
    const runtime = await ready(transport);
    fakeRetryTimers();
    let id: string | null = null;
    try {
      id = runtime.sendAttachments!('a caption', [input('photo')]);
      await turns(() => attempts === 1, 1000);
      await vi.advanceTimersByTimeAsync(2000);
      await turns(() => attempts === 2);
      expect(attempts).toBe(2);
      window.dispatchEvent(new Event('pagehide'));
      expect(retrySignal?.aborted).toBe(true);
      finishRetry();
      await turns();
      window.dispatchEvent(new Event('pageshow'));
      await vi.advanceTimersByTimeAsync(60_000);
      await turns();
    } finally {
      vi.useRealTimers();
    }
    expect(attempts).toBe(2);
    expect(transport.submissions).toEqual([]);
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'failed', postSubmitted: false, content: 'a caption',
      attachmentFailure: { reason: 'upload-failed', detail: 'http-500' },
      attachmentItems: [{ filename: 'photo.bin', status: 'failed', errorCode: 'http-500' }] });
    await runtime.retrySend(id!);
    await vi.waitFor(() => expect(transport.submissions).toHaveLength(1));
    expect(attempts).toBe(3);
    runtime.dispose();
  });

  it('does not start an upload retry wait for a web send whose page is already hidden', async () => {
    const transport = new AttachmentsTransport();
    let attempts = 0;
    transport.uploadAttachment = async () => {
      attempts++;
      throw new AttachmentUploadError('http-500', 'Attachment upload failed (HTTP 500): http-500', undefined, 500);
    };
    const runtime = await ready(transport);
    window.dispatchEvent(new Event('pagehide'));
    try {
      runtime.sendAttachments!('', [input('photo')]);
      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('failed'));
      expect(attempts).toBe(1);
      expect(transport.submissions).toEqual([]);
    } finally {
      window.dispatchEvent(new Event('pageshow'));
      runtime.dispose();
    }
  });

  it('leaves a host composer upload retry to its host lifetime at page hide', async () => {
    const transport = new AttachmentsTransport();
    const upload = transport.uploadAttachment;
    let attempts = 0;
    transport.uploadAttachment = async (item, signal) => {
      if (++attempts === 1) throw new AttachmentUploadError('db_overloaded', 'Attachment upload failed (HTTP 503): db_overloaded', undefined, 503);
      return upload(item, signal);
    };
    const runtime = await ready(transport);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    fakeRetryTimers();
    try {
      runtime.sendAttachments!('', [input('photo')], context);
      await turns(() => attempts === 1, 1000);
      window.dispatchEvent(new Event('pagehide'));
      expect(events).toEqual([]);
      window.dispatchEvent(new Event('pageshow'));
      await vi.advanceTimersByTimeAsync(2000);
      await turns(() => attempts === 2);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ kind: 'accepted' }));
    runtime.dispose();
  });

  it('reconciles REST attachment sends only by response message ID, send identity, and ordered references', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async () => ({ outcome: 'accepted', messageId: 'm_named' });
    const runtime = await ready(transport);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    runtime.sendAttachments!('', [input('one'), input('two')], context);
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'accepted' }]));
    const refs = transport.submissions[0].attachments!;
    const wrongMessageId = message(9, { id: 'm_other', role: 'user', content: '', deviceId: 'device', clientMessageId: correlation,
      attachments: refs });
    transport.rows.push(wrongMessageId);
    transport.emit(wrongMessageId);
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(false);

    const row = message(10, { id: 'm_named', role: 'user', content: '', deviceId: 'device', clientMessageId: correlation,
      attachments: [...refs].reverse() });
    transport.rows.push(row);
    transport.emit(row);
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(false);
    expect(await runtime.refreshHostSend(correlation)).toBe('absent');
    await runtime.rebuild();
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(false);
    expect(events).toEqual([{ kind: 'accepted' }]);
    const fixed = { ...row, rowVersion: 2, attachments: refs };
    transport.rows[transport.rows.length - 1] = fixed;
    transport.emit(fixed);
    expect(runtime.getSnapshot().sends[0].reconciled).toBe(true);
    expect(events.at(-1)).toEqual({ kind: 'reconciled' });
    runtime.dispose();
  });

  it('retries an ambiguous REST attachment post with identical send identity, content, and references', async () => {
    const transport = new AttachmentsTransport();
    let calls = 0;
    transport.nextSend = async () => ++calls === 1 ? { outcome: 'retryable', reason: 'response unavailable' } : { outcome: 'accepted' };
    const runtime = await ready(transport);
    runtime.sendAttachments!('', [input('file')], context);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    expect(transport.uploads).toEqual(['file']);
    expect(transport.submissions).toHaveLength(2);
    expect(transport.submissions[1]).toEqual(transport.submissions[0]);
    expect(transport.submissions[1].attachments).toBe(transport.submissions[0].attachments);
    runtime.dispose();
  });

  it('tells an unsubmitted connection from a submitted frame at target change', async () => {
    for (const submitted of [false, true]) {
      const transport = new AttachmentsTransport();
      const post = deferred<HumanSendResult>();
      let entered = false;
      transport.sendHuman = async (_submission, _signal, onSubmitted) => {
        entered = true;
        if (submitted) onSubmitted?.();
        return post.promise;
      };
      const runtime = await ready(transport);
      const events: unknown[] = [];
      runtime.observeHostSend(correlation, event => events.push(event));
      runtime.sendAttachments!('', [input('file')], context);
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(runtime.getSnapshot().sends[0].postSubmitted).toBe(submitted);
      runtime.endAttachmentLifetime!(context.hostSend.lifetimeId, 'target-changed');
      expect(events).toEqual([submitted
        ? { kind: 'uncertain', reason: 'lifetime-ended' }
        : { kind: 'failed', reason: 'upload-failed', detail: 'lifetime-ended' }]);
      post.resolve({ outcome: 'accepted' });
      await Promise.resolve();
      expect(events).toHaveLength(1);
      runtime.dispose();
    }
  });

  it('cancels uploads on lifetime end and emits no outcome on unloading or disposal', async () => {
    for (const reason of ['target-changed', 'identity-changed', 'unloading', 'disposed'] as const) {
      const transport = new AttachmentsTransport();
      transport.uploadGate = deferred<void>();
      const runtime = await ready(transport);
      const events: unknown[] = [];
      runtime.observeHostSend(correlation, event => events.push(event));
      runtime.sendAttachments!('', [input('file')], context);
      await vi.waitFor(() => expect(transport.uploadSignals).toHaveLength(1));
      runtime.endAttachmentLifetime!(context.hostSend.lifetimeId, reason);
      expect(transport.uploadSignals[0].aborted).toBe(true);
      expect(events).toEqual(reason === 'target-changed' || reason === 'identity-changed'
        ? [{ kind: 'failed', reason: 'upload-failed', detail: 'lifetime-ended' }] : []);
      transport.uploadGate.resolve();
      await Promise.resolve();
      expect(transport.submissions).toEqual([]);
      runtime.dispose();
    }
  });

  it('leaves an acknowledged but unreconciled attachment uncertain when its target ends', async () => {
    const transport = new AttachmentsTransport();
    const runtime = await ready(transport);
    const events: unknown[] = [];
    runtime.observeHostSend(correlation, event => events.push(event));
    runtime.sendAttachments!('', [input('file')], context);
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'accepted' }]));
    runtime.endAttachmentLifetime!(context.hostSend.lifetimeId, 'target-changed');
    expect(events.at(-1)).toEqual({ kind: 'uncertain', reason: 'accepted-unreconciled' });
    runtime.dispose();
  });

  it('reserves one retry while canonical history is being checked', async () => {
    const transport = new AttachmentsTransport();
    transport.nextSend = async () => ({ outcome: 'uncertain', reason: 'ack lost' });
    const runtime = await ready(transport);
    runtime.sendAttachments!('', [input('file')], context);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('uncertain'));
    // Wait for the initial uncertainty refresh before holding the retry read.
    await vi.waitFor(() => expect(transport.readTailCalls).toBe(2));
    await Promise.resolve();
    const read = transport.readTail;
    const gate = deferred<void>();
    transport.readTail = async () => { await gate.promise; return read(); };
    transport.nextSend = async () => ({ outcome: 'accepted' });
    const retry = runtime.retryAttachmentSend!(correlation, context);
    await runtime.retryAttachmentSend!(correlation, context);
    expect(transport.submissions).toHaveLength(1);
    gate.resolve();
    await retry;
    expect(transport.submissions).toHaveLength(2);
    expect(transport.uploads).toEqual(['file']);
    runtime.dispose();
  });

  it('uses transport-supplied restrictions without inventing type or count quotas', async () => {
    const transport = new AttachmentsTransport();
    const limits = { maxAttachmentBytes: 2 };
    Object.assign(transport, { attachmentCapabilities: () => limits });
    const runtime = await ready(transport);
    expect(runtime.getAttachmentCapabilities!()).toBe(limits);
    expect(runtime.sendAttachments!('', [input('file')])).not.toBeNull();
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'failed',
      attachmentFailure: { reason: 'upload-failed', detail: 'attachment-too-large', attachmentIndex: 0 } }));
    expect(transport.uploads).toEqual([]);
    Object.assign(transport, { attachmentCapabilities: () => ({}) });
    const items = Array.from({ length: 12 }, (_, i) => input(String(i)));
    const id = runtime.sendAttachments!('', items);
    expect(id).not.toBeNull();
    await vi.waitFor(() => expect(runtime.getSnapshot().sends.find(send => send.clientMessageId === id)?.status).toBe('accepted'));
    expect(transport.submissions[0].attachments).toHaveLength(12);
    runtime.dispose();
  });

  it('recovers a new lifetime from canonical references or stays uncertain without uploading', async () => {
    for (const present of [false, true]) {
      const transport = new AttachmentsTransport();
      if (present) transport.rows.push(message(9, { role: 'user', content: '', deviceId: 'device',
        clientMessageId: correlation, attachments: [{ assetId: 'original', filename: 'file.bin',
          mimeType: 'application/octet-stream', size: 3 }] }));
      const runtime = await ready(transport);
      const events: unknown[] = [];
      runtime.observeHostSend(correlation, event => events.push(event));
      await runtime.recoverAttachmentSend!('', [input('file')], context);
      expect(events).toEqual([present ? { kind: 'reconciled' } : { kind: 'uncertain', reason: 'retry-unavailable' }]);
      expect(runtime.getSnapshot().sends[0].reconciled).toBe(present);
      await runtime.retrySend(correlation);
      expect(transport.uploads).toEqual([]);
      expect(transport.submissions).toEqual([]);
      runtime.dispose();
    }
  });

  it('uploads prepared preview bytes, retains them on failed preparation retry, and never uploads after posting', async () => {
    const close = vi.fn();
    const decode = vi.fn().mockResolvedValue({ width: 600, height: 900, close });
    vi.stubGlobal('createImageBitmap', decode);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const converted = new Blob([new Uint8Array([255, 216, 255, 224, 0])], { type: 'image/jpeg' });
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(converted));
    const transport = new AttachmentsTransport();
    const uploaded: Blob[] = [];
    let fail = true;
    transport.uploadAttachment = async item => {
      uploaded.push(item.bytes);
      if (fail) throw new AttachmentUploadError('interrupted', 'Upload interrupted');
      return { assetId: 'asset_photo', mimeType: item.bytes.type, filename: item.filename, size: item.bytes.size };
    };
    const runtime = await ready(transport);
    try {
      const inputs = [{ id: 'camera', filename: 'camera.HEIC', bytes: new Blob(['original'], { type: 'image/heic' }) }];
      const preview = await runtime.prepareAttachmentInputs!(inputs, new AbortController().signal);
      runtime.sendAttachments!('caption', preview, context);
      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('failed'));
      expect(uploaded[0]).toBe(preview[0].bytes);
      expect(runtime.getSnapshot().sends[0].attachmentItems![0]).toMatchObject({ filename: 'camera.jpg', bytes: converted });
      fail = false;
      transport.nextSend = async () => ({ outcome: 'uncertain', reason: 'ack lost' });
      await runtime.retryAttachmentSend!(correlation, context);
      expect(uploaded).toHaveLength(2);
      expect(uploaded[1]).toBe(uploaded[0]);
      const manifest = transport.submissions[0].attachments;
      transport.nextSend = async () => ({ outcome: 'accepted' });
      await runtime.retryAttachmentSend!(correlation, context);
      expect(uploaded).toHaveLength(2);
      expect(transport.submissions[1].attachments).toBe(manifest);
      expect(manifest).toEqual([{ assetId: 'asset_photo', mimeType: 'image/jpeg', filename: 'camera.jpg', size: 5 }]);
      expect(decode).toHaveBeenCalledOnce();
      expect(encode).toHaveBeenCalledOnce();
      transport.emit(message(11, { role: 'user', deviceId: 'device', clientMessageId: correlation, attachments: manifest }));
      expect(runtime.getSnapshot().sends[0].reconciled).toBe(true);
    } finally { runtime.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each(['tighter target', 'residual overflow'] as const)(
    'submits the previewed selection without re-encoding after %s', async scenario => {
      const converted = new Blob(['encoded image'], { type: 'image/png' });
      const decode = vi.fn().mockResolvedValue({ width: 1, height: 1, close: vi.fn() });
      vi.stubGlobal('createImageBitmap', decode);
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
      const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(converted));
      const transport = new AttachmentsTransport();
      const limits = { maxInlineImageTotalBytes: scenario === 'tighter target' ? 100 : 1 };
      Object.assign(transport, { attachmentCapabilities: () => limits });
      const uploaded: import('../src/types').AttachmentInput[] = [];
      transport.uploadAttachment = async item => {
        uploaded.push(item);
        return { assetId: 'asset_' + item.id, mimeType: item.bytes.type, filename: item.filename, size: item.bytes.size };
      };
      const runtime = await ready(transport);
      try {
        const document = { id: 'document', filename: 'notes.pdf', bytes: new Blob(['original PDF'], { type: 'application/pdf' }) };
        const vector = { id: 'vector', filename: 'art.svg', bytes: new Blob(['<svg/>'], { type: 'image/svg+xml' }) };
        const prepared = await runtime.prepareAttachmentInputs!([
          { id: 'photo', filename: 'camera.webp', bytes: new Blob(['original image'], { type: 'image/webp' }) }, document, vector,
        ], new AbortController().signal);
        expect(Object.isFrozen(prepared)).toBe(true);
        expect(prepared.every(Object.isFrozen)).toBe(true);
        limits.maxInlineImageTotalBytes = 1;
        runtime.sendAttachments!('caption', prepared, context);
        await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
        expect(uploaded.map(item => item.filename)).toEqual(['camera.png', 'notes.pdf', 'art.svg']);
        uploaded.forEach((item, index) => expect(item.bytes).toBe(prepared[index].bytes));
        expect(uploaded[1].bytes).toBe(document.bytes);
        expect(uploaded[2].bytes).toBe(vector.bytes);
        expect(transport.submissions[0].attachments).toHaveLength(3);
        expect(decode).toHaveBeenCalledOnce();
        expect(encode).toHaveBeenCalledOnce();
      } finally { runtime.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    });

  it('preflights a changed selection even when it contains an earlier prepared image', async () => {
    const converted = new Blob(['encoded image'], { type: 'image/png' });
    const decode = vi.fn().mockResolvedValueOnce({ width: 1, height: 1, close: vi.fn() })
      .mockRejectedValue(new Error('unsupported format'));
    vi.stubGlobal('createImageBitmap', decode);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(converted));
    vi.stubGlobal('Image', class { src = ''; decode = async () => { throw new Error('unsupported format'); }; });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:photo', revokeObjectURL: vi.fn() });
    const transport = new AttachmentsTransport();
    const runtime = await ready(transport);
    try {
      const prepared = await runtime.prepareAttachmentInputs!([
        { id: 'photo', filename: 'photo.png', bytes: new Blob(['source'], { type: 'image/png' }) },
      ], new AbortController().signal);
      const changed = [...prepared, { id: 'added', filename: 'added.heic', bytes: new Blob(['source'], { type: 'image/heic' }) }];
      runtime.sendAttachments!('', changed, context);
      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'failed',
        attachmentFailure: { reason: 'image-unreadable', attachmentIndex: 1 } }));
      expect(transport.uploads).toEqual([]);
      expect(transport.submissions).toEqual([]);
    } finally { runtime.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it('preflights the whole host selection and reports the unreadable item before any upload or post', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('unsupported format')));
    vi.stubGlobal('Image', class { src = ''; decode = async () => { throw new Error('unsupported format'); }; });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:photo', revokeObjectURL: vi.fn() });
    const transport = new AttachmentsTransport();
    const runtime = await ready(transport);
    try {
      const events: unknown[] = [];
      runtime.observeHostSend(correlation, event => events.push(event));
      runtime.sendAttachments!('caption', [input('document'),
        { id: 'photo', filename: 'portrait.HEIC', bytes: new Blob(['original'], { type: 'image/heic' }) }], context);
      await vi.waitFor(() => expect(events).toEqual([{ kind: 'failed', reason: 'image-unreadable',
        detail: 'image-unreadable', attachmentIndex: 1 }]));
      expect(runtime.getSnapshot().sends[0]).toMatchObject({ status: 'failed', postSubmitted: false,
        reason: 'Cannot read portrait.HEIC in its image format on this device.' });
      expect(transport.uploads).toEqual([]);
      expect(transport.submissions).toEqual([]);
      expect(runtime.getSnapshot().status).toBe('ready');
    } finally { runtime.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each([false, true])('reconciles new-lifetime image recovery without uploading (prepared snapshot: %s)', async snapshot => {
    const converted = new Blob(['jpeg'], { type: 'image/jpeg' });
    const decode = vi.fn().mockResolvedValue({ width: 120, height: 240, close: vi.fn() });
    vi.stubGlobal('createImageBitmap', decode);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(converted));
    const transport = new AttachmentsTransport();
    transport.rows.push(message(12, { role: 'user', deviceId: 'device', clientMessageId: correlation,
      attachments: [{ assetId: 'retained', mimeType: 'image/jpeg', filename: 'portrait.jpg', size: 4 }] }));
    const runtime = await ready(transport);
    try {
      const original = [{ id: 'photo', filename: 'portrait.HEIC',
        bytes: new Blob(['original camera bytes'], { type: 'image/heic' }) }];
      const inputs = snapshot ? await runtime.prepareAttachmentInputs!(original, new AbortController().signal) : original;
      if (snapshot) Object.assign(transport, { attachmentCapabilities: () => ({ maxInlineImageTotalBytes: 1 }) });
      await runtime.recoverAttachmentSend!('', inputs, context);
      expect(decode).toHaveBeenCalledOnce();
      expect(runtime.getSnapshot().sends[0]).toMatchObject({ reconciled: true,
        attachments: [{ assetId: 'retained', filename: 'portrait.jpg', mimeType: 'image/jpeg', size: 4 }] });
      expect(transport.uploads).toEqual([]);
      expect(transport.submissions).toEqual([]);
    } finally { runtime.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it('keeps a newer runningModel against older or equal session notices, buffered or live, and lets a newer null clear it', async () => {
    const transport = new RunningModelTransport();
    const gate = deferred<void>();
    transport.readSessionHook = () => gate.promise;
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(transport.callbacks).toBeDefined());
    // Buffered while initializing: the newer notice wins over the snapshot and over an older notice.
    transport.sessionNotice(4, 'buffered-new');
    transport.sessionNotice(3, 'buffered-old');
    gate.resolve();
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().session?.runningModel?.id).toBe('buffered-new');
    // Live: equal and older versions cannot overwrite; a newer one can, including with null.
    transport.sessionNotice(4, 'equal');
    transport.sessionNotice(2, 'older');
    expect(runtime.getSnapshot().session?.runningModel?.id).toBe('buffered-new');
    transport.sessionNotice(5, null);
    expect(runtime.getSnapshot().session?.runningModel).toBeNull();
    transport.sessionNotice(5, 'equal-again');
    expect(runtime.getSnapshot().session?.runningModel).toBeNull();
    runtime.dispose();
  });

  it('sends text and attachments in an insecure context where crypto.randomUUID does not exist', async () => {
    const transport = new RunningModelTransport();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    withoutRandomUUID();
    try {
      const id = runtime.send('sent from a data: frame')!;
      expect(id).toMatch(correlationV4);
      await vi.waitFor(() => expect(transport.submissions).toHaveLength(1));
      expect(transport.submissions[0]).toMatchObject({ content: 'sent from a data: frame', clientMessageId: id });
      const attachmentId = runtime.sendAttachments!('with a file', [
        { id: 'attachment-1', filename: 'a.bin', bytes: new Blob(['x']) }]);
      expect(attachmentId).toMatch(correlationV4);
    } finally { vi.unstubAllGlobals(); runtime.dispose(); }
  });
});
