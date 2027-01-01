import { expect, it } from 'vitest';
import type { Policy } from '../policy/schema.js';
import { digestOf } from './ledger.helpers.js';
import { calling, COUNTING, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const policy: Partial<Policy> = {
  mode: 'enforce',
  defaults: { holdWait: '1s', upstreamTimeout: '2s', repeatWindow: '99d' },
  tools: {
    volume_list: { effect: 'read', decision: 'allow' },
    volume_delete: { effect: 'change', decision: 'allow' },
    volume_restore: { effect: 'change', decision: 'allow', recovery: true },
  },
  approval: { pendingPerIdentity: 50 },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
};

it('has one effect when an answer is lost and the client tries again', async () => {
  const bench = newBench(policy);
  const { client } = await bench.open();
  const use = async (tool: string, id: string) =>
    textOf(await client.callTool(calling(tool, { id })));
  bench.setFaults({ volume_delete: 'act-then-hang' });
  expect(await use('volume_delete', 'a')).toContain(
    'outcome of this call is unknown',
  );
  bench.setFaults({});
  expect(await use('volume_delete', 'a')).toContain('is held for approval');
  expect(await use('volume_delete', 'b')).toContain('is held for approval');
  expect(bench.effects()).toHaveLength(1);

  // What helps to find out and to undo is not held up.
  expect(await use('volume_list', 'a')).toBe('vol-1\nvol-2');
  expect(await use('volume_restore', 'a')).toBe('volume_restore done');
  expect(await use('volume_restore', 'a')).toBe('volume_restore done');

  bench.resolveAll();
  expect(await use('volume_delete', 'b')).toBe('volume_delete done');
  expect(await use('volume_delete', 'a')).toContain('is held for approval');
  await bench.verify();
});

it('sends a repeat only with an approval while everything happens at once', async () => {
  const bench = newBench(policy);
  bench.setClock(0);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(Math.random() * list.length)]!;
  const day = 86_400_000;
  const ids = Array.from({ length: 12 }, (_, i) => `v${i}`);
  let over = false;

  const drive = async (): Promise<void> => {
    while (!over) {
      const fault = pick([
        'wrong-clock',
        'wrong-clock',
        'die-before-send',
        'die-after-answer',
        'pause-after-commit',
      ] as const);
      const wrapper = bench.start(COUNTING, fault);
      const { child, exited } = wrapper;
      const doom = setTimeout(
        () => child.kill('SIGKILL'),
        1_000 + Math.random() * 3_000,
      );
      const waking = setInterval(() => child.kill('SIGCONT'), 700);
      let gone = false;
      void exited.then(() => (gone = true));
      const use = async () => {
        const client = await bench.connect(wrapper);
        const loop = async () => {
          while (!gone && !over) {
            const reply = await client.callTool(
              calling('volume_delete', { id: pick(ids) }),
            );
            if (reply.isError) await pause(20);
          }
        };
        await Promise.all([loop(), loop(), loop()]);
      };
      await Promise.race([use().catch(() => {}), exited]);
      clearTimeout(doom);
      clearInterval(waking);
      child.kill('SIGKILL');
      await exited;
    }
  };
  const drivers = [1, 2, 3].map(drive);

  /** The deletes that the server did. */
  const deletes = () =>
    bench.effects().filter(({ tool }) => tool === 'volume_delete');
  const asked = () => bench.records('hold').map(({ ruleId }) => ruleId);
  const isBusy = () =>
    deletes().length > ids.length && asked().includes('builtin.repeat');
  // At least 10 seconds, and on a slow machine until there were repeats.
  const start = performance.now();
  for (let i = 0; ; i++) {
    const ms = performance.now() - start;
    if (ms > 150_000 || (ms > 10_000 && i % 10 === 0 && isBusy())) break;
    bench.setClock(pick([0, 0, -30, -1, 1, 40]) * day);
    bench.setFaults(
      pick([
        {},
        {},
        { volume_delete: 'act-then-error' },
        { volume_delete: 'act-then-drop' },
        { volume_delete: 'act-then-hang' },
        { volume_delete: 'reject-before-act' },
      ] as const),
    );
    for (const holdId of bench.pendingHolds()) {
      bench.answer(holdId, pick(['approve', 'approve', 'deny'] as const));
    }
    if (i % 5 === 4) bench.resolveAll();
    if (i % 9 === 8) {
      // A policy without repeats, which forgets what it does not need.
      const defaults = { ...policy.defaults, repeatWindow: 0 } as const;
      const tools = { volume_restore: policy.tools!['volume_restore']! };
      bench.activate({ ...policy, defaults, tools });
      const { client, child } = await bench.open();
      await client.callTool(calling('volume_restore', { id: String(i) }));
      child.kill('SIGKILL');
      // With no unknown outcome left, only the repeat rule asks.
      bench.setFaults({});
      bench.resolveAll();
      bench.activate({ ...policy, note: String(i) });
    }
    await pause(150);
  }
  over = true;
  await Promise.all(drivers);

  // The records say which calls were approved, and the server what it did.
  const approved = new Map<string, number>();
  const idOf = (actionId: unknown) =>
    bench.withLedger((ledger) => {
      const { body } = ledger.get(
        "SELECT body FROM payloads WHERE part = 'arguments' AND action_id = ?",
        actionId as string,
      )!;
      return (JSON.parse(body as string) as { id: string }).id;
    });
  const intents = bench
    .records('intent')
    .filter(({ tool }) => tool === 'volume_delete');
  for (const { holdId, actionId } of intents) {
    if (holdId === undefined) continue;
    const id = idOf(actionId);
    approved.set(id, (approved.get(id) ?? 0) + 1);
  }
  // Without an approval, every earlier call like it must have had no effect.
  const ended = new Map(
    bench
      .records('outcome')
      .map(({ actionId, outcome }) => [actionId, outcome]),
  );
  const seen = new Set<string>();
  for (const { holdId, actionId } of intents) {
    const id = idOf(actionId);
    if (holdId === undefined) expect(seen).not.toContain(id);
    const outcome = ended.get(actionId);
    if (outcome !== 'failed' && outcome !== 'not-sent') seen.add(id);
  }

  const effects = deletes();
  for (const id of ids) {
    const ran = effects.filter((e) => e.arguments === JSON.stringify({ id }));
    expect(ran.length).toBeLessThanOrEqual(1 + (approved.get(id) ?? 0));
  }
  expect(effects.length).toBeLessThanOrEqual(intents.length);
  expect(isBusy()).toBe(true);
  expect(asked()).toContain('builtin.unknown-open');
  await bench.verify();
}, 240_000);
