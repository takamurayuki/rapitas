/**
 * keyring-guard.call-sites.test
 *
 * Proves that the two keyring call sites (secret-store, encryption-key-resolver)
 * do not touch the keyring when Linux descriptor numbers reach select()'s limit.
 * `fs`, `os` and `@napi-rs/keyring` are in-memory fakes, so it runs on any OS and
 * never reads or writes a real key. The guard itself is deliberately neither
 * imported nor mocked: the call sites are observed through their behaviour.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { join } from 'path';

let files: Map<string, string>;
let nextFd: number;
let entriesCreated: number;
let fileWrites: number;

function makeFsMock() {
  const existsSync = (p: string) => files.has(p);
  const readFileSync = (p: string) => {
    const v = files.get(p);
    if (v === undefined) throw new Error(`ENOENT: ${p}`);
    return v;
  };
  const writeFileSync = (p: string, v: string) => {
    fileWrites += 1;
    files.set(p, v);
  };
  const mkdirSync = () => undefined;
  const openSync = () => nextFd;
  const closeSync = () => undefined;
  const createWriteStream = () => ({ end: () => {}, write: () => {} });
  const impl = {
    existsSync,
    readFileSync,
    writeFileSync,
    mkdirSync,
    openSync,
    closeSync,
    createWriteStream,
  };
  return { ...impl, default: impl };
}
mock.module('fs', makeFsMock);
mock.module('node:fs', makeFsMock);

function makeOsMock() {
  const homedir = () => '/fake-home';
  return { homedir, default: { homedir } };
}
mock.module('os', makeOsMock);
mock.module('node:os', makeOsMock);

let keyringStore: Map<string, string>;

class FakeEntry {
  constructor(
    private service: string,
    private account: string,
  ) {
    entriesCreated += 1;
  }
  getPassword(): string | null {
    return keyringStore.get(`${this.service}:${this.account}`) ?? null;
  }
  setPassword(v: string): void {
    keyringStore.set(`${this.service}:${this.account}`, v);
  }
  deletePassword(): void {
    keyringStore.delete(`${this.service}:${this.account}`);
  }
}
mock.module('@napi-rs/keyring', () => ({ Entry: FakeEntry }));

const HIGH_FD = 1100;
const LOW_FD = 20;
const VALID_KEY = 'a'.repeat(64);
const USER_KEY_PATH = join('/fake-home', '.rapitas', 'encryption.key');

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const originalEnv = {
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  RAPITAS_DB_PROVIDER: process.env.RAPITAS_DB_PROVIDER,
  RAPITAS_KEYCHAIN_SERVICE: process.env.RAPITAS_KEYCHAIN_SERVICE,
};

// secret-store loads encryption.ts, which resolves the master key at import time.
process.env.ENCRYPTION_KEY = VALID_KEY;
process.env.RAPITAS_KEYCHAIN_SERVICE = 'rapitas-test';
files = new Map();
keyringStore = new Map();
entriesCreated = 0;
fileWrites = 0;
nextFd = LOW_FD;

const { saveSecret, resolveStoredSecret, deleteStoredSecret } = await import('./secret-store');
const { resolveEncryptionKey, getKeySource, __resetKeyCache } =
  await import('./encryption-key-resolver');

function restoreEnv(name: keyof typeof originalEnv): void {
  const value = originalEnv[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
  process.env.ENCRYPTION_KEY = VALID_KEY;
  delete process.env.RAPITAS_DB_PROVIDER;
  files = new Map();
  keyringStore = new Map();
  entriesCreated = 0;
  fileWrites = 0;
  nextFd = HIGH_FD;
  __resetKeyCache();
});

afterAll(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  restoreEnv('ENCRYPTION_KEY');
  restoreEnv('RAPITAS_DB_PROVIDER');
  restoreEnv('RAPITAS_KEYCHAIN_SERVICE');
  __resetKeyCache();
});

describe('secret-store with descriptor numbers at or above 1024', () => {
  it('resolves a keychain ref to null without creating a keyring entry', () => {
    expect(resolveStoredSecret('keychain:x')).toBeNull();
    expect(entriesCreated).toBe(0);
  });

  it('saves to the encrypted DB form without creating a keyring entry', () => {
    process.env.RAPITAS_DB_PROVIDER = 'sqlite';
    const stored = saveSecret('x', 'my-secret');
    expect(entriesCreated).toBe(0);
    expect(stored.startsWith('keychain:')).toBe(false);
    expect(resolveStoredSecret(stored)).toBe('my-secret');
  });

  it('deletes nothing and does not throw', () => {
    expect(() => deleteStoredSecret('keychain:x')).not.toThrow();
    expect(entriesCreated).toBe(0);
  });

  it('uses the keyring when descriptor numbers are low', () => {
    nextFd = LOW_FD;
    keyringStore.set('rapitas-test:x', 'from-keyring');
    expect(resolveStoredSecret('keychain:x')).toBe('from-keyring');
    expect(entriesCreated).toBe(1);
  });
});

describe('resolveEncryptionKey with descriptor numbers at or above 1024', () => {
  beforeEach(() => {
    delete process.env.ENCRYPTION_KEY;
  });

  it('throws instead of generating a key when there is no env var or key file', () => {
    expect(() => resolveEncryptionKey()).toThrow(String(HIGH_FD));
    expect(entriesCreated).toBe(0);
    expect(fileWrites).toBe(0);
    expect(getKeySource()).toBeNull();
  });

  it('still uses the user key file without creating a keyring entry', () => {
    files.set(USER_KEY_PATH, VALID_KEY);
    expect(resolveEncryptionKey()).toBe(VALID_KEY);
    expect(getKeySource()).toBe('file');
    expect(entriesCreated).toBe(0);
  });

  it('prefers the env var without probing the keyring', () => {
    process.env.ENCRYPTION_KEY = VALID_KEY;
    expect(resolveEncryptionKey()).toBe(VALID_KEY);
    expect(getKeySource()).toBe('env');
    expect(entriesCreated).toBe(0);
  });

  it('reads the keyring again once descriptor numbers drop', () => {
    expect(() => resolveEncryptionKey()).toThrow();
    nextFd = LOW_FD;
    keyringStore.set('rapitas-test:encryption-key', VALID_KEY);
    expect(resolveEncryptionKey()).toBe(VALID_KEY);
    expect(getKeySource()).toBe('keychain');
    expect(entriesCreated).toBe(1);
  });
});
