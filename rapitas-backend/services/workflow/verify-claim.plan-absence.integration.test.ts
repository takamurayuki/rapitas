/**
 * verify-claim.plan-absence.integration.test
 *
 * Case table for the docs exemption when there is no plan (task 1728), driven
 * through the production path: beginVerificationRun reads the plan,
 * runVerificationGateAndRecord measures a throw-away git repository, and the
 * recorded checks are handed to checkVerifyClaim. Only the DB, the job store
 * and the stages that would start apps or models are faked; the real DB, the
 * real data directory and ports 3000/3001 are never touched.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimBlock, job } from '../../tests/helpers/verify-claim-fixtures';
import {
  makeCatalogRepo,
  type CatalogRepo,
} from '../agents/verification/check-catalog/catalog-repo.fixture';
import type { MeasuredJob, MeasuredVerification } from './verify-claim';

const TASK_ID = 1728;
const NO_NAMES = '文書を1つ書き足すだけの計画';

/** How the plan-row query behaves: the row content, no row, or a failing query. */
let planRow: { content: string } | null = null;
let planQueryFails = false;
let criteria: string[] = [];

const prisma = {
  task: {
    findUnique: async () => ({
      title: 'docs: 文書を追記する',
      description: '',
      acceptanceCriteria: JSON.stringify(criteria),
      themeId: null,
      theme: null,
      forbiddenChangeOverride: false,
    }),
  },
  workflowFile: {
    findUnique: async () => {
      if (planQueryFails) throw new Error('database is unavailable');
      return planRow;
    },
  },
  agentExecutionConfig: { findUnique: async () => null },
  agentSession: { findMany: async () => [] },
};
// NOTE: The real logger only; the real config barrel is never imported (it would open the DB).
const { createLogger } = await import('../../config/logger');
mock.module('../../config', () => ({ prisma, createLogger }));
mock.module('../../config/database', () => ({ prisma }));

mock.module('../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));

type Finish = MeasuredJob & { unverifiableReason?: string; error?: string };
let finished: Finish | null = null;
mock.module('./verification-job-store', () => ({
  recordJobStart: async () => {},
  recordJobFinish: async (_taskId: number, _runId: string, payload: Finish) => {
    finished = payload;
  },
}));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
mock.module('./self-check/self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: async () => undefined,
}));

const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('./verification-job-runner');
const { checkVerifyClaim } = await import('./verify-claim');

const dataDir = mkdtempSync(join(tmpdir(), 'rapitas-plan-absence-'));
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

let repo: CatalogRepo | null = null;
beforeEach(() => {
  planRow = null;
  planQueryFails = false;
  criteria = ['文書を更新する'];
  finished = null;
});
afterEach(() => {
  repo?.cleanup();
  repo = null;
  rmSync(join(dataDir, 'workflows'), { recursive: true, force: true });
});

const REPO = join(import.meta.dir, '..', '..', '..');
const fromRepo = (rel: string) => readFileSync(join(REPO, rel), 'utf8');
const NODE_TEST = "const { test } = require('node:test');\nconst a = require('node:assert');\n";
const DOC = { 'docs/probe.md': '# Probe\n\nPlain prose.\n' };

/** A repo with the real docs scripts and one passing test in the BASE. */
function makeRepo(files: Record<string, string>): CatalogRepo {
  const r = makeCatalogRepo({
    'scripts/docs/check-docs-style.cjs': fromRepo('scripts/docs/check-docs-style.cjs'),
    'scripts/docs/docs-style-ignore.json': '{"exceptions":[]}\n',
    'package.json': '{"name":"f","private":true}\n',
    't/ok.test.cjs': `${NODE_TEST}test('a', () => a.ok(true));\ntest('b', () => a.ok(true));\n`,
  });
  for (const [rel, body] of Object.entries(files)) r.write(rel, body);
  return r;
}

