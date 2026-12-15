'use client';
// ImplementationSections — changed files, plan correspondence, commits and PR

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import type { ImplementationFile, ImplementationSummary } from './implementation-summary.types';

const MUTED = 'text-zinc-500 dark:text-zinc-400';
const WARN = 'text-amber-600 dark:text-amber-400';

/** Titled block of the 実装 tab. */
export function Section({
  testId,
  title,
  children,
}: {
  testId: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section data-testid={testId} className="space-y-2">
      <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{title}</h3>
      {children}
    </section>
  );
}

/** One row per changed file: path, status and line counts. */
export function FileList({ files }: { files: ImplementationFile[] }) {
  const t = useTranslations('workflowImplementation');
  return (
    <ul className="space-y-1">
      {files.map((file) => (
        <li key={file.path} className="flex flex-wrap items-baseline gap-2">
          <span className="break-all font-mono text-xs">{file.path}</span>
          <span className={`text-xs ${MUTED}`}>{t(`fileStatus.${file.status}`)}</span>
          {file.additions !== null && (
            <span className="font-mono text-xs text-green-600 dark:text-green-400">
              +{file.additions}
            </span>
          )}
          {file.deletions !== null && (
            <span className="font-mono text-xs text-red-600 dark:text-red-400">
              -{file.deletions}
            </span>
          )}
          {file.additions === null && file.deletions === null && (
            <span className={`text-xs ${MUTED}`}>{t('linesUnknown')}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Changed files with their line counts. */
export function FilesSection({ files }: { files: ImplementationSummary['files'] }) {
  const t = useTranslations('workflowImplementation');
  return (
    <Section testId="implementation-files" title={t('filesTitle')}>
      {files.source !== 'none' && (
        <p className={`text-xs ${MUTED}`}>{t(`source.${files.source}`)}</p>
      )}
      {files.error && <p className={WARN}>{t(`errors.${files.error}`)}</p>}
      {/* A failed read has no files either, and must not read as "no change". */}
      {!files.error && files.items.length === 0 && <p className={MUTED}>{t('noFiles')}</p>}
      <FileList files={files.items} />
    </Section>
  );
}

function PathList({ label, paths }: { label: string; paths: string[] }) {
  const t = useTranslations('workflowImplementation');
  return (
    <div>
      <p className={`text-xs ${MUTED}`}>{label}</p>
      {paths.length === 0 ? (
        <p>{t('none')}</p>
      ) : (
        <ul className="space-y-0.5">
          {paths.map((path) => (
            <li key={path} className="break-all font-mono text-xs">
              {path}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Planned-but-untouched and touched-but-unplanned files. */
export function PlanSection({ plan }: { plan: ImplementationSummary['plan'] }) {
  const t = useTranslations('workflowImplementation');
  return (
    <Section testId="implementation-plan" title={t('planTitle')}>
      {plan.status === 'ok' ? (
        <>
          <PathList label={t('untouched')} paths={plan.untouched} />
          <PathList label={t('unplanned')} paths={plan.unplanned} />
        </>
      ) : (
        <p className={MUTED}>{t(`planStatus.${plan.status}`)}</p>
      )}
    </Section>
  );
}

/** Branch, commits, PR number and CI state. */
export function CommitsSection({ summary }: { summary: ImplementationSummary }) {
  const t = useTranslations('workflowImplementation');
  const { commits, branch, pullRequest } = summary;
  return (
    <Section testId="implementation-commits" title={t('commitsTitle')}>
      <p>
        <span className={`text-xs ${MUTED}`}>{t('branch')} </span>
        <span className="break-all font-mono text-xs">{branch ?? t('none')}</span>
      </p>
      {pullRequest ? (
        <p className="flex flex-wrap items-baseline gap-2">
          <a
            href={pullRequest.url}
            target="_blank"
            rel="noreferrer"
            className="text-indigo-600 underline dark:text-indigo-400"
          >
            PR #{pullRequest.number}
          </a>
          <span className={`text-xs ${MUTED}`}>{pullRequest.state}</span>
          <span className="text-xs">CI: {t(`ci.${pullRequest.ciStatus}`)}</span>
        </p>
      ) : (
        <p className={MUTED}>{t('noPullRequest')}</p>
      )}
      {commits.error && <p className={WARN}>{t(`errors.${commits.error}`)}</p>}
      {!commits.error && commits.items.length === 0 && <p className={MUTED}>{t('noCommits')}</p>}
      <ul className="space-y-0.5">
        {commits.items.map((commit) => (
          <li key={commit.sha} className="flex items-baseline gap-2">
            <span className={`font-mono text-xs ${MUTED}`}>{commit.sha.slice(0, 7)}</span>
            <span className="break-all">{commit.subject}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
