import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnectRequest,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { ConfigReadiness, type ExecVersionAdapter } from "../server/config-readiness.ts";
import { NodeGateway } from "../server/gateway.ts";
import { createProvider } from "../server/provider.ts";
import { RequestTelemetry } from "../server/telemetry.ts";
import { ThinkingPolicy } from "../server/thinking-policy.ts";
import { PluginSettingsSchema, type PluginSettingsValues } from "../shared/contracts.ts";

const MODEL_PATH = "/v1beta/models/gemini-4-neon:generateContent";
const OPEN_REQUEST = "open-request";

function providerFixture(context: TestContext, execAdapter?: ExecVersionAdapter) {
  const homeDir = mkdtempSync(join(tmpdir(), "agy-provider-test-"));
  let settings = PluginSettingsSchema.parse({ defaultMode: "full-access" });
  const config = new ConfigReadiness({ homeDir, env: {}, execAdapter, getSettings: () => settings });
  assert.ok(config.saveApiKey("fixture-upstream-key").ok);
  let now = 0;
  const telemetry = new RequestTelemetry({ now: () => now, sink: { info() {}, error() {} } });
  const thinking = new ThinkingPolicy(() => settings);
  let markUpstreamStarted!: (signal: AbortSignal) => void;
  const upstreamStarted = new Promise<AbortSignal>((resolve) => { markUpstreamStarted = resolve; });
  const gateway = new NodeGateway({
    config, telemetry, thinking,
    transport: {
      async send({ signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(Object.assign(new Error("Request canceled"), { code: "ABORT_ERR" }));
          }, { once: true });
          markUpstreamStarted(signal);
        });
      },
    },
  });
  const acpListeners = new Set<(event: ProviderEvent) => void>();
  const acpInputs: ProviderInput[] = [];
  const acpConnects: ProviderConnectRequest[] = [];
  const acpOptions: RunAcpProviderOptions[] = [];
  const closeInner = context.mock.fn(async () => { acpListeners.clear(); });
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message"],
    async send(input) { acpInputs.push(input); },
    onEvent(listener) {
      acpListeners.add(listener);
      return () => { acpListeners.delete(listener); };
    },
    close: closeInner,
  };
  const provider = createProvider({ config, telemetry, thinking, gateway, createAcpProvider: (options) => {
    acpOptions.push(options);
    return {
      id: options.id,
      label: options.label,
      async connect(request) {
        acpConnects.push(request);
        return inner;
      },
    };
  } });
  context.after(async () => {
    try {
      await provider.close();
    } finally {
      await gateway.close();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  const emitAcp = (event: ProviderEvent) => {
    for (const listener of acpListeners) listener(event);
  };
  const open = async (connection: ProviderConnection, sessionId: string, mode?: string, selection: Partial<Pick<ProviderSessionConfig, "model" | "thinkingOption">> = {}) => {
    await connection.send({
      type: "session.open", requestId: `${OPEN_REQUEST}-${sessionId}`, sessionId, history: "skip",
      config: { cwd: homeDir, env: { SESSION_ENV: "fixture" }, mcpServers: {}, settings: {}, persist: false, mode, ...selection },
    });
    const forwarded = acpInputs.at(-1);
    assert.equal(forwarded?.type, "session.open");
    assert.equal(forwarded.sessionId, sessionId);
    return forwarded.config;
  };
  const opened = (sessionId: string) => emitAcp({
    type: "session.opened", requestId: `${OPEN_REQUEST}-${sessionId}`, sessionId,
    restoration: "core", cwd: homeDir, capabilities: ["prompt.message"],
  });
  const gatewayRequest = async (token: string, body: string) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      return await fetch(`${gateway.url}${MODEL_PATH}`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body, signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  };

  return {
    config, gateway, provider, telemetry, acpOptions, acpConnects, acpInputs, closeInner, emitAcp, open, opened,
    connect: (launch?: ProviderConnectRequest["launch"]) => provider.connect({ capabilities: ["session.metrics"], versions: [1], launch }),
    setTime(value: number) { now = value; },
    setSettings(overrides: Partial<PluginSettingsValues>) { settings = PluginSettingsSchema.parse({ ...settings, ...overrides }); },
    async gatewayAuthStatus(token: string) {
      const response = await gatewayRequest(token, "{");
      await response.arrayBuffer();
      return response.status;
    },
    async startGatewayRequest(token: string) {
      const result = gatewayRequest(token, "{}").then((response) => response, (error: unknown) => error);
      const signal = await Promise.race([
        upstreamStarted,
        result.then(() => { throw new Error("Gateway request settled before reaching the upstream"); }),
      ]);
      return { result, signal };
    },
  };
}

test("session.open injects isolated gateway credentials, profile and permission mode into ACP", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect({ command: "fixture-launcher", args: ["acp"], env: { LAUNCH_ENV: "fixture" } });
  const first = await fixture.open(connection, "first");
  const second = await fixture.open(connection, "second", "plan");
  const profileDir = fixture.config.resolvePaths().profileDir;
  const commonEnvironment = {
    GEMINI_HOME: profileDir,
    AGY_LLM_GATEWAY_MODELS: "gemini-4-neon,gemini-4-carbon",
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
    AGY_LLM_GATEWAY_URL: fixture.gateway.url,
  };
  assert.deepEqual(fixture.acpOptions[0].command, ["fixture-launcher", "acp"]);
  assert.equal(fixture.acpOptions[0].acpOptions?.autoAcceptMode?.default, true);
  assert.deepEqual(fixture.acpConnects[0].launch?.env, {
    LAUNCH_ENV: "fixture", ...commonEnvironment, AGY_LLM_GATEWAY_API_KEY: fixture.gateway.defaultToken,
  });
  assert.deepEqual(first.env, { SESSION_ENV: "fixture", ...commonEnvironment, AGY_LLM_GATEWAY_API_KEY: first.env.AGY_LLM_GATEWAY_API_KEY });
  assert.deepEqual(second.env, { SESSION_ENV: "fixture", ...commonEnvironment, AGY_LLM_GATEWAY_API_KEY: second.env.AGY_LLM_GATEWAY_API_KEY });
  assert.equal(first.mode, "full-access");
  assert.equal(second.mode, "plan");
  assert.equal(readFileSync(join(profileDir, "antigravity-acp", "settings.json"), "utf8"), "{}\n");
  assert.equal(new Set([first.env.AGY_LLM_GATEWAY_API_KEY, second.env.AGY_LLM_GATEWAY_API_KEY, fixture.gateway.defaultToken]).size, 3);
  assert.equal(await fixture.gatewayAuthStatus(first.env.AGY_LLM_GATEWAY_API_KEY), 400);
  assert.equal(await fixture.gatewayAuthStatus(second.env.AGY_LLM_GATEWAY_API_KEY), 400);
});

test("existing and reopened sessions use their own advertised model capabilities", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const oldConfig = await fixture.open(connection, "old", undefined, { model: "gemini-4-neon", thinkingOption: "xhigh" });
  fixture.opened("old");
  fixture.setSettings({ defaultMode: "plan", models: [{ id: "custom", label: "New model", thinkingLevels: ["low"] }] });
  const newConfig = await fixture.open(connection, "new");
  assert.equal(oldConfig.env.AGY_LLM_GATEWAY_MODELS, "gemini-4-neon,gemini-4-carbon");
  assert.equal(newConfig.env.AGY_LLM_GATEWAY_MODELS, "custom");
  assert.equal(oldConfig.mode, "full-access");
  assert.equal(newConfig.mode, "plan");
  const transformer = fixture.acpOptions[0].transformers![0];
  const oldSnapshot = { model: "gemini-4-neon", modes: [], thinkingOptions: [], models: [{ id: "gemini-4-neon", label: "Native" }] };
  assert.equal(transformer.config!(oldSnapshot, { sessionId: "old" }).thinkingOption, "xhigh");
  assert.equal(transformer.config!({ ...oldSnapshot, model: "custom", models: [{ id: "custom", label: "Native" }] }, { sessionId: "new" }).thinkingOption, "low");
  assert.throws(() => transformer.config!(oldSnapshot, { sessionId: "new" }), /model.*unavailable/i);
  fixture.emitAcp({ type: "session.closed", sessionId: "old" });
  assert.equal(await fixture.gatewayAuthStatus(oldConfig.env.AGY_LLM_GATEWAY_API_KEY), 401);
  const inputCount = fixture.acpInputs.length;
  await assert.rejects(fixture.open(connection, "old", undefined, { model: "gemini-4-neon" }), /Select a configured model and reopen/);
  assert.equal(fixture.acpInputs.length, inputCount);
  const reopened = await fixture.open(connection, "old", undefined, { model: "custom", thinkingOption: "low" });
  assert.equal(reopened.env.AGY_LLM_GATEWAY_MODELS, "custom");
  assert.equal(reopened.mode, "plan");
});

