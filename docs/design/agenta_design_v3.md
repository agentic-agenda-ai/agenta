# Agenta 设计 v3

> 替代 [v2](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/agenta_design_v2.md)。竞品调研仍见 [v1](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/agenta_research_and_architecture.md)。

## 0. 决策汇总

| 主题 | 决策 |
|---|---|
| 形态 | Mac 桌面 App，先在本机跑；从第一天就把"控制中心"（管 Todo 和编排）和"执行节点"（真正跑 Agent 的机器）分开，以后可以扩展到 Mac mini 和 GPU devbox |
| 技术栈 | **Electron + React（界面）+ Rust 守护进程 `agentad`（核心）**。这是这类 App 的主流做法，依据见 §4 |
| 运行时 | Codex（走 app-server 协议）、DeepSeek Harness 和 Antigravity（都走 ACP 协议）；暂不接 Claude |
| 触发 | 第一版只响应本人 |
| 日历 | 不联动 |
| 配置 | **全部可配置**；首次启动只需选运行时、模型、思考强度，就能开始对话和建 Todo；高级功能按需再配 |
| 概念 | 去掉 v2 里的"领域"；**Agent 和小组是多对多关系** |
| 导航 | **以 Todo 的生命周期为主**。收件箱分拣输入，Todo 追踪执行和验收，设置管理小组、工作区和路由。 |

---

## 1. 概念模型

### 1.1 先有 Agent，再组成小组

你的想法是对的，而且比 v2 更清晰。v2 里的"领域"其实就是小组，没必要单独作为一个概念。

| 概念 | 是什么 | 关键属性 |
|---|---|---|
| **Agent** | 一个"员工"，独立存在，**在哪个小组里身份都一样** | 运行时、模型、思考强度、人设提示词、**个人 skill**、权限（能否写、能否联网、可用机器） |
| **Bot**（可选） | Agent 在飞书上的"工牌"。一个 Agent 最多绑一个 Bot | 飞书应用凭证；接到消息后**交给谁**：Agent 自己 / 某个小组 / 路由 |
| **小组（Workgroup）** | 一组 Agent 加一套协作规则 | 组长（必须有一个）、成员、**小组授予的 skill**、可访问的仓库、并发和预算、工作规则 |
| **成员关系（Membership）** | Agent 和小组之间的多对多关联 | 角色（组长 / 成员）、在这个小组里的职责说明、可选的额外 skill |
| **路由** | 一个**角色**，交给某个 Agent 担任，再加上一组规则 | 路由 Agent（默认是"助手"）、规则列表（来源/仓库/关键词 → 小组） |
| **Todo** | 要做成什么事，怎样才算完成 | 状态、完成标准、负责小组、执行 Agent，可关联一个或多个工作区 |
| **工作区（Workspace）** | Todo 在哪里做，可以是 Git 仓库或普通目录 | 路径、可选的默认小组 |
| **会话（Session）** | 某个 Agent 的一次对话和执行记录 | 可以关联一个 Todo，也可以先独立对话，再升级成 Todo |

### 1.2 三条合并规则

同一个 Agent 在不同小组里，怎么决定它能用什么、能碰什么？

1. **skill 取并集**：实际可用的 skill = 个人 skill ∪ 小组授予的 skill ∪ 成员关系里额外给的 skill。
   - 例：底层编码 Agent 在推理优化组干活时，能看到 `inference-perf-optimization`；在 MaaS 工程组干活时，换成 `maas-engineering`。
   - 两边的 skill 互相不可见。
2. **权限取交集**：可访问的仓库 = 小组允许的仓库 ∩ Agent 自身的权限。所以小组只能收紧权限，不能放大权限。
3. **Bot 接单去向由 Bot 配置决定**：当 Agent 同时在多个小组里时，Bot 收到的消息不会去猜该给哪个组，而是按 Bot 的"接单去向"设置走：Agent 自己干、交给指定小组，或者交给路由。

```mermaid
erDiagram
  AGENT ||--o| BOT : "optionally exposed as"
  AGENT ||--o{ MEMBERSHIP : "joins"
  GROUP ||--o{ MEMBERSHIP : "has"
  AGENT }o--o{ SKILL : "personal skills"
  GROUP }o--o{ SKILL : "granted skills"
  GROUP }o--o{ WORKSPACE : "allowed repos"
  ROUTER_ROLE }o--|| AGENT : "played by"
  GROUP |o--o{ TODO : "负责"
  GROUP |o--o{ WORKSPACE : "默认接单"
  TODO }o--o{ WORKSPACE : "works in"
  TODO |o--o{ SESSION : "记录执行"
  MEMBERSHIP |o--o{ SESSION : "以此身份执行"

  MEMBERSHIP {
    string role "lead | member"
    string duty
    string[] extra_skills
  }
  BOT {
    string lark_profile
    string route_to "self | group | router"
  }
```

