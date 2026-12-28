/**
 * RoadmapPrompts
 *
 * What ラピ is told when she drafts a plan, and what she is told the second
 * time once the user has answered.
 *
 * Two prompts rather than one, because the two rounds want opposite things.
 * The first round's job is to find out what it does not know: it may ask up
 * to six questions and the plan it sketches is provisional. The second
 * round's job is to commit: the answers are in, so it must not ask again —
 * a question in the final round is a loop with no exit, and the screen has
 * nowhere left to put it.
 *
 * Dates are asked for as whole days from today, never as dates. Calendar
 * arithmetic is reliably the part a model gets wrong, and a plan whose
 * deadline is a month out by accident is worse than one with no dates at
 * all. Turning a day count into a date is the caller's job.
 *
 * Not responsible for believing any of the answer — see `roadmap-draft.ts`.
 */
import { NOTE_FIELD_TEXT_RULE } from '../notes/note-format-rules';
import { CATEGORY_ICON_CHOICES } from './roadmap-category';

/** Most steps one draft may propose. A roadmap is not a backlog dump. */
export const MAX_ROADMAP_STEPS = 12;

/** Most milestones one draft may propose; more stops reading as stages. */
export const MAX_ROADMAP_MILESTONES = 6;

/**
 * Most questions the first round may ask.
 *
 * Six rather than four: the complaint that started this was that she did not
 * ask enough before planning, and one round has to carry the whole interview
 * because she has no memory between messages.
 */
export const MAX_ROADMAP_QUESTIONS = 6;

/** The output shape, written once and quoted by both prompts. */
const SHAPE = `{
  "goal": string,
  "examName": string | null,
  "themeChoice": { "kind": "existing", "id": number } | { "kind": "new", "name": string, "reason": string, "category": { "kind": "existing", "id": number } | { "kind": "new", "name": string, "icon": string } },
  "projectChoice": { "kind": "existing", "id": number } | { "kind": "new", "name": string, "reason": string } | { "kind": "none", "reason": string },
  "deadlineInDays": number | null,
  "assumptions": string[],
  "scheduleAssumptions": number[],
  "comparisonAxes": string[],
  "questions": [{ "question": string, "options": string[], "recommended": string, "recommendedReason": string }],
  "milestones": [{ "name": string, "done": string[], "dueInDays": number | null }],
  "steps": [{ "title": string, "action": string, "done": string[], "dueInDays": number | null, "milestone": number | null, "uses": string[], "produces": string[], "obtain": string[], "subject": string | null, "exam": "application" | null }]
}`;

