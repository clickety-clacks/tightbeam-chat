// @vitest-environment node
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createChatServer, modelChoiceDispatch, modelChoiceReply, parseServiceHttpTarget, projectSessionStatus,
} from '../server/chat-server.mjs';

const SESSION = 'agent:example:chat?tab=1';
const PRINCIPAL = 'configured-owner';
const SERVICE_TOKEN = 'fixture-service-token';
const CHAT_ORIGIN = 'http://chat.example';
const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
  cleanups.push(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  resolve(server.address().port);
}));

const gatewayStatus = {
  sessionKey: SESSION, lastTurnError: 'Invalid model: gpt-6-lunna', internalDetail: 'not for the browser',
  display: { model: 'gpt-6-lunna', harness: 'codex', host: 'not for the browser' },
  capabilities: { setModel: { supported: true } },
  roleModelChoices: [
    { model: 'gpt-6-sol', harness: 'codex', extra: 'dropped' },
    { model: 'opus', harness: 'claude', context: '1m', effort: 'high' },
    { model: 'zeta' },
  ],
};
const projectedStatus = {
  lastTurnError: 'Invalid model: gpt-6-lunna', harness: 'codex', model: 'gpt-6-lunna',
  roleModelChoices: [
    { model: 'gpt-6-sol', harness: 'codex' },
    { model: 'opus', harness: 'claude', context: '1m', effort: 'high' },
    { model: 'zeta' },
  ],
};

async function service({ respond, environment = {} } = {}) {
  const seen = [];
  const gateway = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    response.setHeader('content-type', 'application/json');
    if (request.url === '/version') { response.end(JSON.stringify({ version: '0.1.16' })); return; }
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
      body: text ? JSON.parse(text) : undefined });
    const reply = respond?.(request, text ? JSON.parse(text) : undefined) ?? (request.url.startsWith('/api/session-status')
      ? { body: gatewayStatus } : { body: { result: { ok: true, projectionCommitted: true, applies: 'now', sessionKey: SESSION } } });
    response.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body));
  });
  const gatewayPort = await listen(gateway);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-model-choice-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'gateway.json'), JSON.stringify({ port: gatewayPort, cliToken: SERVICE_TOKEN }));
  const chat = createChatServer({ rootDir: root, publicDir: root, releaseInfo: { tag: 'v0.0.0', sourceCommit: 'x' },
    environment: { TIGHTBEAM_BASE_DIR: root, CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN,
      CHAT_DEFAULT_GATEWAY_ORIGIN: `http://127.0.0.1:${gatewayPort}`, CHAT_DEFAULT_SESSION_KEY: SESSION,
      CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL, ...environment } });
  const port = await listen(chat);
  const base = `http://127.0.0.1:${port}`;
  const gatewayQuery = `gateway=${encodeURIComponent(`http://127.0.0.1:${gatewayPort}`)}`;
  const read = async (response) => {
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : undefined };
  };
  return {
    seen,
    status: async (sessionKey = SESSION, headers = {}) => read(await fetch(
      `${base}/__chat/api/session-status/${encodeURIComponent(sessionKey)}?${gatewayQuery}`,
      { headers: { origin: CHAT_ORIGIN, ...headers } })),
    dispatch: async (body, headers = {}) => read(await fetch(`${base}/__chat/agent/dispatch?${gatewayQuery}`, {
      method: 'POST', headers: { origin: CHAT_ORIGIN, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body) })),
  };
}

const choice = (params, extra = {}) => ({ verb: 'set_model_choice', sessionKey: SESSION, params, ...extra });

