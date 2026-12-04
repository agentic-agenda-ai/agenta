import { t } from "./i18n";

export async function copyTextWithFeedback(
  text: string,
  toast: (message: string, level: "success" | "error") => void,
  confirmation = "已复制",
) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t(confirmation), "success");
  } catch {
    toast(t("复制失败"), "error");
  }
}
