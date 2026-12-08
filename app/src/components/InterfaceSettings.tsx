import { t } from "../lib/i18n";
import { updatePreferences, usePreferences, type Preferences } from "../lib/preferences";
import { ChoiceSelect } from "./ChoiceControls";
import { SettingsPage } from "./SettingsPage";

export function InterfaceLanguageSetting() {
  const preferences = usePreferences();
  return (
    <section aria-labelledby="settings-language-title">
      <h2 className="settings-section-title" id="settings-language-title">{t("语言")}</h2>
      <div className="settings-panel">
        <div className="setting-choice-row">
          <div className="setting-copy">
            <label htmlFor="settings-language">{t("界面语言")}</label>
            <p id="settings-language-help">{t("用于菜单、按钮和日期格式。")}</p>
          </div>
          <ChoiceSelect
            id="settings-language"
            aria-describedby="settings-language-help"
            value={preferences.language}
            options={[
              { value: "system", label: t("跟随系统") },
              { value: "zh-CN", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
            onChange={(language) => updatePreferences({ language })}
          />
        </div>
      </div>
    </section>
  );
}

export function ComposerShortcutSetting() {
  const preferences = usePreferences();
  return (
    <section aria-labelledby="settings-composer-shortcut-title">
      <h2 className="settings-section-title" id="settings-composer-shortcut-title">{t("发送与快捷键")}</h2>
      <div className="settings-panel">
        <div className="setting-choice-row">
          <div className="setting-copy">
            <label htmlFor="settings-running-send-behavior">{t("运行中发消息")}</label>
            <p id="settings-running-send-help">
              {t("Agent 执行过程中，设置 Enter 和 ⌘↵ 分别用于排队还是立即发送（Shift+Enter 始终换行）。")}
            </p>
          </div>
          <ChoiceSelect
            id="settings-running-send-behavior"
            aria-describedby="settings-running-send-help"
            value={preferences.runningSendBehavior}
            options={[
              { value: "queue", label: t("Enter 排队下一轮 · ⌘↵ 立即发送") },
              { value: "immediate", label: t("Enter 立即发送 · ⌘↵ 排队下一轮") },
            ]}
            onChange={(runningSendBehavior) => updatePreferences({ runningSendBehavior })}
          />
        </div>
      </div>
    </section>
  );
}

export function AppearanceSettings() {
  const preferences = usePreferences();
  const themes: { value: Preferences["theme"]; label: string }[] = [
    { value: "system", label: t("跟随系统") },
    { value: "light", label: t("浅色") },
    { value: "dark", label: t("深色") },
  ];

  return (
    <SettingsPage title={t("外观")}>
      <section aria-labelledby="settings-theme-label">
        <h2 className="settings-section-title" id="settings-theme-label">{t("主题")}</h2>
        <div className="theme-choices" role="radiogroup" aria-labelledby="settings-theme-label">
          {themes.map(({ value, label }) => (
            <label key={value} className="theme-choice">
              <input
                type="radio"
                name="interface-theme"
                value={value}
                checked={preferences.theme === value}
                onChange={() => updatePreferences({ theme: value })}
              />
              <span className="theme-choice-content">
                <span className={`theme-thumbnail theme-thumbnail-${value}`} aria-hidden="true">
                  <span className="theme-thumbnail-sidebar" />
                  <span className="theme-thumbnail-content" />
                </span>
                <span className="theme-choice-caption">{label}</span>
              </span>
            </label>
          ))}
        </div>
      </section>
      <section aria-labelledby="settings-font-title">
        <h2 className="settings-section-title" id="settings-font-title">{t("字体排版")}</h2>
        <div className="settings-panel">
          <div className="setting-choice-row">
            <div className="setting-copy">
              <label htmlFor="settings-font">{t("界面字体")}</label>
              <p id="settings-font-help">{t("用于侧栏、任务和对话正文。")}</p>
            </div>
            <div className="settings-font-controls">
              <ChoiceSelect
                id="settings-font"
                aria-describedby="settings-font-help"
                value={preferences.font}
                options={[
                  { value: "system", label: t("系统字体") },
                  { value: "serif", label: t("衬线") },
                  { value: "mono", label: t("等宽") },
                ]}
                onChange={(font) => updatePreferences({ font })}
              />
              <ChoiceSelect
                aria-label={t("字号")}
                value={preferences.textSize}
                options={[
                  { value: "small", label: t("小") },
                  { value: "default", label: t("标准") },
                  { value: "large", label: t("大") },
                ]}
                onChange={(textSize) => updatePreferences({ textSize })}
              />
            </div>
          </div>
          <figure className="settings-font-preview">
            <figcaption>{t("字体预览")}</figcaption>
            <strong>{t("整理本周项目进展")}</strong>
            <p>{t("检查待办事项，记录下一步。")}</p>
          </figure>
        </div>
      </section>
    </SettingsPage>
  );
}
