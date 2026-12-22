const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");
const { fillMarkdown } = require("./markdownField.cjs");

const profile = mkdtempSync(join(tmpdir(), "agenta-todo-detail-test-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const todo = (id, title, status) => ({
    id, title, status, description: "Fixture description", doneWhen: "Verify the checks",
    priority: "medium", quadrant: "not_urgent_important", progress: 0, temporaryWorkspace: true,
    tags: [], workspaceIds: [], plan: [], pullRequests: [], createdAt: at, updatedAt: at,
  });
  const session = (id, todoId, title, status) => ({
    id, todoId, title, status, runtime: "fake", model: "fake-smart", effort: "medium",
    createdAt: at, updatedAt: at, unread: false, eventCount: 1, defaultApprovalReviewer: "user",
  });
  const reviewTodo = todo("review", "Review fixture", "needs_me");
  const editable = todo("edit", "Editable fixture", "ready");
  editable.prerequisiteIds = ["missing"];
  const futureDueAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  futureDueAt.setUTCHours(12, 34, 0, 0);
  const editableDueAt = futureDueAt.toISOString();
  editable.dueAt = editableDueAt;
  editable.groupId = "engineering";
  editable.assigneeAgentId = "default-agent";
  editable.doneWhenRevision = "edit-v1";
  const prerequisite = todo("prerequisite", "Completed prerequisite", "done");
  const directDependent = { ...todo("direct", "Direct dependent", "ready"), prerequisiteIds: [editable.id] };
  const indirectDependent = { ...todo("indirect", "Indirect dependent", "ready"), prerequisiteIds: [directDependent.id] };
  const archived = todo("archive", "Archived fixture", "archived");
  archived.doneWhen = "";
  const completed = todo("completed", "Completed fixture", "done");
  const followupTodo = todo("today", "Today follow-up fixture", "in_progress");
  followupTodo.source = {
    kind: "lark", label: "Private Feishu fixture",
    url: "https://applink.feishu.cn/client/message/open?message_id=om_fixture#access%5Ftoken=fixture-hidden",
  };
  const lead = todo("lead", "Delegation fixture", "in_progress");
  lead.groupId = "delegation-team";
  lead.assigneeAgentId = "executor";
  const leadSession = { ...session("lead-session", lead.id, "Lead coordination", "waiting_input"),
    runtime: "antigravity", model: "gemini-4-neon",
    agentId: "default-agent", groupId: lead.groupId };
  const solo = { ...todo("solo", "Solo collaboration fixture", "in_progress"), groupId: lead.groupId };
  const soloSession = { ...session("solo-session", solo.id, "Solo coordination", "waiting_input"), agentId: leadSession.agentId };
  const directlyAssigned = { ...todo("direct-agent", "Direct agent fixture", "ready"), assigneeAgentId: "member-agent" };
  const members = [
    ["no-session", "No session yet"],
    ["question", "Question for owner"],
    ["running", "DSH review", "running"],
    ["approval", "Runtime approval", "waiting_approval"],
    ["failed", "Failed review", "failed"],
    ["interrupted", "Interrupted review", "interrupted"],
    ["review-ready", "Submitted review", "waiting_input"],
    ["accepted", "Accepted review", "waiting_input", "done"],
    ["archived-child", "Archived review", , "archived"],
  ];
  const childTodos = members.map(([id, title, , status]) => ({
    ...todo(id, title, status ?? "in_progress"), parentId: lead.id, groupId: lead.groupId,
    assigneeAgentId: id === "no-session" || id === "archived-child" ? null : id === "running" ? "executor" : "member-agent",
    source: id === "no-session" ? null : {
      kind: "agent", label: `委派自 · ${lead.title}`, externalId: lead.id,
      detail: id === "question" ? null : JSON.stringify({
        sourceAgentId: "default-agent", sourceSessionId: leadSession.id, targetAgentId: "member-agent",
      }),
    },
  }));
  const childSessions = members.flatMap(([id, title, status]) =>
    status ? [{ ...session(`session-${id}`, id, `${title} transcript`, status), agentId: "member-agent", groupId: lead.groupId }] : []);
  childTodos.find((entry) => entry.id === "failed").dueAt = new Date().toISOString();
  const running = childSessions.find((entry) => entry.id === "session-running");
  running.runtime = "dsh";
  running.agentId = "executor";
  childTodos.find((entry) => entry.id === "running").progressReport = {
    percent: 42, summary: "Reviewing the failing checks", agentId: running.agentId, sessionId: running.id, reportedAt: at,
  };
  childSessions.push(
    { ...session("older-running", "running", "Older session", "failed"), createdAt: "2026-12-04T07:00:00Z" },
    { ...session("newer-idle", "running", "Later idle session", "waiting_input"), updatedAt: "2026-12-04T08:30:00Z" },
    { ...session("archived-running", "running", "Archived session", "archived"), createdAt: "2026-12-04T09:00:00Z" },
  );
  const origin = session("origin", "review", "Submitting conversation", "archived");
  origin.agentId = "executor";
  origin.worktreePath = "/fixture/private-review-worktree";
  reviewTodo.assigneeAgentId = "default-agent";
  reviewTodo.groupId = "engineering";
  reviewTodo.progressReport = {
    percent: 80, summary: "Checks passed", agentId: origin.agentId, sessionId: origin.id, reportedAt: at,
  };
  reviewTodo.source = {
    kind: "lark", label: "Feishu fixture", url: "https://applink.feishu.cn/client/message/open?message_id=om_fixture",
  };
  reviewTodo.pullRequests = [
    { repo: "example/repo", number: 42, state: "open", review: "none", url: "https://github.com/example/repo/pull/42#discussion_r123" },
    { repo: "example/repo", number: 43, state: "open", review: "none", url: "file:///fixture/private-pr" },
    { repo: "example/repo", number: 44, state: "open", review: "none", url: "https://github.com/example/repo/pull/44?access_token=fixture-secret" },
    { repo: "example/repo", number: 45, state: "open", review: "none", url: "https://fixture:private@github.com/example/repo/pull/45" },
    { repo: "example/repo", number: 46, state: "open", review: "none", url: "https://github.com/example/repo/pull/46#access_token=fixture-secret" },
    { repo: "example/repo", number: 47, state: "open", review: "none", url: "https://@github.com/example/repo/pull/47" },
    { repo: "example/repo", number: 48, state: "open", review: "none", url: "https://github.com/example/repo/pull/49" },
  ];
  const archivedSession = session("archived-session", "archive", "Archived Todo transcript", "waiting_input");
  archivedSession.worktreePath = "/fixture/worktree";
  const backgroundSession = session("followup-origin", followupTodo.id, "Follow-up origin transcript", "waiting_input");
  reviewTodo.doneWhenRevision = "review-v2";
  const evidenceUrl = "https://github.com/example/repo/pull/42#discussion_r123";
  const submission = {
    id: "submission", todoId: reviewTodo.id, sessionId: origin.id, title: "Review the result",
    detail: "## Delivered the test evidence\n\n- Passed `cargo test`.\n- [验收报告](reports/acceptance.md)\n- [同名交付](business-main.md)\n- [旧版报告](legacy-review.md)",
    completionSnapshot: {
      doneWhen: reviewTodo.doneWhen, doneWhenRevision: "review-v1",
      branch: "agenta/fixture", pullRequests: [evidenceUrl, "file:///fixture/hidden-evidence"],
      assignments: [
        { sessionId: "receipt-member", agentName: "Quality", title: "Verify migration", acceptedAt: at, note: "Compared 12 cases" },
        { sessionId: "missing-member", agentName: "Design", title: "Review label", acceptedAt: at, note: null },
      ],
    },
    action: { kind: "todoComplete" }, status: "pending", createdAt: at,
  };
  const childSubmission = { ...submission, id: "child-submission", todoId: "review-ready",
    sessionId: "session-review-ready",
    completionSnapshot: { ...submission.completionSnapshot, doneWhenRevision: null },
  };
  const previousChildSubmission = { ...childSubmission, id: "child-previous-review", status: "rejected",
    title: "Previous delivery", createdAt: "2026-12-03T08:00:00Z" };
  const closedQuestion = {
    id: "closed-question", todoId: reviewTodo.id, title: "Expired question",
    detail: "Should this be shipped?", action: { kind: "askUser" }, status: "rejected", createdAt: at,
    result: "Todo 已完成，待批准动作已失效",
  };
  const waitingQuestion = {
    ...closedQuestion, id: "waiting-question", todoId: "question", status: "pending", result: null,
  };
  const scheduledAt = new Date().toISOString();
  const routine = {
    id: "followup", todoId: followupTodo.id, title: "Check fixture", prompt: "Keep the result",
    timezone: "UTC", cadence: "once", firstRunAt: scheduledAt, nextRunAt: scheduledAt, enabled: true,
    createdAt: at, updatedAt: at,
  };
  const extraEvents = new Map();
  const reports = [
    ["alpha", "many-member-15", "REPORT.md"],
    ["beta", "many-member-16", "REPORT.md"],
    ["gamma", "many-member-15", "plan.md"],
    ["delta", "many-member-16", "notes.md"],
    ["epsilon", "many-member-15", "summary.md"],
    ["zeta", "many-member-16", "checklist.md"],
    ["eta", "many-member-17", "REPORT.md"],
  ].map(([dir, sessionId, title]) => ({
    sessionId, agentName: "Author " + dir,
    source: "workspace", format: "markdown", path: dir + "/" + title,
    title: dir === "eta" ? "交付报告（修正版）" : title,
    role: "produced", exists: true, pinned: false, updatedAt: at,
  }));
  const businessReports = ["pa3", "pa4", "pa5", "pa6"].map((dir) => ({
    sessionId: origin.id, agentName: `Agent ${dir}`, sessionTitle: `Member ${dir}`,
    source: "workspace", format: "markdown", path: `${dir}/business-main.md`,
    title: `Business main ${dir}`, role: "deliverable", exists: true, pinned: false, updatedAt: at,
  }));
  const snapshot = {
    assetToken: "fixture-only",
    settings: { onboarded: true, theme: "dark", inputCommands: [] },
    agents: [
      { id: origin.agentId, name: "Actual executor", runtime: "fake", model: "fake-smart" },
      { id: reviewTodo.assigneeAgentId, name: "Default executor", runtime: "fake", model: "fake-smart" },
      { id: "member-agent", name: "Review member", runtime: "dsh",
        model: JSON.stringify(["aicolate", "deepseek-ai/deepseek-v41-flash-1017-online"]) },
    ],
    groups: [
      { id: reviewTodo.groupId, name: "Engineering", emoji: "⚙️", allowedWorkspaceIds: [] },
      { id: "ops", name: "Operations", emoji: "🔧", leadAgentId: "executor", allowedWorkspaceIds: [] },
      { id: lead.groupId, name: "Delegation team", emoji: "👥", leadAgentId: "default-agent", allowedWorkspaceIds: [] },
    ],
    memberships: [{ id: "member", agentId: "member-agent", groupId: lead.groupId, role: "member", duty: "Review" }], workspaces: [], inbox: [], routines: [routine], memories: [], memoryLegacyCount: 0, runtimes: [], machines: [], sources: [],
    todos: [reviewTodo, editable, directDependent, indirectDependent, prerequisite, archived, completed, followupTodo,
      lead, solo, directlyAssigned, ...childTodos],
    sessions: [origin, session("receipt-member", "review", "Member evidence", "archived"),
      archivedSession, backgroundSession, leadSession, soloSession, ...childSessions],
    pendingActions: [submission, childSubmission, previousChildSubmission, waitingQuestion],
    appVersion: "test", home: "/fixture",
  };
  const run = {
    key: "followup-run", source: "followup", status: "failed", reason: "Fixture failure",
    sessionId: backgroundSession.id, queuedAt: at, canRetry: true,
  };
  let paused = false;
  const fixture = {
    calls: [], error: "", editError: "", historyError: "History read unavailable",
    inspectError: "", backgroundError: "", confirm: false, confirmations: [], clipboard: "",
    clipboardBlocked: false, scheduledAt, editableDueAt,
  };
  window.confirm = (message) => {
    fixture.confirmations.push(message);
    return fixture.confirm;
  };
  window.todoDetailFixture = fixture;
  fixture.setReviewTitle = (title) => fixture.pushEvent({ type: "todoUpserted", todo: { ...reviewTodo, title } });
  Object.defineProperty(navigator, "clipboard", { value: {
    async writeText(text) {
      if (fixture.clipboardBlocked) throw new Error("Clipboard unavailable");
      fixture.clipboard = text;
    },
  } });

  // Exercise the app's normal RPC client without connecting to a daemon.
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      fixture.updateCriteria = () => {
        // Equal text with a new revision can result from a change and revert.
        editable.doneWhenRevision = "edit-v2";
        this.onmessage?.({ data: JSON.stringify({ type: "todoUpserted", todo: editable }) });
      };
      fixture.interruptDsh = () => {
        Object.assign(running, { status: "interrupted", updatedAt: "2026-12-04T09:00:00Z" });
        this.onmessage?.({ data: JSON.stringify({ type: "sessionUpserted", session: running }) });
      };
      fixture.resumeDsh = () => {
        Object.assign(running, { status: "running", updatedAt: new Date().toISOString() });
        this.onmessage?.({ data: JSON.stringify({ type: "sessionUpserted", session: { ...running } }) });
      };
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      fixture.seedSiblingQuestion = () => {
        extraEvents.set("shared-sibling", [{ id: "member-question-event", sessionId: "shared-sibling",
          seq: 2, kind: "question_requested", createdAt: "2026-12-04T09:30:00Z",
          data: { requestId: "member-question", turnId: "member-turn", blocking: true,
            questions: [{ id: "sample", question: "Which sample should I check?", options: [
              { label: "Trace", description: "Use the trace sample" }, { label: "Summary", description: "Use the summary" },
            ] }] } }]);
      };
      fixture.memberResult = (id, unread) => {
        const session = snapshot.sessions.find((s) => s.id === id);
        fixture.pushEvent({ type: "sessionUpserted", session: {
          ...session, unread, updatedAt: new Date(Date.parse(session.updatedAt) + 1000).toISOString(),
          assignment: { ...session.assignment, acceptedAt: null, note: null },
        } });
      };
      fixture.seedAssignmentHistory = () => {
        const target = snapshot.sessions.find((entry) => entry.id === "shared-review");
        if (!target) return false;
        target.assignmentHistory = [{
          sourceSessionId: leadSession.id, sourceAgentId: leadSession.agentId,
          title: "上一轮核对", prompt: "核对上一轮样本", progress: null,
          acceptedAt: "2026-12-04T07:30:00Z", note: "上一轮检查通过",
        }];
        emit({ type: "sessionUpserted", session: { ...target, assignmentHistory: target.assignmentHistory } });
        return true;
      };
      fixture.pushEvent = (event) => {
        if (event.type === "sessionEvent") {
          const list = extraEvents.get(event.event.sessionId) ?? [];
          extraEvents.set(event.event.sessionId, [...list, event.event]);
        }
        if (event.type === "pendingActionUpserted" && event.action) {
          const idx = snapshot.pendingActions.findIndex((a) => a.id === event.action.id);
          if (idx >= 0) snapshot.pendingActions[idx] = event.action;
          else snapshot.pendingActions.push(event.action);
        }
        if (event.type === "sessionUpserted" && event.session) {
          const idx = snapshot.sessions.findIndex((s) => s.id === event.session.id);
          if (idx >= 0) snapshot.sessions[idx] = event.session;
          else snapshot.sessions.push(event.session);
        }
        if (event.type === "todoUpserted" && event.todo) {
          const idx = snapshot.todos.findIndex((t) => t.id === event.todo.id);
          if (idx >= 0) snapshot.todos[idx] = event.todo;
          else snapshot.todos.push(event.todo);
        }
        if (event.type === "workspaceUpserted" && event.workspace) {
          const idx = snapshot.workspaces.findIndex((w) => w.id === event.workspace.id);
          if (idx >= 0) snapshot.workspaces[idx] = event.workspace;
          else snapshot.workspaces.push(event.workspace);
        }
        if (event.type === "routineUpserted" && event.routine) {
          const idx = snapshot.routines.findIndex((r) => r.id === event.routine.id);
          if (idx >= 0) snapshot.routines[idx] = event.routine;
          else snapshot.routines.push(event.routine);
        }
        if (event.type === "routineRemoved" && event.id) {
          snapshot.routines = snapshot.routines.filter((r) => r.id !== event.id);
        }
        if (event.type === "bootstrap" && event.bootstrap) {
          snapshot.agents = event.bootstrap.agents ?? snapshot.agents;
        }
        emit(event);
      };
      fixture.setAgentInheritGlobal = (agentId, enabled) => {
        const target = snapshot.agents.find((entry) => entry.id === agentId);
        if (target) target.inheritGlobalMemory = enabled;
        emit({ type: "bootstrap", bootstrap: { ...snapshot, agents: snapshot.agents.map((a) => ({ ...a })) } });
      };
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      const fail = (message, code) => emit({ jsonrpc: "2.0", id, error: { message, ...(code == null ? {} : { code }) } });
      fixture.calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "space.list":
        case "spaceWorker.list":
        case "runtime.codexCommands":
        case "runtime.conversationSkills":
        case "todo.listCopies":
        case "delivery.due": return reply([]);
        case "runtime.conversationCatalog": return reply({ commands: [], models: [], skills: [] });
        case "approval.listForTodo":
          if (params.todoId === "qa-todo-e2e") {
            return reply(snapshot.pendingActions.filter((entry) => entry.todoId === params.todoId));
          }
          if (params.todoId !== reviewTodo.id) return reply([]);
          if (fixture.historyError) {
            const message = fixture.historyError;
            fixture.historyError = "";
            return fail(message);
          }
          return reply([submission, closedQuestion]);
        case "runtime.update.status":
          return reply([]);
        case "app.storageStats":
          return reply({ sizeBytes: 0, reclaimableBytes: 0, busy: false });
        case "background.inspect":
          if (fixture.inspectError) return fail(fixture.inspectError);
          return reply({ todoId: params.todoId, paused, runs: [run] });
        case "background.setPaused":
          if (fixture.backgroundError) {
            const message = fixture.backgroundError;
            fixture.backgroundError = "";
            return fail(message);
          }
          paused = params.paused;
          emit({ type: "backgroundChanged", todoId: params.todoId });
          return reply({ paused });
        case "memory.add": {
          const title = typeof params.title === "string" && params.title.trim()
            ? params.title.trim()
            : (params.content ?? "").trim().split(/\r?\n/)[0].slice(0, 80) || "未命名记忆";
          const memory = {
            ...params,
            id: `new-memory-${snapshot.memories.length + 1}`,
            scopeId: params.scope === "global" ? "global" : params.scopeId,
            title,
            mode: params.mode ?? "on_demand",
            filePath: `/fixture/memory/${params.scope}/${params.scopeId}/new-${snapshot.memories.length + 1}.md`,
            createdAt: at,
            updatedAt: at,
          };
          snapshot.memories.push(memory);
          emit({ type: "memoryUpserted", memory });
          return reply(memory);
        }
        case "memory.update": {
          const idx = snapshot.memories.findIndex((entry) => entry.id === params.id);
          if (idx < 0) return fail("记忆不存在");
          const current = snapshot.memories[idx];
          const nextScope = params.scope ?? current.scope;
          const nextScopeId = nextScope === "global" ? "global" : (params.scopeId ?? current.scopeId);
          const content = params.content ?? current.content;
          const updated = {
            ...current,
            scope: nextScope,
            scopeId: nextScopeId,
            title: typeof params.title === "string" && params.title.trim()
              ? params.title.trim()
              : (current.title ?? content.trim().split(/\r?\n/)[0].slice(0, 80)) || "未命名记忆",
            mode: params.mode ?? current.mode ?? "on_demand",
            content,
            filePath: current.filePath ?? `/fixture/memory/${nextScope}/${nextScopeId}/${current.id}.md`,
            updatedAt: new Date().toISOString(),
          };
          snapshot.memories[idx] = updated;
          emit({ type: "memoryUpserted", memory: updated });
          return reply(updated);
        }
        case "memory.status":
          return reply({ synced: true, omittedIds: fixture.omittedMemoryIds ?? [] });
        case "project.repoRules":
          return reply({ files: [], workspacePath: null });
        case "memory.delete": {
          snapshot.memories = snapshot.memories.filter((entry) => entry.id !== params.id);
          emit({ type: "memoryRemoved", id: params.id });
          return reply({ deleted: true });
        }
        case "agent.update": {
          const target = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!target) return fail("Agent 不存在");
          if (typeof params.inheritGlobalMemory === "boolean") {
            target.inheritGlobalMemory = params.inheritGlobalMemory;
          }
          emit({ type: "bootstrap", bootstrap: snapshot });
          return reply({ ...target });
        }
        case "todo.update":
          if (fixture.editError) {
            const message = fixture.editError;
            fixture.editError = "";
            fixture.releaseEditError = () => fail(message);
            return;
          }
          if (params.id === completed.id && params.status === "archived") {
            completed.status = "archived";
            emit({ type: "todoUpserted", todo: completed });
            return reply(completed);
          }
          if (params.id === "stalled-todo-e2e") {
            const stalled = snapshot.todos.find((entry) => entry.id === params.id);
            if (!stalled) return fail("Todo 不存在");
            if (params.status != null) stalled.status = params.status;
            if (params.clearNeedsMe) stalled.needsMeReason = null;
            stalled.updatedAt = new Date().toISOString();
            emit({ type: "todoUpserted", todo: { ...stalled } });
            return reply({ ...stalled });
          }
          const targetTodo = snapshot.todos.find((entry) => entry.id === params.id);
          if (targetTodo && params.id.startsWith("checkout-")) {
            for (const key of [
              "title",
              "description",
              "doneWhen",
              "status",
              "groupId",
              "prerequisiteIds",
              "workspaceIds",
              "temporaryWorkspace",
              "checkoutMode",
              "baseBranch",
            ]) {
              if (params[key] != null) targetTodo[key] = params[key];
            }
            if (params.clearBaseBranch) targetTodo.baseBranch = null;
            if (targetTodo.temporaryWorkspace || targetTodo.checkoutMode === "local") {
              targetTodo.baseBranch = null;
            }
            targetTodo.updatedAt = new Date().toISOString();
            emit({ type: "todoUpserted", todo: { ...targetTodo } });
            return reply({ ...targetTodo });
          }
          if (params.id === lead.id && params.clearAssignee) {
            lead.assigneeAgentId = null;
            lead.updatedAt = new Date().toISOString();
            emit({ type: "todoUpserted", todo: { ...lead } });
            return reply({ ...lead });
          }
          if (params.id !== editable.id) return fail("Unexpected Todo update");
          for (const key of ["title", "description", "doneWhen", "status", "groupId", "prerequisiteIds"]) {
            if (params[key] != null) editable[key] = params[key];
          }
          if (params.clearAssignee) editable.assigneeAgentId = null;
          emit({ type: "todoUpserted", todo: editable });
          return reply(editable);
        case "session.changeSources": return reply({ git: true, baseBranch: "main", branches: ["main", "agenta/other"], commits: [], turns: [] });
        case "session.changes": return reply({ diff: params.source.kind === "base" ? "diff --git a/receipt.txt b/receipt.txt\n--- a/receipt.txt\n+++ b/receipt.txt\n@@ -0,0 +1 @@\n+Accepted receipt" : "", stat: params.source.kind === "base" ? "receipt.txt | 1 +" : "" });
        case "session.diff": {
          const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          if (target?.todoId === "checkout-todo-e2e" && !target.branch) {
            return reply({
              sessionId: target.id,
              path: target.worktreePath,
              branch: "main",
              baseBranch: "main",
              remote: null,
              github: false,
              ghAvailable: false,
              clean: false,
              hasChanges: true,
              aheadCommits: 0,
            });
          }
          return reply({ sessionId: archivedSession.id, path: archivedSession.worktreePath,
            branch: "agenta/fixture", baseBranch: "main", remote: "git@github.com:example/repo.git",
            github: true, ghAvailable: false, clean: true, hasChanges: true, aheadCommits: 1 });
        }
        case "workspace.branches":
          return reply({
            current: "main",
            defaultBranch: "main",
            branches: ["main", "feature/release"],
          });
        case "session.finish": return reply({ mode: "merge", merged: true, pushed: false, message: "已合并到 main" });
        case "session.resume": {
          const targetSession = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          fixture.finishResume = () => {
            if (!targetSession) return fail("会话不存在");
            Object.assign(targetSession, { status: "running", updatedAt: new Date().toISOString() });
            emit({ type: "sessionUpserted", session: { ...targetSession } });
            if (targetSession.todoId) {
              const targetTodo = snapshot.todos.find((entry) => entry.id === targetSession.todoId);
              if (targetTodo) {
                targetTodo.status = "in_progress";
                targetTodo.needsMeReason = null;
                emit({ type: "todoUpserted", todo: { ...targetTodo } });
              }
            }
            reply({ ok: true });
          };
          return;
        }
        case "session.queue": return reply({ messages: [], sendingId: null, paused: false, error: null });
        case "delegation.create": {
          if (params.sessionId !== leadSession.id || params.agent !== "member-agent") return fail("Invalid assignment");
          const assigned = { ...session("shared-review", lead.id, params.title, "waiting_input"),
            runtime: "dsh", model: JSON.stringify(["aicolate", "deepseek-ai/deepseek-v41-flash-1017-online"]),
            lastTurnOutcome: "completed", groupId: lead.groupId, agentId: params.agent, lastEventAt: at,
            assignment: { title: params.title, prompt: params.prompt, sourceAgentId: leadSession.agentId,
              sourceSessionId: leadSession.id, progress: { percent: 100, summary: "检查完成", reportedAt: at,
                agentId: params.agent, sessionId: "shared-review" } } };
          extraEvents.set(assigned.id, [{ id: "result", sessionId: assigned.id, seq: 2, createdAt: at,
            kind: "assistant_message", text: "已核对三个样本，所有回归测试均已通过。检查 `~/bin/verify`。", data: null }]);
          fixture.pushEvent({ type: "sessionUpserted", session: assigned });
          return reply({ sessionId: assigned.id, assignment: assigned.assignment, todo: lead });
        }
        case "delegation.steer": {
          if (params.sessionId !== leadSession.id) return fail("Invalid lead");
          const assigned = snapshot.sessions.find((s) => s.id === params.assignmentId);
          if (!assigned?.assignment) return fail("Invalid target");
          if (params.resumeFailed && assigned.status === "interrupted") {
            return fail("成员会话已中断，需要用户在原会话中手动恢复");
          }
          if (params.resumeFailed && assigned.status === "failed") {
            Object.assign(assigned, {
              status: "running", turnId: "retry-turn", lastTurnOutcome: null,
              unread: false, updatedAt: "2026-12-04T11:02:00Z",
            });
            fixture.pushEvent({ type: "sessionUpserted", session: { ...assigned } });
          }
          return reply({ sessionId: params.assignmentId, steerStatus: "queued" });
        }
        case "delegation.cancel": {
          if (params.sessionId !== leadSession.id) return fail("Invalid lead");
          const assigned = snapshot.sessions.find((s) => s.id === params.assignmentId);
          if (!assigned?.assignment) return fail("Invalid assignment");
          if (assigned.assignment.acceptedAt || assigned.assignment.cancelledAt) return fail("分工已结案");
          const reason = String(params.reason ?? "").trim();
          if (!reason || Array.from(reason).length > 500) return fail("reason 必须是 1 到 500 个字符");
          assigned.assignment = {
            ...assigned.assignment, cancelledAt: at, cancelReason: reason,
            takenOverByLead: Boolean(params.takenOver), notifyLead: false,
          };
          assigned.updatedAt = new Date().toISOString();
          fixture.pushEvent({ type: "sessionUpserted", session: { ...assigned } });
          return reply({ sessionId: assigned.id, assignment: assigned.assignment, todo: lead });
        }
        case "delegation.accept": {
          if (params.sessionId !== leadSession.id || params.assignmentId !== "shared-review") return fail("Invalid target");
          const assigned = snapshot.sessions.find((s) => s.id === params.assignmentId);
          assigned.assignment = { ...assigned.assignment, acceptedAt: at, note: "检查通过" };
          assigned.updatedAt = new Date().toISOString();
          fixture.pushEvent({ type: "sessionUpserted", session: assigned });
          return reply({ sessionId: assigned.id, assignment: assigned.assignment, todo: lead });
        }
        case "session.approve": {
          const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          if (target?.pendingApproval?.id !== params.approvalId) return fail("Unknown approval");
          fixture.pushEvent({ type: "sessionUpserted", session: { ...target, pendingApproval: null, status: "running" } });
          return reply({ ok: true });
        }
        case "session.events": {
          const session = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          const result = { session, events: [
            {
              id: session.id, sessionId: session.id, seq: 1,
              kind: session.id === "many-member-15" ? "user_message" : "assistant_message",
              text: session.title, createdAt: at, data: null,
            },
            ...(extraEvents.get(session.id) ?? []),
          ].filter((event) => event.seq > (params.afterSeq ?? 0)) };
          if (session.id === "shared-sibling" && !params.afterSeq && !fixture.releaseIdleSnapshot) {
            fixture.releaseIdleSnapshot = () => reply(result);
            return;
          }
          return reply(result);
        }
        case "session.answerQuestion": {
          if (params.sessionId !== "shared-sibling" || params.requestId !== "member-question") {
            return fail("Invalid native question");
          }
          reply(true);
          fixture.pushEvent({ type: "sessionEvent", event: { id: "member-question-answer", sessionId: params.sessionId,
            seq: 3, kind: "question_resolved", createdAt: "2026-12-04T09:31:00Z",
            data: { requestId: params.requestId, outcome: "answered" } } });
          return;
        }
        case "approval.resolve":
          if (params.decision === "answer") {
            const target = snapshot.pendingActions.find((entry) => entry.id === params.id);
            if (!target) return fail("问题不存在");
            const now = new Date().toISOString();
            target.status = "approved";
            target.result = params.feedback;
            target.resolvedAt = now;
            const todoEntry = snapshot.todos.find((entry) => entry.id === target.todoId);
            if (todoEntry) {
              todoEntry.status = "in_progress";
              todoEntry.needsMeReason = null;
              todoEntry.updatedAt = now;
              emit({ type: "todoUpserted", todo: { ...todoEntry } });
            }
            emit({ type: "pendingActionUpserted", action: { ...target } });
            if (target.sessionId) {
              const list = extraEvents.get(target.sessionId) ?? [];
              const answerEvent = {
                id: `qa-${target.id}`,
                sessionId: target.sessionId,
                seq: list.length + 2,
                kind: "user_message",
                text: `用户已回答你在这段会话提出的问题（${target.id}）。\n\n问题\n${target.detail}\n\n答复\n${params.feedback}`,
                createdAt: now,
                data: {
                  questionAnswer: {
                    actionId: target.id,
                    question: target.detail,
                    answer: params.feedback,
                  },
                },
              };
              list.push(answerEvent);
              extraEvents.set(target.sessionId, list);
              emit({ type: "sessionEvent", event: answerEvent });
            }
            return reply({ ...target });
          }
          if (params.decision === "approve" && [childSubmission.id, "chief-action-e2e"].includes(params.id)) {
            const target = snapshot.pendingActions.find((entry) => entry.id === params.id);
            const todoEntry = snapshot.todos.find((entry) => entry.id === target.todoId);
            todoEntry.status = "done";
            todoEntry.completedAt = at;
            target.status = "approved";
            target.resolvedAt = at;
            emit({ type: "todoUpserted", todo: todoEntry });
            emit({ type: "pendingActionUpserted", action: target });
            return reply(target);
          }
          if (fixture.error) {
            const message = fixture.error;
            fixture.error = "";
            return fail(message);
          }
          submission.status = "rejected";
          submission.result = params.feedback;
          submission.resolvedAt = "2026-12-04T09:00:00Z";
          reviewTodo.status = "in_progress";
          reviewTodo.updatedAt = submission.resolvedAt;
          emit({ type: "todoUpserted", todo: reviewTodo });
          emit({ type: "pendingActionUpserted", action: submission });
          return reply(submission);
        case "todo.complete": {
          const item = snapshot.todos.find(({ id }) => id === params.id);
          item.status = params.done ? "done" : "ready";
          item.completedAt = params.done ? at : null;
          item.updatedAt = "2026-12-04T09:00:00Z";
          emit({ type: "todoUpserted", todo: item });
          return reply(item);
        }
        case "routine.setEnabled":
          routine.enabled = params.enabled;
          routine.nextRunAt = params.enabled ? scheduledAt : null;
          routine.updatedAt = new Date().toISOString();
          emit({ type: "routineUpserted", routine });
          return reply(routine);
        case "session.create": {
          const seqId = `created-todo-session-${snapshot.sessions.length + 1}`;
          const todoEntry = snapshot.todos.find((entry) => entry.id === params.todoId);
          const effectiveMode = params.checkoutMode ?? todoEntry?.checkoutMode ?? "worktree";
          const useLocal = effectiveMode === "local";
          const isCheckoutE2e =
            params.todoId === "checkout-todo-e2e" || params.todoId === "checkout-local-todo-e2e";
          const effectiveBase = params.baseBranch ?? todoEntry?.baseBranch ?? "main";
          const created = {
            id: isCheckoutE2e || snapshot.sessions.some((entry) => entry.id === "created-todo-session")
              ? seqId
              : "created-todo-session",
            todoId: params.todoId,
            ...(isCheckoutE2e
              ? {
                  workspaceId: "git-repo",
                  worktreePath: useLocal ? "/fixture/git-repo" : `/fixture/worktree/${seqId}`,
                  branch: useLocal ? null : `agenta/${seqId}`,
                  baseBranch: useLocal ? null : effectiveBase,
                }
              : {}),
            title: params.initialPrompt || "新会话",
            status: "waiting_input",
            runtime: "fake",
            model: "fake-smart",
            effort: "medium",
            createdAt: "2026-12-04T10:00:00Z",
            updatedAt: "2026-12-04T10:00:00Z",
            unread: false,
            eventCount: 1,
            defaultApprovalReviewer: "user",
          };
          snapshot.sessions.push(created);
          emit({ type: "sessionUpserted", session: created });
          return reply(created);
        }
        case "session.rename": {
          const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          if (!target) return fail("会话不存在");
          target.title = params.title.trim();
          target.updatedAt = new Date().toISOString();
          emit({ type: "sessionUpserted", session: { ...target } });
          return reply({ ...target });
        }
        case "session.archive": {
          const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          if (!target) return fail("会话不存在");
          target.status = "archived";
          target.updatedAt = new Date().toISOString();
          emit({ type: "sessionUpserted", session: { ...target } });
          return reply({ ...target });
        }
        case "session.restore": {
          const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          if (!target) return fail("会话不存在");
          target.status = "waiting_input";
          target.updatedAt = new Date().toISOString();
          emit({ type: "sessionUpserted", session: { ...target } });
          return reply({ ...target });
        }
        case "session.delete": {
          const index = snapshot.sessions.findIndex((entry) => entry.id === params.sessionId);
          if (index < 0) return fail("会话不存在");
          snapshot.sessions.splice(index, 1);
          emit({ type: "sessionRemoved", id: params.sessionId });
          return reply({ ok: true });
        }
        case "todo.artifacts":
          return reply(params.todoId === "many-assignments" ? [
            ...reports, { ...reports[0], title: "old.md", path: "old.md", role: "referenced", pinned: false },
          ] : []);
        case "session.pinArtifact": {
          const row = reports.find(a => a.sessionId === params.sessionId && a.path === params.path);
          if (!row) return fail("Missing artifact owner");
          row.pinned = params.pinned;
          return reply(null);
        }
        case "session.artifacts":
          return reply(params.sessionId === "many-member-15" ? [{
            source: "workspace", format: "markdown", path: "reports/member-15.md",
            title: "Member 15 report", updatedAt: "2026-12-04T09:00:00Z",
          }] : []);
        case "file.preview":
          if (params.path === "/Users/demo/bin/verify") return reply({ content: "member script", truncated: false });
          return fail("Unexpected external file");
        case "session.resolveLink":
          if (params.sessionId === "shared-review" && params.path === "~/bin/verify") {
            return reply({ status: "external_file", file: { title: "verify", path: "/Users/demo/bin/verify",
              displayPath: params.path, format: "text", updatedAt: at } });
          }
          if (params.sessionId !== origin.id) return reply({ status: "not_found", requested: params.path });
          if (params.path === "reports/acceptance.md") {
            return reply({ status: "resolved", artifact: {
              source: "workspace", format: "markdown", path: params.path, title: "acceptance.md", updatedAt: at,
            } });
          }
          if (params.path === "business-main.md") {
            return reply({ status: "ambiguous", candidates: businessReports });
          }
          if (params.path === "legacy-review.md") {
            return fail("Method not found: session.resolveLink", -32601);
          }
          return reply({ status: "not_found", requested: params.path });
        case "session.resolveFile":
          if (params.sessionId === origin.id && params.path === "legacy-review.md") {
            return reply({ source: "workspace", format: "markdown", path: params.path, title: "Legacy review", updatedAt: at });
          }
          return fail("文件不可用");
        case "session.artifactLocation":
          return reply("/fixture/" + params.sessionId + "/" + params.path);
        case "session.artifactPreview":
          if (params.sessionId === "many-member-17" && params.path === "eta/REPORT.md") {
            return reply({ content: "# Seventh deliverable\n\nOpened from the scrolled Todo overview.", truncated: false });
          }
          if (reports.some(a => a.sessionId === params.sessionId && a.path === params.path)) {
            return reply({ content: "# Report\n\n![diagram](./fig.svg)", truncated: false });
          }
          if (params.sessionId === "many-member-15" && params.source === "workspace" &&
              params.path === "reports/member-15.md") {
            return reply({
              content: [
                "# Member 15 report",
                "",
                "Opened from the middle assignment.",
                ...Array.from({ length: 60 }, (_, index) =>
                  `\n## Section ${index + 1}\n\nParagraph ${index + 1} of the long Markdown artifact. ` +
                  "Reading position must survive Todo and tab switches.\n"),
              ].join("\n"),
              truncated: false,
            });
          }
          if (params.sessionId === origin.id && /^(?:pa3|pa4|pa5|pa6)\/business-main\.md$/.test(params.path)) {
            return reply({ content: `# Business report ${params.path}\n\nSelected candidate preview.`, truncated: false });
          }
          if (params.sessionId === origin.id && params.path === "legacy-review.md") {
            return reply({ content: "# Legacy review\n\nLoaded through the legacy resolveFile fallback.", truncated: false });
          }
          if (params.sessionId !== origin.id || params.source !== "workspace" || params.path !== "reports/acceptance.md") {
            return fail("无法预览产物");
          }
          return reply({ content: "# Test evidence file\n\nVerified in the submitting session.", truncated: false });
        case "routine.delete": {
          const prev = snapshot.routines.length;
          snapshot.routines = snapshot.routines.filter((r) => r.id !== params.id);
          if (snapshot.routines.length !== prev) emit({ type: "routineRemoved", id: params.id });
          return reply({ ok: true });
        }
        case "session.followupCancel": {
          const removed = snapshot.routines.filter((r) => r.originSessionId === params.sessionId);
          snapshot.routines = snapshot.routines.filter((r) => r.originSessionId !== params.sessionId);
          for (const entry of removed) emit({ type: "routineRemoved", id: entry.id });
          return reply(removed.length);
        }
        case "session.followupRunNow": {
          const bound = snapshot.routines.find((r) => r.enabled && r.originSessionId === params.sessionId);
          const targetSession = snapshot.sessions.find((s) => s.id === params.sessionId);
          const unbound = bound ? null : snapshot.routines.find((r) =>
            r.enabled && r.todoId === targetSession?.todoId && !r.originSessionId);
          const match = bound ?? unbound;
          if (!match) return fail("当前没有待执行的定时跟进");
          if (match.originSessionId || match.cadence === "once") {
            snapshot.routines = snapshot.routines.filter((r) => r.id !== match.id);
            emit({ type: "routineRemoved", id: match.id });
          }
          return reply(true);
        }
        default: return fail("Unexpected fixture RPC " + method);
      }
    }
  };
}

