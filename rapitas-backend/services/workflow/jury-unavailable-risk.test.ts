/**
 * jury-unavailable-risk テスト
 *
 * When the jury cannot decide, the risk call uses evidence (the diff's paths,
 * research.md's リスク判定, plan.md's declared files) before any keyword guess.
 */
import { describe, test, expect, mock } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as riskModule from './jury-unavailable-risk';

const { resolveJuryUnavailableRisk } = riskModule;
const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

// Only the production-entry test below reaches these; no real DB is touched.
mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: async () => null },
    timelineEvent: { findMany: async () => [] },
    workflowTransition: { findMany: async () => [] },
  },
}));
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  resolveWorkflowDir: async () => null,
}));
mock.module('../memory/timeline', () => ({
  queryEvents: async () => ({ events: [] }),
}));

const LOW_RESEARCH = '## リスク判定\nリスク: 低\n対象領域: なし\n根拠: 表示だけ\n';
const HIGH_RESEARCH = '## リスク判定\nリスク: 高\n対象領域: 認証\n根拠: auth-guard.ts を変更\n';

describe('resolveJuryUnavailableRisk', () => {
  test('差分が危険なパス（スキーマ・認証）を変えていれば高リスク', () => {
    const r = resolveJuryUnavailableRisk({
      changedFiles: ['rapitas-backend/prisma/schema/core.prisma', 'src/a.ts'],
      researchContent: LOW_RESEARCH,
      title: 'ラベルの文言を直す',
    });
    expect(r.high).toBe(true);
    expect(r.source).toBe('diff_paths');
    expect(r.files).toEqual(['rapitas-backend/prisma/schema/core.prisma']);
  });

  test('調査のリスク判定が高なら高リスク', () => {
    const r = resolveJuryUnavailableRisk({
      changedFiles: ['src/a.ts'],
      researchContent: HIGH_RESEARCH,
      title: 'x',
    });
    expect(r).toMatchObject({ high: true, source: 'research_verdict' });
  });

  test('タイトルに認証の語があっても、根拠（調査が低・差分が安全）があれば低リスク', () => {
    const r = resolveJuryUnavailableRisk({
      changedFiles: ['src/components/LoginHint.tsx'],
      researchContent: LOW_RESEARCH,
      title: 'ログイン画面のヒント文言を直す',
      description: 'auth には触れない',
    });
    expect(r).toMatchObject({ high: false, source: 'evidence_clear' });
  });

  test('根拠が何も無いときだけキーワード判定に落ちる', () => {
    const r = resolveJuryUnavailableRisk({ title: '決済の再試行を直す' });
    expect(r).toMatchObject({ high: true, source: 'keyword_fallback' });
    expect(resolveJuryUnavailableRisk({ title: '文言修正' })).toMatchObject({
      high: false,
      source: 'keyword_fallback',
    });
  });
});

/** Judge a diff whose research verdict is low, so only the paths can raise it. */
const judge = (changedFiles: string[]) =>
  resolveJuryUnavailableRisk({ changedFiles, researchContent: LOW_RESEARCH, title: '文言修正' });

describe('resolveJuryUnavailableRisk: プロセス停止の仕組み', () => {
  test('差分が空・未指定なら停止関連の判定は発火しない', () => {
    for (const changedFiles of [[], null, undefined]) {
      const r = resolveJuryUnavailableRisk({ changedFiles, researchContent: LOW_RESEARCH });
      expect(r).toMatchObject({ high: false, source: 'evidence_clear' });
      expect(
        resolveJuryUnavailableRisk({ changedFiles, researchContent: HIGH_RESEARCH }),
      ).toMatchObject({ high: true, source: 'research_verdict' });
    }
  });

  test('scripts/process-kill 配下の差分は高リスク', () => {
    const file = 'scripts/process-kill/decide/protection.cjs';
    expect(judge([file])).toMatchObject({ high: true, source: 'diff_paths', files: [file] });
  });

  test('バックエンドの停止の仕組みと拒否フックは高リスク', () => {
    for (const file of [
      'rapitas-backend/services/agents/process-kill/kill-policy.ts',
      'scripts/primary-guard-hook.cjs',
    ]) {
      expect(judge([file])).toMatchObject({ high: true, source: 'diff_paths', files: [file] });
    }
  });

  test('検証コマンドのフックだけの差分は高リスクにならない', () => {
    expect(judge(['scripts/verification-command-hook.cjs'])).toMatchObject({
      high: false,
      source: 'evidence_clear',
    });
  });

  test('似た名前のパスは高リスクにならない', () => {
    for (const file of [
      'scripts/process-kill-notes.md',
      'scripts/primary-guard-hook.test.cjs',
      'docs/scripts/process-kill/a.md',
    ]) {
      expect(judge([file])).toMatchObject({ high: false, source: 'evidence_clear' });
    }
  });

  test('混在する差分では停止関連のパスだけを記録する', () => {
    const r = judge(['src/a.ts', 'scripts/process-kill/index.cjs', 'docs/b.md']);
    expect(r).toMatchObject({ high: true, source: 'diff_paths' });
    expect(r.files).toEqual(['scripts/process-kill/index.cjs']);
  });

  test('区切り文字と大文字小文字の違いを吸収する', () => {
    for (const file of [
      'scripts\\process-kill\\decide\\protection.cjs',
      'Scripts/Process-Kill/Decide/Protection.cjs',
      'Rapitas-Backend\\Services\\System\\Owner-Watch.ts',
    ]) {
      expect(judge([file])).toMatchObject({ high: true, source: 'diff_paths', files: [file] });
    }
  });

  // A renamed or split file would otherwise drop out of the list silently.
  test('停止関連の一覧は実在する小文字のパスで、すべて高リスクになる', () => {
    const { PROCESS_STOP_DIRS, PROCESS_STOP_FILES } = riskModule;
    expect(PROCESS_STOP_DIRS.length).toBeGreaterThan(0);
    expect(PROCESS_STOP_FILES.length).toBeGreaterThan(0);
    for (const dir of PROCESS_STOP_DIRS) {
      expect(dir.endsWith('/')).toBe(true);
      expect(statSync(join(REPO_ROOT, dir)).isDirectory()).toBe(true);
      expect(judge([`${dir}nested/any.ts`])).toMatchObject({ high: true, source: 'diff_paths' });
    }
    for (const file of PROCESS_STOP_FILES) {
      expect({ file, exists: existsSync(join(REPO_ROOT, file)) }).toEqual({ file, exists: true });
      expect(judge([file]).high).toBe(true);
    }
    for (const entry of [...PROCESS_STOP_DIRS, ...PROCESS_STOP_FILES]) {
      expect(entry).toBe(entry.toLowerCase());
    }
  });
});

describe('レビュー不成立の入口', () => {
  test('停止関連の差分はレビュー不成立で人の判断待ちになる', async () => {
    const { decideUnavailableJury } =
      await import('../agents/verification/jury-unavailable-outcome');
    const r = await decideUnavailableJury(
      {
        taskId: 1,
        changedFiles: ['scripts/process-kill/decide/protection.cjs'],
        planContent: '',
        title: '文言修正',
        description: '',
      },
      { verdict: 'unknown', severity: 0, reasons: [] },
    );
    expect(r.verdict).toBe('hold');
    // 'hold' also comes from open findings; the reason tells the two apart.
    expect(r.awaitingHuman?.reason).toBe('jury_unavailable_high_risk');
  });
});
