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
