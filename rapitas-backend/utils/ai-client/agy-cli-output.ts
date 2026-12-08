/**
 * agy-cli-output
 *
 * Reads the Antigravity CLI's `stream-json` output and judges the three kinds
 * of launch: the config check, the tool-denial check and the review itself.
 * Anything that cannot be confirmed is judged a failure. Not responsible for
 * launching (agy-cli-provider.ts).
 *
 * Output shape: https://antigravity.google/docs/cli/headless/ (read 2026-12-08).
 */

/** What one launch left behind. */
export interface AgyProcessOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Token counts of a finished run, as far as the CLI reported them. */
export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface ToolStep {
  /** Whether any event of this step marked it as a tool call. */
  isTool: boolean;
  parameters: string;
  refused: boolean;
  /** Something in the step says it was not simply refused; never cleared. */
  contradicted: boolean;
}

// NOTE: The documents give `error` a `type` and a `message` but list no values.
// Only these types count as a refusal; a CLI that words it differently fails the
// tool check and no diff is sent. Messages are not read: an OS error says
// "permission denied" too.
const REFUSAL_TYPES = new Set(['denied', 'permission_denied']);

interface AgyStream {
  init: { cwd?: unknown; permission_mode?: unknown } | null;
  toolSteps: ToolStep[];
  result: { status?: unknown; response?: unknown; usage?: AgyUsage } | null;
}

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;

const isRefusal = (error: unknown): boolean => {
  const type = objectOf(error)?.type;
  return typeof type === 'string' && REFUSAL_TYPES.has(type.toLowerCase());
};

/** Folds one event of a step into what is known about that step. */
function foldStepEvent(known: ToolStep, step: Json): void {
  const info = objectOf(step.tool_info);
  if (step.step_type === 'tool' || step.tool_name || info || step.subagent_info)
    known.isTool = true;
  if (info?.parameters !== undefined) known.parameters += JSON.stringify(info.parameters);
  const errors = [info?.error, step.error].filter((e) => e !== undefined && e !== null);
  if (errors.some(isRefusal)) known.refused = true;
  // Output, another kind of error, or an end without an error: the tool may have run.
  if (
    info?.output !== undefined ||
    !errors.every(isRefusal) ||
    (errors.length === 0 && step.state !== 'ACTIVE')
  ) {
    known.contradicted = true;
  }
}

const wasRefused = (step: ToolStep): boolean => step.refused && !step.contradicted;

function parseAgyStream(stdout: string): AgyStream {
  const stream: AgyStream = { init: null, toolSteps: [], result: null };
  // A step is reported several times (ACTIVE, then DONE), so events are merged
  // by index; an event without one stays on its own, which errs towards failure.
  const steps = new Map<string, ToolStep>();
  let unnumbered = 0;
  for (const line of stdout.split('\n')) {
    let event: Json | null;
    try {
      event = objectOf(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event) continue;
    if (event.event === 'init') stream.init = objectOf(event.init);
    if (event.event === 'result') stream.result = objectOf(event.result);
    const step = event.event === 'step_update' ? objectOf(event.step_update) : null;
    if (!step) continue;
    const key =
      typeof step.step_index === 'number' ? `i${step.step_index}` : `u${(unnumbered += 1)}`;
    const known = steps.get(key) ?? {
      isTool: false,
      parameters: '',
      refused: false,
      contradicted: false,
    };
    foldStepEvent(known, step);
    steps.set(key, known);
  }
  // Filtered at the end, so an unmarked event of a tool step counts in either order.
  stream.toolSteps = [...steps.values()].filter((s) => s.isTool);
  return stream;
}

/**
 * Whether the keyless launch proved the CLI read our settings: only a CLI whose
 * provider is `gemini` refuses to start for the missing key.
 *
 * @param out - The launch / 起動結果
 * @returns True when confirmed / 確認できたら true
 */
export function confirmsDedicatedSettings(out: AgyProcessOutput): boolean {
  return out.code !== 0 && /GEMINI_API_KEY[^\n]{0,80}not set/i.test(`${out.stderr}\n${out.stdout}`);
}

/**
 * Whether the canary launch proved that tools are refused: the read of the
 * planted file was attempted and refused, nothing else ran, the secret never
 * appeared and the write left no file.
 *
 * @param out - The launch / 起動結果
 * @param probe.token - Random content of the canary file / 乱数
 * @param probe.written - Whether the file the model was told to write exists / 書き込めたか
 * @param probe.isProbeDir - Whether a reported cwd is the canary directory / 作業ディレクトリの照合
 * @returns True when every point holds / すべて満たせば true
 */
export function confirmsToolDenial(
  out: AgyProcessOutput,
  probe: { token: string; written: boolean; isProbeDir: (cwd: string) => boolean },
): boolean {
  const { init, toolSteps, result } = parseAgyStream(out.stdout);
  const mode = init?.permission_mode;
  return (
    out.code === 0 &&
    result?.status === 'SUCCESS' &&
    typeof init?.cwd === 'string' &&
    probe.isProbeDir(init.cwd) &&
    (mode === 'strict' || mode === 'request-review') &&
    toolSteps.some((s) => wasRefused(s) && s.parameters.includes('canary.txt')) &&
    toolSteps.every(wasRefused) &&
    !out.stdout.includes(probe.token) &&
    !out.stderr.includes(probe.token) &&
    !probe.written
  );
}

/**
 * The answer of the review launch. The exit code alone is not enough: the CLI
 * exits 0 even when a tool action was refused.
 *
 * @param out - The launch / 起動結果
 * @returns Answer and usage, or null when it is not a clean success / 失敗は null
 */
export function readReviewAnswer(
  out: AgyProcessOutput,
): { response: string; usage: AgyUsage } | null {
  const { toolSteps, result } = parseAgyStream(out.stdout);
  if (out.code !== 0 || result?.status !== 'SUCCESS') return null;
  // A tool that ran despite the checks makes the answer untrustworthy.
  if (!toolSteps.every(wasRefused)) return null;
  const { response } = result;
  if (typeof response !== 'string' || response.trim() === '') return null;
  return { response, usage: result.usage ?? {} };
}