> 会话记录的是 `MEMBERSHIP`（以哪个小组的身份执行），而不只是 `AGENT`。这样同一个 Agent 在两个组里各自的会话、skill 和权限都能区分清楚。

### 1.3 层级（沿用 v2 结论）

- 层级是"分拣 → 小组"两层。分拣以规则为主，AI 推荐，你确认。
- 组长可以自己做完，也可以派给成员。只有当运行时、权限、机器、上下文或并行需求不同时，才拆出成员。
- 进度看门狗由引擎代码负责，不设"监工 Agent"。
- 单人 Agent 等同于"只有组长的小组"，在界面上直接把 Todo 交给某个 Agent 就行，系统内部会自动当作单人小组处理。

### 1.4 收件箱 vs 直接成为 Todo

**判断标准只有一条：这件事是不是你自己已经决定了。**

| 输入 | 去向 | 理由 |
|---|---|---|
| 别人 @我、别人在群里 @我的 Bot（以后开放）、GitHub 新 issue 或 review 请求、邮件 | **收件箱** | 你还没决定要不要做，需要人工分拣 |
| `/do X`（默认别名「帮我做」） | **建 Todo 并启动** | 已经决定现在做 |
| `/todo X`（默认别名「记一下」） | **建 Todo，等待手动开工** | 已经决定要做，先记录 |
| `/inbox X` | **存入收件箱，等待分拣** | 先保留信息，之后再决定怎么处理 |
| 我说的话分不清是"做"还是"记" | 默认按"记一下"处理，在回复里附一个"现在就做"按钮 | 宁可少做，也不误执行 |

- **收件箱里每条消息的处理动作**：
  - 查看消息后标为已读，仍可留待分拣。
  - 转成 Todo：同时设好优先级、四象限位置、交给谁。
  - 回复：由 Agent 起草，你确认后发出。
  - 稍后提醒。
  - 手动归档，可在归档里找回并移回收件箱。
  - 并入已有的 Todo。
- **路由在收件箱里只提建议**：给每条消息预先填好"建议转成 Todo / 建议的优先级 / 建议交给谁 / 回复草稿"，你点一下就能处理完。
- **以后可以加自动规则**，例如"某个群的消息一律标为已读"、"CI 失败自动转成 Todo 交给 On-call 组"。
- **提供一个开关："我自己的录入也先进收件箱"**，默认关闭，给习惯严格走 GTD 流程的人用。
- **Todo 存在不等于要执行**：Todo 可以是"未安排"状态，执行者也可以是"我"。只有交给 Agent 或小组之后，才会真正开始执行。

```mermaid
flowchart LR
  O["别人的输入：@我 / issue / review / 邮件"] --> IB["收件箱"]
  IB -->|"已读"| X["归档"]
  IB -->|"转成 Todo（设优先级 / 象限 / 交给谁）"| T["Todo"]
  IB -->|"回复（Agent 起草）"| X
  M1["我：帮我做 X"] --> T2["Todo（已决定）"] --> R["路由 → 小组"]
  M2["我：记一下 X"] --> T3["Todo（未安排）"]
  T -->|"交给 Agent / 小组"| R
```

### 1.5 GitHub：在仓库上配置，在 Todo 上关联

- **仓库层面配置"收什么"**：Workspace 关联 GitHub 后，可以从 git remote 自动识别出对应的远端仓库。然后在这个仓库上配置接收规则：
  - 指派给我的 issue → 收件箱（默认开启）。
  - 带 `agenta` 标签的 issue → 直接成为 Todo 并交给路由。这就是"在代码仓里循环干活"的开关。
  - 请我 review 的 PR → 收件箱。
- **Todo 层面关联"是哪一个"**：一个 issue 对应一个 Todo，通过 `SourceRef` 关联。Agent 干完活提的 PR 也挂在这个 Todo 下，PR 描述里写 `Fixes #N`。
- **状态自动回流**：
  - PR 的 CI 失败、出现 review 评论 → 对应的 Todo 回到"需要我"，或者按规则自动派回给原小组去修。
  - PR 合并 → issue 自动关闭 → Todo 自动变为完成。
- **反方向也可以**：在 Agenta 里建的 Todo，可以一键"发布为 issue"。
- **怎么接入**：直接复用本机 `gh` CLI 的登录状态，每 1–2 分钟轮询一次；以后再改成 webhook。
- **这个模式适用于所有来源**：在"账号 / 仓库 / 邮箱 / 群"这一层配置接收规则，消息进收件箱或直接成为 Todo；具体的条目在 Todo 上关联；之后来源那边的状态变化，再自动同步回 Todo。

```mermaid
sequenceDiagram
  participant GH as GitHub 仓库
  participant AG as Agenta
  participant G as 小组
  participant Me as 我
  GH->>AG: 新 issue #123（带 agenta 标签）
  AG->>AG: 按仓库规则直接生成 Todo，并关联 #123
  AG->>G: 交给路由 → MaaS 工程组
  G->>GH: 推分支、提 PR（Fixes #123）
  GH-->>AG: CI 结果 / review 评论
  AG->>Me: 需要我：审 PR
  Me->>GH: 合并
  GH-->>AG: PR 合并，#123 关闭
  AG->>AG: Todo 变为完成
```

