import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configuredEffort,
  decodeModelIdentity,
  loadFavoriteModels,
  matchesModel,
  mergeCustomModels,
  normalizeEffort,
  pickEffortForModel,
  resolveModelChoice,
  resolveRuntimeModels,
  runtimesForAccount,
  saveFavoriteModels,
  searchModelChoices,
  toggleFavoriteModel,
} from "../src/lib/model-favorites.ts";

const sampleRuntimes = [
  {
    kind: "codex",
    name: "Codex",
    available: true,
    loggedIn: true,
    adapterReady: true,
    path: "/opt/homebrew/bin/codex",
    version: "1.0",
    detail: "",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: true, plan: true, mcp: true, images: true },
    models: [
      { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", description: "", isDefault: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "low", codexFast: true },
      { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", description: "", isDefault: false, efforts: ["low", "medium", "high"], defaultEffort: "medium", codexFast: true },
    ],
  },
  {
    kind: "antigravity",
    name: "Antigravity",
    available: true,
    loggedIn: true,
    adapterReady: true,
    path: "/usr/local/bin/antigravity",
    version: "1.0",
    detail: "",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: true, plan: false, mcp: true, images: true },
    models: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", description: "", isDefault: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", codexFast: false },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", description: "", isDefault: false, efforts: [], defaultEffort: null, codexFast: false },
    ],
  },
  {
    kind: "dsh",
    name: "DeepSeek Harness",
    available: true,
    loggedIn: true,
    adapterReady: true,
    path: "/usr/local/bin/dsh",
    version: "1.0",
    detail: "",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: true, plan: false, mcp: false, images: false },
    models: [
      { id: '["aicolate","deepseek-ai/deepseek-v41-flash-1017-online"]', name: "maas-4.1-flash", description: "", isDefault: true, efforts: ["max"], defaultEffort: "", codexFast: false },
    ],
  },
  {
    kind: "fake",
    name: "Fake Agent",
    available: false,
    loggedIn: true,
    adapterReady: false,
    path: null,
    version: "0.1",
    detail: "",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: false, plan: true, mcp: true, images: false },
    models: [
      { id: "fake-smart", name: "Fake Smart", description: "", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: null, codexFast: false },
    ],
  },
];

test("resolveRuntimeModels merges runtimes, formats Aicolate DSH labels, and includes Fake", () => {
  const models = resolveRuntimeModels(sampleRuntimes, "antigravity", [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  ]);
  assert.equal(models.length, 7);
  const dsh = models.find((m) => m.runtime === "dsh");
  assert.equal(dsh?.name, "DeepSeek-V4.1-Flash");
  assert.equal(dsh?.provider, "aicolate");
  assert.equal(dsh?.defaultEffort, undefined);
  assert.ok(models.some((m) => m.runtime === "fake" && m.id === "fake-smart"));
  assert.ok(models.some((m) => m.runtime === "antigravity" && m.id === "claude-opus-5-5"));
  assert.deepEqual(decodeModelIdentity("dsh", '["deepseek-account","deepseek-v4-pro"]'), {
    provider: "deepseek-account",
    model: "deepseek-v4-pro",
  });
});

