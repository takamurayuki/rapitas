/**
 * keyring-guard.linux.test
 *
 * Linux only: a real child process holds 1100 open descriptors and calls both
 * keyring paths, which must return within the time limit. Returning alone is not
 * proof (without a session bus the keyring fails fast anyway), so the child also
 * has to report the guard's own error.
 */
import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const BACKEND_DIR = join(import.meta.dir, '..', '..');
const LEGACY_KEY_PATH = join(import.meta.dir, '..', '.encryption-key');
const OPEN_COUNT = 1100;
const CHILD_TIMEOUT_MS = 20_000;
const MARKER = '__KEYRING_GUARD_RESULT__';

// NOTE: Constant source text on purpose — paths, count and marker arrive as
// process.argv[1..4], never interpolated into the code (CodeQL js/shell-command-injection-from-environment).
const CHILD_SCRIPT = `
const fs = require('fs');
const [secretStorePath, resolverPath, openCountArg, marker] = process.argv.slice(1);
const { resolveStoredSecret } = await import(secretStorePath);
const resolver = await import(resolverPath);
let maxFd = 0;
for (let i = 0; i < Number(openCountArg); i += 1) maxFd = Math.max(maxFd, fs.openSync('/dev/null', 'r'));
const secret = resolveStoredSecret('keychain:x');
delete process.env.ENCRYPTION_KEY;
resolver.__resetKeyCache();
let error = null;
try {
  resolver.resolveEncryptionKey();
} catch (e) {
  error = e.message;
}
fs.writeSync(1, '\\n' + marker + JSON.stringify({ maxFd, secret, error }) + '\\n');
process.exit(0);
`;

describe('child script source (runs on every platform)', () => {
  it('keeps CHILD_SCRIPT constant: no template interpolation of paths or counts', () => {
    const source = readFileSync(import.meta.path, 'utf8');
    const start = source.indexOf('const CHILD_SCRIPT = `');
    const end = source.indexOf('`;', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // NOTE: The marker is assembled from two parts so this check never matches its own text.
    expect(source.slice(start, end)).not.toContain('$' + '{');
  });
});

describe.skipIf(process.platform !== 'linux')('keyring paths with 1100 open descriptors', () => {
  it('return within the time limit without calling the keyring', () => {
    // A legacy key file would satisfy the resolver before the guard's error.
    expect({ legacyKeyFileExists: existsSync(LEGACY_KEY_PATH) }).toEqual({
      legacyKeyFileExists: false,
    });

    const home = mkdtempSync(join(tmpdir(), 'keyring-guard-'));
    try {
      const child = spawnSync(
        'bash',
        [
          '-c',
          'ulimit -n 4096 && exec "$0" "$@"',
          process.execPath,
          '-e',
          CHILD_SCRIPT,
          join(import.meta.dir, 'secret-store.ts'),
          join(import.meta.dir, 'encryption-key-resolver.ts'),
          String(OPEN_COUNT),
          MARKER,
        ],
        {
          cwd: BACKEND_DIR,
          env: {
            ...process.env,
            HOME: home,
            NODE_ENV: 'test',
            RAPITAS_KEYCHAIN_SERVICE: `rapitas-test-fd-${process.pid}`,
            ENCRYPTION_KEY: '0'.repeat(64),
          },
          encoding: 'utf8',
          timeout: CHILD_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        },
      );

      expect({ status: child.status, signal: child.signal, stderr: child.stderr }).toMatchObject({
        status: 0,
        signal: null,
      });
      const line = child.stdout.split('\n').find((l) => l.startsWith(MARKER));
      expect(line).toBeDefined();
      const result = JSON.parse(line!.slice(MARKER.length)) as {
        maxFd: number;
        secret: string | null;
        error: string | null;
      };
      expect(result.maxFd).toBeGreaterThanOrEqual(OPEN_COUNT);
      expect(result.secret).toBeNull();
      expect(result.error).toMatch(/file descriptor \d+ is at or above 1024/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
