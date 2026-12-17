/**
 * ScreenMockChooser.comments.test
 *
 * Pins what the chooser sends with comments: none when there are none (the answer is what it
 * always was), the comments of the shown mock when there are some, the button wording, the
 * hidden "none of these" field, and the three answers of the one-mock check.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ScreenMockChooser } from './ScreenMockChooser';
import type { ScreenMockItem } from './screen-mock-payload';
import { addComment, openDraft, FRAME_ANSWER } from './screen-mock-comment-test-helpers';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

const MOCKS: ScreenMockItem[] = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `狙い${n}`,
  html: `<p>案 ${n}</p>`,
}));

async function setup(props: Partial<React.ComponentProps<typeof ScreenMockChooser>> = {}) {
  const onSubmit = vi.fn();
  render(
    <ScreenMockChooser
      questionId="screen-mock-r1"
      mocks={MOCKS}
      submitting={false}
      onSubmit={onSubmit}
      {...props}
    />,
  );
  await act(async () => {});
  return onSubmit;
}
const select = () => screen.getByTestId('screen-mock-viewer-select');
const reasonField = () => screen.queryByTestId('screen-mock-viewer-reason');

describe('ScreenMockChooser with comments', () => {
  it('sends the unchanged payload when there are no comments', async () => {
    const onSubmit = await setup();
    fireEvent.click(select());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]).toHaveLength(2);
    expect(onSubmit.mock.calls[0][1]).toEqual([
      { questionId: 'screen-mock-r1', selectedKey: 'mock-1' },
    ]);
  });

  it('sends the comments of the shown mock with the selection', async () => {
    const onSubmit = await setup();
    await addComment('見出しを大きく');
    fireEvent.click(select());
    const [, selections, comments] = onSubmit.mock.calls[0];
    expect(selections).toEqual([{ questionId: 'screen-mock-r1', selectedKey: 'mock-1' }]);
    expect(comments).toEqual([
      {
        text: '見出しを大きく',
        target: { ...FRAME_ANSWER },
      },
    ]);
  });

  it('shows the redo-all field only without comments', async () => {
    await setup();
    expect(reasonField()).not.toBeNull();
    await addComment('x');
    expect(reasonField()).toBeNull();
    expect(screen.queryByTestId('screen-mock-viewer-reject')).toBeNull();
  });

  it('hides the redo-all field while any mock has a comment and brings it back on delete', async () => {
    await setup();
    await addComment('x');
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-2'));
    expect(reasonField()).toBeNull();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-1'));
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    fireEvent.click(screen.getByTestId('screen-mock-comment-delete'));
    expect(reasonField()).not.toBeNull();
    expect(screen.queryByTestId('screen-mock-comment-rect-1')).toBeNull();
  });

  it('words the choose button as a redraw once the shown mock has comments', async () => {
    await setup();
    expect(select().textContent).toBe('selectThis');
    await addComment('x');
    expect(select().textContent).toBe('selectWithComments|1');
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-2'));
    expect(select().textContent).toBe('selectThis');
  });

  it('keeps comments per mock when switching', async () => {
    await setup();
    await addComment('x');
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-2'));
    expect(screen.queryByTestId('screen-mock-comment-rect-1')).toBeNull();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-1'));
    expect(screen.getByTestId('screen-mock-comment-rect-1')).toBeTruthy();
  });

  it('does not switch mocks with the arrow keys while typing a comment', async () => {
    await setup();
    await addComment('x');
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    fireEvent.keyDown(screen.getByTestId('screen-mock-comment-text'), { key: 'ArrowRight' });
    expect(screen.getByTestId('screen-mock-viewer-heading').textContent).toContain('position|1|3');
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(screen.getByTestId('screen-mock-viewer-heading').textContent).toContain('position|2|3');
  });

  it('refuses a second send before the parent flips submitting', async () => {
    const onSubmit = await setup();
    await addComment('x');
    fireEvent.click(select());
    fireEvent.click(select());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('limits through the frame answer path', () => {
  const save = () => screen.getByTestId('screen-mock-comment-save') as HTMLButtonElement;
  const type = (v: string) =>
    fireEvent.change(screen.getByTestId('screen-mock-comment-text'), { target: { value: v } });

  it('blocks save at the 20 comment cap', async () => {
    await setup();
    for (let i = 0; i < 20; i += 1) await addComment(`c${i}`, 15 + i, 25);
    expect(screen.getByTestId('screen-mock-comment-number-20')).toBeTruthy();
    await openDraft(5, 5);
    type('21st');
    expect(save().disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('commentCap|20');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('screen-mock-comment-rect-21')).toBeNull();
  });

  it('limits a comment to 1000 characters', async () => {
    const onSubmit = await setup();
    await openDraft();
    type('a'.repeat(1001));
    expect(save().disabled).toBe(true);
    type('a'.repeat(1000));
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    fireEvent.click(select());
    expect(onSubmit.mock.calls[0][2][0].text).toHaveLength(1000);
  });

  it('discards the draft on Escape and keeps the saved comments', async () => {
    await setup();
    await addComment('keep');
    await openDraft(30, 30);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    expect(screen.getByTestId('screen-mock-comment-rect-1')).toBeTruthy();
    expect(select().textContent).toBe('selectWithComments|1');
  });

  it('renumbers after delete', async () => {
    const onSubmit = await setup();
    await addComment('first', 15, 25);
    await addComment('second', 16, 25);
    await addComment('third', 17, 25);
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    fireEvent.click(screen.getByTestId('screen-mock-comment-delete'));
    expect(screen.queryByTestId('screen-mock-comment-rect-3')).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    expect((screen.getByTestId('screen-mock-comment-text') as HTMLTextAreaElement).value).toBe(
      'second',
    );
    fireEvent.click(select());
    expect(onSubmit.mock.calls[0][2].map((c: { text: string }) => c.text)).toEqual([
      'second',
      'third',
    ]);
  });

  it('drops a drag in progress when another mock is shown', async () => {
    await setup();
    await openDraft();
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-e'), {
      clientX: 10,
      clientY: 10,
    });
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-2'));
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: 90, clientY: 10 });
    });
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    expect(screen.queryByTestId('screen-mock-comment-unreadable')).toBeNull();
  });
});

describe('ScreenMockChooser one-mock check', () => {
  const single = {
    mocks: [{ id: 'mock-1', summary: '作り直し', html: '<p>一枚</p>' }],
    single: true,
    priorComments: [
      { text: '前の回の指摘', target: { ...FRAME_ANSWER } },
      { text: '全体へ', target: null },
    ],
  };

  it('lists the earlier comments with numbers and does not overlay them', async () => {
    await setup(single);
    const list = screen.getByTestId('screen-mock-prior-comments');
    expect(list.textContent).toContain('前の回の指摘');
    expect(list.textContent).toContain('headingElement|div|hi');
    expect(list.textContent).toContain('priorWhole');
    expect(screen.queryByTestId('screen-mock-comment-rect-1')).toBeNull();
    expect(reasonField()).toBeNull();
  });

  it('proceeds with no new comments', async () => {
    const onSubmit = await setup(single);
    expect(select().textContent).toBe('singleProceed');
    fireEvent.click(select());
    expect(onSubmit.mock.calls[0]).toHaveLength(2);
    expect(onSubmit.mock.calls[0][1]).toEqual([
      { questionId: 'screen-mock-r1', selectedKey: 'proceed' },
    ]);
  });

  it('sends only the new comments for another redraw', async () => {
    const onSubmit = await setup(single);
    await addComment('もう少し');
    expect(select().textContent).toBe('singleSend');
    fireEvent.click(select());
    const [, selections, comments] = onSubmit.mock.calls[0];
    expect(selections).toEqual([{ questionId: 'screen-mock-r1', selectedKey: 'send-comments' }]);
    expect(comments).toHaveLength(1);
    expect(comments[0].text).toBe('もう少し');
  });

  it('goes back to the three', async () => {
    const onSubmit = await setup(single);
    fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
    expect(onSubmit).toHaveBeenCalledWith(expect.any(String), [
      { questionId: 'screen-mock-r1', selectedKey: 'back-to-three' },
    ]);
  });

  it('blocks a single mock that is not flagged as the check', async () => {
    await setup({ mocks: single.mocks });
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
