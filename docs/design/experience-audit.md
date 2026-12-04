# Agenta 个人与协作空间体验验收

本轮从本地基线 `165245a` 开始。用隔离的桌面窗口与本机两套守护进程走过个人项目建单和跨成员派工，在 Agenta 的独立工作树开发、提交、合并并复验。下表每条对应一个可独立触发和观察的产品行为。

| 工作流 | 验收项 | 开发提交 |
| --- | ---: | --- |
| 个人项目与桌面导航 | 19 | `f3605bebf85f` |
| 待办列表、搜索与日程 | 15 | `a617596785dc` |
| 待办编辑、审批与验收 | 17 | `acec75fd1499` |
| 快速录入与发布副本 | 25 | `a8d08b7b6010` |
| 收件箱 | 14 | `6da8a8e59a49` |
| 协作桌面工作台 | 18 | `3256cd1e628a` |
| 协作待办、日程与本机执行 | 19 | `48f85f93e5e4` |
| 协作成员网页 | 17 | `ec2ad0b9f6d4` |
| 会话、草稿与证据审阅 | 18 | `c2df33652b15` |
| **合计** | **162** | |

两条端到端路径分别覆盖同目录个人项目的独立任务、快录与详情，以及协作成员加入、授权、派工、回传、验收和撤销权限。单组用例用各自的隔离库或可控 RPC 复现失败与竞态。

## 个人项目与桌面导航

