import type { AcpConfigChange, AcpConfigureContext, AcpContext, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderCatalog, ProviderConfigState, ProviderModel, ProviderThinkingOption } from "@getpaseo/plugin/server/provider";
import {
  THINKING_LEVEL_LABELS,
  THINKING_LEVEL_VALUES,
  type ModelEntry,
  type ThinkingLevel,
} from "../shared/contracts.ts";

export interface ThinkingPolicyConfig {
  models: readonly ModelEntry[];
  defaultThinkingLevel: ThinkingLevel;
}

interface SessionThinkingState {
  config: ThinkingPolicyConfig;
  model: string;
  preferredLevel: ThinkingLevel;
  lockedTurnLevel: ThinkingLevel | null;
}

export class UnavailableModelError extends Error {
  constructor() {
    super("AnyRouter model is unavailable in this session's configuration. Select a configured model and reopen the session.");
  }
}

function copyConfig(config: ThinkingPolicyConfig): ThinkingPolicyConfig {
  return {
    defaultThinkingLevel: config.defaultThinkingLevel,
    models: config.models.map((model) => ({ ...model, thinkingLevels: [...model.thinkingLevels] })),
  };
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVEL_VALUES as readonly string[]).includes(value);
}

/**
 * Owns the per-session Thinking Policy and model catalog presentation behind Paseo's AcpTransformer seam.
 * Switching models clamps the displayed/effective level without destroying the user's preferred level.
 */
export class ThinkingPolicy {
  private readonly getConfig: () => ThinkingPolicyConfig;
  private readonly sessions = new Map<string, SessionThinkingState>();

  constructor(getConfig: () => ThinkingPolicyConfig) {
    this.getConfig = getConfig;
  }

  private findModel(modelId: string | null | undefined, config: ThinkingPolicyConfig): ModelEntry | undefined {
    return config.models.find((entry) => entry.id === (modelId ?? config.models[0]?.id));
  }

  allowedLevels(modelId?: string | null, config = this.getConfig()): readonly ThinkingLevel[] {
    return this.findModel(modelId, config)?.thinkingLevels ?? [];
  }

  clampLevel(level: ThinkingLevel, modelId?: string | null, config = this.getConfig()): ThinkingLevel {
    const allowed = this.allowedLevels(modelId, config);
    if (allowed.length === 0) throw new UnavailableModelError();
    if (allowed.includes(level)) {
      return level;
    }
    const configuredDefault = config.defaultThinkingLevel;
    if (allowed.includes(configuredDefault)) {
      return configuredDefault;
    }
    return allowed[allowed.length - 1];
  }

  private ensureSession(sessionId: string): SessionThinkingState {
    if (!this.sessions.has(sessionId)) this.openSession(sessionId);
    return this.sessions.get(sessionId)!;
  }

  openSession(sessionId: string, config = this.getConfig(), modelId?: string, thinkingOption?: string): void {
    const snapshot = copyConfig(config);
    const model = this.findModel(modelId, snapshot);
    if (!model) throw new UnavailableModelError();
    if (thinkingOption !== undefined && (!isThinkingLevel(thinkingOption) || !model.thinkingLevels.includes(thinkingOption))) {
      throw new Error("Unsupported AnyRouter thinking level for the selected model. Select an available thinking level.");
    }
    const state: SessionThinkingState = {
      config: snapshot,
      model: model.id,
      preferredLevel: thinkingOption as ThinkingLevel | undefined ?? snapshot.defaultThinkingLevel,
      lockedTurnLevel: null,
    };
    this.sessions.set(sessionId, state);
  }

  releaseSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  setSessionModel(sessionId: string, modelId: string): void {
    const state = this.ensureSession(sessionId);
    if (!this.findModel(modelId, state.config)) throw new UnavailableModelError();
    state.model = modelId;
  }

  setPreferredLevel(sessionId: string, level: string): { ok: true; effectiveLevel: ThinkingLevel } | { ok: false; message: string } {
    const state = this.ensureSession(sessionId);
    const allowed = this.allowedLevels(state.model, state.config);
    if (!isThinkingLevel(level) || !allowed.includes(level)) {
      return { ok: false, message: `Unsupported AnyRouter thinking level: ${level}` };
    }
    state.preferredLevel = level;
    return { ok: true, effectiveLevel: this.clampLevel(state.preferredLevel, state.model, state.config) };
  }

