import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

/**
 * A module specifier of `mcpose` or `@mcpose/audit`, subpaths included, in any
 * import form. Comments name the packages in backticks, which do not match.
 */
const FORBIDDEN = /(['"])(?:mcpose|@mcpose\/audit)(?:\/[^'"]*)?\1/;

it('no source file imports mcpose or @mcpose/audit', () => {
  const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts'))
    .filter((path) => !path.startsWith('__tests__'));
  expect(sources).toContain('canonical.ts');

  expect(
    sources.filter((path) =>
      FORBIDDEN.test(readFileSync(join(SRC, path), 'utf8')),
    ),
  ).toEqual([]);
});

it.each([
  "import { x } from 'mcpose';",
  "import 'mcpose/testing';",
  'export * from "@mcpose/audit";',
  "await import('@mcpose/audit');",
])('the scan recognizes %s', (line) => {
  expect(line).toMatch(FORBIDDEN);
});
