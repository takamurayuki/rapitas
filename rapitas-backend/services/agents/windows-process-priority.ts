/**
 * WindowsProcessPriority
 *
 * Chooses how a shell command starts at BELOW_NORMAL from birth: a simple
 * command goes through `start /belownormal`; anything a second cmd.exe parse
 * could change goes through the relay in windows-shell-priority-bootstrap.ts.
 * It does not spawn anything itself.
 */
import {
  buildBootstrapLaunch,
  type BootstrapLaunch,
  type RelayableOptions,
} from './windows-shell-priority-bootstrap';

// Plain characters, or quoted text without anything cmd.exe could expand or act
// on. Spaces separate tokens; newlines, tabs and redirections never match.
const TOKEN = String.raw`(?:[\p{L}\p{N}_.\\/:=,@+*?~#-]|"[^"%!^&|<>()\r\n]*")+`;
const SIMPLE_COMMAND = new RegExp(`^${TOKEN}(?: +${TOKEN})*$`, 'u');
// The ComSpec path is written unquoted into the line.
const PLAIN_PATH = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]+$/;
// cmd.exe line limit is 8191; leave room for the `cmd.exe /d /s /c "` prefix.
const MAX_LINE_LENGTH = 8100;

/** The standard cmd.exe path when `start` may use it, otherwise null. */
function standardShell(): string | null {
  const standard = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\cmd.exe`;
  // Absolute path: a bare `cmd.exe` could resolve to a file in the working directory.
  const shell = process.env.ComSpec ?? standard;
  if (!PLAIN_PATH.test(shell) || shell.toLowerCase() !== standard.toLowerCase()) return null;
  return shell;
}

function startLine(command: string, env: NodeJS.ProcessEnv): string | null {
  const shell = standardShell();
  if (shell === null || !SIMPLE_COMMAND.test(command)) return null;
  // A real variable of that name would replace the exit code read by `call`.
  if (Object.keys(env).some((name) => name.toUpperCase() === 'ERRORLEVEL')) return null;
  // Only quotes are left to escape; one caret layer is removed by the outer parse.
  const escaped = command.replace(/"/g, '^"');
  // NOTE: `""` is the window title `start` would otherwise take from the first
  // quoted token. The inner `cmd /c` is explicit because `start` runs batch files
  // with `/K`, which never exits. `call` expands %errorlevel% a second time, after
  // `start /wait` finished, to hand the inner exit code to our caller.
  const line = `start "" /b /wait /belownormal ${shell} /d /s /c ^"${escaped}^" & call exit %^errorlevel%`;
  return line.length > MAX_LINE_LENGTH ? null : line;
}

/**
 * Describe how to start a shell launch so the shell is BELOW_NORMAL from birth.
 *
 * @param command - Command as `spawn` would receive it. / シェルに渡すコマンド
 * @param args - Arguments `spawn` would join to the command. / 引数
 * @param options - spawn / execFile options with `shell` set. / shell を指定したオプション
 * @returns The `start` line (same options, no args), or the relay launch. / start の行、または中継の起動内容
 */
export function buildWindowsShellLaunch<O extends RelayableOptions>(
  command: string,
  args: string[],
  options: O,
): BootstrapLaunch<O> {
  if (options.shell === true) {
    // Joined with spaces exactly as the runtime does for `shell: true`.
    const line = startLine([command, ...args].join(' '), options.env ?? process.env);
    if (line !== null) return { file: line, args: [], options };
  }
  return buildBootstrapLaunch(command, args, options);
}
