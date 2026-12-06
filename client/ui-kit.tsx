import type { ReactNode } from "react";
import { Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";

export type SemanticTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function monoFont(platform: PluginSurfaceProps["layout"]["platform"]): string {
  return platform === "ios" ? "Menlo" : "monospace";
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) {
    return `${Math.max(0, Math.round(milliseconds))} ms`;
  }
  if (milliseconds < 60_000) {
    return `${(milliseconds / 1000).toFixed(1)} 秒`;
  }
  const minutes = Math.floor(milliseconds / 60_000);
  const seconds = Math.floor((milliseconds % 60_000) / 1000);
  return `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒`;
}

export function toneColor(theme: PluginSurfaceProps["theme"], tone: SemanticTone): string {
  switch (tone) {
    case "accent":
      return theme.colors.accent;
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function StatusDot({
  theme,
  tone,
  size = 8,
}: {
  theme: PluginSurfaceProps["theme"];
  tone: SemanticTone;
  size?: number;
}) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: toneColor(theme, tone),
        flexShrink: 0,
      }}
    />
  );
}

export function StatusBadge({
  theme,
  label,
  tone = "neutral",
  icon,
  mono,
  platform,
}: {
  theme: PluginSurfaceProps["theme"];
  label: string;
  tone?: SemanticTone;
  icon?: string;
  mono?: boolean;
  platform?: PluginSurfaceProps["layout"]["platform"];
}) {
  const color = tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone);
  const borderColor = tone === "neutral" ? theme.colors.border : color;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor,
      }}
    >
      {icon ? <Icon name={icon} size={12} color={color} /> : <StatusDot theme={theme} tone={tone} size={6} />}
      <Text
        style={{
          color,
          fontSize: 12,
          fontWeight: "600",
          fontVariant: ["tabular-nums"],
          ...(mono && platform ? { fontFamily: monoFont(platform) } : null),
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function InlineButton({
  theme,
  label,
  onPress,
  variant = "secondary",
  icon,
  disabled = false,
  compact = false,
  accessibilityLabel,
}: {
  theme: PluginSurfaceProps["theme"];
  label: string;
  onPress(): void;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  icon?: string;
  disabled?: boolean;
  compact?: boolean;
  accessibilityLabel?: string;
}) {
  const backgroundColor =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? theme.colors.statusDanger
        : variant === "secondary"
          ? theme.colors.surface2
          : "transparent";
  const textColor =
    variant === "primary" || variant === "danger"
      ? theme.colors.accentForeground
      : variant === "ghost"
        ? theme.colors.foregroundMuted
        : theme.colors.foreground;
  const borderColor =
    variant === "secondary"
      ? theme.colors.border
      : variant === "ghost"
        ? "transparent"
        : backgroundColor;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingHorizontal: compact ? 10 : 12,
        paddingVertical: compact ? 6 : 8,
        borderRadius: 8,
        backgroundColor,
        borderWidth: variant === "ghost" ? 0 : 1,
        borderColor,
        opacity: disabled ? 0.45 : pressed ? 0.78 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={14} color={textColor} /> : null}
      <Text
        style={{
          color: textColor,
          fontSize: compact ? 12 : 13,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function NoticeBanner({
  theme,
  tone,
  icon,
  title,
  detail,
  actions,
}: {
  theme: PluginSurfaceProps["theme"];
  tone: SemanticTone;
  icon: string;
  title: string;
  detail?: string | null;
  actions?: ReactNode;
}) {
  const accent = toneColor(theme, tone);
  return (
    <View
      style={{
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: tone === "neutral" ? theme.colors.border : accent,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View style={{ paddingTop: 1 }}>
          <Icon name={icon} size={16} color={accent} />
        </View>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{title}</Text>
          {detail ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{detail}</Text>
          ) : null}
        </View>
      </View>
      {actions ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{actions}</View> : null}
    </View>
  );
}

export function CopyableValueRow({
  theme,
  platform,
  compact,
  label,
  value,
  badge,
  copyable = true,
}: {
  theme: PluginSurfaceProps["theme"];
  platform: PluginSurfaceProps["layout"]["platform"];
  compact: boolean;
  label: string;
  value: string;
  badge?: { label: string; tone: SemanticTone };
  copyable?: boolean;
}) {
  const toast = useToast();

  const handleCopy = async () => {
    try {
      await copyText(value);
      toast.show(`已复制${label}`, { variant: "success", durationMs: 1600 });
    } catch {
      toast.error("无法自动复制，请直接长按或选中文本复制。");
    }
  };

  const containerStyle: ViewStyle = {
    paddingHorizontal: compact ? 12 : 16,
    paddingVertical: 11,
    gap: 6,
  };

  const valueStyle: TextStyle = {
    color: theme.colors.foregroundMuted,
    fontSize: 12,
    lineHeight: 17,
    fontFamily: monoFont(platform),
    flexShrink: 1,
  };

  return (
    <View style={containerStyle}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>{label}</Text>
          {badge ? <StatusBadge theme={theme} label={badge.label} tone={badge.tone} /> : null}
        </View>
        {copyable ? (
          <InlineButton
            theme={theme}
            label="复制"
            icon="Copy"
            variant="ghost"
            compact
            accessibilityLabel={`复制${label}`}
            onPress={() => {
              void handleCopy();
            }}
          />
        ) : null}
      </View>
      <Text selectable style={valueStyle}>
        {value}
      </Text>
    </View>
  );
}
