/**
 * RapiThreadNoteRefs.test
 *
 * A reply in ラピ's panel that was given notes shows them under it, headed
 * 「回答時に渡したノート」, for as long as the panel holds the line
 * (nav78 design §2.5). A reply without references shows no chips.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
vi.mock('../../../intake', () => ({
  TaskWatch: () => null,
  TaskIntake: () => null,
  TaskAsk: () => null,
  TaskConsult: () => null,
  TaskTidy: () => null,
  TaskRoadmap: () => null,
}));
vi.mock('../../../intake/change', () => ({ TaskChange: () => null }));

import { RapiThread } from '../RapiThread';

const REF = { noteId: 'n1', title: '議事録', updatedAt: '2026-12-06T00:00:00.000Z' };

describe('note references in the panel thread', () => {
  it('shows the chips under a reply given notes', () => {
    render(
      <RapiThread
        sending={false}
        rethinkAsPlan={() => {}}
        messages={[
          {
            id: 1,
            clientId: 'c1',
            role: 'assistant',
            text: '答え',
            inHistory: true,
            references: [REF],
          },
        ]}
      />,
    );
    expect(screen.getByText('copilot.noteRefs.heading')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '議事録' })).toBeInTheDocument();
  });

  it('shows none under a reply without references', () => {
    render(
      <RapiThread
        sending={false}
        rethinkAsPlan={() => {}}
        messages={[{ id: 1, clientId: 'c1', role: 'assistant', text: '答え', inHistory: true }]}
      />,
    );
    expect(screen.queryByTestId('note-reference-chips')).toBeNull();
  });
});
