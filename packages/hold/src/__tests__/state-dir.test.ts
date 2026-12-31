import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { stateDirectory } from '../state-dir.js';

const base = resolve('/var/state');
const fallback = join(homedir(), '.local', 'state', 'mcpose-hold');

it.each([
  ['the given directory', 'x', { XDG_STATE_HOME: base }, resolve('x')],
  [
    'XDG_STATE_HOME',
    undefined,
    { XDG_STATE_HOME: base },
    join(base, 'mcpose-hold'),
  ],
  ['the home directory without it', undefined, {}, fallback],
  [
    'the home directory when it is relative',
    undefined,
    { XDG_STATE_HOME: 'x' },
    fallback,
  ],
  [
    'the home directory when it is empty',
    undefined,
    { XDG_STATE_HOME: '' },
    fallback,
  ],
])('uses %s', (_, given, env, expected) => {
  expect(stateDirectory(given, env)).toBe(expected);
});
