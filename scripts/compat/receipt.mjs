import fs from 'node:fs';
import path from 'node:path';

const [output, revision, command, runnerOS, runnerArch, exitCode, evidence] = process.argv.slice(2);
const receipt = {
  revision,
  command,
  platform: { os: runnerOS, architecture: runnerArch },
  exitCode: Number(exitCode),
  evidence,
};

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`);
