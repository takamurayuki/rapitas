'use client';
// ImplementationVerificationSection — self-verification counts and details

import { useTranslations } from 'next-intl';
import { Section } from './ImplementationSections';
import type { ImplementationVerification } from './implementation-summary.types';
import { labelVerificationCommand } from './verification-command-label';

const MUTED = 'text-zinc-500 dark:text-zinc-400';
const WARN = 'text-amber-600 dark:text-amber-400';
const CHIP = 'rounded-full px-2 py-0.5 text-xs font-medium';
const TONE = {
  ok: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  bad: 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300',
  neutral: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300',
} as const;

type Check = ImplementationVerification['checks'][number];
type Tone = keyof typeof TONE;

function checkResultKey(check: Check) {
  if (check.indeterminate || check.unverifiable) return 'verification.unverifiable';
  if (!check.ran) return 'verification.result.notRun';
  return check.ok ? 'verification.result.passed' : 'verification.result.failed';
}

function checkTone(check: Check): Tone {
  if (check.indeterminate || check.unverifiable || !check.ran) return 'neutral';
  return check.ok ? 'ok' : 'bad';
}

function exitTone(exitCode: number | null): Tone {
  if (exitCode === null) return 'neutral';
  return exitCode === 0 ? 'ok' : 'bad';
}

/** Overall verdict badge next to the run status. */
function VerdictBadge({ verification }: { verification: ImplementationVerification }) {
  const t = useTranslations('workflowImplementation');
  const tone: Tone =
    verification.unverifiable || verification.ok === null
      ? 'neutral'
      : verification.ok
        ? 'ok'
        : 'bad';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className={`${CHIP} ${TONE[tone]}`}>
        {t(`verification.status.${verification.status}`)}
      </span>
      {verification.finishedAt && (
        <span className={`text-xs ${MUTED}`}>
          {new Date(verification.finishedAt).toLocaleString()}
        </span>
      )}
    </div>
  );
}

/** Check and test counts as chips; failures are counted in execution units, not cases. */
function Counts({ verification }: { verification: ImplementationVerification }) {
  const t = useTranslations('workflowImplementation');
  const counts = verification.checkCounts;
  if (!counts) return null;
  const testRan = verification.checks.some((c) => c.name === 'test' && c.ran);
  const failedTone: Tone =
    !testRan || verification.testFailed === null
      ? 'neutral'
      : verification.testFailed > 0
        ? 'bad'
        : 'ok';
  return (
    <div className="flex flex-wrap gap-1.5">
      <span className={`${CHIP} ${TONE[counts.failed > 0 ? 'bad' : 'ok']}`}>
        {t('verification.checkCounts', counts)}
      </span>
      <span className={`${CHIP} ${TONE.neutral}`}>
        {verification.testPassed === null
          ? t('verification.testPassedUnrecorded')
          : t('verification.testPassed', { count: verification.testPassed })}
      </span>
      <span className={`${CHIP} ${TONE[failedTone]}`}>
        {!testRan
          ? t('verification.testNotRun')
          : verification.testFailed === null
            ? t('verification.testUndecided')
            : t('verification.testFailed', { count: verification.testFailed })}
      </span>
    </div>
  );
}

/** One row per command: tool, package, file count and exit code; the full line folds away. */
function Commands({ tests }: { tests: ImplementationVerification['tests'] }) {
  const t = useTranslations('workflowImplementation');
  if (tests.length === 0) return null;
  return (
    <div className="space-y-1">
      <h4 className={`text-xs font-semibold ${MUTED}`}>{t('verification.commandsTitle')}</h4>
      <ul className="divide-y divide-zinc-100 rounded border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-700">
        {tests.map((test, index) => {
          const label = labelVerificationCommand(test.command);
          return (
            <li key={`${index}:${test.command}`}>
              <details>
                <summary className="flex cursor-pointer items-center gap-2 px-2 py-1 text-xs">
                  <span className={`${CHIP} ${TONE[exitTone(test.exitCode)]}`}>
                    {test.exitCode === null
                      ? t('verification.exitNone')
                      : t('verification.exit', { code: test.exitCode })}
                  </span>
                  <span className="font-medium">{t(`verification.tool.${label.tool}`)}</span>
                  {label.pkg && (
                    <span className={MUTED}>{t(`verification.package.${label.pkg}`)}</span>
                  )}
                  {label.fileCount > 0 && (
                    <span className={MUTED}>
                      {t('verification.fileCount', { count: label.fileCount })}
                    </span>
                  )}
                </summary>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all bg-zinc-50 px-2 py-1 font-mono text-xs dark:bg-zinc-900">
                  {test.command}
                </pre>
              </details>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Per-check results; details fold away. */
function Checks({ checks }: { checks: Check[] }) {
  const t = useTranslations('workflowImplementation');
  if (checks.length === 0) return null;
  return (
    <div className="space-y-1">
      <h4 className={`text-xs font-semibold ${MUTED}`}>{t('verification.checksTitle')}</h4>
      {checks.map((check, index) => (
        <details
          key={`${index}:${check.name}`}
          className="rounded border border-zinc-200 dark:border-zinc-700"
        >
          <summary className="flex cursor-pointer items-center gap-2 px-2 py-1 text-xs">
            <span className={`${CHIP} ${TONE[checkTone(check)]}`}>
              {check.name}: {t(checkResultKey(check))}
            </span>
            {check.errorCount > 0 && <span className={WARN}>({check.errorCount})</span>}
            {check.advisory && <span className={MUTED}>{t('verification.advisory')}</span>}
          </summary>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all px-2 py-1 text-xs">
            {check.details}
          </pre>
        </details>
      ))}
    </div>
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
        <div className="space-y-3">
          <VerdictBadge verification={verification} />
          {verification.unverifiable && <p className={WARN}>{t('verification.unverifiable')}</p>}
          {verification.stale && <p className={WARN}>{t('verification.stale')}</p>}
          {/* Without recorded checks there are no counts: zeros would mislead. */}
          <Counts verification={verification} />
          <Commands tests={verification.tests} />
          <Checks checks={verification.checks} />
        </div>
      )}
    </Section>
  );
}
