import { t } from "../lib/i18n";

export function routineErrorText(message: string): string {
  const failures = /^连续 (\d+) 次后台运行失败，定时任务已暂停$/.exec(message);
  if (failures) return t("连续 {0} 次后台运行失败，定时任务已暂停", failures[1]);
  const launch = "后台启动失败：";
  if (message.startsWith(launch)) {
    return t("后台启动失败：{0}", t(message.slice(launch.length)));
  }
  return t(message);
}
