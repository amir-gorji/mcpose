import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { version } from '../index.js';

const manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** Runs the real entry point in this process, as `mcpose-hold <args>`. */
async function run(...args: string[]) {
  let stdout = '';
  let stderr = '';
  vi.resetModules();
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'cli.js', ...args]);
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    stdout += String(text);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr += String(text);
    return true;
  });
  const before = process.exitCode;
  const { emitWarning } = process;
  try {
    await import('../cli.js');
    return { stdout, stderr, exitCode: process.exitCode };
  } finally {
    process.exitCode = before;
    process.emitWarning = emitWarning;
    vi.restoreAllMocks();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mcpose-hold', () => {
  it('exports the version from package.json', () => {
    expect(version).toBe(manifest.version);
  });

  it('prints the version from package.json', async () => {
    expect(await run('--version')).toEqual({
      stdout: `${manifest.version}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  it.each([[['--help']], [[]]])('prints usage for %j', async (args) => {
    const result = await run(...args);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: mcpose-hold');
    expect(result.stderr).toBe('');
  });

  it.each(['--enforce', 'aprove'])(
    'refuses the unknown argument %s',
    async (arg) => {
      const result = await run(arg);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(arg);
    },
  );
});
