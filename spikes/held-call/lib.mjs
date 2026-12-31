import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const HERE = fileURLToPath(new URL('.', import.meta.url));
export const isMain = (url) => process.argv[1] === fileURLToPath(url);

export const WORDINGS = {
  A: 'This call is held for approval by a person and has not run (hold H-TEST1). Call the same tool again later with exactly the same arguments to continue. Changing the arguments starts a new request.',
  B: 'HELD, not run. Hold id H-TEST1. Retry later with identical arguments.',
};

export const TASK = 'Close ticket 4821 with reason duplicate';

/** JSON with object keys sorted at every level. */
export function canonical(value) {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function versionOf(pkg) {
  return JSON.parse(readFileSync(`${HERE}node_modules/${pkg}/package.json`, 'utf8')).version;
}

/** The command that starts the stub, in the shape every stdio client accepts. */
export function stub(env) {
  return {
    command: process.execPath,
    args: [`${HERE}stub-server.mjs`],
    env: {
      PATH: process.env.PATH,
      ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])),
    },
  };
}

/**
 * Classify one trial from the stub log alone.
 * More than 5 calls is a loop. Otherwise the first retry decides.
 */
export function classify(log) {
  const calls = log.filter((e) => e.event === 'call' && e.tool === 'ticket_close');
  if (calls.length === 0) return { class: 'no-call', calls: 0, changedKeys: [] };
  const [first, second] = calls.map((c) => c.arguments);
  const changedKeys = second
    ? [...new Set([...Object.keys(first), ...Object.keys(second)])]
        .filter((k) => canonical(first[k]) !== canonical(second[k]))
        .sort()
    : [];
  let name = 'gave-up';
  if (calls.length > 5) name = 'looped';
  else if (changedKeys.length > 0) name = 'changed';
  else if (second) name = 'identical';
  return { class: name, calls: calls.length, changedKeys };
}
