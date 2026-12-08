import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { test } from "node:test";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { ConfigReadiness } from "../server/config-readiness.ts";
import { NodeGateway } from "../server/gateway.ts";
import { createProvider } from "../server/provider.ts";
import { RequestTelemetry } from "../server/telemetry.ts";
import { ThinkingPolicy } from "../server/thinking-policy.ts";
import { PluginSettingsSchema } from "../shared/contracts.ts";

test("the real ACP adapter discovers, opens, rejects a removed restored model and reopens explicitly", { timeout: 10_000 }, async (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), "agy-acp-test-"));
  let settings = PluginSettingsSchema.parse({});
  const config = new ConfigReadiness({ homeDir, env: {}, getSettings: () => settings });
  const thinking = new ThinkingPolicy(() => settings);
  const telemetry = new RequestTelemetry({ sink: { info() {}, error() {} } });
  const gateway = new NodeGateway({ config, thinking, telemetry, transport: {
    async send() { throw new Error("An ACP lifecycle test must not call the upstream"); },
  } });
  const provider = createProvider({ config, thinking, telemetry, gateway });
  context.after(async () => {
    await provider.close();
    await gateway.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  const connection = await provider.connect({
    versions: [1], capabilities: ["session.persistence", "session.configure", "prompt.message"],
    launch: { command: process.execPath, args: [fileURLToPath(new URL("fixtures/acp-agent.mjs", import.meta.url))], env: {} },
  });
  const events: ProviderEvent[] = [];
  const waiters = new Set<() => void>();
  connection.onEvent((event) => {
    events.push(event);
    for (const notify of waiters) notify();
  });
  const dispatch = async (input: ProviderInput, predicate: (event: ProviderEvent) => boolean) => {
    const start = events.length;
    const result = new Promise<ProviderEvent>((resolve, reject) => {
      const check = () => {
        const event = events.slice(start).find(predicate);
        if (event) {
          waiters.delete(check);
          resolve(event);
        }
      };
      waiters.add(check);
      void connection.send(input).catch((error: unknown) => { waiters.delete(check); reject(error); });
    });
    return result;
  };
  const catalog = await dispatch({ type: "catalog", requestId: "catalog" }, (event) => event.type === "catalog");
  assert.equal(catalog.type, "catalog");
  assert.deepEqual(catalog.catalog.models.map((model) => model.id), ["gemini-4-neon", "gemini-4-carbon"]);
  const sessionConfig = { cwd: homeDir, env: {}, mcpServers: {}, settings: {}, persist: false };
  const opened = await dispatch({ type: "session.open", requestId: "open", sessionId: "old", history: "skip", config: sessionConfig }, (event) => event.type === "session.ready" || event.type === "request.failed");
  assert.equal(opened.type, "session.ready");
  const firstConfig = events.find((event) => event.type === "session.config" && event.sessionId === "old");
  assert.equal(firstConfig?.type, "session.config");
  assert.equal(firstConfig.config.thinkingOption, "high");
  const nativeSession = events.find((event) => event.type === "session.opened" && event.sessionId === "old");
  assert.equal(nativeSession?.type, "session.opened");
  assert.ok(nativeSession.persistence);

  settings = PluginSettingsSchema.parse({ models: [{ id: "custom", label: "Custom", thinkingLevels: ["low"] }] });
  assert.equal(thinking.effectiveLevel("old", "gemini-4-neon"), "high");
  const refreshed = await dispatch({ type: "catalog", requestId: "refresh" }, (event) => event.type === "catalog" && event.requestId === "refresh");
  assert.equal(refreshed.type, "catalog");
  assert.deepEqual(refreshed.catalog.models.map((model) => model.id), ["custom"]);
  const restored = await dispatch({
    type: "session.open", requestId: "restore", sessionId: "restored", history: "skip", config: sessionConfig,
    persistence: nativeSession.persistence,
  }, (event) => event.type === "request.failed" && event.requestId === "restore" || event.type === "session.ready" && event.sessionId === "restored");
  assert.equal(restored.type, "request.failed");
  assert.match(restored.error.message, /Select a configured model and reopen/);
  const reopened = await dispatch({
    type: "session.open", requestId: "reopen", sessionId: "restored", history: "skip", config: { ...sessionConfig, model: "custom" }, persistence: nativeSession.persistence,
  }, (event) => event.type === "request.failed" && event.requestId === "reopen" || event.type === "session.ready" && event.sessionId === "restored");
  assert.equal(reopened.type, "session.ready");
  assert.equal(thinking.effectiveLevel("restored", "custom"), "low");
});
