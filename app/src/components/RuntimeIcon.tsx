import { useId } from "react";
import type { RuntimeKind } from "../protocol";

export function RuntimeIcon({
  runtime,
  size = 16,
  className,
}: {
  runtime?: RuntimeKind;
  size?: number;
  className?: string;
}) {
  const gradientId = useId();
  if (runtime === "codex") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M20.2 9.9a4.9 4.9 0 0 0-.42-4.03 4.98 4.98 0 0 0-5.36-2.38A4.9 4.9 0 0 0 10.7 2a4.98 4.98 0 0 0-4.74 3.45 4.9 4.9 0 0 0-3.28 2.38 4.98 4.98 0 0 0 .62 5.83 4.9 4.9 0 0 0 .42 4.03 4.98 4.98 0 0 0 5.36 2.38A4.9 4.9 0 0 0 12.8 22a4.98 4.98 0 0 0 4.74-3.45 4.9 4.9 0 0 0 3.28-2.38 4.98 4.98 0 0 0-.62-5.83ZM12.8 20.68a3.69 3.69 0 0 1-2.37-.86l.12-.07 3.93-2.27a.64.64 0 0 0 .32-.55v-5.54l1.66.96a.06.06 0 0 1 .03.05v4.59a3.7 3.7 0 0 1-3.69 3.69ZM4.86 17.28a3.68 3.68 0 0 1-.44-2.48l.12.07 3.93 2.27a.64.64 0 0 0 .64 0l4.8-2.77v1.92a.06.06 0 0 1-.02.05l-3.98 2.3a3.7 3.7 0 0 1-5.05-1.36ZM3.83 8.71a3.69 3.69 0 0 1 1.93-1.62v4.67c0 .23.12.44.32.56l4.8 2.77-1.66.96a.06.06 0 0 1-.06 0L5.18 13.75a3.7 3.7 0 0 1-1.35-5.04Zm13.66 3.18-4.8-2.77 1.66-.96a.06.06 0 0 1 .06 0l3.98 2.3a3.69 3.69 0 0 1-.57 6.66v-4.67a.64.64 0 0 0-.33-.56Zm1.65-2.49-.12-.07-3.93-2.27a.64.64 0 0 0-.64 0l-4.8 2.77V7.91a.06.06 0 0 1 .02-.05l3.98-2.3a3.69 3.69 0 0 1 5.49 3.84Zm-10.4 3.42L7.08 11.86a.06.06 0 0 1-.03-.05V7.22a3.7 3.7 0 0 1 6.06-2.83l-.12.07-3.93 2.27a.64.64 0 0 0-.32.55v5.54Zm.9-1.95 2.14-1.23 2.13 1.23v2.46l-2.13 1.23-2.14-1.23v-2.46Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (runtime === "antigravity") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradientId} x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#34a853" />
            <stop offset="32%" stopColor="#fbbc05" />
            <stop offset="62%" stopColor="#ea4335" />
            <stop offset="100%" stopColor="#4285f4" />
          </linearGradient>
        </defs>
        <path
          d="M19.35 19.8c1.1.78 2.4-.52 1.35-1.66-2.9-3.18-5.12-10.74-7.18-13.94-.92-1.43-2.12-1.43-3.04 0C8.42 7.4 6.2 14.96 3.3 18.14c-1.05 1.14.25 2.44 1.35 1.66 2.72-1.92 4.35-5.34 7.35-5.34s4.63 3.42 7.35 5.34Z"
          fill={`url(#${gradientId})`}
        />
      </svg>
    );
  }
  if (runtime === "claude") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M12 2.6v18.8M2.6 12h18.8M5.4 5.4l13.2 13.2M18.6 5.4 5.4 18.6"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (runtime === "dsh") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M3.4 14.2c1.1-2.5 2.7-4.4 4.3-4.4 1.9 0 2.5 4.4 4.3 4.4 1.8 0 2.4-4.4 4.3-4.4 1.6 0 3.2 1.9 4.3 4.4"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M5.2 14.2c.9 1.9 2.2 3.1 3.5 3.1 1.6 0 2.1-3.1 3.3-3.1 1.2 0 1.7 3.1 3.3 3.1 1.3 0 2.6-1.2 3.5-3.1"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity="0.72"
        />
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M12 3.2 14.6 9.4 20.8 12l-6.2 2.6L12 20.8l-2.6-6.2L3.2 12l6.2-2.6L12 3.2Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function StarIcon({
  filled = false,
  size = 15,
  className,
}: {
  filled?: boolean;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill={filled ? "currentColor" : "none"}
      className={className}
      aria-hidden="true"
    >
      <path
        d="m10 2.4 2.28 4.62 5.1.74-3.69 3.6.87 5.08L10 14.04l-4.56 2.4.87-5.08-3.69-3.6 5.1-.74L10 2.4Z"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinejoin="round"
      />
    </svg>
  );
}
