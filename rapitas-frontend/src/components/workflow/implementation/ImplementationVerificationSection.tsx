'use client';
// ImplementationVerificationSection — self-verification counts and details

import { useTranslations } from 'next-intl';
import { Section } from './ImplementationSections';
import type { ImplementationVerification } from './implementation-summary.types';

const MUTED = 'text-zinc-500 dark:text-zinc-400';
const WARN = 'text-amber-600 dark:text-amber-400';

type Check = ImplementationVerification['checks'][number];

function checkResultKey(check: Check) {
  if (check.indeterminate || check.unverifiable) return 'verification.unverifiable';
  if (!check.ran) return 'verification.result.notRun';
  return check.ok ? 'verification.result.passed' : 'verification.result.failed';
}

/** Test case counts; failures are counted in execution units, not cases. */
function TestCounts({ verification }: { verification: ImplementationVerification }) {
  const t = useTranslations('workflowImplementation');
  const testRan = verification.checks.some((c) => c.name === 'test' && c.ran);
  return (
    <>
      <p>
        {verification.testPassed === null
          ? t('verification.testPassedUnrecorded')
          : t('verification.testPassed', { count: verification.testPassed })}
      </p>
      <p>
        {!testRan
          ? t('verification.testNotRun')
          : verification.testFailed === null
            ? t('verification.testUndecided')
            : t('verification.testFailed', { count: verification.testFailed })}
      </p>
    </>
  );
}

/** Latest self-verification of the implementer. */
export function ImplementationVerificationSection({
  verification,
}: {
  verification: ImplementationVerification | null;
}) {
  const t = useTranslations('workflowImplementation');
  return (
    <Section testId="implementation-verification" title={t('verification.title')}>
      {!verification ? (
        <p className={MUTED}>{t('verification.none')}</p>
      ) : (
        <>
          <p>{t(`verification.status.${verification.status}`)}</p>
          {verification.unverifiable && <p className={WARN}>{t('verification.unverifiable')}</p>}
          {verification.stale && <p className={WARN}>{t('verification.stale')}</p>}
          {/* Without recorded checks there are no counts: zeros would mislead. */}
          {verification.checkCounts && (
            <>
              <p>{t('verification.checkCounts', verification.checkCounts)}</p>
              <TestCounts verification={verification} />
            </>
          )}
          {verification.tests.length > 0 && (
            <ul className="space-y-0.5">
              {verification.tests.map((test, index) => (
                <li key={`${index}:${test.command}`} className="flex items-baseline gap-2">
                  <span className="break-all font-mono text-xs">{test.command}</span>
                  <span className={`shrink-0 text-xs ${MUTED}`}>exit {test.exitCode ?? '-'}</span>
                </li>
              ))}
            </ul>
          )}
          {verification.checks.map((check, index) => (
            <details
              key={`${index}:${check.name}`}
              className="rounded border border-zinc-200 dark:border-zinc-700"
            >
              <summary className="cursor-pointer px-2 py-1 text-xs">
                {check.name}: {t(checkResultKey(check))}
                {check.errorCount > 0 && ` (${check.errorCount})`}
                {check.advisory && ` ${t('verification.advisory')}`}
              </summary>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all px-2 py-1 text-xs">
                {check.details}
              </pre>
            </details>
          ))}
        </>
      )}
    </Section>
  );
}
