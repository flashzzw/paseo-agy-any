import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { PROVIDER_ID, type PluginSettingsValues } from "../shared/contracts.ts";

export interface CatalogUpdateApi {
  config: { get(): Promise<{ config: { providers: Record<string, unknown> } }> };
  providers: Pick<PluginPaseoApi["providers"], "refresh" | "snapshot">;
}

export interface CatalogUpdateState {
  busy: boolean;
  persistence: "idle" | "saving" | "saved" | "failed";
  intent: "save" | "reset";
  catalog: "idle" | "skipped" | "updating" | "ready" | "failed";
  staticOverride: "unknown" | "none" | "present";
  saveError: string | null;
  catalogError: string | null;
}

export interface SettingsWrite {
  intent: "save" | "reset";
  before: PluginSettingsValues | null;
  after: PluginSettingsValues;
  persist(): Promise<boolean>;
}

export function catalogSettingsChanged(
  before: PluginSettingsValues | null,
  after: PluginSettingsValues,
): boolean {
  if (!before) return true;
  const catalog = (values: PluginSettingsValues) => ({
    agyPath: values.agyPath,
    defaultMode: values.defaultMode,
    defaultThinkingLevel: values.defaultThinkingLevel,
    models: values.models,
  });
  return JSON.stringify(catalog(before)) !== JSON.stringify(catalog(after));
}

export function createCatalogUpdate(paseo: CatalogUpdateApi) {
  let state: CatalogUpdateState = {
    busy: false,
    persistence: "idle",
    intent: "save",
    catalog: "idle",
    staticOverride: "unknown",
    saveError: null,
    catalogError: null,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<CatalogUpdateState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const refreshCatalog = async () => {
    update({ catalog: "updating", staticOverride: "unknown", catalogError: null });
    try {
      const { config } = await paseo.config.get();
      const record = (value: unknown): Record<string, unknown> | null =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? value as Record<string, unknown>
          : null;
      const models = record(config.providers[PROVIDER_ID])?.models;
      update({ staticOverride: Array.isArray(models) && models.length > 0 ? "present" : "none" });
    } catch {
      update({ staticOverride: "unknown" });
    }
    try {
      const result = await paseo.providers.refresh({ providers: [PROVIDER_ID] });
      if (!result.acknowledged) {
        update({ catalog: "failed", catalogError: "主机未确认目录刷新，请重试。" });
        return;
      }
      const snapshot = await paseo.providers.snapshot();
      const entry = snapshot.entries.find((item) => item.provider === PROVIDER_ID);
      if (!entry || !entry.enabled || entry.status !== "ready" || entry.error) {
        update({
          catalog: "failed",
          catalogError: "agy·any 目录尚未就绪。请检查插件是否启用及 AGY 路径，再重试目录刷新。",
        });
        return;
      }
      update({ catalog: "ready" });
    } catch {
      update({ catalog: "failed", catalogError: "无法确认目录刷新结果。请检查主机连接后重试。" });
    }
  };

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async write(input: SettingsWrite): Promise<boolean> {
      if (state.busy) return false;
      const needsRefresh = catalogSettingsChanged(input.before, input.after);
      update({ busy: true, persistence: "saving", intent: input.intent, saveError: null });
      let saved: boolean;
      try {
        saved = await input.persist();
      } catch {
        saved = false;
      }
      if (!saved) {
        update({ busy: false, persistence: "failed", saveError: "设置未能保存。请检查版本冲突或主机连接后重试。" });
        return false;
      }
      update({ persistence: "saved" });
      if (needsRefresh) {
        await refreshCatalog();
      } else if (state.catalog !== "failed") {
        update({ catalog: "skipped" });
      }
      update({ busy: false });
      return true;
    },
    async retry(): Promise<void> {
      if (state.busy || state.persistence !== "saved") return;
      update({ busy: true });
      await refreshCatalog();
      update({ busy: false });
    },
  };
}

export type CatalogUpdate = ReturnType<typeof createCatalogUpdate>;
