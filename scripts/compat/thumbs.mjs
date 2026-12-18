// End-to-end check of thumbs on an agent's messages against one published Tightbeam package, on an
// isolated scratch base with a stand-in model and headless Chrome. Taps the thumbs at wide and phone
// widths and checks where they are, what the agent is given, what the conversation shows afterwards, and
// that Chat is unchanged with the flag off. Keeps screenshots of what it saw. No secrets and no network
// model.
// Usage: node scripts/compat/thumbs.mjs <tightbeam package dir> <chat app dir> <out dir>
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const [packageDir, chatDir, outDir] = process.argv.slice(2).map(value => path.resolve(value));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbs-e2e-'));
const [base, home, chatHome] = ['base', 'home', 'chat-home'].map(name => path.join(root, name));
// The CLI looks for a .tightbeam-session above its working directory. It runs from inside the scratch
// root and its search stops there, so it reaches only this org.
const work = path.join(root, 'work');
for (const dir of [base, home, chatHome, work, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25501';
const CHAT = 'http://127.0.0.1:4178';
const MODEL = 'compat-fixture';
const USER = 'compat-owner';
const PLAN = ['I compared the two ways to keep unsent drafts.', '',
  '- **One draft for the whole app.** Simple, but switching conversations loses what you typed.',
  '- **One draft per conversation.** Each conversation keeps its own text, including after a reload.', '',
  'Want me to build it with one draft per conversation?'].join('\n');
const NOTES = 'Release notes are written. Publish them tonight?';
const DONE = 'On it.';
const SLOW = ['Reading the whole history', ' took a while, but it is done.'];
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
    if (Date.now() > end) throw new Error(`timed out: ${label}${last ? ` (${last.message})` : ''}`);
    await delay(150);
  }
}

// The model waits here, so the agent stays busy until the check lets it go on.
let release;
const held = () => new Promise(resolve => { release = () => { release = undefined; resolve(); }; });

