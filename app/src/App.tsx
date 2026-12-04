import { useEffect } from "react";
import { t } from "./lib/i18n";
import { AppProvider, useApp } from "./state";
import { EnvironmentFrame } from "./components/EnvironmentFrame";
import { MainWindow } from "./components/MainWindow";
import { Onboarding } from "./components/Onboarding";
import { QuickCapture } from "./components/QuickCapture";
import { Splash, Toasts } from "./components/ui";
import { ActionTooltips } from "./components/ActionTooltips";
import { applyLegacyTheme, usePreferences } from "./lib/preferences";

function AppContent() {
  const { bootstrap, loading, error, connection } = useApp();
  const standalone = new URLSearchParams(window.location.search).get("capture") === "1";
  const theme = bootstrap?.settings.theme;
  useEffect(() => applyLegacyTheme(theme), [theme]);

  if (loading) return <Splash />;
  if (error && !bootstrap) return <Splash error={error} />;
  if (!bootstrap) return <Splash error={connection === "offline" ? t("agentad 未连接") : null} />;

  if (standalone) {
    return (
      <>
        {bootstrap.settings.onboarded ? (
          <div className="capture-root">
            <QuickCapture standalone />
          </div>
        ) : (
          <div className="capture-root">
            <div className="capture-panel" style={{ padding: 20, lineHeight: 1.7 }}>
              {t("先完成 onboarding，再使用快速录入。")}
              <div style={{ marginTop: 12 }}>
                <button className="primary-button" onClick={() => window.agenta?.focusMain()}>
                  {t("打开主窗口")}
                </button>
              </div>
            </div>
          </div>
        )}
        <Toasts />
      </>
    );
  }

  return (
    <>
      {bootstrap.settings.onboarded ? <MainWindow /> : <Onboarding />}
      <Toasts />
    </>
  );
}

export default function App() {
  usePreferences();
  const capture = new URLSearchParams(window.location.search).get("capture") === "1";
  return (
    <AppProvider>
      <EnvironmentFrame capture={capture}>
        <AppContent />
      </EnvironmentFrame>
      <ActionTooltips />
    </AppProvider>
  );
}
