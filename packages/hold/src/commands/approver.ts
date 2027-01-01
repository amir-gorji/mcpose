import { randomBytes } from 'node:crypto';
import { realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { newToken } from '../approval/tokens.js';
import { type Command, parseCommandLine, UsageError } from '../command.js';
import { sha256Hex } from '../digest.js';
import { syncDirectory, writeDurably } from '../directory.js';
import { isObject } from '../json.js';
import { parseDocument, parsePolicy, readPolicyText } from '../policy/load.js';
import { PolicyError } from '../policy/schema.js';
import { stateDirectory } from '../state-dir.js';

/**
 * `approver add <id> [--state <dir>]`. The token alone goes to standard output,
 * so it can go into a file without being on the screen.
 */
export const approverCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
  });
  const [verb, id] = positionals;
  if (verb !== 'add' || id === undefined || positionals.length > 2) {
    throw new UsageError(
      'the approver command has one form: approver add <id>',
    );
  }
  if (!/^[A-Za-z0-9][\w.@+-]{0,63}$/.test(id)) {
    throw new UsageError(
      'the id of an approver has up to 64 letters, digits and _ . @ + -, and starts with a letter or a digit',
    );
  }

  const stateDir = stateDirectory(values.state, env);
  const token = newToken();
  const text = withApprover(readPolicyText(stateDir), id, sha256Hex(token));
  // Whatever the file was before, it is a policy that can be used now.
  parsePolicy(text);
  replaceFile(join(stateDir, 'policy.json'), text);

  output.stderr(
    `This is the token of ${id}. It is shown once, and only its hash is in policy.json.
Give it to ${id} alone, in a file with mode 0600 that the agent cannot read.
It counts from the next: mcpose-hold policy activate, which voids pending holds.
`,
  );
  await output.stdout(`${token}\n`);
  return 0;
};

function withApprover(text: string, id: string, tokenSha256: string): string {
  const document = parseDocument(text);
  const approvers = isObject(document) ? (document['approvers'] ?? {}) : {};
  if (!isObject(document) || !isObject(approvers)) {
    throw new PolicyError('policy.json is not a policy, and was not changed');
  }
  if (Object.hasOwn(approvers, id)) {
    throw new PolicyError(
      `policy.json has the approver ${id} already, and was not changed. To replace a token, remove that entry first.`,
    );
  }
  const next = {
    ...document,
    approvers: { ...approvers, [id]: { tokenSha256 } },
  };
  return `${JSON.stringify(next, null, 2)}\n`;
}

/** Another process reads the old file or the new one, and never a part. */
function replaceFile(given: string, text: string): void {
  const path = realpathSync(given);
  const temporary = join(
    dirname(path),
    `.policy-${randomBytes(8).toString('hex')}`,
  );
  try {
    writeDurably(temporary, text, statSync(path).mode & 0o777);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncDirectory(dirname(path));
}