async function run(check) {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  const root = resolve(__dirname, "..");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir }, logLevel: "error" });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const window = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  const images = require("node:http").createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const dir = url.pathname.includes("/many-member-15/") ? "alpha" : "beta";
    if (url.searchParams.get("basePath") !== dir + "/REPORT.md" || !url.pathname.endsWith("/fig.svg")) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Security-Policy": "sandbox" });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="24"></svg>');
  });
  await new Promise(resolve => images.listen(0, "127.0.0.1", resolve));
  const port = String(images.address().port);
  window.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) && !url.startsWith(`http://127.0.0.1:${port}/artifacts/`) });
  });
  const errors = [];
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  try {
    await window.loadFile(join(outDir, "index.html"), { query: { port } });
    const page = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    async function until(fn, ...args) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await page(fn, ...args)) return;
        await delay(20);
      }
      assert.fail(`Could not find expected renderer state ${JSON.stringify(args)}\n` +
        [await page(() => document.body.innerText), ...errors].join("\n"));
    }
    const click = (selector, label = "") => until((selector, label) => {
      const button = Array.from(document.querySelectorAll(selector)).find((entry) =>
        entry.getClientRects().length && !entry.matches(":disabled") && entry.textContent.includes(label));
      if (!button) return false;
      button.click();
      return true;
    }, selector, label);
    const shows = (selector, label) => until((selector, label) =>
      document.querySelector(selector)?.innerText.includes(label), selector, label);
    if (check) {
      await check({ page, click, until, shows, window });
      assert.deepEqual(errors, []);
      return;
    }
    const buttonIcon = (selector, label) => page((selector, label) => {
      const button = [...document.querySelectorAll(selector)]
        .find((entry) => entry.textContent.includes(label));
      return button?.querySelector("svg")?.getAttribute("class") ?? "";
    }, selector, label);
    const tab = (label) => click(".todo-detail-nav .tab", label);
    const fieldHas = (selector, value) => until((selector, value) => {
      const el = document.querySelector(selector);
      if (!el) return false;
      return (el.hasAttribute("data-markdown-value") ? el.getAttribute("data-markdown-value") : el.value) === value;
    }, selector, value);
    const setField = async (selector, value) => {
      const isMarkdown = await page((selector) => Boolean(document.querySelector(selector)?.hasAttribute("data-markdown-value")), selector);
      if (isMarkdown) {
        await page(fillMarkdown, selector, value);
        return;
      }
      await page((selector, value) => {
        const input = document.querySelector(selector);
        if (!input) throw new Error(`setField could not find ${selector}`);
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
        input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      }, selector, value);
    };
    const disabled = (selector, label) => until((selector, label) =>
      [...document.querySelectorAll(selector)].some((entry) =>
        entry.matches(":disabled") && entry.textContent.includes(label)), selector, label);
    const action = "#todo-action-submission";
    const reviewDetails = ".todo-review-details";
    const reviewDisclosure = "验收详情与交付说明";
    const field = "#feedback-submission";
    const feedback = "Include **the check output**.\n\n附上 `cargo test` 输出";

    await click(".todo-row", "Review fixture");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows(action, "完成标准已变更");
    await disabled(`${action} button`, "验收完成");
    await shows(`${action} .todo-action-source`, "执行 Agent 提交 · Submitting conversation");
    assert.equal(await page((action) => Boolean(document.querySelector(`${action} .chief-review-box`)), action), false);
    assert.equal(await page((action) =>
      document.querySelector(`${action} .todo-review-markdown h2`)?.checkVisibility(), action), false);
    await click(`${action} ${reviewDetails} > summary`, reviewDisclosure);
    await shows(`${action} ${reviewDetails}`, "Verify the checks");
    await shows(`${action} ${reviewDetails}`, "当前完成标准");
    await shows(`${action} .todo-review-contributions`, "Quality · Verify migration");
    await shows(`${action} .todo-review-contributions`, "Compared 12 cases");
    await shows(`${action} .todo-review-contributions`, "来源会话不可用");
    // The specific step chip replaces the generic "需要我" stage chip.
    assert.equal(await page(() => document.querySelector(".todo-detail-stage")), null);
    await shows(".todo-detail-step", "待验收");
    await shows(".todo-detail-owner", "Actual executor");
    assert.equal(await page(() => document.querySelector(".todo-heading-actions .primary-button")), null);
    await shows(action, "Verify the checks");
    await shows(`${action} .approval-actions .primary-button`, "退回修改");
    const reviewLayout = () => page(() => {
      const evidence = document.querySelector("#todo-action-submission .todo-review-evidence");
      const [first, second] = [...evidence.children].map((node) => node.getBoundingClientRect());
      const overflow = [...document.querySelectorAll(".todo-workflow-body, .todo-detail-header, .todo-detail-nav, .todo-review-evidence, .todo-overview-footer")]
        .filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.className);
      return { overflow, sideBySide: first.top === second.top && second.left > first.left };
    });
    assert.deepEqual(await reviewLayout(), { overflow: [], sideBySide: true });
    window.setContentSize(410, 770);
    await until(() => window.innerWidth === 410 && document.querySelector(".todo-detail-header").clientWidth > 0);
    await page(() => {
      document.documentElement.dataset.colorScheme = "light";
      document.documentElement.dataset.textSize = "large";
    });
    assert.deepEqual(await reviewLayout(), { overflow: [], sideBySide: false });
    for (const title of ["跨会话交付与验收的详细标题".repeat(3), "Long title ".repeat(14) + "\n第二行"]) {
      await page((text) => window.todoDetailFixture.setReviewTitle(text), title);
      await until((text) => document.querySelector(".todo-full-title .todo-field-content")?.innerText === text, title);
      const layout = await page(() => {
        const h = document.querySelector("h1.todo-heading");
        const meta = document.querySelector(".todo-detail-meta");
        const style = getComputedStyle(h);
        const mid = (item) => item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2;
        return {
          tooltip: h.dataset.tooltip, clipped: h.clientWidth > 0 && h.scrollWidth > h.clientWidth,
          ellipsis: style.textOverflow, singleLine: h.clientHeight <= Math.ceil(parseFloat(style.lineHeight)),
          aligned: Math.abs(mid(h) - mid(meta)) < 1, wrap: getComputedStyle(meta).flexWrap,
        };
      });
      assert.deepEqual(layout, { tooltip: title, clipped: true, ellipsis: "ellipsis",
        singleLine: true, aligned: true, wrap: "nowrap" });
      assert.deepEqual((await reviewLayout()).overflow, []);
    }
    await page(() => window.todoDetailFixture.setReviewTitle("Review fixture"));
    await shows("h1.todo-heading", "Review fixture");
    await page(() => {
      document.documentElement.dataset.colorScheme = "dark";
      document.documentElement.dataset.textSize = "default";
      const tab = document.querySelector(".todo-detail-nav [aria-pressed=true]");
      tab.focus();
      tab.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    });
    await until(() => document.activeElement.textContent.includes("记忆") &&
      document.querySelector(".todo-detail-nav [aria-pressed=true]").textContent.includes("概览"));
    window.setContentSize(1200, 780);
    await until(() => window.innerWidth === 1200);
    await shows(`${action} .todo-review-markdown h2`, "Delivered the test evidence");
    await shows(`${action} .todo-review-markdown li code`, "cargo test");
    await page((action) => document.querySelector(`${action} .todo-review-markdown .conversation-file-link`).focus(), action);
    await click(`${action} .todo-review-markdown .conversation-file-link`, "验收报告");
    await shows('[role="dialog"] .conversation-artifact-preview h1', "Test evidence file");
    await click('[role="dialog"] .modal-head button', "×");
    await until((action) => document.activeElement.matches(`${action} .todo-review-markdown .conversation-file-link`), action);
    assert.equal(await page(() => window.todoDetailFixture.calls.some((call) =>
      call.method === "session.resolveLink" && call.params?.sessionId === "origin" &&
      call.params?.path === "reports/acceptance.md")), true);
    assert.equal(await page(() => window.todoDetailFixture.calls.some((call) =>
      call.method === "session.resolveFile")), false);

    const reviewMarkdown = `${action} .todo-review-markdown`;
    await click(`${reviewMarkdown} .conversation-file-link`, "同名交付");
    await until(() => Boolean(document.querySelector('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]')));
    assert.equal(await page(() => document.querySelector('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]')?.dataset.tooltip),
      "pa4/business-main.md");
    assert.equal(await page(() => document.querySelector('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]')
      ?.textContent.includes("pa4")), true);
    await click('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]');
    await shows('[role="dialog"] .conversation-artifact-preview', "Business report pa4/business-main.md");
    assert.equal(await page(() => window.todoDetailFixture.calls.some((call) =>
      call.method === "session.artifactPreview" && call.params?.sessionId === "origin" &&
      call.params?.path === "pa4/business-main.md")), true);
    assert.equal(await page(() => Boolean(document.querySelector(".artifact-link-choices")
      ?.checkVisibility({ visibilityProperty: true }))), false);
    await click('[role="dialog"] .modal-head button', "×");
    await until(() => !document.querySelector('[role="dialog"]:not([popover])'));

    await click(`${reviewMarkdown} .conversation-file-link`, "旧版报告");
    await shows('[role="dialog"] .conversation-artifact-preview', "Loaded through the legacy resolveFile fallback.");
    assert.equal(await page(() => window.todoDetailFixture.calls.some((call) =>
      call.method === "session.resolveLink" && call.params?.path === "legacy-review.md")), true);
    assert.deepEqual(await page(() => window.todoDetailFixture.calls
      .filter((call) => call.method === "session.resolveFile")
      .map(({ params }) => ({ sessionId: params.sessionId, path: params.path }))),
      [{ sessionId: "origin", path: "legacy-review.md" }]);
    await click('[role="dialog"] .modal-head button', "×");
    await until(() => !document.querySelector('[role="dialog"]:not([popover])'));
    // TASK-009, TASK-010: retry history in place and distinguish a closed question from an answer.
    await shows(".todo-approvals [role=alert]", "History read unavailable");
    await click(".todo-approvals button", "重试");
    await click("details.approval-history summary", "已处理的请求");
    await shows("#todo-action-closed-question .settings-row-meta", "已关闭");
    // TASK-011, TASK-012: valid review evidence opens directly; invalid or mismatched PR links stay inert.
    assert.deepEqual(await page((action) => [...document.querySelectorAll(`${action} .todo-review-evidence a`)]
      .map((link) => link.getAttribute("href")), action), ["https://github.com/example/repo/pull/42#discussion_r123"]);
    await shows(`${action} .todo-review-evidence`, "链接不可用");
    await click(`${action} ${reviewDetails} > summary`, reviewDisclosure);
    await until(() => document.querySelectorAll(".todo-pull-requests a").length === 1 &&
      document.querySelectorAll(".todo-pull-requests .pr-row").length === 7);
    await click(".todo-overview-tools button", "复制交接摘要");
    await shows(".toast.success", "已复制交接摘要");
    const copied = await page(() => window.todoDetailFixture.clipboard);
    assert.equal(copied, [
      "# Review fixture",
      "- **状态** — 需要我\n- **负责人** — Actual executor\n- **小组** — Engineering",
      "## 最近进展\n\n80% · Checks passed",
      "## 下一步\n\n待验收\n\nReview the result",
      "## 完成标准\n\nVerify the checks",
      "## 外部链接\n\n- [飞书](<https://applink.feishu.cn/client/message/open?message_id=om_fixture>)\n" +
        "- [PR #42](<https://github.com/example/repo/pull/42#discussion_r123>)",
    ].join("\n\n"));
    await until(() => [...document.querySelectorAll(".todo-workflow-actions button")]
      .some((button) => button.textContent === "标记完成" && button.disabled));
    await click(`${action} button`, "退回修改");
    await page(fillMarkdown, field, feedback);
    assert.match(await buttonIcon(`${action} .todo-contribution button`, "查看分工"), /lucide-history/);
    await click(`${action} .todo-contribution button`, "查看分工");
    await shows(".todo-workflow-body", "Member evidence");
    await click(".todo-history-banner button", "返回审批与验收");
    await fieldHas(field, feedback);
    assert.match(await buttonIcon(`${action} button`, "查看提交会话"), /lucide-history/);
    await click(`${action} button`, "查看提交会话");
    await shows(".todo-workflow-body", "Submitting conversation");
    await click(".todo-history-banner button", "返回审批与验收");
    await fieldHas(field, feedback);
    await page(() => { window.todoDetailFixture.error = "Decision unavailable"; });
    await click(`${action} button`, "退回给 Agent");
    await shows(`${action} [role=alert]`, "Decision unavailable");
    await fieldHas(field, feedback);
    await click(`${action} button`, "退回给 Agent");
    await until(() => {
      const history = document.querySelector("details.approval-history");
      if (!history) return false;
      if (!history.open) history.querySelector("summary").click();
      return history.open;
    });
    await shows(action, "Include the check output.");
    assert.deepEqual(await page((action) => {
      const root = document.querySelector(`${action} .todo-action-result-markdown`);
      return root ? {
        strong: [...root.querySelectorAll("strong")].map((node) => node.textContent),
        code: [...root.querySelectorAll("code")].map((node) => node.textContent),
      } : null;
    }, action), { strong: ["the check output"], code: ["cargo test"] });
    assert.equal(await page((action, feedback) => window.todoDetailFixture.calls.some((call) =>
      call.method === "approval.resolve" && call.params.id === "submission" &&
      call.params.decision === "reject" && call.params.feedback === feedback), action, feedback), true);
    await click(".todo-overview-tools button", "复制交接摘要");
    await until(() => window.todoDetailFixture.clipboard.includes("进行中")
      && !window.todoDetailFixture.clipboard.includes("待验收"));

    // A pending todoComplete with an unarchived submitter session jumps to the
    // live conversation and composer, restoring a collapsed tab.
    const liveReviewTodo = {
      id: "live-review-e2e", title: "Live review fixture", description: "Verify live submit session navigation",
      doneWhen: "Verify live acceptance", doneWhenRevision: "live-v1", status: "needs_me",
      priority: "medium", quadrant: "urgent_important", tags: [], workspaceIds: [],
      temporaryWorkspace: true, pullRequests: [], progress: 0, plan: [],
      createdAt: "2026-12-04T10:00:00Z", updatedAt: "2026-12-04T10:00:00Z",
    };
    const liveSubmitSession = {
      id: "live-submit-session", todoId: liveReviewTodo.id, title: "Live submitting conversation",
      status: "waiting_input", runtime: "fake", model: "fake-smart", effort: "medium",
      createdAt: "2026-12-04T10:00:00Z", updatedAt: "2026-12-04T10:00:00Z",
      unread: false, eventCount: 1, defaultApprovalReviewer: "user",
    };
    const liveSubmission = {
      id: "live-submission-e2e", sessionId: liveSubmitSession.id, todoId: liveReviewTodo.id,
      title: "Review live submission", action: { kind: "todoComplete" }, status: "pending",
      autoAuthorized: false, createdAt: "2026-12-04T10:00:00Z",
      detail: "## Live delivery\n\nReady for live review.",
      completionSnapshot: {
        doneWhen: liveReviewTodo.doneWhen, doneWhenRevision: liveReviewTodo.doneWhenRevision,
        branch: "agenta/live-review", pullRequests: [],
      },
    };
    await page((todo, session, action) => {
      const { pushEvent } = window.todoDetailFixture;
      pushEvent({ type: "todoUpserted", todo });
      pushEvent({ type: "sessionUpserted", session });
      pushEvent({ type: "pendingActionUpserted", action });
    }, liveReviewTodo, liveSubmitSession, liveSubmission);
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Live review fixture");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    const liveAction = "#todo-action-live-submission-e2e";
    await shows(`${liveAction} .todo-action-source`, "执行 Agent 提交 · Live submitting conversation");
    assert.match(await buttonIcon(`${liveAction} button`, "查看提交会话"), /lucide-message-circle/);
    await tab("对话");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="live-submit-session"][data-active]')));
    await click(".todo-new-session", "新会话");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-tab-kind="draft"][data-active]')));
    await page((todoId) => {
      ["甲".repeat(1500), "乙".repeat(1500), "仅生成草稿"].forEach((content, i) => {
        const at = `2026-12-04T10:00:0${3 - i}Z`;
        window.todoDetailFixture.pushEvent({ type: "memoryUpserted", memory: {
          id: "draft-memory-" + i, scope: "todo", scopeId: todoId, content, createdAt: at, updatedAt: at,
        } });
      });
    }, liveReviewTodo.id);
    await shows('.draft-memory-hint[data-draft-memory-count="3"]', "首轮将自动带入 3 条记忆");
    assert.match(await page(() => document.querySelector(".draft-memory-hint").dataset.tooltip), /甲.*\n.*乙.*\n.*仅生成草稿/);
    await click('.conversation-reader-tab[data-session-id="live-submit-session"] .conversation-tab-close');
    await until(() => !document.querySelector('.conversation-reader-tab[data-session-id="live-submit-session"]'));
    const liveClosedKey = "agenta:closed-session-tabs:v1:live-review-e2e";
    await until((key) => JSON.parse(localStorage.getItem(key) ?? "[]").includes("live-submit-session"), liveClosedKey);
    await tab("概览");
    await click(`${liveAction} button`, "退回修改");
    const liveFeedback = "Keep **the live** feedback draft.\n\n- 不要丢失\n\n参考 `cargo test`";
    await page(fillMarkdown, "#feedback-live-submission-e2e", liveFeedback);
    await click(`${liveAction} button`, "查看提交会话");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="live-submit-session"][data-active]')));
    await shows(".transcript-rows", "Live submitting conversation");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-history-banner"))), false,
      "A live submitter session opens the real conversation instead of read-only evidence");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-session-body [data-composer-input='true']"))), true);
    await until(() => document.activeElement?.matches(".todo-session-body [data-composer-input='true']"));
    await until((key) => !JSON.parse(localStorage.getItem(key) ?? "[]").includes("live-submit-session"), liveClosedKey);
    await tab("概览");
    await fieldHas("#feedback-live-submission-e2e", liveFeedback);

    // Processed acceptance records also open the live conversation when the
    // original session and Todo are both unarchived.
    await page((action) => window.todoDetailFixture.pushEvent({
      type: "pendingActionUpserted",
      action: {
        ...action, id: "live-history-e2e", title: "Earlier live submission", status: "rejected",
        createdAt: "2026-12-04T08:30:00Z", resolvedAt: "2026-12-04T09:00:00Z", result: "Earlier feedback",
      },
    }), liveSubmission);
    await click("details.approval-history summary", "已处理的请求");
    await shows("#todo-action-live-history-e2e", "Earlier live submission");
    assert.match(await buttonIcon("#todo-action-live-history-e2e button", "查看提交会话"), /lucide-message-circle/);
    await click("#todo-action-live-history-e2e button", "查看提交会话");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="live-submit-session"][data-active]')));
    assert.equal(await page(() => Boolean(document.querySelector(".todo-history-banner"))), false,
      "A processed submission with a live session opens the real conversation");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-session-body [data-composer-input='true']"))), true);
    await tab("概览");
    await fieldHas("#feedback-live-submission-e2e", liveFeedback);

    // A completed (still unarchived) Todo keeps live navigation from its accepted record.
    const liveAccepted = {
      ...liveSubmission, id: "live-accepted-e2e", title: "Accepted live submission",
      status: "approved", createdAt: "2026-12-04T10:05:00Z", resolvedAt: "2026-12-04T10:10:00Z",
    };
    await page((todo, action) => {
      const { pushEvent } = window.todoDetailFixture;
      pushEvent({ type: "todoUpserted", todo: {
        ...todo, status: "done", completedAt: action.resolvedAt, updatedAt: action.resolvedAt,
      } });
      pushEvent({ type: "pendingActionUpserted", action });
    }, liveReviewTodo, liveAccepted);
    await shows(".todo-detail-meta", "已完成");
    const acceptedCard = "#todo-action-live-accepted-e2e";
    await shows(".approval-history", "最近一次验收");
    await shows(acceptedCard, "Accepted live submission");
    assert.match(await buttonIcon(`${acceptedCard} button`, "查看提交会话"), /lucide-message-circle/);
    await click(`${acceptedCard} button`, "查看提交会话");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="live-submit-session"][data-active]')));
    assert.equal(await page(() => Boolean(document.querySelector(".todo-history-banner"))), false);
    assert.equal(await page(() => Boolean(document.querySelector(".todo-session-body [data-composer-input='true']"))), true);

    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Editable fixture");
    // TASK-006, TASK-007: show the local deadline including time and default to the Todo overview.
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows(".todo-prerequisites", "前置 Todo 不可用");
    await shows(".todo-heading-actions .primary-button", "编辑");
    assert.equal(await page(() => document.querySelector(".todo-heading-actions").innerText.includes("开始处理")), false);
    const editableDueAt = await page(() => window.todoDetailFixture.editableDueAt);
    const deadline = new Date(editableDueAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
    await shows(".todo-detail-due", deadline);
    await click(".todo-detail-edit", "编辑");

    // TASK-001, TASK-002: reject blank titles and keep dirty drafts until explicitly discarded.
    await until(() => document.activeElement?.id === "edit-todo-title");
    await setField("#edit-todo-title", "   ");
    await shows("#edit-todo-title-error", "Todo 标题不能为空");
    await disabled(".modal-foot button", "保存");
    await click(".modal-foot button", "取消");
    await fieldHas("#edit-todo-title", "   ");
    await until(() => window.todoDetailFixture.confirmations.at(-1) === "放弃当前 Todo 草稿？");
    await page(() => { window.todoDetailFixture.confirm = true; });
    await click(".modal-foot button", "取消");
    await until(() => !document.querySelector(".modal") && document.activeElement?.matches(".todo-detail-edit"));

    await click(".todo-detail-edit", "编辑");
    await page(fillMarkdown, "#edit-todo-description", "Keep this edited description");
    // TASK-004: detect a criteria revision change even when the saved text is identical.
    await page(fillMarkdown, "#edit-todo-criteria", "My criteria draft");
    await page(() => window.todoDetailFixture.updateCriteria());
    await shows(".modal [role=alert]", "完成标准已更新");
    await disabled(".modal-foot button", "保存");
    await fieldHas("#edit-todo-criteria", "My criteria draft");
    await click(".modal button", "使用当前完成标准");
    await fieldHas("#edit-todo-criteria", "Verify the checks");
    await fieldHas("#edit-todo-description", "Keep this edited description");

    // TASK-005: block both direct and indirect dependency cycles while allowing a missing reference to be removed.
    await click(".modal button.multi-choice-add", "添加前置 Todo");
    await disabled(".modal .multi-choice-option", "Direct dependent");
    await disabled(".modal .multi-choice-option", "Indirect dependent");
    await click(".modal button.multi-choice-option", "Completed prerequisite");
    await click(".modal button.multi-choice-option", "missing");

    // TASK-008: cancelling incompatible group reassignment preserves both selections.
    const groupSelect = 'select[aria-labelledby="edit-todo-group-label"]';
    const assigneeSelect = 'select[aria-labelledby="edit-todo-assignee-label"]';
    await page(() => { window.todoDetailFixture.confirm = false; });
    await setField(groupSelect, "ops");
    await fieldHas(groupSelect, "engineering");
    await fieldHas(assigneeSelect, "default-agent");
    await page(() => { window.todoDetailFixture.confirm = true; });
    await setField(groupSelect, "ops");
    await fieldHas(assigneeSelect, "");
    await setField(assigneeSelect, "member-agent");
    await shows(".modal .todo-edit-team-warning", "Review member");
    await click(".modal .todo-edit-team-warning button", "改由组长接手");
    await fieldHas(assigneeSelect, "");

    // TASK-003: an update error remains in the editor, where a retry saves the same draft.
    await page(() => { window.todoDetailFixture.editError = "Update temporarily unavailable"; });
    await click(".modal-foot button", "保存");
    await disabled(".modal-foot button", "保存中…");
    await page(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      window.todoDetailFixture.releaseEditError();
    });
    await shows(".modal [role=alert]", "Update temporarily unavailable");
    await fieldHas("#edit-todo-description", "Keep this edited description");
    await click(".modal-foot button", "保存");
    await shows(".todo-overview-content", "Keep this edited description");
    await until(() => !document.querySelector(".modal"));
    await shows(".todo-heading-actions .primary-button", "开始处理");
    const editAttempts = await page(() => window.todoDetailFixture.calls.filter(
      (entry) => entry.method === "todo.update" && entry.params.id === "edit",
    ));
    assert.equal(editAttempts.length, 2);
    assert.deepEqual(editAttempts[0], editAttempts[1]);
    assert.deepEqual(editAttempts[1].params.prerequisiteIds, ["prerequisite"]);
    assert.equal(editAttempts[1].params.doneWhen, null);
    assert.equal(editAttempts[1].params.groupId, "ops");
    assert.equal(editAttempts[1].params.clearAssignee, true);

    // Shared MarkdownField round-trips bold, lists, and inline code into the overview.
    await click('.todo-detail-edit[aria-label="编辑"]', "");
    const markdownDescription = "核对 **粗体描述**\n\n- 描述一\n- 描述二\n\n查看 `desc_code`";
    const markdownCriteria = "满足 **粗体标准**\n\n- 标准一\n- 标准二\n\n运行 `cargo test`";
    await page(fillMarkdown, "#edit-todo-description", markdownDescription);
    await page(fillMarkdown, "#edit-todo-criteria", markdownCriteria);
    await click(".modal-foot button", "保存");
    await until(() => !document.querySelector(".modal"));
    const markdownUpdate = await page(() => window.todoDetailFixture.calls
      .filter((entry) => entry.method === "todo.update" && entry.params.id === "edit").at(-1));
    assert.equal(markdownUpdate.params.description, markdownDescription);
    assert.equal(markdownUpdate.params.doneWhen, markdownCriteria);
    await shows(".todo-overview-content", "粗体描述");
    await shows(".todo-overview-content", "粗体标准");
    await shows(".todo-overview-content", "desc_code");
    assert.deepEqual(await page(() => {
      const section = (label) => [...document.querySelectorAll(".todo-overview-content section")]
        .find((entry) => entry.querySelector("h3")?.textContent.includes(label));
      const inspect = (label) => {
        const root = section(label)?.querySelector(".todo-field-markdown > .md.chat-markdown");
        return root && {
          strong: [...root.querySelectorAll("strong")].map((node) => node.textContent),
          items: [...root.querySelectorAll("ul li")].map((node) => node.textContent),
          code: [...root.querySelectorAll("code")].map((node) => node.textContent),
          raw: root.innerText.includes("**") || root.innerText.includes("`"),
        };
      };
      return { description: inspect("描述"), doneWhen: inspect("完成标准") };
    }), {
      description: { strong: ["粗体描述"], items: ["描述一", "描述二"], code: ["desc_code"], raw: false },
      doneWhen: { strong: ["粗体标准"], items: ["标准一", "标准二"], code: ["cargo test"], raw: false },
    });

    // TASK-014: Todo memory view keeps the compact composer, supports WYSIWYG + Markdown source,
    // allows long references, warns on long always rules, and manages three-layer scopes.
    await tab("记忆");
    assert.equal(await page(() => Boolean(document.querySelector(".memory-composer"))), false);
    await shows(".memory-empty-panel", "还没有记忆");
    await click(".memory-section-header button", "记一条");
    await until(() => document.querySelector('.memory-composer .memory-mode-tab[aria-selected="true"]')?.textContent === "富文本");
    await click(".memory-composer .memory-mode-tab", "源码");
    const memory = ".memory-composer .memory-source-textarea";
    await click(".memory-composer .memory-rule-tab", "常驻规则");
    await setField(memory, "规则".repeat(300));
    await shows("#todo-memory-length", "500");
    await click(".memory-composer .memory-rule-tab", "参考资料");
    await until(() => !document.querySelector("#todo-memory-length"));
    const longNote = "📌".repeat(2500);
    await setField(memory, longNote);
    assert.equal(await page(() => Boolean(document.querySelector(".memory-composer .todo-inline-error"))), false);
    await setField(".memory-composer .memory-title-input", "长笔记");
    await click(".memory-composer button", "记下");
    await shows(".memory-row", "长笔记");
    await until(() => !document.querySelector(".memory-composer"));
    const addCalls = await page(() => window.todoDetailFixture.calls.filter(({ method }) =>
      method === "memory.add").map(({ params }) => params));
    assert.equal(addCalls[0].content, longNote);
    assert.equal(addCalls[0].title, "长笔记");
    assert.equal(addCalls[0].mode, "on_demand");
    assert.equal(addCalls[0].scope, "todo");

    // Open composer from the compact empty-scope chip pre-targeted at 全局公共, verify WYSIWYG live preview + clickable inline-code URL
    await click(".memory-empty-scope-chip", "全局公共");
    await click(".memory-composer .memory-mode-tab", "源码");
    await click(".memory-composer .memory-rule-tab", "常驻规则");
    const globalMarkdown = "# 共享资源\n- `https://huggingface.co/audnai/penclaw-Ergo-unrestricted`";
    await setField(memory, globalMarkdown);
    await setField(".memory-composer .memory-title-input", "共享资源");
    await click(".memory-composer .memory-mode-tab", "富文本");
    await shows(".memory-composer .ProseMirror h1", "共享资源");
    await click(".memory-composer button", "记下");
    await until(() => [...document.querySelectorAll(".memory-row")]
      .some((el) => el.textContent.includes("共享资源")));
    await until(() => [...document.querySelectorAll(".memory-row .memory-mode-pill")]
      .some((el) => el.textContent.includes("常驻规则")));
    await shows(".memory-row .memory-markdown h1", "共享资源");
    await until(() => {
      const link = document.querySelector('.memory-row .memory-markdown a.md-inline-code-link');
      return link?.getAttribute("href") === "https://huggingface.co/audnai/penclaw-Ergo-unrestricted" &&
        link?.getAttribute("target") === "_blank";
    });

    await click(".memory-card:has(h1) button", "编辑");
    await shows(".memory-card .ProseMirror h1", "共享资源");
    await click(".memory-card .memory-mode-tab", "源码");
    await setField(".memory-card .memory-source-textarea", "## SG 集群\n- `https://example.org/sg`");
    await click(".memory-card .memory-mode-tab", "富文本");
    await shows(".memory-card .ProseMirror h2", "SG 集群");
    await setField(".memory-card .memory-title-input", "SG 集群");
    await click(".memory-card .memory-rule-tab", "参考资料");
    await click(".memory-edit-buttons button", "保存");
    await until(() => [...document.querySelectorAll(".memory-row")]
      .some((el) => el.textContent.includes("SG 集群")));
    await shows(".memory-row .memory-markdown h2", "SG 集群");
    const updateCalls = await page(() => window.todoDetailFixture.calls.filter((c) => c.method === "memory.update"));
    assert.equal(updateCalls.length, 1);
    assert.equal(updateCalls[0].params.mode, "on_demand");
    assert.equal(updateCalls[0].params.title, "SG 集群");
    assert.equal(updateCalls[0].params.scope, undefined);

    await page(() => window.todoDetailFixture.setAgentInheritGlobal("executor", false));
    await shows(".memory-layer-banner", "已关闭继承全局公共记忆");
    await click(".memory-layer-banner button", "为 Actual executor 开启继承");
    await until(() => !document.querySelector(".memory-layer-banner"));
    assert.deepEqual(
      await page(() => window.todoDetailFixture.calls.filter((c) => c.method === "agent.update")),
      [{ method: "agent.update", params: { agentId: "executor", inheritGlobalMemory: true } }],
    );

    await click(".side-settings");
    await click(".settings-nav-item", "记忆");
    await shows("h1", "记忆");
    await until(() => Boolean(document.querySelector(".memory-workspace-split .memory-tree-pane")));
    await shows(".memories-target-bar", "当前已对");
    await shows(".memory-list-pane", "SG 集群");
    assert.equal(await page(() => [...document.querySelectorAll(".memory-tree-pane .memory-tree-item")]
      .some((entry) => entry.textContent.includes("Agent 个人"))), false);
    await click(".memory-tree-pane .memory-tree-item", "Todo 记忆");
    await shows(".memories-target-bar button", "打开 Todo");
    await click(".memory-tree-pane .memory-tree-item", "全局公共");
    await shows(".memory-editor-pane .ProseMirror h2", "SG 集群");
    await shows(".memory-editor-path", "磁盘路径");
    await click(".memory-list-pane button", "新建");
    await setField('.memory-edit-scope select[aria-label="保存到"]', "global:global");
    await click(".memory-editor-pane .memory-mode-tab", "源码");
    await click(".memory-editor-pane .memory-rule-tab", "常驻规则");
    await setField(".memory-editor-pane .memory-source-textarea", "## 公共规范\n- 默认走新链路");
    await setField(".memory-editor-pane .memory-title-input", "公共规范");
    await click(".memory-pane-footer button", "记下");
    await shows(".memory-list-pane", "公共规范");
    await click(".settings-back", "返回");
    await tab("记忆");
    await shows(".memory-inherited-section .memory-compact-row", "SG 集群");
    await until(() => [...document.querySelectorAll(".memory-inherited-section .memory-compact-row")]
      .some((el) => el.textContent.includes("公共规范")));
    await click(".memory-inherited-section .memory-compact-row", "SG 集群");
    await shows(".memory-inherited-section .memory-markdown h2", "SG 集群");
    await click(".memory-inherited-section .memory-card button", "收起");
    await until(() => ![...document.querySelectorAll(".memory-inherited-section .memory-markdown h2")]
      .some((el) => el.textContent.includes("SG 集群")));

    // An archived Todo keeps its submission record read-only even when the
    // original session is still unarchived.
    await page(() => window.todoDetailFixture.pushEvent({
      type: "pendingActionUpserted",
      action: {
        id: "archived-submission-e2e", todoId: "archive", sessionId: "archived-session",
        title: "Archived delivery", detail: "Archived delivery details",
        action: { kind: "todoComplete" }, status: "rejected",
        createdAt: "2026-12-04T08:00:00Z", resolvedAt: "2026-12-04T09:00:00Z", result: "Archived feedback",
      },
    }));
    await click(".side-item", "已归档 Todo");
    await click(".todo-row", "Archived fixture");
    await shows("#todo-restore-hint", "恢复后进入待开始");
    await click("details.approval-history summary", "已处理的请求");
    await shows("#todo-action-archived-submission-e2e", "Archived delivery");
    assert.match(await buttonIcon("#todo-action-archived-submission-e2e button", "查看提交会话"), /lucide-history/);
    await click("#todo-action-archived-submission-e2e button", "查看提交会话");
    await shows(".todo-history-banner", "只读回看");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-session-body [data-composer-input='true']"))), false);
    await click(".todo-history-banner button", "返回审批与验收");
    await click(".todo-overview-tools button", "复制交接摘要");
    const archivedCopy = "# Archived fixture\n\n- **状态** — 已归档";
    await until((expected) => window.todoDetailFixture.clipboard === expected, archivedCopy);
    await page(() => { window.todoDetailFixture.clipboardBlocked = true; });
    await click(".todo-overview-tools button", "复制交接摘要");
    await until(() => [...document.querySelectorAll(".toast.error")].some((notice) => notice.textContent.includes("复制失败")));
    assert.equal(await page(() => window.todoDetailFixture.clipboard), archivedCopy);
    await tab("对话");
    await shows(".todo-workflow-body", "Archived Todo transcript");
    assert.equal(await page(() => Boolean(document.querySelector('.todo-detail-edit, .todo-new-session, .todo-session-body [data-composer-input="true"]'))), false);
    await click(".todo-heading-actions button", "恢复 Todo");
    await shows(".todo-detail-meta", "待开始");
    // Auto-synced doneWhen follows title edits when empty/auto-generated, and freezes once edited manually.
    await click('.todo-detail-edit[aria-label="编辑"]', "");
    await setField("#edit-todo-title", "b40 sma 排查");
    await fieldHas("#edit-todo-criteria", "完成「b40 sma 排查」，并给出可验证的结果。");
    await shows(".todo-edit-criteria-hint", "自动跟随标题");
    await page(fillMarkdown, "#edit-todo-criteria", "人工确认结果");
    await shows(".todo-edit-criteria-action", "按标题同步");
    await setField("#edit-todo-title", "再改一次标题");
    await fieldHas("#edit-todo-criteria", "人工确认结果");
    await page(() => { window.todoDetailFixture.confirm = true; });
    await click(".modal-foot button", "取消");
    await until(() => !document.querySelector(".modal"));
    await tab("变更");
    await shows(".conversation-changes", "Accepted receipt");
    await until(() => document.querySelector("[data-change-source-trigger]")?.dataset.sourceKey === "base:main");
    await click("[data-change-source-trigger]", "");
    await until(() => Boolean(document.querySelector("[data-change-source-menu]")));
    assert.equal(await page(() => Boolean(document.querySelector('[data-change-source-option="base:agenta/other"]'))), false);
    assert.equal(await page(() => Boolean(document.querySelector("[data-change-source-toggle-managed]"))), false);
    await click('[data-change-source-option="uncommitted"]', "");
    await click(".conversation-changes-controls button", "刷新");
    await shows(".conversation-changes-message", "没有变更");
    await click(".conversation-changes-controls button", "本任务分支差异");
    await shows(".conversation-changes", "Accepted receipt");
    await click(".todo-workflow-actions button", "仅本地合并到 main");
    await click(".modal button", "确认合并");
    await until(() => window.todoDetailFixture.calls.some((call) => call.method === "session.finish"));
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.find((call) => call.method === "session.finish").params),
      { sessionId: "archived-session", localOnly: true });
    await click(".modal button", "关闭");
    await page(() => { window.todoDetailFixture.clipboardBlocked = false; });
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Completed fixture");
    await click(".todo-overview-tools button", "复制交接摘要");
    await until(() => window.todoDetailFixture.clipboard ===
      "# Completed fixture\n\n- **状态** — 已完成\n\n## 完成标准\n\nVerify the checks");
    await click(".todo-workflow-actions button", "重新打开");
    await shows(".todo-detail-meta", "待开始");
    await click(".todo-workflow-actions button", "标记完成");
    await shows(".todo-detail-meta", "已完成");
    assert.equal(await page(() => document.querySelector(".todo-more-actions").getClientRects().length), 0);
    await click(".todo-workflow-actions .todo-more", "");
    await until(() => document.activeElement?.matches(".todo-more-actions:popover-open"));
    await page(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await until(() => document.activeElement?.matches(".todo-more") && !document.querySelector(".todo-more-actions:popover-open"));
    await click(".todo-workflow-actions .todo-more", "");
    await until(() => document.activeElement?.matches(".todo-more-actions:popover-open"));
    await page(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await until(() => document.activeElement.textContent === "归档");
    await click(".todo-workflow-actions button", "归档");
    await click(".side-item", "已归档 Todo");
    await click(".todo-row", "Completed fixture");
    await shows(".todo-detail-meta", "已归档");
    await click(".todo-heading-actions button", "恢复 Todo");
    await shows(".todo-detail-meta", "待开始");
    await click(".side-item", "今日");
    await click(".todo-row", "Today follow-up fixture");
    await tab("概览");
    await click(".todo-overview-tools button", "复制交接摘要");
    await until(() => window.todoDetailFixture.clipboard.startsWith("# Today follow-up fixture"));
    const { clipboard: followupCopy, scheduledAt } = await page(() => ({
      clipboard: window.todoDetailFixture.clipboard,
      scheduledAt: window.todoDetailFixture.scheduledAt,
    }));
    const followupTime = new Date(scheduledAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
    assert.equal(followupCopy, [
      "# Today follow-up fixture",
      "- **状态** — 进行中",
      `## 下一步\n\n定时跟进 · 已到期 · ${followupTime} · UTC`,
      "## 完成标准\n\nVerify the checks",
    ].join("\n\n"));
    await tab("定时跟进");
    // TASK-015, TASK-016, TASK-017: pause failures and stale snapshots are recoverable; origin is read-only with a return path.
    const background = ".todo-background-runs";
    await shows(background, "Fixture failure");
    await page(() => { window.todoDetailFixture.backgroundError = "Pause temporarily unavailable"; });
    await click(`${background} button`, "暂停后台运行");
    await shows(`${background} [role=alert]`, "Pause temporarily unavailable");
    await click(`${background} button`, "暂停后台运行");
    await shows(background, "后台已暂停");
    await page(() => { window.todoDetailFixture.inspectError = "Queue read unavailable"; });
    await click(`${background} button`, "刷新");
    await shows(`${background} [role=alert]`, "Queue read unavailable");
    await disabled(`${background} button`, "继续后台运行");
    await disabled(`${background} button`, "重试");
    await page(() => { window.todoDetailFixture.inspectError = ""; });
    await click(`${background} button`, "刷新");
    await click(`${background} button`, "继续后台运行");
    await click(`${background} button`, "打开原会话");
    await shows(".todo-session-body", "Follow-up origin transcript");
    assert.equal(await page(() => Boolean(document.querySelector('.todo-session-body [data-composer-input="true"]'))), false);
    await click(".todo-history-banner button", "返回后台运行");
    await until(() => document.activeElement?.id === "background-source-followup-run");
    await click(".detail-pane summary", "Check fixture");
    await click(".detail-pane details[open] button", "暂停任务");
    await shows(".list-pane", "今天没有安排、到期或跟进事项");
    await shows(".detail-pane h1", "Today follow-up fixture");
    await shows(".detail-pane details[open]", "Keep the result");
    assert.equal(await page(() => Boolean(document.querySelector('.list-pane [data-todo-id="failed"]'))), false);

    await click(".side-item", "全部");
    const graph = ".collaboration-graph";
    const node = (id) => `${graph} button[data-node-id="${id}"]`;
    const source = node("agent:default-agent");
    const receiver = node("agent:member-agent");
    const taskDetails = (id) => `${graph} .collaboration-task[data-task-id="${id}"]`;
    const delegateEdge = `${graph} button[data-kind="delegation"][data-edge-source="agent:default-agent"][data-edge-target="agent:member-agent"]`;
    const cdp = window.webContents.debugger;
    cdp.attach("1.3");
    const graphKey = async (key, keyCode) => {
      const params = { key, code: key, windowsVirtualKeyCode: keyCode };
      await cdp.sendCommand("Input.dispatchKeyEvent", key === "Enter"
        ? { ...params, type: "keyDown", text: "\r", unmodifiedText: "\r" }
        : { ...params, type: "rawKeyDown" });
      await cdp.sendCommand("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
    };
    await click(".todo-row", "Solo collaboration fixture");
    await tab("概览");
    assert.equal(await page((selector) => Boolean(document.querySelector(selector)), graph), false);
    await tab("协作关系");
    await shows(node("todo:solo"), "Solo collaboration fixture");
    await shows(source, "Default executor");
    await shows(source, "组长");
    await shows(graph, "暂无委派");
    const clickAtCenter = async (selector) => {
      const { x, y, hit } = await page((selector) => {
        const target = document.querySelector(selector);
        const rect = target.getBoundingClientRect();
        const x = Math.round(rect.x + rect.width / 2);
        const y = Math.round(rect.y + rect.height / 2);
        return { x, y, hit: target.contains(document.elementFromPoint(x, y)) };
      }, selector);
      assert.equal(hit, true, `Control accepts a pointer click: ${selector}`);
      const params = { x, y, button: "left", clickCount: 1 };
      await cdp.sendCommand("Input.dispatchMouseEvent", { ...params, type: "mousePressed" });
      await cdp.sendCommand("Input.dispatchMouseEvent", { ...params, type: "mouseReleased" });
    };
    await clickAtCenter(source);
    const soloActivity = 'button[data-activity-id="solo-session"]';
    await shows(soloActivity, "Solo coordination");
    await page(() => document.querySelector(".collaboration-close").focus());
    await graphKey("Tab", 9);
    await until((selector) => document.activeElement.matches(`${selector}:focus-visible`), soloActivity);
    await graphKey("Enter", 13);
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await shows(".transcript-rows", "Solo coordination");

    await click(".todo-row", "Direct agent fixture");
    await tab("协作关系");
    await shows(receiver, "Review member");
    await shows(receiver, "负责人");
    await click(receiver);
    await shows(taskDetails("direct-agent"), "暂无可用会话");
    assert.equal(await page(() => document.querySelectorAll(".collaboration-activity").length), 0);

    await click(".todo-row", "Delegation fixture");
    assert.deepEqual(await page(() => [...document.querySelectorAll(".list-pane [data-todo-id]")]
      .map((row) => row.dataset.todoId).filter((id) => ["running", "accepted", "review-ready"].includes(id))), []);
    await tab("协作关系");
    await shows(".collaboration-graph", "1/9 已完成");
    await shows(".collaboration-graph", "1 个会话运行中");
    await shows(source, "Default executor");
    await shows(receiver, "Review member");
    await shows(delegateEdge, "委派 · 8");
    await until((from, to) => document.querySelector(from)?.getBoundingClientRect().right <
      document.querySelector(to)?.getBoundingClientRect().left, source, receiver);
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("aria-label"), delegateEdge),
      "Default executor → Review member · 委派");
    await until((from, to, edge) => {
      const left = document.querySelector(from).getBoundingClientRect();
      const right = document.querySelector(to).getBoundingClientRect();
      const label = document.querySelector(edge).getBoundingClientRect();
      return left.right < label.left && label.right < right.left;
    }, source, receiver, delegateEdge);
    await clickAtCenter(delegateEdge);
    await shows(".collaboration-note", "包含推断的委派");
    await click(node("todo:no-session"));
    await shows(taskDetails("no-session"), "暂无可用会话");
    await click(delegateEdge);
    await shows(".collaboration-note", "包含推断的委派");
    await shows(taskDetails("running"), "DSH review");
    const delegation = (title, ...labels) => until((title, labels) =>
      [...document.querySelectorAll(".collaboration-task")].some((row) =>
        row.querySelector(".collaboration-task-title")?.firstChild?.textContent === title &&
        labels.every((label) => row.innerText.includes(label))), title, labels);
    // TASK-013: a delegated question is reported as waiting for an answer.
    await delegation("Question for owner", "待回答");
    await delegation("DSH review", "进行中", "运行中", "Actual executor", "42%", "Reviewing the failing checks");
    await delegation("Runtime approval", "等你批准");
    await delegation("Failed review", "失败");
    await delegation("Interrupted review", "已打断");
    await delegation("Submitted review", "待验收", "验收提交 2 轮");
    await delegation("Accepted review", "已完成", "空闲");
    await delegation("Archived review", "已归档");
    assert.deepEqual(await page(() => [...document.querySelectorAll(".collaboration-task .collaboration-meta")]
      .filter((meta) => meta.innerText.includes("验收提交"))
      .map((meta) => meta.closest(".collaboration-task").dataset.taskId)), ["review-ready"]);
    const runningActivity = '.collaboration-activity[data-activity-id="session-running"]';
    assert.equal(await page(() => Boolean(document.querySelector('.collaboration-activity[data-activity-id="newer-idle"]'))), false);
    assert.equal(await page((section, activity) => {
      const graph = document.querySelector(section);
      graph.style.width = "240px";
      const fits = graph.scrollWidth === graph.clientWidth &&
        document.querySelector(activity).getBoundingClientRect().right <= graph.getBoundingClientRect().right;
      graph.style.removeProperty("width");
      return fits;
    }, graph, runningActivity), true);
    await page(() => window.todoDetailFixture.interruptDsh());
    await shows(runningActivity, "已打断");
    await page((selector) => document.querySelector(selector).focus(),
      `${taskDetails("running")} .collaboration-task-title`);
    await graphKey("Tab", 9);
    await until((selector) => document.activeElement.matches(`${selector}:focus-visible`), runningActivity);
    await graphKey("Enter", 13);
    cdp.detach();
    await shows(".detail-pane h1", "DSH review");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await shows(".transcript-rows", "DSH review transcript");
    await until(() => document.querySelector('.list-pane [data-todo-id="lead"]')?.getAttribute("aria-current") === "true");
    await tab("协作关系");
    await click(delegateEdge);
    await until(() => Boolean(document.querySelector('.collaboration-task[data-task-id="running"][aria-current="true"]')));
    await click(".todo-parent-link", "Delegation fixture");
    await shows(".detail-pane h1", "Delegation fixture");
    await click(".side-item", "需要我");
    await shows(".list-pane [data-todo-id='question']", "Question for owner");
    await shows("[data-todo-id='question'] .need-line", "待回答");
    await until(() => (document.querySelector("[data-todo-id='question'] .need-line")?.getAttribute("data-tooltip") ?? "").includes("Should this be shipped?"));
    await click(".todo-row", "Question for owner");
    await shows("#todo-action-waiting-question[open]", "回答并继续");
    assert.equal(await page(() => !!document.querySelector(".todo-heading-actions .primary-button")), false);
    await click(".todo-row", "Submitted review");
    await click("#todo-action-child-submission button", "验收完成");
    await shows(".todo-detail-meta", "已完成");
    await shows(".approval-history", "最近一次验收");
    const calls = await page(() => window.todoDetailFixture.calls);
    assert.deepEqual(calls.filter(({ method, params }) => method === "approval.resolve" &&
      params.id === "child-submission"), [
      { method: "approval.resolve", params: { id: "child-submission", decision: "approve" } },
    ]);
    assert.deepEqual(calls.filter(({ method }) => method === "todo.complete"), [
      { method: "todo.complete", params: { id: "archive", done: false } },
      { method: "todo.complete", params: { id: "completed", done: false } },
      { method: "todo.complete", params: { id: "completed", done: true } },
      { method: "todo.complete", params: { id: "completed", done: false } },
    ]);
    assert.equal(calls.some(({ method }) => method === "session.create" || method === "session.send"), false);
    assert.deepEqual(errors, []);

    // Shared assignments keep the lead draft and member timeline independent.
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Delegation fixture");
    await tab("对话");
    await shows(".todo-team .team-pinned-notice", "Actual executor");
    assert.equal(await page(() => Boolean(document.querySelector(".team-trigger"))), false);
    await click(".todo-team .team-handover-lead", "改由组长接手");
    await until(() => window.todoDetailFixture.calls.some(({ method, params }) =>
      method === "todo.update" && params.id === "lead" && params.clearAssignee === true));
    await click(".team-trigger", "分派给成员");
    await shows(".team-form", "Review member");
    assert.equal(await page(() => document.querySelector(".team-form .team-fresh-session input[type=checkbox]")?.checked), false,
      "Fresh-session reuse is off by default");
    await setField(".team-form input", "核对回归测试结果");
    const delegationPrompt = "核对 **样本**\n\n- 回归测试\n- 说明未通过的用例\n\n参考 `cargo test`";
    await page(fillMarkdown, "#team-assignment-prompt", delegationPrompt);
    await click(".team-form button", "分派并启动");
    assert.equal(await page(() => window.todoDetailFixture.calls.find(({ method }) => method === "delegation.create")?.params.prompt), delegationPrompt);
    assert.equal(await page(() => window.todoDetailFixture.calls.find(({ method }) => method === "delegation.create")?.params.freshSession), undefined,
      "Unchecked freshSession is omitted from delegation.create");
    await shows(".team-entry[aria-pressed=true]", "已回复");
    await shows(".team-lead", "Antigravity · gemini-4-neon");
    await shows(".team-entry[aria-pressed=true] .team-runtime", "DSH · DeepSeek-V4.1-Flash");
    await shows(".team-task-head", "shared-review");
    await shows(".team-entry[aria-pressed=true]", "待采纳");
    await shows(".team-entry[aria-pressed=true]", "100%");
    await shows(".team-entry[aria-pressed=true]", "检查完成");
    assert.equal(await page(() => document.querySelector(".team-entry[aria-pressed=true] time")?.dateTime),
      "2026-12-04T08:00:00Z");
    await until(() => {
      const row = document.querySelector(".team-entry[aria-pressed=true]");
      row?.focus();
      return row && document.activeElement === row && row.dataset.tooltip?.includes("最近活动") &&
        row.querySelector("time .sr-only")?.textContent.includes("本地时间");
    });
    await shows(".team-right .session-conversation", "所有回归测试均已通过");
    await click(".team-right .conversation-file-link", "~/bin/verify");
    await shows("[data-external-file]", "member script");
    await click('button[aria-label^="关闭标签 verify"]');
    await shows(".conversation-reader-tab[data-active]", "核对回归测试结果");
    await click(".team-back", "组长");
    await click(".team-trigger", "1 份分工");
    await shows(".team-right .session-conversation", "所有回归测试均已通过");
    await setField(".team-guidance input", "再核对所有样本");
    assert.equal(await page(() => document.querySelector(".team-accept").disabled), true);
    await click(".team-guidance button");
    await fieldHas(".team-guidance input", "");
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.find(({ method }) => method === "delegation.steer").params),
      { sessionId: "lead-session", assignmentId: "shared-review", message: "再核对所有样本" });
    await click(".team-quote");
    await shows(".conversation-context-strip", "核对回归测试结果");
    assert.match(await page(() => document.querySelector(".conversation-context-source").dataset.tooltip), /三个样本/);
    await until(() => !document.querySelector(".team-dialog") &&
      document.querySelector(".conversation-reader-tab[data-active]")?.textContent.includes("Lead coordination"));
    assert.equal(await page(() => window.todoDetailFixture.calls.some(({ method }) =>
      ["session.send", "todo.create"].includes(method))), false);
    await click(".team-trigger", "1 份分工");
    await click(".team-toolbar button", "打开会话");
    await shows(".conversation-reader-tab[data-active]", "核对回归测试结果");
    await click(".team-back", "组长");
    await click(".team-trigger");
    await click(".team-accept");
    await shows(".team-entry", "已采纳");
    assert.equal(await page(() => Boolean(document.querySelector(".team-accept"))), false);
    assert.equal(await page(() => window.todoDetailFixture.seedAssignmentHistory()), true);
    await shows(".team-task-head .team-history summary", "历史分工（1 轮已采纳）");
    await click(".team-history summary");
    await shows(".team-history", "上一轮核对");
    await shows(".team-history", "上一轮检查通过");
    assert.equal(await page(() => document.querySelector(".team-history time")?.dateTime), "2026-12-04T07:30:00Z");
    await page(() => {
      const { pushEvent } = window.todoDetailFixture;
      const todoId = "lead";
      const groupId = "delegation-team";
      const agentId = "member-agent";
      const createdAt = "2026-12-04T08:00:00Z";
      const updatedAt = "2026-12-04T09:00:00Z";
      const sibling = {
        id: "shared-sibling", title: "独立检查", todoId, groupId, agentId, createdAt, updatedAt,
        runtime: "codex", model: "fixture-model", effort: "medium", defaultApprovalReviewer: "user",
        status: "waiting_input", lastEventAt: null, unread: false, eventCount: 0,
        nativeSessionId: "native-shared-sibling",
        assignment: { sourceAgentId: "default-agent", sourceSessionId: "lead-session",
          title: "独立检查", prompt: "检查独立样本", progress: null },
      };
      pushEvent({ type: "sessionUpserted", session: sibling });
      window.todoDetailFixture.acpChoice = (kind, model) => {
        pushEvent({ type: "sessionUpserted", session: { ...sibling, status: "waiting_approval",
          runtime: "antigravity", model, updatedAt: "2026-12-04T10:30:00Z", pendingApproval: { sessionId: sibling.id, id: "one", kind,
            title: kind === "user_input" ? "选择样本" : "允许检查分工？", detail: "", options: [], createdAt } } });
      };
      window.todoDetailFixture.scheduleSibling = () => {
        const nextRunAt = new Date(Date.now() + 3_600_000).toISOString();
        pushEvent({ type: "routineUpserted", routine: { id: "sibling-followup", todoId, groupId,
          title: "继续独立检查", prompt: "继续独立检查", cadence: "once", enabled: true, nextRunAt, originSessionId: sibling.id } });
      };
      let siblingErrorSeq = 60;
      window.todoDetailFixture.updateSibling = (status, lastEventAt) => {
        pushEvent({ type: "sessionUpserted", session: { ...sibling, status, lastEventAt, updatedAt: lastEventAt,
          turnId: status === "running" ? "member-turn" : null,
          lastTurnOutcome: status === "failed" || status === "interrupted" ? status : null,
          assignment: { ...sibling.assignment,
            progress: { agentId, sessionId: sibling.id, percent: 42, summary: "正在检查独立样本", reportedAt: lastEventAt } } } });
        if (status === "failed") {
          pushEvent({ type: "sessionEvent", event: {
            id: `sibling-failure-${siblingErrorSeq}`, sessionId: sibling.id, seq: siblingErrorSeq++,
            kind: "error", text: "模型容量已满，请稍后重试", createdAt: lastEventAt,
            data: { willRetry: false },
          } });
        }
      };
    });
    await until(() => [...document.querySelectorAll(".team-entry")].some((row) =>
      row.textContent.includes("独立检查") && row.textContent.includes("暂无活动") && !row.querySelector("time")));
    await page(() => window.todoDetailFixture.scheduleSibling());
    await until(() => [...document.querySelectorAll(".team-entry")].some((row) =>
      row.textContent.includes("独立检查") && row.textContent.includes("等待定时跟进") &&
      row.textContent.includes("暂无活动")));
    // Hold the idle response until after the next turn starts. The live question
    // itself is missing, so only an incremental catch-up can reveal it.
    await until(() => Boolean(window.todoDetailFixture.releaseIdleSnapshot));
    const questionReplayStart = await page(() => {
      const fixture = window.todoDetailFixture;
      const before = fixture.calls.length;
      fixture.seedSiblingQuestion();
      fixture.updateSibling("running", "2026-12-04T09:30:00Z");
      requestAnimationFrame(() => requestAnimationFrame(() => fixture.releaseIdleSnapshot()));
      return before;
    });
    await until(() => [...document.querySelectorAll(".team-entry")].some((row) =>
      row.textContent.includes("独立检查") && row.textContent.includes("待回答")));
    assert.deepEqual(await page((before) => window.todoDetailFixture.calls.slice(before)
      .filter(({ method }) => method === "session.events")
      .map(({ params }) => [params.sessionId, params.afterSeq]), questionReplayStart),
      [["shared-sibling", 1]], "catch up only the changed turn from its last known event");
    await shows(".team-entry[aria-pressed=true]", "核对回归测试结果");
    await click(".team-dialog .close");
    await tab("协作关系");
    const siblingLink = '.collaboration-assignment-links [data-session-id="shared-sibling"]';
    await shows(siblingLink, "待回答");
    await shows(siblingLink, "Codex · fixture-model");
    await shows('.collaboration-assignment-links [data-session-id="shared-review"]', "DSH · DeepSeek-V4.1-Flash");
    await tab("对话");
    await click(".team-trigger", "2 份分工");
    await click(".team-entry", "独立检查");
    await click(".team-toolbar button", "前往处理");
    const nativeQuestion = "form.conversation-interaction";
    await shows(nativeQuestion, "Which sample should I check?");
    await click(`${nativeQuestion} label`, "Trace");
    await click(`${nativeQuestion} button[type=submit]`);
    await until((selector) => !document.querySelector(selector), nativeQuestion);
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.find(({ method }) => method === "session.answerQuestion")?.params),
      { sessionId: "shared-sibling", requestId: "member-question", answers: { sample: ["Trace"] } });
    await click(".team-back", "组长");
    await tab("协作关系");
    await shows(siblingLink, "运行中");
    await tab("对话");
    await click(".team-trigger", "2 份分工");
    await click(".team-entry", "核对回归测试结果");
    await until(() => [...document.querySelectorAll(".team-entry")].some((row) =>
      row.textContent.includes("独立检查") && row.textContent.includes("执行中")));
    await page(() => window.todoDetailFixture.updateSibling("waiting_approval", "2026-12-04T10:00:00Z"));
    await until(() => [...document.querySelectorAll(".team-entry")].some((row) =>
      row.textContent.includes("独立检查") && row.textContent.includes("待审批") &&
      row.textContent.includes("42%") && row.textContent.includes("正在检查独立样本") &&
      row.querySelector("time")?.dateTime === "2026-12-04T10:00:00Z"));
    const acpChoice = '.team-entry[data-session-id="shared-sibling"]';
    await page(() => window.todoDetailFixture.acpChoice("user_input", ""));
    await shows(acpChoice, "Antigravity · 模型未上报");
    await shows(acpChoice, "待回答");
    await page(() => window.todoDetailFixture.acpChoice("other", "new-model"));
    await shows(acpChoice, "Antigravity · new-model");
    await shows(acpChoice, "待工具授权");
    await shows(acpChoice, "允许检查分工？");
    await page(() => window.todoDetailFixture.updateSibling("failed", "2026-12-04T11:00:00Z"));
    await until(() => [...document.querySelectorAll(".team-entry")].some((row) =>
      row.textContent.includes("独立检查") && row.textContent.includes("失败")));
    const selectedAssignment = ".team-entry[aria-pressed=true]";
    await shows(selectedAssignment, "核对回归测试结果");
    await shows(selectedAssignment, "100%");
    await click(".team-dialog .close");
    await until(() => document.querySelector(".team-trigger")?.getAttribute("data-tooltip")?.includes("已采纳"));

    // Three header layers: title + meta, tabs, and the session strip carrying the team controls.
    const headerLayers = await page(() => {
      const lead = document.querySelector(".todo-heading-lead");
      const heading = lead?.querySelector("h1.todo-heading");
      const meta = lead?.querySelector(".todo-detail-meta");
      const actions = document.querySelector(".todo-heading-row > .todo-heading-actions");
      const inline = document.querySelector(".conversation-tab-strip-right .todo-team.is-inline .team-trigger");
      const leadStyle = lead ? getComputedStyle(lead) : undefined;
      const h = heading?.getBoundingClientRect();
      const a = actions?.getBoundingClientRect();
      return {
        lead: Boolean(lead && heading && meta),
        display: leadStyle?.display,
        wrap: leadStyle?.flexWrap,
        align: leadStyle?.alignItems,
        gap: leadStyle?.gap,
        actionsAligned: Boolean(h && a && Math.abs((h.top + h.bottom) / 2 - (a.top + a.bottom) / 2) <= 4),
        headingMid: h ? (h.top + h.bottom) / 2 : null,
        actionsMid: a ? (a.top + a.bottom) / 2 : null,
        inline: Boolean(inline && inline.textContent.includes("份分工")),
        inlineTooltip: inline?.getAttribute("data-tooltip") ?? "",
        plain: Boolean(document.querySelector(".todo-session-body > .todo-team:not(.is-inline)")),
        headingSize: heading ? parseFloat(getComputedStyle(heading).fontSize) : 0,
      };
    });
    assert.equal(headerLayers.lead, true, "Title and meta share the heading lead");
    assert.equal(headerLayers.display, "flex");
    assert.equal(headerLayers.wrap, "nowrap");
    assert.equal(headerLayers.align, "center");
    assert.equal(headerLayers.gap, "4px 10px");
    assert.equal(headerLayers.actionsAligned, true,
      `Header actions center on the title (heading=${headerLayers.headingMid}, actions=${headerLayers.actionsMid})`);
    assert.equal(headerLayers.inline, true, "Team controls live in the session tab strip");
    assert.ok(headerLayers.inlineTooltip.includes("已采纳"), "Compact team keeps its summary in the tooltip");
    assert.equal(headerLayers.plain, false, "No separate team row remains under the tabs");
    assert.ok(headerLayers.headingSize > 15.8 && headerLayers.headingSize < 16.5,
      `Heading size should be about 1.24rem, got ${headerLayers.headingSize}`);

    await tab("协作关系");
    await shows(".collaboration-assignment-links", "核对回归测试结果");
    await shows(siblingLink, "42% · 正在检查独立样本");
    assert.equal(await page((selector) => document.querySelector(selector)?.querySelector("time")?.dateTime, siblingLink),
      "2026-12-04T11:00:00Z");
    await click('.collaboration-assignment-links [data-session-id="shared-review"]');
    await shows(".conversation-reader-tab[data-active]", "核对回归测试结果");
    await click(".team-back");

    // Failed/interrupted assignments expose retry and cancel directly. Retrying a
    // failed member sends resumeFailed, while interrupted recovery opens the
    // original conversation for manual resume without auto-starting it.
    await click(".team-trigger", "份分工");
    await click('.team-entry[data-session-id="shared-sibling"]', "独立检查");
    await shows(".team-task-head", "失败摘要 · 模型容量已满，请稍后重试");
    assert.equal(await page(() => Boolean(document.querySelector(
      '.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-retry'))), true);
    assert.equal(await page(() => Boolean(document.querySelector(
      '.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-cancel'))), true);
    assert.equal(await page(() => Boolean(document.querySelector(
      '.team-entry-wrap[data-session-id="shared-review"] .team-entry-cancel'))), false,
      "Accepted assignments keep their receipt without cancel controls");

    const steersBefore = await page(() => window.todoDetailFixture.calls
      .filter(({ method }) => method === "delegation.steer").length);
    await click('.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-retry');
    await until((before) => window.todoDetailFixture.calls
      .filter(({ method }) => method === "delegation.steer").length === before + 1, steersBefore);
    assert.deepEqual(await page(() => window.todoDetailFixture.calls
      .filter(({ method, params }) => method === "delegation.steer" && params.assignmentId === "shared-sibling")
      .at(-1).params), {
      sessionId: "lead-session", assignmentId: "shared-sibling",
      message: "请重试并继续完成当前分工。", resumeFailed: true,
    });
    await until(() => document.querySelector('.team-entry[data-session-id="shared-sibling"]')?.textContent.includes("执行中"));

    await page(() => window.todoDetailFixture.updateSibling("failed", "2026-12-04T11:05:00Z"));
    await until(() => document.querySelector('.team-entry[data-session-id="shared-sibling"]')?.textContent.includes("失败"));
    await page(() => window.todoDetailFixture.updateSibling("interrupted", "2026-12-04T11:10:00Z"));
    await until(() => document.querySelector('.team-entry[data-session-id="shared-sibling"]')?.textContent.includes("已中断"));
    const interruptedCalls = await page(() => ({
      steers: window.todoDetailFixture.calls.filter(({ method }) => method === "delegation.steer").length,
      resumes: window.todoDetailFixture.calls.filter(({ method }) => method === "session.resume").length,
      sends: window.todoDetailFixture.calls.filter(({ method }) => method === "session.send").length,
    }));
    await click('.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-retry');
    await until(() => !document.querySelector(".team-dialog") &&
      document.querySelector(".conversation-reader-tab[data-active]")?.textContent.includes("独立检查"));
    assert.deepEqual(await page(() => ({
      steers: window.todoDetailFixture.calls.filter(({ method }) => method === "delegation.steer").length,
      resumes: window.todoDetailFixture.calls.filter(({ method }) => method === "session.resume").length,
      sends: window.todoDetailFixture.calls.filter(({ method }) => method === "session.send").length,
    })), interruptedCalls, "Interrupted recovery opens the original session without auto-starting it");
    await until(() => {
      const button = document.querySelector(".composer-send-actions .composer-resume");
      return Boolean(button && !button.disabled && button.getAttribute("aria-label")?.includes("继续原会话"));
    });
    await click(".team-back", "组长");
    await until(() => document.querySelector(".conversation-reader-tab[data-active]")?.textContent.includes("Lead coordination"));

    // Cancelling with the preset keeps the conversation for audit and unblocks acceptance.
    await click(".team-trigger", "份分工");
    await page(() => window.todoDetailFixture.updateSibling("failed", "2026-12-04T11:15:00Z"));
    await until(() => document.querySelector('.team-entry[data-session-id="shared-sibling"]')?.textContent.includes("失败"));
    await click('.team-entry[data-session-id="shared-sibling"]', "独立检查");
    await click('.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-cancel');
    await shows(".team-cancel", "取消后成员会话只读保留");
    await click(".team-cancel-presets button", "不再需要");
    await until(() => window.todoDetailFixture.calls.some(({ method, params }) =>
      method === "delegation.cancel" && params.assignmentId === "shared-sibling"));
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.find(({ method, params }) =>
      method === "delegation.cancel" && params.assignmentId === "shared-sibling").params), {
      sessionId: "lead-session", assignmentId: "shared-sibling", reason: "不再需要", takenOver: false,
    });
    await until(() => document.querySelector('.team-entry[data-session-id="shared-sibling"]')?.textContent.includes("已取消"));
    await shows(".team-task-head .team-cancel-receipt", "分工已取消");
    await shows(".team-task-head .team-cancel-receipt", "取消原因：不再需要");
    assert.equal(await page(() => Boolean(document.querySelector(
      '.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-retry'))), false);
    assert.equal(await page(() => Boolean(document.querySelector(
      '.team-entry-wrap[data-session-id="shared-sibling"] .team-entry-cancel'))), false);

    // Custom reasons and lead takeover are recorded on the cancelled assignment.
    await page(() => {
      window.todoDetailFixture.pushEvent({ type: "sessionUpserted", session: {
        id: "shared-cancel", title: "接管检查", todoId: "lead", groupId: "delegation-team", agentId: "member-agent",
        createdAt: "2026-12-04T08:10:00Z", updatedAt: "2026-12-04T11:20:00Z", runtime: "codex", model: "fixture-model",
        effort: "medium", defaultApprovalReviewer: "user", status: "failed", lastTurnOutcome: "failed",
        lastEventAt: "2026-12-04T11:20:00Z", unread: false, eventCount: 0, nativeSessionId: "native-shared-cancel",
        assignment: { sourceAgentId: "default-agent", sourceSessionId: "lead-session",
          title: "接管检查", prompt: "检查接管流程", progress: null },
      } });
    });
    await until(() => document.querySelector('.team-entry[data-session-id="shared-cancel"]')?.textContent.includes("接管检查"));
    await click('.team-entry[data-session-id="shared-cancel"]', "接管检查");
    await click('.team-entry-wrap[data-session-id="shared-cancel"] .team-entry-cancel');
    await setField(".team-cancel-reason input", "已由组长接手后续验证");
    await page(() => document.querySelector(".team-cancel-takeover input").click());
    await click(".team-cancel-actions button", "确认取消");
    await until(() => window.todoDetailFixture.calls.some(({ method, params }) =>
      method === "delegation.cancel" && params.assignmentId === "shared-cancel"));
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.find(({ method, params }) =>
      method === "delegation.cancel" && params.assignmentId === "shared-cancel").params), {
      sessionId: "lead-session", assignmentId: "shared-cancel",
      reason: "已由组长接手后续验证", takenOver: true,
    });
    await shows(".team-task-head .team-cancel-receipt", "分工已取消 · 组长已接管");
    await shows(".team-task-head .team-cancel-receipt", "取消原因：已由组长接手后续验证");

    // Cancelled conversations are read-only in the main TodoDetail view and stay
    // visibly closed across tabs and the collaboration graph.
    await click(".team-toolbar button", "打开会话");
    await until(() => !document.querySelector(".team-dialog") &&
      document.querySelector(".conversation-reader-tab[data-active]")?.textContent.includes("接管检查"));
    await shows(".todo-assignment-cancelled", "分工已取消 · 组长已接管");
    await shows(".todo-assignment-cancelled", "此会话只读保留，不能再发送消息或恢复执行。");
    await shows(".todo-assignment-cancelled", "取消原因：已由组长接手后续验证");
    await shows(".todo-conversation-status", "已取消");
    await shows(".composer-input-hint", "这份分工已取消，会话只读保留，请回到组长会话重新分派");
    assert.equal(await page(() => document.querySelector(".conversation-reader-tab[data-active]")?.getAttribute("data-session-state")), "cancelled");
    assert.equal(await page(() => [...document.querySelectorAll(".composer-send-actions button")]
      .some((button) => !button.disabled && button.getClientRects().length)), false,
      "Cancelled assignment composer stays read-only");
    await tab("协作关系");
    const cancelledLink = '.collaboration-assignment-links [data-session-id="shared-cancel"]';
    await shows(cancelledLink, "已取消 · 组长接管");
    await shows(cancelledLink, "已由组长接手后续验证");
    await shows('.collaboration-assignment-links [data-session-id="shared-review"]', "已采纳");
    await shows(".collaboration-graph-heading", "2 项已取消");

    // Multi-session side-by-side tabs + new draft tab + in-place promotion + reactive draft badges
    await click(".side-item", "全部 Todo");
    const rowHasDraft = (title, expected) => until((title, expected) => {
      const row = [...document.querySelectorAll(".list-pane .todo-row")].find((el) => el.textContent.includes(title));
      return Boolean(row) && Boolean(row.querySelector(".todo-meta .todo-meta-end .todo-draft-badge")) === expected;
    }, title, expected);
    await rowHasDraft("Direct agent fixture", false);
    await click(".todo-row", "Direct agent fixture");
    await tab("对话");
    await until(() => Boolean(document.querySelector('.todo-session-body [data-composer-input="true"]')));
    const ownerMeta = await page(() => {
      const meta = document.querySelector(".todo-detail-header .todo-detail-meta");
      const owner = meta?.querySelector(".todo-detail-owner");
      const name = owner?.querySelector(":scope > :last-child");
      return {
        facts: [...(meta?.querySelectorAll(".todo-detail-fact") ?? [])].map((el) => el.className),
        hasGroup: Boolean(meta?.querySelector(".todo-detail-group")),
        nameText: name?.textContent ?? "",
        nameWidth: name?.clientWidth ?? 0,
        nameScrollWidth: name?.scrollWidth ?? 0,
      };
    });
    assert.equal(ownerMeta.hasGroup, false, "Direct agent fixture has no group");
    assert.equal(ownerMeta.facts.length, 1, "Owner is the only meta fact without a group");
    assert.ok(ownerMeta.facts[0].includes("todo-detail-owner"));
    assert.equal(ownerMeta.nameText, "Review member");
    assert.ok(ownerMeta.nameWidth > 0, `Owner name should have visible width, got ${ownerMeta.nameWidth}`);
    assert.ok(ownerMeta.nameScrollWidth <= ownerMeta.nameWidth + 1,
      `Owner name should not be clipped (client=${ownerMeta.nameWidth}, scroll=${ownerMeta.nameScrollWidth})`);
    await setField('.todo-session-body [data-composer-input="true"]', "Unsent todo draft");
    await rowHasDraft("Direct agent fixture", true);
    await click(".todo-row", "Editable fixture");
    await rowHasDraft("Direct agent fixture", true);
    await click(".todo-row", "Direct agent fixture");
    await tab("对话");
    await fieldHas('.todo-session-body [data-composer-input="true"]', "Unsent todo draft");
    const measureDraftLayout = () => page(() => {
      const listPane = document.querySelector(".list-pane");
      const row = [...document.querySelectorAll(".list-pane .todo-row")].find((el) =>
        el.textContent.includes("Direct agent fixture"),
      );
      const badge = row?.querySelector(".todo-meta .todo-meta-end .todo-draft-badge");
      const time = row?.querySelector(".todo-meta .todo-meta-end .todo-item-time");
      const workspaceRow = [...document.querySelectorAll(".side-nav .side-item")]
        .find((el) => el.getAttribute("aria-label")?.startsWith("临时工作区"));
      const listRect = listPane?.getBoundingClientRect();
      const rowRect = row?.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      const timeRect = time?.getBoundingClientRect();
      return {
        listWidth: listRect?.width ?? 0,
        rowWidth: rowRect?.width ?? 0,
        rowHeight: rowRect?.height ?? 0,
        badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
        badgeIconOnly: badge?.textContent.trim() === "",
        badgeTitle: badge?.getAttribute("data-tooltip") ?? null,
        badgeBeforeTime: Boolean(badgeRect && timeRect) && badgeRect.right <= timeRect.left,
        hasWorkspaceRow: Boolean(workspaceRow),
        workspaceDescription: workspaceRow?.getAttribute("aria-description") ?? "",
        hasWorkspaceDraftOrPrioritySignal: Boolean(
          workspaceRow?.querySelector('[data-sidebar-signal="draft"], [data-sidebar-signal="followup"], [data-sidebar-signal="running"]'),
        ),
      };
    });
    const draftLayoutBefore = await measureDraftLayout();
    assert.equal(draftLayoutBefore.badgeBg, "rgba(0, 0, 0, 0)", "Draft badge uses transparent flat style matching priority");
    assert.equal(draftLayoutBefore.badgeIconOnly, true, "Draft badge renders as a pure icon");
    assert.equal(draftLayoutBefore.badgeTitle, "有未发送的草稿", "Draft badge keeps its accessible title");
    assert.equal(draftLayoutBefore.badgeBeforeTime, true, "Draft badge sits left of the relative time in .todo-meta-end");
    if (draftLayoutBefore.hasWorkspaceRow) {
      assert.equal(draftLayoutBefore.hasWorkspaceDraftOrPrioritySignal, true);
      assert.match(draftLayoutBefore.workspaceDescription, /2 项有草稿/, "Sidebar workspace row tracks the added draft");
    }
    await setField('.todo-session-body [data-composer-input="true"]', "");
    await rowHasDraft("Direct agent fixture", false);
    const draftLayoutAfter = await measureDraftLayout();
    if (draftLayoutAfter.hasWorkspaceRow) {
      assert.doesNotMatch(draftLayoutAfter.workspaceDescription, /2 项有草稿/, "Sidebar workspace row drops cleared draft from count");
    }
    assert.ok(
      Math.abs(draftLayoutBefore.rowHeight - draftLayoutAfter.rowHeight) <= 0.1,
      `Todo row height should not jump when .todo-draft-badge toggles (before=${draftLayoutBefore.rowHeight}, after=${draftLayoutAfter.rowHeight})`,
    );
    assert.ok(
      Math.abs(draftLayoutBefore.rowWidth - draftLayoutAfter.rowWidth) <= 0.1,
      `Todo row width should not change when .todo-draft-badge toggles (before=${draftLayoutBefore.rowWidth}, after=${draftLayoutAfter.rowWidth})`,
    );
    assert.ok(
      Math.abs(draftLayoutBefore.listWidth - draftLayoutAfter.listWidth) <= 0.1,
      `List pane width should not change when .todo-draft-badge toggles (before=${draftLayoutBefore.listWidth}, after=${draftLayoutAfter.listWidth})`,
    );
    await click(".todo-row", "Delegation fixture");
    // Draft tabs on a Todo with real sessions survive Todo switches, stay isolated per Todo,
    // and leave no residual draft tab after an in-place send.
    await shows(".detail-pane h1", "Delegation fixture");
    await tab("对话");
    const draftTabs = '.conversation-reader-tab[data-tab-kind="draft"]';
    const draftInput = '.todo-session-body [data-composer-input="true"]';
    const draftLabels = () => page((selector) => [...document.querySelectorAll(selector)]
      .map((tab) => tab.querySelector(".conversation-tab-label")?.textContent?.trim() ?? ""), draftTabs);
    const waitDraftTabs = (count) => until((selector, count) => {
      const tabs = [...document.querySelectorAll(selector)];
      return tabs.length === count && tabs.every((tab) =>
        Boolean(tab.querySelector(".conversation-tab-draft-badge")) &&
        (tab.querySelector(".conversation-tab-label")?.textContent?.trim() ?? "").length > 0);
    }, draftTabs, count);
    const selectDraft = (index) => page((selector, index) => {
      const tab = document.querySelectorAll(selector)[index];
      if (tab && !tab.hasAttribute("data-active")) tab.querySelector('button[role="tab"]')?.click();
    }, draftTabs, index);
    const openDraft = async (text) => {
      await click(".todo-new-session", "新会话");
      await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-tab-kind="draft"][data-active]')));
      await setField(draftInput, text);
      await until((selector) => Boolean(document.querySelector(`${selector}[data-active] .conversation-tab-draft-badge`)), draftTabs);
    };
    const readDraftBodies = async (expected) => {
      const entries = [];
      for (let index = 0; index < expected.length; index += 1) {
        await selectDraft(index);
        await until((selector, expected) => expected.includes(document.querySelector(selector)?.getAttribute("data-markdown-value")),
          draftInput, expected);
        entries.push({
          index,
          body: await page((selector) => document.querySelector(selector)?.getAttribute("data-markdown-value") ?? "", draftInput),
        });
      }
      return entries;
    };
    const sessionCreate = (todoId, prompt) => until((todoId, prompt) =>
      window.todoDetailFixture.calls.some((call) => call.method === "session.create" &&
        call.params?.todoId === todoId && call.params?.initialPrompt === prompt), todoId, prompt);

    await openDraft("Draft alpha body");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-conversation-status"))), false,
      "Draft Todo composer renders no routine status");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-right"))), false,
      "Draft Todo composer renders no empty status placeholder");
    await shows(".composer-agent-trigger", "Default executor");
    await click(".composer-agent-trigger", "Default executor");
    await click('.composer-agent-picker [role="option"]', "Review member");
    await shows(".composer-agent-trigger", "Review member");
    await fieldHas(draftInput, "Draft alpha body");
    await openDraft("Draft beta body");
    await shows(".composer-agent-trigger", "Default executor");

    await click(".todo-row", "Today follow-up fixture");
    await shows(".detail-pane h1", "Today follow-up fixture");
    await tab("对话");
    await until((selector) => !document.querySelector(selector), draftTabs);
    await openDraft("Draft gamma body");

    await click(".todo-row", "Delegation fixture");
    await shows(".detail-pane h1", "Delegation fixture");
    await tab("对话");
    await waitDraftTabs(2);
    assert.deepEqual(await draftLabels(), ["新会话", "新会话"],
      "Draft tab labels survive switching Todos");
    const restoredDrafts = await readDraftBodies(["Draft alpha body", "Draft beta body"]);
    assert.deepEqual(restoredDrafts.map(({ body }) => body).sort(), ["Draft alpha body", "Draft beta body"],
      "Each draft keeps its own body after switching Todos");
    assert.equal(await page((selector) => [...document.querySelectorAll(selector)]
      .some((tab) => tab.textContent.includes("Draft gamma")), draftTabs), false,
      "Draft bodies never cross Todos");

    const alphaDraft = restoredDrafts.find(({ body }) => body === "Draft alpha body");
    await selectDraft(alphaDraft.index);
    await fieldHas(draftInput, "Draft alpha body");
    await click(".todo-composer .send-button", "");
    await sessionCreate("lead", "Draft alpha body");
    await until(() => {
      const drafts = [...document.querySelectorAll('.conversation-reader-tab[data-tab-kind="draft"]')];
      const promoted = [...document.querySelectorAll(".conversation-reader-tab[data-session-id]")]
        .find((tab) => tab.textContent.includes("Draft alpha body"));
      return drafts.length === 1 && Boolean(promoted) && !promoted.querySelector(".conversation-tab-draft-badge");
    });

    await click(".todo-row", "Today follow-up fixture");
    await shows(".detail-pane h1", "Today follow-up fixture");
    await tab("对话");
    await waitDraftTabs(1);
    assert.deepEqual((await readDraftBodies(["Draft gamma body"])).map(({ body }) => body), ["Draft gamma body"]);
    await click(".todo-composer .send-button", "");
    await sessionCreate("today", "Draft gamma body");
    await until(() => !document.querySelector('.conversation-reader-tab[data-tab-kind="draft"]'));

    await click(".todo-row", "Delegation fixture");
    await shows(".detail-pane h1", "Delegation fixture");
    await tab("对话");
    await waitDraftTabs(1);
    assert.deepEqual(await draftLabels(), ["新会话"]);
    assert.deepEqual((await readDraftBodies(["Draft beta body"])).map(({ body }) => body), ["Draft beta body"],
      "Sending a draft in place leaves no residual draft tab after returning");
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-reader-tab")].some((tab) =>
      tab.getAttribute("data-tab-kind") === "session" && tab.textContent.includes("Draft alpha body") &&
      !tab.querySelector(".conversation-tab-draft-badge"))), true, "Promoted session stays");

    // Send the remaining draft so later scenarios start without open draft tabs.
    await click(".todo-composer .send-button", "");
    await sessionCreate("lead", "Draft beta body");
    await until(() => !document.querySelector('.conversation-reader-tab[data-tab-kind="draft"]'));
    await click(".todo-row", "Today follow-up fixture");
    await shows(".detail-pane h1", "Today follow-up fixture");
    await tab("对话");
    await until(() => !document.querySelector('.conversation-reader-tab[data-tab-kind="draft"]'));
    await click(".todo-row", "Delegation fixture");
    await shows(".detail-pane h1", "Delegation fixture");
    await tab("对话");
    await until(() => {
      const tabs = [...document.querySelectorAll(".conversation-reader-tab")];
      return !tabs.some((tab) => tab.getAttribute("data-tab-kind") === "draft") &&
        tabs.some((tab) => tab.getAttribute("data-tab-kind") === "session" && tab.textContent.includes("Draft alpha body")) &&
        tabs.some((tab) => tab.getAttribute("data-tab-kind") === "session" && tab.textContent.includes("Draft beta body"));
    });
    await tab("协作关系");
    await click(delegateEdge);
    await click(runningActivity, "DSH review transcript");
    await tab("对话");
    const sessionTabsSelector = ".conversation-navigator-tabs .conversation-reader-tab";
    await until((selector) => {
      const labels = [...document.querySelectorAll(selector)].map((el) => el.textContent);
      return labels.some((t) => t.includes("Older session")) && labels.some((t) => t.includes("DSH review transcript"));
    }, sessionTabsSelector);
    await click(".todo-new-session", "新会话");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-tab-kind="draft"][data-active]')));
    await setField('.todo-session-body [data-composer-input="true"]', "Parallel draft note");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-tab-kind="draft"] .conversation-tab-draft-badge')));
    await rowHasDraft("Delegation fixture", true);
    await click(`${sessionTabsSelector} button`, "Older session");
    await shows(".transcript-rows", "Older session");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-tab-kind="draft"] .conversation-tab-draft-badge')));
    await rowHasDraft("Delegation fixture", true);
    await click('.conversation-reader-tab[data-tab-kind="draft"] button', "新会话");
    await fieldHas('.todo-session-body [data-composer-input="true"]', "Parallel draft note");
    await click(".todo-composer .send-button", "");
    await until(() => window.todoDetailFixture.calls.some((c) => c.method === "session.create"));
    await until(() => {
      const tabs = [...document.querySelectorAll(".conversation-reader-tab")];
      const promoted = tabs.find((el) => el.textContent.includes("Parallel draft note"));
      return !document.querySelector('.conversation-reader-tab[data-tab-kind="draft"]') &&
        Boolean(promoted) &&
        !promoted.querySelector(".conversation-tab-draft-badge");
    });

    // Closing the active session tab moves selection to its neighbor and only collapses it.
    const closedKey = "agenta:closed-session-tabs:v1:running";
    const archivedCount = () => page(() => window.todoDetailFixture.calls
      .filter(({ method }) => method === "session.archive").length);
    const archivedBefore = await archivedCount();
    await click(`${sessionTabsSelector} button`, "Older session");
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="older-running"][data-active]')));
    const expectedNeighborId = await page(() => {
      const ids = [...document.querySelectorAll(".conversation-reader-tab")]
        .map((el) => el.getAttribute("data-session-id"));
      const closedIdx = ids.indexOf("older-running");
      const remaining = ids.filter((_, index) => index !== closedIdx);
      return remaining[closedIdx] ?? remaining[closedIdx - 1] ?? null;
    });
    const closeShortcut = (options = {}) => page((options, mod) => window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "w", [mod]: true, bubbles: true, cancelable: true, ...options })),
      options, process.platform === "darwin" ? "metaKey" : "ctrlKey");
    assert.equal(await page(() => document.querySelector(".composer-footer-search")), null);
    await click(".environment-actions .titlebar-search");
    await until(() => Boolean(document.querySelector(".conversation-search-dialog")));
    await closeShortcut();
    await page(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await until(() => !document.querySelector(".conversation-search-dialog"));
    await closeShortcut({ repeat: true });
    await closeShortcut({ isComposing: true });
    assert.equal(await page(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="older-running"][data-active]'))), true);
    await closeShortcut();
    await until(() => !document.querySelector('.conversation-reader-tab[data-session-id="older-running"]'));
    await until((key) => JSON.parse(localStorage.getItem(key) ?? "[]").includes("older-running"), closedKey);
    assert.equal(await archivedCount(), archivedBefore, "Closing a tab does not archive the session");
    const neighborId = await page(() => document.querySelector(".conversation-reader-tab[data-active]")?.getAttribute("data-session-id"));
    assert.equal(neighborId, expectedNeighborId,
      `Closing the active tab selects its strip neighbor (expected=${expectedNeighborId}, got=${neighborId})`);
    assert.notEqual(neighborId, "older-running", "Closing the active tab must not keep it selected");
    await tab("概览");
    await tab("对话");
    await until(() => !document.querySelector('.conversation-reader-tab[data-session-id="older-running"]'));
    await until((key) => JSON.parse(localStorage.getItem(key) ?? "[]").includes("older-running"), closedKey);
    await click('.todo-heading-actions .conversation-navigator-trigger[aria-label="会话概览"]');
    await until(() => Boolean(document.querySelector('.conversation-navigator:popover-open [data-session-id="older-running"]')));
    await click('.conversation-navigator:popover-open [data-session-id="older-running"] .conversation-nav-session-main');
    await until(() => Boolean(document.querySelector('.conversation-reader-tab[data-session-id="older-running"]')));
    await until((key) => !JSON.parse(localStorage.getItem(key) ?? "[]").includes("older-running"), closedKey);

    const nonConversationTabs = ["概览", "协作关系", "计划", "变更", "定时跟进", "记忆"];
    const detailHeaderSnapshot = () => page(() => {
      const header = document.querySelector(".todo-detail-header");
      return {
        title: header?.querySelector("h1.todo-heading")?.innerText ?? "",
        meta: header?.querySelector(".todo-detail-meta")?.innerText ?? "",
        text: header?.innerText ?? "",
        runningChips: header?.querySelectorAll('.todo-detail-running-link, .todo-detail-step[data-step="running"]').length ?? 0,
        reviewChips: [...(header?.querySelectorAll('.todo-detail-step[data-step="review"]') ?? [])]
          .map((el) => el.innerText.trim()),
        stageChips: [...(header?.querySelectorAll(".todo-detail-stage") ?? [])].map((el) => el.innerText.trim()),
        stageLinks: header?.querySelectorAll(".todo-stage-link").length ?? 0,
        actions: [...(header?.querySelectorAll(".todo-heading-actions button") ?? [])]
          .map((el) => el.innerText.trim()),
      };
    });
    const assertQuietRunningHeader = async (pageLabel) => {
      const header = await detailHeaderSnapshot();
      assert.equal(header.title, "DSH review", `${pageLabel}: should stay on the DSH review Todo`);
      assert.ok(header.meta.includes("Actual executor"),
        `${pageLabel}: header meta must stay rendered so absence checks cannot pass vacuously`);
      assert.equal(header.runningChips, 0, `${pageLabel}: ordinary running must not add a running chip or link`);
      assert.equal(header.stageChips.length, 0, `${pageLabel}: ordinary running must not add an in-progress stage chip`);
      assert.equal(["Agent 执行中", "进行中", "查看对话"].some((label) => header.text.includes(label)), false,
        `${pageLabel}: ordinary running header should stay quiet, got ${JSON.stringify(header.text)}`);
    };

    // Unified Todo multi-session UX: live running spinner on both active and inactive running tabs,
    // quiet running header on every Todo page (matching the conversation view),
    // no top-right "..." button, double-click inline rename, tab right-click menu,
    // and unified "会话与产物" active/archived actions.
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="会话更多操作"]'))), false);
    await page(() => window.todoDetailFixture.resumeDsh());
    await until(() =>
      Boolean(document.querySelector('.conversation-reader-tab[data-session-id="session-running"][data-session-state="running"] .running-spinner')),
    );
    await click(`${sessionTabsSelector} button`, "DSH review transcript");
    await until(() =>
      Boolean(document.querySelector('.conversation-reader-tab[data-session-id="session-running"][data-active][data-session-state="running"] .running-spinner')) &&
      !document.querySelector('.todo-detail-header .todo-detail-step[data-step="running"]') &&
      !document.querySelector('.todo-detail-header .todo-detail-stage'),
    );
    const headerGeometry = () => page(() => ({
      height: document.querySelector(".todo-detail-header").getBoundingClientRect().height,
      tools: [...document.querySelectorAll(".todo-heading-icon-tools .header-icon-tool")]
        .map(button => [button.getAttribute("aria-label"), button.getBoundingClientRect().right]),
    }));
    const conversationHeader = await headerGeometry();
    for (const pageLabel of nonConversationTabs) {
      await tab(pageLabel);
      await shows(".todo-detail-nav [aria-pressed=true]", pageLabel);
      await assertQuietRunningHeader(pageLabel);
      assert.deepEqual(await headerGeometry(), conversationHeader, pageLabel);
      assert.equal(await page(() => !!document.querySelector(".conversation-navigator-tabs")), false);
    }
    await click('.todo-heading-icon-tools .header-icon-tool[aria-label="在会话中查找"]');
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await until(() => Boolean(document.querySelector("[data-thread-find-bar]")));
    await until(() =>
      Boolean(document.querySelector('.conversation-reader-tab[data-session-id="session-running"][data-active][data-session-state="running"] .running-spinner')) &&
      !document.querySelector('.todo-detail-header .todo-detail-step[data-step="running"]') &&
      !document.querySelector('.todo-detail-header .todo-detail-stage'),
    );
    assert.ok(await page(() => {
      const row = document.querySelector('.conversation-reader-tab[data-active]');
      const label = row.querySelector(".conversation-tab-label").getBoundingClientRect();
      const spinner = row.querySelector(".running-spinner").getBoundingClientRect();
      return spinner.left > label.right;
    }), "The active session spinner follows the title");
    await assertQuietRunningHeader("对话");

    // T3-style heading toolbar: pure icons, no duplicated trigger in the tab strip.
    const headingToolbar = await page(() => {
      const row = document.querySelector(".todo-detail-heading-stack .todo-heading-row");
      const title = row.querySelector("h1.todo-heading").getBoundingClientRect();
      const buttons = [...row.querySelectorAll(".todo-heading-icon-tools .header-icon-tool")];
      const rects = buttons.map((entry) => entry.getBoundingClientRect());
      const titleMid = (title.top + title.bottom) / 2;
      return {
        tabStripTrigger: Boolean(document.querySelector(".conversation-navigator-tabs .conversation-navigator-trigger")),
        count: buttons.length,
        labels: buttons.map((entry) => entry.getAttribute("aria-label")),
        widths: rects.map((rect) => rect.width),
        heights: rects.map((rect) => rect.height),
        borders: buttons.map((entry) => getComputedStyle(entry).borderTopWidth),
        maxCenterDelta: Math.max(...rects.map((rect) => Math.abs((rect.top + rect.bottom) / 2 - titleMid))),
        ordered: rects.every((rect, index) => index === 0 || rects[index - 1].right <= rect.left),
      };
    });
    assert.equal(headingToolbar.tabStripTrigger, false, "Multi-session tab strip should not duplicate the overview trigger");
    assert.equal(headingToolbar.count, 3, "Heading should expose find, overview, and edit icons");
    assert.deepEqual(headingToolbar.labels, ["在会话中查找", "会话概览", "编辑"]);
    assert.deepEqual(headingToolbar.widths, [28, 28, 28]);
    assert.deepEqual(headingToolbar.heights, [28, 28, 28]);
    assert.deepEqual(headingToolbar.borders, ["0px", "0px", "0px"]);
    assert.ok(headingToolbar.maxCenterDelta <= 1,
      `Expected heading icons centered with the title, got ${headingToolbar.maxCenterDelta}`);
    assert.equal(headingToolbar.ordered, true, "Heading icons should read find, overview, edit from left to right");
    await click('.todo-heading-icon-tools .header-icon-tool[aria-label="在会话中查找"]');
    await until(() => Boolean(document.querySelector('[data-thread-find-bar] input[aria-label="在会话中查找"]')));
    await page(() => {
      document.querySelector('[data-thread-find-bar] input[aria-label="在会话中查找"]').dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await until(() => !document.querySelector("[data-thread-find-bar]"));

    await page((selector) => {
      const btn = [...document.querySelectorAll(`${selector} button`)].find((el) =>
        el.textContent.includes("Older session"),
      );
      btn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    }, sessionTabsSelector);
    await until(() => Boolean(document.querySelector(".conversation-tab-rename-input")));
    await setField(".conversation-tab-rename-input", "排查根因");
    await page(() => {
      const input = document.querySelector(".conversation-tab-rename-input");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await until((selector) =>
      [...document.querySelectorAll(`${selector} button`)].some((el) => el.textContent.includes("排查根因")),
      sessionTabsSelector,
    );

    await page((selector) => {
      const tabNode = [...document.querySelectorAll(selector)].find((el) =>
        el.textContent.includes("排查根因"),
      );
      tabNode.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    }, sessionTabsSelector);
    await until(() => Boolean(document.querySelector('.conversation-tab-context-menu:popover-open [role="menuitem"]')));
    assert.deepEqual(
      await page(() =>
        [...document.querySelectorAll('.conversation-tab-context-menu:popover-open [role="menuitem"]')]
          .map((el) => el.textContent),
      ),
      ["重命名", "复制会话 ID", "归档会话", "删除会话…"],
    );
    await click('.conversation-tab-context-menu:popover-open [role="menuitem"]', "归档会话");
    await until((selector) =>
      ![...document.querySelectorAll(`${selector} button`)].some((el) => el.textContent.includes("排查根因")),
      sessionTabsSelector,
    );

    await click('.todo-heading-actions .conversation-navigator-trigger[aria-label="会话概览"]');
    await until(() => Boolean(document.querySelector(".conversation-navigator:popover-open")));
    await until(() =>
      Boolean(document.querySelector('.conversation-navigator:popover-open [data-session-id="session-running"][data-session-state="running"] .running-spinner')),
    );
    await shows(".conversation-navigator:popover-open .conversation-nav-archived", "排查根因");
    await click('.conversation-navigator:popover-open [data-session-id="older-running"] button[aria-label="恢复会话"]', "");
    await until((selector) =>
      [...document.querySelectorAll(`${selector} button`)].some((el) => el.textContent.includes("排查根因")),
      sessionTabsSelector,
    );

    await page(() => { window.todoDetailFixture.confirm = true; });
    await click('.todo-heading-actions .conversation-navigator-trigger[aria-label="会话概览"]');
    await until(() => Boolean(document.querySelector('.conversation-navigator:popover-open [data-session-id="older-running"]')));
    const bootstrapsBeforeDelete = await page(() =>
      window.todoDetailFixture.calls.filter((entry) => entry.method === "app.bootstrap").length);
    await click('.conversation-navigator:popover-open [data-session-id="older-running"] button[aria-label="删除会话"]', "");
    await until((selector) =>
      ![...document.querySelectorAll(`${selector} button`)].some((el) => el.textContent.includes("排查根因")),
      sessionTabsSelector,
    );
    assert.equal(await page(() =>
      window.todoDetailFixture.calls.filter((entry) => entry.method === "app.bootstrap").length), bootstrapsBeforeDelete,
      "Deleting a Todo conversation should not refetch the full snapshot");
    assert.deepEqual(
      await page(() =>
        window.todoDetailFixture.calls
          .filter((entry) => ["session.rename", "session.archive", "session.restore", "session.delete"].includes(entry.method))
          .map((entry) => ({ method: entry.method, sessionId: entry.params.sessionId })),
      ),
      [
        { method: "session.rename", sessionId: "older-running" },
        { method: "session.archive", sessionId: "older-running" },
        { method: "session.restore", sessionId: "older-running" },
        { method: "session.delete", sessionId: "older-running" },
      ],
    );

    const assertDualReviewHeader = async (pageLabel) => {
      const header = await detailHeaderSnapshot();
      assert.equal(header.title, "DSH review", `${pageLabel}: should stay on the DSH review Todo`);
      assert.ok(header.meta.includes("Actual executor"),
        `${pageLabel}: header meta must stay rendered so absence checks cannot pass vacuously`);
      assert.ok(header.reviewChips.some((text) => text.includes("待验收")),
        `${pageLabel}: review status should stay the primary header state, got ${JSON.stringify(header.reviewChips)}`);
      assert.equal(header.runningChips, 0, `${pageLabel}: concurrent running must not add a running link`);
      assert.equal(header.text.includes("Agent 执行中"), false, `${pageLabel}: concurrent running must not show Agent 执行中`);
      assert.equal(header.stageChips.length, 0, `${pageLabel}: review step should replace the generic stage chip`);
      assert.equal(header.stageLinks, 0, `${pageLabel}: review pages must not add a 查看交付 button`);
      assert.equal(header.actions.some((text) => text.includes("查看交付")), false,
        `${pageLabel}: review pages must not add a 查看交付 button, got ${JSON.stringify(header.actions)}`);
    };

    // Dual-state (pending review + concurrent running session): every page keeps 待验收 as the
    // primary header state without an extra running link or delivery shortcut.
    const dualReview = {
      id: "running-dual-review",
      todoId: "running",
      sessionId: "newer-idle",
      title: "Dual-state review",
      detail: "Dual-state delivery details",
      action: { kind: "todoComplete" },
      status: "pending",
      autoAuthorized: false,
      createdAt: "2026-12-04T09:10:00Z",
    };
    await page((action) => window.todoDetailFixture.pushEvent({ type: "pendingActionUpserted", action }), dualReview);
    await until(() =>
      document.querySelector('.todo-detail-header .todo-detail-step[data-step="review"]')?.innerText.includes("待验收"),
    );
    for (const pageLabel of nonConversationTabs) {
      await tab(pageLabel);
      await shows(".todo-detail-nav [aria-pressed=true]", pageLabel);
      await assertDualReviewHeader(pageLabel);
    }
    await tab("对话");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await assertDualReviewHeader("对话");
    await until(() => {
      const spinner = document.querySelector(
        '.conversation-reader-tab[data-session-id="session-running"][data-session-state="running"] .running-spinner',
      );
      return Boolean(spinner?.getClientRects().length);
    });
    await tab("概览");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await assertDualReviewHeader("概览");
    await until(() => {
      const card = document.querySelector("#todo-action-running-dual-review");
      const approve = [...(card?.querySelectorAll("button") ?? [])].find((button) =>
        button.textContent.includes("验收完成"));
      return Boolean(card?.getClientRects().length && card.innerText.includes("Dual-state review") &&
        approve?.getClientRects().length);
    });
    await page((action) => window.todoDetailFixture.pushEvent({
      type: "pendingActionUpserted",
      action: { ...action, status: "rejected" },
    }), dualReview);

    // Chief pre-review and the executing Agent's long delivery have separate sources.
    const chiefReviewAt = "2026-12-04T10:30:00Z";
    const chiefTodo = {
      id: "chief-review-e2e", title: "Chief Review E2E", description: "Verify the delivery",
      doneWhen: "All checks green", doneWhenRevision: "cr-v1", status: "in_progress",
      priority: "medium", quadrant: "urgent_important", tags: [], workspaceIds: [],
      temporaryWorkspace: true, pullRequests: [], progress: 90, plan: [],
      createdAt: chiefReviewAt, updatedAt: chiefReviewAt,
    };
    const chiefSubmission = {
      id: "chief-action-e2e", sessionId: "chief-submitting-session", todoId: chiefTodo.id,
      title: "Deliver final build", action: { kind: "todoComplete" }, status: "pending",
      autoAuthorized: false, createdAt: chiefReviewAt,
      detail: [
        "## Delivery test report",
        "- Ran the acceptance suite and verified the build artifacts.\n".repeat(35),
        "### End of delivery",
        "[Release evidence](https://example.com/evidence)",
      ].join("\n\n"),
      completionSnapshot: {
        doneWhen: chiefTodo.doneWhen, doneWhenRevision: chiefTodo.doneWhenRevision,
        branch: "agenta/chief-review", pullRequests: [],
      },
      chiefReview: {
        status: "running", agentId: "default-agent", agentName: "助手", round: 1, maxRounds: 2,
        summary: "", checks: [], updatedAt: chiefReviewAt,
      },
    };
    const chiefCard = `#todo-action-${chiefSubmission.id}`;
    const chiefDetails = `${chiefCard} ${reviewDetails}`;
    await page((todo, action) => {
      const { pushEvent } = window.todoDetailFixture;
      pushEvent({ type: "todoUpserted", todo });
      pushEvent({ type: "sessionUpserted", session: {
        id: action.sessionId, todoId: todo.id, title: "Delivery conversation", agentId: "executor",
        status: "waiting_input", runtime: "fake", model: "fake-smart", effort: "medium",
        createdAt: action.createdAt, updatedAt: action.createdAt,
      } });
      pushEvent({ type: "pendingActionUpserted", action });
    }, chiefTodo, chiefSubmission);
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Chief Review E2E");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows(".todo-detail-step", "总管初审中");
    await tab("概览");
    await shows(`${chiefCard} .chief-review-badge`, "总管初审中");
    await page((action) => {
      window.todoDetailFixture.pushEvent({ type: "pendingActionUpserted", action: {
        ...action, chiefReview: {
          ...action.chiefReview, status: "failed", updatedAt: "2026-12-04T10:30:30Z",
          summary: "初审结论冲突，总判定为通过，但第 2 项「回归测试」未通过",
          checks: [
            { criterion: "编译", passed: true, note: "成功" },
            { criterion: "回归测试", passed: false, note: "有一条失败" },
          ],
        },
      } });
    }, chiefSubmission);
    await shows(`${chiefCard} .chief-review-badge`, "初审异常 · 已转人工");
    await shows(`${chiefCard} .chief-review-summary`, "第 2 项「回归测试」未通过");
    await click(`${chiefDetails} > summary`, reviewDisclosure);
    await shows(`${chiefDetails} .chief-review-check.miss`, "有一条失败");
    await shows(`${chiefCard} .approval-actions`, "退回修改");
    await shows(`${chiefCard} .approval-actions`, "验收完成");
    await click(`${chiefDetails} > summary`, reviewDisclosure);
    await page((todo, action) => {
      const now = "2026-12-04T10:31:00Z";
      const { pushEvent } = window.todoDetailFixture;
      pushEvent({ type: "pendingActionUpserted", action: { ...action, chiefReview: {
        ...action.chiefReview, status: "passed", updatedAt: now,
        summary: "所有检查项均通过。" + "构建结果和测试记录均与任务要求一致。".repeat(20),
        checks: [{ criterion: "单测全绿", passed: true, note: "45/45 passed" }],
      } } });
      pushEvent({ type: "todoUpserted", todo: {
        ...todo, status: "needs_me", needsMeReason: `等待批准：${action.title}`, updatedAt: now,
      } });
    }, chiefTodo, chiefSubmission);
    await shows(`${chiefCard} .chief-review-badge`, "总管初审通过");
    await shows(`${chiefCard} .chief-review-head`, "模型初审 · 助手");
    await shows(`${chiefCard} .chief-review-summary`, "所有检查项均通过");
    await shows(`${chiefCard} .todo-action-source`, "执行 Agent 提交 · Delivery conversation");
    assert.equal(await page((card, details) => {
      const summary = document.querySelector(`${card} .chief-review-summary`);
      const review = document.querySelector(details);
      return !review.open && !review.querySelector("dl").checkVisibility() &&
        summary.scrollHeight > summary.clientHeight;
    }, chiefCard, chiefDetails), true);
    await click(`${chiefDetails} > summary`, reviewDisclosure);
    await until((selector) => {
      const summary = document.querySelector(selector);
      return summary.scrollHeight === summary.clientHeight;
    }, `${chiefCard} .chief-review-summary`);
    await shows(`${chiefDetails} .chief-review-checks`, "单测全绿");
    await shows(chiefDetails, "All checks green");
    await shows(`${chiefDetails} .todo-review-markdown h3`, "End of delivery");
    assert.equal(await page((details) => document.querySelector(`${details} .todo-review-markdown a`)?.href,
      chiefDetails), "https://example.com/evidence");
    await click(`${chiefDetails} > summary`, reviewDisclosure);
    await click(`${chiefCard} button`, "验收完成");
    await shows(".todo-detail-meta", "已完成");
    await shows(`.approval-history ${chiefCard}`, "已验收");
    await until((details) => document.querySelector(details)?.open === false, chiefDetails);
    await click(`${chiefDetails} > summary`, reviewDisclosure);
    await shows(`${chiefDetails} .todo-review-markdown h3`, "End of delivery");
    assert.deepEqual(
      await page((id) => window.todoDetailFixture.calls.filter(({ method, params }) =>
        method === "approval.resolve" && params.id === id), chiefSubmission.id),
      [{ method: "approval.resolve", params: { id: chiefSubmission.id, decision: "approve" } }],
    );

    // Inline askUser flow + clean Q&A card + overview CSS fixes.
    await page(() => {
      const now = "2026-12-04T11:00:00Z";
      window.todoDetailFixture.pushEvent({
        type: "todoUpserted",
        todo: {
          id: "qa-todo-e2e",
          title: "Inline QA & Overview E2E",
          description: "Verify inline question card, Q&A answer card, and overview CSS",
          doneWhen: "All green",
          doneWhenRevision: "qa-v1",
          status: "needs_me",
          needsMeReason: "等待回答：qa-action-e2e",
          priority: "medium",
          quadrant: "urgent_important",
          dueAt: null,
          plannedStartAt: null,
          prerequisiteIds: [],
          groupId: null,
          assigneeAgentId: null,
          tags: [],
          workspaceIds: [],
          temporaryWorkspace: true,
          source: null,
          parentId: null,
          pullRequests: [],
          progress: 100,
          progressReport: {
            percent: 100,
            summary: "第一行摘要\n第二行详情",
            agentId: "default-agent",
            sessionId: "qa-session-1",
            reportedAt: now,
          },
          plan: [],
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "sessionUpserted",
        session: {
          id: "qa-session-1",
          todoId: "qa-todo-e2e",
          title: "排查首轮日志",
          status: "waiting_input",
          runtime: "fake",
          model: "fake-smart",
          effort: "medium",
          createdAt: "2026-12-04T10:55:00Z",
          updatedAt: now,
          unread: false,
          eventCount: 1,
          defaultApprovalReviewer: "user",
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "sessionUpserted",
        session: {
          id: "qa-session-2",
          todoId: "qa-todo-e2e",
          title: "补充实时采样",
          status: "waiting_input",
          runtime: "fake",
          model: "fake-smart",
          effort: "medium",
          createdAt: now,
          updatedAt: now,
          unread: false,
          eventCount: 1,
          defaultApprovalReviewer: "user",
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "pendingActionUpserted",
        action: {
          id: "qa-action-e2e",
          sessionId: "qa-session-2",
          todoId: "qa-todo-e2e",
          title: "Agent 提问",
          detail: "是否继续按实时 trace 抓取？",
          action: { kind: "askUser" },
          status: "pending",
          autoAuthorized: false,
          result: null,
          createdAt: now,
          resolvedAt: null,
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "pendingActionUpserted",
        action: {
          id: "qa-legacy-completion", sessionId: "qa-session-2", todoId: "qa-todo-e2e",
          title: "Legacy submission", detail: "Stored delivery notes",
          action: { kind: "todoComplete" }, status: "pending", createdAt: "2026-12-04T10:58:00Z",
        },
      });
    });
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Inline QA & Overview E2E");
    await shows(".todo-detail-step", "待回答");
    assert.equal(await page(() => document.querySelector(".todo-heading-actions").innerText.includes("继续这段对话")), false);
    await shows("#todo-action-qa-action-e2e", "来源会话 · 补充实时采样");
    await shows("#todo-action-qa-action-e2e", "是否继续按实时 trace 抓取？");
    const legacy = "#todo-action-qa-legacy-completion";
    assert.equal(await page((selector) => document.querySelector(selector).open, legacy), false);
    await click(`${legacy} > summary`, "Legacy submission");
    await shows(legacy, "执行 Agent 提交 · 补充实时采样");
    await shows(legacy, "本次提交未保存完成标准");
    await disabled(`${legacy} button`, "验收完成");
    assert.equal(await page(() => document.querySelector(".todo-approvals .approval-card")?.id), "todo-action-qa-action-e2e");
    await click(`${legacy} ${reviewDetails} > summary`, reviewDisclosure);
    await shows(`${legacy} ${reviewDetails}`, "提交时未保存");
    await shows(`${legacy} ${reviewDetails}`, "All green");
    await shows(`${legacy} ${reviewDetails}`, "Stored delivery notes");
    await click(`${legacy} ${reviewDetails} > summary`, reviewDisclosure);
    await shows(".todo-progress-section .todo-field-content", "第一行摘要\n第二行详情");
    await shows(".todo-progress-section h3", "最近进展 · 100%");
    await shows(".todo-progress-section button", "查看汇报会话");
    assert.deepEqual(
      await page(() => {
        const summary = document.querySelector(".todo-progress-section .todo-field-content");
        const card = document.querySelector("#todo-action-qa-action-e2e");
        return {
          whiteSpace: summary ? getComputedStyle(summary).whiteSpace : "",
          repeatedInHeader: document.querySelector(".todo-detail-header").innerText.includes("第一行摘要"),
          hasBorder: card ? getComputedStyle(card).borderTopWidth !== "0px" : false,
        };
      }),
      { whiteSpace: "pre-wrap", repeatedInHeader: false, hasBorder: true },
    );

    assert.match(await buttonIcon("#todo-action-qa-action-e2e button", "查看提交会话"), /lucide-history/);
    await click("#todo-action-qa-action-e2e button", "查看提交会话");
    await shows(".todo-history-banner", "只读回看");
    await shows(".todo-history-banner button", "返回审批与验收");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-session-body [data-composer-input='true']"))), false);
    await click(".todo-history-banner button", "返回审批与验收");
    await click("#todo-action-qa-action-e2e button", "去会话中回答");
    await until(() =>
      Boolean(document.querySelector('.conversation-reader-tab[data-session-id="qa-session-2"][data-session-state="waiting_question"] .conversation-tab-attention-dot')),
    );
    await shows(".pending-question-banner", "是否继续按实时 trace 抓取？");
    await shows(".todo-sessions-pending-banner", "有 1 项待你确认：Legacy submission");
    await setField(".pending-question-input", "先捞取最近 10 分钟 trace");
    await click(".pending-question-banner button", "回答并继续");
    await until(() => !document.querySelector(".pending-question-banner"));
    await shows(".qa-answer-card .qa-question-label", "回答了提问");
    await shows(".qa-answer-card .qa-answer-body", "先捞取最近 10 分钟 trace");
    assert.equal(
      await page(() => document.body.innerText.includes("用户已回答你在这段会话提出的问题")),
      false,
    );

    // Optional checkout mode & custom base branch selection for Git-repo Todos
    await page(() => {
      const now = new Date().toISOString();
      window.todoDetailFixture.pushEvent({
        type: "workspaceUpserted",
        workspace: {
          id: "git-repo",
          name: "Repo fixture",
          path: "/fixture/git-repo",
          kind: "repo",
          gitRemote: null,
          defaultBranch: "main",
          defaultGroupId: null,
          createdAt: now,
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "todoUpserted",
        todo: {
          id: "checkout-todo-e2e",
          title: "Checkout mode & base branch E2E",
          status: "in_progress",
          description: "Test custom base and local mode",
          doneWhen: "Checks pass",
          priority: "medium",
          quadrant: "not_urgent_important",
          progress: 0,
          temporaryWorkspace: false,
          tags: [],
          workspaceIds: ["git-repo"],
          plan: [],
          pullRequests: [],
          prerequisiteIds: [],
          projectId: "personal",
          createdAt: now,
          updatedAt: now,
        },
      });
    });
    await click(".todo-row", "Checkout mode & base branch E2E");
    await tab("对话");
    await shows('[data-composer-checkout-trigger][data-checkout-mode="worktree"]', "独立分支 · main");
    assert.equal(
      await page(() => window.todoDetailFixture.calls.some((c) => c.method === "workspace.branches")),
      false,
    );
    await click('[data-composer-checkout-trigger]', "");
    await shows('[data-composer-checkout-menu] [data-checkout-branch="feature/release"]', "feature/release");
    assert.equal(
      await page(() => window.todoDetailFixture.calls.some(
        (c) => c.method === "workspace.branches" && c.params?.workspaceId === "git-repo",
      )),
      true,
    );
    await click('[data-composer-checkout-menu] [data-checkout-branch="feature/release"]', "feature/release");
    await until(() => !document.querySelector("[data-composer-checkout-menu]"));
    await shows('[data-composer-checkout-trigger][data-checkout-mode="worktree"]', "独立分支 · feature/release");
    await setField('.todo-session-body [data-composer-input="true"]', "Custom base prompt");
    await click(".todo-composer .send-button", "");
    await until(() =>
      window.todoDetailFixture.calls.some(
        (c) => c.method === "session.create" && c.params?.todoId === "checkout-todo-e2e" && c.params?.baseBranch === "feature/release",
      ),
    );

    await click(".todo-new-session", "新会话");
    await shows('[data-composer-checkout-trigger][data-checkout-mode="worktree"]', "独立分支 · main");
    await click('[data-composer-checkout-trigger]', "");
    await click('[data-composer-checkout-menu] [role="radio"]', "本地目录");
    await shows('[data-composer-checkout-menu]', "当前本地分支：main");
    await shows('[data-composer-checkout-trigger][data-checkout-mode="local"]', "本地目录");
    await page(() => document.querySelector("[data-composer-checkout-trigger]")?.click());
    await until(() => !document.querySelector("[data-composer-checkout-menu]"));
    await setField('.todo-session-body [data-composer-input="true"]', "Local mode prompt");
    await click(".todo-composer .send-button", "");
    await until(() =>
      window.todoDetailFixture.calls.some(
        (c) => c.method === "session.create" && c.params?.todoId === "checkout-todo-e2e" && c.params?.checkoutMode === "local",
      ),
    );
    await until(() =>
      [...document.querySelectorAll(".composer-footer-left .composer-footer-pill")].some((el) =>
        el.textContent.includes("本地目录"),
      ),
    );
    await tab("变更");
    await shows(".todo-workflow-body", "main（本地目录）");
    await shows(".todo-workflow-body", "当前会话直接在本地主目录中修改，无需合并或清理 worktree。");
    assert.equal(
      await page(() => [...document.querySelectorAll(".todo-workflow-actions button")].map((b) => b.textContent.trim()).join("|")),
      "刷新",
    );

    // Todo-level local checkout mode preselects local in composer/overview, can be edited to worktree+custom base,
    // and composer can still override back to repo default branch (`main`).
    await page(() => {
      const now = new Date().toISOString();
      window.todoDetailFixture.pushEvent({
        type: "todoUpserted",
        todo: {
          id: "checkout-local-todo-e2e",
          title: "Todo checkout edit E2E",
          status: "ready",
          description: "Start in local mode and edit to custom base",
          doneWhen: "Checks pass",
          priority: "medium",
          quadrant: "not_urgent_important",
          progress: 0,
          temporaryWorkspace: false,
          checkoutMode: "local",
          baseBranch: null,
          tags: [],
          workspaceIds: ["git-repo"],
          plan: [],
          pullRequests: [],
          prerequisiteIds: [],
          projectId: "personal",
          createdAt: now,
          updatedAt: now,
        },
      });
    });
    await click(".todo-row", "Todo checkout edit E2E");
    await shows(".todo-properties summary", "Repo fixture · 本地目录");
    await tab("对话");
    await shows('[data-composer-checkout-trigger][data-checkout-mode="local"]', "本地目录");

    await click('.todo-detail-edit[aria-label="编辑"]', "");
    await until(() => Boolean(document.querySelector('[data-todo-checkout-mode="local"]')));
    await page(() => { document.querySelector('[data-checkout-option="worktree"]').click(); });
    await until(() => Boolean(document.querySelector('[data-todo-checkout-mode="worktree"]')));
    await until(() => Boolean(document.querySelector("#edit-todo-base-branch option[value='feature/release']")));
    await setField("#edit-todo-base-branch", "feature/release");
    await click(".modal-foot button", "保存");
    await until(() =>
      window.todoDetailFixture.calls.some(
        (c) =>
          c.method === "todo.update" &&
          c.params?.id === "checkout-local-todo-e2e" &&
          c.params?.checkoutMode === "worktree" &&
          c.params?.baseBranch === "feature/release",
      ),
    );
    await shows('[data-composer-checkout-trigger][data-checkout-mode="worktree"]', "独立分支 · feature/release");
    await tab("概览");
    await shows(".todo-properties summary", "Repo fixture · feature/release");
    await tab("对话");
    await click('[data-composer-checkout-trigger]', "");
    await shows('[data-composer-checkout-menu] [data-checkout-branch="main"]', "main");
    await click('[data-composer-checkout-menu] [data-checkout-branch="main"]', "main");
    await until(() => !document.querySelector("[data-composer-checkout-menu]"));
    await shows('[data-composer-checkout-trigger][data-checkout-mode="worktree"]', "独立分支 · main");
    await setField('.todo-session-body [data-composer-input="true"]', "Override back to main");
    await click(".todo-composer .send-button", "");
    await until(() =>
      window.todoDetailFixture.calls.some(
        (c) =>
          c.method === "session.create" &&
          c.params?.todoId === "checkout-local-todo-e2e" &&
          c.params?.baseBranch === "main",
      ),
    );

    // TASK-STALLED-ATTENTION: Stalled NeedsMe todo opens Dialog tab directly with actionable banner
    await page(() => {
      const now = new Date().toISOString();
      window.todoDetailFixture.pushEvent({
        type: "sessionUpserted",
        session: {
          id: "stalled-session-e2e",
          todoId: "stalled-todo-e2e",
          title: "Stalled Antigravity turn",
          status: "running",
          runtime: "antigravity",
          model: "gemini-4-neon",
          effort: "high",
          createdAt: "2026-12-04T12:00:00Z",
          updatedAt: now,
          unread: false,
          eventCount: 1,
          defaultApprovalReviewer: "user",
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "todoUpserted",
        todo: {
          id: "stalled-todo-e2e",
          title: "Stalled attention E2E",
          status: "needs_me",
          needsMeReason: "会话长时间没有新进展，请检查运行状态",
          description: "Should land on sessions tab with recovery banner",
          doneWhen: "Done",
          priority: "high",
          quadrant: "urgent_important",
          progress: 0,
          temporaryWorkspace: true,
          tags: [],
          workspaceIds: [],
          plan: [],
          pullRequests: [],
          prerequisiteIds: [],
          projectId: "personal",
          createdAt: "2026-12-04T12:00:00Z",
          updatedAt: now,
        },
      });
    });
    await click(".todo-row", "Stalled attention E2E");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await shows(".todo-attention-banner", "会话长时间没有新进展，请检查运行状态");
    await shows(".todo-attention-banner button", "停止当前回合");
    await click(".todo-attention-banner button", "恢复进行中");
    await until(() =>
      window.todoDetailFixture.calls.some(
        (c) => c.method === "todo.update" && c.params?.id === "stalled-todo-e2e" &&
          c.params?.status === "in_progress" && c.params?.clearNeedsMe === true,
      ),
    );
    await until(() => !document.querySelector(".todo-attention-banner"));

    // TASK-RESTART-RESUME: Restart-interrupted Todo offers one-click "恢复原会话" button
    await page(() => {
      const now = new Date().toISOString();
      window.todoDetailFixture.pushEvent({
        type: "sessionUpserted",
        session: {
          id: "restart-session-e2e",
          todoId: "restart-todo-e2e",
          title: "Interrupted Antigravity turn",
          status: "interrupted",
          runtime: "antigravity",
          model: "gemini-4-neon",
          effort: "high",
          nativeSessionId: "native-restart-e2e",
          createdAt: "2026-12-04T12:00:00Z",
          updatedAt: now,
          unread: false,
          eventCount: 2,
          defaultApprovalReviewer: "user",
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "sessionEvent",
        event: {
          id: "restart-error-e2e",
          sessionId: "restart-session-e2e",
          seq: 2,
          kind: "error",
          text: "恢复原会话超时，消息尚未发送",
          createdAt: now,
          data: null,
        },
      });
      window.todoDetailFixture.pushEvent({
        type: "todoUpserted",
        todo: {
          id: "restart-todo-e2e",
          title: "Restart resume E2E",
          status: "needs_me",
          needsMeReason: "后台服务已重启，会话已中断，发消息可继续",
          description: "Should show resume original session action",
          doneWhen: "Done",
          priority: "high",
          quadrant: "urgent_important",
          progress: 0,
          temporaryWorkspace: true,
          tags: [],
          workspaceIds: [],
          plan: [],
          pullRequests: [],
          prerequisiteIds: [],
          projectId: "personal",
          createdAt: "2026-12-04T12:00:00Z",
          updatedAt: now,
        },
      });
    });
    await click(".todo-row", "Restart resume E2E");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await shows(".session-conversation", "Interrupted Antigravity turn");
    await shows(".session-conversation", "恢复原会话超时，消息尚未发送");
    await shows(".todo-attention-banner", "Agenta 重启时，上轮执行中断");
    await shows(".todo-attention-banner", "清除提醒");
    await shows(".todo-attention-banner button", "恢复原会话");
    await click(".todo-attention-banner button", "恢复原会话");
    await until(() =>
      window.todoDetailFixture.calls.some(
        (c) => c.method === "session.resume" && c.params?.sessionId === "restart-session-e2e",
      ),
    );
    await shows(".todo-attention-banner", "正在恢复原会话");
    await page(() => window.todoDetailFixture.finishResume());
    await until(() => !document.querySelector(".todo-attention-banner"));

    // The latest unread conversation may be neither first by creation time nor most recently updated.
    await page(() => {
      const send = window.todoDetailFixture.pushEvent;
      const at = "2026-12-04T08:00:00Z";
      const todo = {
        id: "updates", title: "Check unread", status: "in_progress", description: "", doneWhen: "",
        priority: "medium", progress: 0, temporaryWorkspace: true, tags: [], workspaceIds: [], plan: [],
        pullRequests: [], prerequisiteIds: [], createdAt: at, updatedAt: at,
      };
      send({ type: "todoUpserted", todo });
      for (const [id, hour] of [["first", "08"], ["unread", "09"], ["latest", "10"]]) {
        const timestamp = `2026-12-04T${hour}:00:00Z`;
        send({ type: "sessionUpserted", session: {
          id, todoId: todo.id, title: `Thread ${id}`, status: "waiting_input", runtime: "fake",
          model: "fake-smart", effort: "medium", createdAt: timestamp, updatedAt: timestamp,
          unread: id === "unread", eventCount: 1, defaultApprovalReviewer: "user",
        } });
      }
    });
    await shows('[data-todo-id="updates"] .todo-item-next', "有新回复");
    await click(".todo-row", "Check unread");
    await shows(".conversation-reader-tab[data-active]", "Thread unread");
    await tab("概览");
    await click(".todo-heading-actions button", "查看对话");
    await shows(".conversation-reader-tab[data-active]", "Thread unread");
    await page(() => {
      const send = window.todoDetailFixture.pushEvent;
      for (const kind of ["askUser", "larkReply"]) {
        send({ type: "pendingActionUpserted", action: {
          id: kind, sessionId: "latest", todoId: "updates", title: `Check ${kind}`, detail: "Fixture request",
          action: kind === "larkReply" ? { kind, text: "Fixture only" } : { kind }, status: "pending",
          createdAt: kind === "askUser" ? "2026-12-04T08:00:00Z" : "2026-12-04T09:00:00Z",
        } });
      }
    });
    await shows('[data-todo-id="updates"] .todo-item-next', "待审批");
    await until(() => (document.querySelector('[data-todo-id="updates"] .todo-item-next')?.getAttribute("data-tooltip") ?? "").includes("Check larkReply"));
    await shows(".conversation-reader-tab[data-active]", "Thread unread");
    // A live request must not take over the current tab. Selecting its row again is explicit.
    await click(".todo-row", "Check unread");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows(".todo-approvals .approval-card[open]", "Check larkReply");
    assert.equal(await page(() => document.querySelectorAll(".todo-approvals .approval-card[open]").length), 1);
    await click("#todo-action-askUser summary", "Check askUser");
    await shows("#todo-action-askUser[open]", "你的答复");

    await tab("对话");
    await shows(".conversation-reader-tab[data-active]", "Thread unread");
    window.setContentSize(410, 770);
    await click(".agenda-narrow-back button", "返回列表");
    await until(() => document.activeElement?.dataset.todoId === "updates");
    await click(".todo-row", "Check unread");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows("#todo-action-larkReply[open]", "Check larkReply");

    // Command IDs are local to a runtime. Both sessions can be waiting for request "1".
    await click(".agenda-narrow-back button", "返回列表");
    const commandTitle = "需要批准：执行命令";
    const commandSession = (id, agentId, updatedAt) => ({
      id, agentId, todoId: "solo", groupId: "delegation-team", title: "Shared title",
      runtime: "fake", model: "fake-smart", status: "waiting_approval", createdAt: updatedAt, updatedAt,
      pendingApproval: { id: "1", sessionId: id, kind: "command", title: commandTitle, command: `check-${id}`,
        options: [{ id: "allow", label: "批准", tone: "primary" }], createdAt: updatedAt },
    });
    const pushSession = (session) => page((session) =>
      window.todoDetailFixture.pushEvent({ type: "sessionUpserted", session }), session);
    const leadCommand = commandSession("solo-session", "default-agent", "2026-12-04T12:02:00Z");
    const memberCommand = {
      ...commandSession("review-command", "member-agent", "2026-12-04T12:01:00Z"),
      assignment: { sourceSessionId: leadCommand.id, sourceAgentId: leadCommand.agentId, title: "Review" },
    };
    const card = ".todo-session-body > .approval-card";
    const commandSource = "Fake · 执行命令";
    await pushSession(leadCommand);
    await click(".todo-row", "Solo collaboration fixture");
    await shows(`${card} h3`, commandSource);
    assert.equal(await page((selector) => document.querySelector(selector).ariaLabel, card), commandSource);
    assert.equal(await page(() => Boolean(document.querySelector(".todo-stage-link"))), false);

    await pushSession({ ...commandSession("old-command", "executor", "2026-12-04T12:03:00Z"), status: "archived" });
    await pushSession(memberCommand);
    await pushSession(memberCommand);
    await shows(".todo-detail-step", "2 项待审批");
    await shows(`${card} .approval-requester`, "组长 Default executor");
    await shows(`${card} h3`, commandSource);
    assert.equal(await page((selector) => document.querySelector(selector).ariaLabel, card),
      `组长 Default executor · ${commandSource}`);
    await shows(".todo-stage-link", "下一项审批");
    await click(".todo-stage-link", "Review member");
    await shows(`${card} .approval-requester`, "成员 Review member");
    await shows(`${card} h3`, commandSource);
    assert.equal(await page((selector) => document.querySelector(selector).ariaLabel, card),
      `成员 Review member · ${commandSource}`);
    await shows(`${card} code`, "check-review-command");
    await shows(".todo-detail-owner", "Review member");
    await click(".todo-stage-link", "Default executor");
    await shows(`${card} code`, "check-solo-session");
    await tab("概览");
    await shows(".todo-heading-actions .primary-button", "查看审批");
    await click(".todo-heading-actions .primary-button", "Default executor");
    await shows(`${card} code`, "check-solo-session");
    await click(`${card} button`, "批准");
    await shows(".todo-detail-step", "1 项待审批");
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.approve")),
      [{ method: "session.approve", params: { sessionId: leadCommand.id, approvalId: "1", decision: "allow" } }]);
    await click(".todo-stage-link", "Review member");
    await shows(`${card} code`, "check-review-command");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-stage-link"))), false);

    // Legacy review submitted before the last member was adopted. Keep the
    // live count distinct from a frozen submission and allow returning it.
    const idleMember = { ...memberCommand, pendingApproval: null, status: "waiting_input" };
    await pushSession({ ...leadCommand, pendingApproval: null, status: "waiting_input" });
    await pushSession(idleMember);
    await page(() => window.todoDetailFixture.pushEvent({ type: "pendingActionUpserted", action: {
      id: "team-review", todoId: "solo", sessionId: "solo-session", status: "pending",
      action: { kind: "todoComplete" }, title: "Check team evidence", detail: "Review evidence",
      completionSnapshot: { doneWhen: "Verify the checks", doneWhenRevision: null, pullRequests: [] },
      createdAt: "2026-12-04T12:03:00Z",
    } }));
    await tab("概览");
    await shows(".todo-detail-meta .todo-detail-team", "0/1 项分工已采纳");
    assert.equal(await page(() => getComputedStyle(document.querySelector(".todo-detail-team")).whiteSpace), "nowrap");
    await shows("#todo-action-team-review", "还有 1 份分工未采纳");
    await disabled("#todo-action-team-review button", "验收完成");
    await pushSession({ ...idleMember, assignment: {
      ...idleMember.assignment, acceptedAt: "2026-12-04T12:05:00Z", note: "Verified after submission",
    } });
    await shows(".todo-detail-meta .todo-detail-team", "1/1 项分工已采纳");
    await click("#todo-action-team-review .todo-review-details > summary", reviewDisclosure);
    await shows("#todo-action-team-review .todo-contribution", "提交后采纳");
    await shows("#todo-action-team-review .todo-contribution", "Verified after submission");

    // Cancelled assignments no longer block acceptance, stay out of the adoption
    // receipt list, and remain visible in the live team counts.
    const cancelledMember = {
      ...idleMember, id: "solo-cancelled-member", title: "Cancelled member",
      status: "failed", lastTurnOutcome: "failed",
      assignment: {
        ...idleMember.assignment, acceptedAt: null, note: null,
        cancelledAt: "2026-12-04T12:06:00Z", cancelReason: "不再需要", takenOverByLead: false,
      },
    };
    await pushSession(cancelledMember);
    await shows(".todo-detail-meta .todo-detail-team", "1/2 项分工已采纳 · 1 项已取消");
    assert.equal(await page(() => Boolean(document.querySelector("#todo-action-team-review button:disabled"))), false,
      "Cancelled assignments do not block final acceptance");
    assert.equal(await page(() => document.querySelector("#todo-action-team-review")?.innerText.includes("未采纳")), false);
    await shows("#todo-action-team-review .todo-contribution", "Verified after submission");
    assert.equal(await page(() => [...document.querySelectorAll("#todo-action-team-review .todo-contribution")]
      .some((node) => node.textContent.includes("Cancelled member"))), false,
      "Cancelled assignments never appear as adoption receipts");

    // Scheduled follow-up waiting banner & collapsible followup wakeup milestone
    const followupRoutine = () => ({
      id: "solo-followup",
      todoId: "solo",
      originSessionId: "solo-session",
      title: "定时跟进",
      prompt: "Verify RDMA warmup counters",
      timezone: "UTC",
      cadence: "once",
      firstRunAt: new Date(Date.now() + 120_000).toISOString(),
      nextRunAt: new Date(Date.now() + 120_000).toISOString(),
      enabled: true,
      createdAt: "2026-12-04T08:00:00Z",
      updatedAt: "2026-12-04T08:00:00Z",
    });
    window.setContentSize(1200, 780);
    await tab("对话");
    if (await page(() => Boolean(document.querySelector(".team-back")))) {
      await click(".team-back", "组长");
    }
    await page((routine) => window.todoDetailFixture.pushEvent({ type: "routineUpserted", routine }), followupRoutine());
    await shows(".composer-followup-banner", "等待定时跟进");
    await shows(".composer-followup-banner", "Verify RDMA warmup counters");
    await click(".composer-followup-banner button", "取消等待");
    await until(() => !document.querySelector(".composer-followup-banner"));
    assert.deepEqual(
      await page(() => window.todoDetailFixture.calls.filter((c) => c.method === "session.followupCancel")),
      [{ method: "session.followupCancel", params: { sessionId: "solo-session" } }],
    );

    await page((routine) => window.todoDetailFixture.pushEvent({ type: "routineUpserted", routine }), followupRoutine());
    await shows(".composer-followup-banner", "Verify RDMA warmup counters");
    await click(".composer-followup-banner button", "立即继续");
    await until(() => !document.querySelector(".composer-followup-banner"));
    assert.deepEqual(
      await page(() => window.todoDetailFixture.calls.filter((c) => c.method === "session.followupRunNow")),
      [{ method: "session.followupRunNow", params: { sessionId: "solo-session" } }],
    );

    await page(() => window.todoDetailFixture.pushEvent({
      type: "sessionEvent",
      event: {
        id: "solo-followup-wakeup",
        sessionId: "solo-session",
        seq: 2,
        kind: "user_message",
        text: "Verify RDMA warmup counters",
        createdAt: new Date().toISOString(),
        data: { scheduledFollowup: true, routineId: "solo-followup" },
      },
    }));
    await shows(".transcript-milestone", "定时跟进已触发");
    assert.equal(await page(() => [...document.querySelectorAll(".transcript-user-message, [data-role='user']")]
      .some((el) => el.textContent.includes("Verify RDMA warmup counters"))), false);
    await click("details.transcript-milestone > summary", "定时跟进已触发");
    await shows("details.transcript-milestone[open]", "Verify RDMA warmup counters");

    // The opt-in fresh session flag reaches delegation.create only when checked.
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Delegation fixture");
    await tab("对话");
    await click(".team-trigger", "份分工");
    await click(".team-create", "分派给成员");
    await page(() => document.querySelector(".team-form .team-fresh-session input[type=checkbox]").click());
    await setField(".team-form input", "独立会话校验");
    await page(fillMarkdown, "#team-assignment-prompt", "验证 freshSession 参数");
    await click(".team-form button", "分派并启动");
    await until(() => window.todoDetailFixture.calls.some(({ method, params }) =>
      method === "delegation.create" && params.title === "独立会话校验" &&
      params.prompt === "验证 freshSession 参数" && params.freshSession === true));

    // An unaccepted Antigravity member turn that ends in a real runtime error
    // must read as failed (never completed) and keep the native resume entry.
    await until(() => {
      const close = document.querySelector(".team-dialog .close");
      if (!close) return true;
      if (close.disabled) return false;
      close.click();
      return false;
    });
    await until(() => !document.querySelector(".team-dialog"));
    await click(".side-item", "全部 Todo");
    await page(() => {
      const now = new Date().toISOString();
      const createdAt = "2026-12-04T08:00:00Z";
      const todo = {
        id: "failed-turn-e2e", title: "Failed Antigravity turn E2E", status: "in_progress",
        description: "Verify a failed Antigravity member turn and native resume entry",
        doneWhen: "Show failed turn and resume original session", priority: "high",
        quadrant: "urgent_important", progress: 0, temporaryWorkspace: true,
        tags: [], workspaceIds: [], plan: [], pullRequests: [], prerequisiteIds: [],
        projectId: "personal", groupId: "delegation-team", assigneeAgentId: "default-agent",
        createdAt, updatedAt: now,
      };
      const lead = {
        id: "failed-turn-lead-e2e", todoId: todo.id, groupId: todo.groupId, agentId: "default-agent",
        title: "Failed turn lead", status: "waiting_input", runtime: "antigravity", model: "gemini-4-neon",
        effort: "high", nativeSessionId: "native-lead-e2e", lastTurnOutcome: "completed",
        createdAt, updatedAt: createdAt, unread: false, eventCount: 1, defaultApprovalReviewer: "user",
      };
      const member = {
        id: "failed-turn-member-e2e", todoId: todo.id, groupId: todo.groupId, agentId: "member-agent",
        title: "Antigravity member failure", status: "running", runtime: "antigravity",
        model: "gemini-4-neon", effort: "high", nativeSessionId: "native-member-e2e",
        turnId: "member-turn-e2e", lastTurnOutcome: "completed", createdAt, updatedAt: now,
        unread: false, eventCount: 1, defaultApprovalReviewer: "user",
        assignment: {
          sourceAgentId: "default-agent", sourceSessionId: "failed-turn-lead-e2e",
          title: "验证 Antigravity 失败回合", prompt: "验证失败回合与成员原会话续跑入口", progress: null,
        },
      };
      const { pushEvent } = window.todoDetailFixture;
      window.todoDetailFixture.failedMember = member;
      pushEvent({ type: "todoUpserted", todo });
      pushEvent({ type: "sessionUpserted", session: lead });
      pushEvent({ type: "sessionUpserted", session: member });
    });
    await click(".todo-row", "Failed Antigravity turn E2E");
    await tab("对话");
    await click(".team-trigger", "份分工");
    await click('.team-entry[data-session-id="failed-turn-member-e2e"]', "验证 Antigravity 失败回合");
    await click(".team-toolbar button", "打开会话");
    await shows(".session-conversation", "Antigravity member failure");
    await until(() => {
      const stop = document.querySelector(".composer-send-actions .composer-stop");
      return Boolean(stop && stop.getClientRects().length && !stop.disabled);
    });
    assert.equal(await page(() => Boolean(document.querySelector(".todo-conversation-status"))), false,
      "Running Todo conversation keeps the routine status quiet");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-right"))), false,
      "Running Todo conversation renders no empty status placeholder");

    await page(() => {
      const now = new Date().toISOString();
      const sessionId = "failed-turn-member-e2e";
      const { pushEvent } = window.todoDetailFixture;
      pushEvent({ type: "sessionEvent", event: {
        id: "failed-turn-assistant-e2e", sessionId, seq: 2, kind: "assistant_message",
        text: "检查完成，", createdAt: now, data: null,
      } });
      pushEvent({ type: "sessionEvent", event: {
        id: "failed-turn-error-e2e", sessionId, seq: 3, kind: "error",
        text: "Antigravity 连接服务器时发生网络问题，本轮回复未能完成，未自动重试。请稍后重试。",
        createdAt: now,
        data: { turnId: "member-turn-e2e", willRetry: false, modelConnectionLost: true },
      } });
      pushEvent({ type: "sessionEvent", event: {
        id: "failed-turn-completed-e2e", sessionId, seq: 4, kind: "turn_completed",
        status: "failed", createdAt: now, data: { turn: { id: "member-turn-e2e" } },
      } });
      pushEvent({ type: "sessionEvent", event: {
        id: "failed-turn-status-e2e", sessionId, seq: 5, kind: "status",
        status: "failed", createdAt: now, data: null,
      } });
      const member = window.todoDetailFixture.failedMember;
      Object.assign(member, { status: "failed", lastTurnOutcome: "failed", turnId: null,
        updatedAt: now, eventCount: 5 });
      pushEvent({ type: "sessionUpserted", session: { ...member } });
    });
    await shows(".session-conversation", "Antigravity 连接服务器时发生网络问题");
    await shows(".todo-conversation-status", "执行失败");
    assert.equal(await page(() => document.querySelector(".todo-conversation-status")?.innerText.includes("本轮已完成")), false);
    assert.equal(await page(() => document.querySelector(".todo-conversation-status")?.dataset.tone), "error");
    assert.equal(await page(() => {
      const input = document.querySelector('.todo-session-body [data-composer-input="true"]');
      return Boolean(input) && (input.getAttribute("data-markdown-value") ?? "") === "";
    }), true, "Resume entry requires an empty draft");
    await until(() => {
      const button = document.querySelector(".composer-send-actions .composer-resume");
      return Boolean(button && !button.disabled && button.getClientRects().length &&
        button.getAttribute("aria-label")?.includes("继续原会话"));
    });
    assert.equal(await page(() => document.querySelectorAll(".composer-send-actions .composer-resume").length), 1);

    const resumeBefore = await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.resume").length);
    const sendBefore = await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.send").length);
    await click(".composer-send-actions .composer-resume", "继续");
    await until((before) => window.todoDetailFixture.calls.filter((call) => call.method === "session.resume").length === before + 1,
      resumeBefore);
    await shows(".todo-conversation-status", "正在恢复原会话…");
    assert.equal(await page(() => {
      const button = document.querySelector(".composer-send-actions .composer-resume");
      return Boolean(button?.disabled && button.getAttribute("aria-busy") === "true");
    }), true, "Resume button stays disabled while the request is in flight");
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.resume").slice(-1)),
      [{ method: "session.resume", params: { sessionId: "failed-turn-member-e2e" } }]);
    assert.equal(await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.resume").length),
      resumeBefore + 1, "Only one session.resume is sent");
    assert.equal(await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.send").length),
      sendBefore, "Resuming does not send a new message");
    await page(() => window.todoDetailFixture.finishResume());
    await until(() => {
      const stop = document.querySelector(".composer-send-actions .composer-stop");
      return Boolean(stop && stop.getClientRects().length && !stop.disabled);
    });
    assert.equal(await page(() => Boolean(document.querySelector(".todo-conversation-status"))), false,
      "Running after resume keeps the routine status quiet");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-right"))), false,
      "Running after resume renders no empty status placeholder");
    assert.equal(await page(() => window.todoDetailFixture.calls.filter((call) => call.method === "session.resume").length),
      resumeBefore + 1);

    // Many accepted assignments stay out of the horizontal strip, live under a collapsed
    // navigator section, and keep session/artifact round-trips on the exact owner.
    await page(() => {
      const { pushEvent } = window.todoDetailFixture;
      const at = "2026-12-04T08:00:00Z";
      const todo = {
        id: "many-assignments", title: "Many assignments fixture", status: "in_progress",
        description: "Thirty accepted member assignments", doneWhen: "All members accepted",
        priority: "medium", quadrant: "not_urgent_important", progress: 0, temporaryWorkspace: true,
        tags: [], workspaceIds: [], plan: [], pullRequests: [], prerequisiteIds: [],
        projectId: "personal", groupId: "delegation-team", assigneeAgentId: "default-agent",
        createdAt: at, updatedAt: at,
      };
      const lead = {
        id: "many-lead", todoId: todo.id, groupId: todo.groupId, agentId: "default-agent",
        title: "Lead coordination", status: "running", turnId: "many-lead-turn", runtime: "fake", model: "fake-smart",
        effort: "medium", createdAt: at, updatedAt: at, unread: false, eventCount: 1,
        defaultApprovalReviewer: "user", worktreePath: "/fixture/many-assignments-worktree",
      };
      pushEvent({ type: "todoUpserted", todo });
      pushEvent({ type: "sessionUpserted", session: lead });
      for (let index = 1; index <= 30; index += 1) {
        const number = String(index).padStart(2, "0");
        pushEvent({ type: "sessionUpserted", session: {
          id: `many-member-${number}`, todoId: todo.id, groupId: todo.groupId, agentId: "member-agent",
          title: `Member ${number}`, status: "waiting_input", runtime: "fake", model: "fake-smart",
          effort: "medium", createdAt: `2026-12-04T08:${number}:00Z`, updatedAt: at,
          unread: false, eventCount: 1, defaultApprovalReviewer: "user",
          ...(number === "15" ? { worktreePath: "/fixture/many-member-15-worktree" } : {}),
          assignment: {
            sourceAgentId: "default-agent", sourceSessionId: "many-lead",
            title: `Assignment ${number}`, prompt: `Complete assignment ${number}`,
            progress: null, acceptedAt: "2026-12-04T09:00:00Z", note: "Verified",
          },
        } });
      }
    });
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Many assignments fixture");
    await shows(".detail-pane h1", "Many assignments fixture");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await until(() => {
      const tabs = [...document.querySelectorAll(".conversation-navigator-tabs .conversation-reader-tab")];
      return tabs.length === 1 && tabs[0].getAttribute("data-session-id") === "many-lead";
    });
    const openNavigator = async () => {
      if (!(await page(() => Boolean(document.querySelector(".conversation-navigator:popover-open"))))) {
        await click('.todo-heading-actions .conversation-navigator-trigger[aria-label="会话概览"]');
      }
      await until(() => Boolean(document.querySelector(".conversation-navigator:popover-open")));
    };
    const waitAssignmentsCollapsed = () => until(() => {
      const toggle = document.querySelector(".conversation-navigator:popover-open .conversation-nav-assignments-toggle");
      return Boolean(toggle?.getClientRects().length && (toggle.textContent.trim() || toggle.getAttribute("aria-label")) &&
        toggle.getAttribute("aria-expanded") === "false");
    });
    const expandAssignments = async () => {
      await click(".conversation-navigator:popover-open .conversation-nav-assignments-toggle");
      await until(() => {
        const toggle = document.querySelector(".conversation-navigator:popover-open .conversation-nav-assignments-toggle");
        const rows = [...document.querySelectorAll(
          '.conversation-navigator:popover-open [data-session-id^="many-member-"]',
        )].filter((row) => row.getClientRects().length);
        return toggle?.getAttribute("aria-expanded") === "true" && rows.length === 30;
      });
    };
    const openMiddleAssignment = () => until(() => {
      const row = document.querySelector(
        '.conversation-navigator:popover-open [data-session-id="many-member-15"]',
      );
      const target = row?.querySelector(".conversation-nav-session-main, button") ?? row;
      if (!target || target.matches(":disabled") || !target.getClientRects().length) return false;
      target.click();
      return true;
    });

    await openNavigator();
    await waitAssignmentsCollapsed();
    await expandAssignments();
    await openMiddleAssignment();
    await shows(".session-conversation", "Member 15");
    assert.equal(await page(() => Boolean(document.querySelector('.session-conversation [aria-label="编辑消息"]'))),
      false, "accepted assignments cannot be rewound");
    await shows(".team-back", "组长");
    await click(".team-back", "组长");
    await until(() => !document.querySelector(".team-back"));
    await shows(".session-conversation", "Lead coordination");
    const memberTab = '.conversation-navigator-tabs .conversation-reader-tab[data-session-id="many-member-15"]';
    const leadTab = '.conversation-navigator-tabs .conversation-reader-tab[data-session-id="many-lead"]';
    assert.equal(await page((selector) => Boolean(document.querySelector(selector)), memberTab), true,
      "Returning to the lead keeps a manually opened member tab");
    assert.equal(await page((selector) => Boolean(document.querySelector(selector + " .conversation-tab-close")), leadTab), false);
    await openNavigator();
    await waitAssignmentsCollapsed();
    await expandAssignments();
    await openMiddleAssignment();
    await shows(".session-conversation", "Member 15");
    await shows(".team-back", "组长");
    await tab("概览");
    await openNavigator();
    await until(() => [...document.querySelectorAll(
      ".conversation-navigator:popover-open .conversation-nav-artifact-main",
    )].some((button) => button.getClientRects().length && button.querySelector("strong")?.textContent === "member-15.md"));
    await click(".conversation-navigator:popover-open .conversation-nav-artifact-main", "member-15.md");
    await shows(".todo-detail-nav [aria-pressed=true]", "对话");
    await until(() => {
      const preview = document.querySelector(".conversation-artifact-preview");
      return Boolean(preview?.getClientRects().length && preview.innerText.includes("Member 15 report"));
    });
    assert.equal(await page(() => window.todoDetailFixture.calls.some((call) =>
      call.method === "session.artifactPreview" && call.params?.sessionId === "many-member-15" &&
      call.params?.path === "reports/member-15.md")), true,
      "Artifact preview should load from the selected member session");
    const artifactTabSelector = '.conversation-navigator-tabs .conversation-reader-tab[data-tab-kind="artifact"]';
    const openTodoFromList = async (title) => {
      await click(".todo-row", title);
      await shows(".detail-pane h1", title);
    };
    const activeMemberArtifact = () => until((selector) => {
      const tab = [...document.querySelectorAll(selector)].find((entry) => entry.getClientRects().length);
      const key = tab?.querySelector('button[role="tab"]')?.getAttribute("data-tab-key") ?? "";
      return Boolean(tab?.hasAttribute("data-active") &&
        tab.querySelector(".conversation-tab-label")?.textContent === "member-15.md" &&
        key.includes("many-member-15") && key.includes("reports/member-15.md"));
    }, artifactTabSelector);
    await activeMemberArtifact();

    // Reading position of a long Markdown artifact must survive Todo detail tabs,
    // Todo switches and reader tab switches, not just the open artifact tab itself.
    const memberPreviewReady = () => until(() => {
      const preview = [...document.querySelectorAll(
        ".conversation-reader-page:not([hidden]) .conversation-artifact-preview",
      )].find((entry) => entry.getClientRects().length && entry.innerText.includes("Member 15 report"));
      const content = preview?.querySelector(".conversation-artifact-content");
      return Boolean(content && content.clientHeight > 0 && content.scrollHeight > content.clientHeight + 100);
    });
    const memberContentMetrics = () => page(() => {
      const preview = [...document.querySelectorAll(
        ".conversation-reader-page:not([hidden]) .conversation-artifact-preview",
      )].find((entry) => entry.getClientRects().length && entry.innerText.includes("Member 15 report"));
      const content = preview?.querySelector(".conversation-artifact-content");
      if (!content) return null;
      return {
        top: content.scrollTop,
        max: Math.max(0, content.scrollHeight - content.clientHeight),
        clientHeight: content.clientHeight,
        scrollHeight: content.scrollHeight,
      };
    });
    const settleFrames = () => page(() => new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done))));
    const scrollMemberPreview = async (top) => {
      await memberPreviewReady();
      await page((top) => {
        const preview = [...document.querySelectorAll(
          ".conversation-reader-page:not([hidden]) .conversation-artifact-preview",
        )].find((entry) => entry.getClientRects().length && entry.innerText.includes("Member 15 report"));
        preview.querySelector(".conversation-artifact-content").scrollTop = top;
      }, top);
      await settleFrames();
      const metrics = await memberContentMetrics();
      assert.ok(metrics && metrics.top > 0, `Long Markdown artifact must scroll: ${JSON.stringify(metrics)}`);
      return metrics;
    };
    const settledMemberMetrics = async () => {
      await memberPreviewReady();
      await settleFrames();
      return memberContentMetrics();
    };
    await memberPreviewReady();
    const initialContent = await memberContentMetrics();
    assert.ok(initialContent && initialContent.max > 300,
      `Long Markdown artifact must overflow the preview: ${JSON.stringify(initialContent)}`);
    const readingTarget = Math.round(initialContent.max * 0.55);
    const beforeTabSwitch = await scrollMemberPreview(readingTarget);

    await tab("概览");
    await until(() => Boolean(document.querySelector(".todo-overview-content")?.getClientRects().length));
    await page(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true })));
    await tab("对话");
    await activeMemberArtifact();
    const afterTabSwitch = await settledMemberMetrics();
    const beforeTodoSwitch = await scrollMemberPreview(readingTarget);

    // A plain Todo round-trip must keep the open artifact tab and its active preview,
    // even though the Todo also has a normal running session that would otherwise win focus.
    await openTodoFromList("Editable fixture");
    assert.equal(await page((selector) => [...document.querySelectorAll(selector)]
      .some((tab) => tab.getClientRects().length &&
        (tab.querySelector('button[role="tab"]')?.getAttribute("data-tab-key") ?? "")
          .includes("many-member-15")), artifactTabSelector), false,
      "Artifact tabs must not leak into another Todo");
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-artifact-preview")]
      .some((preview) => preview.getClientRects().length && preview.innerText.includes("Member 15 report"))), false,
      "Artifact preview must not stay visible in another Todo");

    await openTodoFromList("Many assignments fixture");
    await activeMemberArtifact();
    const afterTodoSwitch = await settledMemberMetrics();
    assert.equal(await page(() => window.todoDetailFixture.calls
      .filter((call) => call.method === "session.artifactPreview" &&
        call.params?.path === "reports/member-15.md")
      .every((call) => call.params?.sessionId === "many-member-15")), true,
      "The restored preview must stay owned by the member session");
    assert.equal(await page(() => [...document.querySelectorAll(
      '.conversation-navigator-tabs .conversation-reader-tab[data-session-id="many-lead"]',
    )].some((tab) => tab.getClientRects().length)), true,
      "A normal running session keeps its tab while the artifact stays active");

    const beforeReaderTabSwitch = await scrollMemberPreview(readingTarget);
    await until(() => Boolean(document.querySelector(".conversation-return-to-chat")?.getClientRects().length));
    await click(".conversation-return-to-chat");
    await until(() => {
      const conversation = document.querySelector(".session-conversation");
      return Boolean(conversation?.getClientRects().length && conversation.innerText.includes("Member 15") &&
        !conversation.innerText.includes("Lead coordination"));
    });
    await shows(".team-back", "组长");

    // The artifact tab stays open after returning to chat: reopen and close it directly,
    // then round-trip Todos again to prove the closed tab stays closed.
    await click(`${artifactTabSelector} button[role="tab"]`);
    await activeMemberArtifact();
    const afterReaderTabSwitch = await settledMemberMetrics();
    const readingPositions = {
      target: readingTarget,
      geometry: {
        clientHeight: initialContent.clientHeight,
        scrollHeight: initialContent.scrollHeight,
        max: initialContent.max,
      },
      detailTabSwitch: { before: beforeTabSwitch.top, after: afterTabSwitch?.top },
      todoSwitch: { before: beforeTodoSwitch.top, after: afterTodoSwitch?.top },
      readerTabSwitch: { before: beforeReaderTabSwitch.top, after: afterReaderTabSwitch?.top },
    };
    console.log("READER", JSON.stringify(readingPositions));
    assert.ok(afterTabSwitch && Math.abs(afterTabSwitch.top - beforeTabSwitch.top) <= 2,
      `Artifact reading position must survive Todo detail tab switches: ${JSON.stringify(readingPositions)}`);
    assert.ok(afterTodoSwitch && Math.abs(afterTodoSwitch.top - beforeTodoSwitch.top) <= 2,
      `Artifact reading position must survive Todo switches: ${JSON.stringify(readingPositions)}`);
    assert.ok(afterReaderTabSwitch && Math.abs(afterReaderTabSwitch.top - beforeReaderTabSwitch.top) <= 2,
      `Artifact reading position must survive reader tab switches: ${JSON.stringify(readingPositions)}`);
    await closeShortcut();
    await until((selector) => ![...document.querySelectorAll(selector)]
      .some((tab) => tab.getClientRects().length), artifactTabSelector);
    await until(() => {
      const conversation = document.querySelector(".session-conversation");
      return Boolean(conversation?.getClientRects().length && conversation.innerText.includes("Member 15") &&
        !conversation.innerText.includes("Lead coordination"));
    });

    await openTodoFromList("Editable fixture");
    await openTodoFromList("Many assignments fixture");
    await until((selector) => ![...document.querySelectorAll(selector)]
      .some((tab) => tab.getClientRects().length), artifactTabSelector);
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-artifact-preview")]
      .some((preview) => preview.getClientRects().length && preview.innerText.includes("Member 15 report"))), false,
      "A manually closed artifact must not reappear after switching Todos");

    await click(leadTab + ' button[role="tab"]');
    await shows(".session-conversation", "Lead coordination");
    await openTodoFromList("Editable fixture");
    await openTodoFromList("Many assignments fixture");
    await until((selector) => Boolean(document.querySelector(selector)), memberTab);
    await click(memberTab + " .conversation-tab-close");
    await until((selector) => !document.querySelector(selector), memberTab);
    await openTodoFromList("Editable fixture");
    await openTodoFromList("Many assignments fixture");
    await until((selector) => Boolean(document.querySelector(selector)), leadTab);
    assert.equal(await page((selector) => Boolean(document.querySelector(selector)), memberTab), false,
      "An explicitly closed member stays folded after returning to the Todo");

    const autoMember = memberTab.replace("many-member-15", "many-member-16");
    const updateUnread = (unread) => page((value) => window.todoDetailFixture.memberResult("many-member-16", value), unread);
    await updateUnread(true);
    await until((selector) => Boolean(document.querySelector(selector)), autoMember);
    await updateUnread(false);
    await until((selector) => !document.querySelector(selector), autoMember);
    await updateUnread(true);
    await click(autoMember + ' button[role="tab"]');
    await shows(".session-conversation", "Member 16");
    await updateUnread(false);
    await click(leadTab + ' button[role="tab"]');
    await shows(".session-conversation", "Lead coordination");
    assert.equal(await page((selector) => Boolean(document.querySelector(selector)), autoMember), true,
      "Clicking an unread tab makes it persistent after the unread flag clears");

    await openNavigator();
    await click(".conversation-navigator:popover-open button", "查看全部产物");
    const panel = ".conversation-artifact-index";
    await click(panel + " .artifact-scope button", "本 Todo 全部");
    await shows(panel + " .artifact-dir", "alpha");
    await shows(panel, "beta");
    await shows(panel + ' button[data-tooltip="eta/REPORT.md"] strong', "REPORT.md");
    await shows(panel + ' button[data-tooltip="eta/REPORT.md"] small', "交付报告（修正版）");
    assert.equal(await page(() => document.querySelector(".conversation-artifact-index details").open), false);
    await click(panel + " li:first-child .artifact-pin");
    await until(() => Boolean(document.querySelector('.conversation-artifact-index .artifact-pin[aria-pressed="true"]')));
    for (const [dir, id] of [["alpha", "many-member-15"], ["beta", "many-member-16"]]) {
      if (dir === "beta") await click('.conversation-reader-tab[data-tab-kind="artifacts"] button[role="tab"]');
      await click(panel + " li > button:first-child", dir);
      await until((sid) => [...document.querySelectorAll(".conversation-reader-page:not([hidden]) .md-inline-image")]
        .some(img => img.src.includes("/" + sid + "/") && img.complete && img.naturalWidth > 0), id);
    }
    await shows(".conversation-navigator-tabs", "alpha");
    await shows(".conversation-navigator-tabs", "beta");
    assert.equal(await page(() => window.todoDetailFixture.calls.some(c =>
      c.method === "session.artifacts" && c.params.workspaceFiles !== undefined)), false);
    console.log("PASS: Todo artifact scopes, pin, shortest parent hints, distinct sessions and decoded local images");

    // Regression: the compact Todo overview keeps every deliverable in a height-limited
    // scroll list; the seventh REPORT.md must scroll into view and open from its owner.
    await openNavigator();
    const compactArtifacts = ".conversation-navigator:popover-open .conversation-nav-artifact-list";
    await click(".conversation-navigator:popover-open .artifact-scope button", "本 Todo 全部");
    await until((selector) => {
      const list = document.querySelector(selector);
      return Boolean(list && list.querySelectorAll(":scope > .conversation-nav-artifact-row").length === 7);
    }, compactArtifacts);
    assert.deepEqual(await page((selector) => {
      const popover = document.querySelector(".conversation-navigator:popover-open");
      const list = popover.querySelector(selector);
      const rows = [...list.querySelectorAll(":scope > .conversation-nav-artifact-row")];
      const last = rows.at(-1);
      const details = popover.querySelector(".artifact-references");
      return {
        rows: rows.length,
        lastTitle: last?.querySelector(".artifact-row-text strong")?.textContent,
        lastHint: last?.querySelector(".artifact-dir")?.textContent,
        lastPin: Boolean(last?.querySelector(".artifact-pin")),
        lastCopy: Boolean(last?.querySelector('button[data-action="copy-path"][aria-label="复制路径"]')),
        referencesOpen: details?.open,
        referencesCount: details?.querySelectorAll(".conversation-nav-artifact-row").length,
        scopeAll: popover.querySelector('.artifact-scope button[aria-pressed="true"]')?.textContent.includes("本 Todo 全部"),
        viewAll: [...popover.querySelectorAll("button")].some((button) => button.textContent.includes("查看全部产物")),
      };
    }, ".conversation-nav-artifact-list"), {
      rows: 7,
      lastTitle: "REPORT.md",
      lastHint: "eta",
      lastPin: true,
      lastCopy: true,
      referencesOpen: false,
      referencesCount: 1,
      scopeAll: true,
      viewAll: true,
    });
    const compactMetrics = await page((selector) => {
      const list = document.querySelector(selector);
      const row = [...list.querySelectorAll(":scope > .conversation-nav-artifact-row")][6];
      row.scrollIntoView({ block: "nearest" });
      const buttons = [...list.querySelectorAll(":scope > .conversation-nav-artifact-row .conversation-nav-artifact-main")];
      const bounds = buttons.map(button => button.getBoundingClientRect());
      return {
        clientHeight: list.clientHeight, scrollHeight: list.scrollHeight,
        separate: bounds.every((rect, i) => !i || rect.top >= bounds[i - 1].bottom - 0.5),
      };
    }, compactArtifacts);
    assert.ok(compactMetrics.separate, "Multiline artifact buttons must not overlap");
    assert.ok(compactMetrics.scrollHeight > compactMetrics.clientHeight,
      "Todo overview artifact list must scroll within its height limit");
    await until((selector) => {
      const list = document.querySelector(selector);
      const row = [...list.querySelectorAll(":scope > .conversation-nav-artifact-row")][6];
      const listRect = list.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const popoverRect = list.closest(".conversation-navigator").getBoundingClientRect();
      return list.scrollTop > 0 && rowRect.top >= listRect.top - 0.5 &&
        rowRect.bottom <= listRect.bottom + 0.5 &&
        rowRect.top >= popoverRect.top - 0.5 && rowRect.bottom <= popoverRect.bottom + 0.5 &&
        Boolean(row.querySelector(".conversation-nav-artifact-main")?.getClientRects().length);
    }, compactArtifacts);
    const seventh = compactArtifacts + " > .conversation-nav-artifact-row:nth-child(7)";
    cdp.attach("1.3");
    await clickAtCenter(seventh + ' button[data-action="copy-path"]');
    await until(() => window.todoDetailFixture.clipboard === "/fixture/many-member-17/eta/REPORT.md");
    await clickAtCenter(seventh + " .conversation-nav-artifact-main");
    cdp.detach();
    await until(() => [...document.querySelectorAll(".conversation-artifact-preview")]
      .some((preview) => preview.getClientRects().length && preview.innerText.includes("Seventh deliverable")));
    assert.equal(await page(() => window.todoDetailFixture.calls.some((call) =>
      call.method === "session.artifactPreview" && call.params?.sessionId === "many-member-17" &&
      call.params?.path === "eta/REPORT.md")), true,
      "The seventh REPORT.md must open from its owner session after scrolling");
    console.log("PASS: Todo overview keeps seven deliverables scrollable and opens the seventh REPORT.md");
    assert.deepEqual(errors, []);
    console.log("PASS: TASK-001–017, multi-session side-by-side drafts, chief review evidence, and existing Todo flows");
  } finally {
    images.close();
    window.destroy();
  }
}

function runTodoFixture(check) {
  app.whenReady().then(() => run(check)).then(() => exit(0), (error) => {
    console.error(error);
    exit(1);
  });
}

module.exports = runTodoFixture;
if (resolve(process.argv[1]) === __filename) runTodoFixture();

function exit(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