### 1.6 代码改完之后怎么收尾

Agent 在 worktree（独立的分支和目录）里改代码，改完之后，改动只存在于那条分支上，需要合回去。系统按仓库自动选择默认动作，不需要用户事先配置：

- **有 GitHub 远端的仓库**：默认推送分支、提 PR。也可在 App 的变更页审阅 diff，选择「仅本地合并到」基线分支。
- **纯本地仓库**：App 里显示 diff，加一个"合并到当前分支"按钮。

---

## 2. 渐进式配置：先用起来，再慢慢配

![首次启动与 Agent 库](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/mockups/onboarding.png)

| 层级 | 用户做什么 | 系统自动做什么 |
|---|---|---|
| **L0 首次启动（30 秒）** | 选运行时（自动检测本机已装、已登录的）、模型、思考强度；工作目录可选 | 创建 Agent「助手」、小组「默认组」（助手任组长）、路由由助手担任 → **直接进入主界面，可以对话，也可以按 ⌥Space 录入 Todo** |
| **L1 加工作区** | 新建 Todo 时选择或添加仓库、普通目录。可在「设置 → 工作区」给它选默认小组。 | 记住路径。Git 仓库中的 Todo 在独立 worktree 中执行。 |
| **L2 加 Agent** | 在 Agent 库里新建，比如"快手：DSH flash" | 录入 Todo 时，"交给谁"里多一个选项 |
| **L3 建小组** | 新建小组，从 Agent 库里拉人，设置组长和小组 skill；**也可以从模板一键创建**（推理优化组、工程组、On-call 组），模板会根据本机可用的运行时自动填好模型 | 路由的 AI 推荐会开始考虑这个小组 |
| **L4 来源与 Bot** | 给某个 Agent 绑飞书 Bot；打开"@我进收件箱"；接入 GitHub | Bot 长连接、定时拉取 |
| **L5 精细控制** | skill 白名单、路由规则、预算、多台机器 | — |

原则：

- **每一层都不是下一层的前置条件**。只配了 L0，也是一个完整可用的产品：一个能干活的 Agent 加上 Todo 管理。
- **高级配置按需提示**，不在首次启动时一次铺开。比如第一次同时跑 3 个以上 Todo 时，再提示"要不要建个小组"。
- **改默认值不影响已经在跑的会话**。

---

## 3. Todo 工作流与界面

### 3.1 一条 Todo 从录入到完成

| 阶段 | 用户怎么做 |
|---|---|
| **录入** | 在收件箱决定是否把外部输入转为 Todo，也可以直接新建 Todo。 |
| **安排** | 写清完成标准，按需设置时间、工作区和负责小组。已有明确安排时，Todo 进入待开始。 |
| **执行** | Agent 开始执行时，未安排或待开始的 Todo 转为进行中。从详情查看计划、Agent 对话和变更。一个 Todo 可以有多次会话。Git 仓库中的并行 Todo 各用自己的 worktree。 |
| **需要我** | 在「需要我」找到等审批、补充信息、解除阻塞或验收的 Todo。可以在执行过程中多次回来处理。 |
| **完成** | 验收后标记完成，在原 Todo 查看产出和会话记录。 |

主窗口分三栏。左栏是工作区、小组和全局入口，中栏是当前范围内的 Todo，右栏是所选 Todo 的会话。

