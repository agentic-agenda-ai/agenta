import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [{
    name: "todo-criteria-test-language",
    enforce: "pre",
    resolveId: (id) => id === "./preferences" ? "\0todo-criteria-test-language" : undefined,
    load: (id) => id === "\0todo-criteria-test-language"
      ? 'export const interfaceLanguage = () => globalThis.__agentaTestLanguage ?? "zh-CN"'
      : undefined,
  }],
});

const { draftDoneWhen, isAutoDoneWhen } = await vite
  .ssrLoadModule("/src/lib/todos.ts")
  .finally(() => vite.close());

test("draftDoneWhen matches keyword templates and falls back to title template", () => {
  globalThis.__agentaTestLanguage = "zh-CN";
  assert.equal(
    draftDoneWhen("b40 sma 排查", "b40 sma 排查"),
    "完成「b40 sma 排查」，并给出可验证的结果。",
  );
  assert.equal(
    draftDoneWhen("修复 5xx 错误", "修复 5xx"),
    "问题能稳定复现，根因清楚，修复已合入，回归测试通过。",
  );
  assert.equal(
    draftDoneWhen("优化冷启动耗时", "优化冷启动"),
    "给出优化前后的基线对比数据，说明是否达到目标，并记录复现命令。",
  );
});

test("isAutoDoneWhen detects generic/empty/matching criteria and preserves custom criteria", () => {
  globalThis.__agentaTestLanguage = "zh-CN";
  assert.equal(isAutoDoneWhen("", "b40 sma 排查"), true);
  assert.equal(isAutoDoneWhen("   ", "b40 sma 排查"), true);
  assert.equal(isAutoDoneWhen("完成「b40 sma 排查」，并给出可验证的结果。", "b40 sma 排查"), true);
  // Stale auto-generated criteria from an earlier title should still be recognized as auto-generated.
  assert.equal(isAutoDoneWhen("完成「bsma」，并给出可验证的结果。", "b40 sma 排查"), true);
  assert.equal(isAutoDoneWhen("Complete “bsma” and provide verifiable results.", "b40 sma 排查"), true);
  assert.equal(isAutoDoneWhen("问题能稳定复现，根因清楚，修复已合入，回归测试通过。", "修复登录 bug"), true);
  // Custom criteria must never be overwritten automatically.
  assert.equal(isAutoDoneWhen("Verify the checks", "Editable fixture"), false);
  assert.equal(isAutoDoneWhen("需确认线上 qps 恢复正常并通知群里", "b40 sma 排查"), false);
});
