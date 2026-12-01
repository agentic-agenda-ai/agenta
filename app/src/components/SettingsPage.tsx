import type { ReactNode } from "react";

export function SettingsPage({ title, subtitle, back, action, children }: {
  title: string;
  subtitle?: string;
  back?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="page">
      <main className="page-body settings-page-scroll">
        <div className="settings-page-content">
          <header className="settings-heading">
            {back ? <div className="settings-heading-back">{back}</div> : null}
            <div className="settings-heading-copy">
              <h1>{title}</h1>
              {subtitle ? <p className="settings-row-meta">{subtitle}</p> : null}
            </div>
            {action}
          </header>
          {children}
        </div>
      </main>
    </div>
  );
}

export function SettingsDisclosure({ label, summary, children }: {
  label: ReactNode;
  summary?: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="settings-disclosure">
      <summary>
        {label}
        <span className="settings-disclosure-summary">{summary}</span>
      </summary>
      <div className="settings-disclosure-body">{children}</div>
    </details>
  );
}

export function SettingsStatus({ tone, children }: {
  tone: "ok" | "warn" | "off";
  children: ReactNode;
}) {
  return <span className="settings-status" data-tone={tone}>{children}</span>;
}
