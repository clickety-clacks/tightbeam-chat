// End-to-end check of Tuner on the web against one published Tightbeam package, on an isolated scratch
// base with a stand-in model and headless Chrome. Checks Chat at / is unchanged, then Tuner at
// /tuner, and keeps screenshots of what it saw. No secrets and no network model.
// Usage: node scripts/compat/tuner.mjs <tightbeam package dir> <chat app dir> <out dir>
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const [packageDir, chatDir, outDir] = process.argv.slice(2).map(value => path.resolve(value));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tuner-e2e-'));
const [base, home, chatHome] = ['base', 'home', 'chat-home'].map(name => path.join(root, name));
// The packaged CLI takes its org from a .tightbeam-session above its working directory before it reads
// TIGHTBEAM_BASE_DIR. So the CLI and Gateway run from a directory inside the scratch root, and the CLI's
// search for a session file stops there: run from inside an agent's workdir, they still reach only this org.
const work = path.join(root, 'work');
for (const dir of [base, home, chatHome, work, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25501';
const MODEL = 'compat-fixture';
const REPLY = 'tuner fixture reply';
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
  let last;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`timed out: ${typeof label === 'function' ? await label() : label}${last ? ` (${last.message})` : ''}`);
    await delay(250);
  }
}

// Stand-in OpenAI-compatible model: one fixed reply, after "wait N" seconds when the prompt asks.
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list',
      data: [{ object: 'model', id: MODEL, owned_by: 'scratch', context_window: 32768 }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  // The newest request in the conversation decides, so an older one in its history does not.
  const wait = [...body.matchAll(/please wait (\d+)/g)].at(-1);
  if (wait) await delay(Number(wait[1]) * 1000);
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = value => response.write(`data: ${JSON.stringify({ ...envelope, ...value })}\n\n`);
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
let gateway;
const startGateway = async () => {
  gateway = start(gatewayBin, ['start'], { env: gatewayEnv, cwd: work, detached: true }, 'gateway.log');
  return until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
};
const stopGateway = async () => {
  await run(gatewayBin, ['stop'], { env: gatewayEnv, cwd: work, timeout: 60_000 });
  await until(() => fetch(`${GATEWAY}/version`).then(() => false, () => true), 90_000, 'Gateway stop');
};
const cli = async (...args) => (await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), args,
  { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 })).stdout;
const asOwner = (...args) => cli(...args, '--as-user', USER);
// As a scratch agent, from its own workdir: its session marker makes that session the authenticated caller,
// which verbs such as operator-ask require (--as names a role for attribution only). The workdir exists once
// the agent has run a turn; discovery stops at that directory, so the CLI still reaches only this org.
async function asSession(key, ...args) {
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    return entries.flatMap(entry => entry.name === '.tightbeam-session' ? [dir]
      : depth < 7 && entry.isDirectory() && !entry.isSymbolicLink() ? walk(path.join(dir, entry.name), depth + 1) : []);
  };
  const inside = (dir, ...more) => run(path.join(packageDir, 'tightbeam/bin/tightbeam'), more,
    { env: { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: dir }, cwd: dir, encoding: 'utf8', timeout: 120_000 });
  const found = [];
  for (const dir of walk(root, 0)) {
    const identity = await inside(dir, 'identity', 'current').then(out => JSON.parse(out.stdout || 'null')?.sessionKey, () => undefined);
    if (identity === key) return (await inside(dir, ...args)).stdout;
    found.push(`${path.relative(root, dir)}=${identity ?? '?'}`);
  }
  throw new Error(`no workdir for ${key} (session markers: ${found.join(', ') || 'none'})`);
}

// Stops the run before anything writes unless the CLI is on the scratch Gateway with an empty org.
// assertNoSession runs before the first CLI write; assertScratch after the first user exists.
async function assertNoSession() {
  const identity = await cli('identity', 'current').then(out => `found a session: ${out.trim()}`,
    error => /no \.tightbeam-session marker/.test(String(error.stderr)) ? undefined : String(error.stderr || error.message));
  if (identity) throw new Error(`refusing to continue: the CLI is not on the scratch Gateway (${identity})`);
}
async function assertScratch() {
  const listed = JSON.parse(await asOwner('list'));
  if (listed.sessions?.length > 1 || JSON.stringify(listed.hosts) !== JSON.stringify([os.hostname()])) {
    throw new Error(`refusing to continue: the CLI sees ${listed.sessions?.length} sessions on ${JSON.stringify(listed.hosts)}, not the empty scratch org`);
  }
}

// On an empty local org, add-user with no selected user makes the first user, an admin.
const addFirstUser = () => cli('add-user', USER, '--admin');
const spawnAgent = (display, name, key, as) => until(async () => JSON.parse(await cli('spawn', '--display', display,
  '--name', name, '--archetype', 'default', '--host', os.hostname(), '--harness', 'pi', '--model', `compat-local/${MODEL}`,
  '--effort', 'off', '--key', key, ...(as ? ['--as', as] : ['--as-user', USER]))).sessionKey, 300_000, `spawn ${display}`);

let chat;
async function startChat(extra) {
  if (chat) { chat.kill('SIGKILL'); await delay(500); }
  chat = start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: sessions.coordinator, CHAT_DEFAULT_PRINCIPAL_KEY: USER, ...extra } },
  'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');
}

