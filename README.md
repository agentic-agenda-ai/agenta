# Agenta

Agenta 是一款面向个人和团队的 macOS 待办应用（Agentic Agenda）。把灵感、收件箱消息或一段对话变成 Todo，自己推进，也可以交给 Agent。进度、审批、代码变更和交付结果都跟着原 Todo。连接本机已安装并登录的 Codex、Antigravity、DSH 或 Claude Code 运行时即可开始。

[从源码试用](#从源码启动) · [参与贡献](#参与贡献)

## 个人空间与协作空间

- 在**个人空间**，用项目组织 Todo，用执行目录指定 Agent 在哪里工作。不同项目可以共用一个 Git 仓库，各自设置默认 Agent 小组。用 `⌥ Space` 随手录入，再从「今日」「需要我」或看板回到手上的事。
- 在**协作空间**，同事通过邀请加入，在共享项目里新建 Todo、指定负责人、提交结果并验收。项目可以授权成员自己的 Agent。执行者在自己的设备确认开工和回传，成员在原 Todo 上验收或退回。把个人 Todo 发布为共享副本时，可以选定要分享的内容。

## 一条 Todo 怎么推进

1. 记下目标和完成标准。计划开始时间、截止时间和前置 Todo 可以稍后在详情里补齐。
2. 自己推进或交给 Agent。开工前选定执行小组和目录，Git 仓库里的会话可以在独立 worktree 运行。会话里可看计划、工具调用和审批，组长可以把工作委派成子 Todo。
3. 在「需要我」里处理审批和待验收的交付。查看会话和改动后，可以带反馈退回或验收完成。归档个人 Todo 后仍可查阅交付记录。主仓库干净且处于基线分支时可以本地合并，也可以推送分支后创建 GitHub PR。

## 后台运行

设备保持唤醒时，守护进程 `agentad` 可以按单次、每天或每周的日程创建 Todo、处理到期提醒和续跑跟进。关联的 GitHub PR 出现 CI 失败或要求修改等变化时，也可以唤醒原会话。关闭 macOS 主窗口后，Agenta 仍在菜单栏运行。休眠或守护进程停机期间的日程会在恢复后按调度规则处理。

`agenta-mcp` 为支持 MCP 的运行时提供本地工具。Agent 可以记下结论、安排下一次跟进或请求批准。经批准的飞书回复和 GitHub PR 评论由守护进程排队投递，结果回到原会话。 [后台运行设计](docs/adr/0006-always-on-workflows.md)

## 从源码启动

准备 macOS 13 或更新版本，安装 Xcode 命令行工具（含 Git 和 C 编译器）、Rust 1.89 或更新版本，以及 Node.js 22.12 或更新版本（含 npm）。版本下限以当前锁定的依赖为准。

克隆或下载本仓库后，在仓库根目录构建并启动桌面版。

```bash
cargo \
  build \
  --locked \
  -p \
  agentad \
  -p \
  agenta-mcp

npm \
  --prefix \
  app \
  ci

env \
  -u \
  ELECTRON_RUN_AS_NODE \
  ./scripts/dev.sh
```

启动脚本检查 `target/debug/agentad`，默认用 `AGENTA_PORT=4729`、`.data/` 保存 Agenta 数据、`.data/electron-profile/` 保存窗口配置，并用 `.probe/codex-home/` 作为 Codex 配置来源；已有环境变量设置会保留。Vite 使用 `127.0.0.1:5173`。这样你可以一边开发，一边把独立安装的正式版留在默认端口 `4719` 与 `~/.agenta` 数据目录。

如果想把 Agenta 装到本机「应用程序」（使用日常 `~/.agenta` 数据目录和 `4719` 端口），或打一份可发给别人试用的 `.dmg` 安装包：

```bash
# 安装 / 增量更新本机 /Applications/Agenta.app
./scripts/install-local-app.sh

# 打包 release 版 Agenta.app 与 .dmg（输出在 dist-mac/）
./scripts/package-mac.sh
```

首次启动前，先在终端安装并配置 Codex、Antigravity、DSH 或 Claude Code 中的至少一个。Agenta 会自动检测本机运行时，在引导页选择对应的运行时和模型即可。工作目录可以留空。在「个人待办」新建一条 Todo，在「交给谁」选择「默认组」，然后点「创建并开始」。打开会话查看计划、工具调用和审批，完成后回到 Todo 标记完成。

也可以新建协作空间，在「共享待办」里为 Todo 填写完成标准，从「执行成员」添加本机 Agent。指派后在本机确认开工和回传，再回到项目验收。

### 接入真实运行时和外部服务

| 接入 | 使用条件与能力 |
| --- | --- |
| Codex | 安装 Codex CLI 后，在「设置 → 运行时与账号」使用 ChatGPT 或 OpenAI API 密钥登录。添加账号时只填别名即可创建独立目录，也可导入已登录的 `CODEX_HOME`。在 Agent 库中为不同 Agent 指定账号。Agenta 通过 app-server 运行会话，支持流式输出、审批和打断。 |
| DeepSeek Harness（DSH） | 安装并配置本机 DSH，通过 ACP 探测后可用。可用 `AGENTA_DSH_BIN` 指定可执行文件。 |
| Antigravity | 需要可用的 ACP 入口。本机支持通过运行时登录 Google 个人账号、Gemini Enterprise、Gemini API 密钥或 Agent Platform，具体以安装版本为准。通过登录表单输入的 Gemini 密钥由 Agenta 保存到 macOS 钥匙串。可用 `AGENTA_ANTIGRAVITY_ACP_CMD` 指定本地桥接命令，接入能力以运行时探测结果为准。 |
| Claude Code | 安装 [Claude ACP 适配器](https://github.com/agentclientprotocol/claude-agent-acp)，配置可供 Agent SDK 使用的 API 凭据，然后在「设置 → 运行时与账号」重新检测。可执行文件应指向 `claude-agent-acp`。 |
| 飞书 | 安装 `lark-cli`，在「设置 → Agent 库」为 Agent 绑定已授权的 Bot。可以接收消息并按绑定规则分拣，回复需要对应权限。 |
| GitHub | 安装并登录 `gh`，在「设置 → 执行目录」添加带有 GitHub remote 的本地仓库。Agenta 可以轮询指派给你的 Issue、请求你审阅的 PR 和已关联 Todo 的 PR 状态。创建 PR 还需要 Git 推送权限。分支已推送时也可用比较链接手动建 PR。 |

#### Claude Code 本机接入

安装 Node.js 后，可以将适配器单独放到 Agenta 的工具目录。以下命令使用本次验证的版本。

```sh
npm install --prefix "${AGENTA_HOME:-$HOME/.agenta}/tools/claude-acp" --save-exact @agentclientprotocol/claude-agent-acp@0.118.1
```

如果已有全局安装，可在设置中指定适配器绝对路径，或用 `AGENTA_CLAUDE_BIN` 覆盖自动发现。Agenta 依次检查设置、环境变量、工具目录和 PATH。只安装交互式 `claude` 命令不足以启动 ACP。适配器使用 `--hide-claude-auth`，请配置 SDK 支持的 API 凭据，不能仅凭 Claude 订阅登录判断可用。Agenta 不会从登录 shell 额外导入 API 密钥。开启技能隔离的会话使用单独的 `CLAUDE_CONFIG_DIR`，需要该环境可用的凭据。检测结果只表示适配器报告的状态，模型可调用性仍取决于服务端授权。

会话恢复取决于运行时提供的能力。Codex 使用原生线程 ID，ACP 按运行时声明的能力尝试恢复或加载会话。 [会话恢复设计](docs/adr/0005-provider-native-session-resume.md)

### 浏览器开发预览

从仓库根目录用一个终端启动独立的守护进程。等出现 `AGENTAD_READY`，再用另一个终端启动 Vite。

```bash
AGENTA_HOME="$PWD/.probe/web" \
  AGENTA_HOST=127.0.0.1 \
  AGENTA_PORT=4720 \
  ./target/debug/agentad
```

```bash
VITE_AGENTAD_PORT=4720 \
  VITE_AGENTAD_TOKEN="$(<"$PWD/.probe/web/auth.token")" \
  npm \
  --prefix \
  app \
  run \
  dev:web
```

打开 `http://127.0.0.1:5173/`。预览使用本机守护进程的令牌，守护进程重启后需重启 Vite 并刷新页面以使用新令牌。这里可检查 React 界面和 RPC 流程，原生窗口、全局快捷键、菜单栏和 SSH 切换请在 Electron 中检查。

### SSH 与跨设备协作

- **桌面 SSH**。通过「连接设置」填写 SSH 别名或 `user@host`，以及远端 `agentad` 端口。远端需提前由 SSH 登录用户启动 `agentad`，使用默认数据目录 `~/.agenta` 并监听 `127.0.0.1`。本机 OpenSSH 需要已信任该主机，并能非交互登录、转发端口。仓库的 SSH 重连用例使用模拟传输，真实主机上的认证、转发和重连需在对应环境验证。 [SSH 重连用例](app/tests/ssh-reconnect.electron.cjs)
- **协作空间的成员网页**。Hub 默认生成回环邀请，可以在同一设备用不同浏览器配置文件体验多身份。跨设备加入或接入 Agent 需要设置 `AGENTA_COLLABORATION_BASE`，并在专用 HTTPS 源上反向代理 `/spaces/`，普通 `/rpc` 和 `/ws` 留在 Hub 的回环接口。 [跨设备配置](docs/adr/0007-todo-collaboration.md#access-from-another-device)

## 仓库导览

Electron + React 提供桌面界面。Rust 守护进程 `agentad` 通过本机 JSON-RPC 与界面通信，将 Todo、会话事件和调度记录写入 SQLite。运行时进程和工作树在执行侧管理。

| 路径 | 职责 |
| --- | --- |
| [`app/src`](app/src) · [`app/electron`](app/electron) | React 界面、Electron 主进程与 preload |
| [`crates/agentad`](crates/agentad) · [`crates/agenta-core`](crates/agenta-core) | RPC、调度、协作 Hub、SQLite 与业务逻辑 |
| [`crates/agenta-runtime`](crates/agenta-runtime) · [`crates/agenta-node`](crates/agenta-node) | 运行时适配、Git worktree 与运行时目录 |
| [`crates/agenta-source`](crates/agenta-source) · [`crates/agenta-mcp`](crates/agenta-mcp) · [`crates/agenta-orch`](crates/agenta-orch) | 消息来源、Agent 工具桥、路由与看门狗 |
| [`crates/agenta-protocol`](crates/agenta-protocol) · [`app/src/protocol`](app/src/protocol) | Rust 协议类型及生成的 TypeScript 绑定 |
| [`scripts`](scripts) · [`app/tests`](app/tests) | 冒烟脚本、前端单测与 Electron 回归用例 |

[个人与协作空间设计](docs/design/personal-and-collaboration-spaces.md) · [Todo 生命周期](docs/design/todo-lifecycle.md) · [架构决策](docs/adr)

## 参与贡献

欢迎提交 GitHub Issue 或 PR。报问题时请带上系统版本、运行时、复现步骤和预期结果。修复或新增能力时，请在 PR 里说明验证了哪些流程。 [协作开发指南](CONTRIBUTING.md) · [仓库开发约定](AGENTS.md)

如需在本地界面调试模拟运行时，可在启动 Agenta 前设置 `AGENTA_ENABLE_FAKE_RUNTIME=1`。引导页和「设置 → 运行时与账号」会额外显示 Fake 运行时。

安装前端依赖并构建 `agentad` 和 `agenta-mcp` 后，在仓库根目录运行检查。两个 shell 冒烟脚本需要 `curl` 和 `jq`，后台冒烟脚本使用 Python 3。

```bash
./scripts/check-protocol.sh

cargo \
  test \
  --workspace \
  --locked

npm \
  --prefix \
  app \
  run \
  build

node \
  --experimental-strip-types \
  --test \
  app/tests/*.test.mjs \
  app/tests/*.test.cjs

./scripts/smoke.sh
./scripts/source-smoke.sh

python3 \
  scripts/always-on-smoke.py
```

冒烟脚本使用临时数据目录，分别检查 Fake Todo 与审批、模拟飞书消息路由，以及后台调度、重启恢复和 MCP 工具。原生界面与协作流程可用 Electron 回归用例检查。真实接入的验证使用相应的运行时和已授权服务。 [协作回归运行步骤](docs/adr/0007-todo-collaboration.md#verification)
