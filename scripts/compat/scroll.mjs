// End-to-end check that scrolling up from the newest message stays where the reader put it, against one
// published Tightbeam package, on an isolated scratch base with a stand-in model and headless Chrome.
// Scrolls in small steps, by wheel and with no input event at all (as a native scroller can), in Chat's
// own page and with a host's composer, where the Latest button adds the most space. No secrets and no
// network model.
// Usage: node scripts/compat/scroll.mjs <tightbeam package dir> <chat app dir> <out dir>
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

// Never synchronous: the stand-in model is served by this process, and the Gateway calls it during these.
const run = promisify(execFile);

const [packageDir, chatDir, outDir] = process.argv.slice(2).map(value => path.resolve(value));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-scroll-'));
const [base, home, chatHome] = ['base', 'home', 'chat-home'].map(name => path.join(root, name));
// The packaged CLI takes its org from a .tightbeam-session above its working directory before it reads
// TIGHTBEAM_BASE_DIR. So the CLI and Gateway run from a directory inside the scratch root, and the CLI's
// search for a session file stops there: run from inside an agent's workdir, they still reach only this org.
const work = path.join(root, 'work');
for (const dir of [base, home, chatHome, work, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25501';
const MODEL = 'compat-fixture';
const REPLY = 'scroll fixture reply';
const PROMPTS = 8;
const CHAT = 'http://127.0.0.1:4178';
const USER = 'compat-owner';
const children = [];
const steps = [];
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

// Stand-in OpenAI-compatible model: one fixed reply.
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list',
      data: [{ object: 'model', id: MODEL, owned_by: 'scratch', context_window: 32768 }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  for await (const chunk of request) void chunk;
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = body => response.write(`data: ${JSON.stringify({ ...envelope, ...body })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: REPLY }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  return response.end('data: [DONE]\n\n');
});

const gatewayEnv = { HOME: home, LANG: 'C.UTF-8', TIGHTBEAM_BASE_DIR: base, TIGHTBEAM_PORT: '25501',
  PATH: [process.env.COMPAT_TOOLS_BIN && path.resolve(process.env.COMPAT_TOOLS_BIN), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(':') };
const cliEnv = { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: work };
const gatewayBin = path.join(packageDir, 'tightbeam/bin/tightbeam-gateway');
const startGateway = async () => {
  start(gatewayBin, ['start'], { env: gatewayEnv, cwd: work, detached: true }, 'gateway.log');
  return until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
};
const stopGateway = () => run(gatewayBin, ['stop'], { env: gatewayEnv, cwd: work, timeout: 60_000 });
const cli = async (...args) => (await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), [...args, '--as-user', USER],
  { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 })).stdout;
// assertNoSession runs before the first CLI write; assertScratch after the first user exists.
async function assertNoSession() {
  const identity = await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), ['identity', 'current'],
    { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 }).then(out => `found a session: ${String(out.stdout).trim()}`,
    error => /no \.tightbeam-session marker/.test(String(error.stderr)) ? undefined : String(error.stderr || error.message));
  if (identity) throw new Error(`refusing to continue: the CLI is not on the scratch Gateway (${identity})`);
}
// Stops the run before anything else writes unless the CLI is on the scratch Gateway with an empty org.
async function assertScratch() {
  const listed = JSON.parse(await cli('list'));
  if (listed.sessions?.length > 1 || JSON.stringify(listed.hosts) !== JSON.stringify([os.hostname()])) {
    throw new Error(`refusing to continue: the CLI sees ${listed.sessions?.length} sessions on ${JSON.stringify(listed.hosts)}, not the empty scratch org`);
  }
}

// On an empty local org, add-user with no selected user makes the first user, an admin.
const addFirstUser = () => run(path.join(packageDir, 'tightbeam/bin/tightbeam'), ['add-user', USER, '--admin'],
  { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 });

// Prompts long enough that the conversation scrolls, sent through Chat's REST route as Chat sends them.
async function post(sessionKey, content) {
  const { deviceId } = await (await fetch(`${CHAT}/chat-config.json`)).json();
  const response = await fetch(`${CHAT}/__chat/agent/dispatch`, { method: 'POST',
    headers: { origin: CHAT, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'post', sessionKey, params: { clientMessageId: `c_${crypto.randomUUID()}`,
      deviceId, content, attachments: [] } }) });
  if (!response.ok) throw new Error(`post failed: HTTP ${response.status} ${await response.text()}`);
}
const prompt = i => `scroll seed ${i} end. ${'Some ordinary words to give this message a few lines. '.repeat(8)}`;

// Headless Chrome over the DevTools protocol.
const profile = path.join(root, 'chrome');
let devtools;
let sequence = 0;
const waiting = new Map();
const call = (method, params = {}) => new Promise(resolve => {
  const id = ++sequence;
  waiting.set(id, resolve);
  devtools.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (reply.error || reply.result?.exceptionDetails) throw new Error('page evaluation failed');
  return reply.result.result.value;
}
async function openBrowser() {
  start(process.env.CHROME_BIN ?? 'google-chrome', ['--headless=new', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1100,800',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank'], {}, 'chrome.log');
  const port = await until(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0],
    30_000, 'Chrome');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(item => item.type === 'page'), 10_000, 'Chrome page');
  devtools = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { devtools.onopen = resolve; devtools.onerror = reject; });
  devtools.onmessage = event => {
    const message = JSON.parse(event.data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  await call('Page.enable');
}
const HOST = `window.__hostEvents = []; window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], capabilities: {},
  onEvent(event) { window.__hostEvents.push(event.event); } };`;
const replies = () => evaluate(`[...document.querySelectorAll('[role=log] article')]
  .filter(a => a.textContent.includes(${JSON.stringify(REPLY)})).length`);
// Where the view is, how far that is from the bottom, and whether the Latest button is showing.
const position = () => evaluate(`(() => { const box = document.querySelector('.tb-chat-viewport');
  return { top: box.scrollTop, fromBottom: box.scrollHeight - box.clientHeight - box.scrollTop,
    latest: !!document.querySelector('.tb-chat-scroll-latest') }; })()`);
async function load(expectedReplies) {
  await call('Page.navigate', { url: `${CHAT}/` });
  await until(() => evaluate(`window.__TIGHTBEAM_CHAT_HOST__
    ? window.__hostEvents.includes('ready') && !!document.querySelector('.tb-chat-host-composer-hidden')
    : /Connected/.test(document.querySelector('.tb-chat-status-control')?.getAttribute('aria-label') ?? '')`), 60_000, 'Connected');
  await until(async () => await replies() >= expectedReplies, 120_000, 'the seeded conversation');
  await evaluate(`[...document.querySelectorAll('[role=dialog] button')]
    .find(b => /close/i.test(b.getAttribute('aria-label') ?? ''))?.click()`);
  await atNewest();
}
// Resting at the newest message: the same place for a second, with no Latest button.
async function atNewest() {
  let last;
  let since = 0;
  await until(async () => {
    const now = await position();
    if (now.fromBottom > 1 || now.latest || now.top !== last) { last = now.top; since = Date.now(); return false; }
    return Date.now() - since >= 1000;
  }, 60_000, 'Chat to rest at the newest message');
}
const STEPS = 15;
const STEP = 10;
const gestures = {
  wheel: async gap => {
    const { x, y } = await evaluate(`(() => { const b = document.querySelector('.tb-chat-viewport').getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    for (let i = 0; i < STEPS; i++) {
      await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -STEP });
      await delay(gap);
    }
  },
  'no-input-event': gap => evaluate(`(async () => { const box = document.querySelector('.tb-chat-viewport');
    for (let i = 0; i < ${STEPS}; i++) { box.scrollTop -= ${STEP}; await new Promise(done => setTimeout(done, ${gap})); } })()`),
};
async function scrollsAway(gesture, gap) {
  await evaluate(`document.querySelector('.tb-chat-viewport').scrollTop = 1e9`);
  await atNewest();
  const before = await position();
  await gestures[gesture](gap);
  await delay(500);
  const after = await position();
  const moved = before.top - after.top;
  if (Math.abs(moved - STEPS * STEP) > 2 || !after.latest) {
    throw new Error(`scrolled up ${STEPS * STEP}px, but the view is ${moved}px up (Latest button shown: ${after.latest})`);
  }
}

