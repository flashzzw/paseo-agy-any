import type { AcpConfigChange, AcpConfigureContext, AcpContext, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderCatalog, ProviderConfigState, ProviderModel, ProviderThinkingOption } from "@getpaseo/plugin/server/provider";
import {
  DEFAULT_MODEL_ID,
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
  model: string;
  preferredLevel: ThinkingLevel;
  lockedTurnLevel: ThinkingLevel | null;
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

  private findModel(modelId: string | null | undefined): ModelEntry | undefined {
    if (!modelId) {
      return undefined;
    }
    return this.getConfig().models.find((entry) => entry.id === modelId);
  }

  allowedLevels(modelId?: string | null): readonly ThinkingLevel[] {
    const entry = this.findModel(modelId);
    return entry ? entry.thinkingLevels : THINKING_LEVEL_VALUES;
  }

  clampLevel(level: ThinkingLevel, modelId?: string | null): ThinkingLevel {
    const allowed = this.allowedLevels(modelId);
    if (allowed.includes(level)) {
      return level;
    }
    const configuredDefault = this.getConfig().defaultThinkingLevel;
    if (allowed.includes(configuredDefault)) {
      return configuredDefault;
    }
    return allowed[allowed.length - 1];
  }

  private ensureSession(sessionId: string): SessionThinkingState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      const config = this.getConfig();
      state = {
        model: config.models[0]?.id ?? DEFAULT_MODEL_ID,
        preferredLevel: config.defaultThinkingLevel,
        lockedTurnLevel: null,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  releaseSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  setSessionModel(sessionId: string, modelId: string): void {
    const state = this.ensureSession(sessionId);
    state.model = modelId;
  }

  setPreferredLevel(sessionId: string, level: string): { ok: true; effectiveLevel: ThinkingLevel } | { ok: false; message: string } {
    const state = this.ensureSession(sessionId);
    const allowed = this.allowedLevels(state.model);
    if (!isThinkingLevel(level) || !allowed.includes(level)) {
      return { ok: false, message: `Unsupported AnyRouter thinking level: ${level}` };
    }
    state.preferredLevel = level;
    return { ok: true, effectiveLevel: this.clampLevel(state.preferredLevel, state.model) };
  }

  /** Freeze the effective thinking level at the start of a user turn so mid-turn edits stay consistent. */
  beginTurn(sessionId: string): ThinkingLevel {
    const state = this.ensureSession(sessionId);
    const effective = this.clampLevel(state.preferredLevel, state.model);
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
      return this.clampLevel(this.getConfig().defaultThinkingLevel, modelOverride);
    }
    const state = this.ensureSession(sessionId);
    const model = modelOverride ?? state.model;
    const base = state.lockedTurnLevel ?? state.preferredLevel;
    return this.clampLevel(base, model);
  }

  thinkingOptionsForModel(modelId?: string | null): ProviderThinkingOption[] {
    const allowed = this.allowedLevels(modelId);
    const defaultOption = this.clampLevel(this.getConfig().defaultThinkingLevel, modelId);
    return allowed.map((level) => ({
      id: level,
      label: THINKING_LEVEL_LABELS[level],
      isDefault: level === defaultOption,
    }));
  }

  decorateModel(model: ProviderModel): ProviderModel {
    const entry = this.findModel(model.id);
    const thinkingOptions = this.thinkingOptionsForModel(model.id);
    const defaultThinkingOptionId = this.clampLevel(this.getConfig().defaultThinkingLevel, model.id);
    return {
      ...model,
      label: entry?.label ?? model.label,
      thinkingOptions,
      defaultThinkingOptionId,
    };
  }

  createAcpTransformer(): AcpTransformer {
    return {
      discover: (catalog: ProviderCatalog): ProviderCatalog => {
        const models = catalog.models.map((model) => this.decorateModel(model));
        const defaultModel = catalog.defaultModel ?? models[0]?.id;
        return {
          ...catalog,
          models,
          thinkingOptions: this.thinkingOptionsForModel(defaultModel),
          defaultThinkingOption: this.clampLevel(this.getConfig().defaultThinkingLevel, defaultModel),
        };
      },

      configure: async (change: AcpConfigChange, context: AcpConfigureContext): Promise<"handled" | "pass"> => {
        if (change.target === "thinking") {
          const state = this.ensureSession(context.sessionId);
          if (change.value === null) {
            state.preferredLevel = this.getConfig().defaultThinkingLevel;
            return "handled";
          }
          const result = this.setPreferredLevel(context.sessionId, change.value);
          if (!result.ok) {
            throw new Error(result.message);
          }
          return "handled";
        }
        if (change.target === "model" && change.value) {
          this.setSessionModel(context.sessionId, change.value);
        }
        return "pass";
      },

      config: (snapshot: ProviderConfigState, context: AcpContext): ProviderConfigState => {
        const state = this.ensureSession(context.sessionId);
        if (snapshot.model) {
          state.model = snapshot.model;
        }
        const activeModel = snapshot.model ?? state.model;
        return {
          ...snapshot,
          models: snapshot.models.map((model) => this.decorateModel(model)),
          thinkingOptions: this.thinkingOptionsForModel(activeModel),
          thinkingOption: this.clampLevel(state.preferredLevel, activeModel),
        };
      },
    };
  }
}
