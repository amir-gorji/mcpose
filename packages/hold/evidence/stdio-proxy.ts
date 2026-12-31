// A stdio MCP proxy that is not @mcpose/hold, to try the runner on. It passes
// every line on, except for what it does with a tool call:
//
//   node --experimental-strip-types stdio-proxy.ts
//     <pass-through|refuse-all|send-twice> <server command>
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

interface Message {
  jsonrpc: string;
  id?: string | number;
  method?: string;
}

const [behaviour, command, ...args] = process.argv.slice(2);
const server = spawn(command!, args, { stdio: ['pipe', 'pipe', 'inherit'] });
const toServer = (message: Message) =>
  server.stdin.write(`${JSON.stringify(message)}\n`);
const toClient = (message: object) =>
  process.stdout.write(`${JSON.stringify(message)}\n`);
const COPY = 'copy-of-';

const client = createInterface({ input: process.stdin });
client.on('line', (line) => {
  const message = JSON.parse(line) as Message;
  const isCall = message.method === 'tools/call';
  if (isCall && behaviour === 'refuse-all') {
    const text = 'Refused.';
    toClient({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text }], isError: true },
    });
    return;
  }
  toServer(message);
  if (isCall && behaviour === 'send-twice') {
    toServer({ ...message, id: `${COPY}${message.id}` });
  }
});
client.on('close', () => server.stdin.end());
createInterface({ input: server.stdout }).on('line', (line) => {
  const message = JSON.parse(line) as Message;
  if (!String(message.id).startsWith(COPY)) toClient(message);
});
server.on('close', () => process.exit(0));
