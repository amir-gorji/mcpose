import { spawn, spawnSync } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  verify,
} from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createKeys,
  KeyError,
  loadKeys,
  loadPublicKey,
  publicKeyFingerprint,
  verifySeal,
} from '../keys.js';

/** File modes and symbolic links are out of scope on Windows in 0.x. */
const posix = it.skipIf(process.platform === 'win32');

let root: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mcpose-hold-keys-'));
  stateDir = join(root, 'state');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const keyFile = (name: string) => join(stateDir, 'keys', name);
const mode = (path: string) => statSync(path).mode & 0o777;
const load = (env: NodeJS.ProcessEnv = {}) => loadKeys({ stateDir, env });

/** Every file under the state directory with its content. */
function snapshot(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(stateDir, { recursive: true, encoding: 'utf8' })
      .filter((path) => statSync(join(stateDir, path)).isFile())
      .sort()
      .map((path) => [path, readFileSync(join(stateDir, path), 'hex')]),
  );
}

function writePrivate(name: string, content: string | Uint8Array): string {
  const path = join(root, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

function thrownBy(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the action to throw');
}

describe('createKeys', () => {
  posix.each([0o000, 0o022, 0o077, 0o177])(
    'sets the modes whatever the umask is (%i)',
    { tags: ['processes'] },
    (umask) => {
      mkdirSync(stateDir);
      const before = process.umask(umask);
      try {
        createKeys(stateDir);
      } finally {
        process.umask(before);
      }
      expect(mode(join(stateDir, 'keys'))).toBe(0o700);
      expect(mode(keyFile('secret.key'))).toBe(0o600);
      expect(mode(keyFile('signing.pem'))).toBe(0o600);
      expect(mode(keyFile('signing.pub'))).toBe(0o644);
    },
  );

  posix('creates a missing state directory for its owner only', () => {
    createKeys(stateDir);
    expect(mode(stateDir)).toBe(0o700);
  });

  it('writes a 32-byte secret, the key pair, and nothing else', () => {
    createKeys(stateDir);
    expect(Object.keys(snapshot())).toEqual(
      ['secret.key', 'signing.pem', 'signing.pub'].map((name) =>
        join('keys', name),
      ),
    );
    expect(readFileSync(keyFile('secret.key'))).toHaveLength(32);
    expect(readFileSync(keyFile('signing.pem'), 'utf8')).toMatch(
      /^-----BEGIN PRIVATE KEY-----\n/,
    );
    expect(readFileSync(keyFile('signing.pub'), 'utf8')).toMatch(
      /^-----BEGIN PUBLIC KEY-----\n/,
    );
  });

  it('makes different keys each time', () => {
    createKeys(stateDir);
    const first = load();
    rmSync(join(stateDir, 'keys'), { recursive: true });
    createKeys(stateDir);
    expect(load().keyId()).not.toBe(first.keyId());
    expect(load().publicKeyFingerprint()).not.toBe(
      first.publicKeyFingerprint(),
    );
  });

  it('refuses a second call and changes no file', () => {
    createKeys(stateDir);
    const before = snapshot();
    expect(() => createKeys(stateDir)).toThrow(/already exists/);
    expect(snapshot()).toEqual(before);
  });

  it.each(['secret.key', 'signing.pem', 'signing.pub'])(
    'refuses a directory that holds only %s, and does not complete it',
    (name) => {
      mkdirSync(join(stateDir, 'keys'), { recursive: true });
      writeFileSync(keyFile(name), 'kept');
      const before = snapshot();
      expect(() => createKeys(stateDir)).toThrow(/already exists/);
      expect(snapshot()).toEqual(before);
    },
  );

  posix.each(['a directory', 'nothing'])(
    'refuses a symbolic link to %s in place of the key directory',
    (target) => {
      const elsewhere = join(root, 'elsewhere');
      if (target === 'a directory') mkdirSync(elsewhere);
      mkdirSync(stateDir);
      symlinkSync(elsewhere, join(stateDir, 'keys'));
      expect(() => createKeys(stateDir)).toThrow(/already exists/);
      expect(existsSync(elsewhere) ? readdirSync(elsewhere) : []).toEqual([]);
      expect(readdirSync(stateDir)).toEqual(['keys']);
    },
  );

  it('reports a state directory that cannot be used', () => {
    writeFileSync(stateDir, 'a file');
    expect(() => createKeys(stateDir)).toThrow(KeyError);
  });
});

describe('createKeys in other processes', { tags: ['processes'] }, () => {
  let script: string;

  beforeEach(() => {
    // The sources, compiled, so that a plain node process can run them.
    const js = join(root, 'js');
    mkdirSync(js);
    writeFileSync(join(js, 'package.json'), '{"type":"module"}');
    for (const name of ['keys', 'digest', 'directory']) {
      const source = readFileSync(
        join(import.meta.dirname, '..', `${name}.ts`),
        'utf8',
      );
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      });
      writeFileSync(join(js, `${name}.js`), outputText);
    }
    // Usage: run.js <state dir> [<n>]. With n, the process is killed in place
    // of its n-th fsync, as a crash at that point would.
    script = join(js, 'run.js');
    writeFileSync(
      script,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createKeys } from './keys.js';
let left = Number(process.argv[3] ?? Infinity);
const { fsyncSync } = fs;
fs.fsyncSync = (fd) => {
  if (--left === 0) process.kill(process.pid, 'SIGKILL');
  fsyncSync(fd);
};
syncBuiltinESMExports();
createKeys(process.argv[2]);
`,
    );
  });

  it('lets exactly one of several concurrent calls win', async () => {
    const codes = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise<number | null>((resolve, reject) => {
            spawn(process.execPath, [script, stateDir], { stdio: 'ignore' })
              .on('error', reject)
              .on('exit', resolve);
          }),
      ),
    );
    expect(codes.filter((code) => code === 0)).toHaveLength(1);
    expect(readdirSync(stateDir)).toEqual(['keys']);
    expect(() => load()).not.toThrow();
  });

  posix('leaves all the keys or none after a crash at any point', () => {
    let crashes = 0;
    let absent = 0;
    for (let n = 1; ; n++) {
      rmSync(stateDir, { recursive: true, force: true });
      const run = spawnSync(process.execPath, [script, stateDir, String(n)]);
      if (run.signal === null) {
        expect(run.status).toBe(0);
        break;
      }
      crashes++;
      if (!existsSync(join(stateDir, 'keys'))) {
        absent++;
        // The remains of the crash do not stand in the way.
        createKeys(stateDir);
      }
      expect(() => load()).not.toThrow();
    }
    // One per file, the new directory, and the state directory after the move.
    expect({ crashes, absent }).toEqual({ crashes: 5, absent: 4 });
  });
});

describe('loadKeys', () => {
  beforeEach(() => {
    createKeys(stateDir);
  });

  it('derives stable subkeys that differ by name and from the secret', () => {
    const secret = readFileSync(keyFile('secret.key'));
    const keys = load();
    const chain = keys.subkey('chain');
    expect(chain).toHaveLength(32);
    expect(keys.subkey('chain')).toEqual(chain);
    expect(load().subkey('chain')).toEqual(chain);
    expect(keys.subkey('intent')).not.toEqual(chain);

    const plainHash = createHash('sha256').update(secret).digest();
    for (const name of ['chain', 'intent', '']) {
      expect(keys.subkey(name)).not.toEqual(secret);
      expect(keys.subkey(name)).not.toEqual(plainHash);
    }
    expect(keys.keyId()).not.toBe(plainHash.toString('hex'));
  });

  it('pins the derivations', () => {
    // Computed with: printf '<label>' | openssl dgst -sha256 -mac HMAC -macopt hexkey:0707...
    const keys = load({
      MCPOSE_HOLD_SECRET_FILE: writePrivate('fixed', Buffer.alloc(32, 7)),
    });
    expect(keys.subkey('chain').toString('hex')).toBe(
      'b5688bf4d87f103e40da365c16af4dc04bc073441fd3ac37eea92b70c9b3fec1',
    );
    expect(keys.keyId()).toBe(
      '5f01ab40cd79155a1ed75aa7c678769112d4979c9dbf8c603184cd73eba2709b',
    );
  });

  it('gives the fingerprint of the public key as SHA-256 of its DER form', () => {
    const der = Buffer.from(
      readFileSync(keyFile('signing.pub'), 'utf8').replace(/-----.*-----/g, ''),
      'base64',
    );
    const expected = createHash('sha256').update(der).digest('hex');
    expect(load().publicKeyFingerprint()).toBe(expected);
    expect(publicKeyFingerprint(loadPublicKey(keyFile('signing.pub')))).toBe(
      expected,
    );
  });

  it('reads the files that the environment names instead of its own', () => {
    const own = load();
    const other = join(root, 'other');
    createKeys(other);
    const env = {
      MCPOSE_HOLD_SECRET_FILE: join(other, 'keys', 'secret.key'),
      MCPOSE_HOLD_SIGNING_KEY_FILE: join(other, 'keys', 'signing.pem'),
    };
    const expected = loadKeys({ stateDir: other, env: {} });

    const secretOnly = load({
      MCPOSE_HOLD_SECRET_FILE: env.MCPOSE_HOLD_SECRET_FILE,
    });
    expect(secretOnly.keyId()).toBe(expected.keyId());
    expect(secretOnly.publicKeyFingerprint()).toBe(own.publicKeyFingerprint());

    rmSync(stateDir, { recursive: true });
    const both = load(env);
    expect(both.keyId()).toBe(expected.keyId());
    expect(both.publicKeyFingerprint()).toBe(expected.publicKeyFingerprint());
  });

  it.each([
    [31, false],
    [32, true],
    [64, true],
  ])('a secret of %i bytes: accepted is %s', (length, accepted) => {
    writeFileSync(keyFile('secret.key'), Buffer.alloc(length, 7));
    if (accepted) expect(() => load()).not.toThrow();
    else expect(() => load()).toThrow(/31 bytes.*at least 32/);
  });

  posix.each([0o640, 0o604, 0o620, 0o602, 0o644])(
    'refuses a private file with mode %i and says how to fix it',
    (bits) => {
      for (const name of ['secret.key', 'signing.pem']) {
        chmodSync(keyFile(name), bits);
        expect(() => load()).toThrow(`chmod 600 '${keyFile(name)}'`);
        chmodSync(keyFile(name), 0o400);
        expect(() => load()).not.toThrow();
      }
    },
  );

  posix('follows a symbolic link and checks the mode of its target', () => {
    const target = writePrivate('mounted', Buffer.alloc(32, 7));
    const link = join(root, 'link');
    symlinkSync(target, link);
    const env = { MCPOSE_HOLD_SECRET_FILE: link };
    expect(() => load(env)).not.toThrow();
    chmodSync(target, 0o644);
    expect(() => load(env)).toThrow(/chmod 600/);
  });

  posix('refuses a named pipe without waiting for a writer', () => {
    const pipe = join(root, 'pipe');
    expect(spawnSync('mkfifo', ['-m', '600', pipe]).status).toBe(0);
    expect(() => load({ MCPOSE_HOLD_SECRET_FILE: pipe })).toThrow(
      /not a regular file/,
    );
  });

  it('refuses a public key file that does not belong to the private key', () => {
    const other = join(root, 'other');
    createKeys(other);
    copyFileSync(join(other, 'keys', 'signing.pub'), keyFile('signing.pub'));
    expect(() => load()).toThrow(/does not belong to/);
  });

  it('shows no key material when the keys are printed', () => {
    const forbidden = keyMaterial();
    const keys = load();
    const printed =
      inspect(keys, { depth: 9, showHidden: true }) + JSON.stringify(keys);
    for (const text of forbidden) expect(printed).not.toContain(text);
  });
});

describe('seal and verifySeal', () => {
  const payload = '{"d":"mcpose-hold/t1/seal","seq":1,"text":"é"}';
  let seal: string;
  let publicKey: KeyObject;

  beforeEach(() => {
    createKeys(stateDir);
    seal = load().seal(payload);
    publicKey = loadPublicKey(keyFile('signing.pub'));
  });

  it('verifies with the public key alone', () => {
    rmSync(keyFile('secret.key'));
    rmSync(keyFile('signing.pem'));
    expect(
      verifySeal(payload, seal, loadPublicKey(keyFile('signing.pub'))),
    ).toBe(true);
  });

  it('fails after any one byte of the payload changes', () => {
    for (let i = 0; i < payload.length; i++) {
      const changed = `${payload.slice(0, i)}~${payload.slice(i + 1)}`;
      expect(verifySeal(changed, seal, publicKey)).toBe(false);
    }
  });

  it('fails after any one byte of the signature changes', () => {
    const bytes = Buffer.from(seal, 'base64');
    expect(bytes).toHaveLength(64);
    for (let i = 0; i < bytes.length; i++) {
      const changed = Buffer.from(bytes);
      changed[i]! ^= 1;
      expect(verifySeal(payload, changed.toString('base64'), publicKey)).toBe(
        false,
      );
    }
  });

  it('accepts only the one spelling of a signature that seal writes', () => {
    // The last character before the padding carries four unused bits.
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const respelled = `${seal.slice(0, 85)}${alphabet[alphabet.indexOf(seal[85]!) + 1]}==`;
    expect(Buffer.from(respelled, 'base64')).toEqual(
      Buffer.from(seal, 'base64'),
    );
    for (const text of [respelled, `${seal}\n`, seal.slice(0, -2), '']) {
      expect(verifySeal(payload, text, publicKey)).toBe(false);
    }
  });

  it('refuses a valid signature by a key of another type', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const signature = sign(null, Buffer.from(payload), rsa.privateKey);
    expect(verify(null, Buffer.from(payload), rsa.publicKey, signature)).toBe(
      true,
    );
    expect(
      verifySeal(payload, signature.toString('base64'), rsa.publicKey),
    ).toBe(false);
  });

  it('fails with another public key, of the same or another type', () => {
    for (const other of [
      generateKeyPairSync('ed25519').publicKey,
      generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey,
    ]) {
      expect(verifySeal(payload, seal, other)).toBe(false);
    }
  });
});

/** The secret and the private key in every form a message could hold. */
function keyMaterial(): string[] {
  const secret = readFileSync(keyFile('secret.key'));
  const pem = readFileSync(keyFile('signing.pem'), 'utf8');
  const der = createPrivateKey(pem).export({ type: 'pkcs8', format: 'der' });
  const forms = [secret, der, der.subarray(-32)].flatMap((bytes) => [
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('base64url'),
    bytes.toString('latin1'),
    inspect(bytes).slice('<Buffer '.length, -1),
    [...bytes].join(', '),
    [...bytes].join(','),
  ]);
  return [...forms, pem, pem.split('\n')[1]!];
}

describe('errors', () => {
  it('never contain key material', () => {
    createKeys(stateDir);
    const forbidden = keyMaterial();
    const secret = readFileSync(keyFile('secret.key'));
    const pem = readFileSync(keyFile('signing.pem'), 'utf8');
    const pristine = join(root, 'pristine');
    cpSync(stateDir, pristine, { recursive: true });

    const output: string[] = [];
    const capture = (text: string | Uint8Array) => {
      output.push(String(text));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);

    const withFile = (name: string, content: string | Uint8Array) => () => {
      writeFileSync(keyFile(name), content);
      load();
    };
    const withMode = (name: string) => () => {
      chmodSync(keyFile(name), 0o644);
      load();
    };
    const without = (name: string) => () => {
      rmSync(keyFile(name));
      load();
    };
    const asDirectory = (name: string) => () => {
      rmSync(keyFile(name));
      mkdirSync(keyFile(name));
      load();
    };
    const rsa = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const encrypted = createPrivateKey(pem).export({
      type: 'pkcs8',
      format: 'pem',
      cipher: 'aes-256-cbc',
      passphrase: 'x',
    });
    const cases: Record<string, () => unknown> = {
      'keys exist': () => createKeys(stateDir),
      'unusable state directory': () => createKeys(keyFile('secret.key')),
      'missing secret': without('secret.key'),
      'missing private key': without('signing.pem'),
      'missing public key': without('signing.pub'),
      'secret is a directory': asDirectory('secret.key'),
      'short secret': withFile('secret.key', secret.subarray(0, 31)),
      'PEM as the secret': withFile('secret.key', pem),
      'cut private key': withFile('signing.pem', pem.slice(0, -30)),
      'damaged private key': withFile('signing.pem', pem.replace('MC4', 'MC5')),
      'secret as the private key': withFile('signing.pem', secret),
      'encrypted private key': withFile('signing.pem', encrypted),
      'private key of another type': withFile('signing.pem', rsa.privateKey),
      'private key as the public key': withFile('signing.pub', pem),
      'damaged public key': withFile(
        'signing.pub',
        '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n',
      ),
      'public key of another type': withFile('signing.pub', rsa.publicKey),
      'loadPublicKey on the private key': () =>
        loadPublicKey(keyFile('signing.pem')),
      'loadPublicKey on the secret': () => loadPublicKey(keyFile('secret.key')),
      'loadPublicKey on PEM text': () => loadPublicKey(pem),
      // The value given where a path belongs.
      'secret in the variable': () =>
        load({ MCPOSE_HOLD_SECRET_FILE: secret.toString('hex') }),
      'raw secret in the variable': () =>
        load({ MCPOSE_HOLD_SECRET_FILE: `\0${secret.toString('latin1')}` }),
      'private key in the variable': () =>
        load({ MCPOSE_HOLD_SIGNING_KEY_FILE: pem }),
      'empty secret variable': () => load({ MCPOSE_HOLD_SECRET_FILE: '' }),
      'empty key variable': () => load({ MCPOSE_HOLD_SIGNING_KEY_FILE: '' }),
      ...(process.platform === 'win32'
        ? {}
        : {
            'open secret': withMode('secret.key'),
            'open private key': withMode('signing.pem'),
          }),
    };

    const errors = Object.entries(cases).map(([name, action]) => {
      rmSync(stateDir, { recursive: true });
      cpSync(pristine, stateDir, { recursive: true });
      return [name, thrownBy(action)] as const;
    });
    vi.restoreAllMocks();

    for (const [name, error] of errors) {
      expect(error, name).toBeInstanceOf(KeyError);
      const text = [
        error.message,
        error.stack,
        JSON.stringify(error),
        inspect(error, { depth: 9, showHidden: true }),
      ].join('\n');
      for (const material of forbidden) {
        expect(text.includes(material), name).toBe(false);
      }
    }
    expect(output).toEqual([]);
  });

  it('name the variable, not its value, when the file cannot be opened', () => {
    expect(() => load({ MCPOSE_HOLD_SECRET_FILE: '/no/such' })).toThrow(
      'cannot open the file that MCPOSE_HOLD_SECRET_FILE names (ENOENT)',
    );
  });

  it('refuse a private key where a public key belongs', () => {
    createKeys(stateDir);
    expect(() => loadPublicKey(keyFile('signing.pem'))).toThrow(
      /holds a private key/,
    );
  });
});
