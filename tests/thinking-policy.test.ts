import assert from "node:assert/strict";
import { test } from "node:test";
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