/** Run one self-verification job the way the POST handler does. */
async function runJob(
  files: Record<string, string> = DOC,
  duringRun: () => void = () => {},
): Promise<{ event: Finish; measured: MeasuredVerification }> {
  repo = makeRepo(files);
  const begun = await beginVerificationRun(TASK_ID, repo.dir);
  duringRun();
  await runVerificationGateAndRecord(
    TASK_ID,
    begun.runId,
    repo.dir,
    begun.cacheInputsBefore,
    begun.keyBefore,
  );
  const event = finished as Finish | null;
  if (!event || event.status !== 'completed') {
    throw new Error(`job did not complete: ${event?.error ?? 'no finish event'}`);
  }
  const measured = job({ ok: event.ok, unverifiable: event.unverifiable, checks: event.checks });
  return { event, measured };
}

const proofOf = (m: MeasuredVerification) =>
  m.job?.checks?.find((c) => c.name === 'docs-no-named-tests');
const notRunClaim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });

/** The legacy plan path for a task without theme or category. */
const legacyPlanPath = () => join(dataDir, 'workflows', '0', '0', String(TASK_ID), 'plan.md');

describe('docs exemption through the production plan read', () => {
  test('計画あり・名指し無し・文書だけは受理する', async () => {
    planRow = { content: NO_NAMES };
    const { measured } = await runJob();
    expect(proofOf(measured)).toMatchObject({ ran: true, ok: true });
    expect(checkVerifyClaim(notRunClaim, measured)).toEqual({ kind: 'accepted' });
  }, 90000);

  test('計画が正常に無い・完了条件に名指し無し・文書だけは受理する', async () => {
    const { measured } = await runJob();
    expect(checkVerifyClaim(notRunClaim, measured)).toEqual({ kind: 'accepted' });
    expect(proofOf(measured)).toMatchObject({ ran: true, ok: true });
  }, 90000);

  test('計画が正常に無い・完了条件に名指しありは名指しのテストを実測する', async () => {
    criteria = ['t/ok.test.cjs が通る'];
    const { measured } = await runJob();
    expect(proofOf(measured)).toBeUndefined();
    expect(measured.job?.checks?.find((c) => c.name === 'test')).toMatchObject({
      ran: true,
      ok: true,
      passedCount: 2,
    });
    expect(checkVerifyClaim(notRunClaim, measured).kind).toBe('rejected');
    const ranClaim = claimBlock({ tests: { ran: true, failed: 0, passed: 2 } });
    expect(checkVerifyClaim(ranClaim, measured)).toEqual({ kind: 'accepted' });
  }, 90000);

  test.each([
    [
      '計画の読み取りに失敗',
      () => {
        planQueryFails = true;
      },
    ],
    [
      '有無を確かめられない（旧 plan.md が読めない）',
      () => {
        mkdirSync(legacyPlanPath(), { recursive: true });
      },
    ],
    [
      '空の計画行',
      () => {
        planRow = { content: '' };
      },
    ],
  ])(
    '%sは例外を使わない',
    async (_label, arrange) => {
      arrange();
      const { measured } = await runJob();
      expect(proofOf(measured)).toBeUndefined();
      expect(checkVerifyClaim(notRunClaim, measured)).toMatchObject({ code: 'tests-not-run' });
    },
    90000,
  );

  test('計画が正常に無くてもコードが混ざれば例外を使わない', async () => {
    const { measured } = await runJob({ ...DOC, 'src/c.js': 'module.exports = 1;\n' });
    expect(proofOf(measured)).toBeUndefined();
    expect(checkVerifyClaim(notRunClaim, measured).kind).toBe('rejected');
  }, 90000);

  test('実行中に不在から確かめられない状態へ変わると未確認になる', async () => {
    const { event } = await runJob(DOC, () => {
      planQueryFails = true;
    });
    expect(event).toMatchObject({ unverifiable: true, unverifiableReason: 'inputs_changed' });
  }, 90000);
});