验收用例见 [personalProjects.electron.cjs](../../app/tests/personalProjects.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| NAV-01 | 打开新建项目，留空执行目录 | 无法预知执行位置 | 表单提示开工时使用临时目录 | `PersonalProjectDialog.tsx` |
| NAV-02 | 新建时选目录和小组，再创建首条 Todo | 必须创建后再编辑绑定 | 首次保存即带绑定，首条 Todo 正确继承 | `PersonalProjectDialog.tsx` |
| NAV-03 | 切换同名且共享目录的两个项目 | 侧栏和标题难以区分 | 显示不同标识，Todo 按项目 ID 隔离 | `Sidebar.tsx`、`MainWindow.tsx`、`personalProjects.ts` |
| NAV-04 | 打开项目设置后取消 | 焦点丢失 | 回到项目设置按钮 | `MainWindow.tsx`、`PersonalProjectDialog.tsx` |
| NAV-05 | 改名期间由另一客户端更新默认小组 | 保存会重发旧绑定 | RPC 只提交改动字段，保留最新绑定 | `PersonalProjectDialog.tsx` |
| NAV-06 | 已选小组在编辑期间失去目录权限 | 提交后才得知失败 | 表单指出权限问题，清除失效绑定即可保存 | `PersonalProjectDialog.tsx` |
| NAV-07 | 清空未保存的名称，归档并恢复空项目 | 空名称阻止归档 | 归档只提交状态，恢复后可直接新建 Todo | `PersonalProjectDialog.tsx` |
| NAV-08 | 打开同时含已完成和已归档 Todo 的归档项目 | 默认选中已归档记录 | 优先选中仍未归档的记录 | `MainWindow.tsx` |
| NAV-09 | 项目创建成功后让刷新失败，再点刷新 | 新项目缺少可用的同步状态 | 保持项目选中，只重试读取，同步前禁止从该入口建 Todo | `MainWindow.tsx`、`PersonalProjectDialog.tsx` |
| NAV-10 | 快录通知先到，Todo 数据后到 | 可能落入默认范围 | 数据到达后打开实际所属项目并选中 Todo | `MainWindow.tsx` |
| NAV-11 | 从项目标题进入执行目录，再点返回 | 缺少直达入口 | 打开准确目录，返回后保留 Todo 选择及键盘焦点 | `MainWindow.tsx` |
| NAV-12 | 浏览同名目录 | 列表中的同名项难以辨认 | 每行显示完整路径 | `WorkspacesView.tsx` |
| NAV-13 | 尝试移除项目引用的目录，然后取消 | 确认框未说明项目影响 | 列出会失去目录的项目，取消发送零次写入 | `WorkspacesView.tsx` |
| NAV-14 | 移除列表中间的目录 | 详情跳回首行 | 选中紧邻的下一条 | `WorkspacesView.tsx` |
| NAV-15 | 快速连点添加执行目录 | 可重复打开目录选择器 | 只打开一次、只发送一次写入 | `WorkspacesView.tsx` |
| NAV-16 | 窄窗口新开空对话，点击返回列表 | 返回后键盘无可用焦点 | 聚焦对话搜索 | `MainWindow.tsx` |
| NAV-17 | 编辑项目时断线 | 表单字段被锁定 | 保留可编辑草稿并禁用保存 | `PersonalProjectDialog.tsx` |
| NAV-18 | 离线打开执行目录设置 | 写入按钮仍可操作 | 目录可浏览，添加和移除被禁用 | `WorkspacesView.tsx` |
| NAV-20 | 点击属于另一项目的前置 Todo | 跳到全局列表 | 进入目标项目并选中该 Todo | `MainWindow.tsx` |

## 待办列表、搜索与日程

验收用例见 [todoAgenda.electron.cjs](../../app/tests/todoAgenda.electron.cjs)、[todoAgenda.test.mjs](../../app/tests/todoAgenda.test.mjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| PLAN-01 | 搜索 `发布、sdk；移动端` | 中文分隔符把多个词连成一项，漏掉匹配 | 分词后可匹配全角 `ＳＤＫ` 和标签，PR 链接语法仍可搜索 | `todoAgenda.ts` |
| PLAN-02 | 搜索任务标题词和计划步骤词，如 `发布 签名回执` | 计划步骤标题未纳入搜索 | 两个词可分别匹配任务标题和计划步骤 | `todoAgenda.ts` |
| PLAN-03 | 中文输入组合期间按 Esc，结束组合后再按 Esc | Esc 事件未携带组合标志时可能误清搜索 | 组合期间保留搜索，组合结束后按 Esc 清空 | `SearchField.tsx` |
| PLAN-04 | 输入查询后按 ↓ | 焦点留在搜索框 | 焦点进入第一条 Todo 结果 | `SearchField.tsx`、`MainWindow.tsx` |
| PLAN-05 | 在看板卡片上按 ↑、↓、Home 或 End | 无法用这些键定位同列卡片 | 在当前列移动，Home 和 End 定位首尾 | `TodoList.tsx`、`TodoBoard.tsx` |
| PLAN-06 | 在看板按 ← 或 →，包括 500px 窄窗 | 卡片焦点无法跨列 | 焦点移到相邻可见列，较短列落在最后一张卡片，目标卡片滚入视野 | `TodoList.tsx`、`TodoBoard.tsx`、`agenda.css` |
| PLAN-07 | 聚焦布局切换器并按 End | 需要逐个 Tab 到目标按钮再确认 | 直接切换并聚焦看板，方向键也可切换布局 | `TodoLayoutSwitch.tsx` |
| PLAN-08 | 筛选某标签，再移除最后一个使用该标签的 Todo 上的标签 | 筛选仍在生效，标签控件可能消失 | 当前标签继续显示，可从原控件清除 | `TodoFilters.tsx` |
| PLAN-09 | 应用标签筛选，再让唯一一条匹配消失 | 页头没有当前结果数 | 页头的个人 Todo 数从 1 更新为 0 | `TodoFilters.tsx`、`MainWindow.tsx`、`agenda.css` |
| PLAN-10 | 打开「今日」，查看当天已过计划开始时间、仍待开始的任务 | 仍列在「今日计划开始」 | 归入「错过计划开始」。恰好到点和已运行的任务保持原有归类 | `todoAgenda.ts` |
| PLAN-11 | 在「接下来」查看先跟进、后截止的任务 | 行内只显示跟进时间 | 同一行同时显示跟进和截止时间，排序沿用原约定 | `TodoList.tsx` |
| PLAN-12 | 打开归档项目，在列表和看板间切换 | 已归档任务被布局分组漏掉 | 两种布局都显示该项目的已归档任务 | `TodoList.tsx`、`TodoBoard.tsx` |
| PLAN-13 | 查看标签数超过行内显示上限的任务 | 额外标签被省略，行内没有提示 | 显示 `+N`，悬停可见其余标签名称 | `TodoList.tsx`、`TodoBoard.tsx` |
| PLAN-14 | 在同时含已完成和已归档任务的归档项目中筛选「已归档」 | 阶段下拉缺少「已归档」 | 可按阶段只显示归档任务 | `TodoFilters.tsx` |
| PLAN-15 | 在空项目中输入 `、；，。` | 空状态显示「没有匹配的 Todo」 | 仅输入分隔符时显示「还没有 Todo」 | `todoAgenda.ts`、`MainWindow.tsx` |

## 待办编辑、审批与验收

验收用例见 [todoDetail.electron.cjs](../../app/tests/todoDetail.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| TASK-001 | 把标题改成空格 | 保存后关闭，原标题仍在 | 显示必填提示，保存按钮禁用 | `TodoDetail.tsx` |
| TASK-002 | 修改后点取消 | 草稿直接丢失 | 拒绝放弃时保留草稿，确认后关闭，焦点回到编辑按钮 | `TodoDetail.tsx` |
| TASK-003 | 保存请求延迟后失败 | 只有全局错误提示 | 请求期间锁定保存和关闭，失败后弹窗内显示错误，重试发送同一份草稿 | `TodoDetail.tsx` |
| TASK-004 | 编辑标准时收到同文案的新版本 | 草稿可覆盖新版本 | 检测版本差异并暂停保存，采用当前标准后保留其他编辑，提交不写完成标准字段 | `TodoDetail.tsx` |
| TASK-005 | 选择直接或间接依赖本任务的 Todo | 可选中，保存时才被拒绝 | 两种循环选项均禁用并显示原因，可移除失效引用并保存有效前置 | `TodoDetail.tsx`、`todoLifecycle.ts` |
| TASK-006 | 查看带具体时刻的截止时间 | 页头只显示月日 | 页头显示本地日期和时刻，测试核对格式化后的完整值 | `TodoDetail.tsx` |
| TASK-007 | 打开没有下一步提示的待开始 Todo | 默认进入对话 | 默认进入概览，测试确认全程未发起会话创建或发送请求 | `TodoDetail.tsx` |
| TASK-008 | 换到与当前默认 Agent 不兼容的小组 | 默认 Agent 被静默清空 | 取消时保留原小组和 Agent，确认后保存目标组和显式清除字段 | `TodoDetail.tsx` |
| TASK-009 | 审批历史读取失败 | 详情页没有就地重试入口 | 点重试后原地加载历史 | `TodoApprovals.tsx` |
| TASK-010 | 查看已失效的提问 | 显示「已回答」 | 历史记录显示「已关闭」 | `TodoApprovals.tsx` |
| TASK-011 | 查看验收里的 PR 证据 | PR 地址混在纯文本中 | 有效证据渲染为链接并保留讨论定位，无效证据仅显示不可用 | `TodoApprovals.tsx` |
| TASK-012 | 查看或复制含凭据、非法协议或编号不匹配的 PR | 部分错误目标仍可打开或复制 | 七条混合记录中仅有效 PR 可打开，交接摘要也只收录该 PR | `TodoPullRequests.tsx`、`TodoDetail.tsx` |
| TASK-013 | 查看等待用户答复的委派 | 显示「待审批」 | 委派行显示「待回答」 | `TodoDelegations.tsx` |
| TASK-014 | 保存超过 2,000 个 Unicode 字符的记忆 | 守护进程静默截断 | 超限时保留输入并阻止保存，恰好 2,000 个 emoji 原样提交 | `TodoMemory.tsx` |
| TASK-015 | 暂停后台运行时 RPC 失败 | 只有全局错误提示 | 后台运行区显示具体错误，重试后显示已暂停 | `TodoBackgroundRuns.tsx` |
| TASK-016 | 从后台记录打开原会话 | 进入普通对话，缺少回到原记录的入口 | 以只读方式打开，返回后焦点回到原记录 | `TodoBackgroundRuns.tsx`、`TodoDetail.tsx` |
| TASK-017 | 后台状态刷新失败 | 仍能按旧快照暂停、继续或重试 | 禁用依赖快照的写入，刷新成功后恢复操作 | `TodoBackgroundRuns.tsx` |

## 快速录入与发布副本

验收用例见 [personalProjects.electron.cjs](../../app/tests/personalProjects.electron.cjs)、[quickCapture.test.mjs](../../app/tests/quickCapture.test.mjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| CAP-01 | 载入指向已删除目录的草稿，点「恢复默认执行目录」 | 必须手动选另一个目录 | 一键恢复默认，原正文保留。E 检查所选目录，N 验证恢复后的选择可跨重载保存 | `QuickCapture.tsx`、`quickCaptureDraft.ts` |
| CAP-02 | 载入指向已删除小组的草稿，选「恢复自动选择小组」 | 显示通用权限错误，缺少恢复自动选择的入口 | 明确提示小组已失效并恢复自动选择。E 检查提示和实际小组，N 检查重载 | `QuickCapture.tsx`、`quickCaptureDraft.ts` |
| CAP-03 | 项目的隐式默认目录已删除 | 表单被失效目录卡住 | 提示默认目录不可用并选中临时工作区。E 检查提示和目录值 | `QuickCapture.tsx` |
| CAP-04 | 项目默认小组已删除，执行目录仍有可用默认小组 | 失效的项目默认会截断目录默认 | 回退到有目录权限的小组。E 检查有效项目默认优先、失效时回退，以及显式小组进入创建请求 | `QuickCapture.tsx` |
| CAP-05 | 在无获授权小组的目录输入 `/do 正文` | 要求选小组，但列表里没有可选项 | 提示换目录或添加小组，并禁用提交。E 检查提示和禁用状态 | `QuickCapture.tsx` |
| CAP-06 | 输入只有 `/do：` 的指令 | 提交禁用但缺少原因 | 提示补写正文。E 检查提示和禁用状态 | `QuickCapture.tsx` |
| CAP-07 | 保持正文相同，将 `/do` 改为 `/todo` | 会短暂沿用上一条输入的分拣结果 | 立即清除旧建议。E 验证优先级由旧的「高」回到默认「中」 | `QuickCapture.tsx` |
| CAP-08 | 用带 IME `keyCode 229` 的 Enter 或 Escape 操作个人、共享表单 | 共享表单可能误退回个人快录 | E 验证合成按键保留当前表单，创建 RPC 为零 | `QuickCapture.tsx`、`SharedQuickCapture.tsx`、`quickCaptureInput.ts` |
| CAP-09 | 年末输入「后天截止」或 `by the day after tomorrow` | 缺少对应的截止日期建议 | 建议日期正确跨年。N 检查中英文和普通日期提及 | `quickCaptureInput.ts` |
| CAP-10 | 同一天选择 18:00 截止、19:00 计划开始 | 可提交时间顺序冲突的 Todo | 显示冲突并禁用提交，清除开工时间后可继续。E 检查提示与字段 | `QuickCapture.tsx` |
| CAP-11 | 打开含损坏开工时间的旧草稿 | 序列化可能抛错或将非法日期归一化 | 可见提示并提供清除操作。E 检查损坏草稿，N 检查非法日期和时刻 | `QuickCapture.tsx`、`quickCaptureInput.ts` |
| CAP-12 | 清空整个正文后录入新任务 | 旧任务的开工时间会留在新任务上 | 清空时一并重置日期字段。E 验证重新输入后日期为空 | `QuickCapture.tsx` |
| CAP-13 | 选中正文一段，切到共享再返回 | 共享正文丢失焦点或选区 | 两次切换都保留正文焦点和选区。E 检查活动元素与选区起止 | `QuickCapture.tsx`、`SharedQuickCapture.tsx` |
| CAP-14 | 选定共享项目，返回个人页再打开共享 | 要重新选择空间和项目 | 重新校验后恢复原目标。E 检查项目仍为原选择 | `QuickCapture.tsx`、`SharedQuickCapture.tsx` |
| CAP-15 | 让共享空间列表读取失败，再恢复服务 | 表单内没有重试入口 | 可原地重试。E 注入 `space.list` 失败后恢复空间选择 | `SharedQuickCapture.tsx` |
| CAP-16 | 让已选空间的项目读取失败 | 显示成没有项目 | 单独提示读取失败，可重试原空间。E 注入 `space.get` 失败并恢复项目选择 | `SharedQuickCapture.tsx` |
| CAP-17 | 账号没有协作空间 | 显示泛化的无共享项目提示 | 指明先创建或加入空间。E 检查空态 | `SharedQuickCapture.tsx` |
| CAP-18 | 空间存在但其中没有可用项目 | 和没有空间、读取失败共用提示 | 显示该空间没有可用共享项目。E 检查空态 | `SharedQuickCapture.tsx` |
| CAP-19 | 选中项目后，提交被服务端明确拒绝为已归档 | 按结果未知处理并锁住草稿 | 保留正文并刷新目标，归档项目不可提交，可改选。E 注入归档拒绝并改选项目 | `QuickCapture.tsx`、`SharedQuickCapture.tsx`、`quickCaptureDraft.ts` |
| CAP-20 | 共享提交回执丢失，重载后核对 | 提交前未持久保存核对目标，重载后可能丢失去处 | 发送前保存空间和项目，确认后恢复原目标。E 和 N 检查重载状态、目标恢复和无重复请求 | `QuickCapture.tsx`、`quickCaptureDraft.ts` |
| CAP-21 | 个人 Todo 创建成功，开工回执丢失 | 统一显示提交未确认，仍可编辑后重新创建 | 告知 Todo 已创建并保留同一提交。E 比对重试前后的 Todo 与 Session 请求，参数和请求 ID 一致 | `QuickCapture.tsx`、`quickCaptureDraft.ts` |
| CAP-22 | 发布副本时改标题，只勾选完成标准 | 发布前缺少集中预览 | 显示原 Todo 标题和实际共享字段预览。E 比对预览与发送 payload，原正文未进入请求 | `TodoCopyActions.tsx`、`QuickCapture.css` |
| CAP-23 | 证据链接含登录凭证，或粘贴 21 条链接 | 提交后才由服务端拒绝 | 输入时提示并禁用提交。E 验证两种无效输入均未发送发布请求 | `TodoCopyActions.tsx` |
| CAP-24 | 原 Todo 的共享副本列表读取失败 | 失败被吞掉，容易误以为没有副本 | 提供重试入口，加载后恢复「打开共享副本」。E 注入列表错误并恢复入口 | `TodoCopyActions.tsx` |
| CAP-25 | 发布已写入，但客户端收到错误回执 | 即使查到已发布，弹窗仍报失败 | 按已发布收口，原 Todo 上的入口可打开已生成副本。E 验证打开正确副本，且发布 RPC 仅一次 | `TodoCopyActions.tsx` |

## 收件箱

验收用例见 [inbox.electron.cjs](../../app/tests/inbox.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| INBOX-01 | 选择本地通知、飞书或任务提醒，再切换状态 | 只能按状态查看 | 手动和快速录入归入本地通知。飞书和任务提醒可单独筛，每次切换均断言可见消息 | `InboxView.tsx`、`inbox.ts` |
| INBOX-02 | 用 `华东api12` 搜 `华东ＡＰＩ１２告警` | 全半角差异导致漏搜 | 全半角字母、数字混合中文均命中同一条消息 | `inbox.ts` |
| INBOX-03 | 输入 `张三　GPU   故障` | 整段查询须出现在同一字段 | 发送人、正文和标题可共同命中，少一个词即无结果 | `inbox.ts` |
| INBOX-04 | 搜只存在于来源详情的 `华北值班群` | 来源详情无法检索 | 只返回来源详情包含该词的消息 | `inbox.ts` |
| INBOX-05 | 查看混合状态的消息，再输入查询 | 「消息列表」缺少总数 | 实测未归档总数 4，其中待处理 1、稍后 1、已处理 2，另有归档 2。搜索后各项同步更新 | `InboxView.tsx` |
| INBOX-06 | 搜索一条仅在归档中存在的消息 | 空结果只提供清除搜索 | 点击「查看归档」后，保留查询、显示目标消息并聚焦归档筛选 | `InboxView.tsx` |
| INBOX-07 | 消息转 Todo 后归档该 Todo，再从消息打开 | 已归档 Todo 的跳转入口消失 | 从消息行和详情分别打开，均进入「已归档 Todo」并选中目标 | `InboxView.tsx` |
| INBOX-08 | 在详情点「标记未读」 | 详情仍停在刚标未读的消息上 | 保存后回到列表并聚焦该未读行。断言此时无自动标读请求，重新打开才发出标读请求 | `InboxView.tsx` |
| INBOX-09 | 打开带秒和毫秒的提醒，直接保存 | 分钟精度的编辑框会截断原时刻 | RPC 参数和假件保存记录均保留原始时间戳 | `InboxView.tsx` |
| INBOX-10 | 保持提醒编辑框打开，直到所选时间到期 | 保存按钮在界面重新渲染前仍显示可用 | 到点自动禁用保存并显示错误，断言无保存请求 | `InboxView.tsx` |
| INBOX-11 | 提交稍后提醒期间，从另一客户端归档消息 | RPC 成功返回即可关闭表单并提示成功，即使动作未应用 | 假件返回已归档且无提醒的记录。表单保留原时间并显示错误，页面无成功提示 | `InboxView.tsx` |
| INBOX-12 | 归档后把焦点移到侧栏，按 `Z` | 全局快捷键会撤销 Inbox 归档 | 侧栏焦点下无恢复请求，回到 Inbox 消息行后 `Z` 仍可撤销 | `InboxView.tsx` |
| INBOX-13 | 输入法发出键码 `229` 的方向键或 `Escape` | 可能移动行焦点或退出详情 | 断言行焦点和详情保持，普通 `Escape` 仍能返回 | `InboxView.tsx` |
| INBOX-14 | 本机归档后，从另一客户端恢复，再重新归档 | 旧撤销入口会在消息重新归档时复现 | 同步恢复后旧撤销失效。重新归档后入口仍隐藏，按 `Z` 无恢复请求 | `InboxView.tsx` |

## 协作桌面工作台

验收用例见 [spaces.electron.cjs](../../app/tests/spaces.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| TEAM-01 | 在选择器切换项目 | 选择器只有选项文字，切换后焦点留在控件 | 显示「切换项目」标签，新项目标题取得焦点，列表按项目隔离 | `SpacesView.tsx:250,446` |
| TEAM-02 | 搜标题或完成标准，再搜无匹配词 | 共享列表无法搜索 | 匹配到对应 Todo，无结果时显示筛选空态 | `SpacesView.tsx:230,537` |
| TEAM-03 | 从「已完成」切到「待开始」 | 只有全部和待验收快捷筛选 | 按所选阶段显示 Todo，可回到全部 | `SpacesView.tsx:529` |
| TEAM-04 | 搜索子 Todo，再点上级 Todo | 上级详情能打开，列表仍可能把它筛掉 | 排除上级的筛选被清除，上级行成为当前项，焦点落在详情标题 | `SpacesView.tsx:256` |
| TEAM-05 | 点「新建 Todo」 | 需要再点标题框才能输入 | 标题框自动取得焦点 | `SpacesView.tsx:302` |
| TEAM-07 | 修改 Todo 标题后点「放弃修改」 | 需要切换 Todo 才能丢弃编辑 | 确认后在原 Todo 恢复已保存标题 | `SpacesView.tsx:609,840` |
| TEAM-08 | 本机编辑期间由另一端更新，再点保存 | 版本冲突后需要手动刷新才能看到草稿冲突状态 | 自动读取新版本并保留原输入，用户确认后才丢弃 | `SpacesView.tsx:327,375` |
| TEAM-09 | 新建时由另一端归档项目，再恢复 | 归档刷新会卸载新建表单 | 草稿保留，归档时输入框禁用，恢复后可继续 | `SpacesView.tsx:567` |
| TEAM-10 | 已打开的空间收到成员权限失效响应 | 旧快照仍在屏幕上，只提示刷新 | 隐藏旧列表和详情并显示权限错误，重新读成功后恢复内容 | `SpacesView.tsx:327,514,527` |
| TEAM-11 | 创建项目成功，紧接着读取失败 | 项目已创建，界面仍可能停在创建表单 | 切到新项目并关闭表单，刷新后 Hub 中只有一条同名记录 | `SpacesView.tsx:490` |
| TEAM-12 | 生成邀请时剪贴板失败，随后重试复制 | 邀请后的刷新失败会禁用重试复制 | 可复制刚生成的链接，浏览器能用该链接加入 | `SpacesView.tsx:426,690` |
| TEAM-13 | 提交只含空格的邀请链接 | 空白被修剪后仍发给 Hub | 就地提示，标记输入无效并把焦点留在输入框 | `JoinSpaceDialog.tsx:23` |
| TEAM-14 | 粘贴邀请链接后核对内容 | 输入始终遮挡 | 可以主动显示，再切回遮挡 | `JoinSpaceDialog.tsx:56` |
| TEAM-15 | 提交非法邀请链接 | 错误出现后焦点停在提交按钮 | 错误与输入框关联，原值保留，焦点返回输入框 | `JoinSpaceDialog.tsx:19,55` |
| TEAM-16 | 撤销双人验收提交者的成员资格 | 其他成员仍能看到 Hub 会拒绝的验收按钮 | 隐藏验收操作，说明提交者权限已失效 | `SpacesView.tsx:824,927` |
| TEAM-17 | 对已完成的 Todo 确认「重开」 | 桌面缺少重开入口 | Hub 状态回到「待开始」，当前结果按确认提示清除 | `SpacesView.tsx:853` |
| TEAM-18 | 点「新建项目」 | 需要再点项目名称字段 | 项目名称字段自动取得焦点 | `SpacesView.tsx:306,490` |
| TEAM-19 | 空默认项目点新建并输入，随后补齐快照，另测切换项目后拒绝放弃 | 基线卸载了标题框，取消切换时选择器可能与当前项目不一致 | 快照补齐时保留标题，取消切换时保留草稿和原选择 | `SpacesView.tsx:278,451,527` |

## 协作待办、日程与本机执行

验收用例见 [spaceFlows.electron.cjs](../../app/tests/spaceFlows.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| FLOW-01 | 离线打开「需要我」 | 协作区消失 | 显示重连提示，断言 Worker RPC 为零。[用例](../../app/tests/spaceFlows.electron.cjs#L131) | `SpaceAttention.tsx` |
| FLOW-02 | 延迟首次协作和 Worker 读取 | 加载时看起来没有协作事项 | 请求未返回时显示加载状态。[用例](../../app/tests/spaceFlows.electron.cjs#L137) | `SpaceAttention.tsx` |
| FLOW-03 | 两个空间中一个读取失败，再点击重试 | 失败空间静默缺席 | 保留成功空间的验收行，显示重试，恢复后补齐失败空间的行。[用例](../../app/tests/spaceFlows.electron.cjs#L148) | `SpaceAttention.tsx`、`SpaceAgenda.tsx` |
| FLOW-04 | 移除旧空间，同时延迟新范围的响应 | 旧空间的验收行仍短暂可点 | 新请求完成前，旧范围行已移除。[用例](../../app/tests/spaceFlows.electron.cjs#L158) | `SpaceAgenda.tsx` |
| FLOW-05 | Worker 首次读取中收到变更事件，同时 Hub 请求仍阻塞 | 本机事项被慢 Hub 请求拖住，期间事件可能被跳过 | Worker 读取完成后补读一次，Hub 仍在加载时已显示待开工项。[用例](../../app/tests/spaceFlows.electron.cjs#L141) | `SpaceAttention.tsx`、`SpaceWorkerSettings.tsx` |
| FLOW-06 | 同一执行记录同时收到待开工和待回传条目 | 同一执行出现两行 | 该执行仅显示一行，优先显示待回传。[用例](../../app/tests/spaceFlows.electron.cjs#L165) | `SpaceAttention.tsx` |
| FLOW-07 | 分别点击历史执行和当前执行的待处理行 | 都可能打开只显示最新执行控件的 Todo | 历史执行打开 Agent 设置，当前执行打开对应空间、项目和 Todo。[用例](../../app/tests/spaceFlows.electron.cjs#L171) | `SpaceAttention.tsx` |
| FLOW-08 | 中午打开「今日」，查看 09:00 和 14:00 的跟进 | 已过时和未到时的跟进混在一起 | 09:00 归入过期，14:00 留在已安排。[用例](../../app/tests/spaceFlows.electron.cjs#L185) | `SpaceAgenda.tsx` |
| FLOW-09 | 从「今日」切到「接下来」，查看未安排跟进的 Todo | 未安排项在两个视图重复出现 | 未安排项留在「今日」，切换后消失。[用例](../../app/tests/spaceFlows.electron.cjs#L199) | `SpaceAgenda.tsx` |
| FLOW-10 | 同一 Todo 有一条过期跟进和一条明天的跟进，打开「接下来」 | 最早的过期跟进遮住未来跟进 | 「接下来」显示该 Todo 的未来跟进。[用例](../../app/tests/spaceFlows.electron.cjs#L203) | `SpaceAgenda.tsx` |
| FLOW-11 | 在项目中添加本机 Agent，选择 Agent 后直接确认 | 必须额外手选目录 | 默认选独立临时目录，确认前调用为零，确认后请求明确传 `workspaceId: null`。[用例](../../app/tests/spaceFlows.electron.cjs#L207) | `SpaceLocalAgent.tsx`、`SpaceWorkerSettings.tsx` |
| FLOW-12 | 在 Agent 设置粘贴非环回 HTTP 邀请 | 表单允许提交，随后由 daemon 拒绝 | 输入时提示无效，提交按钮禁用。[用例](../../app/tests/spaceFlows.electron.cjs#L216) | `SpaceWorkerSettings.tsx` |
| FLOW-13 | 粘贴合法的项目邀请 | 预览只显示空间地址 | 提交前显示项目授权范围，断言页面正文未出现邀请凭据。[用例](../../app/tests/spaceFlows.electron.cjs#L221) | `SpaceWorkerSettings.tsx` |
| FLOW-14 | 接入前将临时目录改为已登记目录并提交 | 提交后表单清空，缺少所选路径的成功反馈 | 请求携带所选目录 ID，成功提示显示对应路径。[用例](../../app/tests/spaceFlows.electron.cjs#L225) | `SpaceWorkerSettings.tsx`、`SpaceLocalAgent.tsx` |
| FLOW-15 | 在 Todo 写回传草稿，到 Agent 设置修改，再返回 Todo | 两个入口的草稿分离，离开设置会丢草稿 | 同一执行的草稿可双向恢复，断言返回后是最后编辑的内容。[用例](../../app/tests/spaceFlows.electron.cjs#L231) | `SpaceWorkerSettings.tsx` |
| FLOW-16 | 草稿有内容时点击「使用会话摘要」 | 摘要立即覆盖草稿 | 取消后保留原文，确认后才替换。[用例](../../app/tests/spaceFlows.electron.cjs#L240) | `SpaceWorkerSettings.tsx` |
| FLOW-17 | 共享 Todo 写入锁定时打开本机会话 | 本机会话按钮也被禁用 | 本机会话可以打开，回传按钮仍禁用。[用例](../../app/tests/spaceFlows.electron.cjs#L248) | `SpaceWorkerSettings.tsx` |
| FLOW-18 | 待回传时撤销凭据，或待开工时停止共享 | 陈旧运行状态可能继续显示操作按钮 | 显示撤销状态，隐藏开工、拒绝和回传操作，未发草稿仍可只读查看。[用例](../../app/tests/spaceFlows.electron.cjs#L253) | `SpaceWorkerSettings.tsx`、`SpaceLocalAgent.tsx` |
| FLOW-19 | 点击拒绝，让本机 RPC 返回成功并延迟状态更新 | 仍显示「等你确认开工」，用户看不到请求已被接收 | 显示「已确认，正在同步任务状态」，开工和拒绝保持锁定，断言仅发送一次 `accept: false`。[用例](../../app/tests/spaceFlows.electron.cjs#L262) | `SpaceWorkerSettings.tsx` |

## 协作成员网页

验收用例见 [portal.electron.cjs](../../app/tests/portal.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| WEB-01 | 改写邀请链接的项目参数后接受 | 网页按改写后的参数打开项目 | 打开 Hub 兑换响应指定的项目。邀请片段从地址栏清除，成员名按纯文本显示 | `page.js` 加入处理 |
| WEB-02 | 已登录浏览器打开另一位成员的邀请 | 缺少身份替换提示与取消入口 | 显示替换提示，可保留现有身份，邀请仍未兑换 | `page.js`、`page.html` 邀请区 |
| WEB-03 | 在独立浏览器接受已兑换的邀请 | 页面仍提供无效的接受按钮 | 显示邀请已使用或过期，移除接受入口 | `page.js` 加入错误处理 |
| WEB-04 | 在「我的」列表编辑父 Todo，再点子 Todo 并拒绝放弃草稿 | 已有草稿保留，但筛选被切到「全部」 | 草稿和「我的」筛选均保留 | `page.js` `selectTodo` |
| WEB-05 | 新建子 Todo 后取消 | 创建表单关闭后焦点丢失 | 焦点回到「新建子 Todo」 | `page.js` 创建与取消处理 |
| WEB-06 | 用全空格标题提交新 Todo | 无反馈 | 显示标题错误并聚焦标题 | `page.js` `invalidField`、创建处理 |
| WEB-07 | 从「待验收」视图新建 Todo | 新建项留在当前筛选之外 | 切到「全部」，新行可见并选中，焦点到详情标题 | `page.js` 创建处理 |
| WEB-08 | 完成标准为空时提交验收 | 显示错误后没有定位输入项 | 显示完成标准提示并聚焦对应输入项 | `page.js` `update` |
| WEB-09 | 编辑执行结果后只点「保存」 | 保存属性会清空未提交的结果 | 结果留在编辑框，Hub 在之后点「提交验收」时才收到结果 | `page.js` `update`、`afterWrite` |
| WEB-10 | 验收退回时先留空意见，再填写重试 | 留空报错后没有定位意见框 | 空值校验聚焦意见框，填写后 Hub 保存意见并退回 Todo | `page.js` `decide` |
| WEB-11 | 选中离线 Agent，修改并恢复标题 | 恢复标题可误点亮派工按钮 | 实际注册的离线 Agent 始终无法派工 | `page.js` `renderAssignments` |
| WEB-12 | Agent 已在线，但当前 Todo 无已保存的完成标准 | 派工禁用且缺少原因 | 显示填写并保存完成标准的提示 | `page.js` `renderAssignments` |
| WEB-13 | 创建成功后模拟紧接着的读取返回 HTTP 503 | 显示操作失败，无法区分创建与读取结果 | 显示创建已保存，恢复读取后可见同一条 Todo，Hub 中只有一条 | `page.js` `afterWrite` |
| WEB-14 | 有编辑草稿时将项目归档，再恢复 | 归档隐藏草稿，旧 Agent 邀请可能在恢复后重现 | 归档期间草稿可复制、保存受锁定。恢复后可继续保存，归档前的邀请已清除 | `page.js` `render`、`applySnapshot` |
| WEB-16 | 查看仍指派给已撤销成员的 Todo | 成员名字与有效成员显示相同 | 列表和负责人选择框均标明「已撤销」 | `page.js` `memberName` |
| WEB-17 | 选定的负责人在保存前被撤销 | Hub 拒绝被当成版本冲突，必须先刷新 | 显示负责人已失效，可直接改选后保存 | `page.js` `request` |
| WEB-18 | 在约 318 CSS 像素宽的窗口打开长项目名与多行列表，再从详情返回 | 列表拉长页面，详情没有返回列表的焦点入口 | 页面无横向溢出，列表可独立滚动，返回按钮聚焦列表标题 | `page.css` 移动布局、`page.html` 和 `page.js` 返回操作 |

## 会话、草稿与证据审阅

验收用例见 [conversation.electron.cjs](../../app/tests/conversation.electron.cjs)。

| 编号 | 触发操作 | 改动前 | 改动后 | 实现 |
| --- | --- | --- | --- | --- |
| CONV-01 | 从独立视图打开已关联 Todo 的会话 | 工具仍提供创建 Todo，缺少返回入口 | 点击「返回原 Todo」传入原 Todo 和会话 ID，创建入口消失 | `StandaloneChat.tsx:166` |
| CONV-02 | 打开已有提交的项目会话变更 | 默认看未提交差异，工作树干净时显示空白 | 默认请求会话报告的 `main` 基线，显示已提交的差异 | `ConversationChanges.tsx:86`、`StandaloneChat.tsx:272` |
| CONV-03 | 刷新差异并延迟 RPC 响应 | 旧行号仍可用于添加反馈 | 等待时显示读取状态，旧行号消失，新响应到达后恢复 | `ConversationChanges.tsx:124` |
| CONV-04 | 选中比较分支，删除该分支后刷新 | 下拉继续停在失效分支 | 自动回到有效基线，测试确认选中 `base:main` | `ConversationChanges.tsx:93` |
| CONV-05 | 添加行反馈，再点草稿中的反馈引用 | 把 `report.md:1` 当作文件路径打开 | 引用保留行号，桌面桥收到原会话 ID 和 `report.md` | `SessionChangesPanel.tsx:12`、`TodoConversation.tsx:1114` |
| CONV-06 | 展开长工具输出 | 执行记录只显示截断片段 | 可展开查看中段和末尾，输出框可用键盘聚焦 | `SessionConversation.tsx:328` |
| CONV-07 | 打开产物，让首次预览请求失败 | 预览页停留在失败提示 | 原地重试成功，fixture 共收到两次预览请求 | `ConversationArtifacts.tsx:195` |
| CONV-08 | 阅读产物时打开同一会话的历史消息链接 | 阅读器仍遮住目标消息 | 阅读器让出正文，焦点落到指定消息 | `SessionConversation.tsx:102`、`ConversationArtifacts.tsx:127` |
| CONV-09 | 进入子目录，让首次列表读取失败 | 需要离开目录再进入 | 原地重试同一目录，随后可以点击文件 | `ConversationFiles.tsx:27` |
| CONV-10 | 主草稿和暂存均有内容时重做历史消息 | 重做可能覆盖主草稿 | 两个确认操作均禁用，两份草稿保留，零次重做 RPC | `useConversationActions.tsx:53`、`TodoConversation.tsx:662` |
| CONV-11 | 打开重做对话框，再启动新回合 | 已打开的确认按钮仍可操作 | 两个确认按钮立即禁用，重做 RPC 次数不增加 | `useConversationActions.tsx:49` |
| CONV-12 | 追加消息时延迟引用读取，再切换回合 | 仍携带旧回合 ID 提交 | UI 提示回合已变更，草稿保留，零次追加或普通发送 RPC | `TodoConversation.tsx:1171` |
| CONV-13 | 空闲时发送带引用消息，准备期间启动回合 | 仍按空闲状态直接发送 | 重新判断后发出 `session.queueAdd`，入队成功后才清草稿 | `TodoConversation.tsx:1171` |
| CONV-14 | 在结构化问题中选择自定义答案 | 焦点留在单选项 | 焦点进入输入框，秘密答案仍使用密码框 | `ConversationInteraction.tsx:102` |
| CONV-15 | 从结构化问题停止回合，延迟终态事件 | RPC 返回后表单重新可操作 | 显示「正在停止」，表单按钮保持禁用，只有一次中止请求 | `ConversationInteraction.tsx:48` |
| CONV-16 | 独立会话审批首次失败，重试成功但延迟确认 | 失败后只有通用错误，成功后按钮可能重新开放 | 失败可原地重试，成功后显示等待确认并锁住按钮，共两次审批请求 | `TodoConversation.tsx:2108`、`StandaloneChat.tsx:135` |
| CONV-17 | 连续拖入两个文件，让第二个先完成检查 | 后完成的处理可能覆盖先加入的附件 | 两个文件都保留在当前草稿 | `TodoConversation.tsx:1051` |
| CONV-18 | 从指定小组和项目新建会话，打开输入区 Agent 选择器 | 输入区可能提供组外 Agent | 选择器仅显示组内候选，创建 RPC 携带预期 Agent 和项目 ID | `StandaloneChat.tsx:63`、`StandaloneChat.tsx:246` |

## 核对记录

归档项目列表条目可见性归入 PLAN-12。NAV-19 的回归仍保留。
新建共享 Todo 的空标题反馈归入 WEB-06。TEAM-06 的桌面回归仍保留。
提交者被撤销后的双人验收入口归入 TEAM-16。WEB-15 的成员网页回归仍保留。
定向 Electron 用例使用真实渲染器。需要控制断线、响应顺序和失败的测试使用本机夹具。共享派工和权限回归使用真实本机 Hub 与执行端。
