/**
 * ImplementationTab.test
 *
 * The 実装 tab must show the changed files, the plan correspondence, commits
 * and PR, the self-verification result and a working link to the execution log.
 */
import { render, screen, within } from '@testing-library/react';
import { ImplementationTab } from './ImplementationTab';
import type { ImplementationSummary } from './implementation-summary.types';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

const summary: ImplementationSummary = {
  taskId: 5,
  files: {
    source: 'worktree',
    items: [
      { path: 'src/changed.ts', status: 'modified', additions: 12, deletions: 3 },
      { path: 'logo.png', status: 'added', additions: null, deletions: null },
    ],
    error: null,
  },
  plan: { status: 'ok', untouched: ['src/planned.ts'], unplanned: ['logo.png'] },
  commits: {
    source: 'worktree',
    items: [{ sha: 'abcdef1234567890', subject: 'feat: add thing' }],
    error: null,
  },
  branch: 'feature/t5-thing',
  pullRequest: {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    state: 'open',
    ciStatus: 'pass',
  },
  verification: {
    runId: 'r1',
    status: 'completed',
    ok: false,
    unverifiable: false,
    finishedAt: '2026-01-01T00:00:00.000Z',
    stale: true,
    checkCounts: { passed: 3, failed: 1, unknown: 2 },
    testPassed: 40,
    testFailed: 2,
    tests: [{ command: 'bun test a.test.ts', exitCode: 1 }],
    checks: [
      { name: 'test', ran: true, ok: false, errorCount: 2, advisory: false, details: 'boom' },
    ],
  },
};

const show = (
  over: Partial<ImplementationSummary> | null = {},
  props: { error?: boolean; isLoading?: boolean } = {},
) =>
  render(
    <ImplementationTab
      taskId={5}
      summary={over === null ? null : { ...summary, ...over }}
      error={props.error ?? false}
      isLoading={props.isLoading ?? false}
    />,
  );

