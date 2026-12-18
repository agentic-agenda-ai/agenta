const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-codex-accounts-"));
const root = resolve(__dirname, "..");
app.setPath("userData", join(profile, "desktop"));

// A real daemon and renderer, but no real logins, network or model turns.
function codexFixture() {
  const fs = require("node:fs");
  const path = require("node:path");
  if (process.argv.includes("--version")) return console.log("codex-cli 1.0");
  const home = process.env.CODEX_HOME;
  const credentials = path.join(home, "auth.json");
  const signedIn = () => path.basename(home) === "default" || fs.existsSync(credentials);
  if (process.argv.includes("login")) return process.exit(signedIn() ? 0 : 1);
  const work = path.basename(home) === "work";
  const newer = fs.existsSync(path.join(home, "refresh"));
  const model = (id, name) => ({
    id, model: id, displayName: name, isDefault: true,
    supportedReasoningEfforts: ["medium", "high", "ultra", "persistent"].map((reasoningEffort) => ({ reasoningEffort })),
    defaultReasoningEffort: "medium", serviceTiers: [{ id: "priority" }],
  });
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { method, id, params } = JSON.parse(line);
    if (method === "account/read") return console.log(JSON.stringify({ id, result: {
      account: signedIn() ? { type: "chatgpt", email: path.basename(home) + "@example.test" } : null,
    } }));
    if (!id) return;
    if (method === "account/login/start" && params.type === "apiKey") {
      if (params.apiKey !== "fixture-key") throw new Error("unexpected login");
      fs.writeFileSync(credentials, "{}");
    }
    if (method === "account/logout") fs.rmSync(credentials, { force: true });
    const data = work ? [model("company/dev", "Work Model")] : [model("codex-base", "Codex Base")];
    if (newer) data.push({ ...model("gpt-6.3-astra", "GPT-6.3-Astra"), isDefault: false });
    console.log(JSON.stringify({ id, result: method === "model/list" ? { data } : {} }));
  });
}

