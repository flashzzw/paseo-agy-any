import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogSettingsChanged, createCatalogUpdate, type CatalogUpdateApi } from "../client/catalog-update.ts";
import { PluginSettingsSchema, type PluginSettingsValues } from "../shared/contracts.ts";

function fixture() {
  const calls: string[] = [];
  const response = {
    config: { providers: {} as Record<string, unknown> },
    acknowledged: true,
    entries: [{ provider: "agy-any", enabled: true, status: "ready" }] as Awaited<ReturnType<CatalogUpdateApi["providers"]["snapshot"]>>["entries"],
    failure: "" as "" | "config" | "refresh" | "snapshot",
  };
  const api: CatalogUpdateApi = {
    config: {
      async get() {
        calls.push("config.get");
        if (response.failure === "config") throw new Error("secret-config-value");
        return { config: response.config };
      },
    },
    providers: {
      async refresh(options) {
        assert.deepEqual(options, { providers: ["agy-any"] });
        calls.push("providers.refresh");
        if (response.failure === "refresh") throw new Error("secret-refresh-value");
        return { acknowledged: response.acknowledged, requestId: "refresh" };
      },
      async snapshot() {
        calls.push("providers.snapshot");
        if (response.failure === "snapshot") throw new Error("secret-snapshot-value");
        return { entries: response.entries, generatedAt: "2026-12-08T00:00:00Z", requestId: "snapshot" };
      },
    },
  };
  const controller = createCatalogUpdate(api);
  const defaults = PluginSettingsSchema.parse({});
  const after = PluginSettingsSchema.parse({ models: [{ id: "custom", label: "Custom", thinkingLevels: ["low"] }] });
  const write = {
    intent: "save" as const,
    before: defaults,
    after,
    async persist() { calls.push("persist"); return true; },
  };
  return { controller, api, defaults, after, calls, response, write };
}

test("catalog refresh waits for successful persistence and only targets agy-any", async () => {
  const { controller, calls, write } = fixture();
  let complete!: (saved: boolean) => void;
  const saved = new Promise<boolean>((resolve) => { complete = resolve; });
  const pending = controller.write({ ...write, persist: () => saved });
  assert.deepEqual(calls, []);
  assert.equal(controller.getSnapshot().persistence, "saving");
  complete(true);
  assert.equal(await pending, true);
  assert.deepEqual(calls, ["config.get", "providers.refresh", "providers.snapshot"]);
  assert.equal(controller.getSnapshot().persistence, "saved");
  assert.equal(controller.getSnapshot().catalog, "ready");
  assert.equal(controller.getSnapshot().busy, false);
});

const catalogChanges: Partial<PluginSettingsValues>[] = [
  { agyPath: "/custom/agy" },
  { defaultMode: "plan" },
  { defaultThinkingLevel: "low" },
  { models: [{ id: "custom", label: "Custom", thinkingLevels: ["medium"] }] },
];
for (const change of catalogChanges) {
  test(`changing ${Object.keys(change)[0]} refreshes the provider catalog`, async () => {
    const { controller, write, defaults, calls } = fixture();
    await controller.write({ ...write, after: { ...defaults, ...change } });
    assert.deepEqual(calls, ["persist", "config.get", "providers.refresh", "providers.snapshot"]);
  });
}

const unrelatedChanges: Partial<PluginSettingsValues>[] = [
  { keyFilePath: "/custom/key" },
  { upstreamBaseUrl: "https://example.invalid" },
  { proxyUrl: "http://example.invalid:8080" },
  { connectTimeoutSeconds: 20 },
  { requestTimeoutSeconds: 240 },
  { heartbeatIntervalSeconds: 5 },
  {},
];
for (const change of unrelatedChanges) {
  test(`${Object.keys(change)[0] ?? "unchanged settings"} does not refresh the catalog`, async () => {
    const { controller, write, defaults, calls } = fixture();
    await controller.write({ ...write, after: { ...defaults, ...change } });
    assert.deepEqual(calls, ["persist"]);
    assert.equal(controller.getSnapshot().catalog, "skipped");
    assert.equal(controller.getSnapshot().persistence, "saved");
  });
}