// Stand-in OpenAI-compatible model. The newest prompt decides the answer, and every prompt is kept.
const prompts = [];
const textOf = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('');
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list',
      data: [{ object: 'model', id: MODEL, owned_by: 'scratch', context_window: 32768 }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  const prompt = textOf(JSON.parse(body).messages.filter(message => message.role === 'user').at(-1)?.content);
  prompts.push(prompt);
  const slow = /take your time/.test(prompt);
  const answer = slow ? SLOW[0] : /my answer to your whole message below/.test(prompt) ? DONE
    : /compare drafts/.test(prompt) ? PLAN : /release notes/.test(prompt) ? NOTES : DONE;
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = value => response.write(`data: ${JSON.stringify({ ...envelope, ...value })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] });
  if (slow) {
    await held();
    send({ choices: [{ index: 0, delta: { content: SLOW[1] }, finish_reason: null }] });
  }
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  return response.end('data: [DONE]\n\n');
});

const gatewayEnv = { HOME: home, LANG: 'C.UTF-8', TIGHTBEAM_BASE_DIR: base, TIGHTBEAM_PORT: '25501',
  PATH: [process.env.COMPAT_TOOLS_BIN && path.resolve(process.env.COMPAT_TOOLS_BIN), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(':') };
const cliEnv = { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: work };
const gatewayBin = path.join(packageDir, 'tightbeam/bin/tightbeam-gateway');
const cli = async (...args) => (await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), args,
  { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 })).stdout;

// Stops the run before anything writes unless the CLI is on the scratch Gateway.
async function assertNoSession() {
  const identity = await cli('identity', 'current').then(out => `found a session: ${out.trim()}`,
    error => /no \.tightbeam-session marker/.test(String(error.stderr)) ? undefined : String(error.stderr || error.message));
  if (identity) throw new Error(`refusing to continue: the CLI is not on the scratch Gateway (${identity})`);
}

let chat;
async function startChat(extra) {
  if (chat) { chat.kill('SIGKILL'); await until(() => fetch(`${CHAT}/__chat/version`).then(() => false, () => true), 10_000, 'Chat stops'); }
  chat = start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: session, CHAT_DEFAULT_PRINCIPAL_KEY: USER, ...extra } }, 'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');
}

async function openBrowser() {
  const profile = path.join(root, 'chrome');
  start(process.env.CHROME_BIN ?? 'google-chrome', ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,900',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank'], {}, 'chrome.log');
  const port = await until(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 30_000, 'Chrome');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(item => item.type === 'page'), 10_000, 'Chrome page');
  const devtools = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { devtools.onopen = resolve; devtools.onerror = reject; });
  let sequence = 0;
  const waiting = new Map();
  devtools.onmessage = event => {
    const message = JSON.parse(event.data);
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
  return {
    call, evaluate,
    async view(width, height, dark = false) {
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
    },
    async open() {
      await call('Page.navigate', { url: 'about:blank' });
      await call('Page.navigate', { url: `${CHAT}/` });
      await until(() => evaluate(`/Connected/.test(document.querySelector('.tb-chat-status-control')?.getAttribute('aria-label') ?? '')`),
        30_000, 'Chat connects');
      await evaluate(`[...document.querySelectorAll('.tb-chat [role=dialog] button')].find(b => /close/i.test(b.getAttribute('aria-label') ?? ''))?.click()`);
    },
    async shot(name) {
      await evaluate(`Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))`);
      const shot = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(shot.result.data, 'base64'));
    },
    async send(text) {
      await evaluate(`document.querySelector('.tb-chat textarea').focus()`);
      await call('Input.insertText', { text });
      await until(() => evaluate(`!document.querySelector('.tb-chat-send-button').disabled`), 10_000, 'the send button');
      await evaluate(`document.querySelector('.tb-chat-send-button').click()`);
    },
  };
}

/** Every bubble in order: whose it is and what it shows. */
const bubbles = page => page.evaluate(`[...document.querySelectorAll('[role=log] article')].map(row => ({
  side: row.classList.contains('tb-chat-bubble-human') ? 'human' : 'agent',
  text: row.querySelector('.tb-chat-bubble-body').innerText.trim(),
  thumbs: row.querySelectorAll('.tb-chat-thumb').length,
  lit: [...row.querySelectorAll('.tb-chat-thumb[aria-pressed=true]')].map(button => button.getAttribute('aria-label').split(' ')[0]).join(),
  answer: row.querySelector('.tb-chat-thumb-answer')?.innerText.trim().replace(/\\s+/g, ' '),
  quote: row.querySelector('.tb-chat-thumb-quote')?.innerText,
}))`);
const agentMessages = async () => ((await (await fetch(`${CHAT}/__chat/api/sessions/${encodeURIComponent(session)}/messages?${
  new URLSearchParams({ gateway: GATEWAY, limit: '50', tail: 'true' })}`)).json()).items ?? []).filter(item => item.role === 'assistant');
const answered = (page, count) => until(async () => (await bubbles(page)).filter(bubble => bubble.side === 'agent').length === count &&
  (await agentMessages()).length === count, 60_000, `${count} agent messages`);
/** Finds one agent bubble by how its text starts. */
const agentRow = text => `[...document.querySelectorAll('[role=log] .tb-chat-bubble-agent')].find(row => row.querySelector('.tb-chat-bubble-body').innerText.trim().startsWith(${JSON.stringify(text)}))`;
const lit = async (page, text) => (await bubbles(page)).find(bubble => bubble.side === 'agent' && bubble.text.startsWith(text))?.lit;
/**
 * Scrolls to a thumb with the mouse wheel, as a reader does (Chat keeps following the newest message until
 * the reader scrolls), and returns its place once the transcript is still and nothing covers it.
 */
async function reach(page, text, thumb) {
  let previous;
  return until(async () => {
    const now = await page.evaluate(`(() => {
      const button = ${agentRow(text)}?.querySelector('.tb-chat-thumb-${thumb}');
      if (!button) return;
      const r = button.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return { x, y, open: button.contains(document.elementFromPoint(x, y)), middle: innerHeight / 2 };
    })()`);
    const still = now && previous && now.x === previous.x && now.y === previous.y;
    previous = now;
    if (still && now.open) return { x: now.x, y: now.y };
    if (still) await page.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: now.x, y: now.middle, deltaX: 0, deltaY: now.y - now.middle });
  }, 30_000, `the ${thumb} thumb on "${text}"`);
}
/** Clicks a thumb at its place on the screen. */
async function tap(page, text, thumb, clicks = 1) {
  const at = await reach(page, text, thumb);
  for (let count = 1; count <= clicks; count++) for (const type of ['mousePressed', 'mouseReleased']) {
    await page.call('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: count });
  }
}
/** Where the thumbs are on one agent message. */
const place = (page, text) => page.evaluate(`(() => {
  const row = ${agentRow(text)};
  const box = element => { const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom }; };
  return { bubble: box(row), body: box(row.querySelector('.tb-chat-bubble-body')), time: box(row.querySelector('.tb-chat-time')),
    thumbs: box(row.querySelector('.tb-chat-thumbs')), log: box(document.querySelector('.tb-chat-message-content')),
    overflow: document.querySelector('[role=log]').scrollWidth > document.querySelector('[role=log]').clientWidth };
})()`);
const received = text => prompts.filter(prompt => prompt.includes(text));
/** What the agent is given for a thumb: the answer, which message, and every word of it. */
function checkReceived(start, message, quote) {
  const whole = quote.split('\n').map(line => line ? `> ${line}` : '>').join('\n');
  const given = received(`${start} — my answer to your whole message below\n(message ${message.id}, sent `);
  check(given.length === 1 && /, sent [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d\d [AP]M [^)\n]+\):\n\n/.test(given[0]) && given[0].includes(`):\n\n${whole}`),
    { start, id: message.id, given });
}
const check = (condition, detail) => { if (!condition) throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail)); };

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

let session;
let passed = false;
try {
  await new Promise(resolve => provider.listen(25502, '127.0.0.1', resolve));
  await step('start', null, async () => {
    start(gatewayBin, ['start'], { env: gatewayEnv, cwd: work, detached: true }, 'gateway.log');
    await until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
    await assertNoSession();
    await cli('add-user', USER, '--admin');
    await cli('onboard', 'local-openai', '--name', 'compat-local', '--endpoint', 'http://127.0.0.1:25502/v1', '--as-user', USER);
    session = await until(async () => JSON.parse(await cli('spawn', '--display', 'Release helper', '--name', 'test:thumbs',
      '--archetype', 'default', '--host', os.hostname(), '--harness', 'pi', '--model', `compat-local/${MODEL}`,
      '--effort', 'off', '--key', 'thumbs-1', '--as-user', USER)).sessionKey, 300_000, 'spawn');
  });
  fs.writeFileSync(path.join(root, 'map.json'), JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));
  const page = await openBrowser();
  await page.view(1280, 900);

  let plan;
  await step('wide-answers-the-older-message', page, async () => {
    await startChat({ CHAT_MESSAGE_THUMBS: '1' });
    await page.open();
    await page.send('please compare drafts');
    await answered(page, 1);
    await page.send('and the release notes');
    await answered(page, 2);
    [plan] = await agentMessages();
    const at = await place(page, 'I compared');
    check(at.thumbs.left > at.bubble.right && at.thumbs.right <= at.log.right && at.thumbs.bottom <= at.bubble.bottom &&
      at.thumbs.top > at.bubble.top && !at.overflow, at);
    await page.shot('wide-before');
    await tap(page, 'I compared', 'yep');
    await answered(page, 3);
    checkReceived('👍 Yep', plan, PLAN);
    check(await lit(page, 'I compared') === 'Yep' && await lit(page, 'Release notes') === '', await bubbles(page));
    const reply = (await bubbles(page)).filter(bubble => bubble.side === 'human').at(-1);
    check(reply.answer === 'Yep' && reply.quote === PLAN.split('\n')[0] && !/whole message/.test(reply.text) && !reply.thumbs, reply);
    await page.shot('wide-after-light');
  });
  // The thumbs go beside the bubble only when its widest form leaves them room.
  await step('fits-at-every-width', page, async () => {
    for (const [width, beside] of [[1280, true], [900, true], [720, true], [600, false], [390, false], [320, false]]) {
      await page.view(width, 900);
      const at = await until(async () => {
        const now = await place(page, 'I compared');
        return now.thumbs.left > now.bubble.right === beside && now;
      }, 5000, `the thumbs ${beside ? 'beside' : 'under'} the message at ${width}`);
      check(!at.overflow && at.thumbs.right <= at.log.right && (beside || at.thumbs.bottom <= at.bubble.bottom), { width, at });
    }
    await page.view(1280, 900);
  });
  await step('tapping-the-lit-thumb-sends-nothing', page, async () => {
    const before = prompts.length;
    await tap(page, 'I compared', 'yep', 2);
    await page.send('anything else');
    await answered(page, 4);
    check(prompts.length === before + 1, prompts.slice(before));
  });
  await step('changed-mind', page, async () => {
    await tap(page, 'I compared', 'nope');
    await answered(page, 5);
    checkReceived('👎 Nope (changed from Yep)', plan, PLAN);
    check(await lit(page, 'I compared') === 'Nope', await bubbles(page));
    await page.shot('wide-changed-light');
  });
  await step('phone-after-a-reload', page, async () => {
    await page.view(390, 844, true);
    await page.open();
    await until(async () => await lit(page, 'I compared') === 'Nope' && await lit(page, 'Release notes') === '', 30_000, 'the lit thumb after a reload');
    check((await bubbles(page)).some(bubble => bubble.answer === 'Nope changed from Yep'), 'the reply is not short after a reload');
    const at = await place(page, 'Release notes');
    check(at.thumbs.top >= at.body.bottom && at.thumbs.bottom <= at.bubble.bottom && at.thumbs.left < at.body.left + 8 &&
      at.thumbs.right < at.time.left && at.time.top > at.thumbs.top && at.time.bottom < at.thumbs.bottom && !at.overflow, at);
    await page.shot('phone-latest-dark');
    const notes = (await agentMessages())[1];
    // A double tap on an older message, read from up in the history, sends once and keeps the reader's place.
    await reach(page, 'Release notes', 'yep');
    check(await page.evaluate(`(() => { const log = document.querySelector('[role=log]'); return log.scrollHeight - log.clientHeight - log.scrollTop; })()`) > 200, 'the message is not up in the history');
    const before = prompts.length;
    const top = await page.evaluate(`${agentRow('Release notes')}.getBoundingClientRect().top`);
    await tap(page, 'Release notes', 'yep', 2);
    await answered(page, 6);
    checkReceived('👍 Yep', notes, NOTES);
    check(prompts.length === before + 1, prompts.slice(before));
    const after = await page.evaluate(`${agentRow('Release notes')}.getBoundingClientRect().top`);
    check(Math.abs(after - top) < 2, `the message moved from ${top} to ${after}`);
    check(await page.evaluate(`getSelection().toString()`) === '', 'the double tap selected text');
    await page.shot('phone-older-dark');
  });
  await step('busy-agent-gets-it-after-its-turn', page, async () => {
    await page.view(1280, 900);
    await page.open();
    await page.send('take your time');
    await until(() => release, 30_000, 'the slow answer to start');
    await until(async () => (await bubbles(page)).some(bubble => bubble.text === SLOW[0]), 30_000, 'the message being written');
    check((await bubbles(page)).find(bubble => bubble.text === SLOW[0]).thumbs === 0, 'the message being written has thumbs');
    await page.shot('wide-writing');
    await tap(page, 'Release notes', 'nope');
    await until(async () => await lit(page, 'Release notes') === 'Nope', 10_000, 'the thumb to light while the agent is busy');
    await delay(2000);
    check(!received('👎 Nope (changed from Yep)').some(prompt => prompt.includes(NOTES)), 'the thumb interrupted the agent');
    release();
    await answered(page, 8);
    checkReceived('👎 Nope (changed from Yep)', (await agentMessages())[1], NOTES);
    check((await bubbles(page)).find(bubble => bubble.text === SLOW.join('')).thumbs === 2, 'the finished message has no thumbs');
    await page.open();
    await until(async () => await lit(page, 'Release notes') === 'Nope', 30_000, 'the lit thumb after a reload');
  });
  await step('flag-off-is-unchanged', page, async () => {
    await startChat({});
    await page.open();
    await until(async () => (await bubbles(page)).some(bubble => /my answer to your whole message below/.test(bubble.text)), 30_000, 'the full text');
    check(await page.evaluate(`!document.querySelector('[class*=tb-chat-thumb], [data-thumbs-beside]')`), 'thumbs show with the flag off');
  });
  passed = true;
} catch (error) {
  process.stderr.write(`${error?.message ?? error}\n`);
} finally {
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ passed, steps }, null, 2)}\n`);
  try { await run(gatewayBin, ['stop'], { env: gatewayEnv, cwd: work, timeout: 60_000 }); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  process.exit(passed ? 0 : 1);
}
