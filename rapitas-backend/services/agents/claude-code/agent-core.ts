/**
 * ClaudeCodeAgent Core
 *
 * Spawns Claude Code CLI as a child process to execute tasks.
 * Delegates prompt building, CLI resolution, git diffing, question parsing, and idle monitoring
 * to sub-modules in this directory.
 */

import type { ChildProcess } from 'child_process';
import { BaseAgent } from '../base-agent';
import type {
  AgentCapability,
  AgentTask,
  AgentExecutionResult,
  AgentArtifact,
  AgentStatus,
  GitCommitInfo,
} from '../base-agent';
import { createInitialWaitingState } from '../question-detection';
import type { QuestionWaitingState } from '../question-detection';
import type { WorkerOutputMessage } from '../../../workers/output-parser-types';
import { getProjectRoot } from '../../../config';
import { checkClaudeAvailable } from './cli-utils';
import { getAgentTimeoutMs } from '../execution-timeouts';
import { handleWorkerMessage } from './worker-message-handler';
import type { WorkerResultUsageSnapshot } from './worker-message-handler';
import { buildResolveAfterParse } from './execution-resolver';
import { runClaudeExecution } from './claude-execution-runner';
import { isLegitimateNoCodePause } from './plan-pause-check';
import {
  findSpawnBlocker,
  killForQuestion,
  stopProcess,
  validateClaudeConfig,
} from './claude-process-control';

export type ClaudeCodeAgentConfig = {
  workingDirectory?: string;
  model?: string;
  dangerouslySkipPermissions?: boolean;
  timeout?: number; // milliseconds
  maxTokens?: number;
  continueConversation?: boolean; // Whether to continue the previous conversation
  resumeSessionId?: string; // Session ID used with --resume
  /**
   * When true, run as a read-only investigation agent: file edits, shell
   * execution and any tool that could mutate the workspace or call the
   * workflow API are added to `--disallowedTools`. Mirrors the codex
   * investigation contract so the parent process is the sole writer for
   * research.md / plan.md / verify.md.
   */
  investigationMode?: boolean;
  /**
   * Phase output type. Verifier evidence may succeed without a code diff,
   * independently of investigationMode's read-only tool restrictions.
   */
  investigationOutputType?: 'research' | 'plan' | 'review' | 'verify';
};

export class ClaudeCodeAgent extends BaseAgent {
  // NOTE: The fields below are marked `/** @internal */` and exposed as
  // public so the helpers in worker-message-handler.ts and
  // execution-resolver.ts can mutate them. They are NOT part of the
  // public API of ClaudeCodeAgent — do not access them from outside the
  // claude-code/ directory.

  /** @internal */
  public process: ChildProcess | null = null;
  /** @internal */
  public config: ClaudeCodeAgentConfig;
  /** @internal */
  public outputBuffer: string = '';
  /**
   * @internal The clean FINAL assistant message from the stream-json `result`
   * event (no narration / tool output). Used by investigation phases.
   */
  public finalResultText: string = '';
  /** @internal */
  public errorBuffer: string = '';
  /** @internal Buffer for parsing stream-json format */
  public lineBuffer: string = '';
  /** @internal Question waiting state (key-based detection system) */
  public detectedQuestion: QuestionWaitingState = createInitialWaitingState();
  /** @internal */
  public activeTools: Map<string, { name: string; startTime: number; info: string }> = new Map();
  /** @internal Claude Code session ID (for resuming conversations via --resume) */
  public claudeSessionId: string | null = null;
  /** @internal Whether file-modifying tools (Write, Edit, NotebookEdit, Bash) were used successfully */
  public hasFileModifyingToolCalls: boolean = false;
  /** @internal Flag indicating forced termination due to idle hang */
  public idleTimeoutForceKilled: boolean = false;
  /** @internal Flag indicating forced termination due to the wall-clock cap (task 546) */
  public wallClockTimeoutForceKilled: boolean = false;
  /** @internal Worker thread for output parsing */
  public parserWorker: Worker | null = null;
  /** @internal Artifacts parsed by the Worker */
  public workerArtifacts: AgentArtifact[] = [];
  /** @internal Commits parsed by the Worker */
  public workerCommits: GitCommitInfo[] = [];
  /** @internal Usage figures captured from the stream-json `result` event. */
  public workerResultUsage: WorkerResultUsageSnapshot | null = null;
  /** @internal Callback invoked when parse-complete finishes */
  public onParseComplete: (() => void) | null = null;

  constructor(id: string, name: string, config: ClaudeCodeAgentConfig = {}) {
    super(id, name, 'claude-code');
    this.config = {
      // Default derived from the shared timeout config so the agent self-
      // terminates just BEFORE the WorkflowRunner's phase backstop (see
      // execution-timeouts). A caller-supplied config.timeout still wins.
      timeout: getAgentTimeoutMs(),
      ...config,
    };
  }

  /** @internal Top-level alias of `config.resumeSessionId` for helper context. */
  public get resumeSessionId(): string | undefined {
    return this.config.resumeSessionId;
  }

  /** @internal Top-level alias of `config.continueConversation` for helper context. */
  public get continueConversation(): boolean | undefined {
    return this.config.continueConversation;
  }

  /** @internal Top-level alias of `config.model` for helper context. */
  public get instructedModel(): string | undefined {
    return this.config.model;
  }

