import { useId, type ReactNode } from "react";

export function SettingsPage({ title, subtitle, action, wide = false, children }: {
  title: string;
  subtitle?: string;
  action?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="page">
      <main className="page-body settings-page-scroll">
        <div className={wide ? "settings-page-content settings-page-content-wide" : "settings-page-content"}>
          <header className="settings-heading">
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

export function SettingsEntityPanel({
  listLabel, items, selectedId, onSelect, title, subtitle, action, footer, children,
}: {
  listLabel: string;
  items: { id: string; name: string; subtitle: string; icon: ReactNode; badge?: ReactNode }[];
  selectedId: string;
  onSelect: (id: string) => void;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const detailId = useId();
  const titleId = `${detailId}-title`;

  return (
    <div className="settings-panel settings-entity-panel">
      <ul className="settings-entity-list" aria-label={listLabel}>
        {items.map((item) => (
          <li key={item.id}>
            <button
              className="settings-entity-row"
              data-has-badge={item.badge ? "" : undefined}
              type="button"
              aria-pressed={item.id === selectedId}
              aria-controls={detailId}
              onClick={() => onSelect(item.id)}
            >
              <span className="settings-entity-icon" aria-hidden="true">{item.icon}</span>
              <span className="settings-entity-label">
                <strong data-tooltip={item.name} data-tooltip-overflow="">{item.name}</strong>
                <span className="settings-row-meta" data-tooltip={item.subtitle} data-tooltip-overflow="">{item.subtitle}</span>
              </span>
              {item.badge ? <span className="settings-entity-badge">{item.badge}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      <article className="settings-entity-detail" id={detailId} key={selectedId} aria-labelledby={titleId}>
        <header className="settings-entity-heading">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <p className="settings-row-meta">{subtitle}</p> : null}
          </div>
          {action}
        </header>
        <div className="settings-entity-body">
          {children}
          {footer ? <footer className="settings-entity-footer">{footer}</footer> : null}
        </div>
      </article>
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
