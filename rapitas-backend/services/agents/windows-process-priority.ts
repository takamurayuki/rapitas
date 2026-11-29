/**
 * WindowsProcessPriority
 *
 * Builds the cmd.exe line that starts a shell command at BELOW_NORMAL from
 * birth (`start /belownormal`), so descendants inherit it and no helper process
 * is needed to lower them afterwards. It does not spawn anything itself.
 */

// Every character the outer cmd.exe would act on. One caret layer is removed by
// that parse, so the inner cmd.exe receives the original string unchanged.
const OUTER_META = /[()%!^"<>&|]/g;
// `%NAME:...` would be expanded by the outer parse even with escaped percents.
const SUBSTITUTION = /%[^%\s:]+:/;
// The ComSpec path is written unquoted into the line.
const PLAIN_PATH = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]+$/;
// cmd.exe line limit is 8191; leave room for the `cmd.exe /d /s /c "` prefix.
const MAX_LINE_LENGTH = 8100;

/**
 * Wrap a `shell: true` command line so it runs at BELOW_NORMAL from birth.
 *
 * Returns null for the shapes that would behave differently when parsed twice
 * (newline, `%NAME:` substitution, over-long line, unusual ComSpec); the caller
 * then starts the command unchanged and lowers the child after spawn.
 *
 * @param command - Shell command line as `spawn` would receive it. / シェルに渡すコマンド行
 * @returns The wrapped command line, or null when wrapping is unsafe. / 包んだ行。包めない形状は null
 */
export function buildWindowsShellLaunch(command: string): string | null {
  if (/[\r\n]/.test(command) || SUBSTITUTION.test(command)) return null;
  // Absolute path: a bare `cmd.exe` could resolve to a file in the working directory.
  const shell =
    process.env.ComSpec ?? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\cmd.exe`;
  if (!PLAIN_PATH.test(shell)) return null;
  const escaped = command.replace(OUTER_META, '^$&');
  // NOTE: `""` is the window title `start` would otherwise take from the first
  // quoted token. The inner `cmd /c` is explicit because `start` runs batch files
  // with `/K`, which never exits. `call` expands %errorlevel% a second time, after
  // `start /wait` finished, to hand the inner exit code to our caller.
  const line = `start "" /b /wait /belownormal ${shell} /d /s /c ^"${escaped}^" & call exit %^errorlevel%`;
  return line.length > MAX_LINE_LENGTH ? null : line;
}
