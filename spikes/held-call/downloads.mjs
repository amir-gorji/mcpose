// Records the npm download counts behind the choice of frameworks.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HERE } from './lib.mjs';

const [start, end] = [process.env.FROM ?? '2026-12-24', process.env.TO ?? '2026-12-30'];
const CANDIDATES = [
  ['Vercel AI SDK', 'ai', 'selected'],
  ['Claude Agent SDK', '@anthropic-ai/claude-agent-sdk', 'selected'],
  ['OpenCode SDK', '@opencode-ai/sdk', 'excluded: an HTTP client for a separate server, with no MCP client in the package'],
  ['Pi', '@earendil-works/pi-agent-core', 'selected'],
  ['TanStack AI', '@tanstack/ai', 'not in the top three, timing measured as an extra'],
  ['LangChain', '@langchain/langgraph', 'not in the top three, timing measured as an extra'],
  ['Mastra', '@mastra/core', 'not in the top three'],
  ['LangChain', 'langchain', 'not in the top three'],
  ['Cloudflare Agents', 'agents', 'not in the top three'],
  ['OpenAI Agents SDK', '@openai/agents', 'not in the top three'],
  ['Strands Agents', '@strands-agents/sdk', 'not in the top three'],
  ['Google ADK', '@google/adk', 'not in the top three'],
  ['Genkit', 'genkit', 'not in the top three'],
  ['LlamaIndex', 'llamaindex', 'not in the top three'],
];

const packages = [];
for (const [project, name, result] of CANDIDATES) {
  const res = await fetch(`https://api.npmjs.org/downloads/point/${start}:${end}/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  packages.push({ project, name, downloads: (await res.json()).downloads, result });
}
packages.sort((a, b) => b.downloads - a.downloads);
mkdirSync(join(HERE, 'results'), { recursive: true });
writeFileSync(
  join(HERE, 'results', 'npm-downloads.json'),
  JSON.stringify({ start, end, packages }, null, 2) + '\n',
);
console.table(packages);
