import type { ToastLevel } from "../state";
import { t } from "./i18n";

export async function copyText(text: string, toast: (message: string, level: ToastLevel) => void) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t("已复制"), "success");
  } catch {
    toast(t("复制失败"), "error");
  }
}
