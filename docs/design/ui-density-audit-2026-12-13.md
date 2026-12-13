# 界面信息密度审核

2026 年 12 月 13 日。依据：用户提供的「需要我 → 待验收」截图（2000×1193），对照 `TodoList.tsx`、`TodoDetail.tsx`、`TodoApprovals.tsx`、`WorkActivity.tsx` 和 `todoPresentation.ts`。

## 核心结论

1. **界面乱的主因是重复，不是元素多。** 在用户截图的场景下，同一个 Todo 标题在一屏里出现 6 次，「需要我」「待验收」也各自重复。本轮改动后，标题只剩 3 处：列表行、详情标题，以及子 Todo 自己的请求（它不属于重复）。
2. **根因在状态模型。** 一条 Todo 有 4 层相互重叠的状态：`Todo.status`、`TodoNextStep.kind`、`PendingAction`、`needsMeReason` 文本，另外还有会话状态、回合结果和未读结果。每个界面各自挑几层渲染，结果几层同时出现，例如详情头部同时显示「需要我」和「待验收」。
3. **根因在数据来源。** Agent 提交的验收请求和会话默认沿用 Todo 标题，界面又在请求标题、提交来源和列表提示里各展示一遍。
4. **默认值也占了位置。** 「手动」来源、「中优先级」以及计数为 0 的「新结果 0」都属于没有信息量的默认状态。

## 问题位置与处理

| # | 界面位置 | 改动前 | 改动后 | 代码 |
| --- | --- | --- | --- | --- |
| 1 | 中间列表 · 行第 2 行 | 再显示一遍与标题相同的交付请求标题 | 与标题相同时整行省略，请求时间移到元信息行 | `TodoList.tsx` 中的 `hint` 和 `quietStep` |
| 2 | 中间列表 · 行元信息 | 「手动」和「需要我」 | 只给外部来源显示 chip；阶段与当前视图相同时不显示 | `TodoList.tsx` 中的 `todo.source ?` 和 `showStage` |
| 3 | 中间列表 · 行末行 | 「2/2 项分工已采纳」 | 只在仍有分工未采纳（会阻塞验收）时显示；等待决定时不再附最近汇报 | `todoPresentation.ts` 中的 `reviewTeamCounts`，`TodoList.tsx` 中的 `progress` |
| 4 | 右侧详情 · 头部 chip | 「需要我」「待验收」「中优先级」 | 只显示「待验收」；中优先级不显示 | `TodoDetail.tsx` 中的 `stepChipShown` 和 `todo.priority !== "medium"` |
| 5 | 右侧详情 · 头部第 3 行 | 「2/2 项分工已采纳 / 查看分工」单独占一行 | 并入元信息行，点击打开「协作关系」 | `TodoDetail.tsx` 中的 `.todo-detail-team` |
| 6 | 右侧详情 · 验收卡片标题 | 「待验收」加上 Todo 标题 | 只显示「待验收」 | `TodoApprovals.tsx` 中的卡片 `summary` |
| 7 | 右侧详情 · 验收卡片来源 | 「执行 Agent 提交 · Todo 标题」 | 「执行 Agent 提交」，「查看提交会话」不变 | `TodoApprovals.tsx` 中的 `sourceLink` |
| 8 | 右侧详情 · 底部提示 | 「请先处理待审批或待验收的请求。」，与上方卡片重复 | 视觉隐藏，读屏仍可读到 | `TodoDetail.tsx` 中的 `#todo-close-hint.sr-only` |
| 9 | 顶栏活动 | 「新结果 0」 | 计数为 0 的类别只显示图标和 0 | `work-activity.css` |

判断「是否与 Todo 标题重复」统一由 [todoTitle.ts](../../app/src/lib/todoTitle.ts) 完成：忽略空格和常见标点，前缀或带后缀的副本都算重复；少于 8 个字符的片段不算，避免误伤。

## 改动前后截图

截图用 [capture-todo-density.cjs](../../scripts/capture-todo-density.cjs) 生成。脚本复用 Todo 详情的 E2E fixture，按用户截图的场景改造：团队交付已采纳 2/2，请求和会话都沿用 Todo 标题，中优先级，手动来源。改动前的截图是在暂存 app/src 的工作区改动后用同一脚本生成的。

| 区域 | 改动前 | 改动后 |
| --- | --- | --- |
| 列表行 | ![before row](assets/density/before-row.png) | ![after row](assets/density/after-row.png) |
| 详情头部 | ![before header](assets/density/before-header.png) | ![after header](assets/density/after-header.png) |
| 验收卡片 | ![before card](assets/density/before-card.png) | ![after card](assets/density/after-card.png) |
| 顶栏 | ![before topbar](assets/density/before-topbar.png) | ![after topbar](assets/density/after-topbar.png) |

