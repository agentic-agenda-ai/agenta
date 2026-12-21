const assert = require("node:assert/strict");
const runTodoFixture = require("./todoDetail.electron.cjs");

const command = "ssh test.user-123.ws@dev-machine.example.org -p 2222";
const path = "hdfs://cluster/shared_data/model_weights/checkpoints/step_01";
const machines = `## 开发机 1.0 环境
1. west: ${command}
2. east: ssh user@east.example.org -p 22
## 开发机 2.0 环境
1. https://example.org/workbench`;
const resources = `资源：
SG：
# 个人用，比如数据集等
${path}
# 模型等公共资源
hdfs://cluster/shared_data/public_models
VA：
# 个人用，比如数据集等
hdfs://cluster/va/dataset
# 模型等公共资源
hdfs://cluster/va/${"long_path_".repeat(20)}`;

runTodoFixture(async ({ page, click, until, shows, window }) => {
  await click(".todo-row", "Review fixture");
  await click(".todo-detail-nav .tab", "记忆");
  await page((entries) => entries.forEach((content, i) => {
    const at = `2026-12-04T10:00:0${3-i}Z`;
    window.todoDetailFixture.pushEvent({ type: "memoryUpserted", memory: {
      id: "memo-" + i, scope: "global", scopeId: "global", content, createdAt: at, updatedAt: at,
    } });
  }), [machines, resources]);
  await until(() => document.querySelectorAll(".memory-compact-row").length === 2);
  const preview = await page(() => document.querySelector("#todo-memory-memo-1 .memory-compact-preview").textContent);
  await click(".memory-inherited-controls button", "展开全部");
  await until(() => document.querySelectorAll(".memory-inherited-section .memory-markdown").length === 2);
  const measure = () => page(() => [...document.querySelectorAll(".memory-inherited-section .memory-card")].map(el => ({
    height: el.offsetHeight, width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth,
    heading: getComputedStyle(el.querySelector("h1,h2")).fontSize,
  })));
  const cards = await measure();
  console.log("Expanded cards", cards);
  assert.ok(parseFloat(cards[1].heading) < parseFloat(cards[0].heading));
  assert.ok(cards.every(card => card.overflow <= 1));
  assert.ok(preview.includes("shared_data"));
  await shows(".memory-markdown a", "https://example.org/workbench");
  await click('#todo-memory-memo-0 button[aria-label="复制命令"]');
  await until(value => window.todoDetailFixture.clipboard === value, command);
  await click('#todo-memory-memo-1 button[aria-label="复制路径"]');
  await until(value => window.todoDetailFixture.clipboard === value, path);
  await click("#todo-memory-memo-1 .memory-card-actions button", "复制");
  await until(value => window.todoDetailFixture.clipboard === value, resources);
  assert.deepEqual(await page(() => [
    document.querySelectorAll(".memory-resource").length,
    document.querySelectorAll(".memory-markdown h1").length,
    document.querySelectorAll(".memory-markdown li").length,
  ]), [6, 4, 3]);
  window.setContentSize(410, 780);
  await until(() => window.innerWidth === 410);
  for (const card of await measure()) assert.ok(card.overflow <= 1 && card.width <= 410);
  assert.equal(await page(() => {
    const label = document.querySelector(".memory-resource-label");
    return label.offsetHeight <= parseFloat(getComputedStyle(label).lineHeight) + 1;
  }), true);
  await click(".memory-inherited-controls button", "全部收起");
  await click(".memory-compact-row", "资源");
  await click("#todo-memory-memo-1 .memory-card-actions button", "编辑");
  await click(".memory-edit-form .memory-mode-tab", "源码");
  await until(value => document.querySelector(".memory-source-textarea")?.value === value, resources);
  assert.equal(await page(() => window.todoDetailFixture.calls.some(c => c.method === "memory.update")), false);
  await page(() => window.todoDetailFixture.pushEvent({ type: "memoryUpserted", memory: {
    id: "normal", scope: "todo", scopeId: "review", createdAt: "2026-12-04T08:00:00Z",
    updatedAt: "2026-12-04T08:00:00Z",
    content: "说明含 ssh test@example.org\n\n[ssh test](https://example.org)\n\n```sh\nssh example\n```",
  } }));
  await shows("#todo-memory-normal pre", "ssh example");
  assert.equal(await page(() => document.querySelectorAll("#todo-memory-normal .memory-resource").length), 0);
  console.log("PASS: memory previews, resource copies, narrow layout and verbatim editing");
});