test("pickEffortForModel respects preferred, falls back to defaultEffort, then first effort", () => {
  assert.equal(normalizeEffort("  "), undefined);
  const codex = { efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" };
  assert.equal(pickEffortForModel(codex, "xhigh"), "xhigh");
  assert.equal(pickEffortForModel(codex, "ultra"), "medium");
  assert.equal(pickEffortForModel({ efforts: ["max"], defaultEffort: "" }, "low"), "max");
  assert.equal(pickEffortForModel({ efforts: [], defaultEffort: undefined }, "high"), undefined);
});

test("configuredEffort preserves granular reasoningEffort such as xhigh over coarse bucket effort", () => {
  const agent = {
    runtime: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    reasoningEffort: "xhigh",
  };
  assert.equal(configuredEffort(agent), "xhigh");
  assert.equal(configuredEffort({ effort: "high", reasoningEffort: "  " }), "high");
  assert.equal(configuredEffort(undefined), undefined);
  const neon = sampleRuntimes[1].models[0];
  assert.equal(pickEffortForModel(neon, configuredEffort(agent)), "xhigh");
});

test("ACP's live effort choices apply only to its reported model", () => {
  const modelId = "claude-opus-5-5";
  const models = resolveRuntimeModels(sampleRuntimes, "antigravity", [{ id: modelId, name: "Claude Opus 5.5" }], {
    modelId, efforts: ["lite", "deep"], currentValue: "lite",
  });
  assert.deepEqual(models.find((model) => model.id === modelId)?.efforts, ["lite", "deep"]);
  assert.equal(models.find((model) => model.id === modelId)?.defaultEffort, "lite");
  assert.deepEqual(models.find((model) => model.id === "gemini-4-neon")?.efforts, ["low", "medium", "high", "xhigh"]);
});

test("ACP's empty live effort choices clear stale catalog efforts for the active model", () => {
  const models = resolveRuntimeModels(sampleRuntimes, "antigravity", [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  ], {
    modelId: "gemini-4-neon", efforts: [], currentValue: undefined,
  });
  const cleared = models.find((model) => model.id === "gemini-4-neon");
  assert.deepEqual(cleared?.efforts, []);
  assert.equal(cleared?.defaultEffort, undefined);
});

test("favorite models seed, toggle, and persist in storage", () => {
  const models = resolveRuntimeModels(sampleRuntimes);
  const store = new Map();
  const storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
  const seeded = loadFavoriteModels(models, storage);
  assert.ok(seeded.some((entry) => entry.runtime === "codex" && entry.modelId === "gpt-6.2-sol"));
  assert.ok(seeded.some((entry) => entry.runtime === "antigravity"));
  assert.ok(seeded.some((entry) => entry.runtime === "dsh"));

  const toggledOff = toggleFavoriteModel(seeded, { runtime: "codex", modelId: "gpt-6.2-sol" });
  assert.equal(toggledOff.some((entry) => entry.modelId === "gpt-6.2-sol"), false);

  const toggledOn = toggleFavoriteModel(toggledOff, { runtime: "fake", modelId: "fake-smart" });
  saveFavoriteModels(toggledOn, storage);
  const reloaded = loadFavoriteModels(models, storage);
  assert.deepEqual(reloaded, toggledOn);
  saveFavoriteModels([], storage, "work");
  assert.deepEqual(loadFavoriteModels(models, storage, "work"), []);
  assert.deepEqual(loadFavoriteModels(models, storage), toggledOn);
});

test("model search accepts punctuation variants, multi-field queries and full-width input", () => {
  for (const query of ["GPT 6.3", "gpt63 astra", "ＧＰＴ６．３", "codex astra"]) {
    assert.ok(matchesModel(query, "gpt-6.3-astra", "Codex"), query);
  }
  assert.equal(matchesModel("codex 6.2", "gpt-6.3-astra", "Codex"), false);
});

test("Claude runtime models join the unified catalog, search, and seeded favorites", () => {
  const claude = {
    kind: "claude",
    name: "Claude Code",
    available: true,
    loggedIn: true,
    adapterReady: true,
    path: "/opt/homebrew/bin/claude-agent-acp",
    version: "1.0",
    detail: "",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: true, plan: false, mcp: true, images: false },
    models: [
      { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", description: "", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", codexFast: false },
    ],
  };
  const models = resolveRuntimeModels([claude], "claude");
  assert.equal(models.length, 1);
  assert.equal(models[0].runtime, "claude");
  assert.equal(models[0].runtimeName, "Claude Code");
  assert.deepEqual(searchModelChoices(models, "Claude Code sonnet"), models);

  const store = new Map();
  const storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
  assert.deepEqual(loadFavoriteModels(models, storage), [
    { runtime: "claude", modelId: "claude-sonnet-4-5" },
  ]);

  const work = { ...sampleRuntimes[0], models: [{ ...sampleRuntimes[0].models[0], id: "internal" }] };
  const accounts = [{ id: "work", runtime: work }];
  const scoped = runtimesForAccount([sampleRuntimes[0], claude, sampleRuntimes[1]], accounts, "work");
  assert.ok(scoped.some((entry) => entry.kind === "claude"));
  assert.equal(scoped.some((entry) => entry.kind === "antigravity"), true);
});

