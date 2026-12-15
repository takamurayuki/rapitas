/**
 * verify-fallback-jury-gate.repair-feedback.test
 *
 * A FAIL on the HTTP save appends the repair-feedback block to verify.md and so
 * changes its sha256. The CLI epilogue must still see that this diff, these
 * criteria and the verifier's text were already judged, instead of running the
 * whole jury again (1839, 2026-12-08: the second FAIL counted as another repair
 * round and blocked the task as non-converging).
 */
import { describe, expect, test } from 'bun:test';
import {
  state,
  review,
  runFallbackJuryGate,
  recordJuryGateCompletion,
  EMPTY_CRITERIA_REVISION,
  params,
} from './verify-fallback-jury-gate.fixture';

// NOTE: Loaded after the fixture's mocks; a static import is evaluated beside the
// fixture's top-level await and binds the real database client.
const { verifierBody } = await import('./verify-jury-feedback-match');

const BODY = '# 検証レポート\n\n全体判定: ✅ 検証成功\n';
const FEEDBACK =
  '<!-- repair-feedback:start -->\n# 検証フェーズからの差し戻し（自己修復 1 回目）\n\n直前の検証が不合格でした。\n<!-- repair-feedback:end -->';
// mergeRepairFeedback: trimmed body, a separator, then the block.
const withFeedback = (body: string) => `${body.trim()}\n\n---\n\n${FEEDBACK}`;

const judged = (outcome: 'stopped' | 'passed', criteriaRevision = EMPTY_CRITERIA_REVISION) =>
  recordJuryGateCompletion({
    taskId: 9,
    verifySha256: 'sha-judged',
    diffFingerprint: 'fp-A',
    criteriaRevision,
    verdict: outcome === 'stopped' ? 'fail' : 'pass',
    outcome,
    source: 'http_save',
  });

describe('runFallbackJuryGate — verify.md changed only by the appended repair feedback', () => {
  test('a rejected version plus the gate’s own feedback is not judged again', async () => {
    await judged('stopped');
    state.verifySha = 'sha-with-feedback';
    state.verifyContent = withFeedback(BODY);
    state.versions = [{ sha256: 'sha-judged', content: BODY }];
    const out = await runFallbackJuryGate(params());
    expect(review).not.toHaveBeenCalled();
    expect(out.stop).toBe(true);
    expect(out.skipped).toBe('already_reviewed');
  });

  test('the verifier changed its own text → judged again', async () => {
    await judged('stopped');
    state.verifySha = 'sha-with-feedback';
    state.verifyContent = withFeedback(`${BODY}\n追記: 再測定の結果\n`);
    state.versions = [{ sha256: 'sha-judged', content: BODY }];
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });

  test('criteria changed since the rejection → judged again', async () => {
    await judged('stopped', 'revision-of-the-old-criteria');
    state.verifySha = 'sha-with-feedback';
    state.verifyContent = withFeedback(BODY);
    state.versions = [{ sha256: 'sha-judged', content: BODY }];
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });

  test('the diff changed since the rejection → judged again', async () => {
    await judged('stopped');
    state.currentFp = 'fp-B';
    state.verifySha = 'sha-with-feedback';
    state.verifyContent = withFeedback(BODY);
    state.versions = [{ sha256: 'sha-judged', content: BODY }];
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });

  test('no feedback block → only the exact sha counts, as before', async () => {
    await judged('stopped');
    state.verifySha = 'sha-other';
    state.verifyContent = BODY;
    state.versions = [{ sha256: 'sha-judged', content: BODY }];
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });
});

describe('verifierBody', () => {
  test('removes the block and its separator, whatever the trailing space of the body', () => {
    expect(verifierBody(withFeedback(`${BODY}\n\n`))).toBe(BODY.trim());
    expect(verifierBody(BODY)).toBe(BODY.trim());
  });

  test('keeps a separator the verifier wrote in its own text', () => {
    const own = '# a\n\n---\n\n# b';
    expect(verifierBody(withFeedback(own))).toBe(own);
  });
});
