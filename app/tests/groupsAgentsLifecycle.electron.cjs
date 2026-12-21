const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-groups-agents-lifecycle-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  process.env.NODE_ENV = "production";
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root,
    logLevel: "error",
    build: { outDir },
    plugins: [{
      name: "groups-agents-lifecycle-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/groupsAgentsLifecycle.fixture.tsx"),
      },
    }],
  });
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 860,
    webPreferences: { backgroundThrottling: false },
  });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 240; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n${errors.join("\n")}`);
    };
    const frame = () => page(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const find = async (selector, label, click = false) => {
      for (let attempt = 0; attempt < 240; attempt += 1) {
        const found = await page((selector, label, click) => {
          const element = [...document.querySelectorAll(selector)].find((entry) =>
            entry.getClientRects().length && !entry.matches(":disabled") &&
            (!label || entry.textContent.includes(label) || entry.getAttribute("aria-label") === label));
          if (!element) return false;
          if (click) element.click();
          return true;
        }, selector, label, click);
        if (found) return;
        await delay(15);
      }
      assert.fail(`Missing ${selector} ${label}\n${await page(() => document.body.innerText)}`);
    };
    const click = (selector, label) => find(selector, label, true);
    const present = (selector) => page((selector) => Boolean(document.querySelector(selector)), selector);
    const text = (selector) => page((selector) => document.querySelector(selector)?.textContent.trim() ?? null, selector);
    const bodyText = (selector = "body") => page((selector) => document.querySelector(selector)?.innerText ?? "", selector);
    const calls = (method) => page((method) => window.lifecycleFixture.calls
      .filter((entry) => entry.method === method).map((entry) => entry.params), method);
    const state = () => page(() => JSON.parse(JSON.stringify(window.lifecycleFixture.snapshot)));
    const hasWorker = (id) => page((id) => window.lifecycleFixture.hasWorkerBinding(id), id);
    const input = async (selector, value) => {
      await until((selector) => Boolean(document.querySelector(selector)), selector);
      await page((selector, value) => {
        const element = document.querySelector(selector);
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }, selector, value);
    };
    const modalClosed = () => until(() => !document.querySelector(".modal-backdrop"));
    const waitImpact = () => until(() => Boolean(document.querySelector(".entity-removal-data")));
    const rects = (selector) => page((selector) => [...document.querySelectorAll(selector)].map((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
    }), selector);
    const verify = (name) => console.log(`PASS ${name}`);

    await find(".side-settings");
    await click(".side-settings");
    await click(".settings-nav-item", "Agent 库");
    await find(".settings-heading h1", "Agent 库");
    await find(".settings-entity-panel");

    const panel = await page(() => {
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      const panel = document.querySelector(".settings-entity-panel");
      const list = panel.querySelector(".settings-entity-list");
      const detail = panel.querySelector(".settings-entity-detail");
      const rows = [...list.querySelectorAll(":scope > li > .settings-entity-row")];
      return {
        panel: box(panel),
        list: box(list),
        detail: box(detail),
        rows: rows.map(box),
        listOverflow: list.scrollWidth - list.clientWidth,
        detailOverflow: detail.scrollWidth - detail.clientWidth,
      };
    });
    assert.ok(panel.list.right <= panel.detail.left + 1, "Entity list and detail sit side by side");
    assert.ok(panel.detail.width >= 420, `Detail pane keeps usable width: ${panel.detail.width}`);
    assert.ok(panel.rows.length >= 5 && panel.rows.every((row) =>
      Math.abs(row.left - panel.rows[0].left) < 1 && Math.abs(row.width - panel.rows[0].width) < 1),
    "Active rows align to one list column");
    assert.equal(panel.listOverflow, 0, "Agent list has no horizontal overflow");
    assert.equal(panel.detailOverflow, 0, "Agent detail has no horizontal overflow");
    verify("agent library list/detail geometry");

    await find(".settings-entity-archived-toggle", "已归档 Agent（1）");
    assert.equal(await present(".settings-entity-archived-list"), false, "Archived agents are folded by default");
    await click(".settings-entity-archived-toggle", "已归档 Agent（1）");
    await find(".settings-entity-archived-list .settings-entity-row", "旧助手");
    await find(".settings-entity-archived-list .settings-entity-row", "已归档");
    const archivedGeometry = await page(() => {
      const list = document.querySelector(".settings-entity-list");
      const toggle = document.querySelector(".settings-entity-archived-toggle");
      const active = document.querySelector(".settings-entity-list > li > .settings-entity-row");
      const archived = document.querySelector(".settings-entity-archived-list .settings-entity-row");
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
      };
      return { list: box(list), toggle: box(toggle), active: box(active), archived: box(archived) };
    });
    assert.ok(archivedGeometry.toggle.bottom <= archivedGeometry.list.bottom + 1, "Archived section stays inside list bounds");
    assert.ok(Math.abs(archivedGeometry.active.left - archivedGeometry.archived.left) < 1 &&
      Math.abs(archivedGeometry.active.width - archivedGeometry.archived.width) < 1, "Archived rows align with active rows");
    await click(".settings-entity-archived-toggle", "已归档 Agent（1）");
    await until(() => !document.querySelector(".settings-entity-archived-list"));
    verify("agent archive fold expands and collapses with aligned rows");

    await click(".settings-entity-row", "评审员");
    await find(".settings-entity-heading h2", "评审员");
    await click(".group-link", "研发组");
    await find(".settings-nav-item[aria-current=page]", "小组");
    await find(".settings-entity-heading h2", "研发组");
    await find(".settings-entity-row[aria-pressed=true]", "研发组");
    verify("agent group link jumps to selected group in settings");

    await click(".settings-nav-item", "Agent 库");
    await find(".settings-heading h1", "Agent 库");
    await click(".settings-entity-row", "评审员");
    await find(".settings-entity-heading h2", "评审员");
    const memberRow = '.settings-member[data-group-id="group-dev"]';
    await find(`${memberRow} .group-link`, "研发组");
    await click(`${memberRow} button`, "改职责");
    await input(`${memberRow} .member-duty-edit input`, "核心审查");
    await click(`${memberRow} .member-duty-edit button`, "保存");
    await find(`${memberRow} .settings-row-meta`, "核心审查");
    assert.deepEqual((await calls("membership.update")).at(-1), { membershipId: "mem-reviewer-dev", duty: "核心审查" });
    const memberGeometry = await page((memberRow) => {
      const row = document.querySelector(memberRow);
      const actions = row.querySelector(".settings-member-actions");
      const buttons = [...actions.querySelectorAll("button")];
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      return {
        row: box(row),
        actions: box(actions),
        buttons: buttons.map(box),
        rowOverflow: row.scrollWidth - row.clientWidth,
      };
    }, memberRow);
    assert.equal(memberGeometry.rowOverflow, 0, "Agent group row has no horizontal overflow");
    assert.ok(memberGeometry.actions.right <= memberGeometry.row.right + 1, "Agent group row actions stay within the row");
    assert.ok(memberGeometry.buttons.every((button) => Math.abs(button.top - memberGeometry.buttons[0].top) < 2),
      "Agent group row action buttons align on one line");
    await click(`${memberRow} button`, "退出小组");
    await until((memberRow) => !document.querySelector(memberRow), memberRow);
    assert.deepEqual((await calls("group.removeMember")).at(-1), { groupId: "group-dev", agentId: "agent-reviewer" });
    let snap = await state();
    assert.equal(snap.memberships.some((entry) => entry.id === "mem-reviewer-dev"), false);
    verify("agent inline duty editing, group exit and row geometry");

    await click(".settings-entity-row", "构建者");
    await find(".settings-entity-heading h2", "构建者");
    const headerGeometry = await page(() => {
      const heading = document.querySelector(".settings-entity-heading");
      const actions = heading.querySelector(".settings-entity-actions");
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      return {
        heading: box(heading),
        actions: box(actions),
        buttons: [...actions.querySelectorAll("button")].map(box),
        overflow: heading.scrollWidth - heading.clientWidth,
      };
    });
    assert.equal(headerGeometry.overflow, 0, "Agent header has no horizontal overflow");
    assert.equal(headerGeometry.buttons.length, 2);
    assert.ok(headerGeometry.actions.right <= headerGeometry.heading.right - 12);
    assert.ok(headerGeometry.buttons.every((button) => button.width > 0 && button.height >= 26 &&
      Math.abs(button.top - headerGeometry.buttons[0].top) < 2), "Copy and edit buttons align in the heading");
    await click(".settings-entity-actions button", "复制");
    await find(".settings-entity-heading h2", "构建者 副本");
    assert.deepEqual((await calls("agent.clone")).at(-1), { agentId: "agent-builder" });
    snap = await state();
    const clonedAgent = snap.agents.find((entry) => entry.name === "构建者 副本");
    assert.ok(clonedAgent, "Cloned agent exists");
    assert.equal(clonedAgent.bot, null, "Agent clone strips the bot binding");
    assert.equal(await hasWorker(clonedAgent.id), false, "Agent clone strips the space worker binding");
    assert.ok(snap.agents.find((entry) => entry.id === "agent-builder").bot, "Source agent keeps its bot binding");
    verify("agent clone, bot/worker binding isolation and header geometry");

    await click(".settings-entity-footer button", "归档 Agent");
    await find('[role="dialog"] h2', "归档 Agent「构建者 副本」");
    await waitImpact();
    await until(() => {
      const button = document.querySelector(".entity-removal-archive");
      return Boolean(button && !button.disabled);
    });
    assert.match(await bodyText(".entity-removal-recommend"), /保留所有历史，随时恢复/);
    await click(".entity-removal-archive");
    await modalClosed();
    await find(".settings-entity-archived-toggle", "已归档 Agent（2）");
    await find(".settings-entity-archived-list .settings-entity-row", "构建者 副本");
    await find(".settings-entity-heading h2", "已归档");
    assert.deepEqual((await calls("agent.setArchived")).at(-1), { agentId: clonedAgent.id, archived: true });
    snap = await state();
    assert.equal(snap.agents.find((entry) => entry.id === clonedAgent.id).archived, true);
    await click(".settings-entity-footer button", "恢复 Agent");
    await until(() => !document.querySelector(".entity-archived-chip"));
    await until(() => document.querySelector(".settings-entity-archived-toggle")?.textContent.includes("已归档 Agent（1）"));
    assert.deepEqual((await calls("agent.setArchived")).at(-1), { agentId: clonedAgent.id, archived: false });
    snap = await state();
    assert.equal(snap.agents.find((entry) => entry.id === clonedAgent.id).archived, false);
    verify("agent archive and restore fold round trip");

    await click('.settings-entity-row[data-agent-id="agent-assistant"]');
    await find(".settings-entity-heading h2", "助手");
    await click(".settings-entity-delete");
    await find('[role="dialog"] h2', "删除 Agent「助手」");
    await waitImpact();
    const agentImpactText = await bodyText('[role="dialog"]');
    for (const expected of [
      "全局默认 Agent：归档或删除后会清空默认 Agent 设置。",
      "路由 Agent：归档或删除后会清空路由 Agent 设置。",
      "继任组长",
      "研发组",
      "历史项目组",
      "已归档小组仅永久删除时需要继任",
      "1 个 · 删除后解绑，归档保留",
      "个人待办",
      "已绑定（克隆不会复制）",
      "已绑定（仅提示，克隆不会复制）",
      "助手历史对话",
      "等你输入",
      "归档这 1 条静止会话并继续",
    ]) {
      assert.ok(agentImpactText.includes(expected), `Agent removal preview should include ${expected}\n${agentImpactText}`);
    }
    const leadSelect = 'select[aria-label="选择「研发组」的继任组长"]';
    const legacySelect = 'select[aria-label="选择「历史项目组」的继任组长"]';
    assert.equal(await page((selector) => document.querySelector(selector)?.disabled, ".entity-removal-delete"), true,
      "Missing replacement lead blocks deletion");
    assert.equal(await page(() => document.querySelector(".entity-removal-archive")?.disabled), true,
      "Missing replacement lead blocks archiving too");
    assert.equal(await page(() => document.querySelector(".entity-removal-check input")?.checked), true,
      "Idle sessions are pre-checked for one-step archive + delete");
    const modalGeometry = await page(() => {
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      const modal = document.querySelector(".modal");
      const body = modal.querySelector(".modal-body");
      const footer = modal.querySelector(".modal-foot");
      const replacement = modal.querySelector(".entity-removal-replacement-row");
      const session = modal.querySelector(".entity-removal-session");
      return {
        modal: box(modal),
        body: box(body),
        footer: box(footer),
        replacement: box(replacement),
        session: box(session),
        buttons: [...footer.querySelectorAll("button")].map(box),
        modalOverflow: modal.scrollWidth - modal.clientWidth,
        bodyOverflow: body.scrollWidth - body.clientWidth,
        bodyScrollable: body.scrollHeight > body.clientHeight,
        innerWidth,
        innerHeight,
      };
    });
    assert.ok(modalGeometry.modal.left >= 0 && modalGeometry.modal.top >= 0 &&
      modalGeometry.modal.right <= modalGeometry.innerWidth && modalGeometry.modal.bottom <= modalGeometry.innerHeight,
    "Removal modal stays within the viewport");
    assert.ok(modalGeometry.footer.top >= modalGeometry.body.top &&
      modalGeometry.footer.bottom <= modalGeometry.modal.bottom + 1, "Modal footer is visible inside the dialog");
    assert.equal(modalGeometry.modalOverflow, 0);
    assert.equal(modalGeometry.bodyOverflow, 0);
    assert.ok(modalGeometry.replacement.right <= modalGeometry.body.right &&
      modalGeometry.session.right <= modalGeometry.body.right, "Modal rows stay within body width");
    assert.ok(modalGeometry.buttons.every((button) => button.left >= modalGeometry.footer.left - 1 &&
      button.right <= modalGeometry.footer.right + 1 && button.bottom <= modalGeometry.footer.bottom + 1),
    "Modal footer actions stay inside the footer");
    win.setContentSize(1280, 620);
    await frame();
    const compactGeometry = await page(() => {
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      const modal = document.querySelector(".modal");
      const body = modal.querySelector(".modal-body");
      const footer = modal.querySelector(".modal-foot");
      return {
        modal: box(modal), body: box(body), footer: box(footer),
        scrollable: body.scrollHeight > body.clientHeight,
        innerHeight,
      };
    });
    assert.ok(compactGeometry.modal.top >= 0 && compactGeometry.modal.bottom <= compactGeometry.innerHeight,
      "Tall modal stays inside compact viewport");
    assert.ok(compactGeometry.footer.bottom <= compactGeometry.innerHeight &&
      compactGeometry.footer.top >= compactGeometry.body.bottom - 1,
    "Footer remains visible while the modal body scrolls");
    assert.equal(compactGeometry.scrollable, true, "Long removal preview scrolls inside the body");
    win.setContentSize(1280, 860);
    await frame();
    verify("agent removal preview content and modal geometry at full/compact heights");

    await input(leadSelect, "agent-spare");
    await until(() => document.querySelector(".entity-removal-archive")?.disabled === false);
    assert.equal(await page(() => document.querySelector(".entity-removal-delete")?.disabled), true,
      "Permanent deletion still requires a replacement for archived leading groups");
    await find(".entity-removal-blocked", "永久删除前还需为已归档的组长小组选择继任组长");
    await input(legacySelect, "agent-reviewer");
    await until(() => document.querySelector(".entity-removal-delete")?.disabled === false);
    await click(".entity-removal-check input");
    await until(() => document.querySelector(".entity-removal-delete")?.disabled === true);
    await find(".entity-removal-blocked", "永久删除前需先勾选归档这 1 条静止会话");
    await click(".entity-removal-check input");
    await until(() => document.querySelector(".entity-removal-delete")?.disabled === false);
    verify("archived leading groups are excluded for archive, required for delete; idle archive and worker hint semantics");

    await page(() => {
      const row = [...document.querySelectorAll(".entity-removal-session")]
        .find((entry) => entry.textContent.includes("助手历史对话"));
      row.click();
    });
    await modalClosed();
    await find(".conversation-item[aria-current=true]", "助手历史对话");
    assert.equal(await present(".settings-page-scroll"), false);
    verify("blocking/idle session row jumps to the conversation");

    await click(".side-settings");
    await click(".settings-nav-item", "Agent 库");
    await find(".settings-entity-panel");
    await click('.settings-entity-row[data-agent-id="agent-assistant"]');
    await find(".settings-entity-heading h2", "助手");
    await click(".settings-entity-delete");
    await find('[role="dialog"] h2', "删除 Agent「助手」");
    await waitImpact();
    await input(leadSelect, "agent-spare");
    await input(legacySelect, "agent-reviewer");
    await until(() => document.querySelector(".entity-removal-delete")?.disabled === false);
    await click(".entity-removal-delete");
    await modalClosed();
    await until(() => !document.querySelector('.settings-entity-row[data-agent-id="agent-assistant"]'));
    assert.deepEqual((await calls("agent.delete")).at(-1), {
      agentId: "agent-assistant",
      archiveIdleSessions: true,
      replacementLeadByGroup: { "group-dev": "agent-spare", "group-legacy": "agent-reviewer" },
    });
    snap = await state();
    assert.equal(snap.agents.some((entry) => entry.id === "agent-assistant"), false);
    assert.equal(snap.groups.find((entry) => entry.id === "group-dev").leadAgentId, "agent-spare");
    assert.equal(snap.groups.find((entry) => entry.id === "group-legacy").leadAgentId, "agent-reviewer");
    assert.equal(snap.memberships.find((entry) => entry.groupId === "group-dev" && entry.agentId === "agent-spare").role, "lead");
    const archivedSession = snap.sessions.find((entry) => entry.id === "session-idle-agent");
    assert.equal(archivedSession.status, "archived");
    assert.equal(archivedSession.agentNameSnapshot, "助手");
    assert.equal(archivedSession.agentColorSnapshot, "#0a84ff");
    assert.equal(archivedSession.groupNameSnapshot, "研发组");
    assert.equal(snap.todos.find((entry) => entry.id === "todo-ops").assigneeAgentId, null);
    assert.equal(snap.projects.find((entry) => entry.id === "project-personal").defaultAgentId, null);
    assert.equal(snap.settings.defaultAgentId, null);
    assert.equal(snap.settings.routerAgentId, null);
    assert.equal(snap.routines.length, 0);
    assert.equal(snap.memories.some((entry) => entry.scope === "agent" && entry.scopeId === "agent-assistant"), false);
    assert.equal(snap.memories.some((entry) => entry.id === "memory-group"), true);
    assert.equal(snap.memories.some((entry) => entry.id === "memory-mixed"), true);
    assert.equal(await hasWorker("agent-assistant"), false);
    verify("agent delete archives idle sessions, hands over lead and preserves history snapshots");

    await click(".settings-entity-row", "值班助手");
    await find(".settings-entity-heading h2", "值班助手");
    await click(".settings-entity-delete");
    await find('[role="dialog"] h2', "删除 Agent「值班助手」");
    await waitImpact();
    const runningAgentText = await bodyText('[role="dialog"]');
    assert.ok(runningAgentText.includes("运行中的发布核对"), "Running session is listed");
    assert.ok(runningAgentText.includes("有 1 条运行中的会话"), "Running session blocks deletion");
    assert.ok(runningAgentText.includes("协作空间 Worker 正在执行任务"), "Active worker blocks deletion");
    assert.ok(runningAgentText.includes("正在执行任务（需先等待结束）"), "Worker binding shows running state");
    assert.equal(await page(() => document.querySelector(".entity-removal-delete")?.disabled), true);
    assert.equal(await page(() => document.querySelector(".entity-removal-archive")?.disabled), true);
    await click('[role="dialog"] .modal-foot button', "取消");
    await modalClosed();
    verify("running sessions and active workers hard-block archive and delete");

    await click(".settings-nav-item", "小组");
    await find(".settings-heading h1", "小组");
    await click(".settings-entity-row", "混合评测组");
    await find(".settings-entity-heading h2", "混合评测组");
    await click(".settings-entity-actions button", "编辑");
    await find('[role="dialog"] h2', "编辑小组");
    const leadOptions = await page(() => Array.from(
      document.querySelectorAll('[role="dialog"] select[aria-labelledby="group-lead-label"] option'),
      (option) => option.value,
    ));
    assert.ok(leadOptions.includes("agent-builder"));
    assert.ok(!leadOptions.includes("agent-archived"));
    await click('[role="dialog"] .modal-foot button', "取消");
    await modalClosed();
    verify("full group editor only offers active Agents");
    const membersHeader = await page(() => {
      const heading = document.querySelector(".settings-block-heading");
      const title = heading.querySelector("h3");
      const select = heading.querySelector(".member-add-select");
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      return {
        heading: box(heading), title: box(title), select: box(select),
        overflow: heading.scrollWidth - heading.clientWidth,
      };
    });
    assert.equal(membersHeader.overflow, 0, "Members heading has no horizontal overflow");
    assert.ok(membersHeader.select.right <= membersHeader.heading.right + 1 &&
      membersHeader.select.left >= membersHeader.title.right, "Add-member selector sits at the block heading right edge");
    await input('select[aria-label="添加成员"]', "agent-builder");
    await find('.settings-member[data-agent-id="agent-builder"]', "构建者");
    assert.deepEqual((await calls("group.addMember")).at(-1), { groupId: "group-mixed", agentId: "agent-builder" });
    const groupMemberRow = '.settings-member[data-agent-id="agent-builder"]';
    const groupRowGeometry = await page((rowSelector) => {
      const row = document.querySelector(rowSelector);
      const actions = row.querySelector(".settings-member-actions");
      const buttons = [...actions.querySelectorAll("button")];
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      return {
        row: box(row), actions: box(actions), buttons: buttons.map(box),
        labels: buttons.map((button) => button.textContent.trim()),
        rowOverflow: row.scrollWidth - row.clientWidth,
      };
    }, groupMemberRow);
    assert.deepEqual(groupRowGeometry.labels, ["改职责", "设为组长", "移出"]);
    assert.equal(groupRowGeometry.rowOverflow, 0, "Group member row has no horizontal overflow");
    assert.ok(groupRowGeometry.actions.right <= groupRowGeometry.row.right + 1);
    assert.ok(groupRowGeometry.buttons.every((button) => Math.abs(button.top - groupRowGeometry.buttons[0].top) < 2),
      "Group member action buttons align in one row");
    await click(`${groupMemberRow} button`, "改职责");
    await input(`${groupMemberRow} .member-duty-edit input`, "发布验收");
    await click(`${groupMemberRow} .member-duty-edit button`, "保存");
    await find(`${groupMemberRow} .settings-row-meta`, "发布验收");
    snap = await state();
    assert.equal(snap.memberships.find((entry) => entry.groupId === "group-mixed" && entry.agentId === "agent-builder").duty, "发布验收");
    await click(`${groupMemberRow} button`, "设为组长");
    await until(() => window.lifecycleFixture.snapshot.groups.find((entry) => entry.id === "group-mixed").leadAgentId === "agent-builder");
    await find(`${groupMemberRow} .chip`, "组长");
    assert.deepEqual((await calls("group.setLead")).at(-1), { groupId: "group-mixed", agentId: "agent-builder" });
    assert.equal(await page((selector) => [...document.querySelectorAll(selector + " button")].some((button) => button.textContent.includes("移出")), groupMemberRow), false);
    const spareRow = '.settings-member[data-agent-id="agent-spare"]';
    await click(`${spareRow} button`, "移出");
    await until((selector) => !document.querySelector(selector), spareRow);
    assert.deepEqual((await calls("group.removeMember")).at(-1), { groupId: "group-mixed", agentId: "agent-spare" });
    snap = await state();
    assert.equal(snap.memberships.some((entry) => entry.groupId === "group-mixed" && entry.agentId === "agent-spare"), false);
    verify("group inline add, duty edit, set lead and remove with row geometry");

    await click(".settings-entity-delete");
    await find('[role="dialog"] h2', "删除小组「混合评测组」");
    await waitImpact();
    const groupImpactText = await bodyText('[role="dialog"]');
    for (const expected of [
      "1 个 · 删除后解绑，归档保留",
      "历史评测对话",
      "已打断",
      "归档这 1 条静止会话并继续",
    ]) {
      assert.ok(groupImpactText.includes(expected), `Group removal preview should include ${expected}\n${groupImpactText}`);
    }
    assert.equal(await page(() => document.querySelector(".entity-removal-delete")?.disabled), false);
    await click(".entity-removal-delete");
    await modalClosed();
    await until(() => ![...document.querySelectorAll(".settings-entity-list > li > .settings-entity-row")]
      .some((entry) => entry.textContent.includes("混合评测组")));
    assert.deepEqual((await calls("group.delete")).at(-1), { groupId: "group-mixed", archiveIdleSessions: true });
    snap = await state();
    assert.equal(snap.groups.some((entry) => entry.id === "group-mixed"), false);
    const groupIdleSession = snap.sessions.find((entry) => entry.id === "session-idle-group");
    assert.equal(groupIdleSession.status, "archived");
    assert.equal(groupIdleSession.groupId, null);
    assert.equal(groupIdleSession.groupNameSnapshot, "混合评测组");
    assert.equal(groupIdleSession.agentNameSnapshot, "评审员");
    assert.equal(snap.todos.find((entry) => entry.id === "todo-eval").groupId, null);
    assert.equal(snap.memories.some((entry) => entry.scope === "group" && entry.scopeId === "group-mixed"), false);
    assert.equal(snap.memories.some((entry) => entry.id === "memory-group"), true);
    verify("group delete archives idle conversations, unbinds active Todos and clears scoped memories in one step");

    await click(".settings-entity-row", "研发组");
    await find(".settings-entity-heading h2", "研发组");
    await click(".settings-entity-actions button", "复制");
    await find(".settings-entity-heading h2", "研发组 副本");
    assert.deepEqual((await calls("group.clone")).at(-1), { groupId: "group-dev" });
    snap = await state();
    const clonedGroup = snap.groups.find((entry) => entry.name === "研发组 副本");
    assert.ok(clonedGroup, "Cloned group exists");
    assert.equal(snap.memberships.some((entry) => entry.groupId === clonedGroup.id && entry.agentId === "agent-spare" && entry.role === "lead"), true);
    await click(".settings-entity-row", "研发组");
    await find(".settings-entity-heading h2", "研发组");
    await click(".settings-entity-footer button", "归档小组");
    await find('[role="dialog"] h2', "归档小组「研发组」");
    await waitImpact();
    assert.match(await bodyText('[role="dialog"]'), /全局默认小组：归档或删除后会清空默认小组设置。/);
    await click(".entity-removal-archive");
    await modalClosed();
    await find(".settings-entity-archived-toggle", "已归档小组（3）");
    await find(".settings-entity-archived-list .settings-entity-row", "研发组");
    assert.deepEqual((await calls("group.setArchived")).at(-1), { groupId: "group-dev", archived: true });
    snap = await state();
    assert.equal(snap.groups.find((entry) => entry.id === "group-dev").archived, true);
    assert.equal(snap.settings.defaultGroupId, null);
    assert.equal(snap.projects.find((entry) => entry.id === "project-personal").defaultGroupId, null);
    assert.equal(snap.workspaces.find((entry) => entry.id === "ws-repo").defaultGroupId, null);
    assert.equal(snap.router.rules.some((rule) => rule.groupId === "group-dev"), false);
    assert.equal(snap.todos.find((entry) => entry.id === "todo-ops").groupId, "group-dev");
    assert.equal(snap.memories.some((entry) => entry.id === "memory-group"), true);
    await click(".settings-entity-footer button", "恢复小组");
    await until(() => !document.querySelector(".entity-archived-chip"));
    assert.deepEqual((await calls("group.setArchived")).at(-1), { groupId: "group-dev", archived: false });
    snap = await state();
    assert.equal(snap.groups.find((entry) => entry.id === "group-dev").archived, false);
    await find(".settings-entity-archived-toggle", "已归档小组（2）");
    if (await page(() => document.querySelector(".settings-entity-archived-toggle")?.getAttribute("aria-expanded") === "true")) {
      await click(".settings-entity-archived-toggle");
    }
    await until(() => document.querySelector(".settings-entity-archived-toggle")?.getAttribute("aria-expanded") === "false");
    await click(".settings-entity-archived-toggle");
    await find(".settings-entity-archived-list .settings-entity-row", "归档小组");
    await find(".settings-entity-archived-list .settings-entity-row", "历史项目组");
    await find(".settings-entity-archived-list .settings-entity-row", "已归档");
    verify("group clone, default/router clearing, memory/history retention and archive/restore fold round trip");

    await click(".settings-entity-row", "在线小组");
    await find(".settings-entity-heading h2", "在线小组");
    await click(".settings-entity-delete");
    await find('[role="dialog"] h2', "删除小组「在线小组」");
    await waitImpact();
    const runningGroupText = await bodyText('[role="dialog"]');
    assert.ok(runningGroupText.includes("运行中的发布核对"));
    assert.ok(runningGroupText.includes("有 1 条运行中的会话"));
    assert.equal(await page(() => document.querySelector(".entity-removal-delete")?.disabled), true);
    assert.equal(await page(() => document.querySelector(".entity-removal-archive")?.disabled), true);
    await click('[role="dialog"] .modal-foot button', "取消");
    await modalClosed();
    verify("running session hard-blocks group archive and delete");

    assert.deepEqual(errors, []);
    assert.deepEqual(await page(() => window.lifecycleFixture.unexpected), []);
    console.log("Groups and agents lifecycle UI passed");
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
