/**
 * verification-command-label
 *
 * Turns a recorded self-verification command line into a short label (tool,
 * package, file count) so the 実装 tab does not show a wall of quoted paths.
 * Not responsible for running or validating the command.
 */

export type VerificationTool = 'eslint' | 'prettier' | 'bunTest' | 'vitest' | 'tsc' | 'other';
export type VerificationPackage = 'backend' | 'frontend' | null;

export interface VerificationCommandLabel {
  tool: VerificationTool;
  pkg: VerificationPackage;
  fileCount: number;
}

const FILE_ARG = /\.(?:[cm]?[jt]sx?|json|md|css|rs)$/i;

function detectTool(command: string): VerificationTool {
  if (/\beslint(?:\.cmd)?\b/.test(command)) return 'eslint';
  if (/\bprettier(?:\.cmd)?\b/.test(command)) return 'prettier';
  if (/\bvitest\b/.test(command)) return 'vitest';
  if (/\bbun\s+test\b/.test(command)) return 'bunTest';
  if (/\btsc\b/.test(command)) return 'tsc';
  return 'other';
}

function detectPackage(command: string, tool: VerificationTool): VerificationPackage {
  if (/rapitas-backend/.test(command)) return 'backend';
  if (/rapitas-frontend/.test(command)) return 'frontend';
  // The runner calls bun test only in the backend and vitest only in the frontend.
  if (tool === 'bunTest') return 'backend';
  if (tool === 'vitest') return 'frontend';
  return null;
}

/**
 * Summarise a self-verification command for display.
 *
 * @param command - Recorded command line / 記録されたコマンド行
 * @returns Tool, package and number of file arguments / ツール・パッケージ・対象ファイル数
 */
export function labelVerificationCommand(command: string): VerificationCommandLabel {
  const tool = detectTool(command);
  const args = command.match(/"[^"]*"|\S+/g) ?? [];
  const fileCount = args
    .slice(1)
    .map((a) => a.replace(/^"|"$/g, ''))
    .filter((a) => !a.startsWith('-') && !a.includes('=') && FILE_ARG.test(a)).length;
  return { tool, pkg: detectPackage(command, tool), fileCount };
}
