import { t } from "../lib/i18n";
import { updatePreferences, usePreferences } from "../lib/preferences";
import { ChoiceSelect } from "./ChoiceControls";

export function InterfaceSettings() {
  const preferences = usePreferences();
  return (
    <section className="card interface-settings" aria-labelledby="interface-settings-title">
      <h2 id="interface-settings-title">{t("外观与语言")}</h2>
      <div className="interface-options">
        <label className="setting-choice-row">
          <span className="field-label">{t("主题")}</span>
          <ChoiceSelect
            value={preferences.theme}
            options={[
              { value: "system", label: t("跟随系统") },
              { value: "light", label: t("浅色") },
              { value: "dark", label: t("深色") },
            ]}
            onChange={(theme) => updatePreferences({ theme })}
          />
        </label>
        <label className="setting-choice-row">
          <span className="field-label">{t("界面语言")}</span>
          <ChoiceSelect
            value={preferences.language}
            options={[
              { value: "system", label: t("跟随系统") },
              { value: "zh-CN", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
            onChange={(language) => updatePreferences({ language })}
          />
        </label>
        <label className="setting-choice-row">
          <span className="field-label">{t("字体")}</span>
          <ChoiceSelect
            value={preferences.font}
            options={[
              { value: "system", label: t("系统字体") },
              { value: "serif", label: t("衬线") },
              { value: "mono", label: t("等宽") },
            ]}
            onChange={(font) => updatePreferences({ font })}
          />
        </label>
        <label className="setting-choice-row">
          <span className="field-label">{t("字号")}</span>
          <ChoiceSelect
            value={preferences.textSize}
            options={[
              { value: "small", label: t("小") },
              { value: "default", label: t("标准") },
              { value: "large", label: t("大") },
            ]}
            onChange={(textSize) => updatePreferences({ textSize })}
          />
        </label>
      </div>
    </section>
  );
}
