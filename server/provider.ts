import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderLaunch,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { PROVIDER_DESCRIPTION, PROVIDER_DOCS_URL, PROVIDER_ID, PROVIDER_LABEL, type PluginSettingsValues, type RequestTrace } from "../shared/contracts.ts";
import type { ConfigReadiness } from "./config-readiness.ts";
import { connectAcpRevisions } from "./acp-connections.ts";
import type { NodeGateway } from "./gateway.ts";
import { formatLiveSessionMetrics, formatTurnMetrics, type RequestTelemetry } from "./telemetry.ts";
import type { ThinkingPolicy } from "./thinking-policy.ts";

export interface ProviderDependencies {
  config: ConfigReadiness;
  gateway: NodeGateway;
  thinking: ThinkingPolicy;
  telemetry: RequestTelemetry;
  ready?: Promise<void>;
  createAcpProvider?: typeof runAcpProvider;
}

export function createProvider({ config, gateway, thinking, telemetry, ready, createAcpProvider = runAcpProvider }: ProviderDependencies): ProviderRegistration & { close(): Promise<void> } {
  const initialCommand = config.buildAgyCommand();
  const connections = new Set<ProviderConnection>();
  let gatewayStart: Promise<unknown> | undefined;
  let closed = false;

  function effectiveLaunch(launch?: ProviderLaunch): ProviderLaunch {
    const command = config.buildAgyCommand();
    const usesDefault = !launch || (launch.command === initialCommand[0] && JSON.stringify(launch.args) === JSON.stringify(initialCommand.slice(1)));
    return {
      command: usesDefault ? command[0] : launch.command,
      args: usesDefault ? command.slice(1) : launch.args,
      env: launch?.env ?? {},
    };
  }

  function gatewayEnvironment(token: string, settings: PluginSettingsValues): Record<string, string> {
    return {
      GEMINI_HOME: config.ensureProfileInitialized(settings),
      AGY_LLM_GATEWAY_MODELS: settings.models.map((model) => model.id).join(","),
      AGY_LLM_GATEWAY_API_KEY: token,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
      AGY_LLM_GATEWAY_URL: gateway.url,
    };
  }

  return {
    id: PROVIDER_ID,
    label: PROVIDER_LABEL,
    description: PROVIDER_DESCRIPTION,
    icon: "assets/icon.svg",
    docsUrl: PROVIDER_DOCS_URL,
    command: initialCommand,
    launchWrap: true,
    catalogRefresh: "on_demand",
    async status(request) {
      await ready;
      return config.checkProviderStatus({ launch: effectiveLaunch(request.launch) });
    },
    async getCatalogCacheKey(options) {
      await ready;
      return config.getCatalogCacheKey({ ...options, launch: options.launch && effectiveLaunch(options.launch) });
    },
    installation: {
      installUrl: PROVIDER_DOCS_URL,
      async inspect(context) {
        await ready;
        return config.inspectInstallation(effectiveLaunch(context.launch).command, context.signal);
      },
    },
    async connect(request) {
      await ready;
      if (closed) throw new Error("agy·any provider has stopped");
      gatewayStart ??= gateway.start().catch((error) => { gatewayStart = undefined; throw error; });
      await gatewayStart;
      const inner = await connectAcpRevisions(() => {
        const settings = config.currentSettings();
        const launch = effectiveLaunch(request.launch);
        const env = request.launch?.env ?? Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
        return {
          key: JSON.stringify({ command: launch.command, args: launch.args, models: settings.models, defaultMode: settings.defaultMode, defaultThinkingLevel: settings.defaultThinkingLevel }),
          connect: () => {
            const transformer = thinking.createAcpTransformer(settings);
            const acp = createAcpProvider({
              id: PROVIDER_ID,
              label: PROVIDER_LABEL,
              command: [launch.command, ...launch.args],
              transformers: [{
                ...transformer,
                async discover(catalog, context) {
                  const decorated = await transformer.discover!(catalog, context);
                  const defaultMode = settings.defaultMode;
                  return { ...decorated, defaultMode: decorated.modes.some((mode) => mode.id === defaultMode) ? defaultMode : decorated.defaultMode };
                },
              }],
              acpOptions: {
                perModelThinkingOptions: false,
                waitForInitialCommands: true,
                loadReplayQuietPeriodMs: 200,
                autoAcceptMode: {
                  nativeMode: "default",
                  default: settings.defaultMode === "full-access",
                  mode: { id: "full-access", label: "Full access", description: "Approve tool requests without asking.", icon: "ShieldOff", colorTier: "dangerous" },
                },
              },
            });
            return acp.connect({ ...request, launch: { ...launch, env: { ...env, ...gatewayEnvironment(gateway.defaultToken, settings) } } });
          },
        };
      });
      if (closed) {
        await inner.close();
        throw new Error("agy·any provider has stopped");
      }
      const metricsEnabled = request.capabilities.includes("session.metrics");
      const capabilities = [...new Set([...inner.capabilities, ...(metricsEnabled ? ["session.metrics"] : [])])];
      const listeners = new Set<(event: ProviderEvent) => void>();
      const tokens = new Map<string, string>();
      const pendingOpens = new Map<string, string>();
      const turnTraces = new Map<string, RequestTrace[]>();
      let connectionClosed = false;
      const emit = (event: ProviderEvent) => {
        for (const listener of listeners) listener(event);
      };
      const releaseSession = (sessionId: string) => {
        const token = tokens.get(sessionId);
        if (token) gateway.revokeSessionToken(token);
        gateway.cancelSession(sessionId);
        tokens.delete(sessionId);
        turnTraces.delete(sessionId);
        thinking.releaseSession(sessionId);
        for (const [requestId, pendingId] of pendingOpens) {
          if (pendingId === sessionId) pendingOpens.delete(requestId);
        }
      };
      const unsubscribeTelemetry = telemetry.subscribeSession({
        onActiveUpdate(sessionId, active) {
          if (metricsEnabled && tokens.has(sessionId)) {
            emit({ type: "session.metrics", sessionId, metrics: active ? formatLiveSessionMetrics(active) : [] });
          }
        },
        onRequestFinished(sessionId, trace) {
          turnTraces.get(sessionId)?.push(trace);
        },
      });
      const unsubscribeEvents = inner.onEvent((event) => {
        if (event.type === "session.opened") {
          emit({ ...event, capabilities: [...new Set([...event.capabilities, ...(metricsEnabled ? ["session.metrics"] : [])])] });
          return;
        }
        if (event.type === "session.ready" && event.requestId) pendingOpens.delete(event.requestId);
        if (event.type === "request.failed") {
          const sessionId = pendingOpens.get(event.requestId);
          if (sessionId) releaseSession(sessionId);
        }
        if (event.type === "session.turn") {
          if (event.state === "started") {
            thinking.beginTurn(event.sessionId);
            turnTraces.set(event.sessionId, []);
          } else {
            const metrics = formatTurnMetrics(turnTraces.get(event.sessionId) ?? []);
            thinking.endTurn(event.sessionId);
            turnTraces.delete(event.sessionId);
            emit({ ...event, metrics: [...(event.metrics ?? []), ...metrics] });
            return;
          }
        }
        if (event.type === "session.closed" || event.type === "session.runtime_failed") releaseSession(event.sessionId);
        emit(event);
      });
      const connection: ProviderConnection = {
        version: inner.version,
        capabilities,
        async send(input) {
          if (connectionClosed) throw new Error("agy·any connection has closed");
          if (input.type === "session.open") {
            if (tokens.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
            try {
              const sessionSettings = config.currentSettings();
              thinking.openSession(input.sessionId, sessionSettings, input.config.model, input.config.thinkingOption);
              const token = gateway.registerSessionToken(input.sessionId);
              tokens.set(input.sessionId, token);
              pendingOpens.set(input.requestId, input.sessionId);
              await inner.send({ ...input, config: {
                ...input.config,
                mode: input.config.mode ?? sessionSettings.defaultMode,
                env: { ...input.config.env, ...gatewayEnvironment(token, sessionSettings) },
              } });
            } catch (error) {
              releaseSession(input.sessionId);
              throw error;
            }
            return;
          }
          if (input.type === "session.interrupt" || input.type === "session.close") gateway.cancelSession(input.sessionId);
          await inner.send(input);
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        async close() {
          if (connectionClosed) return;
          connectionClosed = true;
          unsubscribeTelemetry();
          unsubscribeEvents();
          for (const sessionId of tokens.keys()) releaseSession(sessionId);
          listeners.clear();
          connections.delete(connection);
          await inner.close();
        },
      };
      connections.add(connection);
      return connection;
    },
    async close() {
      closed = true;
      await Promise.all([...connections].map((connection) => connection.close()));
    },
  };
}
