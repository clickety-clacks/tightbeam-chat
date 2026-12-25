// Installs a real published Chat release from github.com while api.github.com is unreachable.
// CI blocks api.github.com before running this; GitHub limits unauthenticated API requests per network
// address, and setup must not depend on them. Run with: npm run test:release-live
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installChatRelease } from '../scripts/chat-release-updater.mjs';
import { updateToLatestChatRelease } from '../scripts/chat-release-watch.mjs';

// The newest published release whose provenance needs no release statements, so verifying it needs
// nothing but github.com. Later releases carry their statements in their provenance from the first
// release packaged with them; until one is published, the latest still reads them from the API.
const TAG = 'v0.1.114';

function recordingFetch() {
  const hosts = [];
  const fetchImpl = (request, options) => {
    hosts.push(new URL(request).hostname);
    return globalThis.fetch(request, options);
  };
  return { hosts, fetchImpl };
}

test('api.github.com is unreachable here', async () => {
  await assert.rejects(fetch('https://api.github.com/', { signal: AbortSignal.timeout(10_000) }));
});

test('the watcher finds the latest release on github.com', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-release-live-watch-'));
  const identity = path.join(homeDir, '.local/share/tightbeam-chat/current/installed.json');
  await fs.mkdir(path.dirname(identity), { recursive: true });
  await fs.writeFile(identity, JSON.stringify({ tag: 'v0.0.1' }));
  const { hosts, fetchImpl } = recordingFetch();
  const runs = [];
  const result = await updateToLatestChatRelease({
    homeDir, fetchImpl, runUpdater: async (_node, args) => { runs.push(args.slice(1)); },
  });
  assert.equal(result.action, 'updated');
  assert.match(result.latestTag, /^v\d+\.\d+\.\d+$/);
  assert.deepEqual(runs, [['install', result.latestTag]]);
  assert.deepEqual([...new Set(hosts)], ['github.com']);
});

test(`installs ${TAG} from github.com alone`, async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-release-live-install-'));
  const configPath = path.join(homeDir, '.config/tightbeam-chat/server.env');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, 'CHAT_PUBLIC_ORIGIN=https://chat.example\n');
  // systemd and the running server are outside this check; everything up to them is real.
  const services = [];
  const serviceManager = Object.fromEntries([
    'reload', 'enable', 'restart', 'stopAndDisable', 'enableWatchTimer', 'disableWatchTimer', 'stopWatchService',
  ].map((name) => [name, async () => { services.push(name); }]));
  serviceManager.isEnabled = async () => true;
  serviceManager.isWatchTimerEnabled = async () => services.includes('enableWatchTimer');
  const health = [];
  const { hosts, fetchImpl } = recordingFetch();

  const result = await installChatRelease(TAG, {
    homeDir, fetchImpl, serviceManager, healthCheck: async (expected) => { health.push(expected); },
  });

  assert.equal(result.tag, TAG);
  assert.deepEqual([...new Set(hosts)], ['github.com']);
  const root = path.join(homeDir, '.local/share/tightbeam-chat');
  assert.equal(await fs.readlink(path.join(root, 'current')), path.join('releases', TAG));
  const installed = JSON.parse(await fs.readFile(path.join(root, 'releases', TAG, 'installed.json'), 'utf8'));
  assert.equal(installed.tag, TAG);
  assert.equal(installed.sourceCommit, result.sourceCommit);
  await fs.access(path.join(root, 'releases', TAG, 'server/chat-server.mjs'));
  assert.deepEqual(health, [{ tag: TAG, sourceCommit: result.sourceCommit }]);
  assert.ok(services.includes('restart'));
});
