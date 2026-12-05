/**
 * ci-gates.ts
 *
 * Typed registry of CI gate definitions for the rapitas-backend project.
 * To add a new gate: append one entry to GATES (and optionally create a .txt manifest).
 * The gate runner (scripts/run-gate.ts) resolves gates by id at execution time.
 *
 * Gate kinds:
 *   'test-suite' — runs `bun test` against a file list declared in a .txt manifest
 *   'command'    — runs an arbitrary command following the `--check` exit-code convention
 *                  (reserved for follow-up: SSOT drift, type-guard drift, critical guards, etc.)
 */

/** Gate that runs `bun test` against a file list declared in a manifest */
export type TestSuiteGate = {
  readonly kind: 'test-suite';
  /** Unique identifier used as the CLI argument: `bun scripts/run-gate.ts <id>` */
  readonly id: string;
  /** Human-readable description shown in runner output */
  readonly description: string;
  /** Path to the manifest .txt file, relative to the scripts/ directory */
  readonly manifest: string;
  /** Additional bun test flags appended before the file list (e.g. '--coverage', '--isolate') */
  readonly args?: readonly string[];
  /** Environment variables merged over process.env when spawning the test subprocess */
  readonly env?: Record<string, string>;
  /**
   * Minimum aggregate coverage (percent) enforced after a FULL manifest run
   * (ADR-0002 Phase B). Requires '--coverage' in args. Skipped on --files
   * filtered runs — a subset loads fewer modules, so its percentage is not
   * comparable to the full-suite floor.
   */
  readonly coverageFloor?: { readonly linesPct: number; readonly functionsPct: number };
};

/**
 * Gate that runs an arbitrary command following the --check exit-code convention.
 * TODO: implement command-kind dispatch in run-gate.ts when a gate of this kind is first registered.
 */
export type CommandGate = {
  readonly kind: 'command';
  readonly id: string;
  readonly description: string;
  /** Executable path or command name */
  readonly command: string;
  /** Arguments passed to the command */
  readonly args?: readonly string[];
  /** Environment variables merged over process.env */
  readonly env?: Record<string, string>;
};

/** Discriminated union of all supported gate kinds */
export type GateEntry = TestSuiteGate | CommandGate;

/**
 * Environment every gate and shuffle `bun test` child gets: no session bus and a
 * dummy encryption key, so a child never depends on the host's keyring or on
 * generating a key.
 *
 * NOTE: Do not remove (tasks 1784, 1787). On Linux the keyring binding waits for
 * D-Bus with select(), which breaks at descriptor 1024 and above, and a long
 * `bun test --isolate` run passes that number. The product then skips the keyring
 * and, with no key in the environment or in a key file, throws instead of
 * generating one. The key here is not a secret; the paths without a key in the
 * environment are covered by the keyring-guard and encryption-key-resolver tests,
 * which clear or override it themselves.
 */
export const TEST_CHILD_ENV: Readonly<Record<string, string>> = {
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
  ENCRYPTION_KEY: '0'.repeat(64),
};

/**
 * Central registry of all CI gate definitions for rapitas-backend.
 * Registering a gate here makes it runnable via `bun scripts/run-gate.ts <id>`.
 */
export const GATES: readonly GateEntry[] = [
  {
    kind: 'test-suite',
    id: 'backend-tests',
    description:
      'Backend CI gate — runs all test files listed in scripts/ci-gate-tests.txt with coverage',
    manifest: 'ci-gate-tests.txt',
    args: ['--coverage', '--isolate'],
    // ADR-0002 Phase B: observed 41.08% lines / 52.83% functions (lcov
    // aggregate, coverageSkipTestFiles on) on 2026-07-16, rounded down to the
    // nearest 5%. Raise via the ADR's ratchet; if this fails, add tests for
    // the affected module — do not lower the floor.
    coverageFloor: { linesPct: 40, functionsPct: 50 },
    env: { ...TEST_CHILD_ENV },
  },
  {
    kind: 'test-suite',
    id: 'route-regression',
    description:
      'Route wiring regression gate — runs scripts/route-regression-tests.txt WITHOUT coverage',
    manifest: 'route-regression-tests.txt',
    // NOTE: deliberately no '--coverage'. These files import 600-line route
    // modules; measuring them pulled the backend-tests gate's function
    // coverage from 51.9% to 46.9%, under its 50% floor (#1330). ADR-0002
    // says add tests, never lower the floor — so the wiring is gated here,
    // separately, where it costs the floor nothing. No coverageFloor for the
    // same reason: there is nothing to measure without '--coverage', and a
    // floor that cannot be computed is a gate that cannot fail.
    args: ['--isolate'],
    env: { ...TEST_CHILD_ENV },
  },
  {
    kind: 'test-suite',
    id: 'sqlite-tests',
    description:
      'SQLite compatibility gate — runs scripts/sqlite-compat-tests.txt with RAPITAS_DB_PROVIDER=sqlite',
    manifest: 'sqlite-compat-tests.txt',
    args: ['--isolate'],
    // NOTE: DATABASE_URL is forced (not a `?? fallback`) so the gate reliably tests
    // SQLite compatibility regardless of the ambient DATABASE_URL (e.g. a developer's
    // .env pointing at Postgres — the `??` previously left it Postgres-backed locally).
    // CI (test-lint.yml `test-sqlite` job) already sets DATABASE_URL="file:./rapitas-ci.db"
    // explicitly before invoking this gate; this mirrors that so local runs match CI.
    // RAPITAS_DB_PROVIDER forces the ORM to SQLite mode.
    env: {
      ...TEST_CHILD_ENV,
      RAPITAS_DB_PROVIDER: 'sqlite',
      DATABASE_URL: 'file:./rapitas-ci.db',
    },
  },
];

/**
 * Retrieves a gate definition by its id.
 *
 * @param id - The gate id to look up / ゲート id
 * @returns The matching GateEntry, or `undefined` if the id is unknown
 */
export function getGate(id: string): GateEntry | undefined {
  return GATES.find((g) => g.id === id);
}
