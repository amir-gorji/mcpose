import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { hmacHex, LABEL_KEYID, subkeyLabel } from './digest.js';

const SECRET_BYTES = 32;
const SECRET_VARIABLE = 'MCPOSE_HOLD_SECRET_FILE';
const SIGNING_KEY_VARIABLE = 'MCPOSE_HOLD_SIGNING_KEY_FILE';

/**
 * A key file is missing, unsafe or malformed. The message never holds key
 * material, and no underlying error is attached as a cause.
 */
export class KeyError extends Error {
  override name = 'KeyError';
}

/** The loaded keys. The secret and the private key stay in the closure. */
export interface Keys {
  /** The public half of the signing key. */
  readonly publicKey: KeyObject;
  /** The 32-byte subkey for one use. It is secret, like its source. */
  subkey(name: string): Buffer;
  /** Names the secret in public. Not a plain hash of it. */
  keyId(): string;
  publicKeyFingerprint(): string;
  /** An Ed25519 signature over the UTF-8 bytes of `payload`, in base64. */
  seal(payload: string): string;
}

/**
 * Creates `keys/` in the state directory: the secret and, independently of
 * it, the signing key pair. Never overwrites or completes an existing `keys`.
 *
 * The files are written to a temporary directory that is then renamed, so
 * other processes see all of them or none, and one of several concurrent
 * calls wins. A crash can leave a `.keys-*` directory behind; its keys were
 * never used, and it can be deleted.
 */
