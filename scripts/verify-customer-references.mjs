import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Check A for the standalone Chat release: every customer-facing reference in the exact
// package that will be published must resolve. Chat ships no agent-facing text, so the
// references are internal record ids, links, relative paths and URLs.

const RECORD = /\b(?:wi|asg|att|art|dr|s)_[0-9a-f]{8}(?:-[0-9a-f-]{27,})?\b/g;
const URL_PATTERN = /https?:\/\/[^\s<>`"'()\\\]]+/g;
const MARKDOWN_LINK = /\[[^\]]*\]\(([^\s)]+)\)/g;
const TRAILING = /[.,;:!?}]+$/;
const NAMESPACE = /^https?:\/\/www\.w3\.org\/(?:\d{4}\/|XML\/|TR\/)/;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/;

function isPlaceholderUrl(url, following) {
  if (url.includes('${') || following === '$') return true;
  const host = new URL(url).hostname;
  return LOCAL_HOST.test(host) || host.endsWith('.invalid') || host.endsWith('.example') || host === 'example.com';
}

async function walk(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

function asText(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

async function resolves(url, fetchImpl) {
  let last = 'no response';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(20000),
        headers: { 'user-agent': 'tightbeam-chat-release-check' } });
      if (response.status >= 200 && response.status < 400) return { ok: true };
      if (response.status === 404 || response.status === 410) return { ok: false, missing: true, detail: `HTTP ${response.status}` };
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : 'request failed';
    }
  }
  return { ok: false, missing: false, detail: last };
}

export async function verifyCustomerReferences({ assetPath, extraTextFiles = [], fetchImpl = globalThis.fetch } = {}) {
  const assetBytes = await fs.readFile(assetPath);
  const report = {
    check: 'A',
    product: 'tightbeam-chat',
    asset: path.basename(assetPath),
    sha256: crypto.createHash('sha256').update(assetBytes).digest('hex'),
    filesRead: [],
    urlsChecked: [],
    findings: [],
    errors: [],
  };
  const finding = (file, quote, reason) => {
    if (!report.findings.some((row) => row.file === file && row.quote === quote && row.reason === reason)) {
      report.findings.push({ file, quote, reason });
    }
  };
  const room = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-check-a-'));
  try {
    execFileSync('tar', ['-xzf', assetPath, '-C', room], { stdio: 'pipe' });
    const material = [];
    for (const file of await walk(room)) {
      const text = asText(await fs.readFile(file));
      if (text !== null) material.push([path.relative(room, file), text]);
    }
    for (const file of extraTextFiles) {
      const text = asText(await fs.readFile(file));
      if (text !== null) material.push([path.basename(file), text]);
    }
    try {
      const release = JSON.parse(material.find(([name]) => name === 'release.json')?.[1] ?? '');
      report.tag = release.tag;
      report.sourceCommit = release.sourceCommit;
    } catch {
      report.errors.push('release.json is missing or unreadable in the package');
    }
    const urls = new Map();
    for (const [name, text] of material) {
      report.filesRead.push(name);
      for (const match of text.matchAll(RECORD)) finding(name, match[0], 'Internal record identifier in shipped text');
      if (/\.(?:md|html)$/.test(name)) {
        for (const match of text.matchAll(MARKDOWN_LINK)) {
          const target = match[1].split('#')[0];
          if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
          const resolved = path.resolve(path.dirname(path.join(room, name)), target);
          if (!resolved.startsWith(room) || !(await fs.stat(resolved).then(() => true, () => false))) {
            finding(name, match[0], `Relative link ${target} does not exist in the package`);
          }
        }
      }
      for (const match of text.matchAll(URL_PATTERN)) {
        let url = match[0].replace(TRAILING, '');
        const following = text[match.index + match[0].length] ?? '';
        try { new URL(url); } catch { continue; }
        if (NAMESPACE.test(url) || isPlaceholderUrl(url, following)) continue;
        // A base URL that code completes at run time (ends in / and is closed by a quote) is
        // resolved at its parent, because the base itself is not a page.
        if (url.endsWith('/') && /["'`]/.test(following) && new URL(url).pathname !== '/') {
          url = new URL('..', url).href;
        }
        if (!urls.has(url)) urls.set(url, []);
        urls.get(url).push(name);
      }
    }
    for (const [url, names] of urls) {
      report.urlsChecked.push(url);
      const result = await resolves(url, fetchImpl);
      if (result.ok) continue;
      if (result.missing) finding([...new Set(names)].join(', '), url, `URL does not resolve (${result.detail})`);
      else report.errors.push(`Could not confirm ${url}: ${result.detail}`);
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : 'Check A failed to read the package');
  } finally {
    await fs.rm(room, { recursive: true, force: true });
  }
  report.clean = report.findings.length === 0 && report.errors.length === 0;
  return report;
}

// The receipt is bound to the package bytes: it counts only when it is clean and names the
// sha256 of the tarball that is about to be staged.
export async function requireCleanReceipt(directory) {
  const provenance = JSON.parse(await fs.readFile(path.join(directory, 'release-provenance.json'), 'utf8'));
  const receipt = JSON.parse(await fs.readFile(path.join(directory, 'customer-references-check-a.json'), 'utf8'));
  const hash = crypto.createHash('sha256').update(await fs.readFile(path.join(directory, provenance.asset))).digest('hex');
  if (receipt.check !== 'A' || receipt.product !== 'tightbeam-chat' || receipt.clean !== true ||
      receipt.findings?.length || receipt.errors?.length || receipt.asset !== provenance.asset ||
      receipt.sha256 !== hash || provenance.sha256 !== hash ||
      receipt.tag !== provenance.tag || receipt.sourceCommit !== provenance.sourceCommit) {
    throw new Error('No clean Check A receipt for the exact package that would be staged.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const receiptOnly = args.includes('--receipt');
  const [directory = 'dist/chat-release'] = args.filter((arg) => arg !== '--receipt');
  try {
    if (receiptOnly) {
      await requireCleanReceipt(directory);
      process.stdout.write('Check A receipt matches the staged package.\n');
      process.exit(0);
    }
    const provenance = JSON.parse(await fs.readFile(path.join(directory, 'release-provenance.json'), 'utf8'));
    const assetPath = path.join(directory, provenance.asset);
    const report = await verifyCustomerReferences({
      assetPath, extraTextFiles: [path.join(directory, 'release-notes.md')] });
    if (report.sha256 !== provenance.sha256) {
      report.errors.push('Package bytes differ from release-provenance.json');
      report.clean = false;
    }
    await fs.writeFile(path.join(directory, 'customer-references-check-a.json'), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ clean: report.clean, findings: report.findings, errors: report.errors,
      filesRead: report.filesRead.length, urlsChecked: report.urlsChecked.length })}\n`);
    process.exitCode = report.clean ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Check A failed.'}\n`);
    process.exitCode = 1;
  }
}
