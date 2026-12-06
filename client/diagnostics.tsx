import { useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  THINKING_LEVEL_LABELS,
  clearTracesRpc,
  testConnectionRpc,
  type ActiveRequestSnapshot,
  type DiagnosticsSnapshot,
  type RequestPhase,
  type RequestTrace,
  type ResolvedPaths,
  type TraceReason,
} from "../shared/contracts.ts";
import type { ConnectionCheck } from "./connection-check.ts";
import {
  CopyableValueRow,
  InlineButton,
  NoticeBanner,
  StatusBadge,
  StatusDot,
  formatDuration,
  monoFont,
  toneColor,
  type SemanticTone,
} from "./ui-kit.tsx";
import { useDiagnostics } from "./use-diagnostics.ts";

const phaseLabels: Readonly<Record<RequestPhase, string>> = {
  connect: "建立连接",
  headers: "等待上游",
  body: "接收响应",
  decode: "解析响应",
  complete: "已完成",
};

const reasonLabels: Readonly<Record<TraceReason, string>> = {
  success: "成功",
  upstream_error: "上游错误",
  invalid_response: "响应格式错误",
  dns_error: "DNS 错误",
  tls_error: "TLS 错误",
  proxy_error: "代理错误",
  connect_timeout: "连接超时",
  connection_refused: "连接被拒绝",
  connection_error: "连接失败",
  transport_error: "传输失败",
  timeout: "请求超时",
  client_canceled: "已取消",
  shutdown: "插件关闭",
  auth_error: "认证失败",
  invalid_request: "请求无效",
};

const agySourceBadges: Readonly<Record<ResolvedPaths["agySource"], { label: string; tone: SemanticTone }>> = {
  setting: { label: "手动配置", tone: "accent" },
  default: { label: "默认位置", tone: "success" },
  path: { label: "PATH 探测", tone: "success" },
  missing: { label: "未找到", tone: "danger" },
};

function traceTone(reason: TraceReason): SemanticTone {
  if (reason === "success") return "success";
  if (reason === "client_canceled" || reason === "shutdown") return "warning";
  return "danger";
}

function liveElapsedMs(request: ActiveRequestSnapshot, nowMs: number): number {
  const startedAtMs = Date.parse(request.startedAt);
  if (!Number.isFinite(startedAtMs)) {
    return request.elapsedMs;
  }
  return Math.max(request.elapsedMs, nowMs - startedAtMs);
}

function PreflightStepRow({
  theme,
  compact,
  label,
  status,
  summary,
  detail,
  latencyMs,
}: {
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
  label: string;
  status: "pass" | "fail" | "pending" | "running";
  summary: string;
  detail?: string;
  latencyMs?: number;
}) {
  const tone: SemanticTone =
    status === "pass"
      ? "success"
      : status === "fail"
        ? "danger"
        : status === "running"
          ? "accent"
          : "neutral";
  const iconName =
    status === "pass"
      ? "CheckCircle2"
      : status === "fail"
        ? "XCircle"
        : status === "running"
          ? "Clock"
          : "CircleDashed";
  const color = toneColor(theme, tone);

  return (
    <View
      style={{
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 12,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 140, flexShrink: 1 }}>
          <Icon name={iconName} size={16} color={color} />
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 }}>
            {label}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
          {latencyMs !== undefined ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatDuration(latencyMs)}
            </Text>
          ) : null}
          <Text
            style={{
              color,
              fontSize: 12,
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            {summary}
          </Text>
        </View>
      </View>
      {detail ? (
        <Text
          selectable
          style={{
            color: status === "fail" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
            fontSize: 12,
            lineHeight: 17,
            paddingLeft: 24,
          }}
        >
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

function ActiveRequestRow({
  theme,
  layout,
  request,
  nowMs,
}: Pick<PluginSurfaceProps, "theme" | "layout"> & {
  request: ActiveRequestSnapshot;
  nowMs: number;
}) {
  const elapsed = liveElapsedMs(request, nowMs);
  const longWait = elapsed >= 60_000;
  return (
    <View
      style={{
        paddingHorizontal: layout.compact ? 12 : 16,
        paddingVertical: 12,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={longWait ? "warning" : "accent"} />
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 }}>
            {request.model ?? request.action}
          </Text>
        </View>
        <StatusBadge
          theme={theme}
          label={formatDuration(elapsed)}
          tone={longWait ? "warning" : "accent"}
          icon="Clock"
        />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingLeft: 16 }}>
        <StatusBadge theme={theme} label={phaseLabels[request.phase]} tone="neutral" />
        {request.thinkingLevel ? (
          <StatusBadge
            theme={theme}
            label={`思考 ${THINKING_LEVEL_LABELS[request.thinkingLevel]}`}
            tone="neutral"
          />
        ) : null}
        <Text
          selectable
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11,
            fontFamily: monoFont(layout.platform),
          }}
        >
          {request.requestId}
        </Text>
      </View>
    </View>
  );
}

