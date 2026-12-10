import { describe, expect, it, vi } from 'vitest';
import { gatewaySupportsUserModelSwitch } from '../src/gatewayFeatures';
import { createSessionModelChoiceTransport } from '../src/public019';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' } });

function transportWith(reply: Response) {
  const fetcher = vi.fn(async (_input: string, _init: RequestInit) => reply);
  return { fetcher, transport: createSessionModelChoiceTransport(fetcher, 'https://chat.example/__chat') };
}

describe('the Gateway user model switch', () => {
  it.each([
    ['a features array naming it', { features: ['stale-turn-settlement-v1', 'userModelSwitch'] }, true],
    ['an unnegotiated features object', { features: { userModelSwitch: true } }, false],
    ['an unnegotiated top-level true', { version: '0.1.18', userModelSwitch: true }, false],
    ['an absent feature overriding a top-level true', { features: [], userModelSwitch: true }, false],
    ['today’s features array', { features: ['stale-turn-settlement-v1', 'transcript-filters-v1'] }, false],
    ['a features object setting it to a string', { features: { userModelSwitch: 'true' } }, false],
    ['a top-level string', { userModelSwitch: 'yes' }, false],
    ['no features', { version: '0.1.17' }, false],
    ['an array body', ['userModelSwitch'], false],
    ['null', null, false],
  ])('reads %s', (_label, body, expected) => {
    expect(gatewaySupportsUserModelSwitch(body)).toBe(expected);
  });

  it('is read from the proxied Gateway version and is absent when the read fails', async () => {
    const supported = transportWith(json({ features: ['userModelSwitch'] }));
    expect(await supported.transport.readUserModelSwitch(new AbortController().signal)).toBe(true);
    expect(supported.fetcher.mock.calls[0][0]).toBe('https://chat.example/__chat/gateway/version');
    expect(supported.fetcher.mock.calls[0][1].method).toBe('GET');
    const failed = transportWith(json({ error: { code: 'gateway_unavailable' } }, 502));
    expect(await failed.transport.readUserModelSwitch(new AbortController().signal)).toBe(false);
  });
});

describe('the session model choice transport', () => {
  it('reads the session status through the Chat service and keeps role choices in order', async () => {
    const { fetcher, transport } = transportWith(json({ lastTurnError: 'Invalid model: a', harness: 'codex', model: 'a',
      roleModelChoices: [{ model: 'b', harness: 'codex' }, { model: 'c', context: '1m', effort: 'high' }] }));
    const status = await transport.readSessionStatus('agent:example?x', new AbortController().signal);
    expect(fetcher.mock.calls[0][0]).toBe('https://chat.example/__chat/api/session-status/agent%3Aexample%3Fx');
    expect(status).toEqual({ lastTurnError: 'Invalid model: a', harness: 'codex', model: 'a',
      roleModelChoices: [{ model: 'b', harness: 'codex' }, { model: 'c', context: '1m', effort: 'high' }] });
  });

  it('treats a refused status read as unavailable', async () => {
    const { transport } = transportWith(json({ error: { code: 'auth_failed' } }, 401));
    await expect(transport.readSessionStatus('s', new AbortController().signal)).rejects.toThrow('HTTP 401');
  });

  it.each([
    ['a typed name', { sessionKey: 's', action: 'set_model', model: 'gpt-6-luna' } as const,
      { verb: 'set_model_choice', sessionKey: 's', params: { action: 'set_model', model: 'gpt-6-luna' } }],
    ['a same-harness entry', { sessionKey: 's', action: 'set_model', model: 'gpt-6-sol', context: '1m', effort: 'high' } as const,
      { verb: 'set_model_choice', sessionKey: 's',
        params: { action: 'set_model', model: 'gpt-6-sol', context: '1m', effort: 'high' } }],
    ['a different-harness entry', { sessionKey: 's', action: 'set_harness', harness: 'claude', model: 'opus' } as const,
      { verb: 'set_model_choice', sessionKey: 's', params: { action: 'set_harness', harness: 'claude', model: 'opus' } }],
  ])('posts %s as the fixed dispatch verb', async (_label, request, body) => {
    const { fetcher, transport } = transportWith(json({ ok: true }));
    expect(await transport.controlSession(request)).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('https://chat.example/__chat/agent/dispatch');
    expect(fetcher.mock.calls[0][1].method).toBe('POST');
    expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toEqual(body);
  });

  it('preserves a pending change instead of treating acceptance as application', async () => {
    const { fetcher, transport } = transportWith(json({
      ok: false, pending: true, code: 'tune_pending', message: 'Awaiting confirmation.',
    }, 202));
    expect(await transport.controlSession({ sessionKey: 's', action: 'set_model', model: 'm' }))
      .toEqual({ ok: false, pending: true, code: 'tune_pending', message: 'Awaiting confirmation.' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves an unconfirmed change after an unreadable or dropped proxy answer', async () => {
    for (const response of [
      json({ ok: false, unconfirmed: true, code: 'gateway_unavailable' }, 502),
      new Response('not json', { status: 200 }),
    ]) {
      const { transport } = transportWith(response);
      expect(await transport.controlSession({ sessionKey: 's', action: 'set_model', model: 'm' }))
        .toMatchObject({ ok: false, unconfirmed: true });
    }
  });

  it('answers a refusal with its code and message', async () => {
    const { fetcher, transport } = transportWith(json({ ok: false, code: 'forbidden', message: 'not allowed' }, 403));
    expect(await transport.controlSession({ sessionKey: 's', action: 'set_model', model: 'm' }))
      .toEqual({ ok: false, code: 'forbidden', message: 'not allowed' });
    const refused = transportWith(json({ error: { code: 'invalid_model' } }, 400));
    expect(await refused.transport.controlSession({ sessionKey: 's', action: 'set_model', model: 'm' }))
      .toEqual({ ok: false, code: 'invalid_model' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