describe('model choice dispatch', () => {
  it.each([
    ['a typed name', { action: 'set_model', model: 'gpt-6-luna' },
      { setting: 'set_model', model: 'gpt-6-luna' }],
    ['a listed entry with context and effort', { action: 'set_model', model: 'gpt-6-sol', context: '1m', effort: 'high' },
      { setting: 'set_model', model: 'gpt-6-sol', context: '1m', effort: 'high' }],
    ['a harness change', { action: 'set_harness', harness: 'claude', model: 'opus', context: '1m' },
      { setting: 'set_harness', model: 'opus', context: '1m', harness: 'claude' }],
  ])('forwards %s once as tune on the page’s session, as the person', async (_label, params, forwarded) => {
    const chat = await service();
    const reply = await chat.dispatch(choice(params));
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true });
    expect(chat.seen).toEqual([{ method: 'POST', url: '/agent/dispatch', authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { verb: 'tune', asUser: PRINCIPAL, sessionKey: SESSION, params: forwarded } }]);
  });

  it('names the acting person, not the owner, as asUser', async () => {
    const chat = await service({ environment: { CHAT_REST_HUMAN_SEND: '1' } });
    await chat.dispatch(choice({ action: 'set_model', model: 'm' }),
      { 'x-tightbeam-chat-user': encodeURIComponent('Alice Smith') });
    expect(chat.seen.map(({ body }) => body.asUser)).toEqual(['Alice Smith']);
  });

  it.each([
    ['another action', { action: 'set_effort', model: 'm' }, {}, 'unsupported_action'],
    ['no action', { model: 'm' }, {}, 'unsupported_action'],
    ['a non-text action', { action: ['set_model'], model: 'm' }, {}, 'unsupported_action'],
    ['an extra param', { action: 'set_model', model: 'm', mode: 'x' }, {}, 'unexpected_field'],
    ['a harness on set_model', { action: 'set_model', model: 'm', harness: 'codex' }, {}, 'unexpected_field'],
    ['a missing model', { action: 'set_model' }, {}, 'invalid_model'],
    ['an empty model', { action: 'set_model', model: ' ' }, {}, 'invalid_model'],
    ['a non-text model', { action: 'set_model', model: 5 }, {}, 'invalid_model'],
    ['a missing harness on set_harness', { action: 'set_harness', model: 'm' }, {}, 'invalid_harness'],
    ['an empty harness on set_harness', { action: 'set_harness', model: 'm', harness: '' }, {}, 'invalid_harness'],
    ['a non-text effort', { action: 'set_model', model: 'm', effort: 3 }, {}, 'invalid_effort'],
    ['an empty effort', { action: 'set_model', model: 'm', effort: '' }, {}, 'invalid_effort'],
    ['a null context', { action: 'set_model', model: 'm', context: null }, {}, 'invalid_context'],
    ['an extra top-level field', { action: 'set_model', model: 'm' }, { asUser: 'someone' }, 'unexpected_field'],
    ['no session', { action: 'set_model', model: 'm' }, { sessionKey: '' }, 'invalid_session'],
    ['params that are not an object', ['set_model'], {}, 'invalid_request'],
  ])('refuses %s without calling the Gateway', async (_label, params, extra, code) => {
    const chat = await service();
    const reply = await chat.dispatch(choice(params, extra));
    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe(code);
    expect(chat.seen).toEqual([]);
  });

  it('still refuses verbs outside the fixed list', async () => {
    const chat = await service();
    const reply = await chat.dispatch({ verb: 'tune', sessionKey: SESSION, params: { setting: 'set_model', model: 'm' } });
    expect(reply.status).toBe(404);
    expect(chat.seen).toEqual([]);
  });

  it('returns a Gateway refusal’s code and message, once, without retrying', async () => {
    const chat = await service({ respond: () => ({ status: 403,
      body: { error: { code: 'forbidden', message: 'not allowed', detail: 'dropped' } } }) });
    const reply = await chat.dispatch(choice({ action: 'set_model', model: 'gpt-6-sol' }));
    expect(reply.status).toBe(403);
    expect(reply.body).toEqual({ ok: false, code: 'forbidden', message: 'not allowed' });
    expect(chat.seen).toHaveLength(1);
  });

  it('returns an incompatible CLI refusal unchanged when the Gateway version has not moved', async () => {
    const chat = await service({ respond: () => ({ status: 426, body: { error: { code: 'incompatible_cli', message: 'old' } } }) });
    const reply = await chat.dispatch(choice({ action: 'set_model', model: 'gpt-6-sol' }));
    expect(reply.body).toEqual({ ok: false, code: 'incompatible_cli', message: 'old' });
    expect(chat.seen).toHaveLength(1);
  });

  it.each([
    { ok: true, accepted: true, changeId: 'queued-change-1', applies: 'after_turn', projectionCommitted: false },
    { ok: true, accepted: true, applies: 'after_turn', projectionCommitted: true },
    { ok: true, accepted: true, applies: 'now', projectionCommitted: false },
    { ok: true },
  ])('keeps an accepted but unconfirmed tune pending: %j', async (result) => {
    const chat = await service({ respond: () => ({ body: { result } }) });
    const reply = await chat.dispatch(choice({ action: 'set_model', model: 'gpt-6-sol' }));
    expect(reply.status).toBe(202);
    expect(reply.body).toEqual({ ok: false, pending: true, code: 'tune_pending',
      message: 'Model change is awaiting confirmation. Your message has not been sent.' });
    expect(chat.seen).toHaveLength(1);
  });

  it('reports a tune applied before a dropped answer as unconfirmed without retrying', async () => {
    let selected;
    const chat = await service({ respond: (request, body) => {
      selected = body.params.model;
      request.socket.destroy();
      return { body: { result: { ok: true, projectionCommitted: true, applies: 'now' } } };
    } });
    const reply = await chat.dispatch(choice({ action: 'set_model', model: 'gpt-6-sol' }));
    expect(selected).toBe('gpt-6-sol');
    expect(reply.body).toEqual({ ok: false, unconfirmed: true, code: 'gateway_unavailable',
      message: 'Model change could not be confirmed. Your message has not been sent.' });
    expect(chat.seen).toHaveLength(1);
  });

  it('is not ok when a successful reply does not say ok: true', async () => {
    const chat = await service({ respond: () => ({ body: { result: { ok: false, code: 'model_refused',
      message: 'Invalid model: gpt-6-sol' } } }) });
    const reply = await chat.dispatch(choice({ action: 'set_model', model: 'gpt-6-sol' }));
    expect(reply.body).toEqual({ ok: false, code: 'model_refused', message: 'Invalid model: gpt-6-sol' });
  });
});

