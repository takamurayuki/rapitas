/**
 * judge-section tests — every row of plan §公開処理の結果と、検証担当が判定する SHA の規則:
 * which head SHA the verifier may judge CI on after the implementer-end publication.
 */
import { describe, expect, test } from 'bun:test';
import { buildCiRepairJudgeSection, selectCiJudgeTarget } from './judge-section';
import type { CiRepairRoundRecord } from './round-state';

const F = 'f'.repeat(40);
const N = 'a'.repeat(40);

function round(publish: CiRepairRoundRecord['publish']): CiRepairRoundRecord {
  return { inRound: true, failedHeadSha: F, publish };
}

describe('selectCiJudgeTarget', () => {
  test('not a CI-repair round → no target and an empty section', () => {
    const t = selectCiJudgeTarget({ inRound: false, failedHeadSha: null, publish: null });
    expect(t.kind).toBe('none');
    expect(buildCiRepairJudgeSection(t, F)).toBe('');
  });

  test('push succeeded → judge only the pushed SHA; the failed SHA is history', () => {
    const t = selectCiJudgeTarget(
      round({ cause: 'ci_repair_fix_pushed', pushedSha: N, outcome: 'pushed' }),
    );
    expect(t).toEqual({ kind: 'pushed', sha: N });
    const s = buildCiRepairJudgeSection(t, F);
    expect(s).toContain('## CI repair round: judge target');
    expect(s).toContain(`Judge CI only on: ${N}`);
    expect(s).toContain('pending');
    expect(s).toContain(`${F}`);
    expect(s).toContain('historical');
    expect(s).not.toContain(`Judge CI only on: ${F}`);
  });

  test('no diff → the failed SHA is still the current result and may be judged as failing', () => {
    const t = selectCiJudgeTarget(
      round({ cause: 'ci_repair_no_diff', pushedSha: null, outcome: 'no_diff' }),
    );
    expect(t).toEqual({ kind: 'no_diff', sha: F });
    const s = buildCiRepairJudgeSection(t, F);
    expect(s).toContain(`Judge CI only on: ${F}`);
    expect(s).toContain('changed nothing');
  });

  test.each(['push_rejected', 'presave_failed', 'commit_failed', 'git_unreadable'])(
    'publication failed (%s) → no SHA may be judged',
    (outcome) => {
      const t = selectCiJudgeTarget(
        round({ cause: 'ci_repair_publish_failed', pushedSha: null, outcome }),
      );
      expect(t).toEqual({ kind: 'blocked', sha: null });
      const s = buildCiRepairJudgeSection(t, F);
      expect(s).not.toContain('Judge CI only on:');
      expect(s).toContain('Do not judge CI on any SHA');
    },
  );

  describe('record missing (backward compatibility) → re-read git', () => {
    test('published: local HEAD equals the remote head and differs from F', () => {
      const t = selectCiJudgeTarget(round(null), {
        localHead: N,
        remoteHead: N,
        dirtyCount: 0,
      });
      expect(t).toEqual({ kind: 'pushed', sha: N });
    });

    test('unchanged: HEAD is still F on both sides → judge F', () => {
      const t = selectCiJudgeTarget(round(null), {
        localHead: F,
        remoteHead: F,
        dirtyCount: 0,
      });
      expect(t).toEqual({ kind: 'no_diff', sha: F });
    });

    test('unpublished: local HEAD ahead of the remote head → no SHA', () => {
      const t = selectCiJudgeTarget(round(null), {
        localHead: N,
        remoteHead: F,
        dirtyCount: 0,
      });
      expect(t).toEqual({ kind: 'unverified', sha: null });
      const s = buildCiRepairJudgeSection(t, F);
      expect(s).not.toContain('Judge CI only on:');
      expect(s).toContain('self-verification');
    });

    test('uncommitted changes remain → no SHA', () => {
      const t = selectCiJudgeTarget(round(null), {
        localHead: F,
        remoteHead: F,
        dirtyCount: 2,
      });
      expect(t).toEqual({ kind: 'unverified', sha: null });
    });

    test('git unreadable (or not supplied) → no SHA', () => {
      expect(
        selectCiJudgeTarget(round(null), { localHead: null, remoteHead: N, dirtyCount: 0 }),
      ).toEqual({ kind: 'unverified', sha: null });
      expect(selectCiJudgeTarget(round(null))).toEqual({ kind: 'unverified', sha: null });
    });
  });
});
