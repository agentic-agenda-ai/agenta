# M1 demo: first end-to-end loop

This is the smallest loop the design asks for in M1:

> 首次启动选好 Codex → 和助手对话 → 手动建 Todo → Codex 在 worktree 里改代码
> → 界面实时看到 → 标记完成

## 0. 准备

- macOS
- `cargo build -p agentad`
- `cd app && npm install`
- Codex CLI 已登录（`codex login status` 显示 logged in）
- 一个本地 git 仓库，例如 `/tmp/agenta-m1-repo`

## 1. 启动

```bash
cd app
npm run dev
```

首次启动会进入 L0 onboarding：

1. 运行时选 **Codex**；
2. 模型选默认的 `gpt-6.2-sol`（或本机可用模型）；
3. 思考强度选 **低** 即可；
4. 默认工作目录选你的 git 仓库；
5. Agent 名称保留「助手」；
6. 点「开始使用」。

完成后会自动创建：

- Agent「助手」
- 小组「默认组」（助手是组长）
- 路由（助手负责分拣）

## 2. 建一个 Todo

主窗口 → 「＋ 新 Todo」：

- 标题：`M1 Codex worktree smoke`
- 描述：`在 worktree 里创建 hello.txt，内容为 hello agenta。`
- 完成标准：`hello.txt 存在且内容正确，界面能看到文件变更事件。`
- 小组：默认组
- 执行 Agent：助手（或新建一个 Codex Agent）
- 工作区：选择刚才的仓库
- 优先级：高

保存后 Todo 出现在「全部 Todo」。

## 3. 开一个会话

打开 Todo → 右侧会话面板 → 「新开一个会话」→ 输入：

```text
请在这个 worktree 里创建 hello.txt，内容为 hello agenta。完成后只回复：done
```

预期：

1. 会话状态从 `启动中` → `运行中`；
2. 事件流出现 `bash` 工具调用；
3. 如果 Codex 的沙箱需要批准，出现审批卡；
4. 点「批准」后，工具完成，出现 `done`；
5. 会话状态回到 `等你输入`；
6. worktree 路径显示在会话头部。

## 4. 标记完成

Todo 详情 → 「标记完成」。列表状态变成「已完成」，可以「重新打开」。

## 已验证记录（2026-11-30）

- 仓库：`/tmp/agenta-m1-repo`
- Todo：`M1 Codex worktree smoke`
- worktree：`.data/worktrees/agenta-m1-repo/m1-codex-worktree-smoke-<session-short-id>`
- 分支：`agenta/m1-codex-worktree-smoke-<session-short-id>`
- Codex 事件：`session_started` → `turn_started` → `tool_started` →
  `approval_requested` → `approval_resolved` → `tool_completed` →
  `assistant_message("done")` → `turn_completed`
- 文件：worktree 内 `hello.txt` 内容为 `hello agenta`
- UI：会话事件实时出现，审批按钮可用，标记完成后状态正确

## 没有 Codex 时

用 `fake` runtime 也能走完整 UI：

```bash
./scripts/smoke.sh
```

或在 onboarding 里选 **Fake**，建 Todo 后开会话，能看到脚本化的计划、工具调用、
审批和最终回复。fake 不会真的改文件。
