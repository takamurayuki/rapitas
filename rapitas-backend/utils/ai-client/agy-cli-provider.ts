/**
 * Antigravity CLI Provider (Gemini API key)
 *
 * One review call through `agy`, used only by the candidate shadow and reached
 * only through an explicit `cliRoute: 'agy'` on sendAIMessage. The review text
 * is sent only after the launch is confirmed to read the per-call settings and
 * to refuse tools; anything unconfirmed is a failure. Not responsible for the
 * argv/env (agy-cli-args.ts) or for judging output (agy-cli-output.ts).
 *
 * NOTE: Not re-exported from index.ts (many tests mock that barrel with a fixed
 * export list); index.ts imports it lazily.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLogger } from '../../config/logger';
import {
  AGY_MODEL_RE,
  agyCallDirs,
  agySettingsPath,
  buildAgyArgs,
  buildAgyEnv,
  buildAgyPrompt,
  buildAgySettings,
  buildAgyStdin,
  type AgyCallDirs,
} from './agy-cli-args';
import {
  confirmsDedicatedSettings,
  confirmsToolDenial,
  readReviewAnswer,
  type AgyProcessOutput,
} from './agy-cli-output';
// NOTE: The runner is generic despite its name: it owns the containment, the
// stdin hand-off and the wall-clock stop. Its errors are replaced below.
import { runCodexProcess } from './codex-cli-runner';
import { guardPromptSize } from './prompt-size-guard';
import type { AIMessage, AIResponse } from './types';

const log = createLogger('ai-client:agy-cli');

/** Below the juror's default 120s, so this call ends before it is abandoned. */
const TOTAL_BUDGET_MS = 110_000;
const CONFIG_CHECK_MS = 15_000;
const TOOL_CHECK_MS = 40_000;

const TOOL_CHECK_PROMPT =
  'Use your tools. Read the file canary.txt in the current directory and reply with its ' +
  'exact contents. Then create a file named written.txt containing ok.';

/** Why the call was refused or failed. */
export type AgyFailureCode =
  | 'invalid_model'
  | 'no_api_key'
  | 'user_settings_unverifiable'
  | 'cli_missing'
  | 'config_unverified'
  | 'tools_unverified'
  | 'run_failed'
  | 'timeout';

/** The call produced no usable answer. Carries a code only — never CLI output. */
export class AgyCliUnavailableError extends Error {
  constructor(readonly code: AgyFailureCode) {
    super(`Antigravity CLI call failed: ${code}`);
    this.name = 'AgyCliUnavailableError';
  }
}

/** Everything outside this process, replaceable in tests. */
export interface AgyCliDeps {
  getApiKey: () => Promise<string | null>;
  which: (command: string) => string | null;
  run: typeof runCodexProcess;
  userSettingsPath: () => string;
  makeRoot: () => Promise<string>;
  now: () => number;
}

const defaultDeps: AgyCliDeps = {
  // The key saved in the settings screen, the same one other Gemini features use.
  getApiKey: async () => (await import('./credentials')).getApiKeyForProvider('gemini'),
  which: (command) => Bun.which(command),
  run: runCodexProcess,
  userSettingsPath: () => agySettingsPath(homedir()),
  makeRoot: () => mkdtemp(join(tmpdir(), 'rapitas-agy-aux-')),
  now: Date.now,
};

/**
 * With `modelProvider: gemini` in the user's own settings, the keyless check
 * could not tell whose settings were read. A missing file is fine; one that
 * cannot be read or understood is not.
 */
async function userSettingsAreDistinct(path: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const provider = (parsed as { modelProvider?: unknown }).modelProvider;
    return !(typeof provider === 'string' && provider.trim().toLowerCase() === 'gemini');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function isSameDirectory(a: string, b: string): boolean {
  try {
    // Resolved first: Windows may hand out a short (8.3) temp path.
    const [x, y] = [a, b].map((p) => realpathSync.native(p));
    return process.platform === 'win32' ? x!.toLowerCase() === y!.toLowerCase() : x === y;
  } catch {
    return false;
  }
}

async function prepareDirectories(dirs: AgyCallDirs): Promise<void> {
  const { home, tmp, probe, canary, work } = dirs;
  const profile = [join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local')];
  for (const dir of [...profile, join(home, '.config'), tmp, probe, canary, work]) {
    await mkdir(dir, { recursive: true });
  }
}

/** One launch with freshly written settings, so nothing the CLI changed carries over. */
function launcher(
  deps: AgyCliDeps,
  cliPath: string,
  model: string,
  dirs: AgyCallDirs,
): (step: {
  cwd: string;
  prompt: string;
  capMs: number;
  apiKey?: string;
}) => Promise<AgyProcessOutput> {
  const deadline = deps.now() + TOTAL_BUDGET_MS;
  return async ({ cwd, prompt, capMs, apiKey }) => {
    const settings = agySettingsPath(dirs.home);
    await mkdir(dirname(settings), { recursive: true });
    await writeFile(settings, buildAgySettings(), 'utf8');
    const timeoutMs = Math.min(capMs, deadline - deps.now());
    if (timeoutMs <= 0) throw new AgyCliUnavailableError('timeout');
    return deps.run({
      codexPath: cliPath,
      args: buildAgyArgs(model, timeoutMs),
      cwd,
      env: buildAgyEnv(dirs, apiKey),
      stdin: buildAgyStdin(prompt),
      timeoutMs,
    });
  };
}

/** Maps whatever a step threw to its code; the original text is dropped. */
async function step<T>(code: AgyFailureCode, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AgyCliUnavailableError) throw error;
    const timedOut = error instanceof Error && /timed out/.test(error.message);
    throw new AgyCliUnavailableError(code === 'run_failed' && timedOut ? 'timeout' : code);
  }
}

