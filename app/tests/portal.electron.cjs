const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createInterface } = require("node:readline");
const { app, BrowserWindow } = require("electron");

const root = resolve(__dirname, "../..");
const profile = mkdtempSync(join(tmpdir(), "agenta-portal-"));
const home = join(profile, "hub");
app.setPath("userData", join(profile, "electron"));
app.on("window-all-closed", () => {});
const windows = [];
let daemon;
let origin;
let token;
let spaceId;

async function start() {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(AGENTA_|LARK_|FEISHU_|CODEX_)/i.test(name)));
  Object.assign(env, { AGENTA_HOME: home, AGENTA_HOST: "127.0.0.1", AGENTA_PORT: "0" });
  daemon = spawn(process.env.AGENTA_AGENTAD_BIN || join(root, "target/debug/agentad"), { env });
  daemon.stderr.resume();
  const output = createInterface({ input: daemon.stdout });
  const port = await new Promise((resolve, reject) => {
    daemon.once("error", reject);
    daemon.once("exit", (code) => reject(new Error(`Hub exited (${code})`)));
    output.on("line", (line) => {
      if (line.startsWith("AGENTAD_READY ")) resolve(JSON.parse(line.slice(14)).port);
    });
  });
  origin = `http://127.0.0.1:${port}`;
  token = readFileSync(join(home, "auth.token"), "utf8").trim();
}