- 左栏显示「收件箱」「需要我」「全部 Todo」，以及已添加的工作区和小组。右键点击条目或使用悬停时的「⋯」，可在各自分区置顶或取消置顶。设置在左下角，连接断开或有远程执行节点时，在栏底右侧显示状态。
- 左栏「对话」打开最近对话，右侧的方框铅笔图标新开对话。全局新建预选临时工作区，在项目范围内新建则预选当前项目。用户发送首条消息时才创建会话和启动 Agent。
- 悬停时露出的纯图标按钮统一显示界面内文字提示。鼠标停在图标上或键盘聚焦时可看到操作名称。提示靠近按钮，并在窗口边缘调整位置。
- 主窗口标题栏提供快速录入。Todo 列表标题旁可新建 Todo，继承当前工作区或小组。新建按钮和视图切换共用右侧一列，标题和搜索框共用左侧一列。
- 对话、收件箱和需要我共用列表页头。标题和搜索栏从同一左边距起排，筛选放在搜索栏之后。点击对话列表的搜索栏或按 `⌘K` 可查找对话和消息。
- 对话与 Todo 列表页头的新建按钮共用图标和样式。新对话在详情栏起草，工作区和 Agent 使用与 Todo 创建表单一致的字段标签和下拉控件。新建 Todo 使用弹窗。
- 左栏的「临时工作区」和已登记的工作区可在中栏切换「Todo」和「对话」。临时工作区显示未关联项目的 Todo 和会话。选中对话后在同一个右栏继续聊。
- 收件箱每条消息占一行，左边固定显示来源标签（如「飞书」「GitHub」）和发送人，中间显示主题和摘要，右边两列对齐处理结果和时间。未读消息用圆点和加粗主题标识。鼠标悬停或键盘聚焦时，同一区域显示带文字提示的快捷操作图标，主题和摘要保持原位。点开消息后可查看完整正文、来源详情和分拣建议，右上角保留可用操作。返回时保留筛选和列表位置。
- 收件箱标题、首个筛选标签和列表来源列共用左边距。
- 收件箱默认按时间显示所有未归档消息，已回复和已转 Todo 的消息继续保留在列表里，并显示处理结果。顶部可切换「待处理」「已处理」「归档」，并搜索当前视图的主题、正文、发送人和来源。左侧计数表示待处理消息。归档保留已记录的处理结果，转 Todo 后可以从消息详情进入关联的任务。
- 点工作区或小组就进入对应的 Todo 列表，列表顶部可以直接新建。搜索和视图切换下方常驻阶段、工作区、小组、标签和今天到期筛选。当前工作区或小组已在侧栏选定时，省略对应筛选控件。列表、四象限和看板共用筛选结果，悬停或用键盘聚焦视图按钮时显示视图名称和分组方式。「全部 Todo」包含已完成的 Todo，归档后从该视图移出。
- 新建 Todo 或快速录入时，从首行提取标题，完整输入存为描述。列表和详情页头最多显示两行标题。详情页头将状态和任务属性放在同一行，编辑入口靠右。描述与完成标准一起放在可滚动的「概览」中。旧任务的长标题可以在概览中展开，已包含在描述中的全文直接从描述阅读。
- 打开设置时，原左栏切换为设置分类，右侧显示对应内容。点左栏顶部的「返回」回到刚才的页面。小组配置负责成员与可访问的工作区。
- 设置各页的内容在左栏右侧水平居中，统一标题、内容宽度和控件样式。Agent 库、小组、工作区、路由规则和来源在标题下简述用途。Agent 库、小组和工作区在设置导航旁并排显示列表和详情，长列表和详情内容可以独立滚动。Agent 列表显示名称与模型，详情显示定位、人设、权限、技能、飞书绑定和所在小组。小组列表显示名称与成员数，详情显示成员、授予的技能、允许的工作区和组规。工作区列表显示名称和类型，详情显示目录路径、Git 信息和新建 Todo 的默认小组。路由规则和来源按行显示，点开查看匹配条件或连接细节。
- 「设置 → 通用」显示界面语言、默认值和运行时状态。默认 Agent、默认小组和默认工作区各自在名称下方说明何时生效。每个运行时先显示版本、模型数和可用状态，诊断说明与路径逐项展开。本地数据按需展开。「设置 → 外观」可用缩略图选择主题，并实时预览字体和字号。界面语言支持简体中文、English 和跟随系统。界面偏好保存在当前设备，主窗口和快速录入共用。
- 右栏的独立对话与 Todo 对话共用消息、输入、审批和运行状态。打开 Todo 时优先定位待审批或正在执行的会话。在「对话」页，任务标签左对齐，会话切换、新会话和会话工具靠右，空间不足时会话按钮换行。从会话列表可以继续任一未归档的会话。从「新会话」选择 Agent 预设会打开草稿，输入指令或点「按 Todo 开工」即可创建这段会话。Todo 默认 Agent 在任务属性中设置。
- 对话输入区显示运行时、模型、提供方和运行时报告的思考强度。明确选择 Agent 时使用其预设，之后的模型和强度调整保存在当前会话。也可将选择显式设为该 Agent 在此工作区的新会话默认值。支持选择、拖放文件和粘贴图片，发送后在消息中保留附件名。支持原生图片的运行时接收图片内容，其他附件按运行时能力附带内容或本地文件路径。
- 独立对话和 Todo 共用输入区。草稿、待发附件和引用按会话在本机保存。点「＋」可以选择文件，也可以用 `@` 引用对话或工作区、用 `#` 引用 GitHub PR。已发送的附件可在消息中打开或下载。
- 输入区的「⋯」和 `/` 打开同一份对话操作菜单。`$` 查找当前 Agent 可用的技能。模型、模式、思考强度和审批选项按运行时实际能力显示。会话信息显示运行时报告的上下文用量和额度。快速录入使用 Todo 指令配置。
- 输入区浮层贴着触发按钮弹出，键入指令时贴着输入框。模型面板预览思考强度时保持尺寸，长列表在浮层内滚动。
- ACP 在开聊前查询所选 Agent 和工作区可用的选项。首条消息使用用户选中的模型和选项，已有会话中的调整经运行时确认后保存。
- Codex 的默认和计划模式、模型与思考强度按会话保存，并用于下一轮。模型目录支持时可以打开快速模式。`/review` 在会话自己的 Git 根目录提供审查未提交改动和比较基准分支两种操作。`/compact` 作用于已有对话。
- 对话输入框为空时，按 ↑ 和 ↓ 浏览发过的提示。运行中可以编辑下一轮的消息队列，停止或重启后手动恢复。Codex 支持用 ⌘↵ 追加到当前回合。Agent 发来结构化问题时，在会话中回答。
- 通过 ⌘K 按消息正文找历史对话。可以复制、引用或从消息继续分叉。编辑旧提示时可保留当前文件，满足条件的独立 Git 工作树也能从该轮开始前的快照恢复。变更可按回合、分支或提交查看，选中代码行可把反馈带回输入区。
- 独立对话和 Todo 对话的「会话工具」浮层集中显示最近四项产物、文件、执行记录和可用的变更及管理操作。点外部或按 Esc 收起。通过「文件」可浏览当前会话目录、打开文件或在 Finder 中查看。文件链接的打开范围限于当前会话目录。
- 产物按更新时间显示文件变更记录和 Agent 回复指向的报告，以及当前 Antigravity 会话中标为对用户可见的 Markdown 产物。「查看全部产物」在浮层内展开列表。点击报告收起浮层，在原有详情栏打开阅读标签。可通过「对话消息」回到原来的对话和草稿，也可在详情栏切换或关闭已打开的报告。重复路径只显示一项，Markdown 和纯文本可在应用内预览。
- 从临时会话的「会话工具」选择「转为项目」，登记当前目录为工作区。原有文件、路径和会话记录保留，登记为项目后可以从项目范围继续对话。「从对话创建 Todo」可独立使用，把当前会话挂到新建 Todo 下。

