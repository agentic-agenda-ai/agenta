# T3 Code 单会话源码对照

基于 T3 Code 公开源码的固定提交，覆盖消息、编辑、会话导航、工作记录和审批。可移植的搜索、编辑和 diff 算法按项目现有 MIT 声明保留来源。协作关系图和 Todo 新建属于 Agenta 的产品入口。

[T3 Code 源码固定版本](https://github.com/pingdotgg/t3code/tree/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/) · [许可声明](../licenses/t3code.txt)

共核对 **233 项**。本轮落地 **171 项**可单独检查的交互和边界行为，已有 46 项，待适配 16 项。

「本轮」对应这次的代码变化。「已有」对应 `2449607` 中已经覆盖的能力。「待适配」记录需要继续实现的差异。

## 会话内查找

[扫描与标记](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/threadFindHighlights.ts) · [匹配规则](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/shared/src/threadSearch.ts) · [可视区域起点](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/threadFindPosition.ts) · [播报与导航](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/threadFind.ts)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 001 | 短语跨粗体和斜体等行内节点 | 本轮 | ThreadFindBar |
| 002 | 短语跨代码高亮标记 | 本轮 | thread-find |
| 003 | 搜索以段落、列表项、表格单元格为边界 | 本轮 | thread-find |
| 004 | 输入直引号可找到弯引号 | 本轮 | threadFind.test |
| 005 | 土耳其大写 İ 后面的高亮偏移准确 | 本轮 | threadFind.test |
| 006 | 希腊词尾 sigma 统一匹配 | 本轮 | threadFind.test |
| 007 | Emoji 前缀后的 UTF-16 偏移准确 | 本轮 | threadFind.test |
| 008 | 空格可匹配连续换行和制表符 | 本轮 | threadFind.test |
| 009 | 正则符号按字面匹配 | 本轮 | threadFind.test |
| 010 | 从当前可见区域选择首个结果 | 本轮 | ThreadFindBar |
| 011 | 流式更新时保留当前命中 | 本轮 | CONV-THREAD-FIND |
| 012 | 流式更新只更新计数，避免重复播报 | 本轮 | CONV-THREAD-FIND |
| 013 | 找到折叠过程中的消息时展开其父级 | 本轮 | SessionConversation |
| 014 | 搜索结果在长计划的可见范围外时展开计划 | 本轮 | CONV-THREAD-FIND |
| 015 | Esc 清理高亮并恢复原焦点 | 本轮 | CONV-THREAD-FIND |
| 016 | 并排会话的两组查找高亮独立清理 | 本轮 | ThreadFindBar |
| 017 | 从文件或执行记录切回消息查找 | 本轮 | ConversationArtifacts |
| 018 | 输入法仍在组合时延迟检索 | 本轮 | ThreadFindBar |
| 019 | Enter 和 Shift+Enter 循环选择结果 | 已有 | CONV-THREAD-FIND |

## 时间线与阅读位置

[滚动锚点](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/timelineScrollAnchoring.ts) · [滚动恢复](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/useTimelinePositionRestore.ts) · [工作日志](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/activity-log.md) · [工具结果](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/client-runtime/src/work-log/presentation.ts) · [时间线分组](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/TimelineWorkGroupRows.tsx)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 020 | 切到其他会话再回来时恢复阅读位置 | 本轮 | CONV-TIMELINE-RESTORE |
| 021 | 消息视图和执行视图各自记住位置 | 本轮 | conversation-scroll |
| 022 | 优先恢复可见消息及其偏移 | 本轮 | conversation-scroll |
| 023 | 锚点不可用时回退到保存的滚动量 | 本轮 | conversation-scroll |
| 024 | 读到末尾的会话回来后继续跟随 | 本轮 | conversation-scroll |
| 025 | 切换标签前同步保存可能尚未派发滚动事件的位置 | 本轮 | CONV-TIMELINE-RESTORE |
| 026 | 位置缓存保留最近 100 个会话视图 | 本轮 | threadFind.test |
| 027 | 工作用时使用真实回合起止 | 已有 | sessionTranscript.test |
| 028 | 完成的执行过程默认折叠 | 已有 | sessionTranscript.test |
| 029 | 联网搜索名称和运行时提供的查询词 | 已有 | sessionTranscript.test |
| 030 | 只收到流式片段时仍保留稳定消息锚点 | 已有 | sessionTranscript.test |
| 031 | 手动跳到最新消息 | 已有 | SessionConversation |
| 032 | 把一条新发送的消息固定为正文的阅读锚点 | 待适配 | 依赖首屏与滚动策略 |
| 033 | 可拖动的时间线缩略导航 | 待适配 | 依赖长记录渲染模型 |
| 034 | 拒绝、停止和失败各自保持明确的结果标识 | 本轮 | sessionTranscript.test |
| 035 | 原生工具拒绝可从折叠的回合摘要看到 | 本轮 | SessionConversation |
| 036 | 结构化 MCP 错误显示可阅读的诊断正文 | 本轮 | sessionTranscript.test |
| 037 | 稀疏事件重放能够补全结果 | 本轮 | sessionTranscript.test |
| 038 | 工具耗时保留运行时提供的精确数字，包括零 | 本轮 | sessionTranscript.test |
| 039 | 旧记录用同一执行的起止时间恢复工具耗时 | 本轮 | sessionTranscript.test |
| 040 | 后到的真实耗时覆盖估算值 | 本轮 | sessionTranscript.test |
| 041 | 流式输出快照比较时按替换处理 | 本轮 | sessionTranscript.test |
| 042 | 空的最终输出保留已有的流式日志 | 本轮 | sessionTranscript.test |
| 043 | 常规工具预览限制到可浏览的 12 行和 1400 字符 | 本轮 | WorkLogToolRow |
| 044 | 命令失败时优先露出末尾诊断 | 本轮 | WorkLogToolRow |
| 045 | 完整输出的展开控件关联对应正文 | 本轮 | WorkLogToolRow |
| 046 | 同一文件读取按已知路径去重 | 本轮 | sessionTranscript.test |
| 047 | 一次操作修改多份文件时保留单次操作计数 | 本轮 | sessionTranscript.test |
| 048 | 正在执行和确认完成的操作分别计数 | 本轮 | standaloneConversation.electron |
| 049 | 已完成的联网搜索次数在下一次搜索时保留 | 本轮 | sessionTranscript.test |
| 050 | 展开工具后可查看已记录的参数和路径 | 本轮 | WorkLogToolRow |


## 队列与继续执行

[快捷键与队列](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/composer.md) · [队列编辑状态](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/client-runtime/src/queuedRunEdit.ts) · [恢复未保存编辑](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/queuedMessageEdit.ts)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 051 | 快捷键发送最早一条已入队消息 | 本轮 | CONV-QUEUE-KEYBOARD-RECOVERY |
| 052 | 输入框开头使用 Alt+↑ 编辑最近一条队列消息 | 本轮 | CONV-QUEUE-KEYBOARD-RECOVERY |
| 053 | 输入框光标在正文中时保留方向键原行为 | 本轮 | ConversationQueuePanel |
| 054 | 输入法组合及快捷键自动重复时跳过队列操作 | 本轮 | ConversationQueuePanel |
| 055 | 队列编辑框用 ⌘+Enter 或 Ctrl+Enter 保存 | 本轮 | CONV-QUEUE-KEYBOARD-RECOVERY |
| 056 | 保存期间阻止同一编辑提交两次 | 本轮 | ConversationQueuePanel |
| 057 | 没有改动时禁用保存 | 本轮 | ConversationQueuePanel |
| 058 | 队列在编辑期间被消费时把未保存文本恢复到空草稿 | 本轮 | ConversationQueuePanel |
| 059 | 有草稿时先保留原草稿，再把队列编辑放入暂存 | 本轮 | CONV-QUEUE-KEYBOARD-RECOVERY |
| 060 | 草稿和暂存均有内容时保留一份可复制文本 | 本轮 | ConversationQueuePanel |
| 061 | 正在等答案时停用队列立即发送 | 本轮 | TodoConversation |
| 062 | 普通跟进保留服务端入队顺序 | 已有 | rpc/tests/queue |
| 063 | 支持的运行时可向已有回合发补充指令 | 已有 | CONV-ACP-STEER-PREF |
| 064 | 运行时目标回合变更时保留消息并转入队列 | 已有 | CONV-CODEX-STEER-RACE |
| 065 | 终止后队列暂停并可恢复 | 已有 | rpc/tests/queue |
| 066 | 给排队消息的附件单独增加和移除 | 待适配 | 依赖队列附件内容更新 |
| 067 | 离线投递和重连上传 | 待适配 | 依赖可靠本地发件箱 |

## 提问、审批与回合

[待答状态](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/client-runtime/src/state/pendingUserInput.ts) · [提问事件](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/client-runtime/src/work-log/userInput.ts) · [问题附件行为](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/question-attachments.md)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 068 | Agenta MCP 问题正文显示标题、加粗、列表和代码 | 本轮 | questions.electron |
| 069 | 已处理的提问保留富文本展示 | 本轮 | questions.electron |
| 070 | 原生问题提示和选项说明支持 Markdown | 本轮 | questions.electron |
| 071 | 答复草稿可在关闭界面后恢复 | 本轮 | QuestionAnswer |
| 072 | 答复提交出错后保留内容供重试 | 本轮 | questions.electron |
| 073 | 提交答复有进行中和保存反馈 | 本轮 | QuestionAnswer |
| 074 | 用 ⌘+Enter 或 Ctrl+Enter 提交自由文本答复 | 本轮 | questions.electron |
| 075 | 等待答复时防止重复提交 | 本轮 | QuestionAnswer |
| 076 | Agenta MCP 提问可选择继续当前工作 | 本轮 | agenta-mcp |
| 077 | Agenta MCP 提问可选择在当前调用中等候 | 本轮 | rpc/tests/handoff |
| 078 | 等候时其他 RPC 仍可处理答复或停止 | 本轮 | rpc/tests/handoff |
| 079 | 现场收到答复后从原来的工具调用返回 | 本轮 | rpc/tests/handoff |
| 080 | 离开现场等待后仍可把答复送回原会话 | 本轮 | rpc/tests/handoff |
| 081 | Codex 原生问题以请求 ID 对应当前回合 | 已有 | agenta-runtime codex 测试 |
| 082 | 权限审批与提问分别接收正确类型的答复 | 已有 | RPC 分发 |
| 083 | 在原生答复中附带图片或文件 | 待适配 | 依赖运行时原生答复结构 |
| 084 | 等待期限到期后，界面切到可稍后回答 | 本轮 | questions.electron |
| 085 | 非阻塞原生提问期间继续显示回合状态与计时 | 本轮 | questions.electron |
| 086 | 问题选项的说明链接独立于选择控件 | 本轮 | questions.electron |


## 输入编辑、草稿与附件

[富文本和长内容](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/composer.md) · [列表](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/composer-list-continuation.ts) · [代码块](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/composer-code-block.ts) · [撤销组](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/composer-undo-grouping.ts)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 087 | 有序列表输入 Enter 后续号 | 本轮 | conversation-prompt.electron |
| 088 | 空列表行的 Enter 退出列表 | 本轮 | conversation-prompt.electron |
| 089 | 嵌套列表可逐层退回上一级 | 本轮 | markdown-editing |
| 090 | 引用块中的 Enter 保持引用层级 | 本轮 | markdown-editing |
| 091 | 代码块中的 Enter 新增实际换行 | 本轮 | conversation-prompt.electron |
| 092 | 代码围栏的 Enter 形成可编辑块 | 本轮 | conversation-prompt.electron |
| 093 | 带语言的围栏可在编辑区选择语言 | 本轮 | ConversationPrompt |
| 094 | 代码行缩进和反缩进保持选择范围 | 本轮 | markdown-editing |
| 095 | 从代码块首位删除可还原普通段落 | 本轮 | markdown-editing |
| 096 | 连续键入分组撤销 | 本轮 | markdown-editing |
| 097 | 一次粘贴单独撤销 | 本轮 | markdown-editing |
| 098 | 格式变化和内容编辑分开撤销 | 本轮 | markdown-editing |
| 099 | 序列化保留显式有序列表起点 | 本轮 | composerMarkdown |
| 100 | 嵌套 Markdown 往返保留层级 | 本轮 | composerMarkdown.test |
| 101 | 保存草稿时保留代码围栏和语言 | 本轮 | composerMarkdown.test |
| 102 | 项目和会话的草稿隔离 | 已有 | conversation.electron |
| 103 | 图片剪贴板和拖放入口 | 已有 | conversation.electron |
| 104 | 单独暂存并取回草稿 | 已有 | TodoConversation |
| 105 | 从历史消息复制、引用和恢复旧输入 | 已有 | ConversationActions |
| 106 | 在输入区直接引用同工作区路径 | 已有 | composer palette |
| 107 | 待发送附件可查看名称、大小并移除 | 已有 | conversation.electron |
| 108 | 大段粘贴可直接折成可展开附件 | 待适配 | 依赖持久化附件产品规则 |
| 109 | 按输入内容使用原生语音转写 | 待适配 | 依赖原生听写入口 |
| 110 | 保留有序列表标记的零填充和结束符 | 本轮 | conversation-prompt.electron |
| 111 | 从已勾选的任务项续写时新项目默认未勾选 | 本轮 | conversation-prompt.electron |
| 112 | 代码块回车继承当前行缩进 | 本轮 | conversation-prompt.electron |
| 113 | 匹配代码结束围栏或连续空行后退出代码块 | 本轮 | conversation-prompt.electron |
| 114 | 代码粘贴包含结束围栏时扩大外层围栏 | 本轮 | conversation-prompt.electron |
| 115 | 语言别名切换保留围栏的其他元数据 | 本轮 | codeLanguage.test |
| 116 | 语言选择后把焦点还给代码编辑区 | 本轮 | conversation-prompt.electron |
| 117 | 代码内粘贴保留原文 | 本轮 | conversation-prompt.electron |
| 118 | 在列表和引用末尾粘贴多行文本时在其后插入 | 本轮 | conversation-prompt.electron |
| 119 | 剪贴板附带无效编辑器元数据时继续粘贴可用正文 | 本轮 | conversation-prompt.electron |
| 120 | 操作含代码围栏的光标位置时保留结构边界 | 本轮 | composerMarkdown.test |
| 121 | Escape 释放编辑区的 Tab 和 Shift+Tab 焦点 | 本轮 | conversation-prompt.electron |
| 122 | 在代码中输入普通美元符号不弹出技能建议 | 本轮 | CONV-LITERAL-CODE-TRIGGERS |


## 代码变更与工作区文件

[Diff 说明](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/diffs.md) · [树形导航](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/diffs/diffFileTree.logic.ts) · [行评注](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/diffs/DiffCommentAnnotation.tsx)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 123 | 变更区有可导航的文件树 | 本轮 | conversationChanges.electron |
| 124 | 长共同目录前缀可折叠 | 本轮 | conversation-changes |
| 125 | 文件搜索支持文件名和路径片段 | 本轮 | conversationChanges.test |
| 126 | 查找忽略大小写 | 本轮 | conversationChanges.test |
| 127 | 搜索保留重命名前后的可检索路径 | 本轮 | conversationChanges.test |
| 128 | 文件树可按键盘移动并选中目标 | 本轮 | conversationChanges.electron |
| 129 | 目录可单独展开或收起 | 本轮 | DiffView |
| 130 | 变更文件可集中折叠或展开 | 本轮 | DiffView |
| 131 | 为新增、删除、重命名和复制展示相应状态 | 本轮 | conversationChanges.test |
| 132 | 文件行上展示新增与删除计数 | 本轮 | conversationChanges.electron |
| 133 | Diff 可在单栏和左右对照间切换 | 本轮 | conversationChanges.electron |
| 134 | 左右对照保留旧行号与新行号 | 本轮 | conversationChanges.test |
| 135 | 长行可选择换行 | 本轮 | DiffView |
| 136 | 行反馈保留具体侧别和行号 | 本轮 | conversationChanges.electron |
| 137 | 按未提交或指定基线查看变化 | 已有 | CONV-02 |
| 138 | 按本轮快照和历史提交选择变化 | 已有 | conversation.electron |
| 139 | 代码路径可打开工作区文件 | 已有 | conversation.electron |
| 140 | 文件预览识别文本、图像及 Markdown | 已有 | conversation.electron |
| 141 | 从工作区加载完整上下文并按段展开 | 待适配 | 依赖守护进程安全读取 |
| 142 | 跨设备保留评审草稿与评审指南 | 待适配 | 依赖共享评审模型 |
| 143 | 目录行显示包含的变更文件数 | 本轮 | conversationChanges.electron |
| 144 | 用斜杠聚焦文件搜索并用 Enter 打开结果 | 本轮 | conversationChanges.electron |
| 145 | 用 Escape 先清除过滤，再关闭搜索 | 本轮 | conversationChanges.electron |
| 146 | 文件模式改动可以在变更中查看 | 本轮 | conversationChanges.electron |
| 147 | 有多段差异时可按文件跳到指定 hunk | 本轮 | conversationChanges.electron |
| 148 | 源对比切换后恢复该对比的布局和折叠状态 | 本轮 | conversationChanges.electron |
| 149 | 刷新新增上方文件时继续显示原来正在读的文件 | 本轮 | conversationChanges.electron |
| 150 | 刷新期间保留已选择的评论侧别、范围和对应改动 | 本轮 | conversationChanges.electron |


## 消息正文与文件链接

[消息渲染](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/ChatMarkdown.tsx) · [文件位置语法](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/shared/src/fileLinks.ts) · [工作区文件](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/diffs.md#workspace-files) · [消息内标题跳转](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/markdownFragments.ts) · [Markdown 表格](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/MarkdownTable.tsx) · [流式代码块](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/markdownStreamBlocks.ts)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 151 | Markdown 支持有序列表和嵌套结构 | 已有 | Markdown |
| 152 | 代码块语法高亮 | 已有 | MarkdownCodeTokens |
| 153 | 代码块提供复制 | 已有 | Markdown |
| 154 | 代码文件按路径安全打开 | 已有 | conversation-links |
| 155 | 文件引用可带行号 | 已有 | conversation-links |
| 156 | 可查看 Markdown 附件而不离开会话 | 已有 | ConversationArtifacts |
| 157 | 外部链接交给系统打开 | 已有 | ConversationArtifacts |
| 158 | 附件预览单独保持自己的缩放位置 | 待适配 | 依赖附件预览状态 |
| 159 | HTML 产物隔离预览 | 待适配 | 依赖安全预览容器 |
| 160 | 读出回复和跳段播放 | 待适配 | 依赖平台朗读入口 |
| 161 | 支持同一消息内跳转 Unicode 标题 | 本轮 | renderedMarkdown.electron |
| 162 | 重名标题以完整的消息内锚点分辨 | 本轮 | renderedMarkdown.electron |
| 163 | 标题跳转保留应用自身导航地址 | 本轮 | renderedMarkdown.electron |
| 164 | 脚注显示多行正文 | 本轮 | renderedMarkdown.electron |
| 165 | 脚注返回到各自的引用位置 | 本轮 | renderedMarkdown.electron |
| 166 | 渲染 GitHub Markdown 提示块 | 本轮 | renderedMarkdown.electron |
| 167 | 未知提示块标记保留文本 | 本轮 | renderedMarkdown.electron |
| 168 | 任务清单使用只读状态复选框 | 本轮 | renderedMarkdown.electron |
| 169 | 双向文字保留正文方向，内联代码按从左到右排列 | 本轮 | renderedMarkdown.electron |
| 170 | 表格复制保留 Markdown 对齐和管道符转义 | 本轮 | renderedMarkdown.electron |
| 171 | 流式代码围栏闭合后启用代码格式 | 本轮 | renderedMarkdown.electron |
| 172 | 代码围栏识别较长结束符及 CRLF 换行 | 本轮 | renderedMarkdown.electron |
| 173 | 后续流入链接定义时补上先前的引用链接 | 本轮 | renderedMarkdown.electron |
| 174 | 流式路径在词边界出现后才变为链接 | 本轮 | renderedMarkdown.electron |
| 175 | 代码块支持围栏标题和文件链接 | 本轮 | renderedMarkdown.electron |
| 176 | 代码块可按需换行 | 本轮 | renderedMarkdown.electron |
| 177 | 代码复制保留空白，并在剪贴板不可用时回退 | 本轮 | renderedMarkdown.electron |
| 178 | 链接解析支持无扩展名文件和点文件 | 本轮 | conversationLinks.test |
| 179 | 文件位置语法支持行列和行范围 | 本轮 | conversationLinks.test |
| 180 | 打开编码文件名时还原路径 | 本轮 | conversationLinks.test |
| 181 | 本机 file 与本地 sandbox 链接接入同一个文件入口 | 本轮 | conversationLinks.test |


## 会话快速切换与标签

[侧栏和并排会话](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/thread-sidebar.md) · [会话搜索](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/client-runtime/src/state/threadSearch.ts) · [搜索入口](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/keybindings.md#find) · [快速导航源码](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/CommandPaletteThreadItems.tsx) · [标签源码](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/RightPanelTabs.tsx)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 182 | 最近会话可直接选择 | 已有 | ConversationSearch |
| 183 | 跨会话搜索包含历史消息 | 已有 | session.search |
| 184 | 消息深链可以打开原会话和消息 | 已有 | CONV-08 |
| 185 | 同名文件在不同会话标签内独立 | 已有 | CONV-MULTI |
| 186 | 切换草稿和已有会话保留各自输入 | 已有 | CONV-MULTI |
| 187 | 会话重命名与归档入口 | 已有 | StandaloneSessionActions |
| 188 | 会话等待答复、运行、未读的状态标识 | 已有 | ConversationArtifacts |
| 189 | 把独立会话弹出成专用窗口 | 待适配 | 依赖多窗口生命周期 |
| 190 | 从现有回答启动隔离的临时侧聊 | 待适配 | 依赖线程关系与上下文注入 |
| 191 | 常用会话先显示置顶，再显示最近打开的会话 | 本轮 | conversationNavigation.electron |
| 192 | 标题搜索按完全匹配、前缀匹配和包含匹配排序 | 本轮 | conversationNavigation.electron |
| 193 | 离线时仍可查找缓存中的会话标题 | 本轮 | conversationNavigation.electron |
| 194 | 粘贴纯会话 ID 时直接导航 | 本轮 | conversationNavigation.electron |
| 195 | 粘贴带消息位置的链接直达目标 | 本轮 | conversationNavigation.electron |
| 196 | 结果中的标题和消息分别成组 | 本轮 | conversationNavigation.electron |
| 197 | 结果显示所属工作区和 Todo | 本轮 | conversationNavigation.electron |
| 198 | 搜索结果标出匹配词 | 本轮 | conversationNavigation.electron |
| 199 | 远端结果回来后保留当前高亮项 | 本轮 | conversationNavigation.electron |
| 200 | 丢弃已经过期的查询、连接和范围响应 | 本轮 | useConversationMessageSearch |
| 201 | 拼音输入组合未结束时不发起检索请求 | 本轮 | conversationNavigation.electron |
| 202 | 检索失败可以在原面板重试 | 本轮 | conversationNavigation.electron |
| 203 | 关闭搜索面板后回到触发位置 | 本轮 | conversationNavigation.electron |
| 204 | 标签条只占一个 Tab 焦点 | 本轮 | conversationNavigation.electron |
| 205 | 左右键循环移动焦点并支持从右向左书写 | 本轮 | conversationNavigation.electron |
| 206 | Home、End 移到首尾，Enter 或空格才激活 | 本轮 | conversationNavigation.electron |
| 207 | 键盘删除和中键关闭遵循标签的关闭权限 | 本轮 | conversationNavigation.electron |
| 208 | 关闭当前标签后焦点和选中项移到相邻标签 | 本轮 | conversationTabs.test |
| 209 | 后台更新会话时合并重复标签并保留可用邻居 | 本轮 | conversationTabs.test |

## 运行时、模型与项目设置

[模型默认值](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/composer.md#custom-models-and-defaults) · [权限](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/permission-modes.md) · [交接内容](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/docs/user/portable-handoffs.md) · [搜索匹配](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/client-runtime/src/modelSearch.ts) · [选择器按键](https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/modelPickerKeys.ts)

| 项 | 行为 | 现状 | Agenta 证据或依赖 |
| --- | --- | --- | --- |
| 210 | 模型目录来自真正运行时能力 | 已有 | runtime.conversationCatalog |
| 211 | 显示运行时可用的思考强度 | 已有 | conversation.electron |
| 212 | 在明确的项目和 Agent 范围记住模型选择 | 已有 | CONV-CODEX-PERMISSION-NEXT-TURN |
| 213 | Agent 默认 Antigravity 审批模式 | 已有 | COMPOSER-ANTIGRAVITY-AGENT-DEFAULT |
| 214 | 新会话手选的审批模式优先 | 已有 | COMPOSER-ANTIGRAVITY-AGENT-DEFAULT |
| 215 | Antigravity Auto 不可用时回退需审批 | 已有 | agenta-runtime ACP 测试 |
| 216 | 同一运行时调整模型沿用原生会话 | 已有 | configureSessionTarget |
| 217 | 跨运行时交接消息、附件名和执行目录 | 已有 | conversation_provider |
| 218 | 项目工作目录和独立 Git worktree 启动方式 | 已有 | session.checkout |
| 219 | 守护进程重启时能接回未结束的 Codex 回合 | 已有 | conversationRecovery |
| 220 | 对跨运行时交接附带工具输出和终端活跃上下文 | 待适配 | 依赖执行记录选取与预算 |
| 221 | 单会话多 Git 仓库的变更导航 | 待适配 | 依赖 Agenta 工作区结构 |
| 222 | 同一查询可同时匹配运行时、提供方和模型名称 | 本轮 | modelFavorites.test |
| 223 | 模型搜索统一大小写、Unicode 和常见分隔符 | 本轮 | modelFavorites.test |
| 224 | 精确模型 ID 和完整名称优先于部分匹配 | 本轮 | modelFavorites.test |
| 225 | 部分模型目录返回时保留原有收藏 | 本轮 | composerModelPicker.electron |
| 226 | 缺失的收藏仍占原本的数字快捷位，可单独取消 | 本轮 | composerModelPicker.electron |
| 227 | 目录恢复后收藏重新可选 | 本轮 | composerModelPicker.electron |
| 228 | 使用运行时和模型 ID 保留键盘高亮 | 本轮 | composerModelPicker.electron |
| 229 | 在禁用模型和目录刷新之间正确恢复焦点 | 本轮 | composerModelPicker.electron |
| 230 | 模型选中后可用向右方向键进入思考强度 | 本轮 | composerModelPicker.electron |
| 231 | 模型暂时缺失时保留名称、限制不适用的操作 | 本轮 | composerModelPicker.electron |
| 232 | 旧 DSH 模型 ID 只有在提供方范围可唯一匹配时自动识别 | 本轮 | modelFavorites.test |
| 233 | Codex 快速选项失效时可切回标准设置 | 本轮 | composerModelPicker.electron |


## 验证入口

- 提问与答复用 `questions.electron.cjs`、`agentad` 的 handoff 测试和 MCP stdio 测试核验。
- 查找、队列和滚动位置用 `conversation.electron.cjs` 核验。
- 专项 Electron 用例覆盖输入、Diff、Markdown、会话导航及模型选择。
- 关系图和创建 Todo 走真实组件入口，分别由 `todoDetail`、`spaceFlows` 和 `personalProjects` 核验。
