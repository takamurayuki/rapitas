/**
 * github-outage/tick
 *
 * The watcher's per-tick outage step: observe GitHub, then publish what waited for it (task 1732).
 * Not responsible for either — see gate.ts and publish-resume.ts.
 */
import { observeGithubOutage } from './gate';
import { resumePublishWaits } from './publish-resume';

/** Observe, then resume in the background: a publication takes minutes, a tick must not. */
export async function observeGithubOutageAndResume(): Promise<void> {
  await observeGithubOutage();
  void resumePublishWaits();
}
