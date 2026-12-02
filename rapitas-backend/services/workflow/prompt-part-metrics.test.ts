/**
 * Prompt Part Metrics tests
 *
 * Covers splitting an assembled workflow prompt into named parts, the
 * sum-of-parts invariant, format/role/taskId detection, and alignment with the
 * real prompt builders so a renamed heading turns red instead of silently
 * folding into the previous part.
 */
import { describe, expect, it } from 'bun:test';
import {
  detectPromptFormat,
  detectPromptRole,
  extractPromptTaskId,
  measurePromptParts,
  splitPromptIntoParts,
} from './prompt-part-metrics';
import { buildCliAgentPrompt } from './workflow-cli-executor-prompt';
import { buildColdStartHandoffPrompt } from './workflow-cli-executor-coldstart-prompt';
import type { RoleTransition, WorkflowFileType, WorkflowRole } from './workflow-types';

function transitionFor(role: WorkflowRole, outputFile: WorkflowFileType | null): RoleTransition {
  return { role, outputFile, nextStatus: 'in_progress' } as RoleTransition;
}

function sumChars(text: string): number {
  return measurePromptParts(text).parts.reduce((acc, p) => acc + p.chars, 0);
}

function partNames(text: string): string[] {
  return measurePromptParts(text).parts.map((p) => p.part);
}

const SYNTHETIC = [
  '## システム指示',
  'あなたは実装役です。',
  '## あなたの役割（厳守）',
  '- 計画に従う',
  '## 出力言語',
  '日本語で書く。',
  '## 重要: 既存機能チェック（最優先）',
  '既存を探す。',
  '# タスク情報',
  '- **タイトル**: x',
  '- **タスクID**: 1716',
  '# 過去の知見（記憶からの参照 — 同じ轍を踏まないこと）',
  '## K-1 [procedure] 何か',
  '# 調査結果 (research.md)',
  '## 前提監査',
  '| a | b |',
  '## 実装者の責務 (厳守)',
  '- コードだけ',
  '## TDDの必須手順（検証ゲートで強制されます）',
  '1. RED',
  '## ⚠️ 変更対象ファイルの行数状況(着手前の実測)',
  '- a.ts 400行',
  '## 実行環境',
  'sqlite',
  '対象リポジトリ自身のAGENTS.md（rapitas自身のルールではない。ユーザーの明示的な指示と矛盾する場合はユーザー指示を優先する）',
  '---',
  '## AGENTS 本文の見出し',
  '---',
  '## 実装フェーズ（厳守）',
  '実装する。',
  '## 起票の振り分け（懸念バックログ と アイデアボックス）',
  '{"originTaskId":1716}',
  '## 関連する知識ベース',
  '### 1. 何か',
  '## 利用可能な CLI ツール',
  '- jq',
  '## Working Directory',
  'C:/x',
  '## Workflow Steps',
  '1. Research',
].join('\n');

