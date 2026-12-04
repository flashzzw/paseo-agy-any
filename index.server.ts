import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { gatewaySource } from "./server/gateway-source.js";

function materializeGateway(root: string): string {
  const runtime = join(root, "runtime");
  const digest = createHash("sha256").update(gatewaySource).digest("hex");
  const launcher = join(runtime, `gateway-${digest}.py`);
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  try {
    if (readFileSync(launcher, "utf8") === gatewaySource) {
      return launcher;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const temporary = mkdtempSync(join(runtime, ".gateway-"));
  try {
    const staged = join(temporary, "gateway.py");
    writeFileSync(staged, gatewaySource, { mode: 0o600 });
    renameSync(staged, launcher);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return launcher;
}

export default function contribute(server: PluginServerContext) {
  const home = homedir();
  const windows = process.platform === "win32";
  const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const root = windows
    ? join(localAppData, "Paseo", "agy-any")
    : join(home, ".local", "share", "paseo", "agy-any");
  const launcher = materializeGateway(root);
  const agy = windows
    ? join(localAppData, "agy", "bin", "agy.exe")
    : join(home, ".local", "bin", "agy");
  const python = windows ? "C:\\ProgramData\\miniconda3\\python.exe" : "/usr/bin/python3";
  const key = windows
    ? join(root, "anyrouter.key")
    : join(home, ".config", "paseo", "agy-anyrouter.key");
  const command = [python, "-I", launcher, agy, root, key] as const;

  const provider = runAcpProvider({
    id: "agy-any",
    label: "agy·any",
    description: "Antigravity ACP via AnyRouter with non-streaming generation",
    command,
    acpOptions: {
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      loadReplayQuietPeriodMs: 200,
      autoAcceptMode: {
        nativeMode: "default",
        default: true,
        mode: {
          id: "full-access",
          label: "Full access",
          description: "Approve tool requests without asking.",
          icon: "ShieldOff",
          colorTier: "dangerous",
        },
      },
    },
  });

  server.registerProvider({
    ...provider,
    async getCatalogCacheKey(options) {
      try {
        const hash = createHash("sha256");
        hash.update(await readFile(launcher));
        hash.update("\0");
        hash.update(JSON.stringify({
          command: options.launch?.command ?? command[0],
          args: options.launch?.args ?? command.slice(1),
          perModelThinkingOptions: true,
          defaultMode: "full-access",
        }));
        return hash.digest("hex");
      } catch {
        return undefined;
      }
    },
  });
  return () => {};
}
