import { useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ComposerModelPicker } from "../src/components/ComposerModelPicker";
import { resolveRuntimeModels, saveFavoriteModels, type FavoriteModelRef } from "../src/lib/model-favorites";
import type { ModelInfo, RuntimeInfo } from "../src/protocol";
import "../src/styles.css";
import "../src/theme.css";
import "../src/styles/t3-chat.css";

type PickerProps = ComponentProps<typeof ComposerModelPicker>;

function model(id: string, name: string, efforts: string[] = [], codexFast = false): ModelInfo {
  return { id, name, efforts, codexFast, description: "", defaultEffort: efforts[0], isDefault: false };
}

function runtime(kind: RuntimeInfo["kind"], name: string, models: ModelInfo[]): RuntimeInfo {
  return {
    kind, name, models, available: true, adapterReady: true, loggedIn: true,
    path: null, version: null, detail: "",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: true, plan: true, mcp: true, images: true },
  };
}

const dshId = '["aicolate","deepseek-ai/deepseek-v41-flash-1017-online"]';
const runtimes = [
  runtime("codex", "Codex", [
    model("nova-plus", "Nova Plus", ["low", "high"], true),
    model("nova", "Nova", ["medium"]),
    model("minimal", "Minimal"),
  ]),
  runtime("antigravity", "Antigravity", [model("nova", "Nova Gemini", ["high"])]),
  runtime("dsh", "DeepSeek Harness", [model(dshId, "maas-4.1-flash", ["max"])]),
];
const models = resolveRuntimeModels(runtimes);
const permissions = [
  {
    value: "on-request", label: "Ask first", icon: () => null,
    description: "Requires approval before executing commands, editing files or accessing resources outside the current workspace.",
  },
  { value: "read-only", label: "Read only", description: "Read-only access", icon: () => null },
  { value: "full-access", label: "Full access", description: "Disallowed by policy", icon: () => null, disabled: true },
];
const calls: Parameters<PickerProps["onSelectTarget"]>[0][] = [];
const saves: Parameters<NonNullable<PickerProps["onSaveWorkspaceDefault"]>>[] = [];
const permissionCalls: string[] = [];
const anchor = document.createElement("button");
anchor.textContent = "Open model picker";
anchor.style.cssText = "position: fixed; right: 16px; bottom: 16px";
document.body.append(anchor);
const root = createRoot(document.getElementById("root")!);
let mount = 0;
let options: Partial<PickerProps> = {};

function Fixture() {
  const [open, setOpen] = useState(true);
  return open ? (
    <ComposerModelPicker
      anchor={anchor}
      models={models}
      runtimes={runtimes}
      activeRuntime="codex"
      activeModelId="nova-plus"
      activeEffort="high"
      isSession
      sessionRuntime="codex"
      hasWorkspace
      permissionOptions={permissions}
      onSelectPermission={(value) => permissionCalls.push(value)}
      onSelectTarget={(target) => calls.push(target)}
      onSaveWorkspaceDefault={(...args) => saves.push(args)}
      onClose={() => setOpen(false)}
      {...options}
    />
  ) : null;
}

function render() {
  flushSync(() => root.render(<Fixture key={mount} />));
}

Object.assign(window, {
  modelPickerFixture: {
    models, runtimes, dshId, calls, saves, permissionCalls,
    reset(next: Partial<PickerProps> = {}, favorites: FavoriteModelRef[] = []) {
      options = next;
      calls.length = saves.length = permissionCalls.length = 0;
      saveFavoriteModels(favorites);
      mount += 1;
      render();
    },
    update(next: Partial<PickerProps>) {
      options = { ...options, ...next };
      render();
    },
    reopen() {
      mount += 1;
      render();
    },
  },
});
