const assert = require("node:assert/strict");
const runTodoFixture = require("./todoDetail.electron.cjs");

runTodoFixture(async ({ click, page, until, shows, window }) => {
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

  // Move the renderer's pointer through Chromium, without moving the system mouse.
  const cdp = window.webContents.debugger;
  cdp.attach("1.3");
  const move = async name => {
    const point = await page((selector, name) => {
      const el = document.querySelector(selector).querySelector(`[data-action="${name}"]`);
      const { left, top, width, height } = el.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    }, row, name);
    await cdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  };
  await page(async selector => {
    await new Promise(resolve => requestAnimationFrame(resolve));
    window.dispatchEvent(new Event("blur"));
    const copy = document.querySelector(selector).querySelector('[data-action="copy-id"]');
    const bubble = document.querySelector(".action-tooltip");
    // Time only the in-renderer interval, excluding IPC and the Vite build.
    window.coldHint = new Promise(resolve => {
      copy.addEventListener("pointerover", () => {
        const start = performance.now();
        const observer = new MutationObserver(() => {
          if (!bubble.matches(":popover-open")) return;
          observer.disconnect();
          resolve({ elapsed: performance.now() - start, first: bubble.querySelector("strong").textContent,
            instant: bubble.hasAttribute("data-instant") });
        });
        observer.observe(bubble, { childList: true, subtree: true });
      }, { once: true });
      setTimeout(() => resolve(null), 1000);
    });
  }, row);
  await move("copy-id");
  const cold = await page(() => window.coldHint);
  assert.ok(cold && cold.elapsed >= 210 && cold.elapsed <= 260, JSON.stringify(cold));
  assert.equal(cold.instant, false);
  assert.equal(cold.first, "复制会话 ID");
  await page(() => {
    window.transitions = [];
    document.querySelector(".action-tooltip").addEventListener("beforetoggle", e => window.transitions.push(e.newState));
  });
  await move("archive");
  cdp.detach();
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
    const warm = [label(), bubble.hasAttribute("data-instant"), ...window.transitions];
    const visible = open() && bubble.checkVisibility() && getComputedStyle(bubble).pointerEvents === "none";
    // Simulate platforms that only deliver pointer events to a disabled control's parent.
    out(archive);
    over(copy);
    out(copy);
    const box = archive.getBoundingClientRect();
    archive.parentElement.dispatchEvent(new PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", clientX: box.left + box.width / 2, clientY: box.top + box.height / 2,
    }));
    await frame();
    const probed = label();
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
    const child = document.createElement("span");
    child.dataset.tooltipText = "";
    child.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis";
    child.textContent = "long".repeat(100);
    text.replaceChildren(child);
    over(child);
    const long = label();
    const overlay = document.createElement("div");
    overlay.popover = "manual";
    document.body.append(overlay);
    const toggled = new Promise(resolve => overlay.addEventListener("toggle", resolve, { once: true }));
    overlay.showPopover();
    await toggled;
    return { warm, visible, probed, disabled, dismissed, short, long,
      cleared: !open(), native: copy.hasAttribute("title") || archive.hasAttribute("title") };
  }, row);
  assert.equal(result.native, false);
  assert.equal(result.disabled, true);
  assert.deepEqual(result.warm, ["归档会话", true], "warm switches must not reopen the popover");
  assert.equal(result.visible, true);
  assert.equal(result.probed, "归档会话");
  assert.equal(result.dismissed, true);
  assert.equal(result.short, null);
  assert.equal(result.long, "Full title");
  assert.equal(result.cleared, true);
  console.log(`PASS: navigator cold ${cold.elapsed.toFixed(1)}ms, instant disabled action, overflow and dismissal`);
});
