import { createHash } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderCatalogOptions,
  ProviderInspection,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";
import {
  DEFAULT_UPSTREAM_BASE_URL,
  PluginSettingsSchema,
  type ConnectionTestResult,
  type KeyStatus,
  type PluginSettingsValues,
  type ReadinessSummary,
  type ResolvedPaths,
} from "../shared/contracts.ts";
import { classifyTransportError, sanitizeDiagnosticDetail } from "./telemetry.ts";
import {
  createNodeUpstreamTransport,
  resolveEffectiveProxyUrl,
  type UpstreamTransport,
} from "./upstream-transport.ts";

// Paseo can supply a full launch environment. Keep only paths relevant to discovery.
const CATALOG_ENV_KEYS = [
  "PATH", "Path", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
];

export interface ExecVersionAdapter {
  (command: string, args: string[], options?: { signal?: AbortSignal; timeout?: number }): Promise<{
    stdout: string;
    stderr: string;
  }>;
}

export interface FileSystemAdapter {
  existsSync(path: string): boolean;
  accessSync(path: string, mode?: number): void;
  readFileSync(path: string, encoding: "utf8"): string;
  mkdirSync(path: string, options?: fs.MakeDirectoryOptions): void;
  mkdtempSync(prefix: string): string;
  writeFileSync(path: string, content: string, options?: fs.WriteFileOptions): void;
  renameSync(oldPath: string, newPath: string): void;
  rmSync(path: string, options?: fs.RmOptions): void;
}

export interface ConfigReadinessOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fsAdapter?: FileSystemAdapter;
  execAdapter?: ExecVersionAdapter;
  transport?: UpstreamTransport;
  getSettings: () => PluginSettingsValues;
}

export function isPrintableSingleLineKey(value: string): boolean {
  if (!value) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 33 || code > 126) {
      return false;
    }
  }
  return true;
}

export function maskApiKey(key: string): string {
  if (key.length >= 10) {
    return `${key.slice(0, 4)}••••${key.slice(-4)}`;
  }
  if (key.length >= 5) {
    return `${key.slice(0, 2)}••••${key.slice(-2)}`;
  }
  return "••••";
}

function stripBomAndTrim(text: string): string {
  return text.replace(/^﻿/, "").trim();
}

export class ConfigReadiness {
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fsAdapter: FileSystemAdapter;
  private readonly execAdapter: ExecVersionAdapter;
  private readonly transport: UpstreamTransport;
  private readonly getSettings: () => PluginSettingsValues;

  constructor(options: ConfigReadinessOptions) {
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? homedir();
    this.env = options.env ?? process.env;
    this.fsAdapter = options.fsAdapter ?? fs;
    this.execAdapter =
      options.execAdapter ??
      ((command, args, execOptions) => execCommand(command, args, { timeout: execOptions?.timeout ?? 5000, signal: execOptions?.signal }));
    this.transport = options.transport ?? createNodeUpstreamTransport();
    this.getSettings = options.getSettings;
  }

  currentSettings(): PluginSettingsValues {
    return PluginSettingsSchema.parse(this.getSettings());
  }

