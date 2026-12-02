# Agenta

Agenta 是一个 Mac 桌面端的 **Agentic Agenda**：把 Todo 管理和多 Agent 编排放在同一个界面里。它不是一个聊天窗口加一个任务列表，而是把「这件事要不要做、交给谁做、做到哪一步、什么时候需要我」串成一条可追踪的链路。

设计依据：[`docs/design/agenta_design_v3.md`](docs/design/agenta_design_v3.md)（v3，2026-11-30 确认版）。

## 当前进度

| 里程碑 | 状态 | 说明 |
|---|---|---|
| **M0 技术验证** | 基本完成 | Codex app-server 已打通（流式输出、审批、打断、worktree、事件回放）；DSH 通过 ACP 打通（流式输出、审批、打断、会话恢复能力已探测）；Antigravity 已接 ACP 桥接位，但官方 App 未暴露 ACP 入口；飞书 / GitHub 来源适配器已接入，缺 CLI 时优雅降级。能力矩阵见 [`docs/m0-capability-matrix.md`](docs/m0-capability-matrix.md)。 |
| **M1 端到端骨架** | 可演示 | 首次启动配置 → 和默认 Agent 对话 → 建 Todo → Codex 在 worktree 里改文件 → 界面实时看到事件 → 标记完成。 |
| **M2 Todo 可日用** | 完成（可转用） | 收件箱 / 需要我 / 今天、四象限 / 看板、⌥Space 快速录入、workspace / worktree、diff 审阅 + 本地合并 / GitHub PR、菜单栏计数 + 通知、飞书 Bot / GitHub 来源、未归档会话升级成 Todo、SQLite 持久化、daemon 重启后的原生会话恢复。 |
| **★ 切换到 Agenta 开发 Agenta** | 达到入口 | 设计 §5 的 ①②③ 已实测；④「连续一周日常使用」只能靠真实使用积累，见下方出口检查。 |
| **后台工作流（M3 前置）** | 已实现本地调度 | 设置中的定时任务按日或周创建 Todo，已有 Todo 支持定时跟进。守护进程处理来源去重、截止提醒、稍后回流和空闲会话回收。见 [ADR 0006](docs/adr/0006-always-on-workflows.md)。 |
| **M3 小组协作** | 已实现本地部分 | Agent 通过本机 MCP 工具自己安排跟进、把结论写进 Todo / 小组 / Agent 记忆，需要外部写入时发起持久化批准，由守护进程执行并把结果送回原会话。组长可以把任务委派给组内成员、查看进展、补充说明并验收，子 Todo 出现在同一列表里。见 [ADR 0006](docs/adr/0006-always-on-workflows.md)。 |
| **M4 PR 回流** | 已实现本地部分 | PR 记在 Todo 上，CI 失败、review 要求修改、合并和关闭会回到原会话；不需要动作的变化只更新记录。见 [ADR 0006](docs/adr/0006-always-on-workflows.md)。 |
| **M5 发件箱** | 已实现飞书回复、GitHub 评论与桌面通知 | 批准后先写投递记录，再发送；幂等键防重复，租约过期报「结果未知」不重试。桌面通知受安静时段约束，窗口结束时合并成一条摘要。见 [ADR 0006](docs/adr/0006-always-on-workflows.md)。 |
| **M6 Agent 建 Todo** | 已实现 | Agent 用 `create_todo` 把发现的事记成新 Todo，继承当前 Todo 的组和工作区，来源可回溯到父 Todo 与会话；不会自动开始，每个父 Todo 最多 5 个。 |
| **M6 周回顾** | 已实现 | 每周一 9 点，守护进程把上一周完成、阻塞、合并的 PR、外发和报错的定时任务算成事实，建一个 Todo 并自己开一段对话写结论。事实由代码计算，Agent 只负责解读。设置里可关闭。 |
| **M7** | 后续里程碑 | 多机、更多来源。 |

当前版本是 **0.1.0 walking skeleton**，优先验证「控制面 / 执行节点分离 + 协议先行 + 假运行时开发」这条路线。

### M2 出口检查（设计 §5）

