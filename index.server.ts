import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  PluginSettingsSchema,
  clearKeyRpc,
  clearTracesRpc,
  diagnosticsSubscription,
  getDiagnosticsRpc,
  pluginSettings,
  saveKeyRpc,
  testConnectionRpc,
} from "./shared/contracts.ts";
import { ConfigReadiness } from "./server/config-readiness.ts";
import { NodeGateway } from "./server/gateway.ts";
import { createProvider } from "./server/provider.ts";
import { RequestTelemetry, sanitizeDiagnosticDetail } from "./server/telemetry.ts";
import { ThinkingPolicy } from "./server/thinking-policy.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(pluginSettings);
  let current = PluginSettingsSchema.parse({});
  let settingsError: string | null = null;
  let receivedUpdate = false;
  const applySettings = (state: PluginSettingsState<typeof PluginSettingsSchema>) => {
    if (state.status === "ready") {
      current = state.values;
      settingsError = null;
    } else {
      settingsError = "agy·any settings are invalid. Review the plugin settings before continuing.";
    }
  };
  const unsubscribeSettings = settings.subscribe((state) => {
    receivedUpdate = true;
    applySettings(state);
  });
  const ready = settings.read().then((state) => {
    if (!receivedUpdate) applySettings(state);
  }, () => {
    if (!receivedUpdate) settingsError = "Unable to load agy·any settings.";
  });
  const config = new ConfigReadiness({ getSettings: () => {
    if (settingsError) throw new Error(settingsError);
    return current;
  } });
  const thinking = new ThinkingPolicy(() => config.currentSettings());
  const telemetry = new RequestTelemetry();
  const gateway = new NodeGateway({ config, thinking, telemetry });
  const provider = createProvider({ config, thinking, telemetry, gateway, ready });
  server.registerProvider(provider);

  server.handle(getDiagnosticsRpc, async () => {
    await ready;
    const paths = config.resolvePaths();
    return {
      readiness: await config.getReadinessSummary(),
      keyStatus: config.readApiKey().status,
      resolvedPaths: {
        ...paths,
        effectiveProxyUrl: sanitizeDiagnosticDetail(paths.effectiveProxyUrl),
      },
      ...telemetry.getSnapshot(),
    };
  });
  server.handle(saveKeyRpc, async ({ apiKey, keyFilePath }) => {
    await ready;
    return config.saveApiKey(apiKey, keyFilePath);
  });
  server.handle(clearKeyRpc, async ({ keyFilePath }) => {
    await ready;
    return config.clearApiKey(keyFilePath);
  });
  server.handle(testConnectionRpc, async () => {
    await ready;
    return config.runConnectionTest();
  });
  server.handle(clearTracesRpc, () => ({ cleared: telemetry.clearTraces() }));
  server.handle(diagnosticsSubscription, (_, { push, signal }) => {
    const send = (snapshot: ReturnType<RequestTelemetry["getSnapshot"]>) => {
      void push(snapshot).catch(() => undefined);
    };
    const unsubscribe = telemetry.subscribeSnapshots(send);
    signal.addEventListener("abort", unsubscribe, { once: true });
    if (signal.aborted) unsubscribe();
    else send(telemetry.getSnapshot());
  });

  return async () => {
    await unsubscribeSettings();
    await gateway.close();
    await provider.close();
  };
}