test("model display names, order and capabilities are catalog changes", () => {
  const defaults = PluginSettingsSchema.parse({});
  assert.equal(catalogSettingsChanged(defaults, structuredClone(defaults)), false);
  const renamed = structuredClone(defaults);
  renamed.models[0]!.label = "Renamed";
  assert.equal(catalogSettingsChanged(defaults, renamed), true);
  const reordered = structuredClone(defaults);
  reordered.models.reverse();
  assert.equal(catalogSettingsChanged(defaults, reordered), true);
  const restricted = structuredClone(defaults);
  restricted.models[0]!.thinkingLevels = ["low"];
  assert.equal(catalogSettingsChanged(defaults, restricted), true);
});

for (const throws of [false, true]) {
  test(`failed persistence ${throws ? "exception" : "conflict"} never refreshes or leaks errors`, async () => {
    const { controller, calls, write } = fixture();
    const result = await controller.write({ ...write, async persist() {
      if (throws) throw new Error("secret-save-value");
      return false;
    } });
    assert.equal(result, false);
    assert.deepEqual(calls, []);
    assert.equal(controller.getSnapshot().persistence, "failed");
    assert.equal(controller.getSnapshot().busy, false);
    assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /secret/);
    await controller.retry();
    assert.deepEqual(calls, []);
  });
}

test("an unacknowledged refresh does not count as a catalog success", async () => {
  const { controller, response, write, calls } = fixture();
  response.acknowledged = false;
  assert.equal(await controller.write(write), true);
  assert.equal(controller.getSnapshot().persistence, "saved");
  assert.equal(controller.getSnapshot().catalog, "failed");
  assert.deepEqual(calls, ["persist", "config.get", "providers.refresh"]);
});

for (const invalid of ["missing", "disabled", "loading", "error", "unavailable", "ready-with-error"] as const) {
  test(`acknowledged refresh with ${invalid} snapshot is not successful`, async () => {
    const { controller, response, write } = fixture();
    response.entries = invalid === "missing" ? [] : [{
      provider: "agy-any",
      enabled: invalid !== "disabled",
      status: invalid === "ready-with-error" || invalid === "disabled" ? "ready" : invalid,
      ...(invalid === "ready-with-error" ? { error: "secret-provider-value" } : {}),
    }];
    assert.equal(await controller.write(write), true);
    assert.equal(controller.getSnapshot().catalog, "failed");
    assert.equal(controller.getSnapshot().persistence, "saved");
    assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /secret-provider-value/);
  });
}

for (const failure of ["refresh", "snapshot"] as const) {
  test(`${failure} failure preserves saved settings and retry never writes settings`, async () => {
    const { controller, response, write, calls } = fixture();
    response.failure = failure;
    assert.equal(await controller.write(write), true);
    assert.equal(controller.getSnapshot().catalog, "failed");
    assert.equal(controller.getSnapshot().persistence, "saved");
    assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /secret/);
    response.failure = "";
    calls.length = 0;
    await controller.retry();
    assert.deepEqual(calls, ["config.get", "providers.refresh", "providers.snapshot"]);
    assert.equal(controller.getSnapshot().catalog, "ready");
    assert.equal(controller.getSnapshot().catalogError, null);
  });
}

test("config inspection failure is safe and does not prevent discovery", async () => {
  const { controller, response, write, calls } = fixture();
  response.failure = "config";
  await controller.write(write);
  assert.equal(controller.getSnapshot().catalog, "ready");
  assert.equal(controller.getSnapshot().staticOverride, "unknown");
  assert.deepEqual(calls, ["persist", "config.get", "providers.refresh", "providers.snapshot"]);
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /secret/);
  response.failure = "";
  await controller.retry();
  assert.equal(controller.getSnapshot().staticOverride, "none");
});

test("nonempty own static models warn without writing daemon configuration", async () => {
  const { controller, response, write, calls } = fixture();
  response.config.providers = {
    "agy-any": { models: [{ id: "static-model", label: "Static" }], env: { API_KEY: "secret" }, command: "leave alone" },
  };
  const original = structuredClone(response.config);
  await controller.write(write);
  assert.equal(controller.getSnapshot().staticOverride, "present");
  assert.equal(controller.getSnapshot().catalog, "ready");
  assert.deepEqual(response.config, original);
  assert.deepEqual(calls, ["persist", "config.get", "providers.refresh", "providers.snapshot"]);
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /secret|static-model|leave alone/);
});

