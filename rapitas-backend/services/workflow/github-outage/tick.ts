/**
 * github-outage/tick
 *
 * The watcher's per-tick outage step: observe GitHub, then publish what waited for it (task 1732).
 * The same tick also drives the waits for a silent review jury (task 1874).
 * Not responsible for any of them — see gate.ts, publish-resume.ts and jury-wait/.
 */
import { observeGithubOutage } from './gate';
import { resumePublishWaits } from './publish-resume';

/** Observe, then resume in the background: a publication or a review takes minutes, a tick must not. */
export async function observeGithubOutageAndResume(): Promise<void> {
  await observeGithubOutage();
  void resumePublishWaits();
  // Lazy: the watcher loads this module. resumeJuryWaits itself never throws.
  void import('../jury-wait/jury-wait-resume').then((m) => m.resumeJuryWaits()).catch(() => {});
}
