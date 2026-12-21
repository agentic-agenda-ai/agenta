import { useCallback, useEffect, useRef, useState } from "react";
import { GaugeIcon } from "lucide-react";
import { clockTime, dateTime, runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import type {
  RuntimeSubscriptionQuota,
  RuntimeSubscriptionQuotasParams,
  SubscriptionQuotaLimit,
} from "../protocol";
import { useApp } from "../state";
import { RuntimeIcon } from "./RuntimeIcon";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./t3-ui/popover";
import "./subscription-quota.css";

const providers = ["codex", "antigravity"] as const;
const warmDelayMs = 500;
const freshForMs = 60_000;
const retryAfterMs = 15_000;

type QuotaProvider = (typeof providers)[number];
type QuotaReading = {
  quota?: RuntimeSubscriptionQuota;
  loading?: boolean;
  retryAt: number;
};
type QuotaReadings = Partial<Record<QuotaProvider, QuotaReading>>;

const quotaStatus = {
  unavailable: "暂时无法读取额度",
  unsupported: "当前运行时未提供订阅额度",
  auth_required: "请先登录订阅账号",
};

function QuotaWindow({ limit, provider }: { limit: SubscriptionQuotaLimit; provider: string }) {
  const prefix = `${provider} · `;
  const label = t(limit.label.startsWith(prefix) ? limit.label.slice(prefix.length) : limit.label)
    .replace(/\bweekly limit remaining$/i, "7d")
    .replace(/\b(?:five|5)[ -]hour limit remaining$/i, "5h")
    .replace(/ (?:limit )?remaining$/i, "");
  const remaining = limit.remaining;
  const total = limit.limit;
  const percent = limit.remainingPercent ?? (remaining !== undefined && total && total > 0
    ? 100 * remaining / total : undefined);
  const value = percent === undefined ? undefined : Math.min(100, Math.max(0, percent));
  const percentText = value === undefined ? undefined : `${Number(value.toFixed(1))}%`;
  const amount = remaining === undefined ? undefined : [
    total === undefined ? remaining.toLocaleString() : `${remaining.toLocaleString()} / ${total.toLocaleString()}`,
    limit.unit ? t(limit.unit) : "",
  ].filter(Boolean).join(" ");
  const reset = limit.resetAt ? new Date(limit.resetAt).toLocaleString(interfaceLanguage(), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }) : undefined;
  return (
    <div className="subscription-quota-window">
      <div className="subscription-quota-values">
        <span data-tooltip={label}>{label}</span>
        <strong>{t("剩余 {0}", amount ?? percentText ?? "—")}</strong>
      </div>
      {value !== undefined ? (
        <progress className="subscription-quota-meter" aria-label={t("{0} 剩余额度", label)}
          data-low={value <= 15 || undefined} value={value} max={100} />
      ) : null}
      {limit.resetAt ? (
        <time className="subscription-quota-reset" dateTime={limit.resetAt} data-tooltip={t("{0} 重置", dateTime(limit.resetAt))}>
          {t("{0} 重置", reset)}
        </time>
      ) : null}
    </div>
  );
}

function ProviderQuota({ runtime, reading, connected }: {
  runtime: QuotaProvider;
  reading?: QuotaReading;
  connected: boolean;
}) {
  const provider = runtimeLabel[runtime];
  const quota = reading?.quota;
  const pending = connected && (!reading || reading.loading);
  const timestamp = quota?.stale || !connected ? "上次读取 {0}" : "{0} 更新";
  const message = !connected ? "连接恢复后可用"
    : pending ? "正在读取额度…"
    : quota?.status === "available" ? "没有可显示的额度"
    : quotaStatus[quota?.status ?? "unavailable"];

  return (
    <section className="subscription-quota-provider" aria-label={provider} aria-busy={pending || undefined}
      data-runtime={runtime}>
      <div className="subscription-quota-provider-heading">
        <RuntimeIcon runtime={runtime} size={14} />
        <strong>{provider}</strong>
        {quota?.updatedAt ? (
          <time dateTime={quota.updatedAt} data-tooltip={t(timestamp, dateTime(quota.updatedAt))}>
            {t(timestamp, clockTime(quota.updatedAt))}
          </time>
        ) : null}
      </div>
      {quota?.limits.length ? quota.limits.map((limit) => <QuotaWindow key={limit.id} limit={limit} provider={provider} />) : (
        <p className="subscription-quota-message" role="status">{t(message)}</p>
      )}
    </section>
  );
}

export function SubscriptionQuotaButton() {
  const { connection, rpc } = useApp();
  const connected = connection === "online";
  const [open, setOpen] = useState(false);
  const [readings, setReadings] = useState<QuotaReadings>({});
  const latest = useRef<QuotaReadings>({});
  const trigger = useRef<HTMLButtonElement>(null);

  const readProvider = useCallback(async (runtime: QuotaProvider) => {
    const previous = latest.current[runtime];
    if (previous?.loading || (previous?.retryAt ?? 0) > Date.now()) return;
    function update(reading: QuotaReading) {
      // A hover or click can arrive before React renders the warm request's loading state.
      latest.current = { ...latest.current, [runtime]: reading };
      setReadings(latest.current);
    }
    update({ ...previous, loading: true, retryAt: 0 });
    try {
      const params: RuntimeSubscriptionQuotasParams = { runtime };
      const quotas = await rpc<RuntimeSubscriptionQuota[]>("runtime.subscriptionQuotas", params, { quiet: true });
      const quota = quotas.find((entry) => entry.runtime === runtime);
      const fresh = quota?.status === "available" && !quota.stale;
      update({ quota, retryAt: Date.now() + (fresh ? freshForMs : retryAfterMs) });
    } catch {
      const quota = previous?.quota?.limits.length ? { ...previous.quota, stale: true } : undefined;
      update({ quota, retryAt: Date.now() + retryAfterMs });
    }
  }, [rpc]);

  useEffect(() => {
    if (!connected) return;
    const read = () => providers.forEach((runtime) => void readProvider(runtime));
    if (open) {
      read();
      return;
    }
    const warm = window.setTimeout(read, warmDelayMs);
    return () => window.clearTimeout(warm);
  }, [open, connected, readProvider]);

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger ref={trigger} type="button" className="subscription-quota-trigger" aria-label={t("订阅额度")}
        openOnHover delay={60} closeDelay={100} onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setOpen(true);
        }}>
        <GaugeIcon aria-hidden="true" />
      </PopoverTrigger>
      <PopoverPopup className="subscription-quota-popup" side="top" align="end" sideOffset={6} padding="none"
        collisionAvoidance={{ align: "shift" }} anchor={trigger} initialFocus={false}>
        <div className="subscription-quota-content">
          <PopoverTitle className="subscription-quota-title">{t("订阅额度")}</PopoverTitle>
          {providers.map((runtime) => (
            <ProviderQuota key={runtime} runtime={runtime} reading={readings[runtime]} connected={connected} />
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
