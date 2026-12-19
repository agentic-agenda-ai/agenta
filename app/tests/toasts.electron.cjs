const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-toasts-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

function installFixture() {
  const at = new Date().toISOString();
  const agent = {
    id: "assistant", name: "Fixture agent", title: "", description: "", avatar: "", color: "#6783ca",
    runtime: "fake", model: "fake-smart", effort: "medium", approvalReviewer: "user", systemPrompt: "",
    skills: [], skillIsolation: false, bot: null, createdAt: at, updatedAt: at,
    permissions: { canWrite: false, canNetwork: false, canRunCommands: false, allowedMachines: [] },
  };
  const session = {
    id: "unread-session", title: "Unread fixture chat", todoId: null, agentId: agent.id,
    runtime: "fake", model: "fake-smart", effort: "medium", status: "waiting_input",
    worktreePath: null, branch: null, eventCount: 1, unread: true, createdAt: at, updatedAt: at,
  };
  const snapshot = {
    settings: { onboarded: true, theme: "dark", inputCommands: [] },
    agents: [agent], workspaces: [],
    projects: [{ id: "personal", name: "个人待办", isDefault: true, archived: false }],
    sessions: [session], todos: [], groups: [], memberships: [], inbox: [], routines: [],
    memories: [], runtimes: [], machines: [], sources: [], pendingActions: [],
    appVersion: "test", home: "/fixture",
  };
  window.toastFixture = { emit: null };
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      window.toastFixture.emit = (event) => this.onmessage?.({ data: JSON.stringify(event) });
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method } = JSON.parse(message);
      const reply = (result) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
      if (method === "app.bootstrap") return reply(snapshot);
      return reply([]);
    }
  };
}

function rectOverlap(a, b) {
  const left = Math.max(a.left, b.left);
  const right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top);
  const bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { left, right, top, bottom, width: right - left, height: bottom - top } : null;
}

