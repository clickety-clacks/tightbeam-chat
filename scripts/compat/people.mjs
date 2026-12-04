// Two people in one Chat conversation with one agent session, against one Tightbeam package on an isolated scratch
// base, with headless browsers and a stand-in model. The owner mints a per-person link in Settings; a second person
// opens it in a separate browser; both post. Fails unless the model receives each post attributed to its sender,
// the Gateway stores each sender, and both pages show both names in the same conversation.
// No secrets and no network model.
// Usage: node scripts/compat/people.mjs <tightbeam package dir> <chat app dir> <out dir> <chromium|webkit>
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const [packageDir, chatDir, outDir] = process.argv.slice(2, 5).map(value => path.resolve(value));
const engine = process.argv[5] ?? 'chromium';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-people-'));
const [base, home, chatHome] = ['base', 'home', 'chat-home'].map(name => path.join(root, name));
for (const dir of [base, home, chatHome, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25511';
const MODEL = 'people-fixture';
const CHAT = 'http://127.0.0.1:4178';
const USER = 'people-owner';
const DEVICE = 'people-device';
const children = [];
const log = name => fs.openSync(path.join(outDir, name), 'a');
const start = (command, args, options, logName) => {
  const out = log(logName);
  const child = spawn(command, args, { ...options, stdio: ['ignore', out, out] });
  children.push(child);
  return child;
};
async function until(check, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await delay(250);
  }
}

// Stand-in OpenAI-compatible model. Records the text of each request's last user message.
const modelRequests = [];
const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part?.text ?? '').join('') : '';
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list', data: [{ object: 'model', id: MODEL, owned_by: 'scratch',
      context_window: 32768, input_modalities: ['text'] }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* recorded as empty */ }
  const last = body.messages?.filter(message => message.role === 'user').at(-1);
  modelRequests.push({ at: new Date().toISOString(), lastUser: textOf(last?.content) });
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = data => response.write(`data: ${JSON.stringify({ ...envelope, ...data })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: `fixture reply ${modelRequests.length}` }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  return response.end('data: [DONE]\n\n');
});

const gatewayEnv = { HOME: home, LANG: 'C.UTF-8', TIGHTBEAM_BASE_DIR: base, TIGHTBEAM_PORT: '25511',
  PATH: [process.env.COMPAT_TOOLS_BIN, path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(':') };
const gatewayBin = path.join(packageDir, 'tightbeam/bin/tightbeam-gateway');
const cli = async (...args) => (await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), [...args, '--as-user', USER],
  { env: gatewayEnv, encoding: 'utf8', timeout: 120_000 })).stdout;
async function pair() {
  const socket = new WebSocket(`${GATEWAY.replace('http', 'ws')}/ws`);
  const result = await new Promise((resolve, reject) => {
    socket.onopen = () => socket.send(JSON.stringify({ type: 'pair_request', protocolVersion: 1, deviceId: DEVICE,
      claimedName: USER, deviceInfo: { platform: 'test', model: 'people' } }));
    socket.onmessage = event => { const frame = JSON.parse(event.data); if (frame.type === 'pair_result') resolve(frame); };
    setTimeout(() => reject(new Error('pairing timed out')), 20_000).unref();
  });
  socket.close();
  if (!result.success) throw new Error(`pairing failed: ${result.reason}`);
}

const { chromium, webkit, devices } = await import(path.join(process.env.COMPAT_TOOLS_DIR ?? '', 'node_modules/playwright/index.mjs'));
let browser;
const consoleLines = [];
const traffic = [];
// Each person has their own browser context: separate storage, as separate devices are.
async function personPage(label, headers) {
  const context = await browser.newContext({
    ...(engine === 'webkit' ? devices['iPhone 13'] : { viewport: { width: 420, height: 900 } }),
    extraHTTPHeaders: headers,
  });
  const page = await context.newPage();
  page.on('console', message => consoleLines.push(`${label} ${message.type()}: ${message.text()}`.slice(0, 600)));
  page.on('pageerror', error => consoleLines.push(`${label} exception: ${error.message}`.slice(0, 600)));
  page.on('request', request => {
    if (!request.url().includes('/__chat/') || request.method() === 'GET') return;
    const body = request.postData();
    traffic.push({ person: label, at: new Date().toISOString(), method: request.method(),
      url: request.url().replace(CHAT, '').split('?')[0], body: body && body.length < 4000 ? body : undefined });
  });
  return page;
}
const articles = page => page.evaluate(() => [...document.querySelectorAll('[role=log] article')]
  .map(node => node.textContent.trim().replace(/\s+/g, ' ').slice(0, 300)));
async function ready(page) {
  await page.waitForSelector('textarea', { timeout: 30_000 });
  await until(async () => /Connected/.test(await page.evaluate(() =>
    document.querySelector('.tb-chat-status-control')?.getAttribute('aria-label') ?? '')), 30_000, 'Connected');
  await delay(1000);
  await page.evaluate(() => [...document.querySelectorAll('[role=dialog] button')]
    .find(b => /close/i.test(b.getAttribute('aria-label') ?? ''))?.click());
}
async function post(page, text) {
  const before = modelRequests.length;
  await page.fill('textarea', text);
  await until(() => page.evaluate(() => !document.querySelector('.tb-chat-send-button')?.disabled), 10_000, 'send enabled');
  await page.click('.tb-chat-send-button');
  await until(() => modelRequests.length > before, 60_000, `model received: ${text}`);
}

const results = [];
let passed = false;
try {
  await new Promise(resolve => provider.listen(25512, '127.0.0.1', resolve));
  start(gatewayBin, ['start'], { env: gatewayEnv, detached: true }, 'gateway.log');
  const version = await until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
  results.push({ gatewayBuild: version.build, gatewayVersion: version.version, engine });
  await pair();
  await cli('onboard', 'local-openai', '--name', 'fixture-local', '--endpoint', 'http://127.0.0.1:25512/v1');
  const sessionKey = await until(async () => JSON.parse(await cli('spawn', '--display', 'Shared agent', '--name', 'test:people',
    '--archetype', 'default', '--host', os.hostname(), '--harness', 'pi', '--model', `fixture-local/${MODEL}`,
    '--effort', 'off', '--key', 'people-spawn')).sessionKey, 300_000, 'session');
  fs.writeFileSync(path.join(root, 'map.json'), JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));
  start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: USER, CHAT_REST_HUMAN_SEND: '1' } }, 'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');
  browser = await (engine === 'webkit' ? webkit : chromium).launch();

  // The owner, behind the tailnet proxy that names them.
  const owner = await personPage('owner', { 'Tailscale-User-Login': 'owner@example.invalid', 'Tailscale-User-Name': 'Fixture Owner' });
  await owner.goto(`${CHAT}/`);
  await ready(owner);
  await post(owner, 'Hello from the owner');

  // The owner mints a link for Alice in Settings.
  await owner.fill('textarea', '/settings');
  await owner.click('.tb-chat-send-button');
  // A bracketed name must not be able to close the Gateway's [from <name>] prefix.
  await owner.getByRole('textbox', { name: 'Share with a person' }).fill('Alice [guest]');
  await owner.getByRole('button', { name: 'Create link' }).click();
  const link = await owner.getByRole('textbox', { name: 'Link for Alice [guest]' }).inputValue();
  results.push({ step: 'minted', link });
  await owner.getByRole('button', { name: /Close/ }).first().click();

  // Alice opens it in her own browser. She is also behind the tailnet proxy, under another login: the link wins.
  const alice = await personPage('alice', { 'Tailscale-User-Login': 'shared-device@example.invalid', 'Tailscale-User-Name': 'Shared Device' });
  await alice.goto(link);
  await ready(alice);
  results.push({ step: 'alice opened', address: alice.url(),
    storedPerson: await alice.evaluate(() => window.localStorage.getItem('tightbeam-chat.person')) });
  await post(alice, 'Hello from Alice');
  await post(owner, 'Welcome, Alice');

  await delay(4000);
  const ownerView = await articles(owner);
  const aliceView = await articles(alice);
  await owner.screenshot({ path: path.join(outDir, 'owner.png') });
  await alice.screenshot({ path: path.join(outDir, 'alice.png') });
  // A reload shows the same names from stored history.
  await alice.reload();
  await ready(alice);
  await delay(2000);
  const aliceReloaded = await articles(alice);
  await alice.screenshot({ path: path.join(outDir, 'alice-reloaded.png') });
  // Alice tries to move to another conversation through the address; she stays on hers.
  const otherSession = 'agent:main:clawline:people-owner:main s_00000000';
  const aliceHistoryRequests = [];
  alice.on('request', request => { if (request.url().includes('/__chat/api/sessions/')) aliceHistoryRequests.push(request.url()); });
  await alice.goto(`${CHAT}/?${new URLSearchParams([['gateway', GATEWAY], ['session', otherSession]])}`);
  await ready(alice);
  await delay(2000);
  const aliceRetargeted = await articles(alice);

  // What the Gateway stored for each message, read through the same history route Chat uses.
  const stored = await owner.evaluate(async ({ sessionKey, gateway }) => {
    const response = await fetch(`/__chat/api/sessions/${encodeURIComponent(sessionKey)}/messages?gateway=${encodeURIComponent(gateway)}&limit=50&tail=true`);
    const body = await response.json();
    return { status: response.status, rows: (body.items ?? []).filter(item => item.role === 'user')
      .map(item => ({ content: item.content, sender: item.sender, submitter: item.submitter ?? null })) };
  }, { sessionKey, gateway: GATEWAY });
  const posts = traffic.filter(entry => entry.url === '/__chat/agent/dispatch' && entry.body?.includes('"verb":"post"'))
    .map(entry => ({ person: entry.person, ...JSON.parse(entry.body) }));
  const prompts = modelRequests.map(request => request.lastUser);
  const has = (view, ...texts) => texts.every(text => view.some(row => row.includes(text)));
  const checks = {
    linkShape: /[?&]person=alice-guest-[0-9a-f]{6}(&|$)/.test(link) && new URL(link).searchParams.get('name') === 'Alice (guest)' &&
      new URL(link).searchParams.get('session') === sessionKey && new URL(link).searchParams.get('gateway') === GATEWAY,
    addressCleaned: !alice.url().includes('person='),
    postsAsOwnerPrincipal: posts.length === 3 && posts.every(item => item.asUser === USER),
    ownerSubmitter: posts.filter(item => item.person === 'owner')
      .every(item => item.params.submitter?.identity === 'owner@example.invalid' && item.params.submitter?.displayName === 'Fixture Owner'),
    aliceSubmitter: posts.filter(item => item.person === 'alice')
      .every(item => /^chat-person:alice-guest-[0-9a-f]{6}$/.test(item.params.submitter?.identity ?? '') && item.params.submitter?.displayName === 'Alice (guest)'),
    modelAttribution: prompts.some(text => text.startsWith('[from Alice (guest)]\n\nHello from Alice')) &&
      prompts.some(text => text.includes('[from Fixture Owner]') && text.includes('Hello from the owner')),
    storedAuthors: stored.rows.length === 3 &&
      stored.rows.find(row => row.content === 'Hello from Alice')?.submitter?.identity?.startsWith('chat-person:alice-') === true &&
      stored.rows.filter(row => row.content !== 'Hello from Alice').every(row => row.submitter?.identity === 'owner@example.invalid'),
    ownerSeesBoth: has(ownerView, 'Alice (guest)', 'Hello from Alice') && has(ownerView, 'Fixture Owner', 'Hello from the owner'),
    aliceSeesBoth: has(aliceView, 'Alice (guest)', 'Hello from Alice') && has(aliceView, 'Fixture Owner', 'Welcome, Alice'),
    aliceSeesBothAfterReload: has(aliceReloaded, 'Alice (guest)', 'Hello from Alice') && has(aliceReloaded, 'Fixture Owner', 'Hello from the owner'),
    aliceStaysOnHerConversation: has(aliceRetargeted, 'Hello from Alice') &&
      aliceHistoryRequests.length > 0 && aliceHistoryRequests.every(url => !url.includes(encodeURIComponent(otherSession))),
    noReadMarkerWritesFromAlice: !traffic.some(entry => entry.person === 'alice' && /read-marker/.test(`${entry.url} ${entry.body ?? ''}`)),
  };
  results.push({ checks, prompts, posts, ownerView, aliceView, aliceReloaded, aliceRetargeted, aliceHistoryRequests, stored });
  process.stdout.write(`${JSON.stringify({ checks, prompts }, null, 2)}\n`);
  passed = Object.values(checks).every(Boolean);
} catch (error) {
  results.push({ fatal: String(error?.message ?? error) });
  process.stderr.write(`${error?.stack ?? error}\n`);
} finally {
  results.push({ passed, traffic, console: consoleLines.slice(-80) });
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  try { await browser?.close(); } catch { /* gone */ }
  try { await run(gatewayBin, ['stop'], { env: gatewayEnv, timeout: 60_000 }); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  process.exit(passed ? 0 : 1);
}
