const assert = require("node:assert/strict");
const runTodoFixture = require("./todoDetail.electron.cjs");

runTodoFixture(async ({ click, page, until, shows }) => {
  await click(".side-item", "全部 Todo");
  await click(".todo-row", "Delegation fixture");
  await click(".todo-detail-nav .tab", "协作关系");
  await click('.collaboration-graph button[data-kind="delegation"][data-edge-target="agent:member-agent"]');
  await click('.collaboration-activity[data-activity-id="session-running"]');
  await click(".todo-detail-nav .tab", "对话");
  await shows(".detail-pane h1", "DSH review");
  await click(".todo-heading-actions .conversation-navigator-trigger");
  const row = '.conversation-navigator:popover-open [data-session-id="session-running"]';
  await until(selector => !!document.querySelector(selector), row);

  const result = await page(async selector => {
    const row = document.querySelector(selector);
    const action = name => row.querySelector(`[data-action="${name}"]`);
    const copy = action("copy-id");
    const archive = action("archive");
    const bubble = document.querySelector(".action-tooltip");
    const open = () => bubble.matches(":popover-open");
    const label = () => open() ? bubble.querySelector("strong").textContent : null;
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const over = el => el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    const out = el => el.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
    await frame();
    // Measure in the renderer so IPC and the Vite build don't affect the deadline.
    window.dispatchEvent(new Event("blur"));
    const cold = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (!open()) return;
        observer.disconnect();
        resolve(performance.now() - start);
      });
      observer.observe(bubble, { childList: true, subtree: true });
      const start = performance.now();
      over(copy);
      setTimeout(() => { observer.disconnect(); resolve(Infinity); }, 500);
    });
    const initial = open();
    const elapsed = await cold;
    const first = label();
    const instant = bubble.hasAttribute("data-instant");
    const events = [];
    bubble.addEventListener("beforetoggle", e => events.push(e.newState));
    out(copy);
    over(archive);
    const warm = [label(), bubble.hasAttribute("data-instant"), ...events];
    const visible = open() && bubble.checkVisibility() && getComputedStyle(bubble).pointerEvents === "none";
    const disabled = archive.disabled && getComputedStyle(archive).pointerEvents !== "none";
    archive.setAttribute("aria-expanded", "true");
    await frame();
    const dismissed = !open();
    const text = document.createElement("span");
    text.style.cssText = "display:block;width:90px;overflow:hidden;white-space:nowrap";
    text.dataset.tooltip = "Full title";
    text.dataset.tooltipOverflow = "";
    text.textContent = "short";
    row.append(text);
    over(text);
    const short = label();
    text.textContent = "long".repeat(100);
    over(text);
    const long = label();
    const overlay = document.createElement("div");
    overlay.popover = "manual";
    document.body.append(overlay);
    const toggled = new Promise(resolve => overlay.addEventListener("toggle", resolve, { once: true }));
    overlay.showPopover();
    await toggled;
    return { initial, elapsed, first, instant, warm, visible, disabled, dismissed, short, long,
      cleared: !open(), native: copy.hasAttribute("title") || archive.hasAttribute("title") };
  }, row);
  assert.ok(result.elapsed >= 210 && result.elapsed <= 260, JSON.stringify(result));
  assert.equal(result.initial, false);
  assert.equal(result.instant, false);
  assert.equal(result.first, "复制会话 ID");
  assert.equal(result.native, false);
  assert.equal(result.disabled, true);
  assert.deepEqual(result.warm, ["归档会话", true], "warm switches must not reopen the popover");
  assert.equal(result.visible, true);
  assert.equal(result.dismissed, true);
  assert.equal(result.short, null);
  assert.equal(result.long, "Full title");
  assert.equal(result.cleared, true);
  console.log(`PASS: navigator cold ${result.elapsed.toFixed(1)}ms, instant disabled action, overflow and dismissal`);
});
