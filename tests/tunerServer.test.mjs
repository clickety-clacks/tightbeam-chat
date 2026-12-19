// @vitest-environment node
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatServer } from '../server/chat-server.mjs';

const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
  cleanups.push(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  resolve(server.address().port);
}));

/** A running Chat server in front of a stand-in Gateway; `respond` answers each read by path or verb. */
async function service(respond) {
  const seen = [];
  const gateway = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const name = body?.verb ?? request.url.split('?')[0];
    if (name !== '/version') seen.push({ method: request.method, url: request.url, body });
    const reply = name === '/version' ? { body: { version: '0.1.18' } }
      : respond[name] ?? { status: 404, body: { error: { code: 'not_found' } } };
    response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
  const gatewayPort = await listen(gateway);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-tuner-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'gateway.json'), JSON.stringify({ port: gatewayPort, cliToken: 'fixture-token' }));
  const port = await listen(createChatServer({ rootDir: root, publicDir: root, releaseInfo: { tag: 'v0.0.0', sourceCommit: 'x' },
    environment: { HOME: root, TIGHTBEAM_BASE_DIR: root, CHAT_PUBLIC_ORIGIN: 'http://chat.example',
      CHAT_DEFAULT_GATEWAY_ORIGIN: `http://127.0.0.1:${gatewayPort}`, CHAT_DEFAULT_SESSION_KEY: 'agent:example',
      CHAT_DEFAULT_PRINCIPAL_KEY: 'example-user' } }));
  return { seen, get: async (route, init) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, init);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  } };
}

const account = { id: 'acct_1', label: 'person@example.com', harness: 'claude', host: 'host-one', provider: 'anthropic', slot: 'a',
  serving: true, enabled: true, lastError: { code: 'X', message: 'person@example.com' }, limits: [] };
const result = { accountId: 'acct_1', status: 'live', error: null,
  summary: { label: 'person@example.com', plan: 'max', subscriptionStatus: 'active' },
  sample: { accountId: 'acct_1', label: 'person@example.com', plan: 'max', observedAt: 1000, ageSeconds: 4, serving: true,
    diagnostics: [{ code: 'RAW', message: 'raw provider payload' }],
    windows: [{ id: 'five_hour', name: 'Five hour', scope: 'account', model: null, usedPercent: 42.5, resetsAt: 2000, windowSeconds: 18000 }] } };
const reads = { '/api/accounts': { body: { accounts: [account] } },
  '/api/capacity': { body: { generatedAt: 1, counts: { live: 1 }, results: [result, { accountId: 'acct_2', status: 'error', sample: null, error: { code: 'CREDENTIAL_EXPIRED', message: 'raw' } }] } } };

describe('Tuner roster', () => {
  it('names each active agent’s host and the account it is pinned to', async () => {
    const chat = await service({ inspect: { body: { result: { sessions: [
      { sessionKey: 'agent:a', displayName: 'A', state: 'active', host: 'host-one', account: { id: 'acct_1', label: 'person@example.com', pinned: true } },
      { sessionKey: 'agent:b', displayName: 'B', state: 'active', host: 'host-two', account: { id: 'acct_2', label: 'other@example.com', pinned: false } },
      { sessionKey: 'agent:c', displayName: 'C', state: 'active', account: null },
    ] } } } });
    const { status, body } = await chat.get('/__chat/api/tuner/roster');
    const rest = { parent: null, archetype: null, harness: null, model: null, effort: null };
    expect(status).toBe(200);
    expect(body).toEqual({ incompleteCount: 0, agents: [
      { sessionKey: 'agent:a', displayName: 'A', ...rest, host: 'host-one', pinnedAccountId: 'acct_1' },
      { sessionKey: 'agent:b', displayName: 'B', ...rest, host: 'host-two', pinnedAccountId: null },
      { sessionKey: 'agent:c', displayName: 'C', ...rest, host: null, pinnedAccountId: null },
    ] });
  });
});

describe('Tuner plan usage', () => {
  it('returns only what the plan-usage view reads, as the acting user', async () => {
    const chat = await service(reads);
    const { status, body } = await chat.get('/__chat/api/tuner/plan-usage', { headers: { 'x-tightbeam-chat-user': 'another%20user' } });
    expect(status).toBe(200);
    expect(body).toEqual({
      accounts: { accounts: [{ id: 'acct_1', harness: 'claude', host: 'host-one', serving: true }] },
      capacity: { results: [
        { accountId: 'acct_1', sample: { observedAt: 1000, windows: [{ usedPercent: 42.5, resetsAt: 2000, model: null }] },
          error: null, summary: { subscriptionStatus: 'active' } },
        { accountId: 'acct_2', sample: null, error: { code: 'CREDENTIAL_EXPIRED' }, summary: null },
      ] },
    });
    expect(JSON.stringify(body)).not.toMatch(/example\.com|raw/i);
    expect(chat.seen.map(({ method, url }) => `${method} ${url}`).sort())
      .toEqual(['GET /api/accounts?asUser=another+user', 'GET /api/capacity?asUser=another+user']);
  });

  it.each([
    ['has neither read', {}],
    ['lacks the capacity read', { '/api/accounts': reads['/api/accounts'] }],
    ['has provider accounts turned off', {
      '/api/accounts': { status: 503, body: { error: { code: 'PROVIDER_ACCOUNTS_DISABLED' } } },
      '/api/capacity': { status: 503, body: { error: { code: 'CAPACITY_DISABLED' } } } }],
  ])('says plan usage is unavailable when the Gateway %s', async (_label, respond) => {
    const chat = await service(respond);
    expect(await chat.get('/__chat/api/tuner/plan-usage'))
      .toEqual({ status: 404, body: { error: { code: 'plan_usage_unavailable' } } });
    // A route this server does not have stays distinguishable from that.
    expect(await chat.get('/__chat/api/tuner/no-such-route')).toEqual({ status: 404, body: { error: { code: 'not_found' } } });
  });

  it('shows accounts without plans, and reports other refusals as failures without their text', async () => {
    const none = await service({ ...reads, '/api/capacity': { status: 409, body: { error: { code: 'NO_ACCOUNTS_ONBOARDED' } } } });
    expect((await none.get('/__chat/api/tuner/plan-usage')).body).toMatchObject({ accounts: { accounts: [{ id: 'acct_1' }] }, capacity: { results: [] } });
    const refused = await service({ ...reads, '/api/capacity': { status: 503, body: { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'raw' } } } });
    expect(await refused.get('/__chat/api/tuner/plan-usage')).toEqual({ status: 502, body: { error: { code: 'gateway_refused' } } });
  });

  it('is read-only', async () => {
    const chat = await service(reads);
    expect((await chat.get('/__chat/api/tuner/plan-usage', { method: 'POST' })).status).toBe(405);
    expect(chat.seen).toEqual([]);
  });
});