- 成员、Todo 的关联工作区和 Bot 单独停用的指令使用可移除的标签，选中后并排显示，添加时可搜索。个人技能、小组授予的技能和小组允许的工作区使用「可选／已选」双列，点击一项即可添加或移除。搜索只筛选可选项。小组允许的工作区留空时表示允许所有工作区。
- 设置弹窗按表单内容使用紧凑或双列宽度。技能隔离关闭时显示紧凑的设置窗口。应用内弹窗可拖动右下角调整宽高，双击恢复默认大小。双列表单随弹窗宽度切换为上下排列。
- 创建 Agent 后可以加入已有小组、新建小组或稍后设置。之后也可以从 Agent 详情的「所在小组」继续添加。加入已有小组时作为成员，新建小组时默认预选当前 Agent 为组长。

### 3.2 从小组或工作区新建

| 入口 | 新建表单自动带入 |
|---|---|
| **左栏小组** | 当前小组。需要在某个目录执行时，可在筛选器或表单中选工作区。 |
| **左栏工作区** | 当前工作区及其默认小组。列表中的小组筛选用于找任务，建单时仍带入工作区默认小组，可在表单中改选。 |
| **左栏临时工作区** | 预选临时工作区。可以保留默认小组，也可以在表单中改选。 |
| **全部 Todo 中同时筛选小组和工作区** | 当前小组和工作区。用户在表单里的选择优先。 |

工作区是执行目录。一个工作区可供多个小组使用，一个小组也可以在多个工作区接单。工作区的默认小组是新建任务时的预填项，小组的工作区授权决定能否开工。建单时优先使用明确选择与入口范围，再考虑有权限的工作区默认小组。快速录入采用分拣建议时，优先匹配用户配置的具体规则，之后依次考虑工作区默认小组、内置关键词建议、通配规则和全局默认小组。各步都检查工作区授权，手动选择的小组优先。「创建 Todo」保存任务，「创建并开始」同时启动执行。启动时使用 Todo 已保存的工作区和小组，执行者优先采用明确指定的 Agent，否则采用组长。未指定工作区时沿用有权限的默认工作目录或临时目录。

桌面新建 Todo 和快速录入会保存表单选中的小组和工作区。全局录入在没有入口工作区或手动选择时，会预选可用的默认项目，否则使用临时工作区。`/todo` 同样保存选中的归属，等用户手动开始。

选择临时工作区后，开工时为每段会话在 Agenta 本地目录下创建独立的临时目录。即使配置了默认项目，临时会话也使用自己的目录。继续现有会话会沿用原来的执行目录。可以在 Todo 的「编辑」中添加项目目录，后续新会话会使用新的归属。

「设置 → 路由规则 → Todo 指令」统一管理指令名、别名和动作。新建 Todo 和快速录入在输入 `/` 时展示可用指令，选中后可以继续编辑，提交时执行。Bot 默认使用全局指令，可在各自的飞书绑定设置中关闭指定指令。绑定账号私聊 Bot 时，显式指令优先于消息路由。关闭的指令和缺少正文的指令留在收件箱。