let daemon;
async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir }, logLevel: "error" });
  const bin = join(profile, "codex");
  const work = join(profile, "work");
  const home = join(profile, "daemon");
  const source = join(profile, "default");
  mkdirSync(work);
  mkdirSync(source);
  writeFileSync(join(work, "auth.json"), "{}");
  writeFileSync(bin, "#!/usr/bin/env node\n(" + codexFixture + ")()", { mode: 0o700 });
  daemon = spawn(process.env.AGENTA_AGENTAD_BIN || resolve(root, "../target/debug/agentad"), [], {
    env: { ...process.env, HOME: profile, AGENTA_HOME: home, AGENTA_PORT: "0", CODEX_HOME: source,
      AGENTA_CODEX_BIN: bin, AGENTA_DSH_BIN: "/usr/bin/false", AGENTA_ANTIGRAVITY_ACP_CMD: "/usr/bin/false" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Daemon startup timed out")), 30000);
    daemon.on("error", reject);
    createInterface({ input: daemon.stdout }).on("line", (line) => {
      if (!line.startsWith("AGENTAD_READY ")) return;
      clearTimeout(timer);
      resolve(JSON.parse(line.slice("AGENTAD_READY ".length)).port);
    });
  });
  const token = readFileSync(join(home, "auth.token"), "utf8").trim();
  const rpc = async (method, params = {}) => {
    const reply = await fetch("http://127.0.0.1:" + port + "/rpc", { method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method, params, jsonrpc: "2.0" }) });
    const json = await reply.json();
    assert(!json.error, JSON.stringify(json.error));
    return json.result;
  };
  const snapshot = await rpc("app.completeOnboarding", {
    runtime: "codex", model: "codex-base", effort: "medium", agentName: "开发助手",
  });
  const agent = snapshot.agents[0];
  const legacy = { title: "开发简介", description: "历史描述\n第二行", systemPrompt: "务必提供验证证据" };
  await rpc("agent.update", { agentId: agent.id, ...legacy });
  const group = snapshot.groups[0];
  await rpc("group.update", { groupId: group.id, description: "历史小组\n详情", rules: [] });
  for (const [title, status, priority] of [
    ["整理访谈记录和反馈", "unscheduled", "low"], ["核对安装包签名", "ready", "medium"],
    ["修复项目切换后草稿丢失的问题", "ready", "high"],
  ]) {
    await rpc("todo.create", { title, status, priority, tags: ["桌面端"], description: "切换项目后，返回原对话检查输入内容和附件。",
      doneWhen: "草稿与附件均保留，补充回归测试。", groupId: snapshot.groups[0].id, assigneeAgentId: agent.id });
  }
  const window = new BrowserWindow({ show: false, width: 1280, height: 810, webPreferences: { backgroundThrottling: false } });
  const page = (fn, ...args) => window.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
  const find = async (selector, label, click = false) => {
    for (let i = 0; i < 120; i++) {
      if (await page((selector, label, click) => {
        const el = [...document.querySelectorAll(selector)].find((item) => item.getClientRects().length &&
          (!label || item.textContent.includes(label) || item.getAttribute("aria-label") === label));
        if (el && click) el.click();
        return Boolean(el);
      }, selector, label, click)) return;
      await delay(50);
    }
    throw new Error("Missing " + selector + " " + label + "\n" + await page(() => document.body.innerText));
  };
  const click = (selector, label) => find(selector, label, true);
  const input = async (selector, value) => {
    await find(selector);
    await page((selector, value) => {
      const el = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, selector, value);
  };
  async function screenshot(name) {
    if (!process.env.AGENTA_TEST_SHOTS) return;
    await delay(380);
    const shot = (await window.webContents.capturePage()).resize({ width: window.getSize()[0] });
    writeFileSync(join(process.env.AGENTA_TEST_SHOTS, name + ".png"), shot.toPNG());
  }
  try {
    await window.loadFile(join(outDir, "index.html"), { query: { port: String(port), token } });
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "修复项目");
    await screenshot("todos");
    await click(".side-settings");
    await click(".settings-nav-item", "运行时");
    await find(".runtime-model-row", "Codex Base");
    await input(".runtime-search input", "GPT 6.3");
    await find(".runtime-catalog", "没有匹配");
    writeFileSync(join(source, "refresh"), "");
    await click(".runtime-catalog .catalog-refresh");
    await find(".runtime-model-row", "GPT-6.3-Astra");
    await input(".runtime-search input", "");
    await screenshot("runtime");
    await click(".account-identity button", "添加账号");
    await input(".codex-account-form input[id$='-name']", "工作账号");
    await input(".codex-account-form input[id$='-home']", work);
    await click(".modal-foot button", "验证并添加");
    await find(".runtime-model-row", "Work Model");
    assert.equal(await page(() => document.querySelectorAll(".runtime-model-row").length), 1);
    const account = (await rpc("app.bootstrap")).codexAccounts[0];
    await click(".settings-nav-item", "Agent 库");
    await find(".settings-entity-heading", legacy.title);
    await find(".settings-entity-heading", legacy.description);
    await find(".settings-entity-block .settings-detail-text", legacy.systemPrompt);
    await click(".settings-entity-heading button", "编辑");
    await click(".modal-body summary", "历史描述");
    assert.equal(await page(() => document.querySelector(".agent-form-description").value), legacy.description);
    await click(".catalog-trigger");
    await input(".catalog-search input", "gpt63 astra");
    await find(".catalog-option", "GPT-6.3-Astra");
    await screenshot("model");
    await click(".catalog-option", "GPT-6.3-Astra");
    await find(".catalog-trigger", "GPT-6.3-Astra");
    await input("select[aria-labelledby='agent-effort-label']", "ultra");
    await click(".modal-foot button", "保存");
    await find(".settings-data", "gpt-6.3-astra");
    const updated = (await rpc("app.bootstrap")).agents[0];
    for (const [key, value] of Object.entries(legacy)) assert.equal(updated[key], value);
    assert.equal(updated.reasoningEffort, "ultra");
    assert.equal(updated.effort, "high");
    await click(".settings-entity-heading button", "编辑");
    await input(".codex-account-select", account.id);
    await find(".catalog-trigger", "Work Model");
    await input("select[aria-labelledby='agent-effort-label']", "persistent");
    await click(".modal-foot button", "保存");
    await find(".settings-data", "工作账号");
    const workAgent = (await rpc("app.bootstrap")).agents[0];
    assert.equal(workAgent.codexAccountId, account.id);
    assert.equal(workAgent.reasoningEffort, "persistent");
    assert.equal(workAgent.effort, "high");
    await screenshot("agent");
    await click("button", "新建 Agent");
    await input(".agent-form-grid input[id$='-name']", "评审助手");
    await click(".template-pill", "只读审查");
    assert.equal(await page(() => document.querySelector(".modal-body .agent-form-description")), null);
    assert.equal(await page(() => document.querySelector(".modal-body input[id$='-title']").value), "代码审查专家");
    await screenshot("agent-behavior");
    await find(".catalog-trigger", "Codex Base");
    await click(".modal-foot button", "创建");
    await click(".modal-foot button", "稍后");
    const reviewer = (await rpc("app.bootstrap")).agents.find((entry) => entry.name === "评审助手");
    assert.ok(reviewer);
    assert.equal(reviewer.codexAccountId ?? null, null);
    assert.equal(reviewer.description, "");
    assert.equal(reviewer.permissions.canWrite, false);
    assert.match(reviewer.systemPrompt, /不修改文件/);
    await click(".settings-nav-item", "小组");
    await click(".settings-entity-row", group.name);
    await find(".settings-entity-body", "暂无组规");
    await click(".settings-entity-heading button", "编辑");
    await find("input#group-description");
    await click(".multi-choice-add", "添加成员");
    await click(".multi-choice-option", "评审助手");
    const duty = ".member-duty-row input";
    await find(duty);
    assert.equal(await page(() => document.querySelector(".member-duty-row input").value), reviewer.title);
    await input(duty, "核对边界");
    await input("#group-rules", "先读后写\n提交证据");
    await click(".modal-foot button", "保存");
    await find(".settings-member", "核对边界");
    await click(".settings-disclosure summary", "查看实际注入上下文");
    const suffix = ` · agentId=${reviewer.id} · runtime=${reviewer.runtime} · model=${reviewer.model}`;
    await find(".group-context-preview", "- 评审助手（核对边界）" + suffix);
    await find(".group-context-preview", "小组规则：\n- 先读后写\n- 提交证据");
    await screenshot("group-context");
    await click(".settings-entity-heading button", "编辑");
    await input(duty, "");
    await click(".modal-foot button", "保存");
    await find(".settings-member", "未配置组内职责");
    await find(".group-context-preview", "- 评审助手" + suffix);
    const saved = await rpc("app.bootstrap");
    assert.equal(saved.groups.find(g => g.id === group.id).description, "历史小组\n详情");
    assert.equal(saved.memberships.find(m => m.agentId === reviewer.id && m.groupId === group.id).duty, "");
    assert.ok(!await page(() => document.querySelector(".settings-entity-body").textContent.includes("代码审查专家")));
    console.log("PASS legacy profiles, read-only template, duty prefill, explicit clearing and lead context");
    await page(() => document.documentElement.dataset.colorScheme = "light");
    await click(".settings-nav-item", "运行时");
    await screenshot("light");
    await find(".runtime-access", "default@example.test");
    await click(".account-identity button", "添加账号");
    await input(".codex-account-form input[id$='-name']", "新增账号");
    await click(".modal-foot button", "创建账号目录");
    await find(".runtime-access .primary-button", "登录");
    await input(".runtime-access select", "apiKey");
    await input(".runtime-access input[type=password]", "fixture-key");
    await click(".runtime-access button", "保存并验证");
    await find(".runtime-access button", "退出登录");
    const afterLogin = await rpc("app.bootstrap");
    const created = afterLogin.codexAccounts.find((entry) => entry.name === "新增账号");
    assert.equal(created.runtime.loggedIn, true);
    assert.ok(!JSON.stringify(afterLogin).includes("fixture-key"));
    assert.ok(!JSON.stringify(await rpc("runtime.auth.status", {})).includes("fixture-key"));
    await page(() => { window.confirm = () => true; });
    await click(".runtime-access button", "退出登录");
    await find(".runtime-access .primary-button", "保存并验证");
    const afterLogout = await rpc("app.bootstrap");
    assert.equal(afterLogout.codexAccounts.find((entry) => entry.id === created.id).runtime.loggedIn, false);
    assert.equal(afterLogout.codexAccounts.find((entry) => entry.id === account.id).runtime.loggedIn, true);
    assert.equal(afterLogout.runtimes.find((entry) => entry.kind === "codex").loggedIn, true);
    await page(() => { delete window.confirm; });
    await click(".settings-back");
    await find(".todo-row");
    await screenshot("todos-light");
    window.setSize(870, 670);
    await screenshot("narrow");
    window.setSize(1280, 810);
    await click(".side-item", "对话");
    await click(".list-create-action", "新对话");
    await click(".composer-model-trigger", "Work Model");
    await find(".picker-catalog-note", "工作账号");
    await input(".picker-search-input", "GPT 6.3");
    await find(".picker-model-empty", "没有匹配的模型");
    await page(() => document.querySelector(".picker-search-input").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await click(".composer-agent-trigger");
    await click(".composer-agent-picker__item", "评审助手");
    await click(".composer-model-trigger", "Codex Base");
    await find(".picker-model-name", "GPT-6.3-Astra");
    await input(".picker-search-input", "gpt63 astra");
    await find(".picker-model-name", "GPT-6.3-Astra");
    assert.equal(await page(() => document.querySelectorAll(".picker-model-row").length), 1);
    await screenshot("chat");
    console.log("PASS: Codex profile creation, sign-in, isolated logout, refresh, search, scoped catalogs and effort persistence");
  } catch (error) {
    await screenshot("failure");
    throw error;
  } finally { window.destroy(); }
}

app.whenReady().then(run).then(() => finish(0), (error) => { console.error(error); finish(1); });
function finish(code) {
  const exit = () => { rmSync(profile, { recursive: true, force: true }); app.exit(code); };
  if (daemon?.pid && daemon.exitCode === null) {
    daemon.once("exit", exit);
    daemon.kill();
  } else exit();
}
