export function hasCaptureContent(text: string): boolean {
  return /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u.test(text);
}

export function firstCaptureLine(text: string): string {
  return text.split(/\r\n?|\n/).find(hasCaptureContent) ?? "";
}

export function captureCommandToken(text: string, caret: number) {
  const match = /^(\s*)(\/[^\s:：]*)/u.exec(text);
  if (!match) return undefined;
  const start = match[1].length;
  const end = start + match[2].length;
  if (caret < start || caret > end) return undefined;
  return { start, end, query: match[2] };
}

export function completeCaptureCommand(
  text: string,
  { start, end }: { start: number; end: number },
  prefix: string,
) {
  const tail = text.slice(end) || " ";
  const separator = /^[\s:：]*/u.exec(tail)?.[0] ?? "";
  return {
    text: text.slice(0, start) + prefix + tail,
    caret: start + prefix.length + separator.length,
  };
}

const chineseDay = "(今天|明天|(?:本|这|下)?(?:周|星期)[一二三四五六日天])";
const chineseDeadline = new RegExp(
  `(?:截止(?:日期|时间)?|截至)\\s*[:：]?\\s*${chineseDay}`
    + `|${chineseDay}\\s*(?:截止|到期|之前|前(?=$|[\\s\\p{P}]|完成|提交|交付))`
    + `|^\\s*${chineseDay}\\s*[:：]`,
  "u",
);
const englishWeekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const englishDay = `(today|tomorrow|(?:next\\s+)?(?:${englishWeekdays.join("|")}))`;
const englishDeadline = new RegExp(`\\bby\\s+${englishDay}\\b|^\\s*${englishDay}\\s*:`, "i");

function localDate(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function suggestedCaptureDate(text: string, now = new Date()): string {
  const chineseMatch = chineseDeadline.exec(text);
  const englishMatch = chineseMatch ? null : englishDeadline.exec(text);
  const day = chineseMatch?.slice(1).find(Boolean) ?? englishMatch?.slice(1).find(Boolean)?.toLowerCase();
  if (!day) return "";
  if (day === "今天" || day === "today") return localDate(now);

  const date = new Date(now);
  if (day === "明天" || day === "tomorrow") {
    date.setDate(date.getDate() + 1);
    return localDate(date);
  }

  const weekday = chineseMatch ? "日一二三四五六".indexOf(day.replace(/天$/u, "日").slice(-1))
    : englishWeekdays.indexOf(day.replace(/^next\s+/u, ""));
  const daysUntil = /^(?:本|这|下|next\s)/u.test(day)
    ? (weekday + 6) % 7 - (date.getDay() + 6) % 7 + (/^(?:下|next\s)/u.test(day) ? 7 : 0)
    : (weekday - date.getDay() + 7) % 7;
  date.setDate(date.getDate() + daysUntil);
  return localDate(date);
}

export function captureDueAt(date: string): string | null {
  if (!date) return null;
  const time = new Date(`${date}T18:00:00`);
  return Number.isFinite(time.getTime()) && localDate(time) === date ? time.toISOString() : null;
}