  getCapabilities(): AgentCapability {
    return {
      codeGeneration: true,
      codeReview: true,
      taskAnalysis: true,
      fileOperations: true,
      terminalAccess: true,
      gitOperations: true,
      webSearch: true,
    };
  }

  /**
   * Handle all messages received from the output-parser Worker thread.
   * Delegates to the free function in worker-message-handler.ts for the
   * actual switch logic — this is a 1-line wrapper that adapts the agent
   * to the helper's `WorkerMessageContext` shape.
   *
   * @param msg - Typed message from the Worker / Workerからの型付きメッセージ
   */
  private handleWorkerMessage(msg: WorkerOutputMessage): void {
    handleWorkerMessage(this as unknown as Parameters<typeof handleWorkerMessage>[0], msg);
  }

  /** @internal Public alias for handleWorkerMessage so the execution runner can wire onmessage. */
  public handleWorkerMessageInternal(msg: WorkerOutputMessage): void {
    this.handleWorkerMessage(msg);
  }

  /** @internal Proxy for BaseAgent's protected emitOutput, used by helpers. */
  public emitOutputInternal(output: string, isError: boolean = false): void {
    this.emitOutput(output, isError);
  }

  /** @internal Proxy for BaseAgent's protected emitQuestionDetected, used by helpers. */
  public emitQuestionDetectedInternal(
    info: Parameters<ClaudeCodeAgent['emitQuestionDetected']>[0],
  ): void {
    this.emitQuestionDetected(info);
  }

  /** @internal Proxy for the private killProcessForQuestion, used by helpers. */
  public killProcessForQuestionInternal(): void {
    this.killProcessForQuestion();
  }

  /** @internal Public setter for the protected `status` field, used by helpers. */
  public setStatusInternal(status: AgentStatus): void {
    this.status = status;
  }

  /**
   * Build the resolution callback used after the Worker finishes parsing.
   * Thin wrapper that constructs a `ResolverContext` view of `this` and
   * delegates to the free function in execution-resolver.ts.
   */
  private buildResolveAfterParse(
    code: number | null,
    workDir: string,
    startTime: number,
    resolve: (result: AgentExecutionResult) => void,
    taskId?: number,
    resourceStats?: { cpuTimeMs: number | null; peakRssKb: number | null },
  ): () => void {
    return buildResolveAfterParse(
      this as unknown as Parameters<typeof buildResolveAfterParse>[0],
      code,
      workDir,
      startTime,
      resolve,
      () => this.workerArtifacts,
      () => this.workerCommits,
      () => isLegitimateNoCodePause(taskId, workDir),
      this.config.investigationMode || this.config.investigationOutputType === 'verify',
      resourceStats,
    );
  }

  async execute(
    task: AgentTask,
    _options?: Record<string, unknown>,
  ): Promise<AgentExecutionResult> {
    this.status = 'running';
    this.outputBuffer = '';
    this.errorBuffer = '';
    this.lineBuffer = '';
    this.detectedQuestion = createInitialWaitingState();
    this.activeTools.clear();
    this.claudeSessionId = null;
    this.hasFileModifyingToolCalls = false;
    this.idleTimeoutForceKilled = false;
    this.wallClockTimeoutForceKilled = false;
    this.workerArtifacts = [];
    this.workerCommits = [];
    this.workerResultUsage = null;
    this.onParseComplete = null;
    const startTime = Date.now();

    const timeout = this.config.timeout ?? getAgentTimeoutMs();

    const workDir = task.workingDirectory || this.config.workingDirectory || getProjectRoot();

    const blocker = await findSpawnBlocker(workDir);
    if (blocker) {
      this.status = 'failed';
      const executionTimeMs = Date.now() - startTime;
      return { success: false, output: '', errorMessage: blocker, executionTimeMs };
    }

    return new Promise((resolve) => {
      runClaudeExecution(
        this,
        task,
        workDir,
        startTime,
        timeout,
        resolve,
        (code, wd, st, res, resourceStats) =>
          this.buildResolveAfterParse(code, wd, st, res, task.id, resourceStats),
      );
    });
  }

  /** Unlike stop(), keeps the status (preserves waiting_for_input). */
  private killProcessForQuestion(): void {
    killForQuestion(this.process, this.logPrefix);
  }

  async stop(): Promise<void> {
    if (!this.process) return;
    this.status = 'cancelled';
    this.emitOutput(`\n${this.logPrefix} Stopping execution...\n`);
    await stopProcess(() => this.process, this.logPrefix);
    this.process = null;
  }

  override async pause(): Promise<boolean> {
    if (this.process && this.status === 'running') {
      this.process.kill('SIGSTOP');
      this.status = 'paused';
      this.emitOutput(`\n${this.logPrefix} Execution paused\n`);
      return true;
    }
    return false;
  }

  override async resume(): Promise<boolean> {
    if (this.process && this.status === 'paused') {
      this.process.kill('SIGCONT');
      this.status = 'running';
      this.emitOutput(`\n${this.logPrefix} Execution resumed\n`);
      return true;
    }
    return false;
  }

  async isAvailable(): Promise<boolean> {
    return checkClaudeAvailable();
  }

  async validateConfig(): Promise<{ valid: boolean; errors: string[] }> {
    return validateClaudeConfig(this.config.workingDirectory);
  }
}
