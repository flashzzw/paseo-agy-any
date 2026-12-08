import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import {
  type PluginSurfaceProps,
  type SettingsState,
  usePaseo,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_UPSTREAM_BASE_URL,
  PluginSettingsSchema,
  THINKING_LEVEL_LABELS,
  THINKING_LEVEL_VALUES,
  clearKeyRpc,
  pluginSettings,
  saveKeyRpc,
  testConnectionRpc,
  type DiagnosticsSnapshot,
  type ModelEntry,
  type PermissionMode,
  type PluginSettingsValues,
  type ThinkingLevel,
} from "../shared/contracts.ts";
import type { ConnectionCheck, ConnectionCheckState } from "./connection-check.ts";
import { createCatalogUpdate, type CatalogUpdate, type CatalogUpdateState } from "./catalog-update.ts";
import { ModelEditor } from "./model-editor.tsx";
import {
  InlineButton,
  NoticeBanner,
  StatusBadge,
  StatusDot,
  formatDuration,
  type SemanticTone,
} from "./ui-kit.tsx";
import { useDiagnostics } from "./use-diagnostics.ts";

type ReadySettings = Extract<SettingsState<typeof PluginSettingsSchema>, { status: "ready" }>;

const SETTINGS_EFFECT_HINT = "AGY 路径、默认权限和模型能力在新建或重新打开会话时生效；网络参数用于下一次请求。";

function CatalogUpdateNotice({
  theme,
  state,
  onRetry,
}: Pick<PluginSurfaceProps, "theme"> & {
  state: CatalogUpdateState;
  onRetry(): void;
}) {
  if (state.persistence === "idle") return null;
  const saved = state.persistence === "saved";
  const prefix = state.intent === "reset" ? "默认设置已恢复" : "设置已保存";
  const catalogLabel = state.catalog === "ready" && state.staticOverride === "present"
    ? "目录存在静态覆盖"
    : {
      idle: "等待目录更新",
      skipped: "本次无需刷新目录",
      updating: "目录更新中",
      ready: "目录刷新已完成",
      failed: "目录未更新",
    }[state.catalog];
  const title = !saved
    ? state.persistence === "saving" ? "正在保存设置" : "设置未保存"
    : `${prefix} · ${catalogLabel}`;
  const warning = state.persistence === "failed" || state.catalog === "failed" || (saved && (
    state.staticOverride === "present" || (state.catalog === "ready" && state.staticOverride === "unknown")
  ));
  const overrideHint = state.staticOverride === "present"
    ? "Paseo 的 agy-any 配置含静态 models，可能遮蔽本插件模型目录；请在 Paseo 或 model-sync 中检查。本插件不会改写该配置。"
    : state.staticOverride === "unknown" && state.catalog === "ready"
      ? "暂时无法检查静态模型覆盖，可重试确认。"
      : "";
  return (
    <NoticeBanner
      theme={theme}
      tone={warning ? "warning" : state.busy ? "accent" : "success"}
      icon={warning ? "AlertTriangle" : state.busy ? "RefreshCw" : "Check"}
      title={title}
      detail={saved
        ? [state.catalogError, overrideHint, SETTINGS_EFFECT_HINT, "目录刷新与远程预检独立；上游连通性请使用「测试连接」。"].filter(Boolean).join(" ")
        : state.saveError ?? "正在将设置保存到当前主机。"}
      actions={saved && !state.busy && (state.catalog === "failed" || (state.catalog === "ready" && state.staticOverride === "unknown")) ? (
        <InlineButton
          theme={theme}
          label="重试目录刷新"
          icon="RefreshCw"
          variant="secondary"
          compact
          onPress={onRetry}
        />
      ) : undefined}
    />
  );
}

interface SettingsDraft {
  revision: string;
  agyPath: string;
  keyFilePath: string;
  defaultMode: PermissionMode;
  defaultThinkingLevel: ThinkingLevel;
  upstreamBaseUrl: string;
  proxyUrl: string;
  connectTimeoutText: string;
  requestTimeoutText: string;
  heartbeatIntervalText: string;
  models: ModelEntry[];
}

interface DraftFieldErrors {
  upstreamBaseUrl?: string;
  proxyUrl?: string;
  connectTimeoutSeconds?: string;
  requestTimeoutSeconds?: string;
  heartbeatIntervalSeconds?: string;
  models?: string;
}

