import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_MODELS,
  THINKING_LEVEL_LABELS,
  THINKING_LEVEL_VALUES,
  type ModelEntry,
  type ThinkingLevel,
} from "../shared/contracts.ts";
import { InlineButton, monoFont } from "./ui-kit.tsx";

interface ModelRowState {
  rowKey: number;
  model: ModelEntry;
}

function cloneDefaultModels(): ModelEntry[] {
  return DEFAULT_MODELS.map((model) => ({
    ...model,
    thinkingLevels: [...model.thinkingLevels],
  }));
}

function modelsMatchDefaults(models: readonly ModelEntry[]): boolean {
  if (models.length !== DEFAULT_MODELS.length) {
    return false;
  }
  return models.every((model, index) => {
    const preset = DEFAULT_MODELS[index];
    return (
      model.id.trim() === preset.id &&
      model.label.trim() === preset.label &&
      model.thinkingLevels.length === preset.thinkingLevels.length &&
      model.thinkingLevels.every((level, levelIndex) => level === preset.thinkingLevels[levelIndex])
    );
  });
}

function duplicateIdSet(rows: readonly ModelRowState[]): Set<string> {
  const counts = new Map<string, number>();
  for (const { model } of rows) {
    const id = model.id.trim();
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [id, count] of counts) {
    if (count > 1) duplicates.add(id);
  }
  return duplicates;
}

export function ModelEditor({
  theme,
  layout,
  initialModels,
  disabled,
  showValidation,
  onChange,
}: Pick<PluginSurfaceProps, "theme" | "layout"> & {
  initialModels: ModelEntry[];
  disabled: boolean;
  showValidation: boolean;
  onChange(models: ModelEntry[]): void;
}) {
  const nextKey = useRef(initialModels.length);
  const [rows, setRows] = useState<ModelRowState[]>(() =>
    initialModels.map((model, rowKey) => ({ rowKey, model })),
  );

  const commit = (next: ModelRowState[]) => {
    setRows(next);
    onChange(next.map((row) => row.model));
  };

  const editRow = (rowKey: number, values: Partial<ModelEntry>) => {
    commit(
      rows.map((row) =>
        row.rowKey === rowKey ? { ...row, model: { ...row.model, ...values } } : row,
      ),
    );
  };

  const toggleLevel = (rowKey: number, current: readonly ThinkingLevel[], level: ThinkingLevel) => {
    const included = current.includes(level);
    if (included && current.length === 1) {
      return;
    }
    const nextLevels = THINKING_LEVEL_VALUES.filter((candidate) =>
      candidate === level ? !included : current.includes(candidate),
    );
    editRow(rowKey, { thinkingLevels: nextLevels });
  };

  const resetDefaults = () => {
    const defaults = cloneDefaultModels();
    const nextRows = defaults.map((model) => ({ rowKey: nextKey.current++, model }));
    commit(nextRows);
  };

  const duplicates = duplicateIdSet(rows);
  const isDefaultCatalog = modelsMatchDefaults(rows.map((row) => row.model));

  return (
    <View style={{ gap: layout.compact ? 10 : 12 }}>
      {rows.map(({ rowKey, model }) => {
        const trimmedId = model.id.trim();
        const trimmedLabel = model.label.trim();
        const idError =
          trimmedId && duplicates.has(trimmedId)
            ? "模型 ID 与其他条目重复。"
            : showValidation && !trimmedId
              ? "请填写上游支持的完整模型 ID。"
              : null;
        const labelError = showValidation && !trimmedLabel ? "请填写显示名称。" : null;
        const canRemove = !disabled && rows.length > 1;

        return (
          <SettingsCard key={rowKey}>
            <View
              style={{
                paddingHorizontal: layout.compact ? 12 : 16,
                paddingVertical: 10,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 14,
                    fontWeight: "600",
                  }}
                >
                  {trimmedLabel || "未命名模型"}
                </Text>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontFamily: monoFont(layout.platform),
                  }}
                >
                  {trimmedId || "等待填写模型 ID"}
                </Text>
              </View>
              <InlineButton
                theme={theme}
                label="移除"
                icon="Trash2"
                variant="ghost"
                compact
                disabled={!canRemove}
                accessibilityLabel={`移除模型 ${trimmedLabel || trimmedId || rowKey}`}
                onPress={() => commit(rows.filter((row) => row.rowKey !== rowKey))}
              />
            </View>
            <SettingsInput
              label="模型 ID"
              initialValue={model.id}
              placeholder="例如 gemini-4-neon"
              disabled={disabled}
              error={idError}
              onChangeText={(id) => editRow(rowKey, { id })}
            />
            <SettingsInput
              label="显示名称"
              initialValue={model.label}
              placeholder="会话模型选择器中展示的名称"
              disabled={disabled}
              error={labelError}
              onChangeText={(label) => editRow(rowKey, { label })}
            />
            <SettingsRow
              label="允许的思考档位"
              hint={
                model.thinkingLevels.length === 1
                  ? "至少保留一个思考档位；再勾选其他档位后可取消当前项。"
                  : "切模型时会自动夹紧到允许范围，切回高档模型自动恢复偏好。"
              }
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
                {THINKING_LEVEL_VALUES.map((level) => {
                  const active = model.thinkingLevels.includes(level);
                  const locked = active && model.thinkingLevels.length === 1;
                  const chipDisabled = disabled || locked;
                  return (
                    <Pressable
                      key={level}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: active, disabled: chipDisabled }}
                      disabled={chipDisabled}
                      onPress={() => toggleLevel(rowKey, model.thinkingLevels, level)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 999,
                        borderWidth: 1,
                        backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        opacity: disabled ? 0.45 : locked ? 0.72 : pressed ? 0.8 : 1,
                      })}
                    >
                      {active ? (
                        <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                      ) : null}
                      <Text
                        style={{
                          color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                          fontSize: 12,
                          fontWeight: active ? "600" : "500",
                        }}
                      >
                        {THINKING_LEVEL_LABELS[level]}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </SettingsRow>
          </SettingsCard>
        );
      })}
      <SettingsCard>
        <SettingsAction
          label="添加自定义模型"
          hint={`当前目录共 ${rows.length} 个模型；保存设置后立即同步会话选择器。`}
          actionLabel="添加模型"
          disabled={disabled}
          onPress={() =>
            commit([
              ...rows,
              {
                rowKey: nextKey.current++,
                model: { id: "", label: "", thinkingLevels: ["low", "medium", "high"] },
              },
            ])
          }
        />
        {!isDefaultCatalog ? (
          <SettingsAction
            label="恢复内置模型目录"
            hint="重置为默认内置的 Gemini 4 Neon 与 Gemini 4 Carbon。"
            actionLabel="恢复默认"
            disabled={disabled}
            onPress={resetDefaults}
          />
        ) : null}
      </SettingsCard>
    </View>
  );
}
