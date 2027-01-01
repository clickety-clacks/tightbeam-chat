import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { requireCleanReceipt, verifyCustomerReferences } from '../scripts/verify-customer-references.mjs';

const SOURCE = '1234567890abcdef1234567890abcdef12345678';
const roots = [];
afterEach(async () => { while (roots.length) await fs.rm(roots.pop(), { recursive: true, force: true }); });

// A package laid out like the staged one: a tarball plus its provenance.
async function stagedPackage(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-check-a-test-'));
  roots.push(root);
  const content = path.join(root, 'package');
  const out = path.join(root, 'out');
  await fs.mkdir(content, { recursive: true });
  await fs.mkdir(out);
  const all = { 'release.json': JSON.stringify({ product: 'tightbeam-chat', tag: 'v9.9.9', sourceCommit: SOURCE }), ...files };
  for (const [name, text] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(content, name)), { recursive: true });
    await fs.writeFile(path.join(content, name), text);
  }
  const asset = 'tightbeam-chat-v9.9.9.tar.gz';
  execFileSync('tar', ['-czf', path.join(out, asset), '-C', content, '.']);
  const sha256 = crypto.createHash('sha256').update(await fs.readFile(path.join(out, asset))).digest('hex');
  await fs.writeFile(path.join(out, 'release-provenance.json'),
    JSON.stringify({ product: 'tightbeam-chat', tag: 'v9.9.9', sourceCommit: SOURCE, asset, sha256 }));
  return { out, assetPath: path.join(out, asset), asset };
}

const web = async (url) => ({ status: String(url).includes('gone') ? 404 : 200 });

describe('Check A on the Chat release package', () => {
  it('passes a clean package and binds the receipt to the exact bytes', async () => {
    const { out, assetPath, asset } = await stagedPackage({
      'NOTICES.md': 'Licensed under [the license](LICENSE). See https://example.org/docs and http://127.0.0.1:8080/x.\n',
      LICENSE: 'text',
    });
    const report = await verifyCustomerReferences({ assetPath, fetchImpl: web });
    expect(report.findings).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.clean).toBe(true);
    await fs.writeFile(path.join(out, 'customer-references-check-a.json'), JSON.stringify(report));
    await requireCleanReceipt(out);
    await fs.appendFile(path.join(out, asset), 'x');
    await expect(requireCleanReceipt(out)).rejects.toThrow(/No clean Check A receipt/);
  });

  it('flags internal record ids and links that do not resolve', async () => {
    const { out, assetPath } = await stagedPackage({
      'NOTICES.md': 'See wi_0a1b2c3d-1111-2222-3333-444455556666, [missing](docs/none.md) and https://example.org/gone.\n',
    });
    const report = await verifyCustomerReferences({ assetPath, fetchImpl: web });
    const reasons = report.findings.map((row) => row.reason).join('\n');
    expect(reasons).toMatch(/Internal record identifier/);
    expect(reasons).toMatch(/Relative link docs\/none\.md/);
    expect(reasons).toMatch(/URL does not resolve \(HTTP 404\)/);
    expect(report.clean).toBe(false);
    await fs.writeFile(path.join(out, 'customer-references-check-a.json'), JSON.stringify(report));
    await expect(requireCleanReceipt(out)).rejects.toThrow(/No clean Check A receipt/);
  });
});