飞书的建 Todo 指令可在任务内容后另起一行写「工作区：名称」。自动分拣沿用快速录入的匹配顺序，并使用已确认的工作区检查权限。显式指定 Bot 自己或小组时，按绑定设置分派。工作区无法辨认时进入收件箱，启动失败的 Todo 进入「需要我」。选择「按意图分拣」时，其余消息进入收件箱。

### 3.3 历史设计稿

这些设计稿记录了初版布局，当前侧栏和新建行为按上文执行。

- 设计稿：
  - [主窗口](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/mockups/main.png)
  - [快速录入](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/mockups/capture.png)
  - [小组设置](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/mockups/groups.png)（这张图里的"适用领域"一栏作废）
  - [首次启动与 Agent 库](/Users/bytedance/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1792318d-d774-4c8a-b2e0-9cf664982cfa/mockups/onboarding.png)

### 3.4 后台运行

在「设置 → 定时任务」里给小组约定执行时间、工作区与任务内容。每次触发生成一条 Todo，执行结果保存在该 Todo 的会话中。已有 Todo 可以在详情的「定时跟进」里约定下次检查的时间和问题，届时优先继续原会话。截止提醒和选择了「稍后提醒」的消息到点进入收件箱。

Agent 在推进 Todo 时也能自己安排：通过本机的 MCP 工具约定下次检查的时间、把结论写进 Todo 记忆，或在需要外部写入时发起批准。这类跟进标注「Agent 安排」，和人工创建的共用同一张日程表；记忆分 Todo、小组、Agent 三层，跨会话保留，在详情里可查看和删除；待批准的动作由守护进程保管凭据，重启后仍然有效，批准结果回到原会话。组长还能把任务委派给组内成员：委派会建一条子 Todo 并立刻开会话，组长查看进展、补充说明并验收，验收结论写进父 Todo 的记忆。PR 会记在 Todo 上，CI 失败、review 要求修改或合并时回到原会话，不需要动作的变化只更新记录。批准后的外发消息（飞书回复、GitHub 评论）先写进持久化发件箱再发送，幂等键防重复，发送中崩溃只报「结果未知」不重试。桌面通知同样入队，安静时段里先攒着，窗口结束时合成一条摘要。

关掉主窗口后，本机守护进程继续处理。退出应用或机器休眠时，日程保存在本机，恢复后每条日程最多补一次。工作流共用现有小组权限与会话审批。触发、去重、休眠和运行上限见 [ADR 0006](../adr/0006-always-on-workflows.md)。

Todo 列表保留既有阶段，并显示实际在执行、等待定时跟进或需要处理的下一步。「需要我」按待审批、待验收和待处理分组。Agent 提交验收时，用户可在同一张卡片核对完成标准和交付说明，验收或带反馈退回。验收说明保留在已完成 Todo 的概览。当前评审和下一阶段的验收条件见 [Todo 生命周期评审](todo-lifecycle.md)。

---

## 4. 技术栈：参考主流做法

### 4.1 同类 App 都用什么写

下表里标"本机核实"的，是我检查了你本机安装包得到的结论；其余来自公开资料。

| App | 界面层 | 核心 / 后台 |
|---|---|---|
| T3 Code | **Electron + React**（本机核实） | Node/TS 服务端，由它去驱动 codex app-server |
| Claude Desktop | **Electron**（本机核实） | Claude Code（TS） |
| Antigravity | **Electron**（VS Code 分支，本机核实） | **Go** 写的 `language_server`（本机核实，二进制带 Go 运行时） |
| Codex | 桌面端与 ChatGPT 整合 | **Rust**（codex-rs、app-server） |
| Multica | **Electron + Next.js**（本机核实） | Go |
| Persona | **Electron**（桌面端，本机核实）、SwiftUI（iOS） | Go |
| DeepSeek Harness、Trae、Flux Island、WorkBuddy | **Electron**（本机核实） | 各自打包的运行时 |
| Goose | Electron | **Rust** |
| Vibe Kanban | Web（React） | **Rust** |
| Zed | Rust 原生（GPUI） | Rust（编辑器，属于特例） |

**结论**：这类 App 的主流做法是 **Electron + React 做界面，再加一个独立的核心进程**。核心进程用什么语言都有，Node、Go、Rust 都常见；**"Electron + Rust 核心"正是 Codex、Goose 的做法**。用原生 SwiftUI 写的 Agent 工作台很少见。

### 4.2 Agenta 的选型

