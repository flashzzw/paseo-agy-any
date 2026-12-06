import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { createConnectionCheck } from "./client/connection-check.ts";
import { DiagnosticsScreen } from "./client/diagnostics.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import {
  DIAGNOSTICS_SCREEN_ID,
  SETTINGS_SCREEN_ID,
  testConnectionRpc,
} from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  const connectionCheck = createConnectionCheck();
  const disposables = [
    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: "配置",
      icon: "SlidersHorizontal",
      Component: (props: PluginSurfaceProps) => (
        <SettingsScreen
          {...props}
          connectionCheck={connectionCheck}
          onOpenDiagnostics={() => client.openSettings(DIAGNOSTICS_SCREEN_ID)}
        />
      ),
    }),
    client.addSettingsScreen({
      id: DIAGNOSTICS_SCREEN_ID,
      title: "诊断",
      icon: "Activity",
      Component: (props: PluginSurfaceProps) => (
        <DiagnosticsScreen
          {...props}
          connectionCheck={connectionCheck}
          onOpenSettings={() => client.openSettings(SETTINGS_SCREEN_ID)}
        />
      ),
    }),
    client.addCommandCenterItem({
      id: "open-settings",
      title: "agy·any：打开设置",
      icon: "Settings",
      keywords: ["anyrouter", "agy", "设置", "配置", "key"],
      context: "global",
      onSelect: ({ openSettings }) => openSettings(SETTINGS_SCREEN_ID),
    }),
    client.addCommandCenterItem({
      id: "test-connection",
      title: "agy·any：测试连接",
      icon: "Activity",
      keywords: ["anyrouter", "agy", "测试", "连接", "诊断", "health", "preflight"],
      context: "global",
      async onSelect({ openSettings, rpc }) {
        openSettings(DIAGNOSTICS_SCREEN_ID);
        await connectionCheck.run(() => rpc(testConnectionRpc, {}));
      },
    }),
  ];
  return () => {
    for (const dispose of disposables.reverse()) dispose();
  };
}