function createDraft(values: PluginSettingsValues, revision: string): SettingsDraft {
  return {
    revision,
    agyPath: values.agyPath,
    keyFilePath: values.keyFilePath,
    defaultMode: values.defaultMode,
    defaultThinkingLevel: values.defaultThinkingLevel,
    upstreamBaseUrl: values.upstreamBaseUrl,
    proxyUrl: values.proxyUrl,
    connectTimeoutText: String(values.connectTimeoutSeconds),
    requestTimeoutText: String(values.requestTimeoutSeconds),
    heartbeatIntervalText: String(values.heartbeatIntervalSeconds),
    models: values.models.map((model) => ({
      ...model,
      thinkingLevels: [...model.thinkingLevels],
    })),
  };
}

function parseIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function validateUrlField(raw: string, label: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return `${label} 只支持 http:// 或 https://。`;
    }
    return undefined;
  } catch {
    return `${label} 不是有效地址，请填写包含 http:// 或 https:// 的完整 URL。`;
  }
}

function validateDraft(draft: SettingsDraft): {
  fieldErrors: DraftFieldErrors;
  summary: string | null;
  hasAdvancedErrors: boolean;
  parsed: PluginSettingsValues | null;
} {
  const fieldErrors: DraftFieldErrors = {};

  const upstreamError = validateUrlField(draft.upstreamBaseUrl, "上游 Base URL");
  if (upstreamError) fieldErrors.upstreamBaseUrl = upstreamError;

  const proxyError = validateUrlField(draft.proxyUrl, "代理 URL");
  if (proxyError) fieldErrors.proxyUrl = proxyError;

  const connectTimeoutSeconds = parseIntInRange(draft.connectTimeoutText, 1, 120);
  if (connectTimeoutSeconds === null) {
    fieldErrors.connectTimeoutSeconds = "连接超时须为 1–120 秒之间的整数。";
  }

  const requestTimeoutSeconds = parseIntInRange(draft.requestTimeoutText, 30, 7200);
  if (requestTimeoutSeconds === null) {
    fieldErrors.requestTimeoutSeconds = "总生成超时须为 30–7200 秒之间的整数。";
  }

  const heartbeatIntervalSeconds = parseIntInRange(draft.heartbeatIntervalText, 1, 60);
  if (heartbeatIntervalSeconds === null) {
    fieldErrors.heartbeatIntervalSeconds = "SSE 心跳间隔须为 1–60 秒之间的整数。";
  }

  const modelIds = draft.models.map((model) => model.id.trim());
  const hasBlankModel = draft.models.some(
    (model) => !model.id.trim() || !model.label.trim() || model.thinkingLevels.length === 0,
  );
  const hasDuplicateIds = new Set(modelIds.filter(Boolean)).size !== modelIds.filter(Boolean).length;

  if (draft.models.length === 0 || hasBlankModel) {
    fieldErrors.models = "请为每个模型填写 ID、显示名称，并至少保留一个思考档位。";
  } else if (hasDuplicateIds) {
    fieldErrors.models = "模型 ID 不能重复，请为每个模型使用唯一 ID。";
  }

  const firstError = Object.values(fieldErrors)[0] ?? null;
  const hasAdvancedErrors = Boolean(
    fieldErrors.upstreamBaseUrl ||
      fieldErrors.proxyUrl ||
      fieldErrors.connectTimeoutSeconds ||
      fieldErrors.requestTimeoutSeconds ||
      fieldErrors.heartbeatIntervalSeconds ||
      fieldErrors.models,
  );

  if (firstError || connectTimeoutSeconds === null || requestTimeoutSeconds === null || heartbeatIntervalSeconds === null) {
    return { fieldErrors, summary: firstError, hasAdvancedErrors, parsed: null };
  }

  const candidate = {
    agyPath: draft.agyPath.trim(),
    keyFilePath: draft.keyFilePath.trim(),
    defaultMode: draft.defaultMode,
    defaultThinkingLevel: draft.defaultThinkingLevel,
    upstreamBaseUrl: draft.upstreamBaseUrl.trim() || DEFAULT_UPSTREAM_BASE_URL,
    proxyUrl: draft.proxyUrl.trim(),
    connectTimeoutSeconds,
    requestTimeoutSeconds,
    heartbeatIntervalSeconds,
    models: draft.models.map((model) => ({
      id: model.id.trim(),
      label: model.label.trim(),
      thinkingLevels: [...model.thinkingLevels],
    })),
  };

  const result = PluginSettingsSchema.safeParse(candidate);
  if (!result.success) {
    return {
      fieldErrors,
      summary: "设置中存在无效值，请检查标红字段后重试。",
      hasAdvancedErrors,
      parsed: null,
    };
  }

  return { fieldErrors, summary: null, hasAdvancedErrors: false, parsed: result.data };
}