// Headless Chrome over the DevTools protocol; each browser is its own device with its own storage.
const chromeBin = process.env.CHROME_BIN ?? 'google-chrome';
async function openBrowser(name) {
  const profile = path.join(root, `chrome-${name}`);
  start(chromeBin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1280,800',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank'], {}, `chrome-${name}.log`);
  const port = await until(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0],
    30_000, 'Chrome');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(item => item.type === 'page'), 10_000, 'Chrome page');
  const devtools = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { devtools.onopen = resolve; devtools.onerror = reject; });
  let sequence = 0;
  const waiting = new Map();
  const listeners = new Map();
  devtools.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method) { for (const listener of listeners.get(message.method) ?? []) listener(message.params); return; }
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  const call = (method, params = {}) => new Promise(resolve => {
    const id = ++sequence;
    waiting.set(id, resolve);
    devtools.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.error || reply.result?.exceptionDetails) throw new Error(`page evaluation failed: ${expression.slice(0, 80)}`);
    return reply.result.result.value;
  };
  await call('Page.enable');
  const page = {
    devtools: `http://127.0.0.1:${port}`,
    evaluate,
    call,
    on(method, listener) {
      listeners.set(method, [...(listeners.get(method) ?? []), listener]);
      return () => listeners.set(method, (listeners.get(method) ?? []).filter(item => item !== listener));
    },
    async view(width, height, dark) {
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
    },
    async go(url) { await call('Page.navigate', { url }); await delay(500); },
    async shot(name) {
      await delay(400);
      const shot = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(shot.result.data, 'base64'));
    },
    async click(selector) {
      await until(() => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false; el.click(); return true; })()`), 15_000, `click ${selector}`);
    },
    async key(key, code, keyCode, modifiers = 0, text) {
      for (const type of ['rawKeyDown', ...(text ? ['char'] : []), 'keyUp']) {
        await call('Input.dispatchKeyEvent', { type, key, code, modifiers, windowsVirtualKeyCode: keyCode,
          ...(text && type !== 'keyUp' ? { text } : {}) });
      }
    },
    type: text => call('Input.insertText', { text }),
  };
  return page;
}

// What the page shows, read from the DOM.
const sidebar = page => page.evaluate(`Object.fromEntries([...document.querySelectorAll('.tuner-section')].map(section => [
  section.querySelector('.tuner-section-title span').textContent,
  { count: Number(section.querySelector('.tuner-count').textContent),
    rows: [...section.querySelectorAll('.tuner-row')].map(row => ({ name: row.querySelector('.tuner-row-name').textContent,
      depth: Number(row.style.getPropertyValue('--tuner-depth') || 0), spinner: !!row.querySelector('.tuner-row-status .tuner-spinner'),
      unread: !!row.querySelector('.tuner-unread'),
      removable: !!row.querySelector('.tuner-row-remove'),
      decision: (dot => dot ? getComputedStyle(dot).backgroundColor : '')(row.querySelector('.tuner-decision-dot')), caption: row.querySelector('.tuner-row-caption')?.textContent ?? '',
      logo: row.querySelector('.tuner-maker')?.getAttribute('aria-label') ?? '' })) }]))`);
const row = async (page, section, name) => (await sidebar(page))[section]?.rows.find(item => item.name === name);
const status = page => page.evaluate(`document.querySelector('.tb-chat-status-control')?.getAttribute('aria-label') ?? ''`);
const chatText = page => page.evaluate(`[...document.querySelectorAll('[role=log] article')].map(a => a.textContent).join('\\n')`);
const clickRow = (page, section, name) => until(() => page.evaluate(`(() => {
  const section = [...document.querySelectorAll('.tuner-section')].find(item => item.querySelector('.tuner-section-title span').textContent === ${JSON.stringify(section)});
  const row = [...section.querySelectorAll('.tuner-row')].find(item => item.querySelector('.tuner-row-name').textContent === ${JSON.stringify(name)});
  if (!row) return false; row.querySelector('.tuner-row-main').click(); return true; })()`), 15_000, `row ${name}`);
async function send(page, text, agent) {
  if (agent) await until(() => page.evaluate(`document.querySelector('.tb-chat textarea')?.getAttribute('aria-label') === ${JSON.stringify(`Message to ${agent}`)}`),
    30_000, `the composer for ${agent}`);
  await until(async () => /Connected/.test(await status(page)), 30_000, 'Connected');
  await page.evaluate(`document.querySelector('.tb-chat textarea').focus()`);
  await page.type(text);
  await delay(200);
  await page.key('Enter', 'Enter', 13, 0, '\r');
  await until(() => page.evaluate(`(() => {
    const menu = document.querySelector('.tb-chat [role=menu][aria-label="The agent is working"]');
    const queue = [...(menu?.querySelectorAll('[role=menuitem]') ?? [])].find(item => item.textContent.trim() === 'Queue');
    if (queue) { queue.click(); return true; }
    return document.querySelector('.tb-chat textarea')?.value === '';
  })()`), 10_000, 'direct send or Queue choice');
}
const closeChatDialogs = page => page.evaluate(`[...document.querySelectorAll('.tb-chat [role=dialog] button')]
  .find(b => /close/i.test(b.getAttribute('aria-label') ?? ''))?.click()`);

// A conversation's newest messages, read the way the page reads them.
const messagesOf = async key => (await (await fetch(`${CHAT}/__chat/api/sessions/${encodeURIComponent(key)}/messages?${
  new URLSearchParams({ gateway: GATEWAY, limit: '50', tail: 'true' })}`)).json()).items ?? [];
// What this browser keeps for Replies, as the page saved it.
const savedReplies = page => page.evaluate(`(() => { const key = Object.keys(localStorage).find(k => k.startsWith('tightbeam-tuner.replies:'));
  return key ? JSON.parse(localStorage.getItem(key)) : null; })()`);
// An agent's turn that another agent started: its output answers no person.
const agentPrompt = (key, text) => cli('wake', '--session', key, '--prompt', text, '--as', 'test:coord');
const agentOutputAfter = async (key, seq) => (await messagesOf(key)).some(m => m.role === 'assistant' && m.seq > seq && !m.turnIncludesHuman);
const newestSeq = async key => (await messagesOf(key)).at(-1)?.seq ?? 0;
const turnsOf = async key => (await (await fetch(`${CHAT}/__chat/api/sessions/${encodeURIComponent(key)}/turns?${
  new URLSearchParams({ gateway: GATEWAY, limit: '50', tail: 'true' })}`)).json()).items ?? [];
// Every conversation read (messages, or turns too) the page makes from now on.
function countMessageReads(page, what = 'messages') {
  const reads = [];
  const pattern = new RegExp(`/__chat/api/sessions/[^/]+/(${what})\\?`);
  const stop = page.on('Network.requestWillBeSent', params => {
    if (pattern.test(params.request.url)) reads.push(params.request.url);
  });
  return { reads, stop };
}

async function step(name, page, body) {
  try {
    await body();
    steps.push({ name, passed: true });
  } catch (error) {
    steps.push({ name, passed: false, error: String(error?.message ?? error) });
    try { await page?.shot(`failed-${name}`); } catch { /* no page to capture */ }
    throw error;
  } finally {
    process.stdout.write(`${JSON.stringify(steps.at(-1) ?? { name })}\n`);
  }
}

const sessions = {};
let passed = false;
try {
  await new Promise(resolve => provider.listen(25502, '127.0.0.1', resolve));
  await step('start', null, async () => {
    await startGateway();
    await assertNoSession();
    await addFirstUser();
    await assertScratch();
    await asOwner('onboard', 'local-openai', '--name', 'compat-local', '--endpoint', 'http://127.0.0.1:25502/v1');
    sessions.coordinator = await spawnAgent('Release coordinator', 'test:coord', 'tuner-1');
    sessions.docs = await spawnAgent('Docs writer', 'test:docs', 'tuner-2');
    sessions.checker = await spawnAgent('Build checker', 'test:check', 'tuner-3', 'test:coord');
  });
  fs.writeFileSync(path.join(root, 'map.json'), JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));

  const page = await openBrowser('one');
  await step('root-unchanged', page, async () => {
    await startChat({});
    const tuner = await fetch(`${CHAT}/tuner`);
    if (tuner.status !== 200) throw new Error(`/tuner is ${tuner.status}`);
    await page.view(1280, 800, false);
    await page.go(`${CHAT}/`);
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Chat at / connects');
    await closeChatDialogs(page);
    if (await page.evaluate(`!!document.querySelector('.tuner')`)) throw new Error('Tuner showed up at /');
    await send(page, 'root page send');
    await until(async () => (await chatText(page)).includes(REPLY), 60_000, 'a reply at /');
  });

  await step('spotlight-loading', page, async () => {
    // First visit: hold the agent list so the loading state can be seen.
    const held = [];
    const stop = page.on('Fetch.requestPaused', params => held.push(params.requestId));
    await page.call('Fetch.enable', { patterns: [{ urlPattern: '*/__chat/api/tuner/roster*', requestStage: 'Request' }] });
    await page.go(`${CHAT}/tuner`);
    await until(() => page.evaluate(`/Loading agents/.test(document.querySelector('.tuner-spotlight-none')?.textContent ?? '')`),
      15_000, 'Spotlight shows loading');
    if (await page.evaluate(`/No agent matches/.test(document.body.textContent)`)) throw new Error('"No agent matches" while loading');
    await page.shot('spotlight-loading-first-visit-light');
    stop();
    for (const requestId of held) await page.call('Fetch.continueRequest', { requestId });
    await page.call('Fetch.disable');
  });

  await step('tree-and-spotlight', page, async () => {
    await until(() => page.evaluate(`document.querySelectorAll('.tuner-spotlight-result').length === 3`), 30_000, 'Spotlight lists every agent');
    const agents = (await sidebar(page)).Agents;
    const checker = agents.rows.find(item => item.name === 'Build checker');
    if (agents.count !== 3 || checker?.depth !== 1) throw new Error(`tree: ${JSON.stringify(agents)}`);
    if (!checker.caption.includes('default • compat-local/compat-fixture off') || checker.logo !== 'Earendil') {
      throw new Error(`caption: ${JSON.stringify(checker)}`);
    }
    await page.shot('spotlight-open-light');
    await page.type('writer doc');
    await until(() => page.evaluate(`document.querySelectorAll('.tuner-spotlight-result').length === 1`), 5_000, 'words in any order');
    await page.key('Enter', 'Enter', 13, 0, '\r');
    await until(async () => /Connected/.test(await status(page)), 30_000, 'the chosen chat connects');
    const search = await page.evaluate('location.search');
    if (new URLSearchParams(search).get('session') !== sessions.docs) throw new Error(`URL: ${search}`);
    await page.go(`${CHAT}/tuner${search}`);
    await until(async () => /Connected/.test(await status(page)), 30_000, 'the chat reopens after reload');
    if (await page.evaluate(`!!document.querySelector('.tuner-spotlight')`)) throw new Error('Spotlight opened over a selected chat');
    // Ctrl+Space opens Spotlight from anywhere.
    await page.evaluate(`document.activeElement?.blur()`);
    await page.key(' ', 'Space', 32, 2);
    await until(() => page.evaluate(`!!document.querySelector('.tuner-spotlight')`), 5_000, 'Ctrl+Space opens Spotlight');
    await page.key('Escape', 'Escape', 27);
  });

  await step('filters', page, async () => {
    await page.evaluate(`(() => { const input = document.querySelector('.tuner-filter input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'checker');
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => {
      const agents = (await sidebar(page)).Agents;
      return agents.count === 1 && agents.rows.length === 2 && agents.rows[0].name === 'Release coordinator';
    }, 5_000, 'a match keeps its parent as context');
    await page.evaluate(`(() => { const input = document.querySelector('.tuner-filter input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await sidebar(page)).Agents.rows.length === 3, 5_000, 'the filter clears');
  });

  await step('waiting-and-replies', page, async () => {
    await send(page, 'please wait 25 before answering', 'Docs writer');
    await until(async () => (await row(page, 'Agents', 'Docs writer'))?.spinner && (await row(page, 'Recent', 'Docs writer'))?.spinner,
      20_000, 'a spinner in Recent and the tree');
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.spinner, 10_000, 'the waiting chat on screen stays in Replies');
    await page.shot('replies-waiting-on-screen-light');
    await clickRow(page, 'Agents', 'Release coordinator');
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.spinner, 10_000, 'the waiting chat in Replies');
    await send(page, 'please wait 6 then answer', 'Release coordinator');
    await until(async () => (await row(page, 'Replies', 'Release coordinator'))?.spinner, 10_000, 'waiting on screen, in Replies');
    await until(async () => (await chatText(page)).includes(REPLY), 60_000, 'a reply on screen');
    await until(async () => !(await row(page, 'Replies', 'Release coordinator')), 10_000, 'a reply read on screen leaves Replies');
    await page.shot('replies-waiting-desktop-light');
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.unread, 60_000, 'the reply arrives unread');
    // Another waiting chat, so Replies shows a spinner beside the unread reply.
    await clickRow(page, 'Agents', 'Build checker');
    await send(page, 'please wait 30 before answering', 'Build checker');
    await clickRow(page, 'Agents', 'Release coordinator');
    await until(async () => (await row(page, 'Replies', 'Build checker'))?.spinner, 20_000, 'Build checker waiting');
    await page.shot('replies-spinner-and-unread-desktop-light');
    await page.view(1280, 800, true);
    await page.shot('replies-spinner-and-unread-desktop-dark');
    await page.view(1280, 800, false);
  });

  await step('survives-reload', page, async () => {
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.unread && (await row(page, 'Replies', 'Build checker'))?.spinner,
      15_000, 'Replies and spinners after reload');
  });

  const other = await openBrowser('two');
  await step('cleared-on-another-device', other, async () => {
    await other.view(1280, 800, false);
    await other.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.docs)}`);
    await until(async () => /Connected/.test(await status(other)), 30_000, 'the other device opens the chat');
    await until(async () => !(await row(page, 'Replies', 'Docs writer')), 30_000, 'reading on another device clears Replies here');
  });

  await step('status-menu', page, async () => {
    await page.click('.tb-chat-status-control');
    await until(() => page.evaluate(`(() => { const popup = document.querySelector('.tb-chat-status-popup');
      return popup && /Effort\\s*off/.test(popup.textContent) && /Harness\\s*pi \\(Earendil\\)/.test(popup.textContent) &&
        !!popup.querySelector('.tuner-maker'); })()`), 10_000, 'harness, logo, model and effort in the status menu');
    await page.shot('status-menu-open-light');
    await page.view(1280, 800, true);
    await page.shot('status-menu-open-dark');
    await page.view(1280, 800, false);
    await page.click('.tb-chat-status-popup button[aria-label="Close connection details"]');
  });

  await step('reply-while-away', page, async () => {
    // An agent this browser has never opened, so it is in neither Recent nor Replies.
    sessions.quiet = await spawnAgent('Quiet agent', 'test:quiet', 'tuner-5');
    await until(async () => await row(page, 'Agents', 'Quiet agent'), 30_000, 'the new agent is listed');
    await clickRow(page, 'Agents', 'Docs writer');
    await send(page, 'please wait 6 before answering', 'Docs writer');
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.spinner, 20_000, 'Docs writer waiting');
    await delay(500);
    await page.go('about:blank');
    // Meanwhile the reader asks the quiet agent from another device and leaves before the answer.
    await other.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.quiet)}`);
    await send(other, 'please wait 4 before answering', 'Quiet agent');
    await until(async () => (await row(other, 'Replies', 'Quiet agent'))?.spinner, 20_000, 'the other device waits');
    await other.go('about:blank');
    await until(async () => (await messagesOf(sessions.docs)).at(-1)?.role === 'assistant', 60_000, 'the reply while the page is closed');
    await until(async () => (await messagesOf(sessions.quiet)).at(-1)?.role === 'assistant', 60_000, 'the other device\'s reply');
    await page.call('Network.enable');
    const counted = countMessageReads(page);
    await page.go(`${CHAT}/tuner`);
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.unread && (await row(page, 'Replies', 'Quiet agent'))?.unread,
      15_000, 'both replies show unread after reopening');
    await delay(3000);
    counted.stop();
    await page.call('Network.disable');
    // Only the two conversations that moved while the page was away are read.
    const unmoved = counted.reads.filter(url => ![sessions.docs, sessions.quiet].some(key => url.includes(encodeURIComponent(key))));
    if (unmoved.length || counted.reads.length > 2) throw new Error(`reopening read: ${counted.reads.join(', ')}`);
    await page.key('Escape', 'Escape', 27);
    await page.shot('reply-while-away-unread-light');
    await asOwner('retire', '--session', sessions.quiet);
    await until(async () => !(await row(page, 'Agents', 'Quiet agent')), 30_000, 'the quiet agent leaves');
  });

  await step('another-agents-turn-is-not-the-answer', page, async () => {
    sessions.busy = await spawnAgent('Busy agent', 'test:busy', 'tuner-6');
    await until(async () => await row(page, 'Agents', 'Busy agent'), 30_000, 'the busy agent is listed');
    // Still waiting, and no new reply recorded since `reply`.
    const unanswered = async reply => {
      const busy = await row(page, 'Replies', 'Busy agent');
      const saved = await savedReplies(page);
      return busy?.spinner && saved?.latestReply?.[sessions.busy] === reply;
    };
    // With the page open: another agent keeps the agent busy while the reader asks it something.
    let before = await newestSeq(sessions.busy);
    await agentPrompt(sessions.busy, 'please wait 8 then answer the agent');
    await clickRow(page, 'Agents', 'Busy agent');
    await send(page, 'please wait 12 then answer me', 'Busy agent');
    await clickRow(page, 'Agents', 'Release coordinator');
    await until(() => agentOutputAfter(sessions.busy, before), 60_000, 'the other agent\'s turn answers');
    await delay(1500);
    if (!(await unanswered(undefined))) throw new Error('another agent\'s answer ended the wait or showed as a reply');
    await page.shot('waiting-through-another-agents-turn-light');
    await until(async () => (await row(page, 'Replies', 'Busy agent'))?.unread, 60_000, 'the real answer arrives unread');
    // The same across a reload: the other agent's answer lands while the page is closed.
    // Saving is debounced; wait until the first answer is saved.
    const firstReply = await until(async () => (await savedReplies(page))?.latestReply?.[sessions.busy], 5_000, 'the first answer saved');
    before = await newestSeq(sessions.busy);
    await agentPrompt(sessions.busy, 'please wait 8 then answer the agent');
    await clickRow(page, 'Agents', 'Busy agent');
    await send(page, 'please wait 15 then answer me', 'Busy agent');
    await clickRow(page, 'Agents', 'Release coordinator');
    await delay(500);
    await page.go('about:blank');
    await until(() => agentOutputAfter(sessions.busy, before), 60_000, 'the other agent\'s turn answers while the page is closed');
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await delay(4000);
    if (!(await unanswered(firstReply))) throw new Error('after reopening, another agent\'s answer ended the wait or showed as a reply');
    await until(async () => (await row(page, 'Replies', 'Busy agent'))?.unread, 60_000, 'the real answer arrives unread after reopening');
    await asOwner('retire', '--session', sessions.busy);
    await until(async () => !(await row(page, 'Agents', 'Busy agent')), 30_000, 'the busy agent leaves');
  });

  await step('reload-after-live-activity-reads-nothing', page, async () => {
    const quiet = async () => !Object.values((await sidebar(page)).Agents.rows).some(item => item.spinner);
    await until(quiet, 90_000, 'no prompt waiting');
    // Settle anything that arrived while an earlier catch-up ran.
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Connected');
    await delay(3000);
    // Activity this page sees live: a reply on screen, and another agent's turn elsewhere.
    const docsBefore = await newestSeq(sessions.docs);
    await agentPrompt(sessions.docs, 'please wait 1 then answer the agent');
    await send(page, 'please wait 2 then answer', 'Release coordinator');
    await until(async () => (await row(page, 'Replies', 'Release coordinator'))?.spinner, 10_000, 'waiting on screen');
    await until(async () => !(await row(page, 'Replies', 'Release coordinator')), 60_000, 'the reply read on screen');
    await until(() => agentOutputAfter(sessions.docs, docsBefore), 60_000, 'the other agent\'s turn answers');
    const newest = { [sessions.coordinator]: await newestSeq(sessions.coordinator), [sessions.docs]: await newestSeq(sessions.docs) };
    let marks;
    await until(async () => { marks = (await savedReplies(page))?.watermarks;
      return Object.entries(newest).every(([key, seq]) => marks?.[key] === seq); }, 10_000,
      () => `live messages move the saved marks (newest ${JSON.stringify(newest)}, saved ${JSON.stringify(marks)})`);
    await page.call('Network.enable');
    const counted = countMessageReads(page, 'messages|turns');
    await page.go(`${CHAT}/tuner`);
    await until(async () => (await row(page, 'Agents', 'Docs writer')), 15_000, 'the list after reload');
    await delay(4000);
    counted.stop();
    await page.call('Network.disable');
    if (counted.reads.length) throw new Error(`a reload after live activity read: ${counted.reads.join(', ')}`);
  });

  await step('silent-ended-turn-clears-on-reload', page, async () => {
    await clickRow(page, 'Agents', 'Docs writer');
    await send(page, 'please wait 40 then answer', 'Docs writer');
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.spinner, 20_000, 'Docs writer waiting');
    await clickRow(page, 'Agents', 'Release coordinator');
    await delay(1500);
    await page.go('about:blank');
    // The turn ends without writing anything while the page is closed.
    const running = await until(async () => (await turnsOf(sessions.docs)).find(turn => turn.status === 'running'), 20_000, 'the turn runs');
    await asOwner('cancel-turn', '--session', sessions.docs);
    await until(async () => (await turnsOf(sessions.docs)).find(turn => turn.seq === running.seq)?.endedAt, 20_000, 'the turn ends');
    if ((await messagesOf(sessions.docs)).at(-1)?.role === 'assistant') throw new Error('the canceled turn wrote a message');
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => { const docs = await row(page, 'Agents', 'Docs writer'); return docs && !docs.spinner; },
      15_000, 'the spinner clears after reopening');
    if ((await row(page, 'Replies', 'Docs writer'))?.unread) throw new Error('a turn that wrote nothing shows unread');
  });

  await step('failed-read-keeps-the-reply', page, async () => {
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await clickRow(page, 'Agents', 'Docs writer');
    await send(page, 'please wait 4 before answering', 'Docs writer');
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.spinner, 20_000, 'Docs writer waiting');
    await delay(500);
    await page.go('about:blank');
    await until(async () => (await messagesOf(sessions.docs)).at(-1)?.role === 'assistant', 60_000, 'the reply while the page is closed');
    // Reopen while every read of that conversation fails, then let a message arrive live.
    let failed = 0;
    const docs = `/sessions/${encodeURIComponent(sessions.docs)}/messages?`;
    const stop = page.on('Fetch.requestPaused', params => params.request.url.includes(docs)
      ? (failed++, page.call('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Failed' }))
      : page.call('Fetch.continueRequest', { requestId: params.requestId }));
    await page.call('Fetch.enable', { patterns: [{ urlPattern: '*/__chat/api/sessions/*', requestStage: 'Request' }] });
    await page.go(`${CHAT}/tuner`);
    await until(() => failed > 0, 15_000, 'the conversation read fails');
    await delay(1500);
    const before = await newestSeq(sessions.docs);
    await agentPrompt(sessions.docs, 'please wait 1 then answer the agent');
    await until(() => agentOutputAfter(sessions.docs, before), 60_000, 'a live message in that conversation');
    await delay(1500);
    stop();
    await page.call('Fetch.disable');
    await page.go(`${CHAT}/tuner`);
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.unread, 15_000, 'the reply shows unread once the read succeeds');
    await page.key('Escape', 'Escape', 27);
  });

  // A chat showing an open decision-request pill is in Replies with a dot the pill's color, even while it is
  // open and read. Once no pill shows, the ordinary reply and read rules decide again.
  await step('decision-pills-in-replies', page, async () => {
    const link = key => `${CHAT}/tuner?session=${encodeURIComponent(key)}`;
    const docsRows = async () => ((await sidebar(page)).Replies?.rows ?? []).filter(item => item.name === 'Docs writer');
    const oneRow = async () => { const rows = await docsRows(); if (rows.length !== 1) throw new Error(`Docs writer has ${rows.length} rows in Replies`); return rows[0]; };
    // Docs writer, as its own session, files decision requests for this Chat's user on the user's work; the user rules on them.
    const filed = JSON.parse(await asOwner('work-item-create', '--title', 'Compat: Review the docs', '--key', 'tuner-decisions'));
    const workItem = filed?.workItem?.id ?? filed?.id;
    if (!/^wi_/.test(workItem ?? '')) throw new Error(`work item id from ${JSON.stringify(filed)}`);
    const ask = async question => {
      const out = await asSession(sessions.docs, 'operator-ask', '--question', question, '--work-item', workItem);
      const id = out.match(/dr_[\w-]+/)?.[0];
      if (!id) throw new Error(`operator-ask returned no decision request id: ${out}`);
      return id;
    };
    const answer = id => asOwner('operator-rule', id, '--response', 'Yes');
    // The pill's rendered color in the open chat; opens the strip if it is folded.
    const pillColor = () => until(() => page.evaluate(`(() => {
      const pill = document.querySelector('.tb-chat .tb-chat-decision-pill');
      if (pill) return getComputedStyle(pill).backgroundColor;
      document.querySelector('.tb-chat .tb-chat-work-toggle[aria-expanded=false]')?.click();
      return false; })()`), 30_000, 'the decision pill in the chat');
    const rgb = hex => `rgb(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    const settled = () => until(async () => !(await turnsOf(sessions.docs)).some(turn => turn.status === 'running'), 90_000, 'Docs writer idle');

    // Start with Docs writer read and out of Replies.
    await page.go(link(sessions.docs));
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Docs writer on screen');
    await clickRow(page, 'Agents', 'Release coordinator');
    await until(async () => !(await row(page, 'Replies', 'Docs writer')), 15_000, 'Docs writer read and out of Replies');

    // An open request with no new reply puts the chat in Replies, live, with a dot and no spinner.
    const first = await ask('Publish the docs today?');
    // On a timeout, say what the route and the Gateway hold, so a failure separates projection from live refresh.
    const pillsRoute = async () => { const reply = await fetch(`${CHAT}/__chat/api/tuner/decision-pills?${new URLSearchParams({ gateway: GATEWAY })}`);
      return `HTTP ${reply.status} ${(await reply.text()).slice(0, 300)}`; };
    const diagnose = async what => `${what}; route ${await pillsRoute().catch(e => e.message)}; open requests ${
      (await asOwner('decision-requests', '--status', 'open').catch(e => String(e.stderr || e.message))).slice(0, 400)}`;
    // When no dot appears, save what Chat and the Gateway hold (no credentials) and whether the chat shows the pill.
    const captureDecisionState = async requestId => {
      const safe = row => row && typeof row === 'object' ? { keys: Object.keys(row), ...Object.fromEntries(['id', 'kind', 'status',
        'raiserId', 'raiserSessionKey', 'currentRaiserSessionKey', 'expecterSessionKey', 'expecterUserId', 'currentExpecterSessionKey',
        'ownerUserId', 'assignmentId', 'workItemId', 'associationStatus', 'context'].filter(key => key in row).map(key => [key, row[key]])) } : row;
      const chatJson = async url => { try { const reply = await fetch(`${CHAT}${url}${url.includes('?') ? '&' : '?'}${new URLSearchParams({ gateway: GATEWAY })}`);
        const text = await reply.text(); try { return { status: reply.status, body: JSON.parse(text) }; } catch { return { status: reply.status, text: text.slice(0, 2000) }; } }
        catch (error) { return { error: error.message }; } };
      const cliJson = async (...args) => { try { return JSON.parse(await asOwner(...args)); } catch (error) { return { error: String(error.stderr || error.message).slice(0, 2000) }; } };
      const rows = body => (body?.decisionRequests ?? body?.items ?? (Array.isArray(body) ? body : undefined))?.map(safe);
      const facts = { requestId, docsSession: sessions.docs, workItem };
      const list = await chatJson('/__chat/api/decision-requests');
      facts.chatList = { status: list.status, rows: rows(list.body) ?? list.body ?? list.text ?? list.error };
      const detail = await chatJson(`/__chat/api/decision-requests/${encodeURIComponent(requestId)}`);
      facts.chatDetail = { status: detail.status, row: safe(detail.body?.item ?? detail.body?.decisionRequest ?? detail.body) ?? detail.text ?? detail.error };
      // The same user's Gateway list filtered to open versus unfiltered (Chat's global list and the pills route ask for all).
      for (const statusFilter of ['open', 'all']) {
        const listed = await cliJson('decision-requests', '--status', statusFilter);
        facts[`ownerList_${statusFilter}`] = rows(listed) ?? listed;
      }
      const owner = await cliJson('decision-request', '--request', requestId);
      facts.ownerDetail = safe(owner?.decisionRequest ?? owner?.item ?? owner);
      facts.pillsRoute = (await chatJson('/__chat/api/tuner/decision-pills')).body;
      const roster = await chatJson('/__chat/api/tuner/roster');
      facts.roster = roster.body?.agents?.map(agent => ({ sessionKey: agent.sessionKey, displayName: agent.displayName, state: agent.state,
        parent: agent.currentParent ?? agent.spawnedBy ?? agent.parentSessionKey ?? null })) ?? roster;
      const work = await cliJson('work-item-get', workItem);
      const item = work?.workItem ?? work?.item ?? work;
      facts.workItem = { id: item?.id, createdBySession: item?.createdBySession ?? null, ownerUserId: item?.ownerUserId ?? null, keys: item && Object.keys(item) };
      // The chat itself: open it from Agents, unfold the strip, count its decision pills.
      await clickRow(page, 'Agents', 'Docs writer');
      await until(async () => /Connected/.test(await status(page)), 30_000, 'Docs writer on screen').catch(() => {});
      await delay(3000);
      await page.evaluate(`document.querySelector('.tb-chat .tb-chat-work-toggle[aria-expanded=false]')?.click()`);
      await delay(1000);
      facts.chatPills = await page.evaluate(`(() => { const pills = [...document.querySelectorAll('.tb-chat .tb-chat-decision-pill')];
        return { count: pills.length, ids: pills.map(p => p.getAttribute('data-decision-request-id')),
          toggle: document.querySelector('.tb-chat .tb-chat-work-toggle')?.getAttribute('aria-label') ?? null }; })()`);
      await page.shot('decision-diagnostic-docs-open');
      fs.writeFileSync(path.join(outDir, 'decision-diagnostics.json'), `${JSON.stringify(facts, null, 2)}\n`);
      process.stdout.write(`decision diagnostics: ${JSON.stringify(facts)}\n`);
    };
    try {
      await until(async () => (await row(page, 'Replies', 'Docs writer'))?.decision, 30_000, () => diagnose('a decision dot in Replies'));
    } catch (error) {
      try { await captureDecisionState(first); } catch (capture) { process.stdout.write(`decision diagnostics failed: ${capture?.message ?? capture}\n`); }
      throw error;
    }
    if ((await oneRow()).spinner) throw new Error('the decision row shows a spinner');
    if ((await oneRow()).removable) throw new Error('the decision row offers dismissal, which cannot take it out of Replies');
    // A second open request in the same chat still makes one row.
    const second = await ask('Use the new screenshots?');

    // Opened and read, the chat stays in Replies; its dot matches the pill in light and dark.
    await clickRow(page, 'Replies', 'Docs writer');
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Docs writer on screen');
    await pillColor();
    await until(() => page.evaluate(`document.querySelectorAll('.tb-chat .tb-chat-decision-pill').length === 2`), 30_000, 'both pills in the chat');
    const colors = {};
    for (const scheme of ['light', 'dark']) {
      await page.view(1280, 800, scheme === 'dark');
      await delay(400);
      const pill = await pillColor();
      const dot = (await oneRow()).decision;
      if (dot !== pill) throw new Error(`${scheme}: the Replies dot is ${dot}, the pill is ${pill}`);
      colors[scheme] = pill;
      await page.shot(`decision-replies-open-${scheme}`);
    }
    await page.view(1280, 800, false);
    if (colors.light === colors.dark) throw new Error(`the pill did not change color with the scheme (${colors.light})`);
    // The native Tuners' snapshot: the chat once, with the same light and dark colors.
    const pills = (await (await fetch(`${CHAT}/__chat/api/tuner/decision-pills?${new URLSearchParams({ gateway: GATEWAY })}`)).json()).items;
    const keys = pills.map(item => item.sessionKey);
    const docsPill = pills.filter(item => item.sessionKey === sessions.docs);
    if (docsPill.length !== 1 || new Set(keys).size !== keys.length || rgb(docsPill[0].color.light) !== colors.light ||
      rgb(docsPill[0].color.dark) !== colors.dark) throw new Error(`decision pills route: ${JSON.stringify(pills)} (page ${JSON.stringify(colors)})`);
    // Still there after a reload.
    await page.go(link(sessions.docs));
    await until(async () => (await row(page, 'Replies', 'Docs writer'))?.decision, 15_000, 'the decision row after reload');

    // Resolving the requests removes the decision-only row: the chat is read, so it leaves.
    await answer(first);
    await until(() => page.evaluate(`document.querySelectorAll('.tb-chat .tb-chat-decision-pill').length === 1`), 30_000, 'the answered pill goes');
    if (!(await oneRow()).decision) throw new Error('the row lost its dot while a request was still open');
    await answer(second);
    await until(async () => !(await row(page, 'Replies', 'Docs writer')), 30_000, 'the decision-only row leaves once no pill shows');
    await settled();

    // Waiting on a reply with a request open: one row shows the spinner around the pill-colored dot.
    const third = await ask('Archive the old guide?');
    const before = await newestSeq(sessions.docs);
    await send(page, 'please wait 12 before answering', 'Docs writer');
    await clickRow(page, 'Agents', 'Release coordinator');
    await until(async () => { const docs = await row(page, 'Replies', 'Docs writer'); return docs?.spinner && docs.decision; },
      20_000, 'the spinner and the decision dot together while waiting');
    const waiting = await oneRow();
    if (waiting.decision !== colors.light) throw new Error(`the waiting row's dot is ${waiting.decision}, the pill is ${colors.light}`);
    await page.shot('decision-replies-waiting-light');
    await page.view(1280, 800, true);
    await page.shot('decision-replies-waiting-dark');
    await page.view(1280, 800, false);
    // The reply clears the spinner; the dot stays until the request is ruled.
    await until(async () => (await savedReplies(page))?.latestReply?.[sessions.docs] > before, 60_000, 'the reply arrives');
    await until(async () => { const docs = await row(page, 'Replies', 'Docs writer'); return docs && !docs.spinner; },
      15_000, 'the spinner clears when the reply arrives');
    if ((await oneRow()).decision !== colors.light) throw new Error('the decision dot left before the request was ruled');
    await page.shot('decision-replies-with-unread-light');
    await answer(third);
    await until(async () => { const docs = await row(page, 'Replies', 'Docs writer'); return docs?.unread && !docs.decision; },
      30_000, 'the unread reply stays once the request is resolved');
    await oneRow();
    // Reading it then clears it, as any reply.
    await settled();
    await clickRow(page, 'Replies', 'Docs writer');
    await until(async () => !(await row(page, 'Replies', 'Docs writer')), 15_000, 'reading the reply clears it');
    await clickRow(page, 'Agents', 'Release coordinator');
  });

  await step('live-roster', page, async () => {
    sessions.fresh = await spawnAgent('Fresh helper', 'test:fresh', 'tuner-4', 'test:coord');
    await until(async () => (await row(page, 'Agents', 'Fresh helper'))?.depth === 1, 30_000, 'a new agent appears under its parent');
    await asOwner('session-reparent', '--session', sessions.fresh, '--parent', sessions.checker, '--key', 'tuner-reparent');
    await until(async () => (await row(page, 'Agents', 'Fresh helper'))?.depth === 2, 30_000, 'a moved agent follows its new parent');
    await asOwner('tune', '--session', sessions.fresh, '--effort', 'none');
    await until(async () => (await row(page, 'Agents', 'Fresh helper'))?.caption.endsWith(' none'), 30_000, 'a new effort shows');
    await clickRow(page, 'Agents', 'Fresh helper');
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Fresh helper on screen');
    await asOwner('retire', '--session', sessions.fresh);
    await until(async () => !(await row(page, 'Agents', 'Fresh helper')), 30_000, 'a retired agent disappears');
    await until(() => page.evaluate(`!document.querySelector('.tuner-chat textarea') && !!document.querySelector('.tuner-empty') &&
      !new URLSearchParams(location.search).has('session')`), 10_000, 'retiring the agent on screen closes its conversation');
    // The page says why the conversation closed, naming the agent as the list did, and the notice can be dismissed.
    await until(() => page.evaluate(`document.querySelector('.tuner-notice')?.textContent === 'Fresh helper is no longer active.'`),
      5_000, 'a notice names the retired agent');
    await page.shot('retired-on-screen-closed-light');
    await page.click('.tuner-notice-dismiss');
    await until(() => page.evaluate(`!document.querySelector('.tuner-notice')`), 5_000, 'the notice dismisses');
  });

  await step('dismiss-and-remove', page, async () => {
    await until(async () => (await row(page, 'Replies', 'Build checker'))?.unread, 60_000, 'Build checker replies');
    await page.evaluate(`[...document.querySelectorAll('.tuner-row')].find(r => r.closest('.tuner-section').querySelector('.tuner-section-title span').textContent === 'Replies' && r.textContent.includes('Build checker')).querySelector('.tuner-row-remove').click()`);
    await until(async () => !(await row(page, 'Replies', 'Build checker')), 5_000, 'x dismisses a reply');
    await page.evaluate(`[...document.querySelectorAll('.tuner-row')].find(r => r.closest('.tuner-section').querySelector('.tuner-section-title span').textContent === 'Recent' && r.textContent.includes('Build checker')).querySelector('.tuner-row-remove').click()`);
    await until(async () => !(await row(page, 'Recent', 'Build checker')), 5_000, 'x removes from Recent');
  });

  await step('narrow-drawer', page, async () => {
    await page.view(390, 844, false);
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Connected');
    if (await page.evaluate(`document.querySelector('.tuner').classList.contains('tuner-sidebar-open')`)) throw new Error('drawer open over a chosen chat');
    await page.click('.tuner-chrome button[aria-label="Show agents"]');
    await until(() => page.evaluate(`document.querySelector('.tuner').classList.contains('tuner-sidebar-open')`), 5_000, 'the drawer opens');
    await page.shot('narrow-drawer-open-light');
    await page.view(390, 844, true);
    await page.shot('narrow-drawer-open-dark');
    await clickRow(page, 'Agents', 'Docs writer');
    await until(() => page.evaluate(`document.querySelector('.tuner').classList.contains('tuner-sidebar-closed')`), 5_000, 'choosing closes the drawer');
    await page.shot('narrow-chat-dark');
    await page.view(390, 844, false);
    await page.shot('narrow-chat-light');
    await page.view(1280, 800, false);
  });

  await step('sidebar-toggle-remembered', page, async () => {
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await page.click('.tuner-chrome button[aria-label="Hide agents"]');
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await until(() => page.evaluate(`document.querySelector('.tuner')?.classList.contains('tuner-sidebar-closed')`), 10_000, 'still hidden after reload');
    await page.shot('desktop-sidebar-hidden-light');
    await page.click('.tuner-chrome button[aria-label="Show agents"]');
  });

  // Links to Tuner: a link for another Gateway or to an agent that is gone says so on the page, and a link
  // to this Chat's Tuner in a message switches the conversation in place instead of opening a tab.
  await step('tuner-links', page, async () => {
    const notices = () => page.evaluate(`[...document.querySelectorAll('.tuner-notice')].map(n => n.textContent)`);
    const composerFor = agent => until(() => page.evaluate(`document.querySelector('.tb-chat textarea')?.getAttribute('aria-label') === ${JSON.stringify(`Message to ${agent}`)}`),
      30_000, `the composer for ${agent}`);
    const link = key => `${CHAT}/tuner?session=${encodeURIComponent(key)}`;

    // A link naming another Gateway says so; one naming this Chat's own Gateway does not.
    await page.go(`${CHAT}/tuner?gateway=${encodeURIComponent('http://127.0.0.1:25999')}&session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => (await notices()).some(text => text.includes('another Gateway') && text.includes('127.0.0.1:25999') && text.includes(GATEWAY)),
      15_000, 'a notice for a link to another Gateway');
    await until(async () => /Connected/.test(await status(page)), 30_000, 'the configured Gateway still opens the conversation');
    await page.shot('link-other-gateway-light');
    await page.click('.tuner-notice-dismiss');
    await until(async () => (await notices()).length === 0, 5_000, 'the Gateway notice dismisses');
    await page.go(`${CHAT}/tuner?gateway=${encodeURIComponent(GATEWAY)}&session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => /Connected/.test(await status(page)), 30_000, 'Connected');
    await delay(1000);
    if ((await notices()).length) throw new Error(`a link to this Gateway showed a notice: ${(await notices()).join(' | ')}`);

    // A link to an agent that is no longer in the list says so, and opens no conversation.
    sessions.gone = await spawnAgent('Short-lived helper', 'test:gone', 'tuner-gone', 'test:coord');
    await asOwner('retire', '--session', sessions.gone);
    await page.go(link(sessions.gone));
    await until(async () => (await notices()).some(text => text.includes(sessions.gone) && text.endsWith('is no longer active.')),
      30_000, 'a notice for a link to an agent that is gone');
    await until(() => page.evaluate(`!!document.querySelector('.tuner-empty') && !new URLSearchParams(location.search).has('session')`),
      10_000, 'no conversation opens for it');
    await page.shot('link-inactive-agent-light');

    // A same-Chat Tuner link in a message switches in place: no navigation, no new tab.
    await page.go(link(sessions.coordinator));
    await composerFor('Release coordinator');
    await send(page, `see ${link(sessions.docs)}`);
    const anchor = href => `[...document.querySelectorAll('[role=log] a')].find(a => a.href === ${JSON.stringify(href)})`;
    await until(() => page.evaluate(`!!(${anchor(link(sessions.docs))})`), 30_000, 'the link in the message');
    await page.evaluate(`window.__stillHere = true`);
    const tabs = async () => (await (await fetch(`${page.devtools}/json/list`)).json()).filter(item => item.type === 'page').length;
    const tabsBefore = await tabs();
    // A modified click keeps the browser's own behavior: this conversation stays.
    await page.evaluate(`${anchor(link(sessions.docs))}.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))`);
    await delay(1000);
    if (!(await page.evaluate(`document.querySelector('.tb-chat textarea')?.getAttribute('aria-label') === 'Message to Release coordinator'`))) {
      throw new Error('a ctrl-click switched the conversation in place');
    }
    // A plain click switches the conversation here.
    await page.evaluate(`${anchor(link(sessions.docs))}.click()`);
    await composerFor('Docs writer');
    await until(() => page.evaluate(`new URLSearchParams(location.search).get('session') === ${JSON.stringify(sessions.docs)}`), 5_000, 'the address follows');
    if (!(await page.evaluate(`window.__stillHere === true`))) throw new Error('the page was reloaded by the link');
    if (await tabs() !== tabsBefore + 1) throw new Error(`the plain click opened a tab or window (${tabsBefore} -> ${await tabs()}); only the ctrl-click should have`);
    if ((await notices()).length) throw new Error(`switching in place showed a notice: ${(await notices()).join(' | ')}`);
    await page.shot('link-in-place-light');

    // An in-place link naming another Gateway says so, as opening it from the address bar does; Back clears it.
    await page.go(link(sessions.coordinator));
    await composerFor('Release coordinator');
    const foreign = `${link(sessions.docs)}&gateway=${encodeURIComponent('http://127.0.0.1:25999')}`;
    await send(page, `from elsewhere ${foreign}`);
    await until(() => page.evaluate(`!!(${anchor(foreign)})`), 30_000, 'the link naming another Gateway in the message');
    await page.evaluate(`${anchor(foreign)}.click()`);
    await composerFor('Docs writer');
    await until(async () => (await notices()).some(text => text.includes('another Gateway') && text.includes('127.0.0.1:25999')),
      10_000, 'a notice for an in-place link naming another Gateway');
    await page.evaluate(`history.back()`);
    await composerFor('Release coordinator');
    await until(async () => (await notices()).length === 0, 10_000, 'Back clears the Gateway notice');

    // An in-place link to an agent that is gone says so, as opening it from the address bar does.
    await page.go(link(sessions.coordinator));
    await composerFor('Release coordinator');
    await send(page, `and ${link(sessions.gone)}`);
    await until(() => page.evaluate(`!!(${anchor(link(sessions.gone))})`), 30_000, 'the link to the retired agent in the message');
    await page.evaluate(`${anchor(link(sessions.gone))}.click()`);
    await until(async () => (await notices()).some(text => text.includes(sessions.gone) && text.endsWith('is no longer active.')),
      30_000, 'a notice for an in-place link to an agent that is gone');
    await until(() => page.evaluate(`!!document.querySelector('.tuner-empty')`), 10_000, 'its conversation closes');
    await page.evaluate(`history.back()`);
    await composerFor('Release coordinator');
    await until(async () => (await notices()).length === 0, 10_000, 'Back clears the no-longer-active notice');
    // One live region stays mounted, so a notice that appears later is announced.
    if (await page.evaluate(`(() => { const r = document.querySelector('.tuner-notices'); return !(r && r.getAttribute('role') === 'status' && r.getAttribute('aria-live') === 'polite'); })()`)) {
      throw new Error('the notices live region is missing');
    }
  });

  // What the Apple app reads besides the routes the page uses. Provider accounts may be off on this Gateway.
  await step('app-reads', null, async () => {
    const roster = await (await fetch(`${CHAT}/__chat/api/tuner/roster`)).json();
    if (roster.agents.length !== 3 || roster.agents.some(agent => agent.host !== os.hostname() || agent.pinnedAccountId !== null)) {
      throw new Error(`unexpected hosts or pinned accounts: ${JSON.stringify(roster.agents)}`);
    }
    const reply = await fetch(`${CHAT}/__chat/api/tuner/plan-usage`);
    const usage = await reply.json();
    const shown = reply.status === 200 && Array.isArray(usage.accounts?.accounts) && Array.isArray(usage.capacity?.results);
    if (!shown && !(reply.status === 404 && usage.error?.code === 'plan_usage_unavailable')) {
      throw new Error(`unexpected plan usage: HTTP ${reply.status} ${JSON.stringify(usage)}`);
    }
    process.stdout.write(`plan usage: HTTP ${reply.status} ${JSON.stringify(usage)}\n`);
  });

  // The scratch Gateway runs only the pi harness (others need real provider sign-ins), so this view
  // rewrites the list in the browser to draw the other makers' logos and an incomplete count.
  await step('maker-logos-and-incomplete', page, async () => {
    const stop = page.on('Fetch.requestPaused', async params => {
      const body = JSON.parse(Buffer.from((await page.call('Fetch.getResponseBody', { requestId: params.requestId })).result.body, 'base64').toString());
      const harness = { [sessions.coordinator]: ['claude', 'claude-opus-5-5', 'high'], [sessions.docs]: ['codex', 'gpt-5.5', 'medium'] };
      body.agents = body.agents.map(agent => harness[agent.sessionKey]
        ? { ...agent, harness: harness[agent.sessionKey][0], model: harness[agent.sessionKey][1], effort: harness[agent.sessionKey][2] } : agent);
      body.incompleteCount = 2;
      await page.call('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
    });
    await page.call('Fetch.enable', { patterns: [{ urlPattern: '*/__chat/api/tuner/roster*', requestStage: 'Response' }] });
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.checker)}`);
    await until(async () => {
      const logos = (await sidebar(page)).Agents?.rows.map(item => item.logo).sort().join(',');
      return logos === 'Anthropic,Earendil,OpenAI';
    }, 15_000, 'each maker\'s logo');
    await until(() => page.evaluate(`/Incomplete roster: 2 unreadable entries\\./.test(document.querySelector('.tuner-sidebar').textContent)`),
      5_000, 'the incomplete count in the sidebar');
    await page.shot('maker-logos-light');
    await page.view(1280, 800, true);
    await page.shot('maker-logos-dark');
    await page.view(1280, 800, false);
    stop();
    await page.call('Fetch.disable');
  });

  await step('roster-error', page, async () => {
    await stopGateway();
    await page.go(`${CHAT}/tuner?session=${encodeURIComponent(sessions.coordinator)}`);
    await until(async () => (await sidebar(page)).Agents?.count === 3, 10_000, 'the cached list shows at once');
    await page.click('.tuner-warning');
    await until(() => page.evaluate(`/HTTP|Could not/.test(document.querySelector('.tuner-error-text')?.textContent ?? '') &&
      [...document.querySelectorAll('.tuner-dialog button')].some(b => b.textContent === 'Copy')`), 30_000, 'the error dialog');
    await page.shot('agents-error-dialog-light');
    await page.view(1280, 800, true);
    await page.shot('agents-error-dialog-dark');
    await startGateway();
  });
  passed = true;
} catch (error) {
  process.stderr.write(`${error?.message ?? error}\n`);
} finally {
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ passed, steps }, null, 2)}\n`);
  try { await run(gatewayBin, ['stop'], { env: gatewayEnv, cwd: work, timeout: 60_000 }); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(passed ? 0 : 1);
}
