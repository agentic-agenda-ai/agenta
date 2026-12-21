import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { formatStorageBytes } from "../lib/storage";
import type { StorageStats } from "../protocol";
import { useApp } from "../state";
import "./storage-settings.css";

export function StorageSettings() {
  const { rpc, toast, connection } = useApp();
  const online = connection === "online";
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  const alive = useRef(true);
  const requestId = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const loadStats = useCallback(async () => {
    if (!online) return;
    const id = ++requestId.current;
    setLoading(true);
    try {
      const next = await rpc<StorageStats>("app.storageStats", {}, { quiet: true });
      if (!alive.current || id !== requestId.current) return;
      setStats(next);
      setError(null);
    } catch (cause) {
      if (!alive.current || id !== requestId.current) return;
      setStats(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (alive.current && id === requestId.current) setLoading(false);
    }
  }, [online, rpc]);

  useEffect(() => {
    if (!online) {
      requestId.current += 1;
      setStats(null);
      setError(null);
      setLoading(false);
      return;
    }
    void loadStats();
  }, [online, loadStats]);

  async function compact() {
    if (!online || compacting || loading || !stats || stats.busy) return;
    if (!window.confirm(t("清理并压缩数据库需要重建整个数据库文件，可能耗时数十秒并短暂阻塞写入。建议先结束正在运行的会话。确定继续吗？"))) return;
    setCompacting(true);
    try {
      const next = await rpc<StorageStats>("app.compactStorage", {});
      if (alive.current) {
        if (next && typeof next.sizeBytes === "number") setStats(next);
        else await loadStats();
      }
      toast(t("数据库已清理并压缩"), "success");
    } catch {
      // rpc reports the error. Reload stats because the busy state may have changed.
      if (alive.current) await loadStats();
    } finally {
      if (alive.current) setCompacting(false);
    }
  }

  const busy = Boolean(stats?.busy);
  const figures = stats
    ? {
        size: formatStorageBytes(stats.sizeBytes),
        reclaimable: formatStorageBytes(stats.reclaimableBytes),
      }
    : { size: loading ? t("正在加载…") : "—", reclaimable: loading ? t("正在加载…") : "—" };
  const notice = !online ? t("Agenta 后台服务未连接，暂时无法读取或压缩数据库。")
    : error ? t("数据库体积统计暂不可用：{0}", error)
    : busy ? t("有正在运行的会话，暂时无法清理并压缩数据库。")
    : null;
  const disabled = !online || loading || compacting || !stats || busy;

  return (
    <section aria-labelledby="general-storage-title">
      <h2 className="settings-section-title" id="general-storage-title">{t("数据库存储")}</h2>
      <div className="settings-panel storage-settings" aria-busy={loading || compacting}>
        <dl className="settings-data storage-figures">
          <dt>{t("当前数据库体积")}</dt>
          <dd id="storage-size">{figures.size}</dd>
          <dt>{t("可回收空间（估算）")}</dt>
          <dd id="storage-reclaimable">{figures.reclaimable}</dd>
        </dl>
        <p className="settings-row-meta storage-copy">
          {t("包含会话事件与 Todo 等本地数据。清理会整理可压缩的历史数据，并重建数据库文件以归还磁盘空间。")}
        </p>
        {notice ? <p className="storage-notice" id="storage-notice" role="status">{notice}</p> : null}
        <div className="settings-actions storage-actions">
          <button className="ghost-button" type="button" disabled={!online || loading || compacting}
            onClick={() => void loadStats()}>
            {t("刷新")}
          </button>
          <button className="primary-button" id="storage-compact-button" type="button" disabled={disabled}
            onClick={() => void compact()}>
            {compacting ? t("正在压缩…") : t("清理并压缩")}
          </button>
        </div>
      </div>
    </section>
  );
}
