import { ZapIcon } from "lucide-react";

const GLYPH_HEIGHT_SM = 14;
const GLYPH_HEIGHT_XS = 12;
const BASELINE_INSET = 2;

const OFF_LEVELS = new Set(["off", "none", "minimal"]);

export function resolveEffortScale(efforts: readonly string[], current?: string) {
  if (!efforts.length) return null;
  const filtered = efforts.filter((level) => level !== "default");
  const levels = filtered.length > 0 ? filtered : [...efforts];
  const startsAtOff = OFF_LEVELS.has(levels[0]?.toLowerCase() ?? "");
  const count = Math.min(7, Math.max(2, startsAtOff ? levels.length - 1 : levels.length));
  const index = current ? levels.indexOf(current) : -1;
  if (index < 0) return { count, filled: Math.ceil(count / 2) };
  const filled = startsAtOff ? index : index + 1;
  return { count, filled: Math.max(0, Math.min(count, filled)) };
}

function effortBarHeights(count: number, maxBar: number): number[] {
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)));
  return Array.from({ length: count }, (_, index) => maxBar - (count - 1 - index) * step);
}

export function EffortGlyph({
  count,
  filled,
  size = "sm",
}: {
  count: number;
  filled: number;
  size?: "sm" | "xs";
}) {
  const height = size === "xs" ? GLYPH_HEIGHT_XS : GLYPH_HEIGHT_SM;
  const step = 4;
  const width = step * count - 2;
  const maxBar = height - BASELINE_INSET;
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width, height }}
      className="shrink-0 text-current"
      data-composer-effort-glyph=""
    >
      {effortBarHeights(count, maxBar).map((barHeight, index) => {
        const x = index * step;
        return (
          <rect
            key={x}
            x={x}
            y={maxBar - barHeight}
            width={2}
            height={barHeight}
            fill="currentColor"
            opacity={index < filled ? 1 : 0.35}
          />
        );
      })}
    </svg>
  );
}

export function FastBolt({ filled = false }: { filled?: boolean }) {
  return (
    <ZapIcon
      aria-hidden="true"
      className={filled ? "size-3 fill-current text-warning-foreground" : "size-3"}
    />
  );
}
