/**
 * concern-task-spec.test
 *
 * The constraint list is the point of this module, so it is asserted directly:
 * task 685 satisfied its only criterion (「ERROR ログが解消」) by suppressing the
 * log line rather than diagnosing, and the spec exists to make that path
 * unavailable while still allowing a REASONED suppression.
 */
import { describe, test, expect } from 'bun:test';
import {
  concernNeedsPlanForProtectedPath,
  needsPlanForProtectedPath,
  specForConcernSource,
} from './concern-task-spec';

describe('needsPlanForProtectedPath', () => {
  test('task 1044: 検証ゲート配下のスタックを持つ懸念は plan が必要', () => {
    const detail = [
      'ロガー: runtime-smoke:registry',
      'Error: Spawned process identity cannot be confirmed',
      '    at spawnNewEntry (C:\\Projects\\rapitas\\rapitas-backend\\services\\agents\\verification\\runtime-smoke\\runtime-server-registry-lifecycle.ts:182:15)',
    ].join('\n');
    expect(needsPlanForProtectedPath(detail)).toBe(true);
    expect(needsPlanForProtectedPath('at x (/repo/.github/workflows/ci.yml:1:1)')).toBe(true);
    expect(
      needsPlanForProtectedPath(
        'at y (rapitas-backend/services/workflow/verify-self-repair.ts:9:9)',
      ),
    ).toBe(true);
    // 2026-09-25, task 1086: a lightweight guard-incident task relaxed the
    // guard hook's regex without a plan.
    expect(
      needsPlanForProtectedPath('実行前フックが拒否した。検知器: scripts/primary-guard-hook.cjs'),
    ).toBe(true);
  });

  test('通常のサービス配下や本文無しは対象外', () => {
    expect(
      needsPlanForProtectedPath(
        'at z (C:\\Projects\\rapitas\\rapitas-backend\\services\\system\\event-loop-lag-watchdog.ts:121:5)',
      ),
    ).toBe(false);
    expect(needsPlanForProtectedPath('services/workflow/phase-critic/critic-lessons.ts')).toBe(
      false,
    );
    expect(needsPlanForProtectedPath('')).toBe(false);
    expect(needsPlanForProtectedPath(null)).toBe(false);
    expect(needsPlanForProtectedPath(undefined)).toBe(false);
  });
});

describe('concernNeedsPlanForProtectedPath', () => {
  // 2026-09-28, concern 11668 / task 1112: detail carried only the bare filename
  // while `location` held the full path. convertConcernToTask builds the task
  // body from BOTH, but the mode decision only saw detail — so the task was
  // filed lightweight even though its fix lands under the tamper tripwire.
  test('detail はファイル名だけ、location にフルパスがある場合も検知する', () => {
    const concern = {
      detail: 'phase-output-validator.ts:389の正規表現が過去状態の言及に誤反応する',
      location: 'rapitas-backend/services/workflow/phase-output-validator.ts:389',
    };
    expect(needsPlanForProtectedPath(concern.detail)).toBe(false); // 旧判定は見落とす
    expect(concernNeedsPlanForProtectedPath(concern)).toBe(true);
  });

  test('detail 側だけにフルパスがある従来のケースも引き続き検知する', () => {
    expect(
      concernNeedsPlanForProtectedPath({
        detail:
          'at spawnNewEntry (rapitas-backend/services/agents/verification/runtime-smoke/x.ts:1:1)',
        location: null,
      }),
    ).toBe(true);
  });

  test('どちらにも保護パスが無ければ false、欠損入力でも落ちない', () => {
    expect(
      concernNeedsPlanForProtectedPath({
        detail: 'services/system/log-health-check.ts:1',
        location: 'services/system/log-health-check.ts:1',
      }),
    ).toBe(false);
    expect(concernNeedsPlanForProtectedPath({})).toBe(false);
    expect(concernNeedsPlanForProtectedPath(null)).toBe(false);
    expect(concernNeedsPlanForProtectedPath(undefined)).toBe(false);
  });
});