export function createKeys(stateDir: string): void {
  const target = join(stateDir, 'keys');
  let temporary: string | undefined;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    temporary = mkdtempSync(join(stateDir, '.keys-'));
    // Modes are set explicitly, because the umask applies on creation.
    chmodSync(temporary, 0o700);

    const pair = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    writeDurably(
      join(temporary, 'secret.key'),
      randomBytes(SECRET_BYTES),
      0o600,
    );
    writeDurably(join(temporary, 'signing.pem'), pair.privateKey, 0o600);
    writeDurably(join(temporary, 'signing.pub'), pair.publicKey, 0o644);
    syncDirectory(temporary);

    // Fails on a file, a symbolic link, or a directory that is not empty.
    renameSync(temporary, target);
    temporary = undefined;
    syncDirectory(stateDir);
  } catch (error) {
    if (temporary === undefined || !exists(target)) {
      throw new KeyError(
        `cannot create keys in ${stateDir} (${errorCode(error)})`,
      );
    }
    throw new KeyError(
      `${target} already exists, and keys are never overwritten or completed. A ledger can only be continued with the keys it was started with. If no ledger uses this directory, move it away and try again.`,
    );
  } finally {
    if (temporary !== undefined) {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
}

/**
 * Loads the keys from the state directory, or from the paths that
 * `MCPOSE_HOLD_SECRET_FILE` and `MCPOSE_HOLD_SIGNING_KEY_FILE` name in `env`.
 *
 * @throws KeyError when a file is missing or malformed, or when group or
 * others have any access to a private one (not checked on Windows).
 */
export function loadKeys(options: {
  stateDir: string;
  env: NodeJS.ProcessEnv;
}): Keys {
  const { stateDir, env } = options;
  const secretSource = privateSource(
    stateDir,
    'secret.key',
    env,
    SECRET_VARIABLE,
  );
  const signingSource = privateSource(
    stateDir,
    'signing.pem',
    env,
    SIGNING_KEY_VARIABLE,
  );

  const secret = readSecret(secretSource);
  const privateKey = parsePrivateKey(signingSource);
  const publicKey = createPublicKey(privateKey);

  // The file that verifiers are given. A signing key from elsewhere brings its
  // own public key, so the one in the state directory says nothing about it.
  if (env[SIGNING_KEY_VARIABLE] === undefined) {
    const path = join(stateDir, 'keys', 'signing.pub');
    if (!parsePublicKey({ path, name: path }).equals(publicKey)) {
      throw new KeyError(`${path} does not belong to ${signingSource.path}`);
    }
  }

  return {
    publicKey,
    subkey: (name) => subkeyOf(secret, name),
    keyId: () => keyIdOf(secret),
    publicKeyFingerprint: () => publicKeyFingerprint(publicKey),
    seal: (payload) =>
      sign(null, Buffer.from(payload), privateKey).toString('base64'),
  };
}

/** Loads only a public key, for a verifier that has no secret. */
export function loadPublicKey(path: string): KeyObject {
  return parsePublicKey({ path, name: 'the public key file' });
}

/** Loads only the secret, for a verifier that checks the keyed chain as well. */
export function loadSecret(path: string): Uint8Array {
  return readSecret({ path, name: 'the secret file' });
}

/** The 32-byte subkey of the secret for one use. */
export function subkeyOf(secret: Uint8Array, name: string): Buffer {
  return createHmac('sha256', secret).update(subkeyLabel(name)).digest();
}

/** Names a secret in public. Not a plain hash of it. */
export function keyIdOf(secret: Uint8Array): string {
  return hmacHex(secret, LABEL_KEYID);
}

/** SHA-256 of the SPKI DER form of a public key, in lowercase hex. */
export function publicKeyFingerprint(publicKey: KeyObject): string {
  return createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
}

/**
 * Checks a signature that `seal` returned. Only the exact base64 text that
 * `seal` writes is accepted: Node's decoder ignores unused bits and unknown
 * characters, so a changed text could otherwise still verify.
 */
export function verifySeal(
  payload: string,
  signature: string,
  publicKey: KeyObject,
): boolean {
  const bytes = Buffer.from(signature, 'base64');
  return (
    bytes.toString('base64') === signature &&
    publicKey.asymmetricKeyType === 'ed25519' &&
    verify(null, Buffer.from(payload), publicKey, bytes)
  );
}

interface Source {
  path: string;
  /**
   * What to call the file until it has been opened. A path that came from
   * outside may be a key pasted in the wrong place, so it is not repeated
   * before it has proved to be a path.
   */
  name: string;
}

function privateSource(
  stateDir: string,
  file: string,
  env: NodeJS.ProcessEnv,
  variable: string,
): Source {
  const path = env[variable];
  if (path === undefined) {
    const own = join(stateDir, 'keys', file);
    return { path: own, name: own };
  }
  if (path === '') {
    throw new KeyError(`${variable} is set but empty: name a file or unset it`);
  }
  return { path, name: `the file that ${variable} names` };
}

/** Checks and reads through one descriptor, so the file cannot be swapped. */
function readKeyFile({ path, name }: Source, isPrivate: boolean): Buffer {
  let fd: number;
  try {
    // Without O_NONBLOCK, opening a named pipe waits for a writer.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new KeyError(`cannot open ${name} (${errorCode(error)})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new KeyError(`${path} is not a regular file`);
    if (
      isPrivate &&
      process.platform !== 'win32' &&
      (stat.mode & 0o077) !== 0
    ) {
      const mode = (stat.mode & 0o777).toString(8).padStart(4, '0');
      throw new KeyError(
        `${path} has mode ${mode}, which gives group or others access to a private key file. Run: chmod 600 '${path}'`,
      );
    }
    return readFileSync(fd);
  } catch (error) {
    if (error instanceof KeyError) throw error;
    throw new KeyError(`cannot read ${path} (${errorCode(error)})`);
  } finally {
    closeSync(fd);
  }
}

function readSecret(source: Source): Buffer {
  const secret = readKeyFile(source, true);
  if (secret.length < SECRET_BYTES) {
    throw new KeyError(
      `the secret in ${source.path} has ${secret.length} bytes, and it needs at least ${SECRET_BYTES}`,
    );
  }
  // A public key given here by mistake would make every keyed value forgeable.
  if (secret.includes('-----BEGIN ')) {
    throw new KeyError(
      `${source.path} holds a PEM file, and the secret must be random bytes`,
    );
  }
  return secret;
}

function parsePrivateKey(source: Source): KeyObject {
  const pem = readKeyFile(source, true);
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    // Reported below, without the parser's own words.
  }
  if (key?.asymmetricKeyType !== 'ed25519') {
    throw new KeyError(
      `${source.path} is not an unencrypted Ed25519 private key in PKCS8 PEM form`,
    );
  }
  return key;
}

function parsePublicKey(source: Source): KeyObject {
  const pem = readKeyFile(source, false).toString('latin1');
  // createPublicKey would accept a private key and derive the public one.
  if (pem.includes('PRIVATE KEY-----')) {
    throw new KeyError(
      `${source.path} holds a private key. A verifier needs only signing.pub, and the private key must stay with the wrapper.`,
    );
  }
  let key: KeyObject | undefined;
  try {
    key = createPublicKey(pem);
  } catch {
    // Reported below, without the parser's own words.
  }
  if (key?.asymmetricKeyType !== 'ed25519') {
    throw new KeyError(
      `${source.path} is not an Ed25519 public key in SPKI PEM form`,
    );
  }
  return key;
}

function writeDurably(
  path: string,
  content: string | Uint8Array,
  mode: number,
): void {
  const fd = openSync(path, 'wx', mode);
  try {
    fchmodSync(fd, mode);
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Makes the names in a directory durable. Windows cannot open one. */
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Whether the name is taken, by a dangling symbolic link too. */
function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Only the code: the message of a file system error repeats the path. */
function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown error';
}
