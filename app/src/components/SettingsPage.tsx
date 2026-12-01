import type { ReactNode } from "react";

export function SettingsPage({ title, action, children }: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="page">
      <main className="page-body settings-page-scroll">
        <div className="settings-page-content">
          <header className="settings-heading">
            <h1>{title}</h1>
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
