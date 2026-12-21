"""Exercise scheduled work through the real daemon and its public RPC, using only Fake."""

import json
import os
import subprocess
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("AGENTA_AGENTAD_BIN") or ROOT / "target/debug/agentad")
MCP_BIN = Path(os.environ.get("AGENTA_MCP_BIN") or ROOT / "target/debug/agenta-mcp")


def eventually(read, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(f"Timed out waiting for {read.__name__}")


class Daemon:
    def __init__(self, home, env=None):
        self.home = home
        self.env = env or {}
        self.process = None

    def start(self):
        log = self.home / "smoke.log"
        with log.open("w") as output:
            self.process = subprocess.Popen(
                [BIN, "--home", self.home, "--port", "0"],
                env={**os.environ, "AGENTA_BACKGROUND_CONCURRENCY": "1", "AGENTA_TODO_RUNS_PER_DAY": "1", **self.env},
                stdout=output, stderr=subprocess.STDOUT,
            )

        def address():
            if self.process.poll() is not None:
                raise RuntimeError(log.read_text())
            for line in log.read_text().splitlines():
                if line.startswith("AGENTAD_READY "):
                    return json.loads(line.split(" ", 1)[1])["port"]

        self.port = eventually(address, timeout=60)
        self.token = (self.home / "auth.token").read_text().strip()

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()

    def rpc(self, method, **params):
        data = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        req = Request(f"http://127.0.0.1:{self.port}/rpc", data=data,
                      headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.token}"})
        with urlopen(req, timeout=15) as response:
            reply = json.load(response)
        assert not reply.get("error"), (method, reply.get("error"))
        return reply["result"]

    def transcript(self, session_id):
        return self.rpc("session.events", sessionId=session_id)


class Bridge:
    """The stdio MCP server exactly as a runtime would launch it."""

    def __init__(self, daemon, session_id, *, member=False):
        self.process = subprocess.Popen(
            [MCP_BIN],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            env={**os.environ, "AGENTA_HOME": str(daemon.home),
                 "AGENTA_SESSION_ID": session_id, "AGENTA_PORT": str(daemon.port),
                 "AGENTA_SESSION_MEMBER": "1" if member else "0"},
        )
        self.next_id = 1

    def call(self, method, params=None):
        request = {"jsonrpc": "2.0", "id": self.next_id, "method": method}
        if params is not None:
            request["params"] = params
        self.next_id += 1
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        reply = json.loads(self.process.stdout.readline())
        assert "error" not in reply, (method, reply)
        return reply["result"]

    def tool(self, name, **arguments):
        result = self.call("tools/call", {"name": name, "arguments": arguments})
        assert not result.get("isError"), (name, result)
        return result["content"][0]["text"]

    def refused(self, name, **arguments):
        result = self.call("tools/call", {"name": name, "arguments": arguments})
        assert result.get("isError"), (name, result)
        return result["content"][0]["text"]

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()


def future(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


def assert_timer_continues(daemon, todo_id, session_id, prompt):
    rpc = daemon.rpc
    session_ids = {s["id"] for s in rpc("session.list", includeArchived=True)}
    timer = rpc("routine.save", title="定时复查", prompt=prompt, todoId=todo_id,
                firstRunAt=future(1), timezone="Asia/Shanghai", cadence="once")

    def continued():
        schedule = next(r for r in rpc("routine.list") if r["id"] == timer["id"])
        assert schedule["lastError"] is None, schedule
        history = daemon.transcript(session_id)
        prompts = [e["text"] for e in history["events"] if e["kind"] == "user_message"]
        if prompt not in prompts or history["session"]["status"] != "waiting_input":
            return False
        assert prompts.count(prompt) == 1, prompts
        return True

    eventually(continued)
    todo = next(t for t in rpc("todo.list") if t["id"] == todo_id)
    assert todo["status"] == "in_progress" and todo["needsMeReason"] is None, todo
    current_ids = {s["id"] for s in rpc("session.list", includeArchived=True)}
    assert current_ids == session_ids, (session_ids, current_ids)


def scenario(daemon):
    rpc = daemon.rpc
    # A second port must not let another daemon take over leases or rotate the first one's token.
    duplicate = subprocess.run([BIN, "--home", daemon.home, "--port", "0"], capture_output=True,
                               text=True, timeout=10)
    assert duplicate.returncode != 0 and "已有守护进程" in duplicate.stderr, duplicate
    assert (daemon.home / "auth.token").read_text().strip() == daemon.token
    rpc("app.completeOnboarding", runtime="fake", model="fake-smart", effort="medium", agentName="Smoke")
    # The weekly review would add a Todo of its own and shift every count below.
    rpc("settings.update", weeklyReview=False)
    todo = rpc("todo.create", title="检查已有任务")
    session_id = rpc("session.create", todoId=todo["id"], initialPrompt="记下初始结果")["id"]
    eventually(lambda: daemon.transcript(session_id)["session"]["status"] == "waiting_input")

    due = future(3)
    rpc("todo.update", id=todo["id"], dueAt=due)
    item = rpc("inbox.capture", kind="manual", text="稍后再看")
    rpc("inbox.act", id=item["id"], action="snooze", snoozeUntil=due)
    params = dict(firstRunAt=due, timezone="Asia/Shanghai", cadence="once")
    followup = rpc("routine.save", title="复查", prompt="再查一次", todoId=todo["id"], **params)
    routine = rpc("routine.save", title="例行检查", prompt="检查本次结果", **params)
    paused = rpc("routine.save", title="暂停的检查", prompt="不要执行", **params)
    rpc("routine.setEnabled", id=paused["id"], enabled=False)
    daemon.stop()
    time.sleep(max(0, datetime.fromisoformat(due).timestamp() - time.time()) + 0.1)
    daemon.start()

    def recovered():
        snapshot = rpc("app.bootstrap")
        new = [t for t in snapshot["todos"] if t["title"] == "例行检查"]
        if len(new) != 1:
            return False
        run = [s for s in snapshot["sessions"] if s["todoId"] == new[0]["id"]]
        history = daemon.transcript(session_id)
        prompts = [e["text"] for e in history["events"] if e["kind"] == "user_message"]
        if not run or run[0]["status"] != "waiting_input" or history["session"]["status"] != "waiting_input":
            return False
        if prompts.count("再查一次") != 1:
            return False
        assert prompts.count("记下初始结果") == 1
        assert len(snapshot["todos"]) == 2 and len(snapshot["sessions"]) == 2
        assert len([i for i in snapshot["inbox"] if i["todoId"] == todo["id"]]) == 1
        assert next(i for i in snapshot["inbox"] if i["id"] == item["id"])["status"] == "unread"
        schedules = {r["id"]: r for r in snapshot["routines"]}
        assert schedules[routine["id"]]["lastTodoId"] == new[0]["id"]
        assert schedules[followup["id"]]["lastTodoId"] == todo["id"]
        assert schedules[paused["id"]]["lastRunAt"] is None
        return True

    eventually(recovered)
    daemon.stop()
    daemon.start()
    assert recovered()
    assert_timer_continues(daemon, todo["id"], session_id, "再查第二次")

    # Fake streams six characters at a time, keeping the first slot occupied.
    rpc("routine.save", title="占用后台名额", prompt="例行检查" * 300, firstRunAt=future(1),
        timezone="Asia/Shanghai", cadence="once")
    rpc("routine.save", title="等待后台名额", prompt="继续", firstRunAt=future(1.1),
        timezone="Asia/Shanghai", cadence="once")

    def at_capacity():
        snap = rpc("app.bootstrap")
        ids = {t["title"]: t["id"] for t in snap["todos"]}
        if "等待后台名额" not in ids:
            return False
        sessions = {s["todoId"]: s["status"] for s in snap["sessions"]}
        if sessions.get(ids["占用后台名额"]) != "running":
            return False
        assert ids["等待后台名额"] not in sessions
        return ids["等待后台名额"]

    queued = eventually(at_capacity)
    eventually(lambda: any(s["todoId"] == queued and s["status"] == "waiting_input" for s in rpc("session.list")))
    print("PASS: single daemon, missed timer, cold follow-up, reminders, pause, restart dedupe, second timer and concurrency")


def daily_quota_scenario(daemon):
    rpc = daemon.rpc
    rpc("app.completeOnboarding", runtime="fake", model="fake-smart", effort="medium", agentName="Quota")
    rpc("settings.update", weeklyReview=False)
    todo = rpc("todo.create", title="先手动开始")
    session_id = rpc("session.create", todoId=todo["id"], initialPrompt="记下初始结果")["id"]
    eventually(lambda: daemon.transcript(session_id)["session"]["status"] == "waiting_input")
    assert_timer_continues(daemon, todo["id"], session_id, "启动前复查")

    # The first cold launch uses the only daily slot, even after the timer above.
    routine = rpc("routine.save", title="首次后台启动", prompt="记录后台结果", firstRunAt=future(1),
                  timezone="Asia/Shanghai", cadence="once")

    def cold_launch():
        schedule = next(r for r in rpc("routine.list") if r["id"] == routine["id"])
        assert schedule["lastError"] is None, schedule
        todo_id = schedule["lastTodoId"]
        if todo_id is None:
            return None
        return next((s for s in rpc("session.list", todoId=todo_id) if s["status"] == "waiting_input"), None)

    cold = eventually(cold_launch)
    assert_timer_continues(daemon, cold["todoId"], cold["id"], "达到每日上限后复查")

    second = rpc("routine.save", title="第二次后台启动", prompt="记录下一次后台结果", firstRunAt=future(1),
                 timezone="Asia/Shanghai", cadence="once")

    def queued_launch():
        schedule = next(r for r in rpc("routine.list") if r["id"] == second["id"])
        assert schedule["lastError"] is None, schedule
        todo_id = schedule["lastTodoId"]
        if todo_id is None:
            return None
        runs = rpc("background.inspect", todoId=todo_id)["runs"]
        assert len(runs) == 1, runs
        run = runs[0]
        assert run["status"] == "queued", run
        if run["reason"] is None:
            return None
        assert run["reason"] == "等待后台启动名额", run
        return todo_id

    queued_id = eventually(queued_launch)
    sessions = rpc("session.list", todoId=queued_id, includeArchived=True)
    assert sessions == [], sessions
    queued_todo = next(t for t in rpc("todo.list") if t["id"] == queued_id)
    assert queued_todo["status"] != "needs_me" and queued_todo["needsMeReason"] is None, queued_todo
    print("PASS: daily quota defers new launches and allows timers before and after the cap")


def wait_for_member_turn(daemon, assignment_id, marker):
    """The initial turn can go idle just before the queued instruction starts."""
    def finished():
        history = daemon.transcript(assignment_id)
        session = history["session"]
        if session["status"] != "waiting_input" or session.get("turnId") or session.get("pendingApproval"):
            return False
        inputs = [e for e in history["events"]
                  if e["kind"] == "user_message" and marker in (e.get("text") or "")]
        if not inputs:
            return False
        assert len(inputs) == 1, inputs
        after = [e for e in history["events"] if e["seq"] > inputs[0]["seq"]]
        turns = [e for e in after if e["kind"] == "turn_completed"]
        if not turns or not any(e["kind"] == "status" and e["status"] == "waiting_input"
                                and e["seq"] > turns[-1]["seq"] for e in after):
            return False
        assert [t["status"] for t in turns] == ["completed"], turns
        assert session["lastTurnOutcome"] == "completed", session
        assert any(e["kind"] == "assistant_message" and marker in (e.get("text") or "")
                   and e["seq"] < turns[0]["seq"] for e in after), after
        queue = daemon.rpc("session.queue", sessionId=assignment_id)
        assert not queue["paused"] and not queue.get("error"), queue
        if queue["messages"] or queue.get("sendingId"):
            return False
        return inputs[0]

    return eventually(finished)


def shared_assignment_scenario(daemon, bridge, todo_id, lead_id):
    rpc = daemon.rpc
    lead = daemon.transcript(lead_id)["session"]
    before = rpc("todo.list")
    parent = next(t for t in before if t["id"] == todo_id)
    helper = rpc("agent.create", name="小查", runtime="fake", model="fake-smart")
    rpc("group.addMember", groupId=lead["groupId"], agentId=helper["id"])
    title = "查命中率为什么掉到 92%"
    created = bridge.tool("delegate", agent="小查", title=title, prompt="找出原因，不要改配置")
    sessions = rpc("session.list", todoId=todo_id)
    members = [s for s in sessions if s.get("assignment")]
    assert len(members) == 1 and {s["id"] for s in sessions} == {lead_id, members[0]["id"]}, sessions
    member = members[0]
    assignment_id = member["id"]
    work = member["assignment"]
    assert assignment_id not in (todo_id, lead_id) and f"assignment_id={assignment_id}" in created, created
    assert member["agentId"] == helper["id"] and member["todoId"] == todo_id, member
    assert work["sourceSessionId"] == lead_id and work["sourceAgentId"] == lead["agentId"], work
    assert work["title"] == title and not work["acceptedAt"], work
    assert work["notifyLead"] is True, work
    assert {t["id"] for t in rpc("todo.list")} == {t["id"] for t in before}

    instruction = "先只看只读指标"
    receipt = bridge.tool("steer_delegation", assignment_id=assignment_id, message=instruction)
    assert "小查" in receipt and ("已排队" in receipt or "正在向" in receipt), receipt
    wait_for_member_turn(daemon, assignment_id, instruction)
    # The lead did not set a timer for this assignment. The daemon should
    # return the delivery to the same conversation without a second Todo.
    def notified():
        history = daemon.transcript(lead_id)
        callbacks = [e for e in history["events"] if e["kind"] == "user_message"
                     and (e.get("data") or {}).get("delegationFollowup")]
        if callbacks and history["session"]["status"] == "waiting_input":
            assert len(callbacks) == 1, callbacks
            assert callbacks[0]["data"]["assignmentIds"] == [assignment_id], callbacks
            return True
        return False

    eventually(notified)
    blocked = bridge.refused("request_approval", title="过早验收", detail="分工尚未采纳",
                            action={"kind": "todoComplete"})
    assert assignment_id in blocked, blocked

    worker = Bridge(daemon, assignment_id, member=True)
    try:
        visible = {tool["name"] for tool in worker.call("tools/list")["tools"]}
        assert {"get_todo_context", "ask_user", "schedule_followup"} <= visible
        assert not visible.intersection({"delegate", "check_delegations", "steer_delegation", "accept_delegation", "cancel_delegation"})
        checked = bridge.tool("check_delegations", assignment_id=assignment_id)
        assert f"assignment_id={assignment_id}" in checked and title in checked, checked
        assert instruction in checked, checked
        refused = worker.refused("delegate", agent="Tools", title="再往下派", prompt="不允许递归分工")
        assert "组长" in refused, refused
        worker.refused("accept_delegation", assignment_id=assignment_id)
        worker.refused("cancel_delegation", assignment_id=assignment_id, reason="仅组长可取消")
        worker.refused("request_approval", title="完成主任务", detail="成员不能代组长提交",
                       action={"kind": "todoComplete"})
        assert {s["id"] for s in rpc("session.list", todoId=todo_id)} == {lead_id, assignment_id}
        worker.tool("ask_user", mode="continue", question="需要核对哪个基线？")
    finally:
        worker.close()

    def pending_for_member():
        return [a for a in rpc("approval.listForTodo", todoId=todo_id)
                if a["sessionId"] == assignment_id and a["status"] == "pending"]

    pending = pending_for_member()
    assert len(pending) == 1 and pending[0]["action"]["kind"] == "askUser", pending
    question_id = pending[0]["id"]
    blocked = bridge.refused("accept_delegation", assignment_id=assignment_id)
    assert "等待审批或回答" in blocked, blocked
    # Hold only this fixture's background dispatch so a resolved, undelivered
    # answer cannot race the negative acceptance check.
    answer = "请用周一的基线"
    rpc("background.setPaused", todoId=todo_id, paused=True)
    try:
        rpc("approval.resolve", id=question_id, decision="answer", feedback=answer)
        assert not pending_for_member()
        blocked = bridge.refused("accept_delegation", assignment_id=assignment_id)
        assert "未送达" in blocked, blocked
    finally:
        rpc("background.setPaused", todoId=todo_id, paused=False)

    reply = wait_for_member_turn(daemon, assignment_id, answer)
    assert reply["data"]["questionAnswer"]["actionId"] == question_id, reply

    def replies_delivered():
        runs = [r for r in rpc("background.inspect", todoId=todo_id)["runs"]
                if r["sessionId"] == assignment_id and r["source"] in ("approval", "question")]
        assert any(r["key"] == f"question:{question_id}" for r in runs), runs
        return all(r["status"] == "delivered" for r in runs)

    eventually(replies_delivered)
    assert not pending_for_member()

    # Acceptance records the receipt on the assignment. User memories stay untouched.
    memories_before = rpc("app.bootstrap")["memories"]
    note = "确认是前缀里带了时间戳"
    accepted = bridge.tool("accept_delegation", assignment_id=assignment_id, note=note)
    assert "已采纳" in accepted and title in accepted, accepted
    saved = daemon.transcript(assignment_id)["session"]["assignment"]
    assert saved["acceptedAt"] and saved["note"] == note, saved
    snapshot = rpc("app.bootstrap")
    current = next(t for t in snapshot["todos"] if t["id"] == todo_id)
    assert current["status"] == "in_progress" and not current["completedAt"], current
    for field in ("assigneeAgentId", "progress", "progressReport"):
        assert current.get(field) == parent.get(field), (field, current)
    assert snapshot["memories"] == memories_before, snapshot["memories"]

    # The closed contribution stays visible without adding an adoption receipt.
    bridge.tool("delegate", agent="小查", title="补充检查", prompt="检查记录", fresh_session=True)
    extra = next(s["id"] for s in rpc("session.list", todoId=todo_id)
                 if s.get("assignment") and s["id"] != assignment_id)
    bridge.tool("cancel_delegation", assignment_id=extra, reason="由组长核实", taken_over=True)
    checked = bridge.tool("check_delegations", assignment_id=extra)
    assert "[组长接管]" in checked and "由组长核实" in checked, checked
    settled = bridge.tool("check_delegations")
    assert settled.startswith("当前没有未结案分工（另有 1 项已采纳、1 项组长接管") and len(settled) < 100, settled
    recent = bridge.tool("check_delegations", scope="recent", limit=1)
    assert extra in recent and assignment_id not in recent and "还有 1 项" in recent, recent


def agent_tools_scenario(daemon):
    """The Agent's own tools: follow-up, memory and a durable approval."""
    rpc = daemon.rpc
    rpc("app.completeOnboarding", runtime="fake", model="fake-smart", effort="medium", agentName="Tools")
    todo = rpc("todo.create", title="等待冒烟 CI")
    session_id = rpc("session.create", todoId=todo["id"], initialPrompt="开始冒烟")["id"]
    eventually(lambda: daemon.transcript(session_id)["session"]["status"] == "waiting_input")

    bridge = Bridge(daemon, session_id)
    try:
        init = bridge.call("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                          "clientInfo": {"name": "smoke", "version": "0"}})
        assert init["serverInfo"]["name"] == "agenta"
        names = {tool["name"] for tool in bridge.call("tools/list")["tools"]}
        assert names == {"get_todo_context", "ask_user",
                         "schedule_followup", "cancel_followup", "recall", "read_memory",
                         "request_approval", "register_artifact", "delegate", "check_delegations",
                         "steer_delegation", "accept_delegation", "cancel_delegation",
                         "link_pull_request", "create_todo"}, names

        denied = rpc_raw(daemon, "memory.remember", sessionId=session_id, content="不能自动写")
        assert denied.get("error") and "手动维护" in denied["error"]["message"], denied
        memory = rpc("memory.add", scope="todo", scopeId=todo["id"], title="冒烟结论",
                     mode="on_demand", content="冒烟结论：KV cache 命中率 92%")
        assert memory["title"] == "冒烟结论" and memory["mode"] == "on_demand", memory
        recalled = bridge.tool("recall", query="命中率")
        assert "KV cache" in recalled, recalled
        assert memory["id"] in recalled and "冒烟结论" in recalled, recalled
        assert memory["filePath"] in recalled, recalled
        assert "没有找到" in bridge.tool("recall", query="不存在的关键词")
        opened = bridge.tool("read_memory", id=memory["id"])
        assert "KV cache" in opened and "冒烟结论" in opened, opened
        missing = bridge.refused("read_memory", id="missing-memory")
        assert "不存在" in missing, missing
        # The Markdown file is the source of truth: external edits show up without a restart.
        memory_file = Path(memory["filePath"])
        assert memory_file.is_file(), memory
        original = memory_file.read_text(encoding="utf-8")
        assert "KV cache" in original, original
        memory_file.write_text(original + "\n外部修改：已合并到本地 main\n", encoding="utf-8")
        stamp = time.time() + 2
        os.utime(memory_file, (stamp, stamp))
        assert "已合并到本地 main" in bridge.tool("read_memory", id=memory["id"])

        bridge.tool("schedule_followup", delay_seconds=12, prompt="检查冒烟 CI 结果")
        scheduled = [r for r in rpc("routine.list") if r.get("originSessionId") == session_id]
        assert len(scheduled) == 1 and scheduled[0]["todoId"] == todo["id"], scheduled
        # The Agent cannot race the clock.
        too_soon = bridge.call("tools/call", {"name": "schedule_followup",
                                              "arguments": {"delay_seconds": 1, "prompt": "太快"}})
        assert too_soon["isError"], too_soon

        def followup_ran():
            history = daemon.transcript(session_id)
            prompts = [e["text"] for e in history["events"] if e["kind"] == "user_message"]
            return "检查冒烟 CI 结果" in prompts and history["session"]["status"] == "waiting_input"

        eventually(followup_ran, timeout=40)
        assert "当前没有待执行的跟进" in bridge.tool("cancel_followup")
        bridge.tool("schedule_followup", delay_seconds=600, prompt="稍后再看")
        assert "已取消 1 个跟进" in bridge.tool("cancel_followup")
        assert not [r for r in rpc("routine.list")
                    if r.get("originSessionId") == session_id and r.get("nextRunAt")]

        # A finding becomes a Todo in the same group, attributed to the Agent.
        assert "已创建 Todo" in bridge.tool("create_todo", title="补一个冒烟用例",
                                            detail="冒烟时发现缺少回归")
        created = [t for t in rpc("app.bootstrap")["todos"]
                   if t["title"] == "补一个冒烟用例"]
        assert len(created) == 1 and created[0]["source"]["kind"] == "agent", created
        assert created[0]["groupId"] == todo["groupId"], created
        # A PR the Agent created is remembered on the Todo, so CI and review
        # changes can come back to this conversation later.
        assert "已把 PR #1" in bridge.tool(
            "link_pull_request", url="https://github.com/agenta-smoke/nonexistent/pull/1")
        linked = next(t for t in rpc("app.bootstrap")["todos"] if t["id"] == todo["id"])
        assert linked["pullRequests"][0]["repo"] == "agenta-smoke/nonexistent", linked
        assert linked["pullRequests"][0]["state"] == "open", linked
        # Explicit delivery registration makes a real file a deliverable artifact.
        workdir = Path(daemon.transcript(session_id)["session"]["worktreePath"])
        report = workdir / "reports" / "smoke.md"
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text("# 冒烟报告\n", encoding="utf-8")
        registered = bridge.tool("register_artifact", path="reports/smoke.md", title="冒烟报告")
        assert "已登记交付物" in registered and "smoke.md" in registered, registered
        artifacts = rpc("session.artifacts", sessionId=session_id)
        assert any(a.get("path") == "reports/smoke.md" for a in artifacts), artifacts

        shared_assignment_scenario(daemon, bridge, todo["id"], session_id)

        bridge.tool("request_approval", title="把冒烟 Todo 标记完成", detail="CI 已通过",
                    action={"kind": "todoComplete"})
        snapshot = rpc("app.bootstrap")
        pending = [a for a in snapshot["pendingActions"]
                   if a["todoId"] == todo["id"] and a["status"] == "pending"]
        assert len(pending) == 1 and pending[0]["sessionId"] == session_id, pending
        assert pending[0]["action"]["kind"] == "todoComplete", pending
        receipts = pending[0]["completionSnapshot"]["assignments"]
        assert len(receipts) == 1 and receipts[0]["agentName"] == "小查", receipts
        assert receipts[0]["note"] == "确认是前缀里带了时间戳", receipts
        approval_id = pending[0]["id"]
        attention = next(t for t in snapshot["todos"] if t["id"] == todo["id"])
        assert attention["status"] == "needs_me" and "等待批准" in attention["needsMeReason"]
        memories = [m for m in snapshot["memories"]
                    if m["scopeId"] == todo["id"] and m["content"].startswith("冒烟结论")]
        assert len(memories) == 1 and memories[0]["scope"] == "todo"
    finally:
        bridge.close()

    # Approvals and memory outlive the daemon that recorded them.
    daemon.stop()
    daemon.start()
    snapshot = rpc("app.bootstrap")
    pending = [a for a in snapshot["pendingActions"]
               if a["todoId"] == todo["id"] and a["status"] == "pending"]
    assert len(pending) == 1 and pending[0]["id"] == approval_id, pending
    assert pending[0]["completionSnapshot"]["assignments"] == receipts
    assert any(m["scopeId"] == todo["id"] for m in snapshot["memories"])

    resolved = rpc("approval.resolve", id=approval_id, decision="approve")
    assert resolved["status"] == "approved" and "完成" in resolved["result"], resolved
    todo = next(t for t in rpc("todo.list") if t["id"] == todo["id"])
    assert todo["status"] == "done" and todo["progress"] == 100, todo
    records = rpc("approval.listForTodo", todoId=todo["id"])
    assert any(action["id"] == approval_id and action["status"] == "approved" for action in records), records
    runs = rpc("background.inspect", todoId=todo["id"])["runs"]
    assert not any(run["key"] == f"approval:{approval_id}" for run in runs), runs
    # A decision is final: the same action cannot be executed twice.
    replay = rpc_raw(daemon, "approval.resolve", id=approval_id, decision="approve")
    assert replay.get("error") and "已经处理过" in replay["error"]["message"], replay
    print("PASS: agent-scheduled follow-up, shared assignments, memory, durable approval across restart")


def rpc_raw(daemon, method, **params):
    data = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = Request(f"http://127.0.0.1:{daemon.port}/rpc", data=data,
                  headers={"Content-Type": "application/json", "Authorization": f"Bearer {daemon.token}"})
    try:
        with urlopen(req, timeout=15) as response:
            return json.load(response)
    except Exception as error:  # HTTP errors still carry the JSON-RPC body
        body = getattr(error, "read", lambda: b"")()
        return json.loads(body) if body else {"error": {"message": str(error)}}


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="agenta-always-on-") as directory:
        daemon = Daemon(Path(directory))
        try:
            daemon.start()
            scenario(daemon)
        finally:
            daemon.stop()
    with tempfile.TemporaryDirectory(prefix="agenta-daily-quota-") as directory:
        daemon = Daemon(Path(directory), env={"AGENTA_BACKGROUND_RUNS_PER_DAY": "1"})
        try:
            daemon.start()
            daily_quota_scenario(daemon)
        finally:
            daemon.stop()
    with tempfile.TemporaryDirectory(prefix="agenta-agent-tools-") as directory:
        daemon = Daemon(Path(directory), env={"AGENTA_TODO_RUNS_PER_DAY": "8"})
        try:
            daemon.start()
            agent_tools_scenario(daemon)
        finally:
            daemon.stop()