  private expandHomePath(value: string): string {
    const path = value.trim();
    if (path === "~") return this.homeDir;
    if (path.startsWith("~/") || (this.platform === "win32" && path.startsWith("~\\"))) {
      const segments = path.slice(2).split(this.platform === "win32" ? /[\\/]/ : /\//);
      return join(this.homeDir, ...segments);
    }
    if (path.startsWith("~")) {
      throw new Error("Use a home-relative path starting with ~/; named-user tilde paths are not supported.");
    }
    return path;
  }

  private resolveKeyPath(override?: string): string {
    return override?.trim() ? this.expandHomePath(override) : this.resolvePaths().keyFilePath;
  }

  private defaultRootDir(): string {
    if (this.platform === "win32") {
      const localAppData = this.env.LOCALAPPDATA ?? join(this.homeDir, "AppData", "Local");
      return join(localAppData, "Paseo", "agy-any");
    }
    return join(this.homeDir, ".local", "share", "paseo", "agy-any");
  }

  private defaultKeyFilePath(rootDir: string): string {
    if (this.platform === "win32") {
      return join(rootDir, "anyrouter.key");
    }
    return join(this.homeDir, ".config", "paseo", "agy-anyrouter.key");
  }

  private defaultAgyPath(): string {
    if (this.platform === "win32") {
      const localAppData = this.env.LOCALAPPDATA ?? join(this.homeDir, "AppData", "Local");
      return join(localAppData, "agy", "bin", "agy.exe");
    }
    return join(this.homeDir, ".local", "bin", "agy");
  }

  private isExecutable(candidate: string): boolean {
    try {
      this.fsAdapter.accessSync(candidate, this.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  private findAgyOnPath(): string | null {
    const rawPath = this.env.PATH ?? this.env.Path;
    if (!rawPath) {
      return null;
    }
    const candidates =
      this.platform === "win32"
        ? ["agy.exe", "agy.cmd", "agy.bat", "agy"]
        : ["agy"];
    for (const dir of rawPath.split(delimiter)) {
      const trimmed = dir.trim();
      if (!trimmed) {
        continue;
      }
      for (const name of candidates) {
        const fullPath = join(trimmed, name);
        if (this.isExecutable(fullPath)) {
          return fullPath;
        }
      }
    }
    return null;
  }

  resolveUpstreamBaseUrl(settings = this.currentSettings()): string {
    const candidate = settings.upstreamBaseUrl.trim() || DEFAULT_UPSTREAM_BASE_URL;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.toString().replace(/\/+$/, "");
      }
    } catch {
      // Fall back to canonical default when settings hold an unparseable value.
    }
    return DEFAULT_UPSTREAM_BASE_URL;
  }

  resolvePaths(settings = this.currentSettings()): ResolvedPaths {
    const rootDir = this.defaultRootDir();
    const profileDir = join(rootDir, "profile");
    const keyFilePath = this.expandHomePath(settings.keyFilePath) || this.defaultKeyFilePath(rootDir);

    let agyPath: string;
    let agySource: ResolvedPaths["agySource"];
    const configuredAgy = this.expandHomePath(settings.agyPath);
    if (configuredAgy) {
      agyPath = configuredAgy;
      agySource = this.isExecutable(configuredAgy) ? "setting" : "missing";
    } else {
      const platformDefault = this.defaultAgyPath();
      if (this.isExecutable(platformDefault)) {
        agyPath = platformDefault;
        agySource = "default";
      } else {
        const pathCandidate = this.findAgyOnPath();
        if (pathCandidate) {
          agyPath = pathCandidate;
          agySource = "path";
        } else {
          agyPath = platformDefault;
          agySource = "missing";
        }
      }
    }

    const upstreamBaseUrl = this.resolveUpstreamBaseUrl(settings);
    let effectiveProxyUrl: string | null = null;
    try {
      effectiveProxyUrl = resolveEffectiveProxyUrl(new URL(upstreamBaseUrl), settings.proxyUrl, this.env);
    } catch {
      effectiveProxyUrl = settings.proxyUrl.trim() || null;
    }

    return {
      rootDir,
      profileDir,
      keyFilePath,
      agyPath,
      agySource,
      upstreamBaseUrl,
      effectiveProxyUrl,
    };
  }

  buildAgyCommand(settings = this.currentSettings()): [string, ...string[]] {
    const paths = this.resolvePaths(settings);
    const args = ["acp", "--disable-telemetry"];
    if (this.platform === "win32") {
      args.push("--gemini-dir", paths.profileDir, "--app-data-dir", "antigravity-acp");
    }
    return [paths.agyPath, ...args];
  }

  ensureProfileInitialized(settings = this.currentSettings()): string {
    const paths = this.resolvePaths(settings);
    const settingsDir = join(paths.profileDir, "antigravity-acp");
    const settingsFile = join(settingsDir, "settings.json");
    this.fsAdapter.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    if (!this.fsAdapter.existsSync(settingsFile)) {
      // AGY detects gateway authentication from the launch environment.
      this.fsAdapter.writeFileSync(settingsFile, "{}\n", { encoding: "utf8", mode: 0o600 });
    }
    return paths.profileDir;
  }

  readApiKey(keyPathOverride?: string): { ok: true; key: string; status: KeyStatus } | { ok: false; status: KeyStatus } {
    const targetPath = this.resolveKeyPath(keyPathOverride);
    let raw: string;
    try {
      raw = this.fsAdapter.readFileSync(targetPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return {
        ok: false,
        status: {
          configured: false,
          path: targetPath,
          error:
            code === "ENOENT"
              ? `Key file not found at ${targetPath}`
              : `Unable to read key file at ${targetPath}: ${(error as Error).message}`,
        },
      };
    }

    const trimmed = stripBomAndTrim(raw);
    if (!isPrintableSingleLineKey(trimmed)) {
      return {
        ok: false,
        status: {
          configured: false,
          path: targetPath,
          error: `Enter your AnyRouter API key on one line (printable ASCII) in ${targetPath}`,
        },
      };
    }

    return {
      ok: true,
      key: trimmed,
      status: {
        configured: true,
        path: targetPath,
        masked: maskApiKey(trimmed),
      },
    };
  }

  saveApiKey(rawKey: string, keyPathOverride?: string): { ok: boolean; keyStatus: KeyStatus; error?: string } {
    const targetPath = this.resolveKeyPath(keyPathOverride);
    const trimmed = stripBomAndTrim(rawKey);
    if (!isPrintableSingleLineKey(trimmed)) {
      return {
        ok: false,
        keyStatus: this.readApiKey(targetPath).status,
        error: "API key must be a single non-empty line of printable ASCII characters.",
      };
    }

    const parentDir = dirname(targetPath);
    let tempDir: string | null = null;
    try {
      this.fsAdapter.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      tempDir = this.fsAdapter.mkdtempSync(join(parentDir, ".agy-key-"));
      const staged = join(tempDir, "key");
      this.fsAdapter.writeFileSync(staged, `${trimmed}\n`, { encoding: "utf8", mode: 0o600 });
      this.fsAdapter.renameSync(staged, targetPath);
      return {
        ok: true,
        keyStatus: {
          configured: true,
          path: targetPath,
          masked: maskApiKey(trimmed),
        },
      };
    } catch (error) {
      return {
        ok: false,
        keyStatus: this.readApiKey(targetPath).status,
        error: `Failed to save key file: ${(error as Error).message}`,
      };
    } finally {
      if (tempDir) {
        try {
          this.fsAdapter.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of staging directory.
        }
      }
    }
  }

  clearApiKey(keyPathOverride?: string): { ok: boolean; keyStatus: KeyStatus; error?: string } {
    const targetPath = this.resolveKeyPath(keyPathOverride);
    try {
      this.fsAdapter.rmSync(targetPath, { force: true });
      return {
        ok: true,
        keyStatus: this.readApiKey(targetPath).status,
      };
    } catch (error) {
      return {
        ok: false,
        keyStatus: this.readApiKey(targetPath).status,
        error: `Failed to remove key file: ${(error as Error).message}`,
      };
    }
  }

  async inspectAgyVersion(commandOverride?: string, signal?: AbortSignal): Promise<{ installed: boolean; version?: string; error?: string }> {
    const paths = this.resolvePaths();
    const binary = commandOverride || paths.agyPath;
    if (!commandOverride && paths.agySource === "missing") {
      return {
        installed: false,
        error: `Antigravity CLI not found (checked ${paths.agyPath} and PATH).`,
      };
    }
    try {
      const result = await this.execAdapter(binary, ["--version"], { signal, timeout: 5000 });
      const versionLine = `${result.stdout}\n${result.stderr}`
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return {
        installed: true,
        version: versionLine || "unknown",
      };
    } catch (error) {
      return {
        installed: false,
        error: sanitizeDiagnosticDetail((error as Error).message) ?? "Failed to execute agy --version",
      };
    }
  }

  async inspectInstallation(command: string, signal: AbortSignal): Promise<ProviderInspection> {
    const result = await this.inspectAgyVersion(command, signal);
    if (!result.installed) {
      return { status: "not_installed" };
    }
    return {
      status: "installed",
      ...(result.version ? { version: result.version } : {}),
    };
  }

  async checkProviderStatus(request?: ProviderStatusRequest): Promise<ProviderStatus> {
    const paths = this.resolvePaths();
    const agyOverride = request?.launch?.command;
    if (!agyOverride && paths.agySource === "missing") {
      return {
        available: false,
        diagnostic: `Antigravity CLI (agy) was not found. Install agy or set its path in Settings > Plugins > agy·any.`,
      };
    }
    const keyResult = this.readApiKey();
    if (!keyResult.ok) {
      return {
        available: false,
        diagnostic: `${keyResult.status.error}. Configure it in Settings > Plugins > agy·any.`,
      };
    }
    return { available: true };
  }

  async getReadinessSummary(): Promise<ReadinessSummary> {
    const status = await this.checkProviderStatus();
    const versionCheck = await this.inspectAgyVersion();
    if (!status.available) {
      return {
        available: false,
        diagnostic: status.diagnostic,
        ...(versionCheck.version ? { agyVersion: versionCheck.version } : {}),
      };
    }
    if (!versionCheck.installed) {
      return {
        available: false,
        diagnostic: versionCheck.error ?? "Antigravity CLI did not report its version.",
      };
    }
    return {
      available: true,
      agyVersion: versionCheck.version,
    };
  }

  async getCatalogCacheKey(options: ProviderCatalogOptions): Promise<string | undefined> {
    const settings = this.currentSettings();
    const paths = this.resolvePaths(settings);
    const defaultCommand = this.buildAgyCommand(settings);
    const launchEnv = options.launch?.env ?? this.env;
    const hash = createHash("sha256");
    hash.update(
      JSON.stringify({
        version: 3,
        command: options.launch?.command ?? defaultCommand[0],
        args: options.launch?.args ?? defaultCommand.slice(1),
        env: Object.fromEntries(CATALOG_ENV_KEYS.map((key) => [key, launchEnv[key]])),
        agyPath: paths.agyPath,
        defaultMode: settings.defaultMode,
        defaultThinkingLevel: settings.defaultThinkingLevel,
        models: settings.models,
      }),
    );
    return hash.digest("hex");
  }

  async runConnectionTest(signal?: AbortSignal): Promise<ConnectionTestResult> {
    const checkedAt = new Date().toISOString();
    const settings = this.currentSettings();
    const paths = this.resolvePaths(settings);

    const agyStart = Date.now();
    const agyCheck = await this.inspectAgyVersion(undefined, signal);
    const agyLatencyMs = Date.now() - agyStart;
    const agyStep = agyCheck.installed
      ? {
          ok: true,
          summary: `AGY ${agyCheck.version ?? "ready"}`,
          detail: paths.agyPath,
          latencyMs: agyLatencyMs,
        }
      : {
          ok: false,
          summary: "Antigravity CLI unavailable",
          detail: agyCheck.error ?? `Not found at ${paths.agyPath}`,
          latencyMs: agyLatencyMs,
        };

    const keyCheck = this.readApiKey();
    const keyStep = keyCheck.ok
      ? {
          ok: true,
          summary: `Key configured (${keyCheck.status.masked})`,
          detail: keyCheck.status.path,
        }
      : {
          ok: false,
          summary: "AnyRouter key missing or invalid",
          detail: keyCheck.status.error,
        };

    if (!keyCheck.ok) {
      return {
        ok: false,
        checkedAt,
        agy: agyStep,
        key: keyStep,
        upstream: {
          ok: false,
          summary: "Skipped upstream probe",
          detail: "Configure a valid AnyRouter key first.",
        },
      };
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const upstreamStart = Date.now();

    try {
      const response = await this.transport.send({
        baseUrl: paths.upstreamBaseUrl,
        method: "GET",
        path: "/v1beta/models",
        headers: {
          Authorization: `Bearer ${keyCheck.key}`,
          "x-goog-api-key": keyCheck.key,
          Accept: "application/json",
          "Accept-Encoding": "identity",
        },
        body: null,
        proxyUrl: paths.effectiveProxyUrl,
        connectTimeoutMs: settings.connectTimeoutSeconds * 1000,
        requestTimeoutMs: Math.min(settings.connectTimeoutSeconds * 1000 + 10_000, 30_000),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - upstreamStart;
      if (response.status >= 200 && response.status < 300) {
        return {
          ok: agyStep.ok && keyStep.ok,
          checkedAt,
          agy: agyStep,
          key: keyStep,
          upstream: {
            ok: true,
            summary: `AnyRouter reachable (HTTP ${response.status})`,
            detail: paths.effectiveProxyUrl
              ? `${paths.upstreamBaseUrl} via proxy`
              : paths.upstreamBaseUrl,
            latencyMs,
          },
        };
      }
      const upstreamErrorDetail = sanitizeDiagnosticDetail(response.body.toString("utf8"), keyCheck.key);
      return {
        ok: false,
        checkedAt,
        agy: agyStep,
        key: keyStep,
        upstream: {
          ok: false,
          summary:
            response.status === 401 || response.status === 403
              ? `AnyRouter rejected key (HTTP ${response.status})`
              : `AnyRouter returned HTTP ${response.status}`,
          detail: upstreamErrorDetail ?? paths.upstreamBaseUrl,
          latencyMs,
        },
      };
    } catch (error) {
      const latencyMs = Date.now() - upstreamStart;
      const classified = classifyTransportError(error);
      return {
        ok: false,
        checkedAt,
        agy: agyStep,
        key: keyStep,
        upstream: {
          ok: false,
          summary: `Upstream probe failed (${classified.reason})`,
          detail: classified.detail,
          latencyMs,
        },
      };
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