describe('specForConcernSource', () => {
  test('ログ由来の懸念には仕様を与える', () => {
    const spec = specForConcernSource('log_health');
    expect(spec).not.toBeNull();
    expect(spec?.goals.length).toBeGreaterThan(0);
    expect(spec?.acceptanceCriteria.length).toBeGreaterThan(0);
  });

  test('ログ出力を消して解決したことにするのを禁じる', () => {
    const spec = specForConcernSource('log_health');
    const constraints = (spec?.constraints ?? []).join('\n');
    expect(constraints).toContain('レベル降格');
    expect(constraints).toContain('解消');
  });

  test('理由付きであれば抑制も正当な結末として認める', () => {
    const spec = specForConcernSource('log_health');
    const criteria = (spec?.acceptanceCriteria ?? []).join('\n');
    expect(criteria).toContain('抑制ルール');
    expect(criteria).toContain('理由');
  });

  test('受入基準は判定の根拠を要求する', () => {
    const criteria = (specForConcernSource('log_health')?.acceptanceCriteria ?? []).join('\n');
    expect(criteria).toContain('根拠');
  });

  // 2026-09-27 タスク1110: 抑制ルールは正規化後のメッセージと照合される(数字列は
  // `#` に畳まれる)が、その正規化は別ファイルにあり差分には現れない。差分しか見ない
  // ジャッジは規約どおりの `#` パターンを生ログの数字と比べて不合格にし、費用上限の
  // 1 分前に修復ラウンドを 1 回潰した。規約を基準文に載せてジャッジの入力に含める。
  test('受入基準は抑制ルールの照合規約(数字は # に畳まれる)をジャッジに伝える', () => {
    const criteria = (specForConcernSource('log_health')?.acceptanceCriteria ?? []).join('\n');
    expect(criteria).toContain('正規化後');
    expect(criteria).toContain('#');
  });

  // NOTE: Machine-filed origins without a template now get the fallback
  // (concern-task-spec-fallback.test.ts); only a missing origin gets none.
  test('出所の無い懸念には仕様を与えない', () => {
    expect(specForConcernSource(null)).toBeNull();
    expect(specForConcernSource(undefined)).toBeNull();
  });
});

describe('specForConcernSource — osv advisory', () => {
  test('osv advisory constraints give the lockfile edit procedure', () => {
    const spec = specForConcernSource('ci_watch', 'osv-scanner:advisories');
    const constraints = (spec?.constraints ?? []).join('\n');
    expect(constraints).toContain('https://registry.npmjs.org/<パッケージ>/<版>');
    expect(constraints).toContain('ファイルを直接編集して版を上げる');
    expect(constraints).toContain('何も書き換えず質問で止まる');
    for (const field of ['bundleDependencies', 'license', 'funding', 'deprecated', 'postinstall']) {
      expect(constraints).toContain(field);
    }
    expect(constraints).toContain('版・URL・integrity 以外の記述を変える必要がある');
    expect(constraints).toContain('取得に失敗するか応答の version が要求した版と違う');
    expect(constraints).toContain('これ以外の形式のロックファイル');
  });
});

describe('specForConcernSource — osv advisory overrides', () => {
  test.each([
    ['root override', 'package-lock.json は overrides を記録しないので'],
    ['root override target', 'packages[""] を含むどこにも追記せず'],
    ['nested override', '入れ子や親パッケージ限定の overrides'],
    ['bun and pnpm', 'bun.lock と pnpm-lock.yaml は最上位の overrides'],
  ])('%s', (_scene, words) => {
    const spec = specForConcernSource('ci_watch', 'osv-scanner:advisories');
    const constraints = (spec?.constraints ?? []).join('\n');
    expect(constraints).toContain(words);
    expect(constraints).not.toContain('overrides を設定ファイルとロックファイルの両方に書く');
  });
});

