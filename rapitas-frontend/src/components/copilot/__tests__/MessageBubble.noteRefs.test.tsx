/**
 * MessageBubble.noteRefs.test
 *
 * In the task consult chat, a reply that was given notes shows them as chips
 * under the text (nav78 design §2.5); the reply text itself stays as written.
 */
import { render, screen } from '@testing-library/react';
import { MessageBubble } from '../MessageBubble';
import type { CopilotMessage } from '../useCopilotChat';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const REF = { noteId: 'n1', title: '議事録', updatedAt: '2026-12-06T00:00:00.000Z' };
const reply: CopilotMessage = {
  id: 'a1',
  role: 'assistant',
  content: '木曜に出します。',
  createdAt: '2026-12-06T00:00:00Z',
};

describe('MessageBubble — note references', () => {
  it('shows the heading and the chip under a reply given notes', () => {
    render(<MessageBubble msg={{ ...reply, references: [REF] }} />);
    expect(screen.getByText('heading')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '議事録' })).toBeInTheDocument();
  });

  it('shows no chips without references', () => {
    render(<MessageBubble msg={reply} />);
    expect(screen.queryByTestId('note-reference-chips')).toBeNull();
  });
});