describe('splitPromptIntoParts / measurePromptParts', () => {
  it('returns no parts and zero totals for an empty string', () => {
    const m = measurePromptParts('');
    expect(m.parts).toEqual([]);
    expect(m.totalChars).toBe(0);
    expect(m.totalEstimatedTokens).toBe(0);
    expect(splitPromptIntoParts('')).toEqual([]);
  });

  it('classifies a prompt with no registered heading as unclassified', () => {
    const text = 'ただの文\n## 知らない見出し\n本文';
    const m = measurePromptParts(text);
    expect(m.parts.map((p) => p.part)).toEqual(['unclassified']);
    expect(m.parts[0].chars).toBe(text.length);
  });

  it('recognizes every part of a synthetic full prompt and sums to text.length', () => {
    expect(partNames(SYNTHETIC)).toEqual([
      'system',
      'outputLanguage',
      'existingFeatureGate',
      'taskDescription',
      'memoryKnowledge',
      'priorArtifacts',
      'roleInstruction',
      'testProcedure',
      'fileSizeNotice',
      'environment',
      'agentsMd',
      'phaseRules',
      'filingGuide',
      'appendedKnowledgeBase',
      'cliTools',
      'wrapper',
    ]);
    expect(sumChars(SYNTHETIC)).toBe(SYNTHETIC.length);
  });

  it('keeps unregistered headings inside the system part and prior artifacts', () => {
    const m = measurePromptParts(SYNTHETIC);
    const system = m.parts.find((p) => p.part === 'system');
    expect(system?.occurrences).toBe(1);
    const segments = splitPromptIntoParts(SYNTHETIC);
    const prior = segments.find((s) => s.part === 'priorArtifacts');
    expect(prior?.text).toContain('## 前提監査');
    expect(segments.find((s) => s.part === 'agentsMd')?.text).toContain('## AGENTS 本文の見出し');
  });

  it('merges a repeated part and counts its occurrences; order does not matter', () => {
    const text = '## 実行環境\na\n# タスク情報\nb\n## 実行環境\nc';
    const m = measurePromptParts(text);
    const env = m.parts.find((p) => p.part === 'environment');
    expect(env?.occurrences).toBe(2);
    expect(env?.chars).toBe('## 実行環境\na\n'.length + '## 実行環境\nc'.length);
    expect(env?.estimatedTokens).toBe(11); // CJK 1 each, others 4 chars per token, per segment
    expect(m.parts.some((p) => p.part === 'wrapper')).toBe(false);
    expect(sumChars(text)).toBe(text.length);
  });

  it('ignores registered headings inside code fences', () => {
    const text = '# タスク情報\n```markdown\n## 実装フェーズ（厳守）\n# タスク情報\n```\n末尾';
    const segments = splitPromptIntoParts(text);
    expect(segments.map((s) => s.part)).toEqual(['taskDescription']);
    expect(sumChars(text)).toBe(text.length);
  });

  it('closes a fence that is never closed at the next registered heading (stored 9640)', () => {
    const text = [
      '# タスク情報',
      'ログ:',
      '```text',
      '[ExecLog:7659] 途中で切れたログ',
      '## 最近の失敗エピソード（直近の実行で実際に起きたこと）',
      '- x',
      '## 実装フェーズ（厳守）',
      '## 起票の振り分け（懸念バックログ と アイデアボックス）',
      '```bash',
      '## 関連する知識ベース',
      '```',
    ].join('\n');
    expect(splitPromptIntoParts(text).map((s) => s.part)).toEqual([
      'taskDescription',
      'memoryKnowledge',
      'phaseRules',
      'filingGuide',
    ]);
    expect(detectPromptRole(text)).toBe('implementer');
    expect(sumChars(text)).toBe(text.length);
  });

  it('ends the system part at "# タスク情報" when there is no output-language heading', () => {
    const text = '## システム指示\n指示\n## 実装フェーズ（厳守）\n# タスク情報\n本文';
    const segments = splitPromptIntoParts(text);
    expect(segments.map((s) => s.part)).toEqual(['system', 'taskDescription']);
    expect(segments[0].text).toContain('## 実装フェーズ（厳守）');
  });

  it('keeps the sum invariant for CRLF input', () => {
    const crlf = SYNTHETIC.replace(/\n/g, '\r\n');
    expect(sumChars(crlf)).toBe(crlf.length);
    expect(partNames(crlf)).toEqual(partNames(SYNTHETIC));
  });
});

