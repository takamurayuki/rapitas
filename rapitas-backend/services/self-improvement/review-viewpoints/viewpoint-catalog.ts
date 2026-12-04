/**
 * review-viewpoints/viewpoint-catalog
 *
 * The fixed viewpoint types a rejection is sorted into (task 1586), the record
 * shapes and the tuning constants. Data only: classification lives in
 * viewpoint-classify.ts.
 */
import type { BounceKind } from '../bounce-reason-classifier';

/** TimelineEvent type of one recorded finding. */
export const VIEWPOINT_OBSERVED_EVENT = 'review_viewpoint_observed' as const;
/** TimelineEvent type of one viewpoint shown to a task's implementer. */
export const VIEWPOINT_INJECTED_EVENT = 'review_viewpoint_injected' as const;

/** Most viewpoint types shown to one implementer. */
export const MAX_INJECTED_TYPES = 5;
/** A miss is read only this long after it was filed: its transition follows it. */
export const MISS_SETTLE_MS = 10 * 60_000;
/** How far back findings are ingested and read. */
export const LOOKBACK_DAYS = 90;
/** `basePromptKey` prefix of a viewpoint wording candidate. */
export const VIEWPOINT_PROMPT_PREFIX = 'review_viewpoint_';
/** Prefix of a type learned from a finding no fixed type covers. */
export const LEARNED_PREFIX = 'learned_';

/** Where a finding came from. */
export type ViewpointSource = 'verify' | 'diff_review' | 'requirement' | 'miss';

/** One recorded finding. */
export interface ViewpointObservation {
  /** Idempotency key: one per source row and finding index. */
  key: string;
  typeId: string;
  taskId: number;
  source: ViewpointSource;
  text: string;
  /** How to fix it: the type's fixed sentence plus the juror's repro / examples. */
  fix: string;
  files: string[];
  bounceKind: BounceKind;
  /** Identifies the rejection reason, so one rejection counts once per day. */
  reasonKey: string;
  /** True when the rejection followed a passing self-verify run (task 1602). */
  selfVerifyMiss: boolean;
  /** Time of the source transition or miss — never the ingest time. */
  occurredAt: string;
}

/** One viewpoint shown to one task. */
export interface ViewpointInjection {
  taskId: number;
  typeId: string;
  injectedAt: string;
}

/** A fixed viewpoint type. */
export interface ViewpointType {
  id: string;
  name: string;
  probe: { ja: string; en: string };
  fix: string;
  /** Wording that names this type; absent for the diff-review sub categories. */
  cue?: RegExp;
  /** Changed paths this type is relevant to even without a shared file. */
  paths?: RegExp;
}