describe('model choice helpers', () => {
  it('builds the tune dispatch with only the allowed fields', () => {
    expect(modelChoiceDispatch(choice({ action: 'set_model', model: 'gpt-6-luna' }), 'person')).toEqual({
      dispatch: { verb: 'tune', asUser: 'person', sessionKey: SESSION, params: { setting: 'set_model', model: 'gpt-6-luna' } } });
  });

  it.each([
    [200, { ok: true, projectionCommitted: true, applies: 'now' }, { ok: true }],
    [200, { result: { ok: true, projectionCommitted: true, applies: 'now' } }, { ok: true }],
    [200, { result: { ok: true, accepted: true, projectionCommitted: true, applies: 'next_turn' } }, { ok: true }],
    [200, { ok: true, result: { ok: false, code: 'refused' } }, { ok: false, code: 'refused' }],
    [200, { result: { sessionKey: SESSION } }, { ok: false, unconfirmed: true, code: 'http-200', message: 'Model change could not be confirmed. Your message has not been sent.' }],
    [200, { ok: 'true' }, { ok: false, unconfirmed: true, code: 'http-200', message: 'Model change could not be confirmed. Your message has not been sent.' }],
    [500, { ok: true }, { ok: false, unconfirmed: true, code: 'http-500', message: 'Model change could not be confirmed. Your message has not been sent.' }],
    [409, { error: { code: 'session_busy', message: 'Busy.' } }, { ok: false, code: 'session_busy', message: 'Busy.' }],
    [400, { result: { ok: false, error: { code: 'bad', message: 'Bad.' } } }, { ok: false, code: 'bad', message: 'Bad.' }],
  ])('reduces a %s reply %j', (status, body, expected) => {
    expect(modelChoiceReply(status, JSON.stringify(body))).toEqual(expected);
  });

  it('reduces an unreadable reply to its HTTP status', () => {
    expect(modelChoiceReply(502, 'not json')).toEqual({ ok: false, unconfirmed: true, code: 'http-502', message: 'Model change could not be confirmed. Your message has not been sent.' });
  });
});

describe('session status route', () => {
  it('maps to the Gateway status read as the person', () => {
    expect(parseServiceHttpTarget(`/__chat/api/session-status/${encodeURIComponent(SESSION)}`,
      { gatewayOrigin: 'https://gateway.example', principalKey: 'Alice Smith' })).toEqual({
      kind: 'session-status', gatewayOrigin: 'https://gateway.example', sessionKey: SESSION,
      path: `/api/session-status?sessionKey=${encodeURIComponent(SESSION)}&asUser=Alice+Smith` });
    expect(parseServiceHttpTarget('/__chat/api/session-status/a?extra=1',
      { gatewayOrigin: 'https://gateway.example', principalKey: 'p' })).toBeUndefined();
  });

  it('forwards with the service credential and asUser, and returns only the chooser’s fields in order', async () => {
    const chat = await service();
    const reply = await chat.status();
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(projectedStatus);
    expect(reply.text).not.toContain('not for the browser');
    expect(chat.seen).toEqual([{ method: 'GET',
      url: `/api/session-status?${new URLSearchParams([['sessionKey', SESSION], ['asUser', PRINCIPAL]])}`,
      authorization: `Bearer ${SERVICE_TOKEN}`, body: undefined }]);
  });

  it('passes a Gateway refusal through, so the browser treats the status as unavailable', async () => {
    const chat = await service({ respond: () => ({ status: 401, body: { error: { code: 'auth_failed' } } }) });
    const reply = await chat.status();
    expect(reply.status).toBe(401);
    expect(reply.body).toEqual({ error: { code: 'auth_failed' } });
  });

  it('keeps an empty role list and omits role choices the Gateway did not send', () => {
    expect(projectSessionStatus({ ...gatewayStatus, roleModelChoices: [] }).roleModelChoices).toEqual([]);
    const { roleModelChoices: _omitted, ...withoutChoices } = gatewayStatus;
    expect('roleModelChoices' in projectSessionStatus(withoutChoices)).toBe(false);
    expect(projectSessionStatus({ lastTurnError: null })).toEqual({ lastTurnError: null, harness: null, model: null });
    expect(projectSessionStatus({ harness: 'pi', model: 'm', display: { harness: 'codex' } }))
      .toMatchObject({ harness: 'pi', model: 'm' });
    expect(projectSessionStatus([])).toBeUndefined();
  });
});