test("additional models and other providers do not count as own static replacement", async () => {
  const { controller, response, write } = fixture();
  response.config.providers = {
    "agy-any": { models: [], additionalModels: [{ id: "extra" }] },
    antigravity: { models: [{ id: "other" }] },
  };
  await controller.write(write);
  assert.equal(controller.getSnapshot().staticOverride, "none");
});

for (const invalidBefore of [false, true]) {
  test(`${invalidBefore ? "invalid settings" : "ready settings"} reset refreshes after saving defaults`, async () => {
    const { controller, defaults, after, write, calls } = fixture();
    await controller.write({ ...write, intent: "reset", before: invalidBefore ? null : after, after: defaults });
    assert.equal(controller.getSnapshot().intent, "reset");
    assert.equal(controller.getSnapshot().persistence, "saved");
    assert.equal(controller.getSnapshot().catalog, "ready");
    assert.deepEqual(calls, ["persist", "config.get", "providers.refresh", "providers.snapshot"]);
  });
}

test("resetting only network settings does not refresh and failed resets never refresh", async () => {
  const { controller, defaults, write, calls } = fixture();
  await controller.write({ ...write, intent: "reset", before: { ...defaults, requestTimeoutSeconds: 300 }, after: defaults });
  assert.deepEqual(calls, ["persist"]);
  calls.length = 0;
  await controller.write({ ...write, intent: "reset", before: null, after: defaults, persist: async () => false });
  assert.deepEqual(calls, []);
  assert.equal(controller.getSnapshot().persistence, "failed");
});

test("pending operation blocks duplicate save, reset and retry", async () => {
  const { controller, calls, write } = fixture();
  let release!: (saved: boolean) => void;
  const saved = new Promise<boolean>((resolve) => { release = resolve; });
  const pending = controller.write({ ...write, persist: () => saved });
  assert.equal(await controller.write(write), false);
  assert.equal(await controller.write({ ...write, intent: "reset" }), false);
  await controller.retry();
  assert.deepEqual(calls, []);
  release(true);
  await pending;
  assert.deepEqual(calls, ["config.get", "providers.refresh", "providers.snapshot"]);
});

test("unrelated later saves preserve an outstanding catalog failure and retry", async () => {
  const { controller, response, write, after, calls } = fixture();
  response.failure = "refresh";
  await controller.write(write);
  const error = controller.getSnapshot().catalogError;
  calls.length = 0;
  await controller.write({ ...write, before: after, after: { ...after, requestTimeoutSeconds: 300 } });
  assert.deepEqual(calls, ["persist"]);
  assert.equal(controller.getSnapshot().catalog, "failed");
  assert.equal(controller.getSnapshot().catalogError, error);
  response.failure = "";
  await controller.retry();
  assert.equal(controller.getSnapshot().catalog, "ready");
});

test("controller retains reset results for new subscribers and keeps instances isolated", async () => {
  const first = fixture();
  const second = fixture();
  const observed: string[] = [];
  const unsubscribe = first.controller.subscribe(() => { observed.push(first.controller.getSnapshot().persistence); });
  await first.controller.write({ ...first.write, intent: "reset", before: null, after: first.defaults });
  unsubscribe();
  assert.ok(observed.includes("saved"));
  assert.equal(first.controller.getSnapshot().catalog, "ready");
  assert.equal(second.controller.getSnapshot().persistence, "idle");
  assert.deepEqual(second.calls, []);
});

test("saved settings remain observable while snapshot is pending and duplicate actions are blocked", async () => {
  const { controller, api, write, calls } = fixture();
  const snapshot = api.providers.snapshot;
  let started!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  api.providers.snapshot = async () => {
    started();
    await waiting;
    return snapshot();
  };
  const pending = controller.write(write);
  await entered;
  assert.equal(controller.getSnapshot().persistence, "saved");
  assert.equal(controller.getSnapshot().catalog, "updating");
  assert.equal(controller.getSnapshot().busy, true);
  assert.equal(await controller.write(write), false);
  await controller.retry();
  assert.deepEqual(calls, ["persist", "config.get", "providers.refresh"]);
  finish();
  assert.equal(await pending, true);
  assert.equal(controller.getSnapshot().catalog, "ready");
  assert.equal(controller.getSnapshot().busy, false);
});
