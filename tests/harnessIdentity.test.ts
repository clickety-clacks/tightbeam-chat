import { describe, expect, it } from 'vitest';
import { decodePublic019Message, decodePublic019Notice, decodePublic019Session } from '../src/public019';
import { composerModelText, runningModelText } from '../src/runningModel';
import type { RuntimeState, SessionRecord } from '../src/types';

// Harness, provider and model IDs are opaque registry strings owned by the Gateway.
// Chat keeps no list of them, so historical, current and never-seen IDs must behave alike.
const sessionKey = 's-harness-identity';
const harnesses = [
  'claude', 'codex', 'cursor', 'pi', 'fixture', 'antigravity',
  'Archive.Adapter+7', 'Third-Adapter', 'never-seen-harness/β', ' opaque-harness',
];
const providers = [
  'anthropic', 'openai', 'cursor', 'opencode_go', 'local_openai', 'antigravity', 'fixture_provider',
  'Archive.Provider/1', 'Disabled.Provider/2', 'Third.Provider/1', 'opaque-provider ', 'never-seen-provider',
];

/** Session row shape served before providers and running-model readback existed. */
const oldSession = (harness: string) => ({
  sessionKey, rowVersion: 3, displayName: 'Agent', model: 'model-x', harness, state: 'active',
});
/** Current shape: additive provider and runningModel fields. */
const newSession = (harness: string, provider: string, running: unknown = { id: 'model-y', label: null, harness }) => ({
  ...oldSession(harness), rowVersion: 4, provider, runningModel: running,
});

function liveState(session: SessionRecord): RuntimeState {
  return { sessionKey, session, agentDisplayName: 'Agent', status: 'ready', liveConnectionState: 'connected' } as unknown as RuntimeState;
}

describe('opaque harness and provider identity', () => {
  it('decodes old session shapes for every harness ID without inventing a provider or running model', () => {
    for (const harness of harnesses) {
      const decoded = decodePublic019Session(oldSession(harness), sessionKey);
      expect(decoded.harness).toBe(harness);
      expect(decoded.runningModel).toBeNull();
      expect('provider' in decoded.raw).toBe(false);
      expect(runningModelText(decoded, sessionKey)).toBe('');
    }
  });

  it('keeps new session shapes, including provider bytes, exactly as served', () => {
    for (const harness of harnesses) {
      for (const provider of providers) {
        const decoded = decodePublic019Session(newSession(harness, provider), sessionKey);
        expect(decoded.harness).toBe(harness);
        expect(decoded.raw.provider).toBe(provider);
        expect(decoded.runningModel).toEqual({ id: 'model-y', label: null, harness });
        expect(runningModelText(decoded, sessionKey)).toBe('model-y');
        expect(composerModelText(liveState(decoded))).toBe('model-y');
      }
    }
  });

  it('decodes the same session through a protocol-2 Firehose upsert', () => {
    for (const harness of harnesses) {
      const notice = decodePublic019Notice({
        type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq: 1,
        class: 'session.updated', resource: 'sessions', op: 'upsert', refs: { sessionKey },
        payload: newSession(harness, 'Third.Provider/1'),
      }, sessionKey);
      expect(notice).toMatchObject({ operation: 'session', session: { harness, runningModel: { harness } } });
    }
  });

  it('matches the running model harness against the session harness byte for byte', () => {
    // Fixture overlay art_9492a380 runningModelIdentity rows.
    const sameBytes = decodePublic019Session(
      newSession(' opaque-harness', 'opaque-provider ', { id: 'opaque-model', label: null, harness: ' opaque-harness' }), sessionKey);
    expect(sameBytes.runningModel?.harness).toBe(' opaque-harness');
    expect(runningModelText(sameBytes, sessionKey)).toBe('opaque-model');
    const trimmedSession = decodePublic019Session(
      newSession('opaque-harness', 'opaque-provider ', { id: 'opaque-model', label: null, harness: ' opaque-harness' }), sessionKey);
    expect(runningModelText(trimmedSession, sessionKey)).toBe('');
    // Different registered IDs never match, whatever their names.
    for (const [session, reported] of [['claude', 'codex'], ['cursor', 'Cursor'], ['pi', 'pi '], ['Third-Adapter', 'Third.Adapter']]) {
      const decoded = decodePublic019Session(newSession(session, 'p', { id: 'm', label: 'Label', harness: reported }), sessionKey);
      expect(runningModelText(decoded, sessionKey)).toBe('');
    }
  });

  it('treats a missing, empty or blank running-model harness as unknown', () => {
    for (const harness of [undefined, null, '', '   ', 7]) {
      const decoded = decodePublic019Session(newSession('claude', 'anthropic', { id: 'm', label: 'L', harness }), sessionKey);
      expect(decoded.runningModel).toBeNull();
    }
  });

  it('shows harness-switch transitions between any IDs verbatim', () => {
    for (const [from, to] of [['claude', 'codex'], ['cursor', 'Archive.Adapter+7'], ['pi', 'never-seen-harness/β']]) {
      const marker = decodePublic019Message({
        id: `marker-${to}`, seq: 2, rowVersion: 2, sessionKey, role: 'system', content: '', at: 1,
        messageType: 'marker', marker: { kind: 'harness-switch', from, to },
      }, sessionKey);
      expect(marker).toMatchObject({ kind: 'transition', transition: 'harness', from, to });
    }
  });

  it('keeps assistant harness, model and provider evidence, including null, in message raw fields', () => {
    // Fixture overlay retainedAssistantRows plus explicit transcript provider overlays.
    const rows: Array<{ harness: string | null; model: string | null; provider?: string | null }> = [
      { harness: 'claude', model: null, provider: 'anthropic' },
      { harness: 'cursor', model: null, provider: 'cursor' },
      { harness: 'pi', model: 'opencode-go/gpt-fixture', provider: 'opencode_go' },
      { harness: 'pi', model: 'spark/model', provider: null },
      { harness: 'pi', model: 'spark/model', provider: 'local_openai' },
      { harness: 'pi', model: 'unqualified-model', provider: null },
      { harness: 'Archive.Adapter+7', model: null, provider: 'Archive.Provider/1' },
      { harness: null, model: null, provider: null },
      { harness: 'codex', model: 'model-z' },
    ];
    rows.forEach((row, index) => {
      const decoded = decodePublic019Message({
        id: `a-${index}`, seq: index + 1, rowVersion: index + 1, sessionKey, role: 'assistant', content: 'reply', at: 1, ...row,
      }, sessionKey);
      expect(decoded.raw.harness).toBe(row.harness);
      expect(decoded.raw.model).toBe(row.model);
      if ('provider' in row) expect(decoded.raw.provider).toBe(row.provider);
      else expect('provider' in decoded.raw).toBe(false);
    });
  });
});
