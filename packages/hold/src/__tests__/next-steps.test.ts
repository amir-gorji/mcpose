import { describe, expect, it } from 'vitest';
import { ownCommand } from '../next-steps.js';

const NODE = '/opt/node';
const own = (script: string, PATH = '/usr/bin:/opt/bin') =>
  ownCommand(script, { PATH }, NODE);

describe('the command that starts this package again', () => {
  it('is npx with the same version, when npx started it', () => {
    const { config, shell } = own(
      '/home/dana/.npm/_npx/0a1b/node_modules/.bin/mcpose-hold',
    );
    expect(config).toEqual([
      'npx',
      '-y',
      expect.stringMatching(/^@mcpose\/hold@\d/),
    ]);
    expect(shell).toEqual(config);
  });

  it('is its name in a shell, when it is on the path', () => {
    const script = '/opt/bin/mcpose-hold';
    expect(own(script)).toEqual({
      // A client can have another path than the shell.
      config: [NODE, script],
      shell: ['mcpose-hold'],
    });
  });

  it.each([
    ['another place', '/work/dist/cli.js', undefined],
    ['a place that is not on the path', '/work/bin/mcpose-hold', undefined],
    [
      'a project, which is on the path only while npx or a script runs',
      '/work/node_modules/.bin/mcpose-hold',
      '/work/node_modules/.bin:/usr/bin',
    ],
  ])('is the full path in %s', (_, script, path) => {
    expect(own(script, path)).toEqual({
      config: [NODE, script],
      shell: [NODE, script],
    });
  });
});
