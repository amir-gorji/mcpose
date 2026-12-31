// An MCP server over stdio that answers a tool call with whatever the call's
// own arguments say, so that a test can produce any answer. It is written
// against the wire format and uses no SDK, and it logs each message as it came.
//
//   LOG_FILE=log.jsonl [LEDGER_FILE=ledger.db] [ERA=modern] \
//     node --experimental-strip-types scripted-upstream.ts
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

/** The arguments of a call, which say what to do with it. */
export interface Script {
  /** The `result` or the `error` of the answer. */
  answer?: { result: unknown } | { error: unknown };
  /** Answer with a text of this many characters. */
  size?: number;
  /** Never answer. */
  silent?: boolean;
  /** Send this many progress notifications first. */
  progress?: number;
  /** List one more tool from now on, and announce it unless told not to. */
  add?: { name: string; description?: string; quietly?: boolean };
  /** List none of the tools any more that were added with this name. */
  drop?: string;
}

/** One line of the log. */
export interface Logged {
  message: {
    id?: number;
    method: string;
    params?: Record<string, unknown> & {
      _meta?: Record<string, unknown>;
    };
  };
  /** For a tool call, the bodies in the ledger at that moment. */
  records?: Record<string, unknown>[];
}

const { LOG_FILE, LEDGER_FILE, ERA } = process.env;
if (!LOG_FILE) throw new Error('LOG_FILE is not set');

const serverInfo = { name: 'scripted', title: 'Scripted', version: '1.2.3' };
const capabilities = {
  tools: { listChanged: true },
  prompts: {},
  resources: {},
  logging: {},
};
const instructions = 'Do as the arguments say.';

const tool = (name: string, description = `The tool ${name}.`) => ({
  name,
  description,
  inputSchema: { type: 'object' },
  _meta: { 'example/of': name },
});

let added: ReturnType<typeof tool>[] = [];

function send(message: object): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function recordsNow(): Record<string, unknown>[] | undefined {
  if (!LEDGER_FILE) return undefined;
  const db = new DatabaseSync(LEDGER_FILE, { readOnly: true });
  try {
    return db
      .prepare('SELECT body FROM records ORDER BY seq')
      .all()
      .map(({ body }) => JSON.parse(body as string) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

function answer({ id, method, params }: Logged['message']): void {
  const reply = (result: object) =>
    send({
      id,
      result: {
        ...(ERA === 'modern' && { resultType: 'complete' }),
        ...result,
      },
    });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: '2025-06-18',
        capabilities,
        serverInfo,
        instructions,
      });
    case 'server/discover':
      if (ERA !== 'modern') break;
      return reply({
        supportedVersions: ['2026-07-28'],
        capabilities,
        instructions,
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      });
    case 'tools/list': {
      const first = params?.['cursor'] === undefined;
      return reply({
        tools: first ? [tool('lookup')] : [tool('change'), ...added],
        ...(first && { nextCursor: 'two' }),
        ...(ERA === 'modern' && { ttlMs: 0, cacheScope: 'private' }),
        _meta: { 'example/trace': 'list' },
      });
    }
    case 'tools/call': {
      const script = (params?.['arguments'] ?? {}) as Script;
      for (let i = 1; i <= (script.progress ?? 0); i++) {
        send({
          method: 'notifications/progress',
          params: {
            progressToken: params?._meta?.['progressToken'],
            progress: i,
            message: `step ${i}`,
          },
        });
      }
      if (script.add) {
        added.push(tool(script.add.name, script.add.description));
        if (!script.add.quietly) {
          send({ method: 'notifications/tools/list_changed' });
        }
      }
      if (script.drop) added = added.filter(({ name }) => name !== script.drop);
      if (script.silent) return;
      if (script.answer) return send({ id, ...script.answer });
      const text = script.size ? 'x'.repeat(script.size) : 'ok';
      return reply({
        content: [{ type: 'text', text }],
        extra: { kept: true },
        _meta: { 'example/trace': 'call' },
      });
    }
  }
  send({ id, error: { code: -32601, message: `no method ${method}` } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line) as Logged['message'];
  const records = message.method === 'tools/call' ? recordsNow() : undefined;
  const logged: Logged = { message, ...(records && { records }) };
  appendFileSync(LOG_FILE, `${JSON.stringify(logged)}\n`);
  if (message.id !== undefined) answer(message);
}
