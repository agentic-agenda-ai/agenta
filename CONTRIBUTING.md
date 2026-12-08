# Agenta 协作开发指南

欢迎一起开发 Agenta！开始改动前，建议一并阅读 [README.md](README.md) 与仓库工程约定 [AGENTS.md](AGENTS.md)。

## 1. 开发环境准备

- **系统**：macOS 13 或更新版本，已安装 Xcode 命令行工具（含 Git、C 编译器）
- **Rust**：1.89 或更新版本（通过 `rustup` 或 Homebrew 安装）
- **Node.js**：22.12 或更新版本（含 npm，前端单测依赖 `--experimental-strip-types`）
- **冒烟脚本工具**：`curl`、`jq`、`python3`

## 2. 首次上手（三步启动）

```bash
# 1. 编译守护进程与 MCP 桥接程序
cargo build --locked -p agentad -p agenta-mcp

# 2. 安装前端与 Electron 依赖
npm --prefix app ci

# 3. 启动 Vite 热更新 + Electron 桌面端（若从部分终端工具继承了 ELECTRON_RUN_AS_NODE 需先清除）
env -u ELECTRON_RUN_AS_NODE ./scripts/dev.sh
```

### 数据隔离、自用 App 与多实例并行

- `scripts/dev.sh` 默认使用独立端口 `AGENTA_PORT=4729`、仓库内数据目录 `.data/`、独立 Electron profile `.data/electron-profile/`，以及 `.probe/codex-home/`，不会影响日常安装版 `~/.agenta` 与 `4719` 端口，你可以一边开着 `/Applications/Agenta.app` 一边热更新开发。
- 若要把改动安装或更新到本机 `/Applications/Agenta.app` 日常使用，执行 `./scripts/install-local-app.sh`；若要打出 `release` 版可分发 `.dmg`，执行 `./scripts/package-mac.sh`。
- 若需要并行再起一套测试实例，可覆盖 `AGENTA_PORT` 与 `AGENTA_HOME`：
  ```bash
  AGENTA_PORT=4731 AGENTA_HOME="$PWD/.data-test" AGENTA_USER_DATA="$PWD/.data-test/profile" env -u ELECTRON_RUN_AS_NODE ./scripts/dev.sh
  ```
- 改 UI 或排查通用交互时，优先在「设置 / 首次引导」里使用内置 **Fake → Fake Smart** 运行时，无需配置真实模型账号也不会消耗额度。

## 3. 分支与 PR 协作流程

1. 保持本地 `main` 与远程同步，所有开发从 `main` 切出功能分支（如 `feat/xxx`、`fix/xxx`）。
2. 完成开发并跑通本地检查后提交清晰的 commit，推送到个人分支并向 `main` 发起 Pull Request，按 [PR 模板](.github/pull_request_template.md) 勾选验证项。
3. 等待 GitHub Actions CI（前端构建与单测、Rust 工作区测试、协议同步与冒烟脚本）通过，Review 后合并进 `main`。

## 4. 修改协议（Rust ↔ TypeScript）

`crates/agenta-protocol` 是前后端共享类型的唯一事实来源，禁止在前端手写第二份协议类型。修改协议后请按以下顺序同步：

1. 修改 `crates/agenta-protocol/src/` 下的定义（如 `lib.rs`、`projects.rs`、`spaces.rs`）。
2. 一键重新生成并同步到 `crates/agenta-protocol/bindings/` 和 `app/src/protocol/`：
   ```bash
   ./scripts/check-protocol.sh --sync
   ```
3. 若新增了顶层导出类型，在 [app/src/protocol/index.ts](app/src/protocol/index.ts) 补上对应导出，并在 [crates/agentad/src/rpc.rs](crates/agentad/src/rpc.rs) 更新 RPC 分发逻辑。
4. 运行检查确认完全对齐：
   ```bash
   ./scripts/check-protocol.sh
   cargo check --workspace
   npm --prefix app run build
   ```

## 5. 提交前验证清单

与 `.github/workflows/ci.yml` 保持一致，提交 PR 前建议在仓库根目录完整运行：

```bash
./scripts/check-protocol.sh
cargo test --workspace --locked
cargo build --locked -p agentad -p agenta-mcp
npm --prefix app run build
node --experimental-strip-types --test app/tests/*.test.mjs app/tests/*.test.cjs
./scripts/smoke.sh
./scripts/source-smoke.sh
python3 scripts/always-on-smoke.py
```

若修改涉及 Electron 主进程或核心页面交互，请额外运行对应的 Electron 回归用例（`env -u ELECTRON_RUN_AS_NODE node app/tests/<spec>.electron.cjs`，例如 `todoDetail.electron.cjs`、`conversation.electron.cjs`）。

## 6. 仓库卫生与安全约定

- **禁止提交本地状态与构建产物**：`.data/`、`.probe/`、`target/`、`node_modules/`、`app/dist/`、`*.log`、SQLite 数据库及 `auth.token` 均不得入库。
- **禁止硬编码个人路径或凭据**：代码中不要写入本机绝对路径（如 `/Users/...`）或 API Key / Bot Secret / 内部环境变量。
- 更多架构原则、UI 规范与运行时隔离规则见 [AGENTS.md](AGENTS.md)。
