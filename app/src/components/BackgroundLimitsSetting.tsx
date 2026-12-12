import { useState, type FormEvent } from "react";
import { t } from "../lib/i18n";
import type { BackgroundLimits } from "../protocol";
import { useApp } from "../state";
import { ToggleSwitch } from "./ChoiceControls";
import { SettingsPage } from "./SettingsPage";
import "./background-limits.css";

const MAX_COUNT = 0xffffffff;
const MAX_HOURS = 0xffff;
const PRESET_HOURS = 24;

// Blank counts are unlimited. A null draft value represents incomplete number input.
type NumberDraft = string | null;

type LimitsDraft = {
  enabled: boolean;
  sessions: NumberDraft;
  timers: NumberDraft;
  windowEnabled: boolean;
  hours: NumberDraft;
  total: NumberDraft;
  perTodo: NumberDraft;
};

function draftFromLimits(limits: BackgroundLimits | null): LimitsDraft {
  const launchWindow = limits?.launchWindow;
  return {
    enabled: limits?.enabled ?? false,
    sessions: String(limits ? limits.maxConcurrentSessions ?? "" : 3),
    timers: String(limits?.maxConcurrentTimers ?? ""),
    windowEnabled: Boolean(launchWindow),
    hours: String(launchWindow?.hours ?? PRESET_HOURS),
    total: String(launchWindow ? launchWindow.maxTotal ?? "" : 48),
    perTodo: String(launchWindow ? launchWindow.maxPerTodo ?? "" : 6),
  };
}

function integer(value: NumberDraft, max: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : undefined;
}

function count(value: NumberDraft, saved?: number | null) {
  return value === "" ? null : integer(value, MAX_COUNT) ?? saved ?? null;
}

function limitsFromDraft(draft: LimitsDraft, saved: BackgroundLimits | null): BackgroundLimits {
  const savedWindow = saved?.launchWindow;
  let launchWindow = draft.windowEnabled ? {
    hours: integer(draft.hours, MAX_HOURS) ?? savedWindow?.hours ?? PRESET_HOURS,
    maxTotal: count(draft.total, savedWindow?.maxTotal),
    maxPerTodo: count(draft.perTodo, savedWindow?.maxPerTodo),
  } : null;
  if (!draft.enabled && launchWindow?.maxTotal === null && launchWindow.maxPerTodo === null) {
    launchWindow = savedWindow ? { ...savedWindow, hours: launchWindow.hours } : null;
  }
  return {
    enabled: draft.enabled,
    maxConcurrentSessions: count(draft.sessions, saved?.maxConcurrentSessions),
    maxConcurrentTimers: count(draft.timers, saved?.maxConcurrentTimers),
    launchWindow,
  };
}

function LimitField({ id, label, value, onChange, hours = false }: {
  id: string;
  label: string;
  value: NumberDraft;
  onChange: (value: NumberDraft) => void;
  hours?: boolean;
}) {
  return (
    <div className="compact-setting-row">
      <label htmlFor={id}>{t(label)}</label>
      <input id={id} className="text-input background-limit-input" type="number" inputMode="numeric"
        min={1} max={hours ? MAX_HOURS : MAX_COUNT} step={1} required={hours}
        placeholder={hours ? undefined : t("不限")}
        value={value ?? ""} onChange={({ currentTarget }) =>
          onChange(currentTarget.validity.badInput ? null : currentTarget.value)} />
    </div>
  );
}

export function BackgroundLimitsSettings() {
  const { bootstrap, rpc, toast } = useApp();
  const saved = bootstrap?.settings.backgroundLimits ?? null;
  const [draft, setDraft] = useState<LimitsDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const form = draft ?? draftFromLimits(saved);

  function setEnabled(enabled: boolean) {
    const next = { ...form, enabled };
    // Turning limits off must still work if an input contains an invalid edit.
    setDraft(enabled ? next : draftFromLimits(limitsFromDraft(next, saved)));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    try {
      const backgroundLimits = limitsFromDraft(draft, saved);
      await rpc("settings.update", { backgroundLimits });
      setDraft(null);
      toast(t("设置已保存"), "success");
    } catch {
      // The RPC shows the error. Keep the edit available for retry.
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsPage title={t("后台限流")} subtitle={t("达到上限时，待执行的后台任务会等待名额。")}>
      <form className="background-limit-settings" aria-label={t("后台限流")} aria-busy={saving} onSubmit={save}>
        <fieldset className="background-limits-fields" disabled={saving}>
          <div className="settings-panel">
            <div className="compact-setting-row">
              <label htmlFor="background-limits-enabled">{t("启用限流")}</label>
              <ToggleSwitch id="background-limits-enabled" checked={form.enabled} onChange={setEnabled} />
            </div>
          </div>
          {form.enabled ? <>
            <section aria-labelledby="background-concurrency-title">
              <h2 id="background-concurrency-title" className="settings-section-title">{t("并发上限")}</h2>
              <div className="settings-panel">
                <LimitField id="background-limits-sessions" label="全部后台会话" value={form.sessions}
                  onChange={(sessions) => setDraft({ ...form, sessions })} />
                <LimitField id="background-limits-timers" label="其中定时运行" value={form.timers}
                  onChange={(timers) => setDraft({ ...form, timers })} />
              </div>
            </section>
            <section aria-labelledby="background-frequency-title">
              <h2 id="background-frequency-title" className="settings-section-title">{t("启动频率")}</h2>
              <div className="settings-panel">
                <div className="compact-setting-row">
                  <div className="setting-copy">
                    <label htmlFor="background-limits-window-enabled">{t("限制新会话启动次数")}</label>
                    <p id="background-limits-window-description">{t("只统计调度器启动的新会话。")}</p>
                  </div>
                  <ToggleSwitch id="background-limits-window-enabled" aria-describedby="background-limits-window-description"
                    checked={form.windowEnabled} onChange={(windowEnabled) => setDraft({ ...form, windowEnabled })} />
                </div>
                {form.windowEnabled ? <>
                  <LimitField id="background-limits-hours" label="滚动周期（小时）" hours value={form.hours}
                    onChange={(hours) => setDraft({ ...form, hours })} />
                  <LimitField id="background-limits-total" label="全局启动上限" value={form.total}
                    onChange={(total) => setDraft({ ...form, total })} />
                  <LimitField id="background-limits-per-todo" label="每个 Todo 的启动上限" value={form.perTodo}
                    onChange={(perTodo) => setDraft({ ...form, perTodo })} />
                </> : null}
              </div>
            </section>
          </> : null}
        </fieldset>
        <div className="settings-actions settings-form-actions">
          <button type="submit" className="primary-button" disabled={saving || !draft}>
            {t(saving ? "保存中…" : "保存")}
          </button>
        </div>
      </form>
    </SettingsPage>
  );
}
