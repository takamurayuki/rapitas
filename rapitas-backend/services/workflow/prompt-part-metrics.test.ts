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
import { buildAgentsMdSection } from './workflow-agents-md-context';
import { buildImplementerConstraints } from './workflow-implementer-constraints-prompt';
import {
  buildDependencyChangeGuidance,
  buildPrismaOperationGuidance,
  buildTddProtocolSection,
} from './workflow-implementer-context';
import { REPORT_STYLE_RULE } from './workflow-style-rule';
import {
  QUESTION_FORMAT_GUIDANCE_EN,
  QUESTION_FORMAT_GUIDANCE_JA,
} from './workflow-question-format-guidance';
import { verificationEvidencePrompt } from './workflow-verification-evidence-prompt';
import { liveProcessGuidance } from './live-process-guidance';
import { researchModeDirective } from './workflow-mode-directives';
import { plannerRedEvidenceGuidance } from './red-evidence-guidance';
import { renderLessonsSection } from './phase-critic/critic-lessons';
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
  '## システム指示\nあなたは実装役です。',
  '## あなたの役割（厳守）\n- 計画に従う',
  '## 出力言語\n日本語で書く。',
  '## 重要: 既存機能チェック（最優先）\n既存を探す。',
  '# タスク情報\n- **タイトル**: x',
  '- **タスクID**: 1716\n# 過去の知見（記憶からの参照 — 同じ轍を踏まないこと）',
  '## K-1 [procedure] 何か\n# 調査結果 (research.md)',
  '## 前提監査\n| a | b |',
  '## 実装者の責務 (厳守)\n- コードだけ',
  '## TDDの必須手順（検証ゲートで強制されます）\n1. RED',
  '## ⚠️ 変更対象ファイルの行数状況(着手前の実測)\n- a.ts 400行',
  '## 実行環境\nsqlite',
  '対象リポジトリ自身のAGENTS.md（rapitas自身のルールではない。ユーザーの明示的な指示と矛盾する場合はユーザー指示を優先する）\n---',
  '## AGENTS 本文の見出し\n---',
  '## 実装フェーズ（厳守）\n実装する。',
  '## 起票の振り分け（懸念バックログ と アイデアボックス）\n{"originTaskId":1716}',
  '## 関連する知識ベース\n### 1. 何か',
  '## 利用可能な CLI ツール\n- jq',
  '## Working Directory\nC:/x',
  '## Workflow Steps\n1. Research',
].join('\n');