test("the provider adds live session metrics and appends gateway metrics to completed turns", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const sessionId = "session-with-metrics";
  await fixture.open(connection, sessionId);
  fixture.opened(sessionId);
  assert.deepEqual(connection.capabilities, ["prompt.message", "session.metrics"]);
  const opened = events.at(-1);
  assert.equal(opened?.type, "session.opened");
  assert.deepEqual(opened.capabilities, connection.capabilities);

  fixture.emitAcp({ type: "session.turn", sessionId, turnId: "turn", state: "started" });
  fixture.telemetry.beginRequest({
    requestId: "gateway-request", sessionId, model: "gemini-4-neon", action: "generateContent", thinkingLevel: "high", streaming: true,
  });
  fixture.setTime(240);
  fixture.telemetry.updatePhase("gateway-request", "headers");
  assert.deepEqual(events.at(-1), {
    type: "session.metrics", sessionId, metrics: [
      { label: "AnyRouter", value: "Waiting on AnyRouter · 240ms", tone: "default" }, { label: "Thinking", value: "high" },
    ],
  });
  fixture.setTime(525);
  fixture.telemetry.finishRequest({ requestId: "gateway-request", phase: "complete", status: 200, upstreamStatus: 200, reason: "success" });
  assert.deepEqual(events.at(-1), { type: "session.metrics", sessionId, metrics: [] });

  fixture.emitAcp({
    type: "session.turn", sessionId, turnId: "turn", state: "completed", metrics: [{ label: "ACP", value: "1 response" }],
  });
  assert.deepEqual(events.at(-1), {
    type: "session.turn", sessionId, turnId: "turn", state: "completed", metrics: [
      { label: "ACP", value: "1 response" }, { label: "AnyRouter", value: "525ms", tone: "ok" },
      { label: "Thinking", value: "high" }, { label: "HTTP", value: "200", tone: "ok" },
    ],
  });
});