/** Fixed types in match order — an earlier cue wins. */
export const VIEWPOINT_TYPES: readonly ViewpointType[] = [
  {
    id: 'i18n_source',
    name: '翻訳の元ファイル',
    probe: {
      ja: '翻訳の文言は生成物ではなく messages/fragments の元ファイルを直す',
      en: 'Edit translations in messages/fragments, not in the generated messages files',
    },
    fix: 'messages/fragments の元ファイルを直して生成し直す',
    cue: /messages\/fragments|翻訳の元|翻訳キー|i18n/i,
    paths: /(^|\/)(messages|locales?|i18n)\//,
  },
  {
    id: 'generated_only',
    name: '生成物だけを直し元を直していない',
    probe: {
      ja: '生成物を直すときは生成元を直して生成し直す',
      en: 'Fix the generator or its source, not only the generated file',
    },
    fix: '生成元を直して生成し直す',
    cue: /生成物|生成元|\.generated\./,
    paths: /\.generated\.|(^|\/)generated\/|(^|\/)routes\/.*index\.ts$/,
  },
  {
    id: 'file_size',
    name: '300行の上限',
    probe: {
      ja: '触るファイルが300行（テストは500行）を超えないか確かめ、超えるなら分割する',
      en: 'Keep touched files within 300 lines (tests: 500); split them if they would exceed it',
    },
    fix: '責務ごとにファイルを分割して300行（テストは500行）以内にする',
    cue: /(300|500)\s*行|file-size|行数の上限/i,
  },
  {
    id: 'query_failure',
    name: '照会に失敗したときの撤退',
    probe: {
      ja: '照会や読み取りが失敗したときに撤退し、状態を壊さないことをテストする',
      en: 'Test that a failed lookup or read backs out without corrupting state',
    },
    fix: '失敗を握って安全側に撤退し、その経路のテストを足す',
    cue: /(照会|取得|読み取り|読込|読み込み)[^。\n]{0,12}(失敗|例外|できな|できず|不能)/,
  },
  {
    id: 'reorder_double_run',
    name: '順番の入れ替わりと二重実行',
    probe: {
      ja: '確認と操作の間の割り込み、遅れた応答、二重実行を条件付き更新で守りテストする',
      en: 'Guard check-then-act, late replies and double runs with a conditional update, and test it',
    },
    fix: '条件付き更新（CAS）や直列化で守り、割り込みを再現するテストを足す',
    cue: /\bCAS\b|二重|競合|順番|順序|入れ替|古い応答/,
  },
  {
    id: 'real_call',
    name: '本物の呼び出しでの確認',
    probe: {
      ja: 'モックだけで終わらせず、変更した関数を呼ぶ本物の経路で効くことを確かめる',
      en: 'Verify the real call path takes effect, not only a mock',
    },
    fix: '呼び出し元を通すテストを足し、配線を確かめる',
    cue: /本物の呼び出し|実際の呼び出し|モックだけ|配線|呼ばれていない/,
  },
  {
    id: 'empty_input',
    name: '空・0件・未設定',
    probe: {
      ja: '空・0件・null・未設定の入力をテストする',
      en: 'Test empty, zero-row, null and unset inputs',
    },
    fix: '空の入力の扱いを決めてテストを足す',
    cue: /0件|空の|null|未設定/,
  },
  {
    id: 'boundary',
    name: '境界の値',
    probe: {
      ja: '上限・下限ちょうど、同じ時刻などの境界の値をテストする',
      en: 'Test values exactly at a limit and equal timestamps',
    },
    fix: '境界ちょうどと前後のテストを足す',
    cue: /境界|上限ちょうど|下限|同じ時刻/,
  },
  {
    id: 'partial_failure',
    name: '途中の失敗',
    probe: {
      ja: '途中で失敗したときに状態が残らないことをテストする',
      en: 'Test that a failure part-way leaves no half-done state',
    },
    fix: '一部だけ成功した場合の後始末か再実行を実装する',
    cue: /途中で失敗|一部だけ成功|状態が残/,
  },
  {
    id: 'idempotency',
    name: '再実行と冪等性',
    probe: {
      ja: '同じ操作を2回実行しても結果が変わらないことをテストする',
      en: 'Test that running the same operation twice changes nothing',
    },
    fix: '重複を除くキーを持たせ、2回実行のテストを足す',
    cue: /冪等|再実行すると|2回実行/,
  },
  {
    id: 'test_gap',
    name: 'テストの不足と失敗',
    probe: {
      ja: '受入条件ごとのテストを用意し、渡す前に通ることを確かめる',
      en: 'Have a test per acceptance criterion and make it pass before handing off',
    },
    fix: '不足しているテストを足し、失敗しているテストを直す',
    cue: /test=NG|テストがない|テスト未追加|テスト失敗/i,
  },
  {
    id: 'scope_drift',
    name: '計画外の変更の混入',
    probe: {
      ja: '計画とタスクに無関係な変更が差分に混ざっていないか確かめる',
      en: 'Check the diff holds no change unrelated to the plan and task',
    },
    fix: '無関係な変更を差分から外す',
  },
  {
    id: 'plan_gap',
    name: '計画と受入基準の実装漏れ',
    probe: {
      ja: '計画の項目と受入基準を1件ずつ差分に対応づけて漏れがないか確かめる',
      en: 'Map every plan item and acceptance criterion to the diff',
    },
    fix: '未実装の項目を実装するか、計画の改訂を求める',
  },
];

/**
 * The fixed type of an id.
 *
 * @param typeId - Type id / 型ID
 * @returns The fixed type, or undefined for a learned one / 固定の型
 */
export function fixedViewpointType(typeId: string): ViewpointType | undefined {
  return VIEWPOINT_TYPES.find((t) => t.id === typeId);
}
