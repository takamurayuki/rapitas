/**
 * relief-evidence.fixture
 *
 * Test-only fixture: installs bun module mocks for every record the
 * below-tier relief reads (verify.md sha256, criteria revision, diff
 * fingerprint, jury completion, review seats, measurement, runtime config,
 * prior verdicts) so flow tests can drive the REAL relief-gate through the
 * real verifier-eligibility. Not imported by production code.
 *
 * NOTE: mock.module replaces whole modules process-wide; call
 * installReliefEvidenceMocks() before importing the module under test. The
 * caller still owns its config/database mock and must give it
 * `agentSession.findFirst` (worktree) and `task.findUnique` (title).
 */
import { mock } from 'bun:test';
import { join } from 'path';
import type {
  VerificationCheck,
  VerificationResult,
} from '../../agents/verification/automated-verifier';
import type { JuryGateCompletion } from '../verify-jury-completion';

const SERVICES = join(import.meta.dir, '..', '..');

/**
 * A worktree path that exists on disk. relief-key.ts only treats a MISSING
 * directory as "worktree gone", so tests that mean "the worktree is still
 * there" must point at a real directory.
 */
export const EXISTING_WORKTREE = process.cwd();

/** Mutable evidence the mocks serve; reset per test with resetReliefEvidence(). */
export interface ReliefEvidenceState {
  verifySha256: string | null;
  criteriaRevision: string | null;
  fingerprint: string | null;
  /** The jury completion record; its `seats` are the only seats the relief reads. */
  completion: JuryGateCompletion | null;
  measurement: VerificationResult | null;
  runtimeConfigured: boolean;
  /** When set, resolveRuntimeConfig returns `{ error }` (a config that exists but cannot be read). */
  runtimeError: string | null;
  requireTests: boolean;
  /** Events by type for queryEvents (nothing is derived: stray events must stay unread). */
  events: Record<string, Array<{ payload: unknown; createdAt?: Date }>>;
}

const check = (name: VerificationCheck['name']): VerificationCheck => ({
  name,
  ran: true,
  ok: true,
  errorCount: 0,
  details: '',
});

/** A measurement where all seven machine checks ran and passed. */
export function passingMeasurement(): VerificationResult {
  return {
    ok: true,
    verdict: 'pass',
    summary: '',
    changedFiles: ['a.ts'],
    checks: ['lint', 'typecheck', 'test', 'format', 'file-size', 'coverage', 'red-state'].map((n) =>
      check(n as VerificationCheck['name']),
    ),
  };
}

/** A passing jury completion for the fixture's default key. */
export function passingCompletion(over: Partial<JuryGateCompletion> = {}): JuryGateCompletion {
  return {
    taskId: 0,
    verifySha256: 'sha-1',
    diffFingerprint: 'fp-1',
    criteriaRevision: 'rev-1',
    juryRunId: 11,
    verdict: 'pass',
    outcome: 'passed',
    source: 'http_save',
    seats: [
      { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
      { seatId: 'reviewer-2', role: 'reviewer', verdict: 'pass' },
    ],
    completedAt: '2026-11-28T00:00:00.000Z',
    ...over,
  };
}

/** The same key's completion when the jury FAILED and stopped the gate (plan 12d). */
export function failedCompletion(over: Partial<JuryGateCompletion> = {}): JuryGateCompletion {
  return passingCompletion({ verdict: 'fail', outcome: 'stopped', ...over });
}

export const reliefEvidence: ReliefEvidenceState = {} as ReliefEvidenceState;

/**
 * Reset the evidence: complete (relief should pass) or empty (nothing recorded).
 *
 * @param complete - Whether every relief condition is met / 緩和の条件をすべて満たすか
 */
export function resetReliefEvidence(complete: boolean): void {
  Object.assign(reliefEvidence, {
    verifySha256: 'sha-1',
    criteriaRevision: 'rev-1',
    fingerprint: 'fp-1',
    completion: complete ? passingCompletion() : null,
    measurement: complete ? passingMeasurement() : null,
    runtimeConfigured: false,
    runtimeError: null,
    requireTests: true,
    events: {},
  } satisfies ReliefEvidenceState);
  appendEventMock.mockClear();
}

/** Every appendEvent call (verdict records land here). */
export const appendEventMock = mock(async (_e: { eventType: string; payload?: unknown }) => ({
  id: 1,
}));

/** The verifier_tier_verdict payloads appended so far. */
export function recordedTierVerdicts(): Array<Record<string, unknown>> {
  return appendEventMock.mock.calls
    .map((c) => c[0])
    .filter((e) => e.eventType === 'verifier_tier_verdict')
    .map((e) => e.payload as Record<string, unknown>);
}

/** Install the module mocks. Call once, before importing the module under test. */
export function installReliefEvidenceMocks(): void {
  resetReliefEvidence(false);
  mock.module(join(SERVICES, 'memory', 'timeline'), () => ({
    appendEvent: appendEventMock,
    queryEvents: async (o: { eventType?: string }) => {
      const events = (reliefEvidence.events[o.eventType ?? ''] ?? []).map((e) => ({
        createdAt: new Date(0),
        ...e,
      }));
      return { events, total: events.length };
    },
  }));
  mock.module(join(SERVICES, 'workflow', 'verify-jury-completion'), () => ({
    readVerifySha256: async () => reliefEvidence.verifySha256,
    findJuryGateCompletion: async (
      _taskId: number,
      key: { verifySha256: string; diffFingerprint: string; criteriaRevision: string },
    ) => {
      const c = reliefEvidence.completion;
      return c &&
        c.verifySha256 === key.verifySha256 &&
        c.diffFingerprint === key.diffFingerprint &&
        c.criteriaRevision === key.criteriaRevision
        ? c
        : null;
    },
  }));
  mock.module(join(SERVICES, 'task', 'task-criteria-revision'), () => ({
    readCriteriaRevision: async () => reliefEvidence.criteriaRevision,
  }));
  mock.module(join(SERVICES, 'agents', 'verification', 'review-diff-fingerprint'), () => ({
    currentDiffFingerprint: async () => reliefEvidence.fingerprint,
  }));
  mock.module(join(SERVICES, 'agents', 'verification', 'verification-measurement-record'), () => ({
    loadMeasurementForTarget: async () => ({
      current: reliefEvidence.measurement
        ? { taskId: 0, measuredAt: '', result: reliefEvidence.measurement }
        : null,
      stale: false,
    }),
  }));
  mock.module(join(SERVICES, 'agents', 'verification', 'runtime-smoke', 'runtime-config'), () => ({
    resolveRuntimeConfig: async () =>
      reliefEvidence.runtimeError
        ? { error: reliefEvidence.runtimeError }
        : reliefEvidence.runtimeConfigured
          ? { config: {} }
          : null,
  }));
  mock.module(join(SERVICES, 'agents', 'verification', 'automated-verifier'), () => ({
    requiresTestsForTask: () => reliefEvidence.requireTests,
  }));
}