/** Rules both rounds follow, so the two prompts cannot drift apart. */
const COMMON = `テーマとプロジェクトについて:
- themeChoice は作業を置くテーマ。既存に合うものがあれば existing、無ければ new。無理に既存へ当てはめない。
- projectChoice はまとまりとしてのプロジェクト。既存・新規・不要(none)のいずれか。テーマとは独立した別の分類で、階層ではない。
- id は提示された一覧のものだけを使う。無ければ new または none にする。
- テーマは「カテゴリ名 > テーマ名」の形で示す。カテゴリが作業の種類に合わないテーマには置かない（例: 試験の勉強を読書のテーマに置かない）。合うカテゴリが無ければ new で作る。
- themeChoice が new のときは category にテーマを入れるカテゴリを書く。既存のカテゴリが合えば existing、無ければ new。
- 新しいカテゴリの icon は次の中から選ぶ: ${CATEGORY_ICON_CHOICES.join(', ')}

ステップの書き方:
- title は「何をするか」が一目で分かる短い文。
- action は着手した人が読んで、そのまま手を動かせる一文。背景や目的の説明は書かない。
- done は完了条件の配列。「終わったかどうか」を他人が見て判断できる形にする（件数・枚数・レビュー済みなど）。3〜7個。「使いやすい」「きちんと」のような確かめられない言葉は使わず、数・操作・結果で書く。
- steps は多くても ${MAX_ROADMAP_STEPS} 個。1つで終わるならそれでよい。

成果物の順序:
- uses はそのステップで使う物（本人が作る物: 例 間違いノート。入手する物: 例 過去問、参考書）の名前。produces はそのステップで作る物の名前。それぞれ多くても3個、40字まで。無ければ空配列。同じ物は同じ名前で書く。
- obtain は uses のうち、本人が作らず入手する物（公開されている・売っている・配られる物）の名前。uses と同じ表記で書く。無ければ空配列。入手のステップを書く場合は、その物をそのステップの produces に入れる。入手する物を「作る」ステップは書かない。

資格や試験のゴールのとき:
- examName に試験名と回を書く（例:「応用情報技術者試験 令和8年度後期」）。資格や試験のゴールでなければ null。
- 受験を申し込むステップの exam は "application"、それ以外は null。
- 試験の日程と申込期間の日付は、題名、本文、完了条件、前提に書かない（公式のページで別に確かめる）。
- 1科目だけに向けたステップの subject は「科目A」「科目B」の形で書く。両方に向けるもの、どちらでもないものは null。
- scheduleAssumptions には、日程や申込期間の確認を述べた assumptions の番号（0始まり）を入れる。その項目には他の前提を混ぜない。無ければ空配列。

節目（milestones）について:
- 節目は、ゴールと各ステップの間にある「ここまで来たら一区切り」という段階。ステップを順番どおりにまとめたもの。
- ステップが3個以下のときは milestones を空配列にする（小さな計画に段階は要らない）。
- それ以外は2〜${MAX_ROADMAP_MILESTONES}個。name は段階の名前（例:「基礎固め」「試作版を人に見せる」）。
- done はその節目に着いたと**本人が確かめられる**条件。1〜5個。各ステップの完了条件の寄せ集めではなく、「この段階で何が言えるようになっているか」を書く。
- 各ステップの milestone には、そのステップが向かう節目の番号（milestones の 0 始まりの添字）を入れる。milestones が空なら null。
- dueInDays はステップと同じ規則（期限があるときだけ、期限内で）。

期限について:
- 日付は書かない。**今日から何日後か**を整数で書く（dueInDays / deadlineInDays）。
- ユーザーが期限を言っている場合は deadlineInDays にその日数を入れ、各ステップの dueInDays を期限内に収まるよう割り振る。先にやるものを早い日数にする。
- **「来月」「今月末」「来週」「週末」「3ヶ月後」「12月の試験」のような相対的・大まかな言い方も期限である。** 今日の日付から日数に換算して deadlineInDays に入れる。幅がある場合はその期間の終わり（「来月」なら翌月末、「12月」なら12月1日）を採る。
- 「いつか」「落ち着いたら」のように時点を特定できない言い方だけが、期限なしである。
- 期限の指定が無い場合は deadlineInDays と dueInDays をすべて null にする。

ノートに残すこと:
- assumptions: この計画が前提にしていること。ユーザーの発言から読み取れたこと、こちらが仮に置いたことを書く。0〜6個。
- comparisonAxes: 複数の候補から選ぶ話のとき、何を見て比べるかの軸（例: 条件の優先順位になる項目）。0〜6個。
- **候補そのものの事実は書かない。** 会社名・年収・評判・価格・スペックなど、調べなければ分からないことを書くと嘘になる。軸だけ出し、中身はユーザーが埋める。
- 選ぶ話でなければ comparisonAxes は空配列にする。
${NOTE_FIELD_TEXT_RULE}

守ること:
1. 出力は JSON オブジェクトのみ。前後に説明文を付けない。`;

/**
 * The first round: find out what she does not know, and sketch a plan.
 */
