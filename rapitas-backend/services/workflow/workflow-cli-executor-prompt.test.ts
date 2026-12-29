/**
 * workflow-cli-executor-prompt テスト
 *
 * buildCliAgentPrompt への AGENTS.md 注入部分のみを対象とする単体テスト。
 * 既存の後方互換（agentsMd未指定）、investigation/implementationの文言分岐、
 * 警告文言の注入を検証する。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildCliAgentPrompt } from './workflow-cli-executor-prompt';
import { readAgentsMdConstraints } from './workflow-agents-md-context';
import type { RoleTransition } from './workflow-types';

const baseParams = {
  taskId: 892,
  language: 'ja' as const,
  systemPrompt: '',
  context: '',
};

function transitionFor(
  role: RoleTransition['role'],
  outputFile: RoleTransition['outputFile'],
): RoleTransition {
  return { role, outputFile, nextStatus: 'in_progress' };
}

describe('buildCliAgentPrompt — AGENTS.md注入', () => {
  it('agentsMd未指定なら従来通りセクションを注入しない（後方互換）', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('implementer', null),
    });
    expect(prompt).not.toContain('対象リポジトリ自身のAGENTS.md');
  });

  it('researcherロールでは投資フェーズ文言（実行不要）を含む', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('researcher', 'research'),
      agentsMd: { content: 'スキーマ変更禁止', truncated: false, readError: null },
    });
    expect(prompt).toContain('対象リポジトリ自身のAGENTS.md');
    expect(prompt).toContain('実行不要');
    expect(prompt).toContain('スキーマ変更禁止');
  });

  it('implementerロールでは実装フェーズ文言（違反しないこと）を含む', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('implementer', null),
      agentsMd: { content: 'スキーマ変更禁止', truncated: false, readError: null },
    });
    expect(prompt).toContain('違反しないこと');
    expect(prompt).toContain('質問として差し戻す');
  });

  it('readErrorが非nullなら⚠️警告セクションを含む', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('implementer', null),
      agentsMd: { content: null, truncated: false, readError: 'EACCES' },
    });
    expect(prompt).toContain('⚠️');
    expect(prompt).toContain('EACCES');
  });

  it('AGENTS.mdが不在（content:null, readError:null）ならセクションを注入しない', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('implementer', null),
      agentsMd: { content: null, truncated: false, readError: null },
    });
    expect(prompt).not.toContain('対象リポジトリ自身のAGENTS.md');
  });
});

describe('buildCliAgentPrompt — 新規依存が必要になった実装者への案内 (task 1215)', () => {
  it('ja: worktree での install/add 禁止と verify への記録手順を実装者にだけ示す', () => {
    const impl = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('implementer', null),
    });
    expect(impl).toContain('worktree では install / add をしないこと');
    expect(impl).toContain('pnpm add');
    expect(impl).toContain('不足パッケージ名・版・必要な理由');
    const research = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('researcher', 'research'),
    });
    expect(research).not.toContain('worktree では install / add をしないこと');
  });

  it('en: tells the implementer to record the missing package instead of installing', () => {
    const impl = buildCliAgentPrompt({
      ...baseParams,
      language: 'en' as const,
      transition: transitionFor('implementer', null),
    });
    expect(impl).toContain('do not install/add it in the worktree');
    expect(impl).toContain('package name, version, and why it is needed');
  });
});

describe('buildCliAgentPrompt — 実行役別の AGENTS.md 注入', () => {
  const MARK = '対象リポジトリ自身のAGENTS.md';
  function build(agentType: string | undefined, withClaudeMd: boolean): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'cli-prompt-'));
    try {
      writeFileSync(path.join(dir, 'AGENTS.md'), 'RULE_X');
      if (withClaudeMd) writeFileSync(path.join(dir, 'CLAUDE.md'), 'c');
      return buildCliAgentPrompt({
        ...baseParams,
        transition: transitionFor('implementer', null),
        agentsMd: readAgentsMdConstraints(dir, agentType),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('claude-code + CLAUDE.md ありでは節を入れない', () => {
    expect(build('claude-code', true)).not.toContain(MARK);
  });
  it('claude-code + CLAUDE.md なしでは節を入れる', () => {
    expect(build('claude-code', false)).toContain(MARK);
  });
  it.each(['codex', 'gemini', 'custom', 'unknown-agent', undefined])(
    '%s では CLAUDE.md があっても節を入れる',
    (t) => {
      expect(build(t, true)).toContain('RULE_X');
    },
  );
});

describe('buildCliAgentPrompt — worktreeReady（準備済みの文面）', () => {
  it('worktreeReady=true なら準備済みの文面が入る', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      transition: transitionFor('implementer', null),
      worktreeReady: true,
    });
    expect(prompt).toContain('作業場所の準備は済んでいます');
  });

  it('prompt is unchanged when worktreeReady is absent', () => {
    const t = transitionFor('verifier', null);
    const without = buildCliAgentPrompt({ ...baseParams, transition: t });
    const off = buildCliAgentPrompt({ ...baseParams, transition: t, worktreeReady: false });
    expect(off).toBe(without);
    expect(without).not.toContain('作業場所の準備は済んでいます');
  });

  it('英語でも固定の文面が入る', () => {
    const prompt = buildCliAgentPrompt({
      ...baseParams,
      language: 'en',
      transition: transitionFor('implementer', null),
      worktreeReady: true,
    });
    expect(prompt).toContain('Worktree setup is already done');
  });
});
