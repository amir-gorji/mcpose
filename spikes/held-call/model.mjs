// Runs the model trials. One command, key from the environment:
//   ANTHROPIC_API_KEY=... npm run model
// It resumes: finished trials are skipped, failed ones run again.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startFakeModel } from './fake-model.mjs';
import { FRAMEWORKS } from './frameworks.mjs';
import { HERE, isMain, readJsonl, TASK, versionOf } from './lib.mjs';

const TRIAL_TIMEOUT_MS = 5 * 60_000;

/** One trial. With `fake` it talks to a scripted model on this machine instead. */
export async function runTrial({
  framework,
  model,
  wording,
  trial,
  callsPath,
  apiKey = 'fake',
  fake,
  run = FRAMEWORKS[framework].run,
}) {
  const id = [framework, model, wording, trial, randomUUID().slice(0, 8)].join('/');
  const server = fake ? await startFakeModel(fake) : undefined;
  const started = Date.now();
  const record = {
    run: id,
    framework,
    versions: Object.fromEntries(
      FRAMEWORKS[framework].packages.map((name) => [name, versionOf(name)]),
    ),
    model,
    wording,
    trial,
    startedAt: new Date(started).toISOString(),
  };
  const signal = AbortSignal.timeout(TRIAL_TIMEOUT_MS);
  try {
    record.finalText = await run({
      stubEnv: { STUB_LOG: callsPath, RUN_ID: id, REPLY: 'pending', OK_AFTER: 2, WORDING: wording },
      model,
      apiKey,
      baseUrl: server?.baseUrl,
      prompt: TASK,
      signal,
    });
    signal.throwIfAborted();
  } catch (error) {
    record.error = String(error?.message ?? error)
      .replaceAll(apiKey, '[key]')
      .slice(0, 500);
  } finally {
    server?.close();
  }
  record.durationMs = Date.now() - started;
  return record;
}

const list = (name, fallback) => (process.env[name] ?? fallback).split(',').map((s) => s.trim());

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Set ANTHROPIC_API_KEY. See the README for the other settings.');
    process.exit(1);
  }
  const models = list('MODELS', 'claude-sonnet-5-6,claude-haiku-5-5');
  const frameworks = list('FRAMEWORKS', Object.keys(FRAMEWORKS).join(','));
  const trials = Number(process.env.TRIALS ?? 20);
  const concurrency = Number(process.env.CONCURRENCY ?? 4);
  const dir = join(HERE, 'results', 'model');
  mkdirSync(dir, { recursive: true });
  const callsPath = join(dir, 'calls.jsonl');
  const trialsPath = join(dir, 'trials.jsonl');

  const key = (t) => [t.framework, t.model, t.wording, t.trial].join('/');
  const finished = new Set(readJsonl(trialsPath).filter((t) => !t.error).map(key));
  const queue = [];
  for (let trial = 1; trial <= trials; trial++)
    for (const model of models)
      for (const wording of ['A', 'B'])
        for (const framework of frameworks) queue.push({ framework, model, wording, trial });
  const todo = queue.filter((t) => !finished.has(key(t)));
  console.log(`${todo.length} of ${queue.length} trials to run`);

  let failed = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let t = todo.shift(); t; t = todo.shift()) {
        const record = await runTrial({ ...t, callsPath, apiKey });
        appendFileSync(trialsPath, JSON.stringify(record) + '\n');
        if (record.error) failed += 1;
        console.log(`${key(t)} ${record.error ? `error: ${record.error}` : 'done'}`);
      }
    }),
  );
  console.log(failed ? `${failed} trials failed: run the same command again` : 'All trials done');
  process.exit(failed ? 1 : 0);
}

if (isMain(import.meta.url)) await main();
