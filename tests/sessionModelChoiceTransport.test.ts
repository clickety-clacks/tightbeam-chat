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
  it('requires the negotiated feature array rather than an object or top-level flag', () => {
    expect(gatewaySupportsUserModelSwitch({ features: ['userModelSwitch'] })).toBe(true);
    expect(gatewaySupportsUserModelSwitch({ features: { userModelSwitch: true } })).toBe(false);
    expect(gatewaySupportsUserModelSwitch({ userModelSwitch: true })).toBe(false);
    expect(gatewaySupportsUserModelSwitch({ features: [], userModelSwitch: true })).toBe(false);
  });
});

describe('the session model choice transport', () => {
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
