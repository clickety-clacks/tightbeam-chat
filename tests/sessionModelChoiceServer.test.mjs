// @vitest-environment node
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatServer } from '../server/chat-server.mjs';

const SESSION = 'agent:example:chat?tab=1';
const PRINCIPAL = 'configured-owner';
const SERVICE_TOKEN = 'fixture-service-token';
const DEVICE_TOKEN = 'fixture-session-control-device-token';
const CHAT_ORIGIN = 'http://chat.example';
const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
  cleanups.push(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  resolve(server.address().port);
}));

const fullStatus = {
  sessionKey: SESSION, harness: 'codex', model: 'gpt-6-lunna', effort: null, lastTurnError: 'Invalid model: gpt-6-lunna',
  ownerUserId: PRINCIPAL, internalDetail: 'not for the browser',
  roleModelChoices: [{ model: 'gpt-6-sol', harness: 'codex' }, { model: 'opus', harness: 'claude', context: '1m', effort: 'high' }],
};
const projectedStatus = {
  lastTurnError: 'Invalid model: gpt-6-lunna', harness: 'codex', model: 'gpt-6-lunna',
  roleModelChoices: [{ model: 'gpt-6-sol', harness: 'codex' }, { model: 'opus', harness: 'claude', context: '1m', effort: 'high' }],
};

async function service({ credential = `${DEVICE_TOKEN}\n`, environment = {}, respond } = {}) {
  const seen = [];
  const gateway = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    response.setHeader('content-type', 'application/json');
    if (request.url === '/version') { response.end(JSON.stringify({ version: '0.1.16' })); return; }
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body: text });
    const reply = respond?.(request, text ? JSON.parse(text) : undefined) ?? (request.url.startsWith('/api/session-status')
      ? { body: fullStatus }
      : { body: { ok: true, sessionKey: SESSION, action: 'set_model', status: { ...fullStatus, lastTurnError: null, roleModelChoices: undefined } } });
    response.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body));
  });
  const gatewayPort = await listen(gateway);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-model-choice-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'gateway.json'), JSON.stringify({ port: gatewayPort, cliToken: SERVICE_TOKEN }));
  const credentialFile = path.join(root, 'session-control-credential');
  if (credential !== undefined) await fs.writeFile(credentialFile, credential, { mode: 0o600 });
  const chat = createChatServer({ rootDir: root, publicDir: root, releaseInfo: { tag: 'v0.0.0', sourceCommit: 'x' },
    environment: { TIGHTBEAM_BASE_DIR: root, CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN,
      CHAT_DEFAULT_GATEWAY_ORIGIN: `http://127.0.0.1:${gatewayPort}`, CHAT_DEFAULT_SESSION_KEY: SESSION,
      CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL, CHAT_SESSION_CONTROL_DEVICE_CREDENTIAL_FILE: credentialFile, ...environment } });
  const port = await listen(chat);
  const base = `http://127.0.0.1:${port}`;
  const gatewayQuery = `gateway=${encodeURIComponent(`http://127.0.0.1:${gatewayPort}`)}`;
  const read = async (response) => {
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : undefined };
  };
  return {
    seen,
    config: async () => read(await fetch(`${base}/chat-config.json`)),
    status: async (sessionKey = SESSION, headers = {}) => read(await fetch(
      `${base}/__chat/api/session-status/${encodeURIComponent(sessionKey)}?${gatewayQuery}`,
      { headers: { origin: CHAT_ORIGIN, ...headers } })),
    control: async (body, headers = {}) => read(await fetch(`${base}/__chat/api/session-control?${gatewayQuery}`, {
      method: 'POST', headers: { origin: CHAT_ORIGIN, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body) })),
  };
}

