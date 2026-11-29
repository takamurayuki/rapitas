import { describe, expect, it } from 'vitest';
import { labelVerificationCommand } from './verification-command-label';

describe('labelVerificationCommand', () => {
  it('labels a backend eslint run and counts its files', () => {
    expect(
      labelVerificationCommand(
        '"rapitas-backend\\node_modules\\.bin\\eslint.cmd" --format json "services/a.ts" "services/a.test.ts"',
      ),
    ).toEqual({ tool: 'eslint', pkg: 'backend', fileCount: 2 });
  });

  it('labels a frontend prettier check', () => {
    expect(
      labelVerificationCommand(
        '"rapitas-frontend\\node_modules\\.bin\\prettier.cmd" --check --ignore-unknown "src/x.ts"',
      ),
    ).toEqual({ tool: 'prettier', pkg: 'frontend', fileCount: 1 });
  });

  it('does not count reporter output paths as files', () => {
    expect(
      labelVerificationCommand(
        'bun test --isolate --max-concurrency=2 "a.test.ts" "b.test.ts" --reporter=junit --reporter-outfile="<外部パス>/report.xml"',
      ),
    ).toEqual({ tool: 'bunTest', pkg: 'backend', fileCount: 2 });
  });

  it('labels pnpm exec vitest as a frontend test run', () => {
    expect(
      labelVerificationCommand(
        'pnpm exec vitest run --maxWorkers=2 "src/a.test.ts" --outputFile.json="<外部パス>/report.json"',
      ),
    ).toEqual({ tool: 'vitest', pkg: 'frontend', fileCount: 1 });
  });

  it('falls back to other for an unknown command', () => {
    expect(labelVerificationCommand('cargo check --workspace')).toEqual({
      tool: 'other',
      pkg: null,
      fileCount: 0,
    });
  });
});
