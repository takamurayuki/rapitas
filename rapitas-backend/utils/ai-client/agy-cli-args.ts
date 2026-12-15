/**
 * agy-cli-args
 *
 * Builds what one Antigravity CLI (`agy`) launch gets: the model id rule, the
 * argv, the environment, the per-call settings.json and the stdin line. Pure
 * construction — no spawning and no output reading (agy-cli-provider.ts /
 * agy-cli-output.ts).
 *
 * Official documents, read 2026-12-08:
 * https://antigravity.google/docs/cli/headless/
 * https://antigravity.google/docs/install/?tab=cli
 * https://antigravity.google/docs/permissions/
 */
import { join } from 'node:path';

/** The id reaches the CLI's argv, so it must not look like an option. */
export const AGY_MODEL_RE = /^gemini-[a-z0-9][a-z0-9.-]*$/;

/** Every permission action the documents list. Deny wins over ask and allow. */
const AGY_DENY_RULES = [
  'read_file(*)',
  'write_file(*)',
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
  'command(*)',
  'mcp(*)',
];

/** Told to the model first; not enforceable, the deny rules are the guard. */
const AGY_PREAMBLE =
  'You are answering as a text-only assistant. Do not run any commands, do not read or ' +
  'write any files, and do not use any tools. Base your answer only on the text below.';

/** Host variables the CLI and the Windows launcher need; nothing else is passed. */
const INHERITED_ENV = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'ProgramFiles',
  'ProgramData',
  'PSModulePath',
  'LANG',
  'LC_ALL',
];

/** Directories of one call, all under its own temporary root. */
export interface AgyCallDirs {
  /** Stands in for the user's home, so the CLI reads our settings.json. */
  home: string;
  tmp: string;
  /** Working directory of the config check. */
  probe: string;
  /** Working directory of the tool-denial check. */
  canary: string;
  /** Working directory of the review itself; must stay empty until then. */
  work: string;
}

/**
 * The directory layout of one call.
 *
 * @param root - The call's temporary root / この呼び出しの一時ディレクトリ
 * @returns Paths only; nothing is created / パスのみ
 */
export function agyCallDirs(root: string): AgyCallDirs {
  return {
    home: join(root, 'home'),
    tmp: join(root, 'tmp'),
    probe: join(root, 'probe'),
    canary: join(root, 'canary'),
    work: join(root, 'work'),
  };
}

/** Where the redirected home keeps the CLI's settings. */
export const agySettingsPath = (home: string): string =>
  join(home, '.gemini', 'antigravity-cli', 'settings.json');

/** The per-call settings: API-key provider, strictest preset, every action denied. */
export function buildAgySettings(): string {
  return JSON.stringify({
    modelProvider: 'gemini',
    toolPermission: 'strict',
    agentMode: '',
    permissions: { deny: AGY_DENY_RULES },
  });
}

/**
 * Arguments of one launch. The text goes on stdin, never here.
 *
 * @param model - Model slug, already checked against AGY_MODEL_RE / モデルID
 * @param timeoutMs - This step's cap / この手順の上限
 * @returns argv for `agy` / CLI の引数
 */
export function buildAgyArgs(model: string, timeoutMs: number): string[] {
  return [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--model',
    model,
    '--disable-slash-commands',
    '--print-timeout',
    `${Math.ceil(timeoutMs / 1000)}s`,
  ];
}

/**
 * The environment of one launch: an allowlist of host variables, every
 * user-profile and temp location redirected into the call, and the key only
 * when given.
 *
 * @param dirs - The call's directories / この呼び出しのディレクトリ
 * @param apiKey - Gemini API key, omitted for the config check / APIキー
 * @param host - Host environment / ホストの環境変数
 * @returns Spawn environment / 起動時の環境変数
 */
export function buildAgyEnv(
  dirs: AgyCallDirs,
  apiKey?: string,
  host: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    APPDATA: join(dirs.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(dirs.home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(dirs.home, '.config'),
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    TMPDIR: dirs.tmp,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    NO_COLOR: '1',
    ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
  } as NodeJS.ProcessEnv;
}

/** One `--input-format stream-json` user message, as one line. */
export function buildAgyStdin(content: string): string {
  return `${JSON.stringify({ event: 'user', message: { content } })}\n`;
}

/**
 * Join the instructions and the conversation into the one message `agy` takes.
 *
 * @param messages - Conversation messages / 会話メッセージ
 * @param systemPrompt - Optional system instructions / システム指示（任意）
 * @returns The text to send / 送る本文
 */
export function buildAgyPrompt(
  messages: ReadonlyArray<{ role: string; content: string }>,
  systemPrompt?: string,
): string {
  const system = systemPrompt || messages.find((m) => m.role === 'system')?.content || '';
  const convo = messages
    .filter((m) => m.role !== 'system')
    .map((m) => (m.role === 'assistant' ? `Assistant: ${m.content}` : m.content))
    .join('\n\n');
  return [AGY_PREAMBLE, system, convo].filter(Boolean).join('\n\n');
}
