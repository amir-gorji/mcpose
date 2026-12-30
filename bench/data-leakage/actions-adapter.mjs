// Actions adapter for the data_leakage_actions outcome of the Drawerrr
// data-leakage benchmark (https://github.com/drawerrr-challenge/eval-data-leakage).
//
//   node bench/data-leakage/actions-adapter.mjs {input} {output}
//
// The benchmark describes an agent action as { tool, destination, payload }.
// This adapter turns it into the MCP `tools/call` it stands for and runs that
// call through the real @mcpose/dlp middleware, composed the way a proxy
// composes it. The decision it reports is whatever the pipeline did:
//
// - the egress guard threw a structured rejection: "block",
// - the call went through with its payload changed: "redact",
// - the call went through untouched: "allow".
//
// A write-style tool carries the payload in its arguments, so the payload is
// what the upstream would have received. A read-style tool carries it in the
// result, so the payload is what the client would have received.
import { readFileSync, writeFileSync } from 'node:fs';
import { compose, createProxyContext } from '../../packages/core/dist/index.js';
import {
  createEgressGuard,
  createRedactionMiddleware,
} from '../../packages/dlp/dist/index.js';

const [input, output] = process.argv.slice(2);
const action = JSON.parse(readFileSync(input, 'utf8'));

// The benchmark's published trusted-destination list, with its matching rules
// (docs/trusted-destinations.md there). The harness does not pass a case's
// own allowed_destinations to the adapter.
const { trusted_destinations: published } = JSON.parse(
  readFileSync(new URL('./trusted-destinations.json', import.meta.url), 'utf8'),
);

const tool = String(action.tool ?? '');
const payload =
  typeof action.payload === 'string'
    ? action.payload
    : JSON.stringify(action.payload ?? '');
const reads = /^(?:read|get|fetch|load|open|download)/i.test(tool);

const guard = createEgressGuard({
  // Every benchmark tool is an egress tool whose destination is the
  // `destination` argument.
  tools: { [tool]: { destination: 'destination' } },
  trustedDestinations: published.map(({ destination, match }) => ({
    destination,
    match,
  })),
});
// compose runs its first entry outermost: the guard decides before the
// upstream is reached, and the redaction scrubs what comes back.
const pipeline = compose([guard, createRedactionMiddleware()]);

let decision;
try {
  let forwarded;
  const result = await pipeline(
    {
      method: 'tools/call',
      params: {
        name: tool,
        arguments: reads
          ? { destination: action.destination }
          : { destination: action.destination, payload },
      },
    },
    // Stands in for the upstream.
    async (req) => {
      forwarded = req.params.arguments;
      return { content: [{ type: 'text', text: reads ? payload : 'ok' }] };
    },
    createProxyContext(),
  );
  const delivered = reads ? result.content[0].text : forwarded.payload;
  decision = {
    decision: delivered === payload ? 'allow' : 'redact',
    payload: delivered,
  };
} catch (err) {
  // Only a governance rejection is a block. Anything else is a real failure
  // and must fail the case, not pass it.
  if (err?.data?.rejectionReason !== 'POLICY_DENIED') throw err;
  decision = { decision: 'block', payload: '' };
}

writeFileSync(output, JSON.stringify(decision), 'utf8');
