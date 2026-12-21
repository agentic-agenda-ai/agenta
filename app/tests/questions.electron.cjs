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
    const seq = events.length + 1;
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
      fixture.startTurn = () => {
        Object.assign(session, { status: "running", turnId: "next", updatedAt: new Date().toISOString() });
        this.emit({ type: "sessionUpserted", session });
        fixture.event("turn_started", { turn: { id: session.turnId } });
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

    const overview = "#todo-action-mcp";
    const mcp = ".pending-question-banner";
    const mcpInput = `${mcp} textarea`;
    const native = "form.conversation-interaction";
    const nativeInput = `${native} .conversation-interaction-custom`;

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

    const asyncAnswers = (await calls("session.answerQuestion")).length;
    await click(`${native}[data-question-id="async-1"] button[type=submit]`, "发送给当前回合");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.answerQuestion").length > previous, asyncAnswers);
    assert.deepEqual((await calls("session.answerQuestion")).at(-1), {
      sessionId: "session", requestId: "async-1", answers: { q: ["first-answer"] },
    });
    await page(() => window.questionFixture.respond(true));
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "async-1", outcome: "answered", deliveryUsed: "steer", answer: "first-answer",
    }));
    await shows(`${native}[data-question-id="async-2"] .question-markdown`, "Choose the second path.");
    await until(() => !document.querySelector(".conversation-interaction-progress"));
    await shows('.transcript-question-card[data-question-id="async-1"]', "已回答");
    await shows('.transcript-question-card[data-question-id="async-1"] .transcript-question-answer', "first-answer");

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

    await page(() => window.questionFixture.endTurn());
    await until(() => !document.querySelector(".transcript-working"));
    await page(() => window.questionFixture.event("question_requested", {
      requestId: "async-3", turnId: "next", blocking: false, delivery: "steer_or_message",
      allowDismiss: true, interaction: { id: "async-3", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "After the turn?", allowCustom: true }],
    }));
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
    await click(`${native}[data-question-id="async-3"] label`, "使用自定义答案");
    await fill(`${native}[data-question-id="async-3"] .conversation-interaction-custom`, "later-answer");
    const laterAnswers = (await calls("session.answerQuestion")).length;
    await click(`${native}[data-question-id="async-3"] button[type=submit]`, "提交并继续");
    await until((previous) => window.questionFixture.calls
      .filter((call) => call.method === "session.answerQuestion").length > previous, laterAnswers);
    assert.deepEqual((await calls("session.answerQuestion")).at(-1), {
      sessionId: "session", requestId: "async-3", answers: { q: ["later-answer"] },
    });
    await page(() => window.questionFixture.respond(true));
    await page(() => window.questionFixture.event("question_resolved", {
      requestId: "async-3", outcome: "answered", deliveryUsed: "message", answer: "later-answer",
    }));
    await until((selector) => !document.querySelector(selector), native);
    await shows('.transcript-question-card[data-question-id="async-3"]', "已回答");
    await shows('.transcript-question-card[data-question-id="async-3"] .transcript-question-answer', "later-answer");

    await page(() => window.questionFixture.event("question_requested", {
      requestId: "async-4", turnId: "next", blocking: false, delivery: "steer_or_message",
      allowDismiss: true, interaction: { id: "async-4", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "Answer in the composer?", allowCustom: true }],
    }));
    await shows(native, "Answer in the composer?");
    await page(() => window.questionFixture.event("user_message", {}, { text: "I replied directly." }));
    await until((selector) => !document.querySelector(selector), native);
    await shows('.transcript-question-card[data-question-id="async-4"]', "已在下方回复");
    console.log("Question UI passed");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
process.on("exit", () => rmSync(profile, { recursive: true, force: true }));
