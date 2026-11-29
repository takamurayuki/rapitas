/**
 * windows-process-priority.test
 *
 * The wrapped cmd.exe line and the shapes that must not be wrapped (task 1577).
 * Pure string building, so it runs on every OS.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { buildWindowsShellLaunch } from '../windows-process-priority';

const COMSPEC = 'C:\\WINDOWS\\system32\\cmd.exe';
const saved = { ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot };

function setEnv(name: 'ComSpec' | 'SystemRoot', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => setEnv('ComSpec', COMSPEC));
afterEach(() => {
  setEnv('ComSpec', saved.ComSpec);
  setEnv('SystemRoot', saved.SystemRoot);
});

const PREFIX = `start "" /b /wait /belownormal ${COMSPEC} /d /s /c ^"`;
const SUFFIX = '^" & call exit %^errorlevel%';
const wrapped = (escaped: string) => `${PREFIX}${escaped}${SUFFIX}`;

describe('buildWindowsShellLaunch', () => {
  test.each([
    ['記号なし', 'bun run lint', 'bun run lint'],
    ['引用符', 'bunx eslint "a.ts"', 'bunx eslint ^"a.ts^"'],
    ['区切りとリダイレクト', 'a && b | c > d < e', 'a ^&^& b ^| c ^> d ^< e'],
    ['括弧・%・!・^', '(x) %V% !y! ^^^"', '^(x^) ^%V^% ^!y^! ^^^^^^^"'],
    ['1つだけの %', 'date +%Y', 'date +^%Y'],
    ['末尾の円記号', 'dir C:\\', 'dir C:\\'],
    ['空のコマンド', '', ''],
  ])('包む: %s', (_name, command, escaped) => {
    expect(buildWindowsShellLaunch(command)).toBe(wrapped(escaped));
  });

  test.each([
    ['LF', 'echo a\necho b'],
    ['CR', 'echo a\recho b'],
    ['置換構文', 'echo %PATH:~0,3%'],
    ['置換構文（書き換え）', 'echo %V:a=b%'],
  ])('包まない: %s', (_name, command) => {
    expect(buildWindowsShellLaunch(command)).toBeNull();
  });

  test('長さは8100文字ちょうどまで包み、8101文字は包まない', () => {
    const room = 8100 - wrapped('').length;
    expect(buildWindowsShellLaunch('a'.repeat(room))).toHaveLength(8100);
    expect(buildWindowsShellLaunch('a'.repeat(room + 1))).toBeNull();
    // Escaping doubles the length of meta characters; the limit is on the result.
    expect(buildWindowsShellLaunch('&'.repeat(Math.ceil((room + 1) / 2)))).toBeNull();
  });

  test.each(['C:\\Program Files\\cmd.exe', 'C:\\a&b\\cmd.exe', 'cmd.exe', ''])(
    '包まない: 信頼できない ComSpec %p',
    (value) => {
      process.env.ComSpec = value;
      expect(buildWindowsShellLaunch('ver')).toBeNull();
    },
  );

  test('ComSpec が無ければ SystemRoot の絶対パスを使う', () => {
    delete process.env.ComSpec;
    process.env.SystemRoot = 'D:\\Win';
    expect(buildWindowsShellLaunch('ver')).toContain(' D:\\Win\\System32\\cmd.exe /d /s /c ');
    delete process.env.SystemRoot;
    expect(buildWindowsShellLaunch('ver')).toContain(' C:\\Windows\\System32\\cmd.exe /d /s /c ');
  });
});