  /** Freeze the effective thinking level at the start of a user turn so mid-turn edits stay consistent. */
  beginTurn(sessionId: string): ThinkingLevel {
    const state = this.ensureSession(sessionId);
    const effective = state.lockedTurnLevel ?? this.clampLevel(state.preferredLevel, state.model, state.config);
    state.lockedTurnLevel = effective;
    return effective;
  }

  endTurn(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state) {
      state.lockedTurnLevel = null;
    }
  }

  effectiveLevel(sessionId: string | null, modelOverride?: string | null): ThinkingLevel {
    if (!sessionId) {
      const config = this.getConfig();
      return this.clampLevel(config.defaultThinkingLevel, modelOverride, config);
    }
    const state = this.ensureSession(sessionId);
    const model = modelOverride ?? state.model;
    if (!this.findModel(model, state.config)) throw new UnavailableModelError();
    return state.lockedTurnLevel ?? this.clampLevel(state.preferredLevel, model, state.config);
  }

  thinkingOptionsForModel(modelId?: string | null, config = this.getConfig()): ProviderThinkingOption[] {
    const allowed = this.allowedLevels(modelId, config);
    if (allowed.length === 0) return [];
    const defaultOption = this.clampLevel(config.defaultThinkingLevel, modelId, config);
    return allowed.map((level) => ({
      id: level,
      label: THINKING_LEVEL_LABELS[level],
      isDefault: level === defaultOption,
    }));
  }

  decorateModel(model: ProviderModel, config = this.getConfig()): ProviderModel {
    const entry = this.findModel(model.id, config);
    const thinkingOptions = this.thinkingOptionsForModel(model.id, config);
    const defaultThinkingOptionId = entry ? this.clampLevel(config.defaultThinkingLevel, model.id, config) : undefined;
    return {
      ...model,
      label: entry?.label ?? model.label,
      thinkingOptions,
      defaultThinkingOptionId,
    };
  }

  createAcpTransformer(config = this.getConfig()): AcpTransformer {
    const catalogConfig = copyConfig(config);
    return {
      discover: (catalog: ProviderCatalog): ProviderCatalog => {
        const models = catalog.models.filter((model) => this.findModel(model.id, catalogConfig)).map((model) => this.decorateModel(model, catalogConfig));
        const defaultModel = models.find((model) => model.id === catalog.defaultModel)?.id ?? models[0]?.id;
        return {
          ...catalog,
          models,
          defaultModel,
          thinkingOptions: defaultModel ? this.thinkingOptionsForModel(defaultModel, catalogConfig) : [],
          defaultThinkingOption: defaultModel ? this.clampLevel(catalogConfig.defaultThinkingLevel, defaultModel, catalogConfig) : undefined,
        };
      },

      configure: async (change: AcpConfigChange, context: AcpConfigureContext): Promise<"handled" | "pass"> => {
        if (change.target === "thinking") {
          const state = this.ensureSession(context.sessionId);
          if (change.value === null) {
            state.preferredLevel = state.config.defaultThinkingLevel;
            return "handled";
          }
          const result = this.setPreferredLevel(context.sessionId, change.value);
          if (!result.ok) {
            throw new Error(result.message);
          }
          return "handled";
        }
        if (change.target === "model" && change.value) {
          const state = this.ensureSession(context.sessionId);
          if (!this.findModel(change.value, state.config)) throw new UnavailableModelError();
          await context.apply(change);
          this.setSessionModel(context.sessionId, change.value);
          return "handled";
        }
        return "pass";
      },

      config: (snapshot: ProviderConfigState, context: AcpContext): ProviderConfigState => {
        const state = this.ensureSession(context.sessionId);
        if (snapshot.model) {
          this.setSessionModel(context.sessionId, snapshot.model);
        }
        const activeModel = snapshot.model ?? state.model;
        return {
          ...snapshot,
          models: snapshot.models.filter((model) => this.findModel(model.id, state.config)).map((model) => this.decorateModel(model, state.config)),
          thinkingOptions: this.thinkingOptionsForModel(activeModel, state.config),
          thinkingOption: this.clampLevel(state.preferredLevel, activeModel, state.config),
        };
      },
    };
  }
}
