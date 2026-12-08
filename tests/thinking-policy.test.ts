import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcpConfigureContext } from "@getpaseo/plugin/server/acp";
import type { ProviderConfigState } from "@getpaseo/plugin/server/provider";
import { PluginSettingsSchema } from "../shared/contracts.ts";
import { ThinkingPolicy } from "../server/thinking-policy.ts";

test("model switches clamp effective thinking while restoring the user's xhigh preference", () => {
  const policy = new ThinkingPolicy(() => PluginSettingsSchema.parse({}));
  policy.setSessionModel("session", "gemini-4-neon");
  assert.equal(policy.setPreferredLevel("session", "xhigh").ok, true);
  assert.equal(policy.effectiveLevel("session"), "xhigh");
  policy.setSessionModel("session", "gemini-4-carbon");
  assert.equal(policy.effectiveLevel("session"), "high");
  policy.setSessionModel("session", "gemini-4-neon");
  assert.equal(policy.effectiveLevel("session"), "xhigh");
});

test("a running turn freezes the level while the next turn uses pending edits", () => {
  const policy = new ThinkingPolicy(() => PluginSettingsSchema.parse({}));
  policy.setPreferredLevel("first", "xhigh");
  assert.equal(policy.beginTurn("first"), "xhigh");
  policy.setPreferredLevel("first", "low");
  assert.equal(policy.effectiveLevel("first"), "xhigh");
  assert.equal(policy.effectiveLevel("other"), "high");
  policy.endTurn("first");
  assert.equal(policy.beginTurn("first"), "low");
  policy.endTurn("first");
  policy.releaseSession("first");
  assert.equal(policy.effectiveLevel("first"), "high");
});

test("unsupported levels fail and custom models expose only configured choices", () => {
  const policy = new ThinkingPolicy(() => PluginSettingsSchema.parse({ defaultThinkingLevel: "xhigh", models: [{ id: "custom", label: "Custom", thinkingLevels: ["low", "medium"] }] }));
  policy.setSessionModel("session", "custom");
  assert.deepEqual(policy.thinkingOptionsForModel("custom").map((option) => option.id), ["low", "medium"]);
  assert.equal(policy.effectiveLevel("session"), "medium");
  assert.equal(policy.setPreferredLevel("session", "xhigh").ok, false);
  assert.equal(policy.setPreferredLevel("session", "bogus").ok, false);
  assert.equal(policy.setPreferredLevel("session", "low").ok, true);
  assert.equal(policy.effectiveLevel("session"), "low");
});

test("global capability edits cannot change a running turn or its existing session", () => {
  let config = PluginSettingsSchema.parse({ defaultThinkingLevel: "xhigh" });
  const policy = new ThinkingPolicy(() => config);
  assert.equal(policy.beginTurn("existing"), "xhigh");
  config = PluginSettingsSchema.parse({ models: [{ id: "gemini-4-neon", label: "Updated", thinkingLevels: ["low", "high"] }] });
  assert.equal(policy.effectiveLevel("existing"), "xhigh");
  policy.endTurn("existing");
  assert.equal(policy.beginTurn("existing"), "xhigh");
  assert.equal(policy.beginTurn("new"), "high");
  policy.releaseSession("existing");
  assert.equal(policy.beginTurn("existing"), "high");
});

test("unknown models never inherit every thinking capability", () => {
  const policy = new ThinkingPolicy(() => PluginSettingsSchema.parse({}));
  assert.deepEqual(policy.thinkingOptionsForModel("removed"), []);
  assert.throws(() => policy.setSessionModel("session", "removed"), /model.*unavailable/i);
});

test("session config presentation keeps its own labels and capabilities after global deletion", () => {
  const original = PluginSettingsSchema.parse({ defaultThinkingLevel: "xhigh" });
  let config = original;
  const policy = new ThinkingPolicy(() => config);
  policy.openSession("old", original, "gemini-4-neon");
  const transformer = policy.createAcpTransformer();
  const snapshot: ProviderConfigState = {
    model: "gemini-4-neon", modes: [], thinkingOptions: [],
    models: [{ id: "gemini-4-neon", label: "ACP label" }, { id: "unknown", label: "Unconfigured" }],
  };
  config = PluginSettingsSchema.parse({ models: [{ id: "custom", label: "New model", thinkingLevels: ["low"] }] });
  original.models[0].thinkingLevels.splice(0);
  const presented = transformer.config!(snapshot, { sessionId: "old" });
  assert.equal(presented.models[0].label, "Gemini 4 Neon");
  assert.equal(presented.models.length, 1);
  assert.deepEqual(presented.thinkingOptions.map((option) => option.id), ["low", "medium", "high", "xhigh"]);
  assert.equal(policy.effectiveLevel("old", "gemini-4-neon"), "xhigh");
  policy.openSession("new");
  assert.equal(policy.effectiveLevel("new", "custom"), "low");
  assert.throws(() => policy.effectiveLevel("new", "gemini-4-neon"), /model.*unavailable/i);
  assert.throws(() => transformer.config!(snapshot, { sessionId: "new" }), /Select a configured model and reopen/);
});

test("thinking reset uses the session default and failed native model changes preserve selection", async () => {
  let config = PluginSettingsSchema.parse({ defaultThinkingLevel: "xhigh" });
  const policy = new ThinkingPolicy(() => config);
  policy.openSession("session");
  const transformer = policy.createAcpTransformer();
  const context: AcpConfigureContext = {
    sessionId: "session", config: { async read() { return {}; }, async set() {} },
    async request() { return null; }, catalog() { return { models: [], modes: [] }; },
    async apply() { throw new Error("Native switch failed"); },
  };
  config = PluginSettingsSchema.parse({ defaultThinkingLevel: "low" });
  policy.setPreferredLevel("session", "medium");
  await transformer.configure!({ target: "thinking", value: null }, context);
  assert.equal(policy.effectiveLevel("session"), "xhigh");
  await assert.rejects(transformer.configure!({ target: "model", value: "gemini-4-carbon" }, context), /Native switch failed/);
  assert.equal(policy.effectiveLevel("session"), "xhigh");
  await assert.rejects(transformer.configure!({ target: "model", value: "unknown" }, context), /model.*unavailable/i);
  await transformer.configure!({ target: "model", value: "gemini-4-carbon" }, { ...context, async apply() {} });
  assert.equal(policy.effectiveLevel("session"), "high");
});

test("catalog discovery uses one capability snapshot and gives unknown models no options", async () => {
  let config = PluginSettingsSchema.parse({ defaultThinkingLevel: "xhigh" });
  const policy = new ThinkingPolicy(() => config);
  const transformer = policy.createAcpTransformer(config);
  config.models[0].label = "Later edit";
  config = PluginSettingsSchema.parse({ defaultThinkingLevel: "low" });
  const catalog = await transformer.discover!({ models: [{ id: "gemini-4-neon", label: "Native" }, { id: "unknown", label: "Unknown" }], modes: [] }, {
    sessionId: "catalog", config: { async read() { return {}; }, async set() {} }, async request() { return null; },
  });
  assert.deepEqual(catalog.models.map((model) => [model.id, model.label]), [["gemini-4-neon", "Gemini 4 Neon"]]);
  assert.equal(catalog.defaultThinkingOption, "xhigh");
  assert.deepEqual(policy.decorateModel({ id: "unknown", label: "Unknown" }).thinkingOptions, []);
  assert.equal(policy.decorateModel({ id: "unknown", label: "Unknown" }).defaultThinkingOptionId, undefined);
});
