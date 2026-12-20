## 变更概述

<!-- 简述本 PR 解决的问题或新增的能力，如有对应 Issue 请一并关联，如 Fixes #123 -->

## 变更范围

- [ ] Rust 后端（`crates/agentad` / `agenta-core` / `agenta-runtime` / `agenta-node` 等）
- [ ] 前端界面（`app/src`）
- [ ] Electron 主进程与 preload（`app/electron`）
- [ ] 线缆协议（`crates/agenta-protocol` → `app/src/protocol`）
- [ ] 脚本 / 文档 / CI

## 验证记录

<!-- 请按实际执行结果勾选，并注明改动涉及的额外验证（如 Electron 回归或真实运行时验证） -->

- [ ] `./scripts/check-protocol.sh`（若改动了协议，已执行 `./scripts/check-protocol.sh --sync`）
- [ ] `cargo test --workspace --locked`
- [ ] `npm --prefix app run build`
- [ ] `node --experimental-strip-types --test app/tests/*.test.mjs app/tests/*.test.cjs`
- [ ] 冒烟测试：`./scripts/smoke.sh`、`./scripts/source-smoke.sh`、`python3 scripts/always-on-smoke.py`
- [ ] 涉及 UI / Electron 主进程改动时已跑对应 `app/tests/*.electron.cjs` 用例

## 自检清单

- [ ] 确认未提交 `.data/`、`.probe/`、`target/`、`node_modules/`、`app/dist/`、日志或本地凭据/本机路径
- [ ] 若改动了产品行为，已对照 `docs/design/` 与 `AGENTS.md`

## 接口与交互回归（涉及跨端行为时）

- [ ] 文件资格、预算或运行状态由一个权威来源判定，客户端没有复制一套判定规则。
- [ ] 客户端按结构化结果或稳定错误码分支，切换显示语言不影响行为。
- [ ] 接口能直接表达用户的操作和结果，例如按轮次翻页、显示候选文件、打开指定目录。
- [ ] 已用同类输入、重名与边界反例复测，可证明修复覆盖一类问题。仅追加单个后缀、文案或路径特判的改动应退回补充。