function TraceRow({
  theme,
  layout,
  trace,
}: Pick<PluginSurfaceProps, "theme" | "layout"> & {
  trace: RequestTrace;
}) {
  const tone = traceTone(trace.reason);
  const timeText = new Date(trace.timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const metaParts: string[] = [];
  if (trace.thinkingLevel) {
    metaParts.push(THINKING_LEVEL_LABELS[trace.thinkingLevel]);
  }
  if (trace.status !== null) {
    metaParts.push(`HTTP ${trace.status}`);
  }
  if (trace.upstreamStatus !== null && trace.upstreamStatus !== trace.status) {
    metaParts.push(`上游 ${trace.upstreamStatus}`);
  }
  if (trace.upstreamHeadersMs !== null) {
    metaParts.push(`首包头 ${formatDuration(trace.upstreamHeadersMs)}`);
  }

  return (
    <View
      style={{
        paddingHorizontal: layout.compact ? 12 : 16,
        paddingVertical: 12,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={tone} />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 14,
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            {trace.model ?? trace.action}
          </Text>
          <StatusBadge theme={theme} label={reasonLabels[trace.reason]} tone={tone} />
        </View>
        <View style={{ alignItems: "flex-end", gap: 1, flexShrink: 0 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
              fontVariant: ["tabular-nums"],
            }}
          >
            {formatDuration(trace.elapsedMs)}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              fontVariant: ["tabular-nums"],
            }}
          >
            {timeText}
          </Text>
        </View>
      </View>

      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          paddingLeft: 16,
        }}
      >
        {metaParts.length > 0 ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              fontVariant: ["tabular-nums"],
            }}
          >
            {metaParts.join(" · ")}
          </Text>
        ) : null}
        <Text
          selectable
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11,
            fontFamily: monoFont(layout.platform),
          }}
        >
          {trace.requestId}
        </Text>
      </View>

      {trace.detail ? (
        <View
          style={{
            marginLeft: 16,
            marginTop: 2,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text
            selectable
            style={{
              color: tone === "danger" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
              fontSize: 12,
              lineHeight: 17,
            }}
          >
            {trace.detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function buildBaselineSteps(data?: DiagnosticsSnapshot) {
  if (!data) {
    return [
      { label: "Antigravity CLI", status: "pending" as const, summary: "读取中", detail: undefined },
      { label: "Gateway Key File", status: "pending" as const, summary: "读取中", detail: undefined },
      { label: "AnyRouter 上游", status: "pending" as const, summary: "等待测试", detail: undefined },
    ];
  }
  const agyReady = data.resolvedPaths.agySource !== "missing";
  return [
    {
      label: "Antigravity CLI",
      status: agyReady ? ("pass" as const) : ("fail" as const),
      summary: agyReady ? (data.readiness.agyVersion ?? "已检测到") : "未找到",
      detail: agyReady ? data.resolvedPaths.agyPath : data.readiness.diagnostic,
    },
    {
      label: "Gateway Key File",
      status: data.keyStatus.configured ? ("pass" as const) : ("fail" as const),
      summary: data.keyStatus.configured ? `已配置 · ${data.keyStatus.masked ?? "已隐藏"}` : "未配置",
      detail: data.keyStatus.error ?? data.keyStatus.path,
    },
    {
      label: "AnyRouter 上游",
      status: "pending" as const,
      summary: "待验证",
      detail: `目标 ${data.resolvedPaths.upstreamBaseUrl} · 点击「测试连接」检查网络与鉴权（不发送对话请求）。`,
    },
  ];
}

export function DiagnosticsScreen({
  connectionCheck,
  onOpenSettings,
  theme,
  host,
  layout,
}: PluginSurfaceProps & {
  connectionCheck: ConnectionCheck;
  onOpenSettings(): void;
}) {
  const testConnection = useRpc(testConnectionRpc);
  const clearTraces = useRpc(clearTracesRpc);
  const toast = useToast();
  const { query, stream, refresh } = useDiagnostics(host.id);
  const check = useSyncExternalStore(
    connectionCheck.subscribe,
    connectionCheck.getSnapshot,
    connectionCheck.getSnapshot,
  );

  const activeCount = query.data?.activeRequests.length ?? 0;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (activeCount === 0) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeCount]);

  useEffect(() => {
    if (check.result) {
      void refresh();
    }
  }, [check.result, refresh]);

  const clearMutation = useMutation({
    mutationFn: () => clearTraces({}),
    onSuccess: (result) => {
      void refresh();
      toast.show(`已清空 ${result.cleared} 条请求记录。`, { variant: "info" });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "清空记录失败。");
    },
  });

  const runTest = () => {
    void connectionCheck.run(() => testConnection({}));
  };

  const data = query.data;
  const streamBadge =
    stream.status === "live"
      ? { label: "实时推送", tone: "success" as const }
      : stream.status === "connecting"
        ? { label: "连接中", tone: "accent" as const }
        : { label: "15s 轮询", tone: "warning" as const };

  const baselineSteps = buildBaselineSteps(data);

  return (
    <View style={{ gap: layout.compact ? 16 : 22 }}>
      {query.error ? (
        <NoticeBanner
          theme={theme}
          tone="danger"
          icon="AlertTriangle"
          title="读取主机诊断状态失败"
          detail={query.error instanceof Error ? query.error.message : "请确认插件仍在运行。"}
          actions={
            <InlineButton theme={theme} label="重试" icon="RotateCcw" compact onPress={() => void refresh()} />
          }
        />
      ) : null}

      <SettingsSection
        title="连接测试（Preflight Check）"
        trailing={
          check.result ? (
            <StatusBadge
              theme={theme}
              label={check.result.ok ? "全部通过" : "发现问题"}
              tone={check.result.ok ? "success" : "danger"}
            />
          ) : null
        }
      >
        <SettingsCard>
          <View
            style={{
              paddingHorizontal: layout.compact ? 12 : 16,
              paddingVertical: 12,
              gap: 10,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  主机 · {host.label}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {check.running
                    ? "正在依次检查 AGY CLI、密钥文件与 AnyRouter 上游连通性…"
                    : check.result
                      ? `上次检查：${new Date(check.result.checkedAt).toLocaleString()}`
                      : "使用已保存的配置执行非破坏性检查，不消耗对话额度。"}
                </Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <InlineButton
                  theme={theme}
                  label={check.running ? "测试中…" : "测试连接"}
                  icon="Activity"
                  variant="primary"
                  compact={layout.compact}
                  disabled={check.running}
                  onPress={runTest}
                />
                <InlineButton
                  theme={theme}
                  label="刷新"
                  icon="RotateCcw"
                  variant="secondary"
                  compact={layout.compact}
                  disabled={query.isFetching || check.running}
                  onPress={() => void refresh()}
                />
              </View>
            </View>
            {check.error ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{check.error}</Text>
            ) : null}
          </View>

          {check.running
            ? [
                { label: "Antigravity CLI", summary: "检查中…" },
                { label: "Gateway Key File", summary: "检查中…" },
                { label: "AnyRouter 上游", summary: "检查中…" },
              ].map((step) => (
                <PreflightStepRow
                  key={step.label}
                  theme={theme}
                  compact={layout.compact}
                  label={step.label}
                  status="running"
                  summary={step.summary}
                />
              ))
            : check.result
              ? [
                  { label: "Antigravity CLI", step: check.result.agy, skipped: false },
                  { label: "Gateway Key File", step: check.result.key, skipped: false },
                  {
                    label: "AnyRouter 上游",
                    step: check.result.upstream,
                    skipped: !check.result.key.ok && !check.result.upstream.ok,
                  },
                ].map(({ label, step, skipped }) => (
                  <PreflightStepRow
                    key={label}
                    theme={theme}
                    compact={layout.compact}
                    label={label}
                    status={step.ok ? "pass" : skipped ? "pending" : "fail"}
                    summary={step.summary}
                    detail={step.detail}
                    latencyMs={step.latencyMs}
                  />
                ))
              : baselineSteps.map((step) => (
                  <PreflightStepRow
                    key={step.label}
                    theme={theme}
                    compact={layout.compact}
                    label={step.label}
                    status={step.status}
                    summary={step.summary}
                    detail={step.detail}
                  />
                ))}

          {data && (!data.readiness.available || !data.keyStatus.configured) ? (
            <SettingsAction
              label="存在未就绪项"
              hint="前往配置页补充 AnyRouter 密钥或修正 AGY 路径。"
              actionLabel="打开配置"
              onPress={onOpenSettings}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="正在进行的请求"
        trailing={<StatusBadge theme={theme} label={streamBadge.label} tone={streamBadge.tone} />}
      >
        <SettingsCard>
          {!data?.activeRequests.length ? (
            <SettingsRow
              label="当前没有进行中的请求"
              hint="在会话中通过 agy·any 发送消息后，这里会实时展示请求阶段、思考档位与已等待时长。"
            />
          ) : (
            data.activeRequests.map((request) => (
              <ActiveRequestRow
                key={request.requestId}
                theme={theme}
                layout={layout}
                request={request}
                nowMs={nowMs}
              />
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="最近请求轨迹"
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                fontVariant: ["tabular-nums"],
              }}
            >
              {data?.recentTraces.length ?? 0} / 20
            </Text>
            {data?.recentTraces.length ? (
              <InlineButton
                theme={theme}
                label={clearMutation.isPending ? "清空中…" : "清空"}
                icon="Trash2"
                variant="ghost"
                compact
                disabled={clearMutation.isPending}
                onPress={() => clearMutation.mutate()}
              />
            ) : null}
          </View>
        }
      >
        <SettingsCard>
          {!data?.recentTraces.length ? (
            <SettingsRow
              label="尚无请求记录"
              hint="最近 20 条脱敏元数据（模型、阶段、HTTP 状态、错误分类与耗时）会保留在此；不记录密钥、提示词或正文。"
            />
          ) : (
            data.recentTraces.map((trace) => (
              <TraceRow key={trace.requestId} theme={theme} layout={layout} trace={trace} />
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      {data ? (
        <SettingsSection title="当前生效路径与解析">
          <SettingsCard>
            <CopyableValueRow
              theme={theme}
              platform={layout.platform}
              compact={layout.compact}
              label="AGY 可执行文件"
              value={data.resolvedPaths.agyPath}
              badge={agySourceBadges[data.resolvedPaths.agySource]}
            />
            <CopyableValueRow
              theme={theme}
              platform={layout.platform}
              compact={layout.compact}
              label="Gateway Key File"
              value={data.resolvedPaths.keyFilePath}
            />
            <CopyableValueRow
              theme={theme}
              platform={layout.platform}
              compact={layout.compact}
              label="会话 Profile 目录"
              value={data.resolvedPaths.profileDir}
            />
            <CopyableValueRow
              theme={theme}
              platform={layout.platform}
              compact={layout.compact}
              label="上游 Base URL"
              value={data.resolvedPaths.upstreamBaseUrl}
            />
            <CopyableValueRow
              theme={theme}
              platform={layout.platform}
              compact={layout.compact}
              label="生效代理"
              value={data.resolvedPaths.effectiveProxyUrl ?? "直接连接（未启用代理）"}
              copyable={Boolean(data.resolvedPaths.effectiveProxyUrl)}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
