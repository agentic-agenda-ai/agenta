export function hasCaptureContent(text: string): boolean {
  return /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u.test(text);
}

export function firstCaptureLine(text: string): string {
  return text.split(/\r\n?|\n/).find(hasCaptureContent) ?? "";
}

export const captureTodoTitleLimit = 80;

export function captureTodoTitle(content: string) {
  const text = content.trim();
  const line = firstCaptureLine(text.replace(/[\u2028\u2029]/gu, "\n")).trim();
  const characters = Array.from(line);
  const tooLong = characters.length > captureTodoTitleLimit;
  return {
    title: tooLong ? `${characters.slice(0, captureTodoTitleLimit - 1).join("").trimEnd()}…` : line,
    length: characters.length,
    needsShortening: Boolean(line) && (tooLong || line !== text),
  };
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

const chineseDay = "(今天|明天|大后天|后天|(?:本|这|下)?(?:周|星期)[一二三四五六日天])";
const chineseDeadline = new RegExp(
  `(?:截止(?:日期|时间)?|截至)\\s*[:：]?\\s*${chineseDay}`
    + `|${chineseDay}\\s*(?:截止|到期|之前|前(?=$|[\\s\\p{P}]|完成|提交|交付))`
    + `|^\\s*${chineseDay}\\s*[:：]`,
  "u",
);
const englishWeekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const englishDay = `(today|tomorrow|(?:the\\s+)?day\\s+after\\s+tomorrow|(?:next\\s+)?(?:${englishWeekdays.join("|")}))`;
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
  const offset = day === "明天" || day === "tomorrow" ? 1
    : day === "后天" || /day\s+after\s+tomorrow/u.test(day) ? 2 : day === "大后天" ? 3 : 0;
  if (offset) {
    date.setDate(date.getDate() + offset);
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

const startClock = /(今天|明天|(?<!大)后天)[ \t]*(凌晨|早上|上午|下午|晚上)?[ \t]*(\d{1,2}|[二三四五六七八九]?十[一二三四五六七八九]?|[零一二两三四五六七八九])(?:[:：](\d{2})|点(?:(\d{1,2})分|(半)|整|钟)?)?(?:[ \t]*(am|pm)\b)?(?![\d:：点分半零一二两三四五六七八九十])/giu;
const deadlineBeforeClock = /(?:截止(?:日期|时间)?|截至)\s*[:：]?\s*$/u;
const inexactAfterClock = /^\s*(?:之前|以前|截止|到期|前|以后|之后|左右)/u;

function clockHour(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const digit = (text: string) => "零一二三四五六七八九".indexOf(text.replace("两", "二"));
  if (!value.includes("十")) return digit(value);
  const [tens, ones] = value.split("十");
  return (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0);
}

export function suggestedCaptureStart(text: string, now = new Date()): string {
  if (suggestedCaptureDate(text, now)) return "";
  const matches = [...text.matchAll(startClock)].filter(([clock, , , , colonMinutes, pointMinutes, half, meridiem]) =>
    colonMinutes || pointMinutes || half || meridiem || clock.includes("点"));
  if (matches.length !== 1) return "";

  const match = matches[0];
  const [clock, day, period, rawHour, colonMinutes, pointMinutes, half, meridiem] = match;
  if (deadlineBeforeClock.test(text.slice(0, match.index)) ||
    inexactAfterClock.test(text.slice(match.index + clock.length))) return "";

  const hour = clockHour(rawHour);
  const minute = Number(colonMinutes ?? pointMinutes ?? (half ? "30" : "0"));
  const amPm = meridiem?.toLowerCase() ?? (period === "下午" || period === "晚上" ? "pm" : period ? "am" : "");
  if ((period && meridiem) || !Number.isInteger(hour) || hour < 0 || hour > 23 || minute > 59 ||
    (amPm && (hour < 1 || hour > 12))) return "";

  const date = new Date(now);
  date.setDate(date.getDate() + (day === "后天" ? 2 : day === "明天" ? 1 : 0));
  const hours = amPm ? hour % 12 + (amPm === "pm" ? 12 : 0) : hour;
  const local = localDate(date) + "T" + String(hours).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
  return capturePlannedStartAt(local) ? local : "";
}

export function captureDueAt(date: string): string | null {
  if (!date) return null;
  const time = new Date(`${date}T18:00:00`);
  return Number.isFinite(time.getTime()) && localDate(time) === date ? time.toISOString() : null;
}

export function capturePlannedStartAt(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/u.exec(value);
  if (!match) return null;
  const [, day, hour, minute] = match;
  const time = new Date(value);
  // Date can normalize invalid calendar dates and nonexistent local times.
  return Number.isFinite(time.getTime()) && localDate(time) === day &&
    time.getHours() === Number(hour) && time.getMinutes() === Number(minute) ? time.toISOString() : null;
}

export function captureIsComposing(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing || event.keyCode === 229;
}
