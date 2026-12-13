// Before/after screenshots for docs/design/ui-density-audit-2026-12-13.md.
// Reuses the Todo detail E2E fixture, reshaped into the reported scenario: a team delivery
// whose request and session are titled after the Todo, medium priority, manual source.
//
//   env -u ELECTRON_RUN_AS_NODE app/node_modules/.bin/electron scripts/capture-todo-density.cjs <label> [outDir]
//
// Run once on the base commit (label "before") and once with the change (label "after").
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, nativeTheme } = require("electron");

const root = resolve(__dirname, "..", "app");
const label = process.argv[2] ?? "after";
const outDir = resolve(process.argv[3] ?? join(__dirname, "..", "docs", "design", "assets", "density"));
const profile = mkdtempSync(join(tmpdir(), "agenta-density-"));
app.setPath("userData", profile);

const TITLE = "混合小组验收设计：分清谁在执行、当前模型和真实等待原因";

function fixtureSource() {
  const source = readFileSync(join(root, "tests", "todoDetail.electron.cjs"), "utf8");
  const start = source.indexOf("function installFixture() {");
  const end = source.indexOf("\nasync function run()");
  let body = source.slice(start, end);
  const swap = (from, to) => {
    if (!body.includes(from)) throw new Error(`Fixture changed; missing: ${from}`);
    body = body.replace(from, to);
  };
  swap(`todo("review", "Review fixture", "needs_me")`, `todo("review", ${JSON.stringify(TITLE)}, "needs_me")`);
  swap(`session("origin", "review", "Submitting conversation", "archived")`,
    `session("origin", "review", ${JSON.stringify(TITLE)}, "archived")`);
  swap(`title: "Review the result",`, `title: ${JSON.stringify(TITLE)},`);
  swap(`doneWhenRevision: "review-v1",`, `doneWhenRevision: "review-v2",`);
  swap(`  reviewTodo.source = {`, `  reviewTodo.fixtureSource = {`);
  swap(`theme: "dark"`, `theme: "light"`);
  swap(`summary: "Checks passed", agentId: origin.agentId`,
    `summary: "已核实并逐一采纳两位成员的分工成果，已按完成标准汇总并提交 todoComplete 等待人工验收。", agentId: origin.agentId`);
  // Two accepted member assignments, as in the reported "2/2 项分工已采纳".
  swap(`  const extraEvents = new Map();`, `  const teamMembers = ["Agenta 质量", "Agenta 跨端评测"].map((name, index) => ({
    ...session("team-" + index, reviewTodo.id, name, "waiting_input"), agentId: "member-agent",
    groupId: reviewTodo.groupId, assignment: { title: name, sourceAgentId: origin.agentId, acceptedAt: at },
  }));
  const extraEvents = new Map();`);
  swap(`sessions: [origin, `, `sessions: [origin, ...teamMembers, `);
  // Drop fixture-only noise (error toasts, seven PR cards) that is not part of the scenario.
  swap(`historyError: "History read unavailable"`, `historyError: ""`);
  swap(`  reviewTodo.pullRequests = [`, `  reviewTodo.fixturePullRequests = [`);
  swap(`default: return fail("Unexpected fixture RPC " + method);`,
    `case "space.list": return reply([]);\n        default: return fail("Unexpected fixture RPC " + method);`);
  return body;
}

async function run() {
  app.dock?.hide();
  nativeTheme.themeSource = "light";
  const { build } = await import(join(root, "node_modules", "vite", "dist", "node", "index.js"));
  const rendererDir = join(profile, "renderer");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir: rendererDir }, logLevel: "error" });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${fixtureSource()})()`);
  const win = new BrowserWindow({ show: false, width: 1440, height: 900,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false, offscreen: true } });
  win.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => respond({ cancel: /^(https?|wss?):/.test(url) }));
  await win.loadFile(join(rendererDir, "index.html"), { query: { port: "1" } });
  const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const until = async (fn, ...args) => {
    for (let i = 0; i < 200; i++) {
      if (await page(fn, ...args)) return;
      await delay(25);
    }
    throw new Error("Timed out waiting for " + fn);
  };
  const click = (selector, text = "") => until((selector, text) => {
    const el = [...document.querySelectorAll(selector)].find((e) => e.getClientRects().length && e.textContent.includes(text));
    el?.click();
    return Boolean(el);
  }, selector, text);

  await click('.side-item:has([data-icon="attention"])');
  await click(".todo-row", TITLE.slice(0, 8));
  await until(() => document.querySelector(".todo-detail-nav [aria-pressed=true]")?.textContent.includes("概览"));
  await delay(400);

  mkdirSync(outDir, { recursive: true });
  const rectOf = (selector) => page((selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) };
  }, selector);
  const shots = {
    window: null,
    row: 'button.todo-row[data-todo-id="review"]',
    header: ".todo-detail-heading-stack",
    card: "#todo-action-submission",
    topbar: ".work-activity",
  };
  for (const [name, selector] of Object.entries(shots)) {
    const rect = selector ? await rectOf(selector) : undefined;
    if (selector && !rect) { console.log(`${label}-${name}: missing ${selector}`); continue; }
    const pad = rect ? { x: Math.max(0, rect.x - 6), y: Math.max(0, rect.y - 6), width: rect.width + 12, height: rect.height + 12 } : undefined;
    const image = await win.webContents.capturePage(pad);
    writeFileSync(join(outDir, `${label}-${name}.png`), image.toPNG());
  }
  // Text dump so the difference is checkable without opening images.
  const text = await page(() => ({
    row: document.querySelector('button.todo-row[data-todo-id="review"]')?.innerText,
    header: document.querySelector(".todo-detail-header")?.innerText,
    cardHead: document.querySelector("#todo-action-submission > summary")?.innerText,
    cardSource: document.querySelector("#todo-action-submission .todo-action-source")?.innerText,
    topbar: [...document.querySelectorAll(".work-activity-trigger")].map((b) => b.innerText.replace(/\s+/g, " ")),
    titleOccurrences: document.body.innerText.split("混合小组验收设计").length - 1,
  }));
  writeFileSync(join(outDir, `${label}.json`), JSON.stringify(text, null, 2) + "\n");
  console.log(JSON.stringify(text, null, 2));
  if (label === "after") {
    // The audit's claims, checked against the rendered DOM rather than the screenshots.
    const assert = require("node:assert/strict");
    const rowLines = text.row.split("\n");
    assert.equal(rowLines.filter((line) => line === TITLE).length, 1, "row: the request title no longer repeats the Todo title");
    assert.ok(!rowLines.includes("手动") && !rowLines.includes("需要我"), "row: no default source chip, no stage equal to the view");
    assert.ok(!text.row.includes("项分工已采纳") && !text.row.includes("最近进展"), "row: no adoption count when 2/2, no progress report while a decision waits");
    assert.ok(!text.header.includes("需要我") && !text.header.includes("中优先级"), "header: step chip replaces the stage chip; medium priority hidden");
    assert.ok(!text.header.includes("查看分工"), "header: adoption count merged into the meta row");
    assert.equal(text.cardHead.trim(), "待验收", "card: summary shows only the kind");
    assert.ok(!text.cardSource.includes(TITLE), "card: source badge drops the echoed session title");
    assert.equal(text.topbar[0], "0", "top bar: an idle category shows only its icon and count");
    assert.equal(text.titleOccurrences, 3, "page: title left only in the row, the heading and the child Todo's own request (6 before)");
    console.log("PASS: density audit assertions");
  }
}

run().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
