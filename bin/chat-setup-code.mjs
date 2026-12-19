// Prints this Chat server's setup code, which the Tuner app takes to connect: unpadded base64url of
// {"v":1,"server":"<public origin>","key":"<access key>"}. Reads the server's own settings, and creates the
// file CHAT_ACCESS_KEY_FILE names when there is none. Run it as the user that runs Chat:
//   node --env-file="$HOME/.config/tightbeam-chat/server.env" bin/chat-setup-code.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalOrigin, readAccessKey } from '../server/chat-server.mjs';

try {
  const server = canonicalOrigin(process.env.CHAT_PUBLIC_ORIGIN);
  if (!server) throw new Error("CHAT_PUBLIC_ORIGIN is not set to this server's public address. Run this with the server's settings, for example node --env-file=\"$HOME/.config/tightbeam-chat/server.env\".");
  const keyFile = process.env.CHAT_ACCESS_KEY_FILE;
  if (keyFile && !fs.existsSync(keyFile)) {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, `${crypto.randomBytes(32).toString('base64url')}\n`, { flag: 'wx', mode: 0o600 });
    process.stderr.write('Created the access key. Restart Chat so that it uses it.\n');
  }
  const key = readAccessKey(process.env);
  if (key === null) throw new Error('The access key in CHAT_ACCESS_KEY_FILE could not be read.');
  if (key === undefined) process.stderr.write('This server has no access key (CHAT_ACCESS_KEY_FILE is not set), so the code holds only its address.\n');
  process.stdout.write(`${Buffer.from(JSON.stringify({ v: 1, server, ...(key ? { key } : {}) })).toString('base64url')}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'The setup code could not be made.'}\n`);
  process.exitCode = 1;
}
