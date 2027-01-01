import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const [name, id] = process.argv.slice(2);
const client = new Client({ name: 'try-it', version: '1.0.0' });
await client.connect(
  new StdioClientTransport({
    command: 'sudo',
    args: [
      '-n',
      '-u',
      'holduser',
      '/usr/local/bin/mcpose-hold',
      'wrap',
      '--state',
      '/var/lib/mcpose-hold/infra',
      '--',
      '/usr/bin/infra-server',
    ],
  }),
);
const result = await client.callTool({ name, arguments: { id } });
console.log(result.content[0].text);
await client.close();