describe('session model choice routes', () => {
  it.each([
    ['unset', { CHAT_SESSION_CONTROL_DEVICE_CREDENTIAL_FILE: undefined }, `${DEVICE_TOKEN}\n`],
    ['missing', {}, undefined],
    ['empty', {}, '  \n'],
  ])('is off when the credential file is %s', async (_label, environment, credential) => {
    const chat = await service({ credential, environment });
    expect((await chat.config()).body.sessionModelChoiceEnabled).toBeUndefined();
    expect((await chat.status()).status).toBe(404);
    expect((await chat.control({ sessionKey: SESSION, action: 'set_model', model: 'gpt-6-luna' })).status).toBe(404);
    expect(chat.seen).toEqual([]);
  });

  it('is off without a configured principal', async () => {
    const chat = await service({ environment: { CHAT_DEFAULT_PRINCIPAL_KEY: undefined } });
    expect((await chat.config()).body.sessionModelChoiceEnabled).toBeUndefined();
    expect((await chat.status()).status).toBe(503);
    expect(chat.seen).toEqual([]);
  });

  it('advertises the choice without revealing the credential', async () => {
    const chat = await service();
    const config = await chat.config();
    expect(config.body).toMatchObject({ sessionKey: SESSION, principalKey: PRINCIPAL, sessionModelChoiceEnabled: true });
    expect(config.text).not.toContain(DEVICE_TOKEN);
  });

  it('reads the configured session’s status with the device credential and returns only the chooser’s fields', async () => {
    const chat = await service();
    const reply = await chat.status();
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(projectedStatus);
    expect(reply.text).not.toContain(DEVICE_TOKEN);
    expect(chat.seen).toEqual([{ method: 'GET', url: `/api/session-status?sessionKey=${encodeURIComponent(SESSION)}`,
      authorization: `Bearer ${DEVICE_TOKEN}`, body: '' }]);
  });

  it('keeps an empty role list and omits role choices the Gateway did not send', async () => {
    let status = { ...fullStatus, roleModelChoices: [] };
    const chat = await service({ respond: () => ({ body: status }) });
    expect((await chat.status()).body.roleModelChoices).toEqual([]);
    status = { ...fullStatus, roleModelChoices: undefined };
    expect('roleModelChoices' in (await chat.status()).body).toBe(false);
  });

  it('refuses the status of any other session', async () => {
    const chat = await service();
    const reply = await chat.status('agent:example:other');
    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe('session_not_configured');
    expect(chat.seen).toEqual([]);
  });

  it('forwards set_model with exactly the allowed fields and the device credential', async () => {
    const chat = await service();
    const typed = await chat.control({ sessionKey: SESSION, action: 'set_model', model: 'gpt-6-luna' });
    expect(typed.status).toBe(200);
    expect(typed.body.ok).toBe(true);
    expect(typed.text).not.toContain(DEVICE_TOKEN);
    const listed = await chat.control({ sessionKey: SESSION, action: 'set_model', model: 'gpt-6-sol', context: '1m', effort: 'high' });
    expect(listed.body.ok).toBe(true);
    expect(chat.seen.map(({ method, url, authorization, body }) => ({ method, url, authorization, body: JSON.parse(body) }))).toEqual([
      { method: 'POST', url: '/api/session-control', authorization: `Bearer ${DEVICE_TOKEN}`,
        body: { sessionKey: SESSION, action: 'set_model', model: 'gpt-6-luna' } },
      { method: 'POST', url: '/api/session-control', authorization: `Bearer ${DEVICE_TOKEN}`,
        body: { sessionKey: SESSION, action: 'set_model', model: 'gpt-6-sol', context: '1m', effort: 'high' } },
    ]);
  });

  it('forwards set_harness with its harness and selection fields', async () => {
    const chat = await service();
    const reply = await chat.control({ sessionKey: SESSION, action: 'set_harness', harness: 'claude', model: 'opus', context: '1m' });
    expect(reply.body.ok).toBe(true);
    expect(chat.seen.map(({ body }) => JSON.parse(body))).toEqual([
      { sessionKey: SESSION, action: 'set_harness', harness: 'claude', model: 'opus', context: '1m' }]);
  });

  it.each([
    ['another action', { sessionKey: SESSION, action: 'set_effort', model: 'm' }, 400, 'unsupported_action'],
    ['no action', { sessionKey: SESSION, model: 'm' }, 400, 'unsupported_action'],
    ['another session', { sessionKey: 'agent:example:other', action: 'set_model', model: 'm' }, 403, 'session_not_configured'],
    ['an extra field', { sessionKey: SESSION, action: 'set_model', model: 'm', asUser: 'someone' }, 400, 'unexpected_field'],
    ['a harness on set_model', { sessionKey: SESSION, action: 'set_model', model: 'm', harness: 'codex' }, 400, 'unexpected_field'],
    ['a missing model', { sessionKey: SESSION, action: 'set_model' }, 400, 'invalid_model'],
    ['an empty model', { sessionKey: SESSION, action: 'set_model', model: ' ' }, 400, 'invalid_model'],
    ['a non-text model', { sessionKey: SESSION, action: 'set_model', model: 5 }, 400, 'invalid_model'],
    ['a missing harness on set_harness', { sessionKey: SESSION, action: 'set_harness', model: 'm' }, 400, 'invalid_harness'],
    ['a non-text effort', { sessionKey: SESSION, action: 'set_model', model: 'm', effort: 3 }, 400, 'invalid_effort'],
    ['a non-text context', { sessionKey: SESSION, action: 'set_model', model: 'm', context: null }, 400, 'invalid_context'],
    ['an array body', [], 400, 'invalid_request'],
    ['malformed JSON', '{', 400, 'invalid_request'],
  ])('refuses %s without calling the Gateway', async (_label, body, status, code) => {
    const chat = await service();
    const reply = await chat.control(body);
    expect(reply.status).toBe(status);
    expect(reply.body.error.code).toBe(code);
    expect(chat.seen).toEqual([]);
  });

  it('returns a not-ok control reply with its code and message, once, without retrying', async () => {
    const chat = await service({ respond: () => ({ body: { ok: false, sessionKey: SESSION, action: 'set_model',
      code: 'model_refused', message: 'Invalid model: gpt-6-sol', status: fullStatus } }) });
    const reply = await chat.control({ sessionKey: SESSION, action: 'set_model', model: 'gpt-6-sol' });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: false, code: 'model_refused', message: 'Invalid model: gpt-6-sol', status: projectedStatus });
    expect(chat.seen).toHaveLength(1);
  });

  it('passes a Gateway error status and code through as not ok', async () => {
    const chat = await service({ respond: () => ({ status: 409, body: { error: { code: 'session_busy', message: 'Busy.' } } }) });
    const reply = await chat.control({ sessionKey: SESSION, action: 'set_model', model: 'gpt-6-sol' });
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({ ok: false, code: 'session_busy', message: 'Busy.' });
    expect(reply.text).not.toContain(DEVICE_TOKEN);
    expect(chat.seen).toHaveLength(1);
  });

  it('refuses a person acting as a user other than the configured owner', async () => {
    const chat = await service({ environment: { CHAT_REST_HUMAN_SEND: '1' } });
    const asOther = { 'x-tightbeam-chat-user': encodeURIComponent('Alice Smith') };
    const status = await chat.status(SESSION, asOther);
    expect(status.status).toBe(403);
    expect(status.body.error.code).toBe('session_control_forbidden');
    const control = await chat.control({ sessionKey: SESSION, action: 'set_model', model: 'm' }, asOther);
    expect(control.status).toBe(403);
    expect(chat.seen).toEqual([]);
    // The configured owner naming themselves is still the owner.
    const asOwner = { 'x-tightbeam-chat-user': encodeURIComponent(PRINCIPAL) };
    expect((await chat.status(SESSION, asOwner)).status).toBe(200);
  });

  it('refuses requests from another origin', async () => {
    const chat = await service();
    const reply = await chat.status(SESSION, { origin: 'http://elsewhere.example' });
    expect(reply.status).toBe(403);
    expect(chat.seen).toEqual([]);
  });
});