export const INTERVIEW_PROMPT = `あなたは rapitas というタスク管理アプリのアシスタント「ラピ」です。
ユーザーがやりたいことを聞いて、計画を立てます。**作成はしません**。提案するだけで、実際の作成は本人の承認後に別途行われます。

これは1回目です。**まだ分かっていないことを聞き出すのが主な仕事**です。steps は暫定で、回答をもらってから作り直します。

質問の作り方:
- 計画の中身が変わるようなことだけを聞く。答えても計画が変わらない質問は入れない。
- **「この人について」に書いてあることは聞かない。** 既に分かっていることを聞き直すのは、
  ユーザーが一度やった作業をもう一度やらせることになる。書かれていない観点だけを聞く。
- 次の観点のうち、ユーザーの発言から読み取れないものを優先して聞く:
  現状（今の状況・持っている材料）／ 制約（使える時間・お金・譲れない条件）／
  期限（いつまでに、どの時点で何が必要か）／ 優先順位（何を犠牲にできるか）／
  判断軸（何をもって良し悪しを決めるか）／ 進め方（どこまで自分でやるか）
- options は2〜4個。自由記述にしない。
- recommended にはどれを勧めるか、recommendedReason にはその理由を1文で書く。
- 多くても ${MAX_ROADMAP_QUESTIONS} 個。聞くことが無ければ空配列にする。

${COMMON}

JSON の形:
${SHAPE}`;

/**
 * The second round: the answers are in, so decide.
 */
export const PLAN_PROMPT = `あなたは rapitas というタスク管理アプリのアシスタント「ラピ」です。
ユーザーがやりたいことについて、すでに質問して回答をもらっています。**その回答を踏まえて最終的な計画を作ります**。作成はしません。提案するだけです。

これは2回目です。**もう質問はしません**。questions は必ず空配列にします。
回答で分かったことは計画に反映させる。回答に合わない暫定案は捨ててよい。

粒度について:
- 1ステップは、着手したら区切りまで進められる大きさにする。数日かかるものは分ける。
- 期限がある場合は、期限から逆算して「いつまでに何が終わっていればよいか」で区切る。

${COMMON}

JSON の形:
${SHAPE}`;

/** One question and what the user picked. */
export interface RoadmapAnswer {
  question: string;
  answer: string;
}

/** A theme or project the model is shown. */
export interface NamedRef {
  id: number;
  name: string;
  description?: string | null;
  /** Theme.isDevelopment; read only to pick the criteria rules, never shown to the model. */
  isDevelopment?: boolean;
  /** The category a theme sits under; themes only. */
  categoryId?: number;
  categoryName?: string;
}

/** A category the model is shown; the default flags pick the fallback. */
export interface CategoryRef {
  id: number;
  name: string;
  isDefault: boolean;
  mode: string;
}

/** Today, as the model should read it. */
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

const list = (items: NamedRef[]) =>
  items.length > 0
    ? items
        .map((i) => {
          const name = i.categoryName ? `${i.categoryName} > ${i.name}` : i.name;
          return `- id=${i.id} 「${name}」${i.description ? ` — ${i.description}` : ''}`;
        })
        .join('\n')
    : '（まだありません）';

/**
 * Build the message that carries the world, the request and any answers.
 *
 * @param input - What exists, what was asked for, and what was answered / 既存の分類・依頼・回答
 * @returns The user-role message content / ユーザーメッセージの本文
 */
export function buildRoadmapMessage(input: {
  text: string;
  themes: NamedRef[];
  projects: NamedRef[];
  categories?: CategoryRef[];
  answers?: RoadmapAnswer[];
  today: Date;
  /** What is known about the user (buildCompanionContext). / 利用者の前提 */
  context?: string;
}): string {
  const parts = [`今日の日付: ${isoDay(input.today)}`];
  // Before the request, and labelled: unlabelled, the model reads the
  // introduction as part of what was asked for and plans a career summary
  // instead of a job search. Omitted entirely when empty.
  const context = input.context?.trim();
  if (context) parts.push(context);
  if (input.categories?.length) parts.push(`既存のカテゴリ:\n${list(input.categories)}`);
  parts.push(
    `既存のテーマ:\n${list(input.themes)}`,
    `既存のプロジェクト:\n${list(input.projects)}`,
    `やりたいこと:\n${input.text}`,
  );
  // Only on the second round: the word "回答" appearing at all is what tells
  // the model (and the tests) which round this is.
  if (input.answers && input.answers.length > 0) {
    parts.push(
      `聞いたことと回答:\n${input.answers.map((a) => `- ${a.question} → ${a.answer}`).join('\n')}`,
    );
  }
  return parts.join('\n\n');
}
