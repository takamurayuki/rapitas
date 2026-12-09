/**
 * check-catalog/ci-job-steps
 *
 * Which steps of the required CI jobs each self-verify check stands for. Data
 * only, split out of catalog.ts (file-size limit, task 1686);
 * check-catalog.test.ts pins it to the workflow files.
 */
import type { VerificationCheckName } from '../verification-check-types';

/** One check step of a CI job and the catalog check that stands for it. */
export interface CiStepMapping {
  step: string;
  checkId: VerificationCheckName | null;
  /** Command the step runs; pinned to the workflow by the tests when set. */
  command?: string;
  /** The self-verifier runs only part of the step, so it still counts as uncovered. */
  partial?: boolean;
}

/** A required CI job (quality-gates.json `name`) and every check step in it. */
export interface CiJobMapping {
  workflow: string;
  job: string;
  steps: CiStepMapping[];
}

const step = (name: string, checkId: VerificationCheckName | null = null, command?: string) => ({
  step: name,
  checkId,
  ...(command ? { command } : {}),
});

// NOTE: A failing CI check arrives as its job name only, so a job counts as
// covered only when every check step in it maps to a self-verified check.
export const CI_JOB_STEPS: Record<string, CiJobMapping> = {
  'Lint Code': {
    workflow: 'test-lint.yml',
    job: 'lint',
    steps: [
      step(
        'Import direction and cycles',
        'import-graph',
        'node scripts/import-graph/check-import-graph.cjs',
      ),
      step('Unused files'),
      step('Check desktop SQLite Prisma generation'),
      step('Check backend TypeScript', 'typecheck', 'tsc --noEmit'),
      step('Verify SQLite generated artifacts match committed files', 'generated-sync'),
      step('Verify PostgreSQL init SQL matches the schema'),
      step('Check backend TypeScript with SQLite Prisma Client'),
      step('Check backend formatting', 'format', 'prettier --check'),
      step('Check boundary guide drift', 'generated-sync', 'bun run check:boundary-guide'),
      step('Check type-guard drift', 'generated-sync', 'bun run check:type-guards'),
      step('Check route barrel drift', 'generated-sync', 'bun run generate:route-barrels:check'),
      step('Check toolchain version drift'),
      step('Check determinism guard (advisory)'),
      step('Lint backend code', 'lint', 'bun run lint'),
      step('Lint frontend code', 'lint', 'pnpm lint'),
      step('Check frontend formatting', 'format', 'prettier --check'),
    ],
  },
  'Check Rust Code': {
    workflow: 'test-lint.yml',
    job: 'rust-check',
    steps: [
      step('Test the system-dependency installer'),
      step('Test the root script tools'),
      step('Repo hygiene'),
      step('Docs match the code', 'docs-drift', 'node scripts/docs/check-docs-drift.cjs'),
      step('Docs follow the style rules', 'docs-style', 'node scripts/docs/check-docs-style.cjs'),
      step('Quality gates match the workflows'),
      step('Test the desktop dev-server scripts'),
      step('Check Rust formatting'),
      step('Run Clippy'),
    ],
  },
  'Check Frontend': {
    workflow: 'test-lint.yml',
    job: 'check-frontend',
    steps: [
      step('Run TypeScript type check', 'typecheck', 'tsc --noEmit'),
      step('Run frontend gate tests'),
      step('Run the tests this PR adds or changes (frontend)', 'test'),
    ],
  },
  'Test Backend': {
    workflow: 'test-lint.yml',
    job: 'test-backend',
    steps: [
      // NOTE: partial — only the registration check in pretest:ci runs in self-verify.
      {
        ...step('Run backend gate suite with coverage', 'unlisted-tests', 'bun run test:ci'),
        partial: true,
      },
      step('Print backend coverage summary'),
      step('Evaluate workflow quality gates'),
      step('Run the tests this PR adds or changes (backend)', 'test'),
    ],
  },
  'Enforce per-file line limits (with ratchet baseline)': {
    workflow: 'file-size.yml',
    job: 'file-size',
    steps: [
      step('Run file-size script tests'),
      step('Run file-size check (ratchet)', 'file-size', 'node scripts/check-large-files.cjs'),
    ],
  },
  'Enforce HACK/FIXME ceilings (ADR-0004)': {
    workflow: 'todos-check.yml',
    job: 'todos',
    steps: [step('Check TODO/HACK ceiling', 'todos', 'node scripts/check-todos.cjs')],
  },
  'Secret scanning': {
    workflow: 'gitleaks.yml',
    job: 'gitleaks',
    // NOTE: partial — the check runs only when the pinned gitleaks binary is installed.
    steps: [{ ...step('Run gitleaks', 'gitleaks'), partial: true }],
  },
  'Test SQLite Compatible Suite': {
    workflow: 'test-lint.yml',
    job: 'test-sqlite',
    // NOTE: partial — only the changed tests on the list run in self-verify.
    steps: [
      {
        ...step('Run SQLite compatible tests', 'sqlite-compat', 'bun run test:sqlite'),
        partial: true,
      },
    ],
  },
};
