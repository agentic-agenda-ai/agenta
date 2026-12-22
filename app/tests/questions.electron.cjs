const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-questions-test-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const todo = {
    id: "todo", title: "Question fixture", status: "needs_me", needsMeReason: "等待回答：mcp",
    description: "Check the question flow", doneWhen: "An answer arrives", temporaryWorkspace: true,
    priority: "medium", quadrant: "not_urgent_important", progress: 0, tags: [], workspaceIds: [],
    plan: [], pullRequests: [], prerequisiteIds: [], createdAt: at, updatedAt: at,
  };
  const session = {
    id: "session", todoId: todo.id, agentId: "agent", title: "Question transcript", runtime: "fake",
    model: "fake-smart", effort: "medium", status: "waiting_input", turnId: null,
    createdAt: at, updatedAt: at, unread: false, eventCount: 0, defaultApprovalReviewer: "user",
  };
  const action = {
    id: "mcp", todoId: todo.id, sessionId: session.id, status: "pending", title: "Agent 提问", createdAt: at,
    action: { kind: "askUser" }, autoAuthorized: false,
    detail: "## Choose a **scope**\n\n1. Inspect `logs/trace.txt` and run `--verify-only` before replying.\n2. See [the guide](https://example.com/guide).\n\n~~~text\nVerification result\n~~~",
  };
  const snapshot = {
    settings: { onboarded: true, theme: "dark", defaultAgentId: session.agentId },
    agents: [{ id: session.agentId, name: "Fixture Agent", runtime: session.runtime, model: session.model }],
    todos: [todo], sessions: [session], pendingActions: [action], groups: [], memberships: [], workspaces: [],
    inbox: [], routines: [], memories: [],
    runtimes: [{
      kind: "fake", name: "Fake", available: true, adapterReady: true, loggedIn: true,
      capabilities: { midTurnSteer: true, nativeBlockingQuestion: true, nativeAsyncQuestion: true, supportsElicitation: true },
      models: [],
    }],
    machines: [], sources: [],
  };
  const events = [];
  function addEvent(kind, data, extra) {
    const seq = extra?.seq ?? (events.at(-1)?.seq ?? 0) + 1;
    const event = { kind, data, id: `event-${seq}`, sessionId: session.id, seq, createdAt: at, ...extra };
    events.push(event);
    session.eventCount = seq;
    return event;
  }
  addEvent("turn_started", { turn: { id: "first" } });
  addEvent("turn_completed", { turn: { id: "first" } }, { status: "completed" });

  const fixture = window.questionFixture = { calls: [] };
  fixture.setLanguage = (language) => {
    const key = "agenta.interface-preferences";
    localStorage.setItem(key, JSON.stringify({ language }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  };
  window.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;

    constructor() {
      fixture.event = (kind, data, extra) => this.emit({ type: "sessionEvent", event: addEvent(kind, data, extra) });
      fixture.waitForReply = (milliseconds) => {
        action.questionWaitUntil = new Date(Date.now() + milliseconds).toISOString();
        this.emit({ type: "pendingActionUpserted", action });
      };
      fixture.startTurn = (turnId = "next") => {
        Object.assign(session, { status: "running", turnId, updatedAt: new Date().toISOString() });
        this.emit({ type: "sessionUpserted", session });
        fixture.event("turn_started", { turn: { id: session.turnId } });
      };
      fixture.syncPendingAsync = (ids) => {
        if (ids.length) session.pendingAsyncQuestionIds = [...ids];
        else delete session.pendingAsyncQuestionIds;
        this.emit({ type: "sessionUpserted", session: { ...session } });
      };
      fixture.setApproval = (pendingApproval) => {
        Object.assign(session, { pendingApproval, status: pendingApproval ? "waiting_approval" : "running" });
        this.emit({ type: "sessionUpserted", session });
      };
      fixture.restart = () => {
        Object.assign(session, { status: "interrupted", turnId: null, updatedAt: new Date().toISOString() });
        this.emit({ type: "sessionUpserted", session: { ...session } });
        fixture.event("notice", { interruption: "daemonRestart" });
      };
      fixture.endTurn = () => {
        const turnId = session.turnId ?? "next";
        Object.assign(session, { status: "waiting_input", turnId: null, updatedAt: new Date().toISOString() });
        this.emit({ type: "sessionUpserted", session });
        fixture.event("turn_completed", { turn: { id: turnId } }, { status: "completed" });
      };
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }

    emit(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const reply = (result) => this.emit({ jsonrpc: "2.0", id, result });
      const fail = (message) => this.emit({ jsonrpc: "2.0", id, error: { message } });
      fixture.calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "approval.listForTodo": return reply([action]);
        case "session.events": return reply({ session, events: events.filter(({ seq }) => seq > (params.afterSeq ?? 0)) });
        case "session.queue": return reply({ messages: [], paused: false, sendingId: null, error: null });
        case "session.markRead": return reply(session);
        case "session.artifacts": return reply([]);
        case "background.inspect": return reply({ paused: false, runs: [] });
        case "approval.resolve":
          fixture.respond = (ok) => {
            if (!ok) return fail("Fixture answer unavailable");
            Object.assign(action, { status: "approved", result: params.feedback, resolvedAt: new Date().toISOString() });
            Object.assign(todo, { status: "in_progress", needsMeReason: null, updatedAt: action.resolvedAt });
            this.emit({ type: "todoUpserted", todo });
            this.emit({ type: "pendingActionUpserted", action });
            fixture.event("user_message", { questionAnswer: { actionId: action.id, question: action.detail, answer: params.feedback } });
            reply(action);
          };
          return;
        case "session.approve": return reply(true);
        case "session.answerQuestion":
          fixture.respond = (ok) => ok ? reply(true) : fail("Fixture runtime unavailable");
          return;
        case "session.dismissQuestion":
          fixture.respondDismiss = (ok) => ok ? reply(true) : fail("Fixture dismiss unavailable");
          return;
        default: return fail(`Unexpected fixture RPC: ${method}`);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  const root = resolve(__dirname, "..");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir }, logLevel: "error" });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const win = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    async function until(fn, ...args) {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await page(fn, ...args)) return;
        await delay(20);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n` +
        [await page(() => document.body.innerText), ...errors].join("\n"));
    }
    const shows = (selector, text) => until((selector, text) =>
      [...document.querySelectorAll(selector)].some((node) => node.getClientRects().length && node.innerText.includes(text)),
    selector, text);
    const countUserReplies = text => page(text => [...document.querySelectorAll(".event.user :is(.qa-answer-body, .user-message)")]
      .filter(node => node.innerText.trim() === text).length, text);
    async function answerByMessage(requestId, question, answer, deliveryUsed) {
      const card = `.transcript-question-card[data-question-id="${requestId}"]`;
      await page((actionId, question, answer) => window.questionFixture.event("user_message", {
        questionAnswer: { actionId, question, answer },
      }, { text: answer }), requestId, question, answer);
      await shows(card, "已回答");
      await shows(card + " .transcript-question-prompt", question);
      await shows(".event.user .qa-answer-body", answer);
      const placement = () => page((selector, answer) => {
        const card = document.querySelector(selector);
        const bubbles = [...document.querySelectorAll(".event.user .qa-answer-body")]
          .filter(node => node.innerText.trim() === answer && node.getBoundingClientRect().height > 0);
        return {
          inline: card.querySelectorAll(".transcript-question-answer").length,
          bubbles: bubbles.length,
          follows: !!(bubbles.length && (card.compareDocumentPosition(bubbles[0]) & Node.DOCUMENT_POSITION_FOLLOWING)),
        };
      }, card, answer);
      const before = await placement();
      await page((requestId, deliveryUsed, answer) => window.questionFixture.event("question_resolved", {
        requestId, outcome: "answered", deliveryUsed, answer,
        interaction: { id: requestId, durability: "durable", state: "resolved", outcome: "answered" },
      }), requestId, deliveryUsed, answer);
      await page(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
      const after = await placement();
      console.log(deliveryUsed, { before, after });
      const expected = { inline: 0, bubbles: 1, follows: true };
      assert.deepEqual(before, expected);
      assert.deepEqual(after, expected);
    }
    const click = (selector, text) => until((selector, text) => {
      const node = [...document.querySelectorAll(selector)].find((entry) =>
        entry.getClientRects().length && !entry.matches(":disabled") && (text == null || entry.innerText.includes(text)));
      if (!node) return false;
      node.click();
      return true;
    }, selector, text);
    const fill = (selector, value) => page((selector, value) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, selector, value);
    const enter = (selector, options) => page((selector, options) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", bubbles: true, cancelable: true, ...options,
      }));
    }, selector, options);
    const calls = (method) => page((method) => window.questionFixture.calls
      .filter((call) => call.method === method).map((call) => call.params), method);
    const fillComposer = async (text) => {
      await page(async (text) => {
        const input = document.querySelector('.todo-composer [data-composer-input="true"]');
        input.focus();
        const range = document.createRange();
        range.selectNodeContents(input);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (input.getAttribute("data-markdown-value")) {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
          if (input.getAttribute("data-markdown-value")) document.execCommand("delete", false);
        }
        if (text) document.execCommand("insertText", false, text);
      }, text);
      await until((text) => document.querySelector('.todo-composer [data-composer-input="true"]')
        ?.getAttribute("data-markdown-value") === text, text);
    };
    const inspectQuestionLayout = () => page(() => {
      const visible = (node) => Boolean(node && node.getClientRects().length);
      const rect = (node) => {
        const box = node?.getBoundingClientRect();
        return box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height } : null;
      };
      const forms = [...document.querySelectorAll("form.conversation-interaction")].filter(visible);
      const switchers = [...document.querySelectorAll(".conversation-interaction-switcher")].filter(visible);
      const buttons = forms.flatMap((form) => [...form.querySelectorAll(".conversation-interaction-actions button")].filter(visible))
        .map((button) => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {
            label: button.innerText.trim(), disabled: button.disabled,
            ...rect(button), hit: Boolean(hit && (hit === button || button.contains(hit))),
          };
        });
      return {
        width: innerWidth,
        height: innerHeight,
        forms: forms.map((form) => ({
          id: form.getAttribute("data-question-id"), ...rect(form),
          overflow: form.scrollWidth - form.clientWidth,
        })),
        switchers: switchers.map((node) => ({ ...rect(node), overflow: node.scrollWidth - node.clientWidth })),
        buttons,
      };
    });
    const assertNarrowLayout = async (expectedForms) => {
      const layout = await inspectQuestionLayout();
      assert.equal(layout.forms.length, expectedForms, JSON.stringify(layout));
      for (const form of layout.forms) {
        assert.ok(form.left >= 0 && form.right <= layout.width + 1 && form.top >= 0 && form.bottom <= layout.height + 1,
          `Question form escaped the narrow viewport: ${JSON.stringify(form)}`);
        assert.ok(form.overflow <= 1, `Question form overflowed horizontally: ${JSON.stringify(form)}`);
      }
      for (const switcher of layout.switchers) {
        assert.ok(switcher.left >= 0 && switcher.right <= layout.width + 1 && switcher.overflow <= 1,
          `Question switcher overflowed the narrow viewport: ${JSON.stringify(switcher)}`);
      }
      assert.ok(layout.buttons.length >= expectedForms, JSON.stringify(layout));
      for (const button of layout.buttons) {
        assert.ok(button.width > 0 && button.height > 0 && button.left >= 0 && button.right <= layout.width + 1 &&
          button.top >= 0 && button.bottom <= layout.height + 1 && (button.disabled || button.hit),
        `Question action was not reachable in the narrow layout: ${JSON.stringify(button)}`);
      }
      return layout;
    };

    const overview = "#todo-action-mcp";
    const mcp = ".pending-question-banner";
    const mcpInput = `${mcp} textarea`;
    const native = "form.conversation-interaction";
    const nativeInput = `${native} .conversation-interaction-custom`;

    // Answering the MCP question removes this row from Needs Me. Keep it
    // visible for the subsequent checks of the pending question count.
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Question fixture");
    await shows(`${overview} h2 strong`, "scope");
    await shows(`${overview} li code`, "logs/trace.txt");
    const inlineCode = await page((selector) => [...document.querySelectorAll(selector)]
      .map((code) => [code.textContent, getComputedStyle(code).display]), `${overview} ol li code`);
    assert.deepEqual(inlineCode, [["logs/trace.txt", "inline"], ["--verify-only", "inline"]],
      "Inline code stays in the text flow of a Markdown question inside an approval card");
    assert.equal(await page((selector) => getComputedStyle(document.querySelector(selector)).display,
      `${overview} pre code`), "block", "Fenced code still renders as a block");
    assert.equal(await page((selector) => document.querySelector(selector).href, `${overview} .question-markdown a`),
      "https://example.com/guide");
    await until((selector) => {
      const form = document.querySelector(`${selector} form`);
      const field = form.querySelector("textarea");
      return !field.readOnly && form.querySelector("label").control === field &&
        document.getElementById(form.getAttribute("aria-describedby"))?.querySelector("strong")?.textContent === "scope";
    }, overview);
    assert.equal(await page((selector) => document.querySelector(selector).disabled, `${overview} button[type=submit]`), true);
    await fill(`${overview} textarea`, "  Use the trace log.  ");
    await click(`${overview} button`, "去会话中回答");
    await shows(`${mcp} h2 strong`, "scope");
    await shows(`${mcp} [role=status]`, "可稍后回答，答复将送回原会话");
    await page(() => window.questionFixture.waitForReply(900));
    await shows(mcp + " [role=status]", "Agent 正在当前回合等待答复");
    await shows(mcp + " [role=status]", "可稍后回答，答复将送回原会话");
    await until((selector) => document.querySelector(selector).value === "  Use the trace log.  ", mcpInput);
    await enter(mcpInput, { metaKey: true, isComposing: true });
    assert.equal((await calls("approval.resolve")).length, 0);
    await enter(mcpInput, { metaKey: true });
    await shows(`${mcp} [role=status]`, "正在提交答复…");
    await page(() => window.questionFixture.setLanguage("en"));
    await shows(`${mcp} [role=status]`, "Submitting answer…");
    await page(() => window.questionFixture.setLanguage("zh-CN"));
    assert.equal(await page((selector) => document.querySelector(selector).disabled, `${mcp} button[type=submit]`), true);
    await enter(mcpInput, { metaKey: true });
    const mcpAnswer = { id: "mcp", decision: "answer", feedback: "Use the trace log." };
    assert.deepEqual(await calls("approval.resolve"), [mcpAnswer]);
    await page(() => window.questionFixture.respond(false));
    await shows(`${mcp} [role=alert]`, "Fixture answer unavailable");
    await until((selector) => document.querySelector(selector).value === "  Use the trace log.  ", mcpInput);
    await click(`${mcp} button[type=submit]`, "重试提交");
    assert.deepEqual(await calls("approval.resolve"), [mcpAnswer, mcpAnswer]);
    await page(() => window.questionFixture.respond(true));
    await until((selector) => !document.querySelector(selector), mcp);
    await shows(".qa-answer-card .qa-answer-body", "Use the trace log.");
    await page(() => {
      const answer = document.querySelector(".qa-answer-body p");
      const selection = window.getSelection();
      selection.setBaseAndExtent(answer.firstChild, 4, answer.firstChild, 13);
      answer.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    });
    await shows(".message-selection-toolbar", "引用");
    await click(".message-selection-toolbar button", "引用");
    await until(() => document.querySelector(".conversation-context-source")?.dataset.tooltip === "the trace");
    await click(".conversation-context-remove");
    await click(".qa-question-fold summary", "回答了提问");
    await shows(".qa-question-full h2 strong", "scope");

    await click(".todo-detail-nav .tab", "概览");
    await click("details.approval-history summary", "已处理的请求");
    await shows(`${overview} .approval-resolved`, "已回答");
    await shows(`${overview} li code`, "logs/trace.txt");
    await shows(`${overview} .todo-action-result`, "Use the trace log.");

    await click(".todo-detail-nav .tab", "对话");
    await page(() => {
      const fixture = window.questionFixture;
      fixture.startTurn();
      fixture.event("question_requested", {
        requestId: "nonblocking", turnId: "next", blocking: false,
        questions: [{ id: "q", question: "See **background detail**.", allowCustom: true }],
      });
    });
    await shows(`${native} [role=status]`, "你可以在回合运行时回答");
    await until(() => {
      const stop = document.querySelector(".composer-send-actions .composer-stop");
      return Boolean(stop && stop.getClientRects().length && !stop.disabled);
    });
    assert.equal(await page(() => Boolean(document.querySelector(".todo-conversation-status"))), false,
      "Running Todo conversation keeps the routine status quiet");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-right"))), false,
      "Running Todo conversation renders no empty status placeholder");
    await page(() => window.questionFixture.setLanguage("en"));
    await shows(`${native} [role=status]`, "You can answer while the turn is running.");
    await page(() => window.questionFixture.setLanguage("zh-CN"));
    await page(() => {
      const fixture = window.questionFixture;
      fixture.event("question_resolved", { requestId: "nonblocking", outcome: "cancelled" });
      fixture.event("question_requested", {
        requestId: "native", turnId: "next", blocking: true,
        questions: [{ id: "choice", question: "**Which source?**\n\n1. Check `trace.log`.", options: [
          { label: "Trace", description: "Use *primary* data. [Reference](https://example.com/reference)" },
          { label: "Summary", description: "Use the summary." },
        ] }, { id: "token", header: "Custom input", question: "Enter a **test value**.", allowCustom: true, secret: true }],
      });
    });
    await shows(`${native} [role=status]`, "等待你的回答");
    await shows(".todo-conversation-status", "等待你的回答");
    assert.equal(await page(() => Boolean(document.querySelector(".transcript-working"))), false,
      "Blocking questions pause the running progress indicator");
    await shows(`${native} strong`, "Which source?");
    await shows(`${native} ol code`, "trace.log");
    await shows(`${native} .conversation-option-description em`, "primary");
    const choice = `${native} fieldset:first-child input[type=radio]`;
    assert.equal(await page((selector) => {
      const fieldset = document.querySelector(`${selector} fieldset`);
      return document.getElementById(fieldset.getAttribute("aria-labelledby")).querySelector("strong").textContent;
    }, native), "Which source?");
    assert.equal(await page((selector) => {
      const radio = document.querySelector(selector);
      const link = document.getElementById(radio.getAttribute("aria-describedby")).querySelector("a");
      link.click();
      return radio.checked || Boolean(link.closest("label"));
    }, choice), false);
    await click(`${native} label`, "Trace");
    assert.equal(await page((selector) => document.querySelector(selector).disabled, `${native} button[type=submit]`), true);
    await fill(nativeInput, "fixture-value");
    await enter(nativeInput, { isComposing: true });
    assert.equal((await calls("session.answerQuestion")).length, 0);
    await enter(nativeInput, {});
    await shows(`${native} [role=status]`, "正在提交答复…");
    assert.equal(await page((selector) => document.querySelector(selector).disabled, choice), true);
    await page(() => window.questionFixture.respond(false));
    await shows(`${native} [role=alert]`, "无法提交回答");
    assert.deepEqual(await page((radio, input) => [document.querySelector(radio).checked, document.querySelector(input).value],
      choice, nativeInput), [true, "fixture-value"]);
    await click(`${native} button[type=submit]`, "重试提交");
    const nativeAnswer = { sessionId: "session", requestId: "native", answers: { choice: ["Trace"], token: ["fixture-value"] } };
    assert.deepEqual(await calls("session.answerQuestion"), [nativeAnswer, nativeAnswer]);
    await page(() => window.questionFixture.respond(true));
    await shows(`${native} [role=status]`, "答案已提交");
    await page(() => window.questionFixture.event("question_resolved", { requestId: "native", outcome: "answered" }));
    await until((selector) => !document.querySelector(selector), native);

    // Multi-pending async questions keep the composer alive, switch in place,
    // and converge both the banner and the transcript cards.
    await page(() => {
      const fixture = window.questionFixture;
      fixture.event("question_requested", {
        requestId: "async-1", itemId: "async-1", turnId: "next", blocking: false,
        delivery: "steer_or_message", allowDismiss: true,
        interaction: { id: "async-1", durability: "durable", state: "opened" },
        questions: [{
          id: "q", header: "First async", question: "Choose the **first** path.",
          options: [
            { label: "Trace", description: "Inspect *primary* logs." },
            { label: "Summary", description: "Use the short summary." },
          ],
          allowCustom: true,
        }],
      });
      fixture.event("question_requested", {
        requestId: "async-2", itemId: "async-2", turnId: "next", blocking: false,
        delivery: "steer_or_message", allowDismiss: true,
        interaction: { id: "async-2", durability: "durable", state: "opened" },
        questions: [{
          id: "q", header: "Second async", question: "Choose the second path.",
          options: [{ label: "Alpha" }, { label: "Beta" }],
          allowCustom: true,
        }],
      });
    });
    await page(() => window.questionFixture.syncPendingAsync(["async-1", "async-2"]));
    await shows('[data-todo-id="todo"] .todo-item-team', "2 个待答");
    assert.equal(await page(() => document.querySelector('[data-todo-id="todo"] .todo-item-team')?.getAttribute("data-tooltip")),
      "有 2 个待答复问题");
    await shows(".conversation-interaction-kind", "异步提问 · Agent 仍在执行");
    await shows(".conversation-interaction-progress", "待答复 1 / 2");
    await shows(`${native}[data-question-id="async-1"] strong`, "first");
    await shows(`${native}[data-question-id="async-1"] [role=status]`, "你可以在回合运行时回答");
    await shows(`${native}[data-question-id="async-1"] button[type=submit]`, "发送给当前回合");
    await shows(`${native}[data-question-id="async-1"] .conversation-option-description em`, "primary");
    await shows('.transcript-question-card[data-question-id="async-1"]', "待回复");
    await shows('.transcript-question-card[data-question-id="async-2"]', "待回复");
    await until(() => {
      const working = document.querySelector(".transcript-working");
      const editor = document.querySelector(".todo-composer .ProseMirror");
      const stop = document.querySelector(".composer-send-actions .composer-stop");
      return Boolean(working && editor?.getAttribute("contenteditable") === "true" && stop && !stop.disabled);
    });

    await click('.transcript-question-card[data-question-id="async-2"]');
    await shows(".conversation-interaction-progress", "待答复 2 / 2");
    await shows(`${native}[data-question-id="async-2"] .question-markdown`, "Choose the second path.");
    await until(() => document.activeElement?.matches('form.conversation-interaction[data-question-id="async-2"]'));
    await click(`${native}[data-question-id="async-2"] label`, "Alpha");
    await click('button[aria-label="上一条待答问题"]');
    await shows(".conversation-interaction-progress", "待答复 1 / 2");
    await click(`${native}[data-question-id="async-1"] label`, "使用自定义答案");
    await fill(`${native}[data-question-id="async-1"] .conversation-interaction-custom`, "first-answer");
    await click('button[aria-label="下一条待答问题"]');
    await shows(".conversation-interaction-progress", "待答复 2 / 2");
    assert.equal(await page((selector) => {
      const label = [...document.querySelectorAll(`${selector} label`)].find((entry) => entry.querySelector("input:checked"));
      return label?.innerText.trim();
    }, `${native}[data-question-id="async-2"]`), "Alpha",
    "Switching questions preserves the other question's selected option");
    await click('button[aria-label="上一条待答问题"]');
    await shows(".conversation-interaction-progress", "待答复 1 / 2");
    await until((selector) => document.querySelector(selector).value === "first-answer",
      `${native}[data-question-id="async-1"] .conversation-interaction-custom`);

    win.setContentSize(410, 770);
    await delay(100);
    if (!(await page(() => Boolean(document.querySelector("form.conversation-interaction")?.getClientRects().length)))) {
      await click(".todo-row", "Question fixture");
      await shows(native, "Choose the first path.");
    }
    const narrowMulti = await assertNarrowLayout(1);
    assert.equal(narrowMulti.switchers.length, 1);
    win.setContentSize(1200, 780);
    await delay(100);
    await shows(native, "Choose the first path.");

    const asyncAnswers = (await calls("session.answerQuestion")).length;
    await click(`${native}[data-question-id="async-1"] button[type=submit]`, "发送给当前回合");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.answerQuestion").length > previous, asyncAnswers);
    assert.deepEqual((await calls("session.answerQuestion")).at(-1), {
      sessionId: "session", requestId: "async-1", answers: { q: ["first-answer"] },
    });
    await page(() => window.questionFixture.respond(true));
    await answerByMessage("async-1", "Choose the first path.", "first-answer", "steer");
    await shows(`${native}[data-question-id="async-2"] .question-markdown`, "Choose the second path.");
    await until(() => !document.querySelector(".conversation-interaction-progress"));
    await shows('.transcript-question-card[data-question-id="async-1"]', "已回答");
    await page(() => window.questionFixture.syncPendingAsync(["async-2"]));
    await shows('[data-todo-id="todo"] .todo-item-team', "1 个待答");
    await page(() => window.questionFixture.event("question_requested", {
      requestId: "async-1", itemId: "async-1", turnId: "next", blocking: false,
      delivery: "steer_or_message", allowDismiss: true,
      interaction: { id: "async-1", durability: "durable", state: "opened" },
      questions: [{ id: "q", header: "Replay", question: "Must not reopen.", allowCustom: true }],
    }));
    await delay(80);
    assert.equal(await page(() => Boolean(document.querySelector('form.conversation-interaction[data-question-id="async-1"]'))), false,
      "A resolved durable question replay must not reopen its form");
    assert.equal(await page(() => document.querySelectorAll('.transcript-question-card[data-question-id="async-1"]').length), 1,
      "A resolved durable question replay must not add a second timeline card");
    await shows('.transcript-question-card[data-question-id="async-1"]', "已回答");

    const dismissals = (await calls("session.dismissQuestion")).length;
    await click(`${native}[data-question-id="async-2"] button`, "忽略");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.dismissQuestion").length > previous, dismissals);
    assert.deepEqual((await calls("session.dismissQuestion")).at(-1), {
      sessionId: "session", requestId: "async-2",
    });
    await shows(`${native}[data-question-id="async-2"] [role=status]`, "正在忽略…");
    await page(() => window.questionFixture.respondDismiss(false));
    await shows(`${native}[data-question-id="async-2"] [role=alert]`, "无法忽略提问");
    await click(`${native}[data-question-id="async-2"] button`, "重试忽略");
    await until((expected) => window.questionFixture.calls
      .filter((call) => call.method === "session.dismissQuestion").length >= expected, dismissals + 2);
    await page(() => window.questionFixture.respondDismiss(true));
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "async-2", outcome: "dismissed",
    }));
    await until((selector) => !document.querySelector(selector), native);
    await shows('.transcript-question-card[data-question-id="async-2"]', "已忽略");
    await page(() => window.questionFixture.syncPendingAsync([]));
    await until(() => !document.querySelector('[data-todo-id="todo"] .todo-item-team'));

    await page(() => window.questionFixture.endTurn());
    await until(() => !document.querySelector(".transcript-working"));
    await page(() => window.questionFixture.event("question_requested", {
      requestId: "async-3", turnId: "next", blocking: false, delivery: "steer_or_message",
      allowDismiss: true, interaction: { id: "async-3", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "After the turn?", allowCustom: true }],
    }));
    await page(() => window.questionFixture.syncPendingAsync(["async-3"]));
    await shows('[data-todo-id="todo"] .todo-item-team', "1 个待答");
    await shows(".conversation-interaction-kind", "异步提问 · 提交后继续执行");
    await shows(`${native}[data-question-id="async-3"] [role=status]`, "回合已结束，提交后将开启下一轮");
    await shows(`${native}[data-question-id="async-3"] button[type=submit]`, "提交并继续");
    await shows('.transcript-question-card[data-question-id="async-3"]', "待回复");
    await until(() => {
      const editor = document.querySelector(".todo-composer .ProseMirror");
      return Boolean(editor && editor.getAttribute("contenteditable") === "true");
    });
    await click('.transcript-question-card[data-question-id="async-3"]');
    await until(() => document.activeElement?.matches('form.conversation-interaction[data-question-id="async-3"]'));
    await fill(`${native}[data-question-id="async-3"] .conversation-interaction-custom`, "later-answer");
    const laterAnswers = (await calls("session.answerQuestion")).length;
    await click(`${native}[data-question-id="async-3"] button[type=submit]`, "提交并继续");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.answerQuestion").length > previous, laterAnswers);
    assert.deepEqual((await calls("session.answerQuestion")).at(-1), {
      sessionId: "session", requestId: "async-3", answers: { q: ["later-answer"] },
    });
    await page(() => window.questionFixture.respond(true));
    await answerByMessage("async-3", "After the turn?", "later-answer", "message");
    await until((selector) => !document.querySelector(selector), native);
    await shows('.transcript-question-card[data-question-id="async-3"]', "已回答");
    await page(() => window.questionFixture.syncPendingAsync([]));
    await until(() => !document.querySelector('[data-todo-id="todo"] .todo-item-team'));

    await page(() => window.questionFixture.event("question_requested", {
      requestId: "async-4", turnId: "next", blocking: false, delivery: "steer_or_message",
      allowDismiss: true, interaction: { id: "async-4", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "Answer in the composer?", allowCustom: true }],
    }));
    await shows(native, "Answer in the composer?");
    await page(() => window.questionFixture.syncPendingAsync(["async-4"]));
    await shows('[data-todo-id="todo"] .todo-item-team', "1 个待答");
    await page(() => window.questionFixture.event("user_message", { queueId: "old-queued" }, { text: "Older queued reply." }));
    await delay(80);
    assert.equal(await page(() => Boolean(document.querySelector('form.conversation-interaction[data-question-id="async-4"]'))), true,
      "A delayed older queued message must not retire a newer question");
    await shows('.transcript-question-card[data-question-id="async-4"]', "待回复");
    await shows('[data-todo-id="todo"] .todo-item-team', "1 个待答");
    await page(() => window.questionFixture.event("user_message", {}, { text: "I replied directly." }));
    await until((selector) => !document.querySelector(selector), native);
    await shows('.transcript-question-card[data-question-id="async-4"]', "已在下方回复");
    await page(() => window.questionFixture.syncPendingAsync([]));
    await until(() => !document.querySelector('[data-todo-id="todo"] .todo-item-team'));

    // Mixed blocking rpc + async: all pending questions gate the composer,
    // the async card queues, and the blocking card stays visible.
    await page(() => {
      const fixture = window.questionFixture;
      fixture.startTurn("mixed-turn");
      fixture.event("question_requested", {
        requestId: "async-mixed", turnId: "mixed-turn", blocking: false, delivery: "steer_or_message",
        allowDismiss: true, interaction: { id: "async-mixed", durability: "durable", state: "opened" },
        questions: [{
          id: "q", header: "Async queued", question: "Async while **blocked**?",
          options: [{ label: "Queue me", description: "Queued answer." }, { label: "Later" }],
          allowCustom: true,
        }],
      });
      fixture.syncPendingAsync(["async-mixed"]);
    });
    await shows(`${native}[data-question-id="async-mixed"]`, "Async while");
    await shows(`${native}[data-question-id="async-mixed"] .conversation-interaction-kind`, "异步提问 · Agent 仍在执行");
    await until(() => document.querySelector('.todo-composer [data-composer-input="true"]')?.getAttribute("contenteditable") === "true");
    await fillComposer("draft while free");
    await page(() => window.questionFixture.event("question_requested", {
      requestId: "blocking-mixed", turnId: "mixed-turn", blocking: true, delivery: "rpc",
      interaction: { id: "blocking-mixed", durability: "ephemeral_rpc", state: "opened" },
      questions: [{
        id: "q", header: "Blocking", question: "Resolve the blocking **RPC** first.",
        options: [{ label: "Blocked choice" }], allowCustom: true,
      }],
    }));
    await shows(`${native}[data-question-id="blocking-mixed"]`, "Resolve the blocking");
    await shows(`${native}[data-question-id="async-mixed"]`, "Async while");
    await shows(`${native}[data-question-id="async-mixed"] .conversation-interaction-kind`, "异步提问 · 提交后排队");
    await shows(`${native}[data-question-id="async-mixed"] [role=status]`, "提交后会排入消息队列");
    await shows(`${native}[data-question-id="async-mixed"] button[type=submit]`, "提交并排队");
    await until(() => {
      const editor = document.querySelector('.todo-composer [data-composer-input="true"]');
      const send = document.querySelector('.todo-composer .send-button');
      return editor?.getAttribute("contenteditable") === "false"
        && editor.getAttribute("aria-disabled") === "true"
        && editor.getAttribute("data-placeholder") === "请先回答上方提问…"
        && send && send.disabled && send.getAttribute("data-action") !== "steer";
    });
    assert.equal(await page(() => Boolean(document.querySelector('.todo-composer .send-button[data-action="steer"]'))), false,
      "Blocking rpc must disable steering");

    await click('.transcript-question-card[data-question-id="async-mixed"]');
    await until(() => document.activeElement?.matches('form.conversation-interaction[data-question-id="async-mixed"]'));
    assert.equal(await page((selector) => Boolean(document.querySelector(selector)?.getClientRects().length), `${native}[data-question-id="blocking-mixed"]`), true,
      "The blocking question stays visible when focusing the async card");
    await click('.transcript-question-card[data-question-id="blocking-mixed"]');
    await until(() => document.activeElement?.matches('form.conversation-interaction[data-question-id="blocking-mixed"]'));

    win.setContentSize(410, 770);
    await delay(100);
    const narrowMixed = await assertNarrowLayout(2);
    assert.equal(narrowMixed.switchers.length, 0);
    win.setContentSize(1200, 780);
    await delay(100);
    await shows(`${native}[data-question-id="blocking-mixed"]`, "Resolve the blocking");

    await click(`${native}[data-question-id="blocking-mixed"] label`, "Blocked choice");
    const blockingAnswers = (await calls("session.answerQuestion")).length;
    await click(`${native}[data-question-id="blocking-mixed"] button[type=submit]`, "提交答案");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.answerQuestion").length > previous, blockingAnswers);
    assert.deepEqual((await calls("session.answerQuestion")).at(-1), {
      sessionId: "session", requestId: "blocking-mixed", answers: { q: ["Blocked choice"] },
    });
    await page(() => window.questionFixture.respond(true));
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "blocking-mixed", outcome: "answered", deliveryUsed: "rpc", answer: "Blocked choice",
      interaction: { id: "blocking-mixed", durability: "ephemeral_rpc", state: "resolved", outcome: "answered" },
    }));
    await until((selector) => !document.querySelector(selector), `${native}[data-question-id="blocking-mixed"]`);
    await shows(`${native}[data-question-id="async-mixed"] .conversation-interaction-kind`, "异步提问 · Agent 仍在执行");
    await shows(`${native}[data-question-id="async-mixed"] button[type=submit]`, "发送给当前回合");
    await until(() => {
      const editor = document.querySelector('.todo-composer [data-composer-input="true"]');
      const send = document.querySelector('.todo-composer .send-button');
      return editor?.getAttribute("contenteditable") === "true" && send && !send.disabled;
    });

    await click(`${native}[data-question-id="async-mixed"] label`, "Queue me");
    const mixedAnswers = (await calls("session.answerQuestion")).length;
    await click(`${native}[data-question-id="async-mixed"] button[type=submit]`, "发送给当前回合");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.answerQuestion").length > previous, mixedAnswers);
    assert.deepEqual((await calls("session.answerQuestion")).at(-1), {
      sessionId: "session", requestId: "async-mixed", answers: { q: ["Queue me"] },
    });
    await page(() => window.questionFixture.respond(true));
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "async-mixed", outcome: "answered", deliveryUsed: "steer", answer: "Queue me",
    }));
    await until((selector) => !document.querySelector(selector), `${native}[data-question-id="async-mixed"]`);
    await page(() => window.questionFixture.syncPendingAsync([]));

    // A prompt-delivered blocking question keeps plain-text input usable.
    await page(() => window.questionFixture.endTurn());
    await until(() => !document.querySelector(".transcript-working"));
    await page(() => window.questionFixture.event("question_requested", {
      requestId: "prompt-blocking", turnId: "mixed-turn", blocking: true, delivery: "prompt",
      textOnly: true, allowDismiss: false,
      interaction: { id: "prompt-blocking", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "Reply with plain text." }],
    }));
    await shows(native, "Reply with plain text.");
    await page(() => {
      window.questionFixture.restart();
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
    });
    await shows(native, "Reply with plain text.");
    await shows(`${native} [role=status]`, "等待你的回答（请用文字回复，暂不支持图片或文件）");
    await until(() => {
      const editor = document.querySelector('.todo-composer [data-composer-input="true"]');
      const send = document.querySelector('.todo-composer .send-button');
      return editor?.getAttribute("contenteditable") === "true"
        && editor.getAttribute("data-placeholder") === "直接输入文字回答上方提问（或点击上方选项提交）…"
        && send && !send.disabled && send.getAttribute("data-action") === "message";
    });
    await answerByMessage("prompt-blocking", "Reply with plain text.", "Plain reply", "prompt");
    await until((selector) => !document.querySelector(selector), native);

    // A reused ephemeral rpc request id opens as a new question in both the banner and timeline.
    await page(() => {
      const fixture = window.questionFixture;
      fixture.startTurn("reuse-turn");
      fixture.event("question_requested", {
        requestId: "reuse-rpc", turnId: "reuse-turn", blocking: true, delivery: "rpc",
        interaction: { id: "reuse-rpc", durability: "ephemeral_rpc", state: "opened" },
        questions: [{ id: "q", question: "Reusable RPC?", options: [{ label: "Ok" }] }],
      });
    });
    await shows(native, "Reusable RPC?");
    await shows('.transcript-question-card[data-question-id="reuse-rpc"][data-question-status="pending"]', "待回复");
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "reuse-rpc", outcome: "answered", delivery: "rpc", answer: "Ok",
      interaction: { id: "reuse-rpc", durability: "ephemeral_rpc", state: "resolved", outcome: "answered" },
    }));
    await until((selector) => !document.querySelector(selector), native);
    await shows('.transcript-question-card[data-question-id="reuse-rpc"][data-question-status="answered"]', "已回答");
    await shows('.transcript-question-card[data-question-id="reuse-rpc"] .transcript-question-answer', "Ok");
    assert.equal(await countUserReplies("Ok"), 0);
    await page(() => window.questionFixture.event("question_requested", {
      requestId: "reuse-rpc", turnId: "reuse-turn", blocking: true, delivery: "rpc",
      interaction: { id: "reuse-rpc", durability: "ephemeral_rpc", state: "opened" },
      questions: [{ id: "q", question: "Reused RPC?", options: [{ label: "Ok" }] }],
    }));
    await shows(native, "Reused RPC?");
    await shows('.transcript-question-card[data-question-id="reuse-rpc"][data-question-status="pending"]', "待回复");
    assert.equal(await page(() => document.querySelectorAll('.transcript-question-card[data-question-id="reuse-rpc"]').length), 2,
      "A reused rpc id appends a fresh timeline card");
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "reuse-rpc", outcome: "answered", delivery: "rpc", answer: "Ok",
      interaction: { id: "reuse-rpc", durability: "ephemeral_rpc", state: "resolved", outcome: "answered" },
    }));
    await until((selector) => !document.querySelector(selector), native);
    // A queued answer can resolve before its user message is delivered.
    await page(() => {
      const f = window.questionFixture;
      f.event("question_requested", {
        requestId: "queued-reply", delivery: "steer_or_message", blocking: false,
        questions: [{ id: "q", question: "Queue this?", allowCustom: true }],
      });
      f.event("question_resolved", {
        requestId: "queued-reply", outcome: "answered", deliveryUsed: "queued", answer: "Queued response",
      });
    });
    const queued = '.transcript-question-card[data-question-id="queued-reply"]';
    await shows(queued, "已回答");
    assert.equal(await page(s => document.querySelector(s).innerText.includes("Queued response"), queued), false);
    await page(() => window.questionFixture.event("user_message", {
      questionAnswer: { actionId: "queued-reply", question: "Queue this?", answer: "Queued response" },
    }, { text: "Queued response" }));
    await shows(".event.user .qa-answer-body", "Queued response");
    assert.equal(await countUserReplies("Queued response"), 1);
    assert.equal(await page(s => !!document.querySelector(s + " .transcript-question-answer"), queued), false);

    // Replay the legacy prompt + native form sequence in a short Todo window.
    win.setContentSize(800, 640);
    const approval = '.approval-card[data-approval-id]';
    const action = '.approval-actions button.primary';
    const geometry = (card, submit) => page(async (card, submit) => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const button = document.querySelector(submit);
      const rect = button?.getBoundingClientRect();
      const body = box(".todo-session-body");
      return {
        transcript: box(".session-conversation").height, body: body.height,
        top: box(card).top - body.top, height: box(card).height,
        visibleBody: box(card + " :is(.todo-approval-detail, .conversation-interaction-body)").height,
        hit: !!rect && rect.bottom <= body.bottom && rect.top >= body.top &&
          button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      };
    }, card, submit);
    await page(() => {
      const f = window.questionFixture;
      f.startTurn("legacy");
      const questions = Array.from({ length: 3 }, (_, i) => ({
        id: "item" + i, question: "Question " + i, allowCustom: true,
        options: ["First", "Second"].map(label => ({ label, description: "Long explanation. ".repeat(18) })),
      }));
      f.event("question_requested", {
        requestId: "legacy", delivery: "prompt", blocking: true, textOnly: true, turnId: "legacy", questions,
        interaction: { id: "legacy", durability: "durable", state: "opened" },
      }, { seq: 1186 });
      f.form = {
        id: "native-form", sessionId: "session", kind: "elicitation", title: "Choose scope",
        options: [{ id: "accept", label: "提交并允许", tone: "primary" }, { id: "decline", label: "拒绝" }],
        elicitation: { mode: "form", fields: questions.map(q => ({
          name: q.id, label: q.question, required: true, kind: "single_select",
          options: q.options.map(o => ({ ...o, value: o.label })),
        })) },
      };
      f.event("approval_requested", f.form, { seq: 1187 });
      f.setApproval(f.form);
    });
    await shows(approval, "Choose scope");
    console.log("Historical pair", await geometry(approval, action), "extra prompts", await page(s => document.querySelectorAll(s).length, native));
    assert.equal(await page(s => document.querySelectorAll(s).length, native), 0);
    assert.equal(await page(s => document.querySelectorAll(s).length, approval), 1);

    assert.equal(await page(() => !!document.querySelector('[data-question-id="legacy"]')), false);

    async function exerciseCard(card, submit, option) {
      for (let i = 0; i < 3; i++) await click(card + " fieldset:nth-of-type(" + (i + 1) + ") label", "First");
      const open = await geometry(card, submit);
      console.log(card, open);
      assert.ok(open.transcript >= 180 && open.top >= 0 && open.visibleBody >= 48 && open.hit);
      await click(card + " button[aria-expanded=true]", "收起");
      const closed = await geometry(card, submit);
      console.log("Collapsed", closed.height, "transcript", closed.transcript);
      assert.ok(closed.height > 0 && closed.height <= 52 && closed.transcript > open.transcript + 40, JSON.stringify(closed));
      await click(card + " button[aria-expanded=false]", "展开");
      assert.equal(await page(s => document.querySelector(s).checked, option), true);
      assert.ok((await geometry(card, submit)).hit);
    }
    await exerciseCard(approval, action, approval + " input");
    await click(action, "提交并允许");
    await until(() => window.questionFixture.calls.some(call => call.method === "session.approve"));
    assert.deepEqual((await calls("session.approve")).at(-1), {
      sessionId: "session", approvalId: "native-form", decision: "accept",
      content: { item0: "First", item1: "First", item2: "First" },
    });
    await page(() => {
      const f = window.questionFixture;
      f.setApproval({ ...f.form, id: "next-form" });
      f.event("question_requested", { requestId: "async-approval", delivery: "steer_or_message", blocking: false,
        questions: [{ id: "q", question: "Later", allowCustom: true }] });
      f.syncPendingAsync(["async-approval"]);
    });
    await shows(native + " button[aria-expanded=false]", "展开");
    assert.ok(await page(s => {
      const button = document.querySelector(s);
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }, native + " button[aria-expanded=false]"), "The async summary stays reachable below the approval");
    await click(native + " button", "展开");
    await fill(nativeInput, "keep this");
    await click(native + " button", "收起");
    await page(() => window.questionFixture.setApproval(null));
    await until(s => document.querySelector(s)?.value === "keep this" && document.querySelector(s).checkVisibility(), nativeInput);
    await page(() => {
      const f = window.questionFixture;
      f.event("question_resolved", { requestId: "async-approval", outcome: "answered" });
      f.syncPendingAsync([]);
      f.event("question_requested", {
        requestId: "old-only", delivery: "prompt", blocking: true, textOnly: true, turnId: "legacy",
        questions: f.form.elicitation.fields.map(({ name, label, options }) => ({ id: name, question: label, options })),
      });
    });
    await shows(native, "Question 0");
    assert.equal(await page(() => !!document.querySelector('[data-question-id="legacy"]')), false);
    await exerciseCard(".question-banner", native + " button[type=submit]", native + " input");
    console.log("Question UI passed");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
process.on("exit", () => rmSync(profile, { recursive: true, force: true }));
