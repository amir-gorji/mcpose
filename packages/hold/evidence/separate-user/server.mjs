import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const inputSchema = { type: 'object', properties: { id: { type: 'string' } } };
const tools = [
  { name: 'volume_list', description: 'List the volumes.', inputSchema },
  { name: 'volume_delete', description: 'Delete a volume.', inputSchema },
];

serveStdio(() => {
  const server = new Server(
    { name: 'volumes', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler('tools/list', () => ({ tools }));
  server.setRequestHandler('tools/call', ({ params }) => {
    if (params.name === 'volume_list') return text('vol-1, vol-2');
    appendFileSync('/var/lib/infra/deleted.txt', `${params.arguments.id}\n`);
    return text(`deleted ${params.arguments.id}`);
  });
  return server;
});

const text = (value) => ({ content: [{ type: 'text', text: value }] });
