/**
 * TodayTaskProgressBar.example.test
 *
 * The sample is kept although the demo route that showed it was removed. This
 * renders it so it cannot break unnoticed; without an importer it is also
 * reported as unreachable by scripts/import-graph/check-unused-files.cjs.
 */
import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, it, expect } from 'vitest';
import IntlProvider from '@/components/providers/IntlProvider';
import TodayTaskProgressBarExample from './TodayTaskProgressBar.example';

describe('TodayTaskProgressBarExample', () => {
  afterEach(cleanup);

  it('renders every sample section', () => {
    render(createElement(IntlProvider, null, createElement(TodayTaskProgressBarExample)));
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(6);
  });
});