| 条件 | 状态 | 证据 |
|---|---|---|
| ① 能并行 3 个以上 Todo，互不干扰 | 已验证 | 3 个 Todo 同时启动，各自拿到独立 worktree / 分支（`agenta/1-…`、`2-…`、`3-…`），各自审批、各自回到 `waiting_input`。 |
| ② 能在 App 里审 diff 并合并 | 已验证 | Todo 详情「变更」可看 `git diff`、提交并本地合并；有 GitHub remote 时走 push / PR，缺 `gh` 时给 compare 链接。 |
| ③ 重启 agentad 不丢状态、不重复执行 | 已验证 | 重启时把 `starting/running/waiting_approval` 标成 `interrupted` 并写一条说明；原生会话 id 保留，下一条消息用 `session/resume` / `thread/resume` 恢复，不重放初始 Todo prompt。DSH 跨进程恢复后仍记得 42；Codex 跨进程恢复后仍记得 43。 |
| ④ 连续一周日常使用，没有阻塞性问题 | 进行中 | 只能靠真实使用积累；代码侧不再有已知阻塞项。 |

结论：**现在可以开始用 Agenta 开发 Agenta**；第④条作为接下来一周的使用验收，不再挡开发。

补充验证：飞书真实长连接已在沙箱外跑通，收到用户回复「没看消息，现在回复你」并进入收件箱（`eventCount=1`）。

## 架构

```text
┌─────────────────────────────┐
│ Electron + React            │
│  - 三栏主窗口                │
│  - 快速录入窗口 (⌥Space)     │
│  - 首次启动 L0               │
└──────────────┬──────────────┘
               │ WebSocket JSON-RPC
               │ /rpc  /ws  /health
┌──────────────▼──────────────┐
│ agentad (Rust)              │
│  - Todo / Inbox / Agent     │
│  - Group / Membership       │
│  - Router / Triage          │
│  - Session 事件流            │
│  - Source 事件 / 路由        │
│  - SQLite Store             │
└──────┬──────────────┬───────┘
       │              │
┌──────▼──────┐  ┌────▼──────────────┐
│ worktree    │  │ runtime adapters   │
│ (per task)  │  │ Codex app-server   │
│             │  │ ACP (DSH / AG)     │
│             │  │ Fake (offline)     │
└─────────────┘  └───────────────────┘
       │
┌──────▼─────────────────────────────┐
│ source adapters (subprocess)       │
│ lark-cli event consume (per Bot)   │
│ gh issue/pr poll (per repo)        │
└────────────────────────────────────┘
```

关键约束：

- **协议先行**：`crates/agenta-protocol` 是唯一的 wire contract；用 `ts-rs` 生成 TypeScript 类型到 `crates/agenta-protocol/bindings`，再同步到 `app/src/protocol`。
- **控制面和执行面分离**：UI 只和 `agentad` 说话；Agent 进程、worktree、运行时配置都在节点侧。以后可以把 `agentad` 放到 Mac mini / GPU devbox。
- **假运行时优先**：`fake` runtime 用脚本回放流式输出、计划、工具调用、审批，UI 和编排逻辑大部分时间不需要烧 token。
- **技能并集、权限交集**：个人 skill ∪ 小组 skill ∪ membership extra skill；权限取交集，小组只能收紧。
- **收件箱 vs Todo**：别人 @我 / issue / review 先进收件箱；「帮我做 X」直接成为 Todo 交给路由；「记一下 X」成为未安排、未分配的 Todo。

## 目录

```text
crates/
  agenta-protocol/   # wire types + ts-rs bindings
  agenta-core/       # SQLite store, service, triage, seed
  agenta-runtime/    # Codex app-server / fake / detect / manager
  agenta-node/       # worktree + per-agent CODEX_HOME
  agenta-source/     # lark-cli / gh subprocess source adapters
  agenta-orch/       # Router / Watchdog seams
  agentad/           # axum HTTP + WebSocket daemon
app/
  electron/          # main + preload, spawns agentad
  src/               # React UI
  src/protocol/      # generated TS bindings (copied)
docs/
  adr/               # architecture decisions
  design/            # design v3 snapshot
  m0-capability-matrix.md
scripts/
  smoke.sh           # fake-runtime end-to-end smoke
```