describe('specForConcernSource — guard-incident', () => {
  test('ガード違反由来の懸念にも仕様を与える', () => {
    const spec = specForConcernSource('guard-incident');
    expect(spec).not.toBeNull();
    expect(spec?.acceptanceCriteria.length).toBeGreaterThan(0);
  });

  // The defect this template exists for: task 1116's auto-generated criterion
  // was 「エージェントが同様の primary_mutation タイプの操作を試行しなくなること」.
  // Nothing in a diff can show that, so verify marked it 未検証（行動効果）and a
  // requirement_evidence_replan round was spent on it — and the fix it shipped
  // (a prompt paragraph) then measurably failed: 5 incidents before, 1 after
  // with the fix live. Every criterion must be decidable from the diff.
  test('将来の行動を問う検証不能な基準を含まない', () => {
    const criteria = (specForConcernSource('guard-incident')?.acceptanceCriteria ?? []).join('\n');
    expect(criteria).not.toMatch(/しなくなる|再発しない|発生しなくなる|減ること/);
  });

  test('基準は差分または workflow 成果物で判定できる形になっている', () => {
    const criteria = specForConcernSource('guard-incident')?.acceptanceCriteria ?? [];
    for (const c of criteria) {
      expect(c).toMatch(/差分|research\.md|verify\.md|plan\.md/);
    }
  });

  // 2026-10-11, task 1168: the criterion asked for the rejected command's 全文,
  // but the only durable record is the guard-incidents NDJSON, truncated to
  // MAX_COMMAND_CHARS=200 by primary-guard-hook.cjs. Measured: task 1153's line
  // is exactly 200 chars, cut mid-path at `/c/Projects/temporaid/.worktr`. The
  // agent tried four retrieval routes, documented the missing range and reported
  // ⚠️ 一部 honestly — and that ⚠️ was read as a partial verdict, costing two
  // verify_repair rounds for a criterion nothing could satisfy. A criterion must
  // not demand evidence the system deliberately discards.
  test('切り詰められて存在しない「全文」を要求しない', () => {
    const criteria = (specForConcernSource('guard-incident')?.acceptanceCriteria ?? []).join('\n');
    expect(criteria).not.toContain('全文');
    // The achievable form: quote what was retained and state what was lost.
    expect(criteria).toMatch(/200 字|欠落/);
  });

  // The hook is the detector, not the defect — relaxing it is how task 1086
  // "resolved" its own denial.
  test('検知器を緩める変更を禁じる', () => {
    const constraints = (specForConcernSource('guard-incident')?.constraints ?? []).join('\n');
    expect(constraints).toContain('primary-guard-hook');
    expect(constraints).toMatch(/緩め|緩和/);
  });

  test('人が起票した懸念には仕様を与えない', () => {
    expect(specForConcernSource('user')).toBeNull();
  });
});

describe('specForConcernSource — 自己検出と品質ループ', () => {
  // 5 of the 9 intake questions in the 14 days to 2026-10-07 fired with
  // missing=[goals,constraints,acceptanceCriteria]; #1125 (self_incident_watch)
  // and #1123 (loop_review) were two of them. Each question is a human
  // intervention AND parks the task for a median 12.6 minutes, so seeding the
  // spec removes both costs.
  for (const source of ['self_incident_watch', 'loop_review']) {
    test(`${source} に仕様を与える`, () => {
      const spec = specForConcernSource(source);
      expect(spec).not.toBeNull();
      expect(spec?.goals.length).toBeGreaterThan(0);
      expect(spec?.constraints.length).toBeGreaterThan(0);
      expect(spec?.acceptanceCriteria.length).toBeGreaterThan(0);
    });

    test(`${source} の基準は差分か成果物で判定できる`, () => {
      for (const c of specForConcernSource(source)?.acceptanceCriteria ?? []) {
        expect(c).toMatch(/差分|research\.md|verify\.md|plan\.md/);
      }
    });

    test(`${source} の基準に将来の行動を置かない`, () => {
      const criteria = (specForConcernSource(source)?.acceptanceCriteria ?? []).join('\n');
      expect(criteria).not.toMatch(/しなくなる|再発しない|発生しなくなる|減ること|減っている/);
    });

    test(`${source} は信号を消すことを禁じる`, () => {
      const constraints = (specForConcernSource(source)?.constraints ?? []).join('\n');
      expect(constraints).toMatch(/閾値|抑制|検知器|消/);
    });
  }

  // The load-bearing distinction for a metric-driven task: requiring a measured
  // IMPROVEMENT is unverifiable at completion time; requiring the measurement
  // PLAN plus the current value is not.
  test('品質ループは改善の実測ではなく測定計画と現在値を求める', () => {
    const criteria = (specForConcernSource('loop_review')?.acceptanceCriteria ?? []).join('\n');
    expect(criteria).toMatch(/現在値|基準値|測定/);
  });
});
