'use client';
/**
 * useReplyConfirm
 *
 * The two halves of answering a workflow question from ラピ's chat: asking
 * ラピ which task and which options the sentence meant
 * (`POST /assistant/reply-draft`, which sends nothing), and — only when the
 * person presses the button — sending the answer through the same human
 * route the task screen and the notification toast use, with the human
 * header. ラピ's backend never sends it (capabilities.decisions.test.ts).
 *
 * Not responsible for drawing.
 */
import { useCallback, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';
import {
  composeStructuredAnswer,
  type StructuredQuestion,
} from '@/components/workflow/workflow-question-utils';

const logger = createLogger('rapi-reply');

/** One option as the reply draft carries it. */
export interface ReplyOption {
  key: string;
  label: string;
  consequence: string;
  warnings: Array<'mutatesGate' | 'requiresOperatorAction'>;
}

export interface ReplyQuestion {
  id: string;
  summary: string;
  options: ReplyOption[];
  recommended: string;
  recommendedReason: string;
  freeTextRequired: boolean;
  selectedKey: string | null;
  note?: 'keyMissing' | 'noRecommendation' | 'freeText';
}

/** What `POST /assistant/reply-draft` proposes. Mirrors the backend's `ReplyDraft`. */
export type ReplyDraft =
  | { status: 'ready'; taskId: number; title: string; kind?: string; questions: ReplyQuestion[] }
  | { status: 'choose'; candidates: Array<{ id: number; title: string }> }
  | { status: 'none' }
  | { status: 'notAwaiting'; taskId: number; title: string; workflowStatus: string | null }
  | { status: 'notFound'; taskId: number }
  | { status: 'noBlock'; taskId: number; title: string; firstLine: string | null };

/** Per-question answer on screen. */
export interface ReplyAnswer {
  key: string | null;
  freeText: string;
}

/** The outcome of pressing the button. */
export type ReplySent = { ok: true } | { ok: false; status: number };

/**
 * Turn a draft question into the shape `composeStructuredAnswer` folds.
 *
 * @param q - The draft question / 下書きの質問
 * @returns The structured question / 構造化された質問
 */
export function toStructuredQuestion(q: ReplyQuestion): StructuredQuestion {
  return {
    id: q.id,
    summary: q.summary,
    options: q.options.map((o) => ({ key: o.key, label: o.label, consequence: o.consequence })),
    freeTextRequired: q.freeTextRequired,
    freeTextReason: null,
    recommendedKey: q.recommended || null,
    recommendedReason: q.recommendedReason || null,
  };
}

/**
 * Hold the reply draft, the person's choices, and the send.
 *
 * @returns The draft, the answers, and the actions / 下書き・回答・操作
 */
export function useReplyConfirm() {
  const [draft, setDraft] = useState<ReplyDraft | null>(null);
  const [answers, setAnswers] = useState<ReplyAnswer[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<ReplySent | null>(null);
  // A ref, not the state: two clicks in one frame both see sending=false.
  const inFlight = useRef(false);

  const propose = useCallback(async (text: string, recentTaskId?: number) => {
    setLoading(true);
    setError(false);
    setSent(null);
    try {
      const res = await fetch(`${API_BASE_URL}/assistant/reply-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, ...(recentTaskId ? { recentTaskId } : {}) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { draft: ReplyDraft };
      setDraft(data.draft);
      setAnswers(
        data.draft.status === 'ready'
          ? data.draft.questions.map((q) => ({ key: q.selectedKey, freeText: '' }))
          : [],
      );
    } catch (err) {
      logger.warn({ err }, 'reply draft failed');
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  const choose = useCallback((index: number, patch: Partial<ReplyAnswer>) => {
    setAnswers((prev) => prev.map((a, i) => (i === index ? { ...a, ...patch } : a)));
  }, []);

  /** Every question has a picked key or free text. */
  const complete =
    draft?.status === 'ready' &&
    answers.length === draft.questions.length &&
    answers.every((a) => a.key !== null || a.freeText.trim().length > 0);

  const send = useCallback(async () => {
    if (draft?.status !== 'ready' || !complete || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    const { answerText, selections } = composeStructuredAnswer(
      draft.questions.map(toStructuredQuestion),
      answers,
    );
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/tasks/${draft.taskId}/answer-question`, {
        method: 'POST',
        // The human header, as the task screen sends it: this is the person's
        // answer, pressed on this card. The backend refuses it without.
        headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
        body: JSON.stringify({ answer: answerText, selections }),
      });
      setSent(res.ok ? { ok: true } : { ok: false, status: res.status });
    } catch (err) {
      logger.warn({ err }, 'reply send failed');
      setSent({ ok: false, status: 0 });
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }, [answers, complete, draft]);

  return { draft, answers, loading, error, sending, sent, complete, propose, choose, send };
}
