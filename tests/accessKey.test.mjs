// @vitest-environment node
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatServer } from '../server/chat-server.mjs';

const CHAT_ORIGIN = 'https://chat.example';
const SERVICE_TOKEN = 'fixture-service-token';
const SESSION = 'agent:example:chat';
const REFUSED = { status: 401, body: { error: { code: 'sign_in_required' } } };
const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
  cleanups.push(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  resolve(server.address().port);
}));
const temporary = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-access-key-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};

// The command a server's owner runs, as its own process with the server's settings.
const setupCode = (environment) => new Promise((resolve) => {
  execFile(process.execPath, ['bin/chat-setup-code.mjs'], { env: { PATH: process.env.PATH, ...environment } },
    (error, stdout, stderr) => resolve({ exit: error?.code ?? 0, stdout, stderr }));
});
const decode = (code) => JSON.parse(Buffer.from(code.trim(), 'base64url').toString('utf8'));

const roster = [
  { sessionKey: 'agent:a', displayName: 'A', state: 'active', host: 'host-one', harness: 'claude',
    account: { id: 'acct_1', label: 'person@example.com', pinned: true } },
  { sessionKey: 'agent:b', displayName: 'B', state: 'active', host: 'host-two', harness: 'codex',
    account: { id: 'acct_2', label: 'other@example.com', pinned: false } },
  { sessionKey: 'agent:c', displayName: 'C', state: 'active', account: null },
];

/** A stand-in Gateway that records what reaches it, and a running Chat server in front of it. */
async function service({ environment = {}, respond } = {}) {
  const seen = [];
  const record = (request, body) => seen.push({ url: request.url, headers: request.headers, raw: JSON.stringify(request.rawHeaders), body });
  const gateway = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    record(request, text);
    const reply = request.url === '/version' ? { body: { version: '0.1.18' } }
      : respond?.(request) ?? { body: text.includes('"inspect"') ? { result: { sessions: roster } } : { items: [] } };
    response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
  gateway.on('upgrade', (request, socket) => {
    record(request, '');
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    cleanups.push(() => socket.destroy());
  });
  const gatewayPort = await listen(gateway);
  const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
  const root = await temporary();
  await fs.writeFile(path.join(root, 'gateway.json'), JSON.stringify({ port: gatewayPort, cliToken: SERVICE_TOKEN }));
  await fs.writeFile(path.join(root, 'index.html'), '<main>Chat</main>');
  const port = await listen(createChatServer({ rootDir: root, publicDir: root, releaseInfo: { tag: 'v0.0.0', sourceCommit: 'x' },
    environment: { HOME: root, TIGHTBEAM_BASE_DIR: root, CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
      CHAT_DEFAULT_SESSION_KEY: SESSION, CHAT_DEFAULT_PRINCIPAL_KEY: 'example-user', ...environment } }));
  const get = async (route, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers });
    const text = await response.text();
    try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
  };
  // The status a WebSocket upgrade gets, and the body of a refused one.
  const upgrade = (route, headers = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: route, headers: { connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': crypto.randomBytes(16).toString('base64'), origin: CHAT_ORIGIN, ...headers } });
    request.on('upgrade', (reply, socket) => { socket.destroy(); resolve({ status: reply.statusCode }); });
    request.on('response', async (reply) => {
      const chunks = [];
      for await (const chunk of reply) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: reply.statusCode, ...(text ? { body: JSON.parse(text) } : {}) });
    });
    request.on('error', reject);
    request.end();
  });
  const bridge = `/gateway/${encodeURIComponent(gatewayOrigin)}`;
  return { seen, get, upgrade, http: ['/chat-config.json', '/__chat/api/tuner/roster', '/__chat/gateway/version', `${bridge}/api/sessions`],
    sockets: ['/__chat/api/tuner/changes?protocolVersion=2', `${bridge}/ws/changes`], bridge };
}

/** A key made the way a server's owner makes it. */
async function ownerKey() {
  const file = path.join(await temporary(), 'private', 'access-key');
  const code = await setupCode({ CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN, CHAT_ACCESS_KEY_FILE: file });
  return { file, code, key: decode(code.stdout).key };
}

describe('setup code command', () => {
  it('creates an owner-private key once and prints a code the server accepts', async () => {
    const { file, code, key } = await ownerKey();
    expect(code.exit).toBe(0);
    expect(code.stdout).toMatch(/^[A-Za-z0-9_-]+\n$/);
    expect(decode(code.stdout)).toEqual({ v: 1, server: CHAT_ORIGIN, key });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.readFile(file, 'utf8')).trim()).toBe(key);
    expect(code.stderr).not.toContain(key);
    const again = await setupCode({ CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN, CHAT_ACCESS_KEY_FILE: file });
    expect(again).toEqual({ exit: 0, stdout: code.stdout, stderr: '' });
    const chat = await service({ environment: { CHAT_ACCESS_KEY_FILE: file } });
    expect((await chat.get('/chat-config.json', { authorization: `Bearer ${key}` })).body).toMatchObject({ sessionKey: SESSION });
  });

  it('leaves the key out for a server without one, and explains a missing address or unusable key', async () => {
    expect(decode((await setupCode({ CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN })).stdout)).toEqual({ v: 1, server: CHAT_ORIGIN });
    const unset = await setupCode({});
    expect(unset).toMatchObject({ exit: 1, stdout: '' });
    expect(unset.stderr).toContain('CHAT_PUBLIC_ORIGIN');
    const empty = path.join(await temporary(), 'access-key');
    await fs.writeFile(empty, '\n');
    expect(await setupCode({ CHAT_PUBLIC_ORIGIN: CHAT_ORIGIN, CHAT_ACCESS_KEY_FILE: empty })).toMatchObject({ exit: 1, stdout: '' });
    expect(await fs.readFile(empty, 'utf8')).toBe('\n');
  });
});

