const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-session-removal-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  process.env.NODE_ENV = "production";
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root, logLevel: "error", build: { outDir },
    plugins: [{
      name: "session-removal-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/sessionRemoval.fixture.tsx"),
      },
    }],
  });
  const win = new BrowserWindow({ show: false, width: 900, height: 640, webPreferences: { backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 160; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail("Expected " + fn + " " + JSON.stringify(args) + "\n" + errors.join("\n"));
    };
    const hasSession = (id) => page((id) => Boolean(document.querySelector(`#sessions [data-session="${id}"]`)), id);
    const hasEvents = (id) => page((id) => Boolean(document.querySelector(`#events [data-events="${id}"]`)), id);
    const bootstrapCount = () => page(() => window.sessionRemovalFixture.calls
      .filter((entry) => entry.method === "app.bootstrap").length);

    await until(() => document.querySelector("#connection")?.textContent === "online");
    await until(() => document.querySelectorAll("#sessions [data-session]").length === 2);
    assert.equal(await hasSession("s1"), true);
    assert.equal(await hasSession("s2"), true);
    assert.equal(await bootstrapCount(), 1);

    await page(() => window.sessionRemovalFixture.loadEvents("s1"));
    await until(() => document.querySelector('#events [data-events="s1"]')?.textContent === "2");
    await until(() => document.querySelector("#history-start")?.textContent.includes('"s1"'));
    console.log("PASS initial sessions and history cache load");

    // Hold a snapshot from before deletion, remove the session, then release
    // the stale snapshot: the removed session must not come back.
    await page(() => { window.sessionRemovalFixture.holdBootstrap = true; });
    await page(() => { window.sessionRemovalFixture.refreshPromise = window.sessionRemovalFixture.refresh(); });
    await until(() => Boolean(window.sessionRemovalFixture.pendingBootstrap));
    assert.equal(await bootstrapCount(), 2);
    await page(() => window.sessionRemovalFixture.emit({ type: "sessionRemoved", id: "s1" }));
    await until(() => !document.querySelector('#sessions [data-session="s1"]'));
    await until(() => !document.querySelector('#events [data-events="s1"]'));
    await until(() => !document.querySelector("#history-start")?.textContent.includes('"s1"'));
    assert.equal(await hasSession("s2"), true);
    assert.equal(await bootstrapCount(), 2, "sessionRemoved must not trigger a bootstrap request");
    await page(() => {
      const release = window.sessionRemovalFixture.pendingBootstrap;
      window.sessionRemovalFixture.pendingBootstrap = null;
      release();
    });
    await page(() => window.sessionRemovalFixture.refreshPromise);
    await delay(20);
    assert.equal(await hasSession("s1"), false, "Stale in-flight bootstrap must not restore a removed session");
    assert.equal(await hasEvents("s1"), false, "Stale bootstrap must not restore removed event cache");
    console.log("PASS sessionRemoved removes session and cache; stale snapshot cannot restore it");

    // An in-flight history response for a removed session must be ignored.
    await page(() => {
      window.sessionRemovalFixture.holdEvents = "s2";
      window.sessionRemovalFixture.eventsPromise = window.sessionRemovalFixture.loadEvents("s2");
    });
    await until(() => Boolean(window.sessionRemovalFixture.pendingEvents));
    await page(() => window.sessionRemovalFixture.emit({ type: "sessionRemoved", id: "s2" }));
    await until(() => !document.querySelector('#sessions [data-session="s2"]'));
    await page(() => {
      const release = window.sessionRemovalFixture.pendingEvents;
      window.sessionRemovalFixture.pendingEvents = null;
      release();
    });
    await page(() => window.sessionRemovalFixture.eventsPromise);
    await delay(20);
    assert.equal(await hasSession("s2"), false, "Stale history response must not restore a removed session");
    assert.equal(await hasEvents("s2"), false, "Stale history response must not restore removed events");
    assert.equal(await page(() => document.querySelector("#history-start").textContent.includes('"s2"')), false);
    console.log("PASS in-flight history response cannot restore a removed session");

    // A direct RPC deletion still relies on the incremental event only.
    await page(() => window.sessionRemovalFixture.emit({
      type: "sessionUpserted",
      session: {
        id: "s3", title: "Third session", todoId: null, agentId: "fake", groupId: null, membershipId: null,
        workspaceId: null, worktreePath: null, branch: null, runtime: "fake", model: "fake-smart",
        effort: "medium", nativeSessionId: null, turnId: null, pendingApproval: null, unread: false,
        eventCount: 1, status: "waiting_input", updatedAt: "2026-12-04T08:00:00Z",
        createdAt: "2026-12-04T08:00:00Z", lastEventAt: null, defaultApprovalReviewer: "user",
      },
    }));
    await until(() => Boolean(document.querySelector('#sessions [data-session="s3"]')));
    await page(() => window.sessionRemovalFixture.rpc("session.delete", { sessionId: "s3" }));
    await until(() => !document.querySelector('#sessions [data-session="s3"]'));
    assert.equal(await bootstrapCount(), 2, "Deleting a session must not refetch the full snapshot");
    assert.deepEqual(await page(() => window.sessionRemovalFixture.unexpected), []);
    assert.deepEqual(errors, []);
    console.log("PASS incremental session deletion without bootstrap refresh");
  } finally {
    win.destroy();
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