async function step(name, run) {
  try {
    await run();
    steps.push({ name, passed: true });
  } catch (error) {
    steps.push({ name, passed: false, error: String(error?.message ?? error) });
    try {
      const shot = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(shot.result.data, 'base64'));
    } catch { /* no page to capture */ }
    throw error;
  } finally {
    process.stdout.write(`${JSON.stringify(steps.at(-1) ?? { name })}\n`);
  }
}

let passed = false;
let version;
try {
  await new Promise(resolve => provider.listen(25502, '127.0.0.1', resolve));
  let sessionKey;
  await step('start', async () => {
    version = (await startGateway()).version;
    await assertNoSession();
    await addFirstUser();
    await assertScratch();
    await cli('onboard', 'local-openai', '--name', 'compat-local', '--endpoint', 'http://127.0.0.1:25502/v1');
    // The model catalog takes a moment, and the first session installs the adapters.
    sessionKey = await until(async () => JSON.parse(await cli('spawn', '--display', 'Scroll agent', '--name', 'test:scroll',
      '--archetype', 'default', '--host', os.hostname(), '--harness', 'pi', '--model', `compat-local/${MODEL}`,
      '--effort', 'off', '--key', 'scroll-spawn')).sessionKey, 300_000, 'session');
  });
  fs.writeFileSync(path.join(root, 'map.json'),
    JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));
  start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: USER } }, 'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');
  await openBrowser();
  let expected = 1;
  await step('seed', async () => {
    for (let i = 1; i <= PROMPTS; i++) await post(sessionKey, prompt(i));
    await load(expected);
  });
  for (const page of ['chat-page', 'host-composer']) {
    if (page === 'host-composer') await call('Page.addScriptToEvaluateOnNewDocument', { source: HOST });
    await step(`${page}-load`, () => load(expected));
    for (const gesture of Object.keys(gestures)) {
      // Faster than a frame, so a scroll can land before the button's space does, and slow enough to settle between.
      for (const gap of [16, 100, 300]) await step(`${page}-${gesture}-${gap}ms`, () => scrollsAway(gesture, gap));
    }
    await step(`${page}-follows-new-messages`, async () => {
      await evaluate(`document.querySelector('.tb-chat-viewport').scrollTop = 1e9`);
      await atNewest();
      const before = await position();
      expected = await replies() + 1;
      await post(sessionKey, prompt(page));
      await until(async () => await replies() >= expected, 120_000, 'the new reply');
      await atNewest();
      if ((await position()).top <= before.top) throw new Error('the view did not follow the new messages');
    });
  }
  passed = true;
} catch (error) {
  process.stderr.write(`${error?.message ?? error}\n`);
} finally {
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ version, passed, steps }, null, 2)}\n`);
  try { await stopGateway(); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(passed ? 0 : 1);
}
