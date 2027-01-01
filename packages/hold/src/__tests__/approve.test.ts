import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Client } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import type { Policy } from '../policy/schema.js';
import { terminalSafe } from '../text.js';
import { digestOf } from './ledger.helpers.js';
import { calling, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

const ME = `os:${userInfo().username}`;
const OPT_IN = { sameUser: 'allow-agent-may-approve-itself' } as const;

const asking = (more: Partial<Policy> = {}): Partial<Policy> => ({
  mode: 'enforce',
  defaults: { holdWait: '0s' },
  tools: {
    volume_list: { effect: 'read', decision: 'ask' },
    volume_delete: { effect: 'change', decision: 'ask' },
  },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
  approval: OPT_IN,
  ...more,
});

const remove = (client: Client, id = 'a') =>
  client.callTool(calling('volume_delete', { id }));
const holdIn = (result: object) => /H-[0-9A-Z-]{14}/.exec(textOf(result))![0];

/** Runs a command on the bench's ledger, with what the person types. */
const run = (bench: Bench, args: string[], input?: string | Promise<string>) =>
  bench.run([...args, '--state', bench.dir], undefined, input);

/** A wrapper with one held call. */
async function held(policy = asking()) {
  const bench = newBench(policy);
  const { client } = await bench.open();
  const holdId = holdIn(await remove(client));
  return { bench, client, holdId };
}

describe('approve', () => {
  it('shows the call, asks, and lets it be sent once', async () => {
    const { bench, client, holdId } = await held();
    const result = await run(bench, ['approve', holdId], 'y\n');
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const [summary, after] = result.stdout.split(
      'Approve exactly this call? [y/N] ',
    );
    expect(summary).toMatch(new RegExp(`^HOLD ${holdId} `));
    expect(summary).toContain('\narguments   {"id":"a"}\n');
    expect(after).toBe(
      `approved by ${ME} over same-user. It is sent when the client next asks, once.\n`,
    );
    expect(bench.effects()).toEqual([]);

    await remove(client);
    expect(bench.effects()).toHaveLength(1);
    expect(textOf(await remove(client))).toContain('is held');
    expect(bench.effects()).toHaveLength(1);
    expect(bench.records('approval')).toEqual([
      expect.objectContaining({
        holdId,
        decision: 'approve',
        approver: ME,
        channel: 'same-user',
      }),
    ]);
    await bench.verify();
  });

  it.each([
    ['n', 'n\n'],
    ['nothing', '\n'],
    ['something else', 'yep\n'],
    ['no input at all', undefined],
  ])('takes %s for a no', async (_, input) => {
    const { bench, holdId } = await held();
    const { code, stderr } = await run(bench, ['approve', holdId], input);
    expect(code).toBe(1);
    expect(stderr).toContain('not approved');
    expect(bench.records('approval')).toEqual([]);
    // It is still there to be answered, in lower case too.
    const args = ['approve', holdId.toLowerCase(), '--yes'];
    expect((await run(bench, args)).code).toBe(0);
  });

  it.each([
    ['with --yes', ['--yes']],
    ['before it asks', []],
  ])('refuses a changing tool without the opt-in, %s', async (_, more) => {
    const { bench, client, holdId } = await held(asking({ approval: {} }));
    const { code, stdout, stderr } = await run(
      bench,
      ['approve', holdId, ...more],
      'y\n',
    );
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' });
    expect(stderr).toContain('can include the agent');
    expect(stderr).toContain('approval endpoint');
    expect(stderr).toContain('"allow-agent-may-approve-itself"');
    expect(bench.records('approval')).toEqual([]);
    await remove(client);
    expect(bench.effects()).toEqual([]);
  });

  it('may answer for a read without the opt-in', async () => {
    const bench = newBench(asking({ approval: {} }));
    const { client } = await bench.open();
    const holdId = holdIn(await client.callTool(calling('volume_list', {})));
    expect((await run(bench, ['approve', holdId, '--yes'])).code).toBe(0);
  });

  it('refuses a hold that is used, declined, voided or not there', async () => {
    const { bench, client, holdId } = await held();
    await run(bench, ['approve', holdId, '--yes']);
    const refused = async (id: string, why: string) => {
      const before = bench.records('approval').length;
      const result = await run(bench, ['approve', id, '--yes']);
      expect(result).toEqual({
        code: 1,
        stdout: '',
        stderr: `mcpose-hold: ${id}: ${why}\n`,
      });
      expect(bench.records('approval')).toHaveLength(before);
    };
    await refused(holdId, 'this hold is approved already');
    await remove(client);
    await refused(holdId, 'this hold is consumed already');
    const declined = holdIn(await remove(client));
    await run(bench, ['deny', declined]);
    await refused(declined, 'this hold is declined already');
    const voided = holdIn(await remove(client));
    bench.activate(asking({ note: 'new' }));
    await refused(voided, 'this hold is voided already');
    await refused('H-0000-0000-0000', 'there is no such hold');
  });

  it('refuses a hold that expired, also while the person reads', async () => {
    const defaults = { holdWait: '0s', approvalTtl: '3s' };
    const { bench, client, holdId } = await held(asking({ defaults }));
    const late = new Promise<string>((resolve) =>
      setTimeout(() => resolve('y\n'), 3_500),
    );
    const reading = await run(bench, ['approve', holdId], late);
    expect(reading.stdout).toContain(`HOLD ${holdId}`);
    expect(reading.code).toBe(1);
    expect(reading.stderr).toContain('expired already');
    const next = holdIn(await remove(client));
    await new Promise((resolve) => setTimeout(resolve, 3_100));
    const { code, stdout } = await run(bench, ['approve', next, '--yes']);
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' });
    expect(bench.records('approval')).toEqual([]);
  });

  it.each([
    [
      'a changed summary',
      "UPDATE payloads SET body = replace(body, 'volume_delete', 'volume_listed') WHERE part = 'summary'",
    ],
    ['no summary', "DELETE FROM payloads WHERE part = 'summary'"],
    [
      'a summary that is not text',
      "UPDATE payloads SET body = '{' WHERE part = 'summary'",
    ],
    ['a summary without its key', 'DELETE FROM action_keys'],
    [
      'the summary of another call',
      `UPDATE holds SET authorization_digest = '${digestOf('x')}'`,
    ],
  ])('does not show %s', async (_, sql) => {
    const { bench, holdId } = await held();
    const db = new DatabaseSync(join(bench.dir, 'ledger.db'));
    expect(db.prepare(sql).run().changes).toBe(1);
    db.close();
    const { code, stdout, stderr } = await run(bench, [
      ...['approve', holdId, '--yes'],
    ]);
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' });
    expect(stderr).toContain('not the one that was recorded');
    expect(bench.records('approval')).toEqual([]);
  });

  it('cannot be misled by escape sequences in the arguments', async () => {
    const bench = newBench(asking());
    const { client } = await bench.open();
    const evil = '\x1b[2J\x1b[1;1H\x9b2K\r\nflags       none\u{202e}\x07';
    const holdId = holdIn(await remove(client, evil));
    const { stdout } = await run(bench, ['approve', holdId], 'n\n');
    expect(stdout).toMatch(/^[\n\x20-\x7e]+$/);
    expect(stdout).toContain('\\u001b[2J');
    expect(stdout.match(/^flags/gm)).toHaveLength(1);
    // What a person gives is repeated, and not as it is either.
    const { stderr } = await run(bench, ['approve', evil]);
    expect(stderr).toMatch(/^[\n\x20-\x7e]+$/);
  });
});

describe('deny', () => {
  it('ends the hold, and the client is told', async () => {
    const bench = newBench(
      asking({ approval: {}, defaults: { holdWait: '20s' } }),
    );
    const { client } = await bench.open();
    const reply = remove(client);
    let listed = '';
    await expect
      .poll(async () => (listed = (await run(bench, ['holds'])).stdout), {
        timeout: 10_000,
      })
      .toMatch(/ local\/ops-agent .* pending \(client waiting\)\n$/);
    const holdId = /H-\S+/.exec(listed)![0];
    expect(await run(bench, ['deny', holdId])).toEqual({
      code: 0,
      stdout: `denied by ${ME} over same-user. It is not sent.\n`,
      stderr: '',
    });
    expect(textOf(await reply)).toContain('was declined by an approver');
    expect(bench.effects()).toEqual([]);
    const again = await run(bench, ['deny', holdId]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('declined already');
    expect(bench.records('approval')).toHaveLength(1);
  });

  it('ends every pending hold of one identity, or of all, at once', async () => {
    const bench = newBench(asking());
    const { client } = await bench.open();
    const ids: string[] = [];
    for (const id of ['a', 'b', 'c']) {
      ids.push(holdIn(await remove(client, id)));
    }
    const nobody = await run(bench, ['deny', '--all', '--identity', 'other']);
    expect(nobody).toMatchObject({ code: 0, stdout: 'no hold was pending\n' });
    const { code, stdout } = await run(bench, [
      ...['deny', '--all', '--identity', 'ops-agent'],
    ]);
    expect(code).toBe(0);
    for (const id of ids) expect(stdout).toContain(id);
    expect(bench.records('approval')).toHaveLength(3);
    // One commit has one seal.
    const sealed = bench.withLedger((ledger) =>
      [...ledger.read()].filter(
        ({ body, seal }) => body['kind'] === 'approval' && seal !== undefined,
      ),
    );
    expect(sealed).toHaveLength(1);
    await remove(client, 'd');
    expect((await run(bench, ['deny', '--all'])).stdout).toMatch(
      new RegExp(`^H-\\S+ denied by ${ME} over same-user\\n$`),
    );
    expect((await run(bench, ['holds'])).stdout).toBe('no open holds\n');
    await bench.verify();
  });
});

it('holds lists what is open, and no argument', async () => {
  const { bench, client, holdId } = await held();
  const second = holdIn(await remove(client, 'b'));
  await run(bench, ['approve', second, '--yes']);
  const { stdout } = await run(bench, ['holds']);
  const rows = stdout.split('\n').map((line) => line.split(/ {2,}/));
  const time = expect.stringMatching(/^[\d-]{10}T[\d:]{8}Z$/) as string;
  const call = ['volume_delete', 'local/ops-agent', time, time];
  expect(rows).toEqual([
    ['HOLD', 'TOOL', 'IDENTITY', 'OPENED', 'EXPIRES', 'STATE'],
    [holdId, ...call, 'pending'],
    [second, ...call, 'approved, not used yet'],
    [''],
  ]);
});

it.each([
  [['approve']],
  [['approve', 'H-1', 'H-2']],
  [['deny']],
  [['deny', 'H-1', '--all']],
  [['deny', 'H-1', '--identity', 'x']],
  [['holds', 'H-1']],
])('refuses the command line %j', async (args) => {
  const { code, stdout } = await run(newBench(), args);
  expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
});

it('makes text from elsewhere safe for a terminal', () => {
  const safe = terminalSafe('Søren \x1b[31m\u{202e}\r\x9b\n"done"');
  expect(safe.split('\\')).toEqual([
    'Søren ',
    'u001b[31m',
    'u202e',
    'u000d',
    'u009b\n"done"',
  ]);
});