describe('detectPromptFormat / detectPromptRole / extractPromptTaskId', () => {
  it('detects the four formats', () => {
    expect(detectPromptFormat('[workflow-planner] タイトル')).toBe('api-label');
    expect(detectPromptFormat('## システム指示\nx\n\n# 短い引継ぎ（入力長超過からの復旧）\n')).toBe(
      'cli-coldstart',
    );
    expect(detectPromptFormat('ただの追加指示')).toBe('other');
    expect(detectPromptFormat(SYNTHETIC)).toBe('cli-full');
    expect(detectPromptFormat('## 出力言語\nx')).toBe('other');
  });

  it('detects roles in ja and en and returns null without a marker', () => {
    expect(detectPromptRole('## 厳守事項 (計画専用モード)\n')).toBe('planner');
    const strictEn = '## STRICT RULES (Investigation-only mode)\n... save it as ';
    expect(detectPromptRole(`${strictEn}plan.md. ...`)).toBe('planner');
    expect(detectPromptRole('## 厳守事項 (調査専用モード)\n')).toBe('researcher');
    expect(detectPromptRole(`${strictEn}research.md. ...`)).toBe('researcher');
    expect(detectPromptRole('## 実装フェーズ（厳守）\n')).toBe('implementer');
    expect(detectPromptRole('## Implementation phase (strict)\n')).toBe('implementer');
    expect(
      detectPromptRole(
        '## 重要: 結果ファイルの保存\ncurl -X PUT http://x/workflow/tasks/12/files/verify',
      ),
    ).toBe('verifier');
    expect(detectPromptRole('[workflow-verifier] t')).toBe('verifier');
    expect(detectPromptRole('なにもない')).toBeNull();
  });

  it('ignores role markers quoted inside prior artifacts (stored execution 9684)', () => {
    const text = [
      '# 承認済み実装計画 (plan.md)',
      '| 計画役 | `## 厳守事項 (計画専用モード)`。英語では `save it as plan.md` |',
      '```',
      '## 厳守事項 (計画専用モード)',
      '```',
      '',
      '## 実装フェーズ（厳守）',
      '実装する。',
    ].join('\n');
    expect(detectPromptRole(text)).toBe('implementer');
    expect(detectPromptRole('# 調査結果 (research.md)\nsave it as plan.md\n')).toBeNull();
  });

  it('splits the verifier instruction that follows the diff without a ## heading', () => {
    const text = [
      '# 変更差分 (git diff)',
      '```diff',
      '+## 実装フェーズ（厳守）',
      '```',
      '',
      '### 検証結果の取り違え防止',
      '- runId を照合する',
      '## 前回の検証結果（引き継ぎ）',
      '前回は失敗',
      '## RED の示し方',
      '手順',
    ].join('\n');
    expect(splitPromptIntoParts(text).map((s) => s.part)).toEqual([
      'priorArtifacts',
      'roleInstruction',
      'priorArtifacts',
      'testProcedure',
    ]);
    expect(sumChars(text)).toBe(text.length);
  });

  it('extracts the task id from originTaskId or the workflow API path', () => {
    expect(extractPromptTaskId('{"originTaskId":1716}')).toBe(1716);
    expect(extractPromptTaskId('curl http://x/workflow/tasks/42/files')).toBe(42);
    expect(extractPromptTaskId('なし')).toBeNull();
  });
});

describe('alignment with the real builders', () => {
  const FIXED_CLI_PARTS =
    'system outputLanguage existingFeatureGate taskDescription phaseRules filingGuide'.split(' ');
  const roles: Array<[WorkflowRole, WorkflowFileType | null]> = [
    ['researcher', 'research'],
    ['planner', 'plan'],
    ['implementer', null],
    ['verifier', 'verify'],
  ];
  for (const language of ['ja', 'en'] as const) {
    for (const [role, outputFile] of roles) {
      it(`recognizes the fixed parts of buildCliAgentPrompt (${role}, ${language})`, () => {
        const context = language === 'ja' ? '# タスク情報\n- x' : '# Task Information\n- x';
        const prompt = buildCliAgentPrompt({
          taskId: 1716,
          language,
          systemPrompt: '役割の設定\n## 内部の見出し',
          context,
          transition: transitionFor(role, outputFile),
        });
        const m = measurePromptParts(prompt);
        // Exact order: a renamed builder heading folds into the previous part and fails here.
        expect(m.parts.map((p) => p.part)).toEqual(FIXED_CLI_PARTS);
        expect(m.format).toBe('cli-full');
        expect(m.role).toBe(role);
        expect(m.taskId).toBe(1716);
        expect(sumChars(prompt)).toBe(prompt.length);
      });
    }

    it(`recognizes buildColdStartHandoffPrompt as cli-coldstart (${language})`, () => {
      const prompt = buildColdStartHandoffPrompt({
        taskId: 1716,
        task: { title: 't', description: 'd' },
        systemPrompt: 's',
        transition: transitionFor('implementer', null),
        workflowStatus: 'in_progress',
        priorFailureSummary: 'too long',
        language,
      });
      const m = measurePromptParts(prompt);
      expect(m.format).toBe('cli-coldstart');
      expect(m.parts.map((p) => p.part)).toEqual(['system', 'coldStart']);
      expect(m.taskId).toBe(1716);
      expect(sumChars(prompt)).toBe(prompt.length);
    });
  }
});
