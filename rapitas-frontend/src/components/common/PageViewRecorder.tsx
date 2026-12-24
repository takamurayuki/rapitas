'use client';

/**
 * PageViewRecorder
 *
 * Reports each screen the main window moves to. Draws nothing. Rendered inside
 * MainWindowOnly so popup windows are not counted.
 */
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { createPageViewTracker, sendPageView } from '@/lib/page-view/page-view-tracker';

export function PageViewRecorder() {
  const pathname = usePathname();
  const [track] = useState(() => createPageViewTracker(sendPageView));

  useEffect(() => track(pathname), [pathname, track]);

  return null;
}
