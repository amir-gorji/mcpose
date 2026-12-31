import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '../canonical.js';
import { sha256Hex } from '../digest.js';
import { fail, type Policy, PolicyError, validatePolicy } from './schema.js';

/**
 * Reads and validates `policy.json` in the state directory.
 *
 * @throws PolicyError when it is missing or cannot be used.
 */
export function loadPolicy(stateDir: string): Policy {
  return parsePolicy(readPolicyText(stateDir));
}

/** @throws PolicyError when there is no `policy.json`, or it is not text. */
export function readPolicyText(stateDir: string): string {
  const path = join(stateDir, 'policy.json');
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw new PolicyError(
      `cannot read ${path} (${code ?? 'unknown error'}). Without a policy nothing says which tools are open.${code === 'ENOENT' ? ' To create one, run: mcpose-hold init' : ''}`,
    );
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new PolicyError(
      `${path} is not UTF-8. A name in it could be read as another name.`,
    );
  }
}

/** @throws PolicyError on the first thing that is wrong with the text. */
export function parsePolicy(text: string): Policy {
  return validatePolicy(parseDocument(text));
}

/**
 * The document as it is, before it is checked to be a policy.
 *
 * @throws PolicyError when it is not JSON, or would change by being parsed.
 */
export function parseDocument(text: string): unknown {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    // The parser's own message quotes the file, which can hold a secret.
    const at = /\bposition (\d+)/.exec((error as Error).message)?.[1];
    throw new PolicyError(
      `policy.json is not valid JSON${at === undefined ? '' : ` (at character ${at})`}. None of it would apply. Comments and trailing commas are not part of JSON.`,
    );
  }
  assertFaithful(text);
  return document;
}

/** SHA-256 over the canonical form, so key order and whitespace do not count. */
export function policyDigest(policy: Policy): string {
  return sha256Hex(canonicalJson(policy));
}

const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],]|-?\d[\d.eE+-]*/g;

/**
 * Refuses what `JSON.parse` changes without a word: of two equal keys it
 * keeps the last, and it rounds a number that has no exact form. `text` must
 * be valid JSON.
 */
function assertFaithful(text: string): void {
  /** One per open object or list. `keys` is there for an object only. */
  const open: { at: string | number; keys?: Set<string>; key: boolean }[] = [];
  const path = () => open.map(({ at }) => at);

  for (const [token] of text.matchAll(TOKEN)) {
    const inside = open.at(-1);
    if (token === '{') {
      open.push({ at: '', keys: new Set(), key: true });
    } else if (token === '[') {
      open.push({ at: 0, key: false });
    } else if (token === '}' || token === ']') {
      open.pop();
    } else if (token === ',') {
      if (inside!.keys) inside!.key = true;
      else inside!.at = (inside!.at as number) + 1;
    } else if (token.startsWith('"')) {
      if (!inside?.key) continue;
      const key = JSON.parse(token) as string;
      inside.at = key;
      inside.key = false;
      if (inside.keys!.has(key)) {
        fail(
          path(),
          'is there twice',
          'Only the last one would apply, and a reader may go by the first.',
        );
      }
      inside.keys!.add(key);
    } else if (String(Number(token)) !== token) {
      fail(
        path(),
        `is the number ${token.slice(0, 80)}, which is not in its plain, exact form`,
        `It would be read as ${Number(token)}.`,
      );
    }
  }
}