describe('ImplementationTab', () => {
  it.each(['indeterminate', 'unverifiable'])('%s の検査を通過と表示しない', (flag) => {
    show({
      verification: {
        ...summary.verification!,
        checks: [
          {
            name: 'typecheck',
            ran: true,
            ok: true,
            errorCount: 0,
            advisory: false,
            details: '',
            [flag]: true,
          },
        ],
      },
    });
    expect(screen.queryByText(/typecheck: verification.result.passed/)).toBeNull();
    expect(screen.getByText(/typecheck: verification.unverifiable/)).toBeInTheDocument();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows changed files, plan correspondence, commits, PR and verification', () => {
    show();

    const files = screen.getByTestId('implementation-files');
    expect(within(files).getByText('src/changed.ts')).toBeInTheDocument();
    expect(within(files).getByText('+12')).toBeInTheDocument();
    expect(within(files).getByText('-3')).toBeInTheDocument();

    const plan = screen.getByTestId('implementation-plan');
    expect(within(plan).getByText('src/planned.ts')).toBeInTheDocument();
    expect(within(plan).getByText('logo.png')).toBeInTheDocument();

    const commits = screen.getByTestId('implementation-commits');
    expect(within(commits).getByText('feat: add thing')).toBeInTheDocument();
    expect(within(commits).getByText('feature/t5-thing')).toBeInTheDocument();
    expect(within(commits).getByRole('link', { name: /#42/ })).toHaveAttribute(
      'href',
      'https://github.com/o/r/pull/42',
    );
    expect(within(commits).getByText(/ci\.pass/)).toBeInTheDocument();

    const verification = screen.getByTestId('implementation-verification');
    expect(
      within(verification).getByText(/checkCounts.*"passed":3,"failed":1,"unknown":2/),
    ).toBeInTheDocument();
    expect(within(verification).getByText(/testPassed.*40/)).toBeInTheDocument();
    expect(within(verification).getByText(/testFailed.*2/)).toBeInTheDocument();
    expect(within(verification).getByText('bun test a.test.ts')).toBeInTheDocument();
    // The long command folds away behind a short tool / package / file-count label.
    expect(within(verification).getByText('verification.tool.bunTest')).toBeInTheDocument();
    expect(within(verification).getByText(/verification\.fileCount.*1/)).toBeInTheDocument();
    expect(within(verification).getByText('verification.stale')).toBeInTheDocument();
  });

  it('keeps check details closed until opened', () => {
    show();
    const details = screen.getByText('boom').closest('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
  });

  it('says nothing changed, with no plan, PR or verification record', () => {
    show({
      files: { source: 'none', items: [], error: null },
      plan: { status: 'no_plan', untouched: [], unplanned: [] },
      commits: { source: 'none', items: [], error: null },
      branch: null,
      pullRequest: null,
      verification: null,
    });

    expect(screen.getByText('noFiles')).toBeInTheDocument();
    expect(screen.getByText('planStatus.no_plan')).toBeInTheDocument();
    expect(screen.getByText('noCommits')).toBeInTheDocument();
    expect(screen.getByText('noPullRequest')).toBeInTheDocument();
    expect(screen.getByText('verification.none')).toBeInTheDocument();
  });

  it('never presents a read failure as "no change"', () => {
    show({
      files: { source: 'none', items: [], error: 'base_not_found' },
      plan: { status: 'unknown', untouched: [], unplanned: [] },
      commits: { source: 'none', items: [], error: 'pull_request_failed' },
    });

    expect(screen.getByText('errors.base_not_found')).toBeInTheDocument();
    expect(screen.queryByText('noFiles')).toBeNull();
    expect(screen.queryByText('noCommits')).toBeNull();
  });

  it('shows loading, fetch failure, and keeps the old summary on a failed reload', () => {
    show(null, { isLoading: true });
    expect(screen.getByText('loading')).toBeInTheDocument();

    show(null, { error: true });
    expect(screen.getByText('loadFailed')).toBeInTheDocument();

    show({}, { error: true });
    expect(screen.getByText('src/changed.ts')).toBeInTheDocument();
  });

  it('reports missing counts and a running job without zero counts', () => {
    const verification = summary.verification!;
    const noCount = show({ verification: { ...verification, testPassed: null } });
    expect(screen.getByText('verification.testPassedUnrecorded')).toBeInTheDocument();
    noCount.unmount();

    const notRun = show({
      verification: { ...verification, testPassed: null, testFailed: null, checks: [] },
    });
    expect(screen.getByText('verification.testNotRun')).toBeInTheDocument();
    notRun.unmount();

    show({
      verification: {
        ...verification,
        status: 'running',
        ok: null,
        stale: null,
        checkCounts: null,
        testPassed: null,
        testFailed: null,
        tests: [],
        checks: [],
      },
    });
    expect(screen.getByText('verification.status.running')).toBeInTheDocument();
    expect(screen.queryByText(/checkCounts|testFailed|testNotRun/)).toBeNull();
  });
});

describe('ImplementationTab — conflict resolution on another PR', () => {
  const url = 'https://github.com/o/r/pull/1892';
  const conflict: NonNullable<ImplementationSummary['conflict']> = {
    prNumber: 1892,
    pullRequest: { number: 1892, url },
    status: 'found',
    commits: [{ sha: '1234567890abcdef', subject: 'merge', committedAt: '', isMerge: true }],
    files: [{ path: 'src/resolved.ts', status: 'modified', additions: 5, deletions: 7 }],
    filesError: null,
  };
  const section = () => within(screen.getByTestId('implementation-conflict'));

  it('shows the resolving commits, their note, the resolved files and the PR link', () => {
    show({ conflict });

    expect(section().getByText('conflict.title')).toBeInTheDocument();
    expect(section().getByText('conflict.commitsTitle')).toBeInTheDocument();
    expect(section().getByText('conflict.commitsNote')).toBeInTheDocument();
    expect(section().getByText('1234567')).toBeInTheDocument();
    expect(section().getByText('src/resolved.ts')).toBeInTheDocument();
    expect(section().getByText('+5')).toBeInTheDocument();
    expect(section().getByRole('link', { name: /#1892/ })).toHaveAttribute('href', url);
  });

  it.each(['not_found', 'unreadable'] as const)(
    'on %s says only that it worked on the other PR',
    (status) => {
      show({ conflict: { ...conflict, status, commits: [], files: [] } });

      expect(section().getByText('conflict.title')).toBeInTheDocument();
      expect(section().getByRole('link')).toHaveAttribute('href', url);
      expect(section().queryByText(/conflict\.(noFiles|commitsTitle|filesTitle)/)).toBeNull();
    },
  );

  it('keeps the commits and links the PR when the files cannot be read', () => {
    show({ conflict: { ...conflict, files: [], filesError: 'objects_missing' } });

    expect(section().getByText('merge')).toBeInTheDocument();
    expect(section().getByText('conflict.filesError')).toBeInTheDocument();
    expect(section().queryByText('conflict.noFiles')).toBeNull();
    expect(section().getAllByRole('link', { name: /#1892/ })).toHaveLength(2);
  });

  it('says so when the resolution does not differ from the automatic merge', () => {
    show({ conflict: { ...conflict, files: [] } });

    expect(section().getByText('conflict.noFiles')).toBeInTheDocument();
  });

  it('names the PR without a link when there is no PR record', () => {
    show({
      conflict: { ...conflict, pullRequest: null, status: 'unreadable', commits: [], files: [] },
    });

    expect(section().getByText('conflict.titleNoLink:{"number":1892}')).toBeInTheDocument();
    expect(section().queryByRole('link')).toBeNull();
  });

  it('has no conflict section for a normal task or an older backend', () => {
    show({ conflict: null });
    show();

    expect(screen.queryByTestId('implementation-conflict')).toBeNull();
  });
});