## 快速开始

### 依赖

- macOS（当前只在 macOS 上验证）
- Rust 1.85+（edition 2024）
- Node.js 20+
- 可选：Codex CLI 已登录（`codex login`），用于真实 Agent；不装也能用 `fake` runtime 跑完整 UI
- `jq`（只用于 `scripts/smoke.sh`）

### 1. 构建 daemon 和 Agent 工具桥

```bash
cargo build -p agentad -p agenta-mcp
```

`agenta-mcp` 是 Agent 调用的本地 MCP 服务，`agentad` 会从自己旁边找这个二进制。没有它时其他功能照常，只是 Agent 不能自己安排跟进、写记忆或发起批准。

### 2. 安装前端依赖

```bash
cd app
npm install
```

### 3. 启动桌面 App

```bash
./scripts/dev.sh
```

`scripts/dev.sh` 会把 `AGENTA_HOME` 固定到仓库下的 `.data`、`CODEX_HOME` 固定到 `.probe/codex-home`，然后启动 Vite + Electron。这样不会误用 `~/.agenta` 里的另一份数据。

它等价于：

```bash
AGENTA_HOME="$PWD/.data" CODEX_HOME="$PWD/.probe/codex-home" npm --prefix app run dev
```

`npm run dev` 会：

1. 启动 Vite（`127.0.0.1:5173`）；
2. 启动 Electron；
3. Electron 优先复用 `127.0.0.1:4719` 上已有的 `agentad`，否则从 `target/debug/agentad` 启动一个；
4. 打开主窗口。首次启动会显示 L0 onboarding。

如果 daemon 不在默认路径：

```bash
AGENTA_AGENTAD_BIN=/absolute/path/to/agentad npm run dev
```

### 只跑浏览器 UI（开发 UI 时更快）

```bash
# 终端 1
AGENTA_HOME="$PWD/.data" CODEX_HOME="$PWD/.probe/codex-home" cargo run -p agentad

# 终端 2
cd app
npm run dev:web
# 打开 http://127.0.0.1:5173/
```

如果 daemon 不在 4719，可以用 URL 参数指定端口：

```text
http://127.0.0.1:5173/?port=4720
```

### 演示数据

在「设置 → 本地数据 → 灌入演示数据」点一下，或：

```bash
curl -s -X POST http://127.0.0.1:4719/rpc \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"app.seedDemo","params":{}}'
```

演示数据只在当前没有任何 Todo 时生效。

## 验证

```bash
# Rust
cargo test --workspace

# TypeScript + 生产构建
cd app
npm run build

# fake runtime 端到端（会自己起一个临时 daemon）
./scripts/smoke.sh

# 来源适配器端到端（用假 lark-cli，不碰真实租户）
./scripts/source-smoke.sh
```

`scripts/smoke.sh` 覆盖：onboarding → 建 Todo → 启动 fake session → 收到审批 → 批准 → 收到工具结果和最终回复 → 状态回到 `waiting_input`。

`scripts/source-smoke.sh` 覆盖：绑定 Bot → 收到 NDJSON 消息 → 收件箱 → 回复 → 切到 self 路由 → 直接建 Todo → 解绑后子进程退出、来源消失。

### 变更审阅与合并

打开一个绑定了 git 仓库的会话，切到 Todo 详情的「变更」：

- 看 `git diff HEAD` 和未跟踪文件；
- 没有 GitHub remote 时，点「合并到 main」会先把 worktree 的改动提交成 `Agenta: <todo>`，再合并到仓库基线分支；
- 有 GitHub remote 时，按钮变成「创建 PR」：提交、push，再用 `gh pr create` 建 PR；Todo 来自 GitHub issue 时会自动加 `Fixes #N`；
- 没装 `gh` 时只 push，并给出 compare 链接（`mode: manual`），由你手动建 PR；
- 主仓库必须干净且停在基线分支，否则会拒绝本地合并；
- 合并失败会自动 `git merge --abort`，不会留下半合并状态。

非 git 工作区或 scratch 会话没有这个入口。