describe('access key', () => {
  it('refuses HTTP and WebSockets without the key, before anything reaches a Gateway', async () => {
    const { file, key } = await ownerKey();
    const chat = await service({ environment: { CHAT_ACCESS_KEY_FILE: file } });
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: key }, { cookie: 'tightbeam_chat_key=wrong' },
      { cookie: `other=${key}` }]) {
      for (const route of chat.http) expect(await chat.get(route, headers), route).toEqual(REFUSED);
      for (const route of chat.sockets) expect(await chat.upgrade(route, headers), route).toEqual(REFUSED);
    }
    expect(chat.seen).toEqual([]);
    // The page's own files, and the version the installed updater checks, need no key.
    expect((await chat.get('/')).status).toBe(200);
    expect((await chat.get('/__chat/version')).body).toMatchObject({ product: 'tightbeam-chat', tag: 'v0.0.0' });
  });

  it('serves HTTP and WebSockets with the Bearer header or the cookie, and never passes the key on', async () => {
    const { file, key } = await ownerKey();
    const chat = await service({ environment: { CHAT_ACCESS_KEY_FILE: file } });
    for (const headers of [{ authorization: `Bearer ${key}` }, { cookie: `theme=dark; tightbeam_chat_key=${key}` }]) {
      for (const route of chat.http) {
        const reply = await chat.get(route, headers);
        expect(reply.status, route).toBe(200);
        expect(JSON.stringify(reply.body)).not.toContain(key);
      }
      for (const route of chat.sockets) expect(await chat.upgrade(route, headers), route).toEqual({ status: 101 });
    }
    const bridged = chat.seen.filter(({ url }) => url === '/api/sessions');
    expect(bridged.map(({ headers }) => headers.authorization)).toEqual([undefined, undefined]);
    expect(chat.seen.filter(({ url }) => url.startsWith('/ws/changes'))).toHaveLength(4);
    expect(JSON.stringify(chat.seen)).not.toContain(key);
    // A Gateway sign-in of the caller's own still goes to the Gateway it names.
    await chat.get(`${chat.bridge}/api/sessions`, { cookie: `tightbeam_chat_key=${key}`, authorization: 'Bearer gateway-token' });
    expect(chat.seen.at(-1).headers.authorization).toBe('Bearer gateway-token');
  });

  it('still acts as the user a request names', async () => {
    const { file, key } = await ownerKey();
    const chat = await service({ environment: { CHAT_ACCESS_KEY_FILE: file } });
    await chat.get('/__chat/api/tuner/roster', { authorization: `Bearer ${key}`, 'x-tightbeam-chat-user': 'another-user' });
    expect(JSON.parse(chat.seen.at(-1).body)).toMatchObject({ verb: 'inspect', asUser: 'another-user' });
  });

  it('refuses rather than serving openly when the configured key cannot be read', async () => {
    const root = await temporary();
    await fs.writeFile(path.join(root, 'empty'), '\n');
    for (const file of [path.join(root, 'missing'), path.join(root, 'empty'), '']) {
      const chat = await service({ environment: { CHAT_ACCESS_KEY_FILE: file } });
      for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: 'Bearer null' }, { cookie: 'tightbeam_chat_key=' }]) {
        for (const route of chat.http) expect(await chat.get(route, headers), route).toEqual(REFUSED);
        for (const route of chat.sockets) expect(await chat.upgrade(route, headers), route).toEqual(REFUSED);
      }
      expect(chat.seen).toEqual([]);
    }
  });

  it('changes nothing when no key is configured', async () => {
    const chat = await service();
    for (const route of chat.http) expect((await chat.get(route)).status, route).toBe(200);
    for (const route of chat.sockets) expect(await chat.upgrade(route), route).toEqual({ status: 101 });
    await chat.get(`${chat.bridge}/api/sessions`, { authorization: 'Bearer gateway-token' });
    expect(chat.seen.at(-1).headers.authorization).toBe('Bearer gateway-token');
  });
});

describe('Tuner roster', () => {
  it('names each agent’s host and the account it is pinned to', async () => {
    const chat = await service();
    const { body } = await chat.get('/__chat/api/tuner/roster');
    expect(body.agents.map(({ sessionKey, host, pinnedAccountId }) => ({ sessionKey, host, pinnedAccountId }))).toEqual([
      { sessionKey: 'agent:a', host: 'host-one', pinnedAccountId: 'acct_1' },
      { sessionKey: 'agent:b', host: 'host-two', pinnedAccountId: null },
      { sessionKey: 'agent:c', host: null, pinnedAccountId: null },
    ]);
    expect(JSON.stringify(body)).not.toContain('example.com');
  });
});
