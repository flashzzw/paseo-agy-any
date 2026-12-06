import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "agy-any";
export const PROVIDER_ID = "agy-any";
export const PROVIDER_LABEL = "agy·any";
export const PROVIDER_DESCRIPTION = "Antigravity ACP via AnyRouter with non-streaming Gemini requests";
export const PROVIDER_DOCS_URL = "https://github.com/flashzzw/paseo-agy-any#readme";
export const SETTINGS_SCREEN_ID = "settings";
export const DIAGNOSTICS_SCREEN_ID = "diagnostics";

export const THINKING_LEVEL_VALUES = ["low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVEL_VALUES)[number];

export const THINKING_LEVEL_LABELS: Readonly<Record<ThinkingLevel, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
};

export const PERMISSION_MODE_VALUES = ["default", "accept-edits", "plan", "full-access"] as const;
export type PermissionMode = (typeof PERMISSION_MODE_VALUES)[number];

export const PERMISSION_MODE_LABELS: Readonly<Record<PermissionMode, string>> = {
  default: "Default (ask before running tools)",
  "accept-edits": "Accept edits",
  plan: "Plan",
  "full-access": "Full access (auto-approve all tools)",
};

export const ThinkingLevelSchema = z.enum(THINKING_LEVEL_VALUES);
export const PermissionModeSchema = z.enum(PERMISSION_MODE_VALUES);

export const ModelEntrySchema = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().min(1),
  thinkingLevels: z.array(ThinkingLevelSchema).min(1),
});
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

export const DEFAULT_UPSTREAM_BASE_URL = "https://anyrouter.top";
export const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10;
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 1800;
export const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 10;
export const DEFAULT_PERMISSION_MODE: PermissionMode = "default";
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "high";
export const DEFAULT_MODEL_ID = "gemini-4-neon";

export const DEFAULT_MODELS: readonly ModelEntry[] = [
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    thinkingLevels: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    thinkingLevels: ["low", "medium", "high"],
  },
];

export const PluginSettingsSchema = z.object({
  agyPath: z.string().default(""),
  keyFilePath: z.string().default(""),
  defaultMode: PermissionModeSchema.default(DEFAULT_PERMISSION_MODE),
  defaultThinkingLevel: ThinkingLevelSchema.default(DEFAULT_THINKING_LEVEL),
  upstreamBaseUrl: z.string().default(DEFAULT_UPSTREAM_BASE_URL),
  proxyUrl: z.string().default(""),
  connectTimeoutSeconds: z.number().int().min(1).max(120).default(DEFAULT_CONNECT_TIMEOUT_SECONDS),
  requestTimeoutSeconds: z.number().int().min(30).max(7200).default(DEFAULT_REQUEST_TIMEOUT_SECONDS),
  heartbeatIntervalSeconds: z.number().int().min(1).max(60).default(DEFAULT_HEARTBEAT_INTERVAL_SECONDS),
  models: z.array(ModelEntrySchema).min(1).default(() =>
    DEFAULT_MODELS.map((model) => ({
      ...model,
      thinkingLevels: [...model.thinkingLevels],
    })),
  ),
});

export type PluginSettingsValues = z.infer<typeof PluginSettingsSchema>;

export const pluginSettings = defineSettings({
  id: "agy-any",
  scope: "host",
  version: 1,
  schema: PluginSettingsSchema,
});

export const KeyStatusSchema = z.object({
  configured: z.boolean(),
  path: z.string(),
  masked: z.string().optional(),
  error: z.string().optional(),
});
export type KeyStatus = z.infer<typeof KeyStatusSchema>;

export const ResolvedPathsSchema = z.object({
  rootDir: z.string(),
  profileDir: z.string(),
  keyFilePath: z.string(),
  agyPath: z.string(),
  agySource: z.enum(["setting", "default", "path", "missing"]),
  upstreamBaseUrl: z.string(),
  effectiveProxyUrl: z.string().nullable(),
});
export type ResolvedPaths = z.infer<typeof ResolvedPathsSchema>;