function hostSummaryHost(url: string): string {
  try {
    return new URL(url || DEFAULT_UPSTREAM_BASE_URL).host;
  } catch {
    return url || DEFAULT_UPSTREAM_BASE_URL;
  }
}

function ReadinessSummaryCard({
  theme,
  host,
  layout,
  data,
  loading,
  error,
  check,
  dirty,
  onTest,
  onOpenDiagnostics,
}: Pick<PluginSurfaceProps, "theme" | "host" | "layout"> & {
  data?: DiagnosticsSnapshot;
  loading: boolean;
  error: string | null;
  check: ConnectionCheckState;
  dirty: boolean;
  onTest(): void;
  onOpenDiagnostics(): void;
}) {
  const ready = Boolean(data?.readiness.available && data?.keyStatus.configured);
  const statusTone: SemanticTone = loading
    ? "neutral"
    : error
      ? "danger"
      : ready
        ? "success"
        : "warning";
  const statusLabel = loading
    ? "检查中"
    : error
      ? "状态异常"
      : ready
        ? "本机就绪"
        : !data?.keyStatus.configured
          ? "缺少密钥"
          : "需完善配置";

  return (
    <SettingsCard>
      <View
        style={{
          paddingHorizontal: layout.compact ? 12 : 16,
          paddingVertical: 14,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, flex: 1, minWidth: 180 }}>
            <StatusBadge theme={theme} label={statusLabel} tone={statusTone} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              主机 · {host.label}
            </Text>
            {data?.readiness.agyVersion ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                · {data.readiness.agyVersion}
              </Text>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <InlineButton
              theme={theme}
              label={check.running ? "测试中…" : "测试连接"}
              icon="Activity"
              variant="secondary"
              compact
              disabled={check.running || loading}
              onPress={onTest}
            />
            <InlineButton
              theme={theme}
              label="诊断"
              icon="ArrowUpRight"
              variant="ghost"
              compact
              onPress={onOpenDiagnostics}
            />
          </View>
        </View>

        {error || data?.readiness.diagnostic ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 17 }}>
            {error ?? data?.readiness.diagnostic}
          </Text>
        ) : null}

        {check.result ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              上次手动远程预检
            </Text>
            <StatusBadge
              theme={theme}
              label={`CLI ${check.result.agy.ok ? "正常" : "异常"}`}
              tone={check.result.agy.ok ? "success" : "danger"}
              icon={check.result.agy.ok ? "Check" : "X"}
            />
            <StatusBadge
              theme={theme}
              label={`密钥 ${check.result.key.ok ? "有效" : "异常"}`}
              tone={check.result.key.ok ? "success" : "danger"}
              icon={check.result.key.ok ? "Check" : "X"}
            />
            <StatusBadge
              theme={theme}
              label={`上游 ${
                check.result.upstream.ok
                  ? "可达"
                  : !check.result.key.ok
                    ? "跳过"
                    : "异常"
              }${
                check.result.upstream.latencyMs !== undefined
                  ? ` · ${formatDuration(check.result.upstream.latencyMs)}`
                  : ""
              }`}
              tone={
                check.result.upstream.ok
                  ? "success"
                  : !check.result.key.ok
                    ? "neutral"
                    : "danger"
              }
              icon={
                check.result.upstream.ok
                  ? "Check"
                  : !check.result.key.ok
                    ? "CircleDashed"
                    : "X"
              }
            />
          </View>
        ) : check.error ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{check.error}</Text>
        ) : null}

        {dirty ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            提示：测试连接使用的是已保存的配置；改动下方参数后请先保存。
          </Text>
        ) : null}
      </View>
    </SettingsCard>
  );
}