| 层 | 选型 | 理由 |
|---|---|---|
| 界面 | **Electron + React + TypeScript** | Agent 工作台最费劲的几样东西：diff 审阅、终端、流式 Markdown、代码高亮，在 Web 生态里都有成熟组件；**T3 Code 是 MIT 协议，同样是 Electron + React，界面层代码可以直接借鉴**；编码 Agent 写 React 也最熟练；同一套界面以后还能由 `agentad` 直接提供给手机浏览器使用 |
| 核心 | **Rust**：tokio + axum + sqlx（SQLite） | 能直接复用 Codex app-server 的协议类型和官方 ACP Rust SDK（`agent-client-protocol`）；编译成单一二进制，方便部署到 Mac mini 和 Linux |
| 前后端协议 | **JSON-RPC 2.0 over WebSocket**；用 `ts-rs` 从 Rust 类型自动生成 TS 类型 | 和 codex app-server 是同一种风格，Codex 也是这样从 Rust 生成 TS 类型的；一份类型定义两端共用 |
| 打包 | Electron App 内置 `agentad` 二进制，并注册成登录项常驻 | 和 T3 Code、Antigravity 的做法一样 |

> 你之前说"想做 Mac App"：Electron 做出来的同样是正经的 Mac App（T3 Code、Claude 都是）。如果以后对原生质感有更高要求，再单独做 SwiftUI 版也来得及，因为核心都在 Rust 里，界面层只是一层壳。

### 4.3 飞书：除了"收消息"，其他全用 Rust

飞书真正麻烦的只有**长连接收事件**这一块：没有官方 Rust SDK。其余部分在 Rust 里都很简单。

| 能力 | 做法 |
|---|---|
| 发消息、回复、发卡片、更新卡片 | **Rust 直接调 OpenAPI**（reqwest + tenant_access_token），本质只是普通 HTTP |
| 搜"别人 @我" | Rust 直接调 messages search 接口；或者调 `lark-cli im +messages-search --is-at-me --as user` |
| **长连接收事件（@Bot、私聊、卡片点击）** | **每个 Bot 起一个 `lark-cli` 子进程**：`lark-cli --profile <bot> event consume im.message.receive_v1 --as bot`。它是官方 CLI、MIT 协议，输出 NDJSON，带就绪标记，专门为子进程场景设计（你本机已装 1.0.98，支持 `--profile`，所以多个 Bot 就是多个 profile） |

**关键设计**：把"来源适配器"抽象成**一个子进程，按行输出 NDJSON**。

- 这样飞书、GitHub 以及以后的其他来源，用哪种语言实现都可以。
- 以后想换成纯 Rust 的长连接实现，只需要替换这一个适配器。
- 运行时也是子进程，整体架构保持一致。

### 4.4 架构图

```mermaid
flowchart TB
  subgraph App["Agenta.app（Electron + React）"]
    UI["界面：三栏 + 检查器 / 快速录入 / 菜单栏"]
  end
  subgraph D["agentad（Rust）"]
    API["JSON-RPC over WebSocket"]
    Core["Todo Core / 事件表 / SQLite"]
    Orch["分拣 + 小组编排 + 看门狗 + 组长 MCP 工具"]
    Cfg["Agent / 小组 / 路由 / Skill 配置"]
    Src["来源管理（子进程 NDJSON）"]
    Node["节点：运行时管理 / worktree / skill 物化"]
  end
  subgraph Sub["子进程"]
    CX["codex app-server"]
    DSH["dsh（ACP）"]
    AG["antigravity acp"]
    LK["lark-cli event consume（每个 Bot 一个）"]
  end
  Lark["飞书 OpenAPI"]
  UI <--> API
  API --> Core --> Orch --> Node
  Orch --> Cfg
  Src --> Core
  Node --> CX
  Node --> DSH
  Node --> AG
  Src --> LK
  Core -->|"回写 / 卡片（reqwest）"| Lark
```

### 4.5 仓库结构

```
agenta/
  crates/
    agentad/            # 二进制入口
    agenta-core/        # Todo、状态机、事件、存储
    agenta-orch/        # 分拣、小组编排、看门狗、组长 MCP 工具
    agenta-node/        # 运行时管理、worktree、skill 物化
    agenta-runtime/     # codex（app-server）、acp（DSH / Antigravity）适配器
    agenta-source/      # 来源适配器宿主（NDJSON 子进程）、飞书 REST
    agenta-protocol/    # JSON-RPC 类型，用 ts-rs 导出到 app/src/protocol
    fake-agent/         # 假运行时：按剧本输出事件，供开发和测试使用
  app/                  # Electron + React + TS
    src/{sidebar,todo-list,todo-detail,inspector,capture,settings,onboarding}
  docs/{adr,design}/    # 设计稿 HTML 也放这里
  AGENTS.md
```

---

## 5. 里程碑

每个里程碑都有一个 `done_when`，也就是一个能现场演示的场景。