整窗：[改动前](assets/density/before-window.png) · [改动后](assets/density/after-window.png)

### 渲染文本对比

同一脚本输出的 DOM 文本，完整内容见 [before.json](assets/density/before.json) 和 [after.json](assets/density/after.json)。

| 区域 | 改动前 | 改动后 |
| --- | --- | --- |
| 列表行 | 标题 / **标题** / 12月4日 / **手动** / **需要我** / Actual executor / **2/2 项分工已采纳** | 标题 / Actual executor / 12月4日 |
| 详情头部 | 标题 / 编辑 / **需要我** / 待验收 / Actual executor / Engineering / **中优先级** / 2/2 项分工已采纳 / **查看分工** | 标题 / 编辑 / 待验收 / Actual executor / Engineering / 2/2 项分工已采纳 |
| 验收卡片标题 | 待验收 / **标题** | 待验收 |
| 验收卡片来源 | 执行 Agent 提交 · **标题** | 执行 Agent 提交 |
| 顶栏 | **新结果** 0 · 执行中 1 · 定时跟进 1 | 0 · 执行中 1 · 定时跟进 1 |
| 页面中标题出现次数 | 6 | 3 |

## 测试断言与运行结果

| 断言 | 位置 | 结果 |
| --- | --- | --- |
| 上表 9 项改动后的状态（标题只出现 1 次，没有手动和需要我 chip，没有中优先级，卡片标题只有「待验收」，顶栏空闲类别只显示计数，页面标题出现 3 次） | [capture-todo-density.cjs](../../scripts/capture-todo-density.cjs) 的 `label === "after"` 分支 | `PASS: density audit assertions` |
| 标题重复判断：完全相同、去标点、截断前缀、带后缀算重复；不同标题、短片段、空值不算 | [todoTitle.test.mjs](../../app/tests/todoTitle.test.mjs) | 2/2 通过 |
| 详情头部有步骤 chip 时不渲染「需要我」阶段 chip | [todoDetail.electron.cjs](../../app/tests/todoDetail.electron.cjs) 中的 `.todo-detail-stage` 为 `null` | PASS |
| 列表行不再出现手动来源 chip；未读点与需要我点对齐 | [todoAgenda.electron.cjs](../../app/tests/todoAgenda.electron.cjs) 中的 `assertStatusAlignment` | PASS |
| 分工计数在详情中仍可见（0/1 到 1/1） | `todoDetail.electron.cjs` 中的 `.todo-reported-progress-summary` | PASS |

其他回归检查：`tsc --noEmit`、`vite build`、Node 单测（共 218 个）通过；Electron E2E 中 todoDetail、todoAgenda、spaceFlows、questions、inbox、personalProjects、conversationNavigation、standaloneConversation 通过。`spaces` 套件在改动前后都卡在同一处（`Missing .space-todo-links button Release child`），属于已有问题，已另建 Todo。

复现命令：

```bash
env \
  -u ELECTRON_RUN_AS_NODE \
  app/node_modules/.bin/electron \
  scripts/capture-todo-density.cjs \
  after
node \
  --experimental-strip-types \
  --test \
  app/tests/todoTitle.test.mjs
env \
  -u ELECTRON_RUN_AS_NODE \
  app/node_modules/.bin/electron \
  app/tests/todoDetail.electron.cjs
env \
  -u ELECTRON_RUN_AS_NODE \
  app/node_modules/.bin/electron \
  app/tests/todoAgenda.electron.cjs
```

## 后续建议（未在本轮实现）

按收益排序。以下几项会改动导航或数据模型，需要先确认。

1. **统一状态出口。** 在 `lib/` 增加 `todoHeadline(todo, ctx)`，返回唯一的主状态、可选提示和负责人，供列表、看板、详情、交接摘要和飞书回执共用，每个界面最多显示一个状态 chip。长期可以由 `agenta-core` 计算后随 bootstrap 下发。
2. **后端规范化标题。** `request_approval(todoComplete)` 的 `title` 改为可选，与 Todo 标题相同时存为空。会话标题默认用「执行者 · 第 N 轮」，不再复制 Todo 标题。
3. **收敛标签页。** 7 个标签页中只常驻对话、概览、变更；协作关系、计划、定时跟进、记忆在有内容时才出现，或收进「更多」。E2E 大量按标签名点击，改动前要同步更新测试。
4. **精简概览底部。** 「复制交接摘要」「发布副本」收进 ⋯ 菜单。
5. **顶栏与侧栏去重。** 「新结果」已经由侧栏的圆点和计数表达，顶栏只保留执行中和定时跟进。
6. **拆分大组件。** `TodoDetail.tsx` 约 2400 行，`TodoConversation.tsx` 约 3000 行，`styles.css` 约 5900 行。拆出头部、概览和底部组件，并约定头部只放 1 行元信息加标签页。
