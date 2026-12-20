'use client';
// degraded-notice

/**
 * Banner shown when the generated package is the template scaffold rather than
 * a real specification, naming the reason generation fell back.
 *
 * Exists because the silence was the defect: on 2026-10-08 a ContextFlow run
 * presented the scaffold as a finished "96点" package, and nothing on screen
 * said the AI call had timed out. The documents themselves now carry a banner
 * too, but a user who never opens them still has to be told here.
 */
interface DegradedNoticeProps {
  /** Why generation fell back, from the API. / フォールバック理由 */
  reason?: string;
}

export function DegradedNotice({ reason }: DegradedNoticeProps) {
  return (
    <div role="alert" className="mb-5 rounded-lg border border-red-500/40 bg-red-500/10 px-5 py-4">
      <div className="mb-2 text-sm font-semibold text-red-600 dark:text-red-400">
        AI生成に失敗したため、テンプレートの雛形を表示しています
      </div>
      <p className="text-xs leading-loose text-zinc-600 dark:text-zinc-400">
        この内容はアイデア1段落を各項目に差し込んだだけで、実装に着手できる情報量はありません。
        技術選定の意思決定（ADR）も行われていません。このまま作成せず、生成をやり直してください。
      </p>
      {reason && (
        <div className="mt-2.5 break-words font-mono text-[11px] text-red-600 dark:text-red-400">
          {reason}
        </div>
      )}
    </div>
  );
}