test("session.interrupt cancels the active request and revokes its token when ACP retires the session", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const sessionId = "interrupt-session";
  const { env } = await fixture.open(connection, sessionId);
  fixture.opened(sessionId);
  const token = env.AGY_LLM_GATEWAY_API_KEY;
  const pending = await fixture.startGatewayRequest(token);

  const input = { type: "session.interrupt", sessionId, requestId: "interrupt" } as const;
  await connection.send(input);
  assert.deepEqual(fixture.acpInputs.at(-1), input);
  assert.equal(pending.signal.aborted, true);
  assert.ok(await pending.result instanceof Error);
  fixture.emitAcp({ type: "request.completed", requestId: input.requestId });
  assert.equal(await fixture.gatewayAuthStatus(token), 400);
  fixture.emitAcp({ type: "session.closed", sessionId });
  assert.equal(await fixture.gatewayAuthStatus(token), 401);
});

test("session.close cancels the request immediately and revokes the token when ACP closes", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const sessionId = "close-session";
  const { env } = await fixture.open(connection, sessionId);
  fixture.opened(sessionId);
  const token = env.AGY_LLM_GATEWAY_API_KEY;
  const pending = await fixture.startGatewayRequest(token);

  const input = { type: "session.close", sessionId, requestId: "close" } as const;
  await connection.send(input);
  assert.deepEqual(fixture.acpInputs.at(-1), input);
  assert.equal(pending.signal.aborted, true);
  fixture.emitAcp({ type: "session.closed", sessionId });
  assert.ok(await pending.result instanceof Error);
  assert.equal(await fixture.gatewayAuthStatus(token), 401);
});

test("a failed session.close revokes credentials and allows reopening the same session", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const sessionId = "failed-close";
  const first = await fixture.open(connection, sessionId);
  fixture.opened(sessionId);
  fixture.emitAcp({ type: "session.ready", requestId: `${OPEN_REQUEST}-${sessionId}`, sessionId });
  await connection.send({ type: "session.close", requestId: "close-failed", sessionId });
  fixture.emitAcp({ type: "request.failed", requestId: "close-failed", error: { message: "fixture close failed" } });
  assert.equal(await fixture.gatewayAuthStatus(first.env.AGY_LLM_GATEWAY_API_KEY), 401);
  const reopened = await fixture.open(connection, sessionId);
  assert.notEqual(reopened.env.AGY_LLM_GATEWAY_API_KEY, first.env.AGY_LLM_GATEWAY_API_KEY);
  assert.equal(await fixture.gatewayAuthStatus(reopened.env.AGY_LLM_GATEWAY_API_KEY), 400);
});