async function run() {
  app.dock?.hide();
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: resolve(__dirname, ".."), logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null },
  });
  let win;
  try {
    await vite.listen();
    const url = vite.resolvedUrls.local[0];
    const preload = join(profile, "fixture.cjs");
    writeFileSync(preload, `(${installFixture})()`);
    win = new BrowserWindow({
      show: false, width: 1200, height: 780,
      webPreferences: { preload, contextIsolation: false, backgroundThrottling: false },
    });
    win.webContents.session.webRequest.onBeforeRequest(({ url: requestUrl }, respond) => {
      respond({ cancel: /^(https?|wss?):/.test(requestUrl) && !requestUrl.startsWith(url) });
    });
    const errors = [];
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === "error") errors.push(message);
    });
    await win.loadURL(url);

    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const settled = () => page(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const waitFor = (selector) => page((selector) => new Promise((resolve, reject) => {
      if (document.querySelector(selector)) return resolve();
      const observer = new MutationObserver(() => {
        if (!document.querySelector(selector)) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve();
      });
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`Missing ${selector}`));
      }, 5000);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    }), selector);
    const waitToasts = (count) => page((count) => new Promise((resolve, reject) => {
      const deadline = performance.now() + 5000;
      const check = () => {
        const toasts = [...document.querySelectorAll(".toast")];
        const animationsDone = toasts.every((toast) =>
          toast.getAnimations().every((animation) => animation.playState === "finished"));
        if (toasts.length === count && animationsDone) return resolve();
        if (performance.now() > deadline) {
          return reject(new Error(`Expected ${count} settled toasts, found ${toasts.length}`));
        }
        requestAnimationFrame(check);
      };
      check();
    }), count);
    const waitGone = (selector) => page((selector) => new Promise((resolve, reject) => {
      if (!document.querySelector(selector)) return resolve();
      const observer = new MutationObserver(() => {
        if (document.querySelector(selector)) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve();
      });
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`${selector} did not disappear`));
      }, 5000);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    }), selector);
    const emitToast = (level, message) => page((level, message) =>
      window.toastFixture.emit({ type: "toast", level, message }), level, message);
    const center = (selector) => page((selector) => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    }, selector);
    const cdp = win.webContents.debugger;
    cdp.attach("1.3");
    const clickAt = async ({ x, y }) => {
      await cdp.sendCommand("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left", clickCount: 1,
      });
      await cdp.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left", clickCount: 1,
      });
      await settled();
    };

    await waitFor(".environment-bar");
    await waitFor(".work-activity-trigger");
    await settled();

    const levels = [
      ["info", "信息提示"],
      ["success", "操作成功"],
      ["warning", "需要注意"],
      ["error", "会话运行时仍在运行，请先归档会话"],
    ];
    for (const [level, message] of levels) await emitToast(level, message);
    await waitToasts(levels.length);

    const layout = await page(() => {
      const box = (rect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
      const bar = document.querySelector(".environment-bar").getBoundingClientRect();
      const bell = document.querySelector(".work-activity-trigger").getBoundingClientRect();
      const container = document.querySelector(".toasts");
      const toasts = [...document.querySelectorAll(".toast")].map((toast) => {
        const style = getComputedStyle(toast);
        return {
          level: [...toast.classList].find((name) => name !== "toast"),
          message: toast.textContent,
          rect: box(toast.getBoundingClientRect()),
          pointerEvents: style.pointerEvents,
          cursor: style.cursor,
        };
      });
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        bar: box(bar),
        bell: box(bell),
        container: box(container.getBoundingClientRect()),
        containerPointerEvents: getComputedStyle(container).pointerEvents,
        containerZIndex: getComputedStyle(container).zIndex,
        toasts,
      };
    });

    assert.deepEqual(layout.toasts.map((toast) => toast.level), levels.map(([level]) => level),
      "Every toast level shares the global toast stack");
    assert.deepEqual(layout.toasts.map((toast) => toast.message), levels.map(([, message]) => message),
      "All toast messages render in order");
    assert.equal(layout.containerPointerEvents, "none", "The toast container does not capture clicks");
    assert.ok(layout.container.top >= layout.bar.bottom + 6 && layout.container.top <= layout.bar.bottom + 16,
      `Toast stack sits just below the titlebar: barBottom=${layout.bar.bottom} container=${JSON.stringify(layout.container)}`);
    assert.ok(layout.container.top < layout.height / 2, "Toast stack is in the top corner, not the bottom corner");
    for (const [index, toast] of layout.toasts.entries()) {
      assert.ok(Math.abs(layout.width - toast.rect.right - 14) <= 2,
        `${toast.level} toast is right aligned with the titlebar padding: ${JSON.stringify(toast.rect)}`);
      if (index === 0) {
        assert.ok(Math.abs(toast.rect.top - layout.container.top) <= 1,
          `First toast anchors the top of the stack: ${JSON.stringify(toast.rect)}`);
      } else {
        const previous = layout.toasts[index - 1];
        assert.ok(toast.rect.top > previous.rect.bottom,
          `${toast.level} toast stacks below the previous toast: ${JSON.stringify(toast.rect)}`);
        assert.ok(Math.abs(toast.rect.top - previous.rect.bottom - 8) <= 1.5,
          `${toast.level} toast keeps the stack gap: ${JSON.stringify(toast.rect)}`);
      }
      assert.ok(toast.rect.left >= 0 && toast.rect.bottom <= layout.height,
        `${toast.level} toast stays inside the viewport: ${JSON.stringify(toast.rect)}`);
      assert.equal(rectOverlap(toast.rect, layout.bell), null,
        `${toast.level} toast does not cover the bell`);
      assert.equal(toast.pointerEvents, "auto", `${toast.level} toast itself stays clickable`);
      assert.equal(toast.cursor, "pointer", `${toast.level} toast advertises click-to-dismiss`);
    }

    const bellPoint = await center(".work-activity-trigger");
    await clickAt(bellPoint);
    await waitFor('[data-activity-panel="all"]');
    await settled();

    const popupProbe = await page(() => {
      const box = (rect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
      const popup = document.querySelector('[data-activity-panel="all"]');
      const positioner = popup.closest('[data-slot="menu-positioner"]');
      const popupRect = popup.getBoundingClientRect();
      const toastRects = [...document.querySelectorAll(".toast")].map((toast) => toast.getBoundingClientRect());
      let overlap = null;
      for (const rect of toastRects) {
        const left = Math.max(rect.left, popupRect.left);
        const right = Math.min(rect.right, popupRect.right);
        const top = Math.max(rect.top, popupRect.top);
        const bottom = Math.min(rect.bottom, popupRect.bottom);
        if (right > left && bottom > top) {
          overlap = { x: (left + right) / 2, y: (top + bottom) / 2 };
          break;
        }
      }
      const overlapHit = overlap ? document.elementFromPoint(overlap.x, overlap.y) : null;
      const bell = document.querySelector(".work-activity-trigger").getBoundingClientRect();
      const bellHit = document.elementFromPoint(bell.left + bell.width / 2, bell.top + bell.height / 2);
      return {
        popup: box(popupRect),
        popupZIndex: getComputedStyle(positioner).zIndex,
        containerZIndex: getComputedStyle(document.querySelector(".toasts")).zIndex,
        overlap,
        overlapHitsPopup: Boolean(overlapHit?.closest('[data-activity-panel="all"]')),
        overlapHitsToast: Boolean(overlapHit?.closest(".toast")),
        bellHitsBell: Boolean(bellHit?.closest(".work-activity-trigger")),
        bellHitsToast: Boolean(bellHit?.closest(".toast")),
      };
    });
    assert.ok(Number(popupProbe.popupZIndex) > Number(popupProbe.containerZIndex),
      `Notification popup stays above toasts: popup=${popupProbe.popupZIndex} toasts=${popupProbe.containerZIndex}`);
    assert.ok(popupProbe.popup.left >= 0 && popupProbe.popup.right <= layout.width,
      `Notification popup stays inside the viewport: ${JSON.stringify(popupProbe.popup)}`);
    assert.equal(popupProbe.bellHitsToast, false, "Bell hit target is never covered by a toast");
    assert.equal(popupProbe.bellHitsBell, true, "Bell remains directly clickable while toasts are visible");
    assert.ok(popupProbe.overlap, "Notification popup overlaps the toast stack in this layout");
    assert.equal(popupProbe.overlapHitsToast, false, "Toast never receives clicks over the notification popup");
    assert.equal(popupProbe.overlapHitsPopup, true, "Notification popup wins hit testing where it overlaps a toast");
    await clickAt(bellPoint);
    await waitGone('[data-activity-panel="all"]');

    const gapProbe = await page(() => {
      const toasts = [...document.querySelectorAll(".toast")].map((toast) => toast.getBoundingClientRect());
      if (toasts.length < 2) return { missing: true };
      const first = toasts[0];
      const second = toasts[1];
      const x = (first.left + first.right) / 2;
      const y = (first.bottom + second.top) / 2;
      const button = document.createElement("button");
      button.id = "toast-underlay-probe";
      button.textContent = "underlay";
      Object.assign(button.style, {
        position: "fixed", left: `${x - 40}px`, top: `${y - 10}px`,
        width: "80px", height: "20px", zIndex: "1",
      });
      window.toastProbeClicks = 0;
      button.addEventListener("click", () => { window.toastProbeClicks += 1; });
      document.body.appendChild(button);
      const hit = document.elementFromPoint(x, y);
      return {
        x, y, gap: second.top - first.bottom,
        hitId: hit?.id ?? null,
        hitInToasts: Boolean(hit?.closest(".toasts")),
        count: toasts.length,
      };
    });
    assert.equal(gapProbe.missing, undefined, "Multiple toasts are available for the gap probe");
    assert.ok(gapProbe.gap >= 6, `Toast gap is preserved: ${gapProbe.gap}`);
    assert.equal(gapProbe.hitInToasts, false, "The empty gap between toasts does not intercept clicks");
    assert.equal(gapProbe.hitId, "toast-underlay-probe", "Clicks in the toast gap reach the underlying control");
    await clickAt({ x: gapProbe.x, y: gapProbe.y });
    assert.equal(await page(() => window.toastProbeClicks), 1, "The underlying control receives the gap click");
    assert.equal(await page(() => document.querySelectorAll(".toast").length), gapProbe.count,
      "Clicking the gap does not dismiss toasts");
    await page(() => document.querySelector("#toast-underlay-probe")?.remove());

    const errorPoint = await page(() => {
      const toast = [...document.querySelectorAll(".toast")].find((entry) => entry.classList.contains("error"));
      const { x, y, width, height } = toast.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    });
    await clickAt(errorPoint);
    await waitToasts(levels.length - 1);
    assert.equal(await page(() => [...document.querySelectorAll(".toast")]
      .some((toast) => toast.classList.contains("error"))), false, "Clicking a toast dismisses only that toast");
    assert.equal(await page(() => document.querySelectorAll(".toast").length), levels.length - 1,
      "Other toasts stay visible after dismissing one");

    await page(() => {
      for (const toast of [...document.querySelectorAll(".toast")]) toast.click();
    });
    await waitToasts(0);

    win.setContentSize(460, 560);
    await delay(80);
    await settled();
    const longMessage = "会话运行时仍在运行，请先归档会话。" + "长文本提示".repeat(200) + "A".repeat(200);
    await emitToast("error", longMessage);
    await waitToasts(1);

    const narrow = await page(() => {
      const box = (rect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
      const bar = document.querySelector(".environment-bar").getBoundingClientRect();
      const bell = document.querySelector(".work-activity-trigger").getBoundingClientRect();
      const container = document.querySelector(".toasts");
      const toast = document.querySelector(".toast");
      const toastRect = toast.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      container.scrollTop = 0;
      const visible = {
        left: Math.max(containerRect.left, toastRect.left),
        right: Math.min(containerRect.right, toastRect.right),
        top: Math.max(containerRect.top, toastRect.top),
        bottom: Math.min(containerRect.bottom, toastRect.bottom),
      };
      const visiblePoint = {
        x: (visible.left + visible.right) / 2,
        y: (visible.top + visible.bottom) / 2,
      };
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        bar: box(bar),
        bell: box(bell),
        container: {
          ...box(containerRect),
          clientHeight: container.clientHeight,
          scrollHeight: container.scrollHeight,
          scrollTop: container.scrollTop,
        },
        toast: {
          ...box(toastRect),
          scrollWidth: toast.scrollWidth,
          clientWidth: toast.clientWidth,
          overflowWrap: getComputedStyle(toast).overflowWrap,
          textLength: toast.textContent.length,
        },
        visiblePoint,
      };
    });
    assert.equal(narrow.width, 460, "Window resized to a narrow viewport");
    assert.ok(narrow.container.left >= 0 && narrow.container.right <= narrow.width - 8,
      `Long toast container fits narrow window width: ${JSON.stringify(narrow.container)}`);
    assert.ok(narrow.container.top >= narrow.bar.bottom,
      `Long toast starts below the titlebar: barBottom=${narrow.bar.bottom} top=${narrow.container.top}`);
    assert.ok(narrow.container.bottom <= narrow.height - 8,
      `Long toast container stays inside viewport height: ${JSON.stringify(narrow.container)}`);
    assert.ok(narrow.toast.left >= 0 && narrow.toast.right <= narrow.width - 8,
      `Long toast text block fits narrow window width: ${JSON.stringify(narrow.toast)}`);
    assert.equal(narrow.toast.overflowWrap, "anywhere", "Long unbroken text wraps inside the toast");
    assert.ok(narrow.toast.scrollWidth <= narrow.toast.clientWidth + 1,
      `Long toast has no horizontal overflow: ${narrow.toast.scrollWidth} vs ${narrow.toast.clientWidth}`);
    assert.ok(narrow.container.scrollHeight > narrow.container.clientHeight,
      `Long toast overflows the capped container height: ${JSON.stringify(narrow.container)}`);
    assert.equal(rectOverlap(narrow.container, narrow.bell), null,
      "Long toast does not cover the bell in a narrow window");
    assert.equal(await page(() => {
      const bell = document.querySelector(".work-activity-trigger").getBoundingClientRect();
      const hit = document.elementFromPoint(bell.left + bell.width / 2, bell.top + bell.height / 2);
      return Boolean(hit?.closest(".work-activity-trigger"));
    }), true, "Bell remains clickable in a narrow window");
    await cdp.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseWheel", x: narrow.visiblePoint.x, y: narrow.visiblePoint.y, deltaX: 0, deltaY: 300,
    });
    await delay(80);
    const scrolledTop = await page(() => document.querySelector(".toasts").scrollTop);
    assert.ok(scrolledTop > 0, `Long toast scrolls with the wheel over its visible text: ${scrolledTop}`);
    const dismissPoint = await page(() => {
      const container = document.querySelector(".toasts").getBoundingClientRect();
      const toast = document.querySelector(".toast").getBoundingClientRect();
      const left = Math.max(container.left, toast.left);
      const right = Math.min(container.right, toast.right);
      const top = Math.max(container.top, toast.top);
      const bottom = Math.min(container.bottom, toast.bottom);
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    });
    await clickAt(dismissPoint);
    await waitToasts(0);

    assert.deepEqual(errors, []);
    console.log("PASS: Global toasts sit below the top-right titlebar, keep the bell and notification popup interactive, never steal gap clicks, wrap in narrow windows, and dismiss on click");
  } finally {
    win?.destroy();
    await vite.close();
  }
}

function finish(code) {
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
}

app.whenReady().then(run).then(
  () => finish(0),
  (error) => { console.error(error); finish(1); },
);
