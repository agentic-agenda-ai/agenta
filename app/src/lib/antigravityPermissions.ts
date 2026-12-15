import type { AntigravityPermissionMode, DshPermissionMode } from "../protocol";

export const antigravityPermissionModes = [
  { value: "default", name: "需审批", description: "执行命令和修改文件前询问。" },
  { value: "accept-edits", name: "自动接受编辑", description: "自动批准编辑，其他操作前询问。" },
  { value: "auto", name: "自动", description: "支持此模式的提供方会自动批准常规操作，其他提供方仍会询问。" },
  { value: "full-access", name: "完全访问", description: "在 Agent 和小组允许的权限内自动处理工具审批。" },
] as const satisfies readonly { value: AntigravityPermissionMode; name: string; description: string }[];

export const dshPermissionModes = [
  { value: "default", name: "需审批", description: "执行命令和修改文件前询问。" },
  { value: "accept-edits", name: "自动接受编辑", description: "自动批准编辑，其他操作前询问。" },
  { value: "full-access", name: "完全访问", description: "在 Agent 和小组允许的权限内自动处理工具审批。" },
] as const satisfies readonly { value: DshPermissionMode; name: string; description: string }[];
