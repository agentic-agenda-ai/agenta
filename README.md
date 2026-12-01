# Agenta

Agenta 是一个 Mac 桌面端的 **Agentic Agenda**：把 Todo 管理和多 Agent 编排放在同一个界面里。它不是一个聊天窗口加一个任务列表，而是把「这件事要不要做、交给谁做、做到哪一步、什么时候需要我」串成一条可追踪的链路。

设计依据：[`docs/design/agenta_design_v3.md`](docs/design/agenta_design_v3.md)（v3，2026-11-30 确认版）。

## 当前进度

| 里程碑 | 状态 | 说明 |
|---|---|---|
| **M0 技术验证** | 基本完成 | Codex app-server 已打通（流式输出、审批、打断、worktree、事件回放）；DSH 通过 ACP 打通（流式输出、审批、打断、会话恢复能力已探测）；Antigravity 已接 ACP 桥接位，但官方 App 未暴露 ACP 入口；飞书 / GitHub 来源适配器已接入，缺 CLI 时优雅降级。能力矩阵见 [`docs/m0-capability-matrix.md`](docs/m0-capability-matrix.md)。 |
| **M1 端到端骨架** | 可演示 | 首次启动配置 → 和默认 Agent 对话 → 建 Todo → Codex 在 worktree 里改文件 → 界面实时看到事件 → 标记完成。 |
| **M2 Todo 可日用** | 部分完成 | 收件箱 / 需要我 / 今天、四象限 / 看板、⌥Space 快速录入、workspace / worktree、diff 审阅 + 本地合并 / GitHub PR、菜单栏计数 + 通知、飞书 Bot / GitHub 来源、SQLite 持久化已具备；未归档会话升级成 Todo、重启后会话恢复尚未实现。 |
| **M3–M6** | 未开始 | Agent 与小组的完整编排、飞书 / GitHub、多机、周回顾等。 |

当前版本是 **0.1.0 walking skeleton**，优先验证「控制面 / 执行节点分离 + 协议先行 + 假运行时开发」这条路线。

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

### 1. 构建 daemon

```bash
cargo build -p agentad
```

### 2. 安装前端依赖

```bash
cd app
npm install
```

### 3. 启动桌面 App

```bash
cd app
npm run dev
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
cargo run -p agentad -- --home .data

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
- Codex 的「恢复会话」尚未做；daemon 重启后历史事件还在，但不会自动重新挂上正在跑的 turn。
- 没装 `gh` 时不会自动建 PR，只 push 并给出 compare 链接；GitHub 来源也会显示为未启用。
- 飞书长连接依赖 `lark-cli event consume`；如果系统权限阻止 `~/.lark-cli/events`，来源卡片会显示「连接断开，5 秒后重连」，不会假装已收到消息。
- 没有远程节点；来源适配器目前只跑在本机。
- 审批目前是「命令 / 文件修改」两类；Codex 的表单请求会自动跳过。
- 前端没有组件测试；目前靠 `tsc`、构建、Playwright 手动脚本和 Rust 单测。

## 下一步

1. 未归档会话升级成 Todo，并补上会话恢复（daemon 重启后重新挂上 Codex / ACP thread）。
2. 飞书交互卡片与审批回调；GitHub webhook / GitHub App。
3. 多机执行节点与来源适配器下发。
4. 周回顾和更完整的编排策略。

## 设计文档

- 设计 v3 快照：[`docs/design/agenta_design_v3.md`](docs/design/agenta_design_v3.md)
- ADR：[`docs/adr/`](docs/adr/)
- M0 能力矩阵：[`docs/m0-capability-matrix.md`](docs/m0-capability-matrix.md)
- M1 演示步骤：[`docs/m1-demo.md`](docs/m1-demo.md)
