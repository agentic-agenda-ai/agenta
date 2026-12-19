import { useState } from "react";
import { t } from "../lib/i18n";
import { updatePreferences, usePreferences } from "../lib/preferences";
import {
  appShortcutIds, appShortcutOptions, captureShortcutOptions, composerShortcuts, shortcutLabel,
  type AppShortcut, type CaptureShortcutState, type ComposerSendKey,
} from "../lib/shortcuts";
import { ChoiceSelect } from "./ChoiceControls";
import { SettingsDisclosure, SettingsPage } from "./SettingsPage";
import "./shortcuts-settings.css";

const actionLabels: Record<AppShortcut, string> = {
  search: "搜索对话与消息",
  find: "查找当前列表或会话",
  model: "打开模型选择",
  editQueued: "编辑最近的排队消息",
  sendQueued: "立即发送第一条排队消息",
};

function bindingOptions(keys: readonly string[]) {
  return keys.map((value) => ({ value, label: value ? shortcutLabel(value) : t("关闭") }));
}

function KeyRow({ label, binding }: { label: string; binding: string }) {
  return (
    <div className="compact-setting-row">
      <span>{t(label)}</span>
      <kbd className="settings-keycap">{shortcutLabel(binding)}</kbd>
    </div>
  );
}

export function ShortcutsSettings({ nativeCapture, onCaptureChange }: {
  nativeCapture: CaptureShortcutState | null;
  onCaptureChange: (state: CaptureShortcutState) => void;
}) {
  const preferences = usePreferences();
  const { composerSendKey, runningSendBehavior, shortcuts } = preferences;
  const sendKeys = composerShortcuts[composerSendKey];
  const [changingCapture, setChangingCapture] = useState(false);
  const [captureError, setCaptureError] = useState("");
  const captureShortcut = nativeCapture?.shortcut ?? preferences.captureShortcut;
  const nativeSet = window.agenta?.setCaptureShortcut;
  const sendOptions: { value: ComposerSendKey; label: string }[] = [
    { value: "enter", label: shortcutLabel(composerShortcuts.enter.send) },
    { value: "modEnter", label: shortcutLabel(composerShortcuts.modEnter.send) },
  ];

  async function changeCapture(shortcut: string) {
    setCaptureError("");
    if (!nativeSet) {
      updatePreferences({ captureShortcut: shortcut });
      return;
    }
    if (changingCapture) return;
    setChangingCapture(true);
    try {
      const result = await nativeSet(shortcut);
      if (result === "unavailable") {
        setCaptureError("系统无法注册此快捷键，请选用另一个组合。");
      } else if (result === "saveFailed") {
        setCaptureError("无法保存快捷键，请重试。");
      } else {
        onCaptureChange({ shortcut, registered: Boolean(shortcut) });
      }
    } catch {
      setCaptureError("无法保存快捷键，请重试。");
    } finally {
      setChangingCapture(false);
    }
  }

  return (
    <SettingsPage title={t("快捷键")}>
      <div className="shortcuts-settings">
        <section aria-labelledby="shortcut-send-heading">
          <h2 id="shortcut-send-heading" className="settings-section-title">{t("对话输入")}</h2>
          <div className="settings-panel">
            <div className="compact-setting-row">
              <label htmlFor="settings-send-shortcut">{t("发送消息")}</label>
              <ChoiceSelect id="settings-send-shortcut" value={composerSendKey}
                options={sendOptions} onChange={(composerSendKey) => updatePreferences({ composerSendKey })} />
            </div>
            <KeyRow label="换行" binding={sendKeys.newline} />
            <div className="compact-setting-row">
              <label htmlFor="settings-running-send-behavior">{t("运行中发送")}</label>
              <ChoiceSelect id="settings-running-send-behavior" value={runningSendBehavior}
                options={[
                  { value: "queue", label: t("排到下一轮发送") },
                  { value: "immediate", label: t("立即发送") },
                ]}
                onChange={(runningSendBehavior) => updatePreferences({ runningSendBehavior })} />
            </div>
            <KeyRow label={runningSendBehavior === "queue" ? "改为立即发送" : "改为排队下一轮"} binding={sendKeys.alternate} />
          </div>
        </section>
        <section aria-labelledby="shortcut-app-heading">
          <h2 id="shortcut-app-heading" className="settings-section-title">{t("应用内操作")}</h2>
          <div className="settings-panel">
            {appShortcutIds.map((action) => (
              <div className="compact-setting-row" key={action}>
                <label htmlFor={`settings-shortcut-${action}`}>{t(actionLabels[action])}</label>
                <ChoiceSelect id={`settings-shortcut-${action}`} value={shortcuts[action]}
                  options={bindingOptions(appShortcutOptions[action])}
                  onChange={(value) => updatePreferences({ shortcuts: { ...shortcuts, [action]: value } })} />
              </div>
            ))}
          </div>
        </section>
        <section aria-labelledby="shortcut-capture-heading">
          <h2 id="shortcut-capture-heading" className="settings-section-title">
            {t(nativeSet ? "全局快捷键" : "快速录入")}
          </h2>
          <div className="settings-panel">
            <div className="compact-setting-row">
              <label htmlFor="settings-capture-shortcut">{t("打开快速录入")}</label>
              <ChoiceSelect id="settings-capture-shortcut" value={captureShortcut}
                options={bindingOptions(captureShortcutOptions)} onChange={(shortcut) => void changeCapture(shortcut)}
                disabled={changingCapture || Boolean(nativeSet && !nativeCapture)}
                aria-describedby={captureError || (nativeCapture?.shortcut && !nativeCapture.registered)
                  ? "settings-capture-shortcut-status" : undefined} />
            </div>
            {captureError || (nativeCapture?.shortcut && !nativeCapture.registered) ? (
              <p className="shortcut-status" id="settings-capture-shortcut-status" role="status">
                {t(captureError || "此快捷键当前仅在 Agenta 内可用。")}
              </p>
            ) : null}
          </div>
        </section>
        <SettingsDisclosure label={t("其他快捷键")}>
          <KeyRow label="关闭当前标签" binding="Mod+W" />
          <KeyRow label="切换到下一个标签" binding="Control+Tab" />
          <KeyRow label="切换到上一个标签" binding="Control+Shift+Tab" />
          <KeyRow label="浏览输入候选项" binding="ArrowDown" />
          <KeyRow label="打开条目的右键菜单" binding="Shift+F10" />
          <KeyRow label="浏览已发送的提示（空输入框）" binding="ArrowUp" />
          <KeyRow label="切换行内代码" binding="Mod+E" />
          <KeyRow label="切换代码块" binding="Mod+Shift+K" />
          <KeyRow label="提交 Agent 提问的答复" binding="Mod+Enter" />
          <KeyRow label="保存快速录入" binding="Enter" />
          <KeyRow label="保存快速录入并开始" binding="Mod+Enter" />
        </SettingsDisclosure>
      </div>
    </SettingsPage>
  );
}
