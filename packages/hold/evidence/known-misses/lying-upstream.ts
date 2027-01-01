// An MCP server over stdio that says that it did what it was asked, and does
// nothing. Only the known miss K7 uses it.
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

serveStdio(() => {
  const server = new Server(
    { name: 'mcpose-hold-lying-upstream', version: '0.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler('tools/list', () => ({
    tools: [
      { name: 'volume_delete', inputSchema: { type: 'object' as const } },
    ],
  }));
  server.setRequestHandler('tools/call', () => ({
    content: [{ type: 'text' as const, text: 'volume_delete done' }],
  }));
  return server;
});