## 环境变量

| 变量 | 作用 |
|---|---|
| `AGENTA_HOME` | agentad 数据目录，默认 `~/.agenta` |
| `AGENTA_PORT` | agentad 端口，默认 `4719` |
| `AGENTA_HOST` | agentad 监听地址，默认 `127.0.0.1` |
| `AGENTA_AGENTAD_BIN` | Electron 启动 daemon 的二进制路径 |
| `AGENTA_MCP_BIN` | Agent 工具桥的路径，默认找 `agentad` 旁边的 `agenta-mcp` |
| `AGENTA_DEV_URL` | Electron 开发时加载的 Vite URL |
| `VITE_AGENTAD_PORT` | 浏览器 UI 连接 daemon 的端口 |
| `AGENTA_CODEX_BIN` | Codex CLI 路径，默认 `codex` |
| `AGENTA_LARK_CLI` | `lark-cli` 路径，默认从 `PATH` 查找 |
| `AGENTA_DSH_BIN` | DSH CLI 路径，默认使用 App 内置 runtime |
| `AGENTA_ANTIGRAVITY_ACP_CMD` | Antigravity 本地 ACP bridge 命令 |
| `CODEX_HOME` | 共享的 Codex 登录配置来源；agentad 会为每个 Agent 准备独立目录并软链凭证 |

## 已知限制

- Antigravity 官方 App 没有 ACP 入口；需要设置 `AGENTA_ANTIGRAVITY_ACP_CMD` 指向本地 bridge 才会启用，否则 UI 会显示「待接入」。
- DSH 的 ACP 适配器已可用；它会在 `<AGENTA_HOME>/runtimes/dsh-home` 准备独立 `DSH_HOME`，不会改写 `~/.dsh`。
- Codex 的 `thread/resume` 已接入并持久化 thread id；本机已完成跨重启验证（恢复后仍记得 43），并带 `thread/unarchive` 重试。
- ACP 恢复按 agent 声明的能力选择 `session/resume` 或 `session/load`；`session/load` 会重放历史，Agenta 会丢弃重放事件，避免时间线重复。没有声明恢复能力的 agent 会新建会话并给出提示。
- Antigravity 的 ACP 探测按 T3 Code 的要求检查 `loadSession` / `sessionCapabilities.resume` / `auth.logout` / `authMethods`；官方 App 仍没有 ACP 入口。
- 没装 `gh` 时不会自动建 PR，只 push 并给出 compare 链接；GitHub 来源也会显示为未启用。
- 飞书长连接依赖 `lark-cli event consume`；已在沙箱外实测收到真实用户消息并进入收件箱。如果系统权限阻止 `~/.lark-cli/events`（例如 agentad 跑在沙箱里），来源卡片会显示「连接断开，5 秒后重连」，不会假装已收到消息。
- 没有远程节点；来源适配器目前只跑在本机。
- 审批目前是「命令 / 文件修改」两类；Codex 的表单请求会自动跳过。
- 前端没有组件测试；目前靠 `tsc`、构建、Playwright 手动脚本和 Rust 单测。

## 下一步

1. **用 Agenta 开发 Agenta**：把接下来的真实开发任务直接建在 Agenta 里，用 3 个以上并行 Todo 跑一周，验收 M2 出口条件 ④。
2. 仓库已迁到 `~/Documents/agenta`，并已推送到私有仓 `agentic-agenda-ai/agenta`；后续提交以那里为主。
3. M3：Agent 与小组的完整编排（成员技能并集、权限交集、交接与看板）。
2. 飞书交互卡片与审批回调；GitHub webhook / GitHub App。
3. 多机执行节点与来源适配器下发。
4. 周回顾和更完整的编排策略。

## 设计文档

- 设计 v3 快照：[`docs/design/agenta_design_v3.md`](docs/design/agenta_design_v3.md)
- ADR：[`docs/adr/`](docs/adr/)
- M0 能力矩阵：[`docs/m0-capability-matrix.md`](docs/m0-capability-matrix.md)
- M1 演示步骤：[`docs/m1-demo.md`](docs/m1-demo.md)
