'use client';
// ImplementationConflictSection — what a conflict resolution did on the other PR

import { useTranslations } from 'next-intl';
import { FileList, Section } from './ImplementationSections';
import type { ImplementationConflict } from './implementation-summary.types';

const MUTED = 'text-zinc-500 dark:text-zinc-400';
const WARN = 'text-amber-600 dark:text-amber-400';

function PrLink({ pr }: { pr: NonNullable<ImplementationConflict['pullRequest']> }) {
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      className="text-indigo-600 underline dark:text-indigo-400"
    >
      PR #{pr.number}
    </a>
  );
}

/**
 * The other pull request a conflict-resolution task worked on. Anything short of
 * identified commits shows only where the work went, never "nothing resolved".
 *
 * @param conflict - Conflict section of the summary / 解消の区分
 */
export function ImplementationConflictSection({ conflict }: { conflict: ImplementationConflict }) {
  const t = useTranslations('workflowImplementation');
  const { pullRequest, prNumber, status, commits, files, filesError } = conflict;
  return (
    <Section
      testId="implementation-conflict"
      title={pullRequest ? t('conflict.title') : t('conflict.titleNoLink', { number: prNumber })}
    >
      {pullRequest && (
        <p>
          <PrLink pr={pullRequest} />
        </p>
      )}
      {status === 'found' && (
        <>
          <p className={`text-xs ${MUTED}`}>{t('conflict.commitsTitle')}</p>
          <p className={`text-xs ${MUTED}`}>{t('conflict.commitsNote')}</p>
          <ul className="space-y-0.5">
            {commits.map((commit) => (
              <li key={commit.sha} className="flex items-baseline gap-2">
                <span className={`font-mono text-xs ${MUTED}`}>{commit.sha.slice(0, 7)}</span>
                <span className="break-all">{commit.subject}</span>
              </li>
            ))}
          </ul>
          <p className={`text-xs ${MUTED}`}>{t('conflict.filesTitle')}</p>
          {filesError ? (
            <p className="flex flex-wrap items-baseline gap-2">
              <span className={WARN}>{t('conflict.filesError')}</span>
              {pullRequest && <PrLink pr={pullRequest} />}
            </p>
          ) : files.length === 0 ? (
            <p className={MUTED}>{t('conflict.noFiles')}</p>
          ) : (
            <FileList files={files} />
          )}
        </>
      )}
    </Section>
  );
}
