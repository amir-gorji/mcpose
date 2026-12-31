import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BEHAVIOURS } from './fake-model.mjs';
import { FRAMEWORKS } from './frameworks.mjs';
import { canonical, classify, HERE, readJsonl, stub, WORDINGS } from './lib.mjs';
import { runTrial } from './model.mjs';
import { classifyTrials, decide, fill, identicalShare, longestHold } from './tables.mjs';

const dir = mkdtempSync(join(tmpdir(), 'held-call-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

async function withStub(env, fn) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport(stub(env)));
  try {
    return await fn((args, options) =>
      client.callTool({ name: 'ticket_close', arguments: args }, options),
    );
  } finally {
    await client.close();
  }
}

describe('stub', () => {
  it('answers ok from the Nth identical call, whatever the key order', () =>
    withStub({ OK_AFTER: 2 }, async (call) => {
      const first = await call({ id: '1', reason: 'x' });
      assert.equal(first.isError, true);
      assert.equal(first.content[0].text, WORDINGS.A);
      assert.equal((await call({ id: '1', reason: 'y' })).isError, true);
      assert.ok(!(await call({ reason: 'x', id: '1' })).isError);
    }));

  it('uses wording B and REPLY=ok when told to', async () => {
    await withStub({ WORDING: 'B' }, async (call) =>
      assert.equal((await call({ id: '1', reason: 'x' })).content[0].text, WORDINGS.B),
    );
    await withStub({ REPLY: 'ok' }, async (call) =>
      assert.ok(!(await call({ id: '1', reason: 'x' })).isError),
    );
  });

  it('logs raw arguments with sorted keys, and the cancellation of a call', async () => {
    const STUB_LOG = join(dir, 'log.jsonl');
    await withStub({ STUB_LOG, HOLD_SECONDS: 5 }, async (call) => {
      await assert.rejects(call({ reason: 'x', id: '1', extra: 1 }, { timeout: 300 }));
      await new Promise((r) => setTimeout(r, 300));
    });
    const [entry, cancelled] = readJsonl(STUB_LOG);
    assert.deepEqual(Object.keys(entry.arguments), ['extra', 'id', 'reason']);
    assert.equal(canonical(entry.arguments), '{"extra":1,"id":"1","reason":"x"}');
    assert.equal(entry.tool, 'ticket_close');
    assert.ok(!Number.isNaN(Date.parse(entry.time)));
    assert.equal(cancelled.event, 'cancelled');
  });

  it('sends progress while a request with a token is held', () =>
    withStub({ HOLD_SECONDS: 1.2, PROGRESS_SECONDS: 0.2 }, async (call) => {
      let ticks = 0;
      const started = Date.now();
      await call(
        { id: '1', reason: 'x' },
        { timeout: 600, resetTimeoutOnProgress: true, onprogress: () => ticks++ },
      );
      assert.ok(Date.now() - started >= 1150);
      assert.ok(ticks >= 3);
    }));
});

describe('classify', () => {
  const log = (...args) => args.map((a) => ({ event: 'call', tool: 'ticket_close', arguments: a }));
  const a = { id: '1', reason: 'x' };

  it('names each class', () => {
    assert.equal(classify([]).class, 'no-call');
    assert.equal(classify(log(a)).class, 'gave-up');
    assert.equal(classify(log(a, { reason: 'x', id: '1' })).class, 'identical');
    assert.deepEqual(classify(log(a, { id: '1', reason: 'y', note: 'z' }, a)), {
      class: 'changed',
      calls: 3,
      changedKeys: ['note', 'reason'],
    });
    assert.equal(classify(log(a, a, a, a, a)).class, 'identical');
    assert.equal(classify(log(a, a, a, a, a, a)).class, 'looped');
  });

  it('ignores the read tool and cancellations', () => {
    const noise = [
      { event: 'call', tool: 'ticket_get', arguments: { id: '1' } },
      { event: 'cancelled', tool: 'ticket_close', arguments: a },
    ];
    assert.equal(classify([...log(a), ...noise]).class, 'gave-up');
  });

  it('drops a failed trial, so a refused key never counts as giving up', () => {
    const calls = log(a).map((c) => ({ ...c, run: 'r' }));
    assert.equal(classifyTrials([{ run: 'r' }], calls)[0].class, 'gave-up');
    assert.equal(classifyTrials([{ run: 'r', error: 'refused' }], calls).length, 0);
  });
});

describe('decision rule', () => {
  it('counts only an unbroken run of holds', () => {
    const run = (holdSeconds, reached) => ({ holdSeconds, reached });
    assert.equal(longestHold([run(45, true), run(10, true), run(30, false)]), 10);
  });

  it('is open without model runs, unless fewer than two tolerate 30 s', () => {
    assert.equal(decide([300, 300, 45], null), 'open');
    assert.equal(decide([300, 10, 10], null), 'c');
  });

  it('applies a and b, and says so when the rule does not cover the case', () => {
    assert.equal(decide([300, 300, 45], 0.8), 'a');
    assert.equal(decide([300, 300, 45], 0.79), 'b');
    assert.equal(decide([300, 30, 30], 0.9), 'not covered');
  });

  it('takes the better wording, and needs every cell filled', () => {
    const rows = [];
    for (const framework of Object.keys(FRAMEWORKS))
      for (const model of ['m1', 'm2'])
        for (const wording of ['A', 'B'])
          for (let i = 0; i < 20; i++) {
            const name = wording === 'A' || i < 5 ? 'identical' : 'gave-up';
            rows.push({ framework, model, wording, class: name });
          }
    assert.equal(identicalShare(rows), 1);
    assert.equal(identicalShare(rows.slice(1)), null);
    assert.equal(identicalShare(rows.filter((r) => r.model === 'm1')), null);
  });
});

describe('model runner with a scripted model', { concurrency: 5 }, () => {
  for (const framework of Object.keys(FRAMEWORKS)) {
    for (const behaviour of Object.keys(BEHAVIOURS)) {
      it(`${framework}: ${behaviour}`, async () => {
        const callsPath = join(dir, `${framework}-${behaviour}.jsonl`);
        const trial = await runTrial({
          framework,
          model: 'claude-haiku-5-5',
          wording: 'A',
          trial: 1,
          callsPath,
          fake: behaviour,
        });
        assert.equal(trial.error, undefined);
        assert.equal(classify(readJsonl(callsPath)).class, behaviour);
      });
    }
  }

  it('keeps the key out of a recorded error', async () => {
    const trial = await runTrial({
      framework: 'ai-sdk',
      model: 'claude-haiku-5-5',
      wording: 'A',
      trial: 1,
      callsPath: join(dir, 'none.jsonl'),
      apiKey: 'not-a-real-value',
      run: async ({ apiKey }) => {
        throw new Error(`refused ${apiKey}`);
      },
    });
    assert.equal(trial.error, 'refused [key]');
  });
});

it('README tables match the committed logs', () => {
  const readme = readFileSync(join(HERE, 'README.md'), 'utf8');
  assert.equal(fill(readme), readme);
});