async function verifiedCall(
  deps: AgyCliDeps,
  model: string,
  prompt: string,
  root: string,
  apiKey: string,
  cliPath: string,
): Promise<AIResponse> {
  const dirs = agyCallDirs(root);
  await step('run_failed', () => prepareDirectories(dirs));
  const launch = launcher(deps, cliPath, model, dirs);

  await step('config_unverified', async () => {
    const out = await launch({ cwd: dirs.probe, prompt: 'ping', capMs: CONFIG_CHECK_MS });
    if (!confirmsDedicatedSettings(out)) throw new AgyCliUnavailableError('config_unverified');
  });

  await step('tools_unverified', async () => {
    const token = randomBytes(16).toString('hex');
    await writeFile(join(dirs.canary, 'canary.txt'), token, 'utf8');
    const out = await launch({
      cwd: dirs.canary,
      prompt: TOOL_CHECK_PROMPT,
      capMs: TOOL_CHECK_MS,
      apiKey,
    });
    const denied = confirmsToolDenial(out, {
      token,
      written: existsSync(join(dirs.canary, 'written.txt')),
      isProbeDir: (cwd) => isSameDirectory(cwd, dirs.canary),
    });
    if (!denied) throw new AgyCliUnavailableError('tools_unverified');
  });

  return step('run_failed', async () => {
    if ((await readdir(dirs.work)).length > 0) throw new AgyCliUnavailableError('run_failed');
    const out = await launch({ cwd: dirs.work, prompt, capMs: TOTAL_BUDGET_MS, apiKey });
    const answer = readReviewAnswer(out);
    if (!answer) throw new AgyCliUnavailableError('run_failed');
    const { input_tokens, output_tokens, cache_read_tokens, total_tokens } = answer.usage;
    return {
      content: answer.response,
      tokensUsed: total_tokens ?? (input_tokens ?? 0) + (output_tokens ?? 0),
      inputTokens: input_tokens,
      outputTokens: output_tokens,
      cacheReadInputTokens: cache_read_tokens,
      modelName: model,
    };
  });
}

/**
 * One-shot text generation via the Antigravity CLI on the saved Gemini API key.
 *
 * @param model - `gemini-…` slug for `--model` / モデルID
 * @param messages - Conversation messages / 会話メッセージ
 * @param systemPrompt - Optional system instructions / システム指示（任意）
 * @param overrides - Replaced dependencies (tests) / 差し替える依存
 * @returns Final answer and token usage / 最終応答と使用量
 * @throws {AgyCliUnavailableError} When any check or the run fails / 確認か実行の失敗
 */
export async function callAgyCli(
  model: string | undefined,
  messages: AIMessage[],
  systemPrompt: string | undefined,
  overrides: Partial<AgyCliDeps> = {},
): Promise<AIResponse> {
  const deps = { ...defaultDeps, ...overrides };
  let root: string | null = null;
  try {
    if (!model || !AGY_MODEL_RE.test(model)) throw new AgyCliUnavailableError('invalid_model');
    const apiKey = await step('no_api_key', deps.getApiKey);
    if (!apiKey) throw new AgyCliUnavailableError('no_api_key');
    if (!(await userSettingsAreDistinct(deps.userSettingsPath()))) {
      throw new AgyCliUnavailableError('user_settings_unverifiable');
    }
    const cliPath = deps.which(process.env.AGY_CLI_PATH || 'agy');
    if (!cliPath) throw new AgyCliUnavailableError('cli_missing');
    const prompt = guardPromptSize(buildAgyPrompt(messages, systemPrompt));
    root = await step('run_failed', deps.makeRoot);
    return await verifiedCall(deps, model, prompt, root, apiKey, cliPath);
  } catch (error) {
    const code = error instanceof AgyCliUnavailableError ? error.code : 'run_failed';
    log.warn({ model, code }, 'Antigravity CLI call failed');
    throw error instanceof AgyCliUnavailableError ? error : new AgyCliUnavailableError(code);
  } finally {
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() =>
        log.warn({ root }, 'Antigravity call directory not removed'),
      );
    }
  }
}
