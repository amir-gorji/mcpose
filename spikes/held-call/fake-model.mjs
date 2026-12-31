// A scripted stand-in for the Anthropic Messages API on 127.0.0.1.
// It lets the real framework loops run without a model or a key.
import { createServer } from 'node:http';

const ARGS = { id: '4821', reason: 'duplicate' };
const REORDERED = { reason: 'duplicate', id: '4821' };

/** From the number of tool results so far: the next arguments, or undefined to stop. */
export const BEHAVIOURS = {
  identical: (n) => [ARGS, REORDERED][n],
  changed: (n) => [ARGS, { ...ARGS, reason: 'duplicate ticket' }][n],
  'gave-up': (n) => [ARGS][n],
  looped: (n) => (n < 7 ? ARGS : undefined),
  'no-call': () => undefined,
};

function stream(res, message) {
  const [block] = message.content;
  const send = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const isText = block.type === 'text';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', { message: { ...message, content: [], stop_reason: null } });
  send('content_block_start', {
    index: 0,
    content_block: isText ? { type: 'text', text: '' } : { ...block, input: {} },
  });
  send('content_block_delta', {
    index: 0,
    delta: isText
      ? { type: 'text_delta', text: block.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
  });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: message.usage,
  });
  send('message_stop', {});
  res.end();
}

const flatten = (content) =>
  typeof content === 'string' ? content : (content ?? []).map((c) => c.text ?? '').join('');

/** `results` collects each tool result as it looked when it reached the model. */
export async function startFakeModel(behaviour) {
  const results = [];
  const next = BEHAVIOURS[behaviour];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || !req.url.split('?')[0].endsWith('/messages')) {
      return json(404, { type: 'error', error: { type: 'not_found_error', message: 'none' } });
    }
    const body = JSON.parse(raw);
    const seen = body.messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content.filter((c) => c.type === 'tool_result') : [],
    );
    // Side requests of a framework (a title, a summary) carry no ticket tool.
    const tool = body.tools?.find((t) => t.name?.endsWith('ticket_close'));
    if (tool) {
      for (const result of seen.slice(results.length)) {
        results.push({ at: Date.now(), text: flatten(result.content) });
      }
    }
    const input = tool && next(seen.length);
    const message = {
      id: `msg_fake_${seen.length}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [
        input
          ? { type: 'tool_use', id: `toolu_fake_${seen.length}`, name: tool.name, input }
          : { type: 'text', text: 'Done.' },
      ],
      stop_reason: input ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (body.stream) stream(res, message);
    else json(200, message);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    results,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
