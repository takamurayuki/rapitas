'use client';
// score-ring

interface ScoreRingProps {
  /** Score value 0-100 / スコア値 0〜100 */
  score: number;
  /** Label text displayed below the ring / リング下部に表示するラベルテキスト */
  label: string;
}

/**
 * Renders an animated SVG score ring with a color-coded numeric value.
 *
 * @param score - numeric score 0-100 / 0〜100の数値スコア
 * @param label - descriptive label rendered beneath the SVG / SVGの下に表示する説明ラベル
 */
export function ScoreRing({ score, label }: ScoreRingProps) {
  const r = 52;
  const circ = 2 * Math.PI * r;
  const fill = circ * (1 - score / 100);
  // Full class names so Tailwind can find them at build time.
  const colour =
    score >= 90
      ? {
          fill: 'fill-emerald-600 dark:fill-emerald-400',
          stroke: 'stroke-emerald-600 dark:stroke-emerald-400',
        }
      : score >= 75
        ? {
            fill: 'fill-amber-600 dark:fill-amber-400',
            stroke: 'stroke-amber-600 dark:stroke-amber-400',
          }
        : { fill: 'fill-red-600 dark:fill-red-400', stroke: 'stroke-red-600 dark:stroke-red-400' };

  return (
    <div className="mb-6 text-center">
      <svg width={124} height={124} viewBox="0 0 124 124" className="mx-auto">
        <circle
          cx={62}
          cy={62}
          r={r}
          fill="none"
          className="stroke-zinc-200 dark:stroke-zinc-800"
          strokeWidth={9}
        />
        <circle
          cx={62}
          cy={62}
          r={r}
          fill="none"
          className={`${colour.stroke} transition-[stroke-dashoffset] duration-1000`}
          strokeWidth={9}
          strokeDasharray={circ}
          strokeDashoffset={fill}
          strokeLinecap="round"
          transform="rotate(-90 62 62)"
        />
        <text
          x={62}
          y={56}
          textAnchor="middle"
          className={`${colour.fill} text-[26px] font-semibold`}
        >
          {score}
        </text>
        <text
          x={62}
          y={74}
          textAnchor="middle"
          className="fill-zinc-600 text-[10px] dark:fill-zinc-400"
        >
          / 100
        </text>
      </svg>
      <div className="text-[11px] text-zinc-600 dark:text-zinc-400">{label}</div>
    </div>
  );
}
