'use client';
// icons

/** Renders a white checkmark polyline inside a 11×11 SVG viewport. */
export function CheckIcon() {
  return (
    <svg width={11} height={11} viewBox="0 0 11 11" className="text-white">
      <polyline
        points="1,5.5 4,8.5 10,2"
        stroke="currentColor"
        strokeWidth={1.8}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Renders a small white filled circle used as a radio-button indicator. */
export function DotIcon() {
  return <div className="h-[7px] w-[7px] rounded-full bg-white" />;
}