test("an account uses only its own Codex models and keeps other runtimes available", () => {
  const work = { ...sampleRuntimes[0], models: [{ ...sampleRuntimes[0].models[0], id: "internal" }] };
  const accounts = [{ id: "work", runtime: work }];
  assert.deepEqual(runtimesForAccount(sampleRuntimes, accounts, "work"), [work, ...sampleRuntimes.slice(1)]);
  assert.deepEqual(runtimesForAccount(sampleRuntimes, accounts, "gone"), sampleRuntimes.slice(1));
  assert.equal(runtimesForAccount(sampleRuntimes, accounts, null), sampleRuntimes);
});

test("token search combines runtime, provider, raw name, and display name across fields", () => {
  const models = resolveRuntimeModels(sampleRuntimes);
  const [dsh] = models.filter((model) => model.runtime === "dsh");
  for (const query of ["FLASH Aicolate dsh", "4.1 maas flash", "deepseek ai 1017", "ＤＳＨ  flash"]) {
    assert.deepEqual(searchModelChoices(models, query), [dsh]);
  }
  assert.deepEqual(searchModelChoices(models, "codex aicolate flash"), []);
});

test("exact IDs and names rank first while equal matches retain catalog order", () => {
  const [model] = resolveRuntimeModels(sampleRuntimes);
  const prefix = { ...model, id: "cafe-pro", name: "Café Pro Plus", rawName: "Café Pro Plus" };
  const exactName = { ...model, id: "exact", name: "Café Pro", rawName: "Café Pro" };
  const sameRank = { ...prefix, id: "plus-also" };
  const asciiName = { ...exactName, name: "Cafe Pro", rawName: "Cafe Pro" };
  assert.deepEqual(searchModelChoices([sameRank, exactName, prefix], "Cafe\u0301 Pro"), [exactName, sameRank, prefix]);
  assert.deepEqual(searchModelChoices([asciiName, prefix], "cafe-pro"), [prefix, asciiName]);
});

test("active DSH aliases require an unambiguous model within the requested provider", () => {
  const [aicolate] = resolveRuntimeModels(sampleRuntimes).filter((model) => model.runtime === "dsh");
  const { model } = decodeModelIdentity(aicolate.runtime, aicolate.id);
  const other = { ...aicolate, id: JSON.stringify(["other", model]), provider: "other" };
  assert.equal(resolveModelChoice([other, aicolate], "dsh", aicolate.id), aicolate);
  assert.equal(resolveModelChoice([aicolate], "dsh", model), aicolate);
  assert.equal(resolveModelChoice([other, aicolate], "dsh", model), undefined);
  assert.equal(resolveModelChoice([other], "dsh", aicolate.id), undefined);
  assert.equal(resolveModelChoice([aicolate], "antigravity", model), undefined);
});

test("stored favorites are validated and deduplicated independently of catalog availability", () => {
  const key = "agenta.composer.favoriteModels.v1";
  const absent = { runtime: "dsh", modelId: '["provider","a:missing model"]' };
  const sameId = { ...absent, runtime: "codex" };
  const extras = Array.from({ length: 20 }, (_, index) => ({ runtime: "codex", modelId: `model-${index}` }));
  const store = new Map([[key, JSON.stringify([
    null, { runtime: "other", modelId: "unknown" }, { runtime: "dsh", modelId: "  " },
    absent, absent, sameId, ...extras,
  ])]]);
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  assert.deepEqual(loadFavoriteModels([], storage), [absent, sameId, ...extras.slice(0, 16)]);
  saveFavoriteModels([], storage);
  assert.deepEqual(loadFavoriteModels(resolveRuntimeModels(sampleRuntimes), storage), []);
});

test("runtime settings merge custom IDs per account and hide disabled profiles", () => {
  const [base] = sampleRuntimes;
  const models = mergeCustomModels([base.models[1]], [
    { id: base.models[1].id, name: "ignored" },
    { id: "org/test", name: "Custom" }, { id: "org/test" },
  ]);
  const profiles = [{ id: "profile", runtime: { ...base, models } }];
  const choices = resolveRuntimeModels(runtimesForAccount([base], profiles, "profile"));
  assert.deepEqual(choices.map((choice) => choice.id), [base.models[1].id, "org/test"]);
  assert.equal(choices[0].rawName, base.models[1].name);
  assert.equal(choices[1].rawName, "Custom");
  assert.deepEqual(mergeCustomModels(models, []), [base.models[1]]);
  assert.deepEqual(runtimesForAccount([{ ...base, enabled: false }], profiles, "profile"), []);
});