const request = (path, credential, body) => fetch(origin + path, {
  method: "POST",
  headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
async function rpc(method, params = {}) {
  const { result, error } = await (await request("/rpc", token, {
    id: 1, jsonrpc: "2.0", method, params: { spaceId, ...params },
  })).json();
  assert.ifError(error?.message);
  return result;
}
const snapshot = () => rpc("space.get");
const todoByTitle = async (title) => (await snapshot()).todos.find((todo) => todo.title === title);

function browser(partition) {
  const window = new BrowserWindow({ show: false, width: 1200, height: 850, webPreferences: {
    partition, backgroundThrottling: false,
  } });
  windows.push(window);
  return window;
}
const page = (window, fn, ...args) => window.webContents.executeJavaScript(
  `(${fn})(...${JSON.stringify(args)})`,
);
function find(window, selector, text = "", click = false) {
  return page(window, (selector, text, click) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Missing ${selector} ${text}\n${document.body.innerText}`));
    }, 5000);
    function cleanup() {
      observer.disconnect();
      window.removeEventListener("resize", check);
      clearTimeout(timeout);
    }
    function check() {
      const element = [...document.querySelectorAll(selector)].find((entry) =>
        entry.getClientRects().length && entry.textContent.includes(text) && (!click || !entry.disabled));
      if (!element) return;
      cleanup();
      if (click) {
        element.focus();
        element.click();
      }
      resolve();
    }
    observer.observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true });
    window.addEventListener("resize", check);
    check();
  }), selector, text, click);
}
const click = (window, selector, text) => find(window, selector, text, true);
const input = (window, selector, value) => page(window, (selector, value) => {
  const element = document.querySelector(selector);
  element.focus();
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}, selector, value);
const value = (window, selector) => page(window, (selector) => document.querySelector(selector).value, selector);
const focus = (window) => page(window, () => document.activeElement.id || document.activeElement.name);
const visible = (window, selector) => page(window, (selector) => Boolean(document.querySelector(selector)?.getClientRects().length), selector);
const enabled = (window, selector) => page(window, (selector) => {
  const button = document.querySelector(selector);
  return !button.matches(":disabled") && button.getAttribute("aria-disabled") !== "true";
}, selector);
const refresh = async (window) => {
  await click(window, "#refresh");
  await find(window, "#refresh:enabled");
};
const choose = (window, title) => click(window, "#todos button", title);
const titleField = "[name=title]";
const criteria = "[name=doneWhen]";
const resultField = "[name=result]";
const pass = (id, text) => console.log(`PASS WEB-${id} ${text}`);

async function openEnglish(window, url) {
  await window.loadURL(url.href);
  if ((await page(window, () => document.documentElement.lang)) !== "en") await click(window, "#language");
}

async function joinMember(window, url, name) {
  await openEnglish(window, url);
  await click(window, "#join");
  await find(window, "#identity", name);
}

async function run() {
  app.dock?.hide();
  await start();
  const space = await rpc("space.create", { name: "Portal fixture" });
  spaceId = space.id;
  const primary = (await snapshot()).defaultProjectId;
  const project = await rpc("space.projectCreate", { name: "Release " + "LongProjectName".repeat(10) });
  await rpc("space.projectUpdate", { projectId: project.id, reviewPolicy: "two_person" });
  const invite = async (name, projectId = project.id) => new URL((await rpc("space.invite", { name, projectId })).url);
  const member = browser("member");
  const reviewer = browser("reviewer");
  const link = await invite("Alex <b>guest</b>");
  const secret = link.hash.slice(1);
  const altered = new URL(link);
  altered.searchParams.set("project", primary);
  await joinMember(member, altered, "Alex <b>guest</b> · Member");
  assert.equal(await value(member, "#project"), project.id);
  assert.deepEqual(await page(member, (secret) => [
    location.search + location.hash, document.body.innerText.includes(secret), document.querySelector("#identity b"),
  ], secret), ["", false, null]);
  const response = await fetch(origin + link.pathname);
  assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
  pass("01", "redeemed project takes precedence; identity is plain text and invite is stripped");

  const unused = await invite("Replacement");
  await openEnglish(member, unused);
  await find(member, "#identity", "Alex");
  await find(member, "#replace-identity", "replaces the current member identity");
  await click(member, "#keep-identity");
  assert.equal(await visible(member, "#join"), false);
  assert.ok(!(await snapshot()).members.some(({ name }) => name === "Replacement"));
  pass("02", "existing browser can dismiss a new invitation without consuming it");

  const isolated = browser("used-invite");
  await openEnglish(isolated, link);
  await click(isolated, "#join");
  await find(isolated, "#error", "expired or already been used");
  assert.equal(await visible(isolated, "#join"), false);
  pass("03", "redeemed invitation stops offering a dead-end retry");

  await joinMember(reviewer, await invite("Bea"), "Bea · Member");
  await input(member, "#project", project.id);
  const state = await snapshot();
  const alex = state.members.find(({ name }) => name.startsWith("Alex"));
  const create = (title, doneWhen = "Check it") =>
    rpc("space.todoCreate", { projectId: project.id, title, description: "", doneWhen });
  const parent = await create("Parent fixture");
  const child = await rpc("space.todoCreate", {
    projectId: project.id, parentId: parent.id, title: "Child fixture", description: "", doneWhen: "",
  });
  await rpc("space.todoUpdate", { todoId: parent.id, version: parent.version, assigneeId: alex.id });
  const review = await create("Waiting fixture");
  await rpc("space.todoUpdate", { todoId: review.id, version: review.version, status: "in_review" });
  const manual = await create("Manual fixture", "");
  await refresh(member);
  await choose(member, "Parent fixture");
  await click(member, 'button[data-view="mine"]');
  await input(member, titleField, "Draft title");
  await page(member, () => { window.confirm = () => false; });
  await click(member, "#child-todos button", child.title);
  assert.equal(await value(member, titleField), "Draft title");
  await find(member, 'button[data-view="mine"][aria-pressed=true]');
  await page(member, () => { window.confirm = () => true; });
  await click(member, "#child-todos button", child.title);
  await find(member, "#todo-title", child.title);
  assert.equal(await focus(member), "todo-title");
  pass("04", "declining child navigation keeps both the draft and current sidebar filter");

  await click(member, "#parent-todo", parent.title);
  await click(member, "#new-child");
  assert.equal(await focus(member), "title");
  await click(member, "#cancel");
  assert.equal(await focus(member), "new-child");
  pass("05", "canceling child creation restores focus to its trigger");

  await click(member, "#review-view");
  await click(member, "#new");
  await input(member, titleField, "   ");
  await click(member, "#save");
  await find(member, "#error", "Enter a todo title");
  assert.equal(await focus(member), "title");
  pass("06", "whitespace-only titles show an actionable validation error");
  await input(member, titleField, "Created from review");
  await click(member, "#save");
  await find(member, '#todos button[aria-current=true]', "Created from review");
  assert.equal(await focus(member), "todo-title");
  pass("07", "new todo on the review tab becomes visible and selected in the list");

  await choose(member, manual.title);
  await click(member, "#start");
  await find(member, "#todo-status", "In progress");
  await click(member, "#submit-review");
  await find(member, "#error", "Add acceptance criteria");
  assert.equal(await focus(member), "doneWhen");
  pass("08", "missing submission criteria focuses the field");
  await input(member, criteria, "Verified");
  await input(member, resultField, "Unsaved evidence");
  await click(member, "#save");
  await find(member, "#save:enabled");
  assert.equal(await value(member, resultField), "Unsaved evidence");
  assert.equal((await todoByTitle(manual.title)).result, undefined);
  await click(member, "#submit-review");
  await find(member, "#result", "Unsaved evidence");
  pass("09", "Save retains the unpublished result, which is sent only by Submit for review");

  await refresh(reviewer);
  await choose(reviewer, manual.title);
  await click(reviewer, "#changes");
  await find(reviewer, "#error", "Enter feedback");
  assert.equal(await focus(reviewer), "feedback");
  await input(reviewer, "#feedback", "Add receipt");
  await click(reviewer, "#changes");
  await find(reviewer, "#todo-status", "In progress");
  assert.equal((await todoByTitle(manual.title)).review.feedback, "Add receipt");
  pass("10", "blank return feedback focuses the editor; entered feedback returns the real todo");

  await page(member, () => {
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text) { window.copiedInvite = text; },
    } });
  });
  await click(member, "#agent-invite");
  await find(member, "#notice", "Link copied");
  const agentLink = new URL(await page(member, () => window.copiedInvite));
  assert.equal(agentLink.searchParams.get("project"), project.id);
  const worker = await request(agentLink.pathname, agentLink.hash.slice(1), {
    name: "Offline fixture", projectId: project.id, runtime: "fake",
  });
  assert.ok(worker.ok);
  const registration = await worker.json();
  await refresh(member);
  await click(member, 'button[data-view="all"]');
  await choose(member, manual.title);
  await input(member, "#dispatch-agent", registration.agentId);
  await input(member, titleField, manual.title + " edit");
  await input(member, titleField, manual.title);
  assert.equal(await enabled(member, "#send"), false);
  await find(member, "#dispatch-help", "offline");
  pass("11", "real registered offline agent stays undispatchable when edits are reverted");

  const workerCall = (operation) => request(link.pathname + "/worker", registration.credential,
    { operation });
  assert.ok((await workerCall("heartbeat")).ok);
  await refresh(member);
  await choose(member, child.title);
  await find(member, "#dispatch-help", "Add and save acceptance criteria");
  assert.equal(await enabled(member, "#send"), false);
  pass("12", "dispatch explains missing saved criteria when an agent is online");

  // Fail only the read after a real write, then let Refresh reach the Hub.
  await page(member, () => {
    const fetchReal = window.fetch.bind(window);
    let saved = false;
    window.fetch = async (url, options) => {
      const method = JSON.parse(options.body).method;
      if (saved && method === "space.get") return new Response(null, { status: 503 });
      const response = await fetchReal(url, options);
      if (method === "space.todoCreate" && response.ok) saved = true;
      return response;
    };
    window.restoreFetch = () => { window.fetch = fetchReal; };
  });
  await click(member, "#new");
  await input(member, titleField, "Saved before read failure");
  await click(member, "#save");
  await find(member, "#notice", "Changes were saved");
  assert.equal((await snapshot()).todos.filter(({ title }) => title === "Saved before read failure").length, 1);
  await page(member, () => window.restoreFetch());
  await refresh(member);
  await find(member, "#todo-title", "Saved before read failure");
  pass("13", "real create followed by a failed read reports success and refreshes without duplicating");

  await choose(member, child.title);
  await input(member, titleField, "Keep through archive");
  await rpc("space.projectUpdate", { projectId: project.id, archived: true });
  await refresh(member);
  await find(member, "#version-message", "You can copy your draft");
  assert.equal(await value(member, titleField), "Keep through archive");
  assert.equal(await enabled(member, "#save"), false);
  assert.equal(await visible(member, "#agent-recopy"), false);
  await rpc("space.projectUpdate", { projectId: project.id, archived: false });
  await refresh(member);
  assert.equal(await value(member, titleField), "Keep through archive");
  assert.equal(await enabled(member, "#save"), true);
  assert.equal(await visible(member, "#agent-recopy"), false);
  pass("14", "archive keeps a copyable draft; restore unlocks it and the invalidated invite stays hidden");

  await input(member, titleField, child.title);
  const toReview = await create("Revoked contributor");
  await refresh(member);
  await choose(member, toReview.title);
  await click(member, "#start");
  await find(member, "#todo-status", "In progress");
  await click(member, "#submit-review");
  await find(member, "#todo-status", "In review");
  await refresh(reviewer);
  await choose(reviewer, manual.title);
  await input(reviewer, "select[name=assignee]", alex.id);
  await rpc("space.memberRevoke", { memberId: alex.id });
  await click(reviewer, "#save");
  await find(reviewer, "#error", "assignee lost access");
  await input(reviewer, "select[name=assignee]", "");
  await click(reviewer, "#save");
  await find(reviewer, "#save:enabled");
  assert.equal((await todoByTitle(manual.title)).assigneeId, undefined);
  pass("17", "Hub rejects a recently revoked assignee with a specific message and permits correction without refresh");
  await refresh(reviewer);
  await choose(reviewer, toReview.title);
  await find(reviewer, "#own-submission", "submitter’s access was revoked");
  assert.equal(await visible(reviewer, "#approve"), false);
  pass("15", "review controls respect the Hub restriction on revoked contributors");
  await choose(reviewer, parent.title);
  await find(reviewer, '#todos button[aria-current=true] .row-owner', "Revoked");
  assert.match(await page(reviewer, () => document.querySelector("select[name=assignee] option:checked").text), /Revoked/);
  pass("16", "revoked assignee is identified in both the list and assignee picker");
  await click(member, "#refresh");
  await find(member, "#error", "credential is invalid");
  assert.equal(await visible(member, "#board"), false);
  assert.equal(await page(member, () => localStorage.getItem("agenta:space:member:" + location.pathname)), null);

  const conflict = await create("Concurrent edit");
  await refresh(reviewer);
  await choose(reviewer, conflict.title);
  await input(reviewer, titleField, "Local draft");
  await rpc("space.todoUpdate", { todoId: conflict.id, version: conflict.version, title: "Remote edit" });
  await click(reviewer, "#save");
  await find(reviewer, "#error", "space has changed");
  assert.equal(await value(reviewer, titleField), "Local draft");
  await refresh(reviewer);
  await click(reviewer, "#load-version");
  await find(reviewer, "#todo-title", "Remote edit");
  console.log("PASS version conflict keeps the draft until the user loads the latest version");

  // Zoom to a mobile CSS viewport while keeping the Electron frame at its OS minimum size.
  await Promise.all(Array.from({ length: 16 }, (_, i) => create(`Mobile row ${i}`)));
  await refresh(reviewer);
  reviewer.setContentSize(700, 800);
  reviewer.webContents.setZoomFactor(2.2);
  await find(reviewer, "#back-to-list");
  await click(reviewer, "#back-to-list");
  assert.equal(await focus(reviewer), "todo-list-heading");
  const layout = await page(reviewer, () => {
    const list = document.querySelector("#todos");
    return { width: innerWidth, pageWidth: document.documentElement.scrollWidth,
      listHeight: list.clientHeight, listContent: list.scrollHeight };
  });
  assert.ok(layout.width <= 340 && layout.pageWidth <= layout.width + 1, JSON.stringify(layout));
  assert.ok(layout.listHeight < layout.listContent, JSON.stringify(layout));
  pass("18", "mobile viewport fits a long project name, bounds the list and returns focus from details");
}

app.whenReady().then(run).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  for (const window of windows) window.destroy();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    await new Promise((resolve) => {
      daemon.once("close", resolve);
      daemon.kill();
    });
  }
  rmSync(profile, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