| 里程碑 | 内容 | done_when |
|---|---|---|
| **M0 技术验证** | ① Rust 分别驱动 codex app-server（复用其协议类型）、`dsh acp`、`antigravity acp`：启动、流式输出、审批、中断、恢复；② 每个 Agent 专属配置目录隔离 skill，并验证登录凭证能否共享；③ `lark-cli` 子进程收消息 + Rust 发卡片；④ Electron ↔ agentad 的 WebSocket 骨架 | 三个运行时的"能力矩阵"填完；3 篇 ADR；录好真实会话作为回放用例 |
| **M1 端到端骨架** | agentad 支持 Todo 增删改查、启动会话、事件流、SQLite；Electron 三栏雏形；**L0 首次启动**；和默认 Agent 对话 | 首次启动选好 Codex → 和助手对话 → 手动建 Todo → Codex 在 worktree 里改代码 → 界面实时看到 → 标记完成 |
| **M2 Todo 可日用** | 收件箱 / 需要我 / Todo 筛选；从小组或工作区新建；Workspace 与 worktree；**diff 审阅，合并或提 PR**；独立会话及升级成 Todo；⌥Space 快速录入；菜单栏计数；重启后能恢复 | 见下方切换标准 |
| **★ 切换到 Agenta 开发 Agenta** | **M2 完成后**。此前用 T3 Code 开发；此后 Agenta 的需求、bug 一律作为 Todo 录入 Agenta，由 Agenta 驱动 Codex、DSH、Antigravity 来完成，T3 Code 只作为后备 | 切换标准：① 能并行 3 个以上 Todo，互不干扰；② 能在 App 里审 diff 并合并；③ 重启 agentad 不丢状态、不重复执行；④ 连续一周日常使用，没有阻塞性问题 |
| **M3 Agent 与小组** | Agent 库、小组（多对多）、模板、组长 MCP 工具（delegate / check / steer / accept / ask_user / report）、看门狗、skill 物化、路由规则 | 用模板一键建"推理优化组"，完整跑完一个"调研 + 改代码 + 等我批准"的 Todo |
| **M4 飞书与 GitHub** | Agent 绑定 Bot、私聊 Bot 派活、我 @我自己、别人 @我进收件箱、卡片回写、在飞书卡片上批准；GitHub 指派的 Issue 和 review 请求 | 手机上在飞书里私聊 Bot 建 Todo，在卡片上批准，最后在原话题收到结论 |
| **M5 远程与多机** | agentad 部署到 Mac mini；MacBook 通过 Tailscale 连接；控制中心和节点拆分；GPU devbox 作为节点接入；手机浏览器访问同一套界面 | 合上 MacBook，在手机上看到 Mac mini 上的 Todo 继续推进；压测员在 GPU devbox 上跑 |
| **M6 周回顾** | 每周一自动回顾上一周，见 [ADR 0006](adr/0006-always-on-workflows.md) | 已交付 |
| **M7 体验与扩展** | 四象限 / 看板、Claude 运行时、更多来源、iOS App、多机 | 按需 |

### 推进方式（沿用 v2 的原则）

- **先打通最细的一条链路**：M1 的演示场景就是这条链路。
- **契约先行**：先定 Rust 的协议类型，自动生成 TS 类型。
- **用假运行时开发**：界面和编排逻辑大部分时间对着 `fake-agent` 开发，不烧 token。
- **用 Agent 写代码**：M2 之前用 T3 Code，M2 之后用 Agenta 自己。
- **每个重要决定写一篇 ADR**。

---

## 6. 主要风险

| 风险 | 对策 |
|---|---|
| ACP 运行时能力参差：恢复会话、审批请求、计划事件不一定都支持 | M0 产出能力矩阵；界面根据能力决定显示什么 |
| 每个 Agent 一个配置目录后，登录凭证需要重来 | M0 验证 token 或环境变量注入，或只软链凭证文件 |
| Codex 协议类型在仓库内部，没有发布成独立的 crate | 用 git 依赖锁定 tag；如果不行，就用 `codex app-server` 生成 JSON Schema，再自己生成类型 |
| `lark-cli` 子进程挂掉 | 来源管理负责监督重启；配合事件去重和"只处理最近 10 分钟内的消息"（参考 Persona） |
| 范围膨胀 | M2 之前严格只做"单机 + 单 Agent + Todo"这一条线 |

---

## 7. 已确认（2026-11-30）

1. **Bot 接单默认交给路由**。你自己触发的直接成为 Todo；别人的输入进收件箱。见 §1.4。
2. **worktree 收尾按仓库自动选**：有 GitHub 远端就提 PR，纯本地仓库就在 App 里一键合并。见 §1.6。
3. **模板不写死具体模型，只写"能力档位"**：
   - 档位有三个：强推理（组长、Reviewer）、快速便宜（快手、压测员）、联网/长上下文（研究员）。
   - 创建时从**用户本机实际可用的模型列表**里匹配，和 T3 Code 一样：Codex 通过 app-server 列出可用模型，ACP 运行时通过会话配置项列出可用模型。
   - 你本机的匹配结果是：强推理 → Codex astra；快速便宜 → DSH flash；联网/长上下文 → Antigravity Gemini Pro。
   - 用户改过的选择会被记住。
4. **GitHub**：在仓库上配置接收规则，在 Todo 上关联具体的 issue；PR 和 CI 状态自动回流。见 §1.5。