export const RequestPhaseSchema = z.enum(["connect", "headers", "body", "decode", "complete"]);
export type RequestPhase = z.infer<typeof RequestPhaseSchema>;

export const TraceReasonSchema = z.enum([
  "success",
  "upstream_error",
  "invalid_response",
  "dns_error",
  "tls_error",
  "proxy_error",
  "connect_timeout",
  "connection_refused",
  "connection_error",
  "transport_error",
  "timeout",
  "client_canceled",
  "shutdown",
  "auth_error",
  "invalid_request",
]);
export type TraceReason = z.infer<typeof TraceReasonSchema>;

export const ActiveRequestSnapshotSchema = z.object({
  requestId: z.string(),
  sessionId: z.string().nullable(),
  model: z.string().nullable(),
  action: z.string(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  phase: RequestPhaseSchema,
  streaming: z.boolean(),
  startedAt: z.string(),
  elapsedMs: z.number().int().nonnegative(),
});
export type ActiveRequestSnapshot = z.infer<typeof ActiveRequestSnapshotSchema>;

export const RequestTraceSchema = z.object({
  requestId: z.string(),
  timestamp: z.string(),
  sessionId: z.string().nullable(),
  model: z.string().nullable(),
  action: z.string(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  streaming: z.boolean(),
  phase: RequestPhaseSchema,
  status: z.number().int().nullable(),
  upstreamStatus: z.number().int().nullable(),
  reason: TraceReasonSchema,
  detail: z.string().nullable(),
  elapsedMs: z.number().int().nonnegative(),
  upstreamHeadersMs: z.number().int().nonnegative().nullable(),
});
export type RequestTrace = z.infer<typeof RequestTraceSchema>;

export const ReadinessSummarySchema = z.object({
  available: z.boolean(),
  diagnostic: z.string().optional(),
  agyVersion: z.string().optional(),
});
export type ReadinessSummary = z.infer<typeof ReadinessSummarySchema>;

export const DiagnosticsSnapshotSchema = z.object({
  readiness: ReadinessSummarySchema,
  keyStatus: KeyStatusSchema,
  resolvedPaths: ResolvedPathsSchema,
  activeRequests: z.array(ActiveRequestSnapshotSchema),
  recentTraces: z.array(RequestTraceSchema),
});
export type DiagnosticsSnapshot = z.infer<typeof DiagnosticsSnapshotSchema>;

export const ConnectionCheckStepSchema = z.object({
  ok: z.boolean(),
  summary: z.string(),
  detail: z.string().optional(),
  latencyMs: z.number().int().nonnegative().optional(),
});
export type ConnectionCheckStep = z.infer<typeof ConnectionCheckStepSchema>;

export const ConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  agy: ConnectionCheckStepSchema,
  key: ConnectionCheckStepSchema,
  upstream: ConnectionCheckStepSchema,
});
export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>;

export const getDiagnosticsRpc = defineRpc({
  name: "agy-any.diagnostics.get",
  input: z.object({}),
  output: DiagnosticsSnapshotSchema,
});

export const saveKeyRpc = defineRpc({
  name: "agy-any.key.save",
  input: z.object({
    apiKey: z.string(),
    keyFilePath: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    keyStatus: KeyStatusSchema,
    error: z.string().optional(),
  }),
});

export const clearKeyRpc = defineRpc({
  name: "agy-any.key.clear",
  input: z.object({
    keyFilePath: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    keyStatus: KeyStatusSchema,
    error: z.string().optional(),
  }),
});

export const testConnectionRpc = defineRpc({
  name: "agy-any.connection.test",
  input: z.object({}),
  output: ConnectionTestResultSchema,
});

export const clearTracesRpc = defineRpc({
  name: "agy-any.traces.clear",
  input: z.object({}),
  output: z.object({
    cleared: z.number().int().nonnegative(),
  }),
});

export const diagnosticsSubscription = defineSubscription({
  name: "agy-any.diagnostics.stream",
  input: z.object({}),
  event: z.object({
    activeRequests: z.array(ActiveRequestSnapshotSchema),
    recentTraces: z.array(RequestTraceSchema),
  }),
});
