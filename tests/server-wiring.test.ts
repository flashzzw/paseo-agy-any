import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginRpcContract, PluginSubscriptionContract, SubscriptionEvent } from "@getpaseo/plugin";
import type { PluginServerContext, PluginSettingsState, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { ZodType, output as ZodOutput } from "zod";
import contribute from "../index.server.ts";
import { NodeGateway } from "../server/gateway.ts";
import {
  clearKeyRpc,
  clearTracesRpc,
  diagnosticsSubscription,
  getDiagnosticsRpc,
  PluginSettingsSchema,
  pluginSettings,
  PROVIDER_ID,
  saveKeyRpc,
  testConnectionRpc,
  type PluginSettingsValues,
} from "../shared/contracts.ts";

type SettingsState = PluginSettingsState<typeof PluginSettingsSchema>;
type SettingsListener = (state: SettingsState) => void | Promise<void>;
type DiagnosticsEvent = SubscriptionEvent<typeof diagnosticsSubscription>;

function serverFixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "agy-server-wiring-test-"));
  const defaults = PluginSettingsSchema.parse({
    agyPath: join(directory, "missing-agy"),
    keyFilePath: join(directory, "anyrouter.key"),
  });
  let resolveInitial!: (state: SettingsState) => void;
  const initial = new Promise<SettingsState>((resolve) => { resolveInitial = resolve; });
  const settingsListeners = new Set<SettingsListener>();
  const rpcHandlers = new Map<PluginRpcContract, (input: unknown) => Promise<unknown>>();
  const subscriptionHandlers = new Map<PluginSubscriptionContract, (input: unknown, context: PluginSubscriptionContext) => void | Promise<void>>();
  const providers: ProviderRegistration[] = [];
  const unsubscribeSettings = context.mock.fn((listener: SettingsListener) => { settingsListeners.delete(listener); });
  const unexpected = () => { throw new Error("Unexpected plugin registration"); };
  const paseo = {} as PluginSubscriptionContext["paseo"];
  const server: PluginServerContext = {
    registerSettings(definition) {
      assert.equal(definition, pluginSettings);
      return {
        async read() {
          const state = await initial;
          return state.status === "ready" ? { ...state, values: definition.schema.parse(state.values) } : state;
        },
        subscribe(listener) {
          const receive: SettingsListener = (state) => listener(
            state.status === "ready" ? { ...state, values: definition.schema.parse(state.values) } : state,
          );
          settingsListeners.add(receive);
          return () => { unsubscribeSettings(receive); };
        },
      };
    },
    handle(contract, handler) {
      if ("output" in contract) {
        rpcHandlers.set(contract, async (input) => handler(contract.input.parse(input), {
          paseo, push: unexpected, signal: new AbortController().signal,
        }));
      } else {
        subscriptionHandlers.set(contract, async (input, runtime) => { await handler(contract.input.parse(input), runtime); });
      }
    },
    registerProvider(provider) { providers.push(provider); },
    registerUsageSource: unexpected,
    registerWorktreeManager: unexpected,
    registerTunnelProvider: unexpected,
    addHook: unexpected,
    before: unexpected,
    on: unexpected,
    notifications: { send: unexpected },
  };
  const dispose = contribute(server);
  let disposed = false;
  async function cleanup() {
    if (disposed) return;
    disposed = true;
    await dispose();
  }
  context.after(async () => {
    try {
      await cleanup();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const ready = (overrides: Partial<PluginSettingsValues> = {}): SettingsState => ({
    status: "ready", revision: "fixture-revision", values: PluginSettingsSchema.parse({ ...defaults, ...overrides }),
  });
  return {
    directory, defaults, resolveInitial, ready, providers, cleanup, unsubscribeSettings, settingsListeners, rpcHandlers, subscriptionHandlers,
    async publish(state: SettingsState) {
      await Promise.all([...settingsListeners].map((listener) => listener(state)));
    },
    async callRpc<Input extends ZodType, Output extends ZodType>(contract: PluginRpcContract<Input, Output>, input: ZodOutput<Input>) {
      const handler = rpcHandlers.get(contract);
      assert.ok(handler, `Missing registration for ${contract.name}`);
      return contract.output.parse(await handler(input));
    },
    subscribe(signal: AbortSignal, receive: (event: DiagnosticsEvent) => void) {
      const handler = subscriptionHandlers.get(diagnosticsSubscription);
      assert.ok(handler);
      return handler({}, { paseo, signal, async push(event) { receive(diagnosticsSubscription.event.parse(event)); } });
    },
  };
}

test("contribute applies initial and updated settings, rejects invalid settings and recovers", async (context) => {
  const fixture = serverFixture(context);
  const pendingDiagnostics = fixture.callRpc(getDiagnosticsRpc, {});
  fixture.resolveInitial(fixture.ready({ defaultMode: "plan" }));
  const initial = await pendingDiagnostics;
  assert.equal(initial.resolvedPaths.agyPath, fixture.defaults.agyPath);
  assert.equal(initial.resolvedPaths.keyFilePath, fixture.defaults.keyFilePath);
  assert.deepEqual(fixture.providers.map(({ id }) => id), [PROVIDER_ID]);

  await fixture.publish({ status: "invalid", revision: "invalid", error: "fixture validation failure" });
  await assert.rejects(fixture.callRpc(getDiagnosticsRpc, {}), /agy·any settings are invalid/);
  await assert.rejects(fixture.callRpc(saveKeyRpc, { apiKey: "fixture-key" }), /agy·any settings are invalid/);
  await assert.rejects(fixture.callRpc(clearKeyRpc, {}), /agy·any settings are invalid/);
  await assert.rejects(fixture.callRpc(testConnectionRpc, {}), /agy·any settings are invalid/);

  const keyFilePath = join(fixture.directory, "updated.key");
  await fixture.publish(fixture.ready({ keyFilePath }));
  assert.equal((await fixture.callRpc(getDiagnosticsRpc, {})).keyStatus.path, keyFilePath);
});

test("a settings subscription update takes precedence over a late initial read", async (context) => {
  const fixture = serverFixture(context);
  const updatedPath = join(fixture.directory, "subscription.key");
  await fixture.publish(fixture.ready({ keyFilePath: updatedPath }));
  fixture.resolveInitial(fixture.ready());
  assert.equal((await fixture.callRpc(getDiagnosticsRpc, {})).resolvedPaths.keyFilePath, updatedPath);
});

test("registered RPCs redact the effective proxy and implement the Gateway Key File and Preflight Check", async (context) => {
  const fixture = serverFixture(context);
  fixture.resolveInitial(fixture.ready({ proxyUrl: "http://fixture-user:fixture-password@proxy.test:3128" }));
  assert.deepEqual([...fixture.rpcHandlers.keys()].map(({ name }) => name).sort(), [
    "agy-any.connection.test", "agy-any.diagnostics.get", "agy-any.key.clear", "agy-any.key.save", "agy-any.traces.clear",
  ]);
  assert.deepEqual([...fixture.subscriptionHandlers.keys()], [diagnosticsSubscription]);

  const initial = await fixture.callRpc(getDiagnosticsRpc, {});
  assert.equal(initial.resolvedPaths.effectiveProxyUrl, "http://[REDACTED]@proxy.test:3128");
  assert.equal(initial.keyStatus.configured, false);
  assert.equal(initial.readiness.available, false);

  const apiKey = "fixture-key-value";
  const saved = await fixture.callRpc(saveKeyRpc, { apiKey });
  assert.deepEqual(saved, {
    ok: true, keyStatus: { configured: true, path: fixture.defaults.keyFilePath, masked: "fixt••••alue" },
  });
  assert.equal(readFileSync(fixture.defaults.keyFilePath, "utf8"), `${apiKey}\n`);
  assert.equal((await fixture.callRpc(saveKeyRpc, { apiKey: "bad\nkey" })).ok, false);
  assert.equal((await fixture.callRpc(getDiagnosticsRpc, {})).keyStatus.configured, true);

  const alternate = join(fixture.directory, "alternate.key");
  assert.equal((await fixture.callRpc(saveKeyRpc, { apiKey, keyFilePath: alternate })).keyStatus.path, alternate);
  assert.equal((await fixture.callRpc(clearKeyRpc, { keyFilePath: alternate })).ok, true);
  assert.equal(existsSync(alternate), false);
  assert.equal(existsSync(fixture.defaults.keyFilePath), true);
  const cleared = await fixture.callRpc(clearKeyRpc, {});
  assert.equal(cleared.ok, true);
  assert.equal(cleared.keyStatus.configured, false);
  assert.equal(existsSync(fixture.defaults.keyFilePath), false);

  const preflight = await fixture.callRpc(testConnectionRpc, {});
  assert.deepEqual([preflight.ok, preflight.agy.ok, preflight.key.ok, preflight.upstream.ok], [false, false, false, false]);
  assert.equal(preflight.upstream.summary, "Skipped upstream probe");
});

test("diagnostics subscriptions push initial and changed snapshots until aborted", async (context) => {
  const fixture = serverFixture(context);
  fixture.resolveInitial(fixture.ready());
  const controller = new AbortController();
  context.after(() => controller.abort());
  const events: DiagnosticsEvent[] = [];
  await fixture.subscribe(controller.signal, (event) => events.push(event));
  const emptySnapshot: DiagnosticsEvent = { activeRequests: [], recentTraces: [] };
  assert.deepEqual(events, [emptySnapshot]);

  assert.deepEqual(await fixture.callRpc(clearTracesRpc, {}), { cleared: 0 });
  assert.deepEqual(events, [emptySnapshot, emptySnapshot]);
  controller.abort();
  await fixture.callRpc(clearTracesRpc, {});
  assert.equal(events.length, 2);

  await fixture.subscribe(controller.signal, (event) => events.push(event));
  await fixture.callRpc(clearTracesRpc, {});
  assert.equal(events.length, 2);
});

test("unloading unsubscribes from settings and closes the gateway and provider", async (context) => {
  const gatewayClose = context.mock.method(NodeGateway.prototype, "close");
  const fixture = serverFixture(context);
  fixture.resolveInitial(fixture.ready());
  const [provider] = fixture.providers;
  assert.ok("close" in provider && typeof provider.close === "function");
  const providerClose = context.mock.method(provider as ProviderRegistration & { close(): Promise<void> }, "close");
  assert.equal(fixture.settingsListeners.size, 1);

  await fixture.cleanup();
  assert.equal(fixture.unsubscribeSettings.mock.callCount(), 1);
  assert.equal(fixture.settingsListeners.size, 0);
  assert.equal(gatewayClose.mock.callCount(), 1);
  assert.equal(providerClose.mock.callCount(), 1);
});