describe('splitPromptIntoParts / measurePromptParts', () => {
  it('returns no parts and zero totals for an empty string or no heading', () => {
    const m = measurePromptParts('');
    expect(m.parts).toEqual([]);
    expect(m.totalChars).toBe(0);
    expect(m.totalEstimatedTokens).toBe(0);
    expect(splitPromptIntoParts('')).toEqual([]);
    // No registered heading at all: the whole text is unclassified.
    const text = 'ただの文\n## 知らない見出し\n本文';
    expect(measurePromptParts(text).parts).toEqual([
      expect.objectContaining({ part: 'unclassified', chars: text.length }),
    ]);
  });

  it('recognizes every part of a synthetic full prompt and sums to text.length', () => {
    const all =
      'system outputLanguage existingFeatureGate taskDescription memoryKnowledge priorArtifacts roleInstruction testProcedure fileSizeNotice environment agentsMd phaseRules filingGuide appendedKnowledgeBase cliTools wrapper';
    expect(partNames(SYNTHETIC)).toEqual(all.split(' '));
    expect(sumChars(SYNTHETIC)).toBe(SYNTHETIC.length);
    const crlf = SYNTHETIC.replace(/\n/g, '\r\n');
    expect(sumChars(crlf)).toBe(crlf.length);
    expect(partNames(crlf)).toEqual(partNames(SYNTHETIC));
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
    const adjacent = measurePromptParts('## 実行環境\na\n## 実行環境\nb').parts;
    expect(adjacent).toEqual([expect.objectContaining({ part: 'environment', occurrences: 2 })]);
  });

  it('ignores headings quoted inside code fences next to the real top-level ones', () => {
    const quote = '# タスク情報\n```markdown\n## 実装フェーズ（厳守）\n# タスク情報\n```\n末尾';
    const text = `${quote}\n## 実装フェーズ（厳守）`;
    const segments = splitPromptIntoParts(text);
    expect(segments.map((s) => s.part)).toEqual(['taskDescription', 'phaseRules']);
    expect(sumChars(text)).toBe(text.length);
    // The closed quote is the only copy of the anchor, so it stays quoted.
    expect(partNames(quote)).toEqual(['taskDescription']);
    expect(detectPromptRole(quote)).toBeNull();
  });

  it('closes a fence that is never closed at the next registered heading (stored 9640)', () => {
    const text =
      '# タスク情報\nログ:\n```text\n[ExecLog:7659] 途中で切れたログ\n' +
      '## 最近の失敗エピソード（直近の実行で実際に起きたこと）\n- x\n## 実装フェーズ（厳守）\n' +
      '## 起票の振り分け（懸念バックログ と アイデアボックス）\n```bash\n## 関連する知識ベース\n```';
    const parts = 'taskDescription memoryKnowledge phaseRules filingGuide';
    expect(splitPromptIntoParts(text).map((s) => s.part)).toEqual(parts.split(' '));
    expect(detectPromptRole(text)).toBe('implementer');
    expect(sumChars(text)).toBe(text.length);
  });

  it('keeps a closed fence closed when an unclosed fence follows it', () => {
    const text =
      '# タスク情報\n```markdown\n## 実装フェーズ（厳守）\n```\n## 実行環境\n```text\n切れたログ';
    const tail =
      '\n## 実装フェーズ（厳守）\n## 起票の振り分け（懸念バックログ と アイデアボックス）';
    const parts = 'taskDescription environment phaseRules filingGuide';
    expect(partNames(text + tail)).toEqual(parts.split(' '));
    const quoted = '```\n# 短い引継ぎ（入力長超過からの復旧）\n```\n## 出力言語\n"originTaskId":1';
    expect(detectPromptFormat(quoted)).toBe('cli-full');
  });

  it('nests a fence with an info string inside an open fence (stored 8485)', () => {
    const system = '## システム指示\n```markdown\n## 例\n```text\nx\n```\n## 品質基準\n```\n';
    const text = `${system}## 出力言語\n日本語\n# タスク情報\n\`\`\`\nログ\n\`\`\`\n"originTaskId":1`;
    expect(detectPromptFormat(text)).toBe('cli-full');
    expect(partNames(text)).toEqual(['system', 'outputLanguage', 'taskDescription']);
  });

  it('falls back when nesting would hide a top-level anchor (stored 9595)', () => {
    const logs = '# タスク情報\n```text\nlog1\n```text\nlog2\n## 実装フェーズ（厳守）\n';
    const text = `## 出力言語\nx\n${logs}\`\`\`\na\n\`\`\`\n\`\`\`\nb\n\`\`\`\n## 起票の振り分け\n"originTaskId":1`;
    const parts = 'outputLanguage taskDescription phaseRules filingGuide';
    expect(partNames(text)).toEqual(parts.split(' '));
    expect(detectPromptRole(text)).toBe('implementer');
  });

  it('ends the system part at "# タスク情報" when there is no output-language heading', () => {
    const text = '## システム指示\n指示\n## 実装フェーズ（厳守）\n# タスク情報\n本文';
    const segments = splitPromptIntoParts(text);
    expect(segments.map((s) => s.part)).toEqual(['system', 'taskDescription']);
    expect(segments[0].text).toContain('## 実装フェーズ（厳守）');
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
    const save = '## 重要: 結果ファイルの保存\ncurl -X PUT http://x/workflow/tasks/12/files/verify';
    expect(detectPromptRole(save)).toBe('verifier');
    expect(detectPromptRole('[workflow-verifier] t')).toBe('verifier');
    expect(detectPromptRole('なにもない')).toBeNull();
  });

  it('ignores role markers quoted inside prior artifacts (stored execution 9684)', () => {
    const text =
      '# 承認済み実装計画 (plan.md)\n| 計画役 | `## 厳守事項 (計画専用モード)`。英語では `save it as plan.md` |\n' +
      '```\n## 厳守事項 (計画専用モード)\n```\n\n## 実装フェーズ（厳守）\n実装する。';
    expect(detectPromptRole(text)).toBe('implementer');
    expect(detectPromptRole('# 調査結果 (research.md)\nsave it as plan.md\n')).toBeNull();
  });

  it('splits the verifier instruction that follows the diff without a ## heading', () => {
    const text =
      '# 変更差分 (git diff)\n```diff\n+## 実装フェーズ（厳守）\n```\n\n### 検証結果の取り違え防止\n' +
      '- runId を照合する\n## 前回の検証結果（引き継ぎ）\n前回は失敗\n## RED の示し方\n手順';
    const parts = 'priorArtifacts roleInstruction priorArtifacts testProcedure';
    expect(splitPromptIntoParts(text).map((s) => s.part)).toEqual(parts.split(' '));
    expect(sumChars(text)).toBe(text.length);
  });

  it('extracts the task id from originTaskId or the workflow API path', () => {
    expect(extractPromptTaskId('{"originTaskId":1716}')).toBe(1716);
    expect(extractPromptTaskId('curl http://x/workflow/tasks/42/files')).toBe(42);
    expect(extractPromptTaskId('なし')).toBeNull();
    const quoted = '# タスク情報\n{"originTaskId":42}\n## 起票の振り分け\n{"originTaskId":7}';
    expect(extractPromptTaskId(quoted)).toBe(7);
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
        const head = language === 'ja' ? '# タスク情報' : '# Task Information';
        const context = `${head}\n\`\`\`json\n{"originTaskId":42}\n\`\`\``; // quoted id must not win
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

    it(`assigns the role-context builder sections to their parts (${language})`, async () => {
      const agentsMd = { content: 'c', truncated: false, readError: null };
      const cases: Array<[string, string]> = [
        [buildImplementerConstraints(1716, language), 'roleInstruction'],
        [buildDependencyChangeGuidance(language), 'roleInstruction'],
        [buildPrismaOperationGuidance(language), 'roleInstruction'],
        [REPORT_STYLE_RULE[language], 'roleInstruction'],
        [
          language === 'ja' ? QUESTION_FORMAT_GUIDANCE_JA : QUESTION_FORMAT_GUIDANCE_EN,
          'roleInstruction',
        ],
        [verificationEvidencePrompt(language), 'roleInstruction'],
        [liveProcessGuidance('planner', language), 'roleInstruction'],
        [researchModeDirective('lightweight', language), 'roleInstruction'],
        [plannerRedEvidenceGuidance(language), 'testProcedure'],
        [await buildTddProtocolSection('Add a new export feature', language), 'testProcedure'],
        [await buildTddProtocolSection('Fix the crash bug', language), 'testProcedure'],
        [renderLessonsSection(['x'], 'research', language), 'memoryKnowledge'],
        [buildAgentsMdSection(agentsMd, { isInvestigationPhase: false, language }), 'agentsMd'],
      ];
      for (const [section, part] of cases) {
        expect(partNames(`# タスク情報\nx\n${section}`)).toEqual(['taskDescription', part]);
      }
    });
  }
});
