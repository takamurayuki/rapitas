/**
 * document-package-prompt
 *
 * The request/result shapes of the 4-document implementation package.
 * NOT responsible for the prompts (document-package-stage-prompts.ts) or for
 * calling the model and handling its failure (generate-document-package.ts).
 */

/**
 * What the user told us about their own project. Blank or absent means NOT
 * ESTABLISHED, which the prompt turns into a recorded assumption rather than an
 * invented figure. Mirrors ProjectContext in the wizard's types.
 */
export interface ProjectContextInput {
  users?: string;
  latency?: string;
  availability?: string;
  budget?: string;
  deadline?: string;
  team?: string;
  assets?: string;
  success?: string;
  domainRules?: string;
}

/** Wizard answers + the chosen proposal, as the route receives them. */
export interface ClaudeMdRequest {
  genre: string;
  subs: string;
  elems: string;
  plat: string;
  scale: string;
  prio: string;
  /** Elicited project facts; every field optional. / ヒアリング結果（全項目任意） */
  context?: ProjectContextInput;
  /** Answers to the review round's questions, when regenerating. / 壁打ちの回答 */
  reviewAnswers?: string;
  proposal: {
    id: string;
    name: string;
    tagline: string;
    concept: string;
    unique: string;
    difficulty: string;
    tech_hint: string[];
  };
}

/** One generated skeleton file, written at the project root. */
export interface ScaffoldFile {
  /** Project-relative path; validated server-side. / プロジェクト相対パス */
  path: string;
  content: string;
}

/** The generated package as the wizard consumes it. */
export interface GenerateResult {
  tech_rationale: string;
  /** Derived from the consistency check, never from the model. / 整合の検査から算出 */
  score: number;
  requirements: string;
  design: string;
  /**
   * Runnable project skeleton. Without it the project root holds only docs, so
   * the first environment-setup task has nothing to install from and an agent
   * handed documents alone cannot tell what to implement (task 1152 blocked on
   * exactly that). / 実行可能なプロジェクト雛形
   */
  scaffold: ScaffoldFile[];
  /**
   * Architecture Decision Records: the reasoning behind the stack, including
   * the alternatives that were rejected. / 技術選定の意思決定記録
   */
  adr: string;
  claude_md: string;
  /** True when AI generation failed and this is the template scaffold. */
  degraded?: boolean;
  /** Why generation fell back, surfaced so the wizard can show it. */
  degradedReason?: string;
  /** Set (with score 0) when the consistency check itself threw. */
  scoreCheckError?: string;
}
