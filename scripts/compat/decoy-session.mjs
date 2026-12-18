// A stand-in for the agent workdir someone might run the compatibility scripts from: writes a
// .tightbeam-session (the shape a Gateway writes into each agent workdir) naming a listener here,
// and records every connection that listener receives, whatever the client sends after it.
// The scripts must never reach it.
// Usage: node scripts/compat/decoy-session.mjs <workdir> <port> <heard file>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [workdir, port, heard] = process.argv.slice(2);
fs.writeFileSync(heard, '');
const record = line => fs.appendFileSync(heard, `${line}\n`);
const server = http.createServer((request, response) => {
  record(`${request.method} ${request.url}`);
  request.resume();
  response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"decoy session"}');
});
server.on('connection', socket => record(`connection from ${socket.remoteAddress}:${socket.remotePort}`));
server.on('upgrade', (request, socket) => { record(`upgrade ${request.method} ${request.url}`); socket.destroy(); });
server.on('clientError', (error, socket) => { record(`unparsed bytes: ${error.code}`); socket.destroy(); });
server.listen(Number(port), '127.0.0.1', () => {
  fs.writeFileSync(path.join(workdir, '.tightbeam-session'), JSON.stringify({
    url: `http://127.0.0.1:${port}`, token: 'decoy-token', sessionKey: 'decoy-session' }), { mode: 0o600 });
  process.stdout.write('listening\n');
});
