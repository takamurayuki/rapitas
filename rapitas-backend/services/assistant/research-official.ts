/**
 * research-official
 *
 * Looks an exam's schedule up on the official site only. The backend fetches
 * fixed pages itself and a model with no tools picks passages out of them, so
 * where the request goes is decided by code, not by the model. Keeps the rule
 * of `research.ts`: no source, no value; anything unconfirmed stays empty.
 *
 * NOTE(security): nothing about the user or the request is sent to the site —
 * only the fixed URLs and the fetcher's User-Agent.
 */
import { sendAIMessage } from '../../utils/ai-client';
import { createLogger } from '../../config/logger';
import { fetchPage, type PageFetchDeps, type PageResult } from '../ai/page-reading/page-fetcher';
import { extractJson } from './roadmap-resolve';
import { isQuoted, readPeriod, type Period } from './official-period';

const logger = createLogger('assistant-research-official');

/** Hosts a lookup may reach, compared whole. */
const OFFICIAL_HOSTS = new Set(['www.ipa.go.jp', 'ipa.go.jp']);

/** Pages read for an exam: schedule, the two notices about the new system, how to apply. */
export const OFFICIAL_PAGES = [
  'https://www.ipa.go.jp/shiken/2026/ap_koudo_sc_kikan.html',
  'https://www.ipa.go.jp/shiken/minaoshi/index.html',
  'https://www.ipa.go.jp/shiken/syllabus/henkou/2026/20261222.html',
  'https://www.ipa.go.jp/shiken/2026/r08kou_exam.html',
] as const;

const EXTRACT_TIMEOUT_MS = 60_000;
const MAX_QUOTE = 200;

/** A period with the page that states it. */
export interface OfficialPeriod extends Period {
  sourceUrl: string;
}

/** What the official pages established; an absent field was not confirmed. */
export interface ExamFacts {
  application?: OfficialPeriod;
  /** Spans every sitting (科目A・B): the end is the latest one. */
  exam?: OfficialPeriod;
  finalRound?: { quote: string; sourceUrl: string };
  /** A rule of the reservation made when applying, e.g. both subjects at once. */
  booking?: { quote: string; sourceUrl: string };
}

const SYSTEM_PROMPT = `あなたは公式ページの本文から、指定された試験の記述をそのまま抜き出す係です。
- quote はページの本文を**一字も変えずに**書き写す。要約、言い換え、日付の換算をしない。
- 指定された試験区分と回（前期・後期）の記述だけを選ぶ。別の区分や別の回は選ばない。
- application は申込受付期間。開始日と終了日の両方を含む部分を抜き出す。
- exam は試験の実施期間。科目ごとに分かれていれば全て並べる。
- finalRound は、指定された回が現行の試験制度で最後だと分かる記述（新制度への移行の告知）。
- booking は申込みのときの予約の決まり（複数の科目を同時に予約する等）の記述。
- 本文に無いもの、分からないものは null。page はページの番号。

出力は JSON オブジェクトのみ:
{
  "application": { "page": number, "quote": string } | null,
  "exam": [{ "page": number, "quote": string }],
  "finalRound": { "page": number, "quote": string } | null,
  "booking": { "page": number, "quote": string } | null
}`;

/**
 * Whether a lookup may send a request to this address.
 *
 * @param url - The address about to be requested / 送信しようとする URL
 * @returns true only for https on a listed host, no port or credentials / 許可先なら true
 */
export function isOfficialUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      OFFICIAL_HOSTS.has(u.hostname) &&
      !u.port &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

/**
 * Read one page, refusing any hop that leaves the official list.
 *
 * @param url - The page to read / 読むページ
 * @param deps - Injectable fetch, DNS and time limit / 差し替え用
 * @returns The page; unread when the address or a redirect is not allowed / 読み取り結果
 */
export function fetchOfficialPage(url: string, deps: PageFetchDeps = {}): Promise<PageResult> {
  // NOTE: Checked inside fetch, which runs for the first request and every redirect.
  const guarded = (async (input: URL, init?: RequestInit) => {
    if (!isOfficialUrl(input.toString())) throw new Error('not an official address');
    return (deps.fetchImpl ?? fetch)(input, init);
  }) as typeof fetch;
  return fetchPage(url, { ...deps, fetchImpl: guarded });
}

interface Page {
  url: string;
  body: string;
}

/** The passage and its source, only when that page really says it. */
function quoted(raw: unknown, pages: Page[]): { quote: string; sourceUrl: string } | null {
  const item = (raw ?? {}) as { page?: unknown; quote?: unknown };
  if (typeof item.page !== 'number' || typeof item.quote !== 'string') return null;
  const page = pages[item.page - 1];
  if (!page || !isQuoted(item.quote, page.body)) return null;
  return { quote: item.quote.trim(), sourceUrl: page.url };
}

/** Every readable period among one entry or a list of them. */
function periods(raw: unknown, pages: Page[]): OfficialPeriod[] {
  return (Array.isArray(raw) ? raw : [raw]).flatMap((entry) => {
    const found = quoted(entry, pages);
    const period = found && readPeriod(found.quote);
    return period ? [{ ...period, sourceUrl: found.sourceUrl }] : [];
  });
}

function believe(raw: Record<string, unknown>, pages: Page[]): ExamFacts {
  const facts: ExamFacts = {};
  const sittings = periods(raw.exam, pages);
  if (sittings.length > 0) {
    const latest = sittings.reduce((a, b) => (b.end > a.end ? b : a));
    const start = sittings.map((s) => s.start).sort()[0];
    facts.exam = { ...latest, start };
  }
  const [application] = periods(raw.application, pages);
  // An application that opens after the sittings end belongs to another round.
  if (application && !(facts.exam && application.start > facts.exam.end)) {
    facts.application = application;
  }
  for (const field of ['finalRound', 'booking'] as const) {
    const found = quoted(raw[field], pages);
    if (found) facts[field] = { ...found, quote: found.quote.slice(0, MAX_QUOTE) };
  }
  return facts;
}

/**
 * Look an exam up on the official pages. Never throws.
 *
 * @param examName - The exam and round, from the draft / 試験名と回
 * @param deps - Injectable fetch, DNS and time limit / 差し替え用
 * @returns What was confirmed; empty when nothing was / 確かめられた値
 */
export async function researchOfficialExam(
  examName: string,
  deps: PageFetchDeps = {},
): Promise<ExamFacts> {
  try {
    // Promise.all keeps list order, so page numbers do not depend on who answered first.
    const read = await Promise.all(OFFICIAL_PAGES.map((url) => fetchOfficialPage(url, deps)));
    const pages = read.flatMap((p) => (p.body ? [{ url: p.finalUrl ?? p.url, body: p.body }] : []));
    if (pages.length === 0) return {};

    const response = await sendAIMessage({
      provider: 'ollama',
      systemPrompt: SYSTEM_PROMPT,
      maxTokens: 1024,
      timeoutMs: EXTRACT_TIMEOUT_MS,
      messages: [
        {
          role: 'user',
          content: [
            `試験: ${examName}`,
            ...pages.map((p, i) => `--- ページ ${i + 1} ---\n${p.body}`),
          ].join('\n\n'),
        },
      ],
    });
    const raw = extractJson<Record<string, unknown>>(response.content);
    return raw ? believe(raw, pages) : {};
  } catch (err) {
    logger.info({ err }, 'official lookup unavailable');
    return {};
  }
}
