import { useEffect } from "react";
import { t } from "./lib/i18n";
import { AppProvider, useApp } from "./state";
import { EnvironmentFrame } from "./components/EnvironmentFrame";
import { MainWindow } from "./components/MainWindow";
import { Onboarding } from "./components/Onboarding";
import { QuickCapture } from "./components/QuickCapture";
import { Splash, Toasts } from "./components/ui";
import { ActionTooltips } from "./components/ActionTooltips";
import { TooltipProvider } from "./components/t3-ui/tooltip";
import { applyLegacyTheme, usePreferences } from "./lib/preferences";

function AppContent() {
  const { bootstrap, loading, error, connection } = useApp();
  const standalone = new URLSearchParams(window.location.search).get("capture") === "1";
  const theme = bootstrap?.settings.theme;
  useEffect(() => applyLegacyTheme(theme), [theme]);

  if (loading || !bootstrap) {
    const message = loading ? null : error ?? (connection === "offline" ? t("Agenta 后台服务未连接") : null);
    return <EnvironmentFrame capture={standalone}><Splash error={message} /></EnvironmentFrame>;
  }

  if (!standalone && bootstrap.settings.onboarded) return <MainWindow />;

  return (
    <EnvironmentFrame capture={standalone}>
      {standalone ? (
        <div className="capture-root">
          {bootstrap.settings.onboarded ? <QuickCapture standalone /> : (
            <div className="capture-panel" style={{ padding: 20, lineHeight: 1.7 }}>
              {t("先完成 onboarding，再使用快速录入。")}
              <div style={{ marginTop: 12 }}>
                <button className="primary-button" onClick={() => window.agenta?.focusMain()}>
                  {t("打开主窗口")}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : <Onboarding />}
      <Toasts />
    </EnvironmentFrame>
  );
}

export default function App() {
  usePreferences();
  return (
    <AppProvider>
      <TooltipProvider delay={350}>
        <AppContent />
        <ActionTooltips />
      </TooltipProvider>
    </AppProvider>
  );
}