test("request.failed revokes the pending open token and cancels its gateway request", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const sessionId = "failed-open";
  const { env } = await fixture.open(connection, sessionId);
  const token = env.AGY_LLM_GATEWAY_API_KEY;
  const pending = await fixture.startGatewayRequest(token);

  fixture.opened(sessionId);
  fixture.emitAcp({ type: "request.failed", requestId: `${OPEN_REQUEST}-${sessionId}`, error: { message: "fixture open failed" } });
  assert.equal(pending.signal.aborted, true);
  assert.ok(await pending.result instanceof Error);
  assert.equal(await fixture.gatewayAuthStatus(token), 401);
});

test("connection.close cancels active requests, revokes all session tokens and closes ACP once", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  const first = await fixture.open(connection, "running");
  fixture.opened("running");
  const second = await fixture.open(connection, "opening");
  const pending = await fixture.startGatewayRequest(first.env.AGY_LLM_GATEWAY_API_KEY);

  await connection.close();
  assert.equal(pending.signal.aborted, true);
  assert.ok(await pending.result instanceof Error);
  assert.equal(await fixture.gatewayAuthStatus(first.env.AGY_LLM_GATEWAY_API_KEY), 401);
  assert.equal(await fixture.gatewayAuthStatus(second.env.AGY_LLM_GATEWAY_API_KEY), 401);
  await connection.close();
  assert.equal(fixture.closeInner.mock.callCount(), 1);
});

test("catalog and installation use updated default commands after a settings change", async (context) => {
  const versionChecks: { command: string; signal?: AbortSignal }[] = [];
  const fixture = providerFixture(context, async (command, _args, options) => {
    versionChecks.push({ command, signal: options?.signal });
    return { stdout: "3.1.0\n", stderr: "" };
  });
  const { provider } = fixture;
  assert.ok(provider.command && provider.getCatalogCacheKey && provider.installation?.inspect);
  const [command, ...args] = provider.command;
  const env = {};
  const previousPath = await provider.getCatalogCacheKey({ scope: "global" });
  const effectivePath = `${command}-updated`;
  fixture.setSettings({ agyPath: effectivePath });
  const newCatalogKey = await provider.getCatalogCacheKey({ scope: "global", launch: { command, args, env } });
  assert.notEqual(newCatalogKey, previousPath);
  assert.equal(newCatalogKey, await provider.getCatalogCacheKey({ scope: "global", launch: { command: effectivePath, args, env } }));

  const { signal } = new AbortController();
  assert.deepEqual(await provider.installation.inspect({ signal, launch: { command, args, env, resolved: false } }), {
    status: "installed", version: "3.1.0",
  });
  assert.deepEqual(versionChecks, [{ command: effectivePath, signal }]);
});

test("a changed AGY path reaches new sessions without replacing their outer connection", async (context) => {
  const fixture = providerFixture(context);
  const connection = await fixture.connect();
  await fixture.open(connection, "existing");
  const originalCommand = fixture.acpOptions[0].command;
  fixture.setSettings({ agyPath: "/fixture/updated-agy" });
  await fixture.open(connection, "new-runtime");
  assert.equal(fixture.acpOptions.length, 2);
  assert.notDeepEqual(fixture.acpOptions[1].command, originalCommand);
  assert.equal(fixture.acpOptions[1].command?.[0], "/fixture/updated-agy");
  assert.equal(fixture.acpConnects[1].launch?.command, "/fixture/updated-agy");
});

test("the provider catalog key is stable as unrelated host environment changes", async (context) => {
  const { provider } = providerFixture(context);
  assert.ok(provider.getCatalogCacheKey);
  const variable = "AGY_ANY_TEST_CATALOG_NOISE";
  const original = process.env[variable];
  try {
    process.env[variable] = "before";
    const baseline = await provider.getCatalogCacheKey({ scope: "global" });
    process.env[variable] = "after";
    assert.equal(await provider.getCatalogCacheKey({ scope: "global" }), baseline);
  } finally {
    if (original === undefined) delete process.env[variable];
    else process.env[variable] = original;
  }
});