function SettingsEditor({
  settings,
  catalogUpdate,
  catalogState,
  data,
  refresh,
  theme,
  host,
  layout,
  check,
  loadingDiagnostics,
  diagnosticsError,
  onTest,
  onOpenDiagnostics,
}: Pick<PluginSurfaceProps, "theme" | "host" | "layout"> & {
  settings: ReadySettings;
  catalogUpdate: CatalogUpdate;
  catalogState: CatalogUpdateState;
  data?: DiagnosticsSnapshot;
  refresh(): Promise<unknown>;
  check: ConnectionCheckState;
  loadingDiagnostics: boolean;
  diagnosticsError: string | null;
  onTest(): void;
  onOpenDiagnostics(): void;
}) {
  const [draft, setDraft] = useState<SettingsDraft>(() =>
    createDraft(settings.values, settings.revision),
  );
  const [dirty, setDirty] = useState(false);
  const [inputEpoch, setInputEpoch] = useState(0);
  const [advanced, setAdvanced] = useState(false);
  const [maskProxy, setMaskProxy] = useState(() => settings.values.proxyUrl.includes("@"));
  const [attemptedSave, setAttemptedSave] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [confirmClearKey, setConfirmClearKey] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const keyInput = useRef<SettingsInputHandle>(null);
  const saveKey = useRpc(saveKeyRpc);
  const clearKey = useRpc(clearKeyRpc);
  const toast = useToast();

  useEffect(() => {
    if (!dirty && settings.revision !== draft.revision) {
      setDraft(createDraft(settings.values, settings.revision));
      setMaskProxy(settings.values.proxyUrl.includes("@"));
      setInputEpoch((epoch) => epoch + 1);
      setAttemptedSave(false);
    }
  }, [dirty, settings.revision, settings.values, draft.revision]);

  const keyMutation = useMutation({
    mutationFn: async () => {
      const result = await saveKey({ apiKey });
      if (!result.ok) {
        throw new Error(result.error ?? result.keyStatus.error ?? "密钥保存失败。");
      }
      return result;
    },
    onSuccess: () => {
      setApiKey("");
      setConfirmClearKey(false);
      keyInput.current?.replaceText("");
      void refresh();
      toast.show("AnyRouter 密钥已安全写入本机文件。", { variant: "success" });
    },
  });

  const clearKeyMutation = useMutation({
    mutationFn: async () => {
      const result = await clearKey({});
      if (!result.ok) {
        throw new Error(result.error ?? result.keyStatus.error ?? "清除密钥失败。");
      }
      return result;
    },
    onSuccess: () => {
      setConfirmClearKey(false);
      void refresh();
      toast.show("已清除本机 Gateway Key File。", { variant: "info" });
    },
  });

  const edit = <Key extends keyof SettingsDraft>(key: Key, value: SettingsDraft[Key]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setConfirmReset(false);
    if (key === "keyFilePath") {
      setConfirmClearKey(false);
    }
  };

  const discard = () => {
    setDraft(createDraft(settings.values, settings.revision));
    setMaskProxy(settings.values.proxyUrl.includes("@"));
    setDirty(false);
    setAttemptedSave(false);
    setConfirmReset(false);
    setInputEpoch((epoch) => epoch + 1);
  };

  const validation = validateDraft(draft);
  const fieldErrors = attemptedSave ? validation.fieldErrors : {};

  const save = async () => {
    if (catalogUpdate.getSnapshot().busy) return;
    setAttemptedSave(true);
    if (!validation.parsed) {
      if (validation.hasAdvancedErrors && !advanced) {
        setAdvanced(true);
      }
      return;
    }
    const values = validation.parsed;
    if (await catalogUpdate.write({
      intent: "save",
      before: settings.values,
      after: values,
      persist: () => settings.save(values, draft.revision),
    })) {
      setDirty(false);
      setAttemptedSave(false);
      void refresh();
    }
  };

  const resetDefaults = async () => {
    if (await catalogUpdate.write({
      intent: "reset",
      before: settings.values,
      after: PluginSettingsSchema.parse({}),
      persist: () => settings.reset(),
    })) {
      setDirty(false);
      setAttemptedSave(false);
      setConfirmReset(false);
      setConfirmClearKey(false);
      setInputEpoch((epoch) => epoch + 1);
      void refresh();
    }
  };

  const busy = settings.saving || catalogState.busy || keyMutation.isPending || clearKeyMutation.isPending;
  const keyPathChanged = draft.keyFilePath.trim() !== settings.values.keyFilePath.trim();
  const hasRevisionConflict = dirty && !catalogState.busy && settings.revision !== draft.revision;

  const agySourceHint =
    data?.resolvedPaths.agySource === "path"
      ? `当前通过 PATH 自动找到：${data.resolvedPaths.agyPath}`
      : data?.resolvedPaths.agySource === "default"
        ? `当前使用默认位置：${data.resolvedPaths.agyPath}`
        : data?.resolvedPaths.agySource === "missing"
          ? "未在默认位置或 PATH 找到 agy，请手动填写完整路径。"
          : "留空先检查默认安装位置，再通过 PATH 自动探测。";

  return (
    <View style={{ gap: layout.compact ? 16 : 22 }}>
      <ReadinessSummaryCard
        theme={theme}
        host={host}
        layout={layout}
        data={data}
        loading={loadingDiagnostics}
        error={diagnosticsError}
        check={check}
        dirty={dirty}
        onTest={onTest}
        onOpenDiagnostics={onOpenDiagnostics}
      />

      {dirty ? (
        <NoticeBanner
          theme={theme}
          tone={hasRevisionConflict ? "warning" : "accent"}
          icon={hasRevisionConflict ? "AlertTriangle" : "Save"}
          title={hasRevisionConflict ? "检测到其他客户端已更新设置" : "有尚未保存的设置更改"}
          detail={
            hasRevisionConflict
              ? "直接保存会触发版本冲突保护；建议放弃本地草稿以加载最新配置后重新修改。"
              : validation.summary && attemptedSave
                ? validation.summary
                : catalogState.persistence === "failed" ? catalogState.saveError : SETTINGS_EFFECT_HINT
          }
          actions={
            <>
              <InlineButton
                theme={theme}
                label={settings.saving ? "保存中…" : "保存设置"}
                icon="Check"
                variant="primary"
                compact
                disabled={busy}
                onPress={() => {
                  void save();
                }}
              />
              <InlineButton
                theme={theme}
                label="放弃修改"
                icon="RotateCcw"
                variant="secondary"
                compact
                disabled={busy}
                onPress={discard}
              />
            </>
          }
        />
      ) : null}

      <SettingsSection title="AnyRouter 密钥">
        <SettingsCard>
          <SettingsRow
            label={
              data?.keyStatus.configured
                ? `已配置 · ${data.keyStatus.masked ?? "已隐藏"}`
                : "尚未配置有效密钥"
            }
            hint={data?.keyStatus.path ?? "真实密钥以 0o600 权限单独保存在本机 Gateway Key File。"}
            error={data?.keyStatus.error}
          >
            <StatusDot
              theme={theme}
              tone={data?.keyStatus.configured ? "success" : "warning"}
            />
          </SettingsRow>
          <SettingsInput
            ref={keyInput}
            label="录入或更换密钥"
            secureTextEntry
            placeholder="输入 AnyRouter API key"
            disabled={busy}
            onChangeText={(value) => {
              setApiKey(value);
              if (confirmClearKey) setConfirmClearKey(false);
            }}
          />
          <SettingsAction
            label="安全写入 Gateway Key File"
            hint={
              keyPathChanged
                ? "下方「密钥文件路径」有未保存改动，请先保存设置再写入新路径。"
                : "密钥不会写入 Paseo 通用设置文档；保存成功后自动清空输入框。"
            }
            actionLabel={keyMutation.isPending ? "保存中…" : "保存密钥"}
            disabled={busy || !apiKey.trim() || keyPathChanged}
            error={keyMutation.error?.message}
            onPress={() => keyMutation.mutate()}
          />
          {data?.keyStatus.configured ? (
            <SettingsRow
              label="移除已保存的密钥"
              hint={
                keyPathChanged
                  ? "下方「密钥文件路径」有未保存改动，请先保存设置或放弃修改后再清除密钥。"
                  : confirmClearKey
                    ? "确认后会清空当前主机上的 Gateway Key File，新请求将无法通过上游鉴权。"
                    : "需要切换账号或彻底注销本机凭据时使用。"
              }
              error={clearKeyMutation.error?.message}
            >
              {confirmClearKey ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <InlineButton
                    theme={theme}
                    label={clearKeyMutation.isPending ? "清除中…" : "确认清除"}
                    icon="Trash2"
                    variant="danger"
                    compact
                    disabled={busy}
                    onPress={() => clearKeyMutation.mutate()}
                  />
                  <InlineButton
                    theme={theme}
                    label="取消"
                    variant="secondary"
                    compact
                    disabled={busy}
                    onPress={() => setConfirmClearKey(false)}
                  />
                </View>
              ) : (
                <InlineButton
                  theme={theme}
                  label="清除密钥"
                  icon="Trash2"
                  variant="secondary"
                  compact
                  disabled={busy || keyPathChanged}
                  onPress={() => setConfirmClearKey(true)}
                />
              )}
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <View key={inputEpoch} style={{ gap: layout.compact ? 16 : 22 }}>
        <SettingsSection title="常用设置">
          <SettingsCard>
            <SettingsInput
              label="密钥文件路径"
              hint={
                !draft.keyFilePath.trim() && data?.resolvedPaths.keyFilePath
                  ? `留空沿用主机默认位置（当前：${data.resolvedPaths.keyFilePath}）。`
                  : "留空沿用主机默认位置（Linux ~/.config/paseo/agy-anyrouter.key；Windows %LOCALAPPDATA%\\Paseo\\agy-any\\anyrouter.key）。"
              }
              initialValue={draft.keyFilePath}
              placeholder={data?.resolvedPaths.keyFilePath ?? "默认密钥文件"}
              disabled={busy}
              onChangeText={(value) => edit("keyFilePath", value)}
            />
            <SettingsInput
              label="AGY 可执行文件"
              hint={agySourceHint}
              initialValue={draft.agyPath}
              placeholder={data?.resolvedPaths.agyPath ?? "自动探测"}
              disabled={busy}
              onChangeText={(value) => edit("agyPath", value)}
            />
            <SettingsSelect
              label="默认权限模式"
              hint={
                draft.defaultMode === "full-access"
                  ? "注意：完整访问会自动批准全部工具调用，请仅在受信任的工作区启用；会话内仍可随时切换。"
                  : "用于新建或重新打开会话的初始模式；会话中可随时调整。"
              }
              value={draft.defaultMode}
              options={[
                { value: "default", label: "默认：执行前询问（推荐）" },
                { value: "accept-edits", label: "自动接受编辑" },
                { value: "plan", label: "计划模式" },
                { value: "full-access", label: "完整访问：自动批准工具" },
              ]}
              disabled={busy}
              onValueChange={(value) => edit("defaultMode", value)}
            />
            <SettingsSelect
              label="默认思考档位"
              hint="切到不支持高档位的模型时会自动夹紧，切回支持的模型时无损恢复偏好。"
              value={draft.defaultThinkingLevel}
              options={THINKING_LEVEL_VALUES.map((value) => ({
                value,
                label: THINKING_LEVEL_LABELS[value],
              }))}
              disabled={busy}
              onValueChange={(value) => edit("defaultThinkingLevel", value)}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          title="高级设置"
          trailing={
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {hostSummaryHost(draft.upstreamBaseUrl)} · {draft.models.length} 个模型
            </Text>
          }
        >
          <SettingsCard>
            <SettingsSwitch
              label="展开上游、代理、超时与模型目录"
              hint="默认配置已适配 AnyRouter 标准环境；需要自定义上游、认证代理或扩展模型时展开。"
              value={advanced}
              onValueChange={setAdvanced}
            />
          </SettingsCard>
        </SettingsSection>

        {advanced ? (
          <View style={{ gap: layout.compact ? 16 : 22 }}>
            <SettingsSection title="上游与连接">
              <SettingsCard>
                <SettingsInput
                  label="上游 Base URL"
                  hint={`留空或填写完整地址，默认 ${DEFAULT_UPSTREAM_BASE_URL}。`}
                  initialValue={draft.upstreamBaseUrl}
                  placeholder={DEFAULT_UPSTREAM_BASE_URL}
                  disabled={busy}
                  error={fieldErrors.upstreamBaseUrl}
                  onChangeText={(value) => edit("upstreamBaseUrl", value)}
                />
                <SettingsInput
                  key={maskProxy ? "proxy-masked" : "proxy-plain"}
                  label="代理 URL"
                  hint="留空跟随主机的 HTTPS_PROXY / HTTP_PROXY 与 NO_PROXY；支持带用户名密码的 HTTP/HTTPS 代理。"
                  secureTextEntry={maskProxy}
                  initialValue={draft.proxyUrl}
                  placeholder="例如 http://127.0.0.1:7890"
                  disabled={busy}
                  error={fieldErrors.proxyUrl}
                  onChangeText={(value) => edit("proxyUrl", value)}
                />
                <SettingsSwitch
                  label="掩码隐藏代理 URL"
                  hint="包含用户名或密码时建议开启掩码，普通本地端口代理可关闭以便核对。"
                  value={maskProxy}
                  disabled={busy}
                  onValueChange={setMaskProxy}
                />
                <SettingsInput
                  label="连接超时（秒）"
                  hint="TCP / TLS / 代理隧道握手预算，范围 1–120 秒。"
                  initialValue={draft.connectTimeoutText}
                  placeholder="10"
                  disabled={busy}
                  error={fieldErrors.connectTimeoutSeconds}
                  onChangeText={(value) => edit("connectTimeoutText", value)}
                />
                <SettingsInput
                  label="总生成超时（秒）"
                  hint="单次非流式生成总预算（含连接与等待完整响应），范围 30–7200 秒。"
                  initialValue={draft.requestTimeoutText}
                  placeholder="1800"
                  disabled={busy}
                  error={fieldErrors.requestTimeoutSeconds}
                  onChangeText={(value) => edit("requestTimeoutText", value)}
                />
                <SettingsInput
                  label="SSE 心跳间隔（秒）"
                  hint="等待上游响应期间向 AGY 发送本地心跳的周期，范围 1–60 秒。"
                  initialValue={draft.heartbeatIntervalText}
                  placeholder="10"
                  disabled={busy}
                  error={fieldErrors.heartbeatIntervalSeconds}
                  onChangeText={(value) => edit("heartbeatIntervalText", value)}
                />
              </SettingsCard>
            </SettingsSection>

            <SettingsSection title="模型目录">
              <ModelEditor
                theme={theme}
                layout={layout}
                initialModels={draft.models}
                disabled={busy}
                showValidation={attemptedSave}
                onChange={(models) => edit("models", models)}
              />
            </SettingsSection>
          </View>
        ) : null}
      </View>

      <SettingsSection title="保存与重置">
        <SettingsCard>
          <SettingsAction
            label={dirty ? "保存本页更改" : "当前配置已是最新"}
            hint={
              hasRevisionConflict
                ? "检测到其他客户端修改了设置，请先放弃本地草稿以同步最新版本。"
                : SETTINGS_EFFECT_HINT
            }
            error={(attemptedSave ? validation.summary : null) ?? catalogState.saveError}
            actionLabel={settings.saving ? "保存中…" : "保存设置"}
            disabled={busy || !dirty}
            onPress={() => {
              void save();
            }}
          />
          {dirty ? (
            <SettingsAction
              label="放弃未保存的更改"
              actionLabel="放弃修改"
              disabled={busy}
              onPress={discard}
            />
          ) : null}
          <SettingsRow
            label="恢复默认设置"
            hint={
              confirmReset
                ? "确认后将把路径、默认模式、代理、超时与模型目录恢复为出厂默认值；独立的 Gateway Key File 不会被删除。"
                : "不影响已保存的 AnyRouter 密钥文件。"
            }
          >
            {confirmReset ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <InlineButton
                  theme={theme}
                  label={settings.saving ? "重置中…" : "确认恢复默认"}
                  icon="RotateCcw"
                  variant="danger"
                  compact
                  disabled={busy}
                  onPress={() => {
                    void resetDefaults();
                  }}
                />
                <InlineButton
                  theme={theme}
                  label="取消"
                  variant="secondary"
                  compact
                  disabled={busy}
                  onPress={() => setConfirmReset(false)}
                />
              </View>
            ) : (
              <InlineButton
                theme={theme}
                label="恢复默认"
                icon="RotateCcw"
                variant="secondary"
                compact
                disabled={busy}
                onPress={() => setConfirmReset(true)}
              />
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function SettingsScreen({
  connectionCheck,
  onOpenDiagnostics,
  ...props
}: PluginSurfaceProps & {
  connectionCheck: ConnectionCheck;
  onOpenDiagnostics(): void;
}) {
  const settings = useSettings(pluginSettings);
  const paseo = usePaseo();
  const [catalogUpdate] = useState(() => createCatalogUpdate(paseo));
  const catalogState = useSyncExternalStore(
    catalogUpdate.subscribe,
    catalogUpdate.getSnapshot,
    catalogUpdate.getSnapshot,
  );
  const testConnection = useRpc(testConnectionRpc);
  const { query, refresh } = useDiagnostics(props.host.id);
  const check = useSyncExternalStore(
    connectionCheck.subscribe,
    connectionCheck.getSnapshot,
    connectionCheck.getSnapshot,
  );

  useEffect(() => {
    if (check.result) {
      void refresh();
    }
  }, [check.result, refresh]);

  const [confirmInvalidReset, setConfirmInvalidReset] = useState(false);
  const catalogNotice = (
    <CatalogUpdateNotice
      theme={props.theme}
      state={catalogState}
      onRetry={() => { void catalogUpdate.retry(); }}
    />
  );

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="agy·any 设置">
        {catalogNotice}
        <SettingsCard>
          <SettingsRow
            label={settings.status === "loading" ? "正在读取主机设置…" : "无法读取设置"}
            error={settings.status === "loading" ? null : "主机设置无法读取或校验未通过，请重试加载或检查设置。"}
            hint={
              settings.status === "invalid"
                ? "已保留原有设置文件。可重试加载，或在确认后恢复默认配置（不会影响独立密钥文件）。"
                : undefined
            }
          />
          {settings.status !== "loading" ? (
            <SettingsAction
              label="重新连接并读取设置"
              actionLabel="重试"
              disabled={settings.saving || catalogState.busy}
              onPress={() => {
                void settings.reload();
              }}
            />
          ) : null}
          {settings.status === "invalid" ? (
            <SettingsRow
              label="恢复默认设置以修复配置"
              hint={
                confirmInvalidReset
                  ? "确认后将覆盖当前无效设置文档并恢复为默认值；Gateway Key File 不受影响。"
                  : "仅当无法手动修复设置文件时使用。"
              }
              error={catalogState.saveError}
            >
              {confirmInvalidReset ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <InlineButton
                    theme={props.theme}
                    label={settings.saving ? "恢复中…" : "确认恢复默认"}
                    icon="RotateCcw"
                    variant="danger"
                    compact
                    disabled={settings.saving || catalogState.busy}
                    onPress={() => {
                      void catalogUpdate.write({
                        intent: "reset",
                        before: null,
                        after: PluginSettingsSchema.parse({}),
                        persist: () => settings.reset(),
                      }).then((ok) => {
                        if (ok) {
                          setConfirmInvalidReset(false);
                          void refresh();
                        }
                      });
                    }}
                  />
                  <InlineButton
                    theme={props.theme}
                    label="取消"
                    variant="secondary"
                    compact
                    disabled={settings.saving || catalogState.busy}
                    onPress={() => setConfirmInvalidReset(false)}
                  />
                </View>
              ) : (
                <InlineButton
                  theme={props.theme}
                  label="恢复默认"
                  icon="RotateCcw"
                  variant="secondary"
                  compact
                  disabled={settings.saving || catalogState.busy}
                  onPress={() => setConfirmInvalidReset(true)}
                />
              )}
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <View style={{ gap: props.layout.compact ? 16 : 22 }}>
      {catalogNotice}
      <SettingsEditor
        settings={settings}
        catalogUpdate={catalogUpdate}
        catalogState={catalogState}
        data={query.data}
        refresh={refresh}
        theme={props.theme}
        host={props.host}
        layout={props.layout}
        check={check}
        loadingDiagnostics={query.isLoading}
        diagnosticsError={query.error instanceof Error ? query.error.message : null}
        onTest={() => {
          void connectionCheck.run(() => testConnection({}));
        }}
        onOpenDiagnostics={onOpenDiagnostics}
      />
    </View>
  );
}
