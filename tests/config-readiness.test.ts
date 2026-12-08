import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { PluginSettingsSchema } from "../shared/contracts.ts";
import { ConfigReadiness, isPrintableSingleLineKey } from "../server/config-readiness.ts";
import type { UpstreamRequestInput, UpstreamTransport } from "../server/upstream-transport.ts";

function temporaryHome(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "agy-config-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("key validation accepts only a nonempty printable ASCII token", () => {
  assert.equal(isPrintableSingleLineKey("sk-fixture-key"), true);
  for (const key of ["", "with space", "two\nlines", "tabs\there", "中文", "secret\u007f"]) {
    assert.equal(isPrintableSingleLineKey(key), false);
  }
});

test("saving a key atomically replaces the file, restricts permissions and returns only masked status", (context) => {
  const homeDir = temporaryHome(context);
  const config = new ConfigReadiness({ homeDir, env: {}, getSettings: () => PluginSettingsSchema.parse({}) });
  const expectedPath = join(homeDir, ".config", "paseo", "agy-anyrouter.key");
  const key = "sk-fixture-only-abcd";
  const result = config.saveApiKey(`\ufeff${key}\n`);
  assert.equal(result.ok, true);
  assert.equal(result.keyStatus.path, expectedPath);
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.equal(readFileSync(expectedPath, "utf8"), `${key}\n`);
  if (process.platform !== "win32") assert.equal(statSync(expectedPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(homeDir, ".config", "paseo")), ["agy-anyrouter.key"]);
  assert.equal(config.saveApiKey("bad\nkey").ok, false);
  assert.equal(readFileSync(expectedPath, "utf8"), `${key}\n`);
  assert.equal(config.saveApiKey("sk-second-fixture-efgh").ok, true);
  assert.equal(config.readApiKey().ok, true);
  assert.equal(config.clearApiKey().ok, true);
  assert.equal(existsSync(expectedPath), false);
});

test("explicit key paths leave the default credential untouched", (context) => {
  const homeDir = temporaryHome(context);
  const config = new ConfigReadiness({ homeDir, env: {}, getSettings: () => PluginSettingsSchema.parse({}) });
  const alternate = join(homeDir, "alternate.key");
  assert.equal(config.saveApiKey("fixture-default").ok, true);
  assert.equal(config.saveApiKey("fixture-alternate", alternate).ok, true);
  const defaultRead = config.readApiKey();
  const alternateRead = config.readApiKey(alternate);
  assert.equal(defaultRead.ok && defaultRead.key, "fixture-default");
  assert.equal(alternateRead.ok && alternateRead.key, "fixture-alternate");
  assert.equal(config.clearApiKey(alternate).ok, true);
  assert.equal(config.readApiKey().ok, true);
});

for (const platform of ["linux", "win32"] as const) {
  test(`${platform} home-relative paths resolve consistently for AGY and key operations`, (context) => {
    const homeDir = temporaryHome(context);
    const binaryName = platform === "win32" ? "agy.exe" : "agy";
    const binaryDir = join(homeDir, "bin");
    mkdirSync(binaryDir);
    const executable = join(binaryDir, binaryName);
    writeFileSync(executable, "fixture", { mode: 0o700 });
    const separator = platform === "win32" ? "\\" : "/";
    const configuredKey = `~${separator}keys${separator}configured.key`;
    const alternateKey = "~/keys/alternate.key";
    const config = new ConfigReadiness({
      homeDir, platform, env: {},
      getSettings: () => PluginSettingsSchema.parse({
        agyPath: `  ~${separator}bin${separator}${binaryName}  `,
        keyFilePath: `  ${configuredKey}  `,
      }),
    });

    assert.equal(config.resolvePaths().agyPath, executable);
    assert.equal(config.resolvePaths().agySource, "setting");
    assert.equal(config.buildAgyCommand()[0], executable);
    const configuredPath = join(homeDir, "keys", "configured.key");
    const alternatePath = join(homeDir, "keys", "alternate.key");
    assert.equal(config.resolvePaths().keyFilePath, configuredPath);
    assert.equal(config.saveApiKey("configured-fixture-key").ok, true);
    assert.equal(readFileSync(configuredPath, "utf8"), "configured-fixture-key\n");
    assert.equal(config.saveApiKey("alternate-fixture-key", ` ${alternateKey} `).keyStatus.path, alternatePath);
    const alternateRead = config.readApiKey(alternateKey);
    assert.equal(alternateRead.ok && alternateRead.key, "alternate-fixture-key");
    assert.equal(config.clearApiKey(alternateKey).ok, true);
    assert.equal(existsSync(alternatePath), false);
    assert.equal(existsSync(configuredPath), true);
    assert.equal(config.clearApiKey().ok, true);
    assert.equal(existsSync(configuredPath), false);
  });

  test(`${platform} paths reject named-user tilde expansion without writing a file`, (context) => {
    const homeDir = temporaryHome(context);
    const defaults = new ConfigReadiness({ homeDir, platform, env: {}, getSettings: () => PluginSettingsSchema.parse({}) });
    for (const configured of [{ agyPath: "~other/bin/agy" }, { keyFilePath: "~other/key" }]) {
      const config = new ConfigReadiness({ homeDir, platform, env: {}, getSettings: () => PluginSettingsSchema.parse(configured) });
      assert.throws(() => config.resolvePaths(), /home-relative|named.user/i);
    }
    assert.throws(() => defaults.readApiKey("~other/key"), /home-relative|named.user/i);
    assert.throws(() => defaults.saveApiKey("fixture-key", "~other/key"), /home-relative|named.user/i);
    assert.throws(() => defaults.clearApiKey("~other/key"), /home-relative|named.user/i);
    assert.deepEqual(readdirSync(homeDir), []);
  });
}

test("default profile location remains compatible and existing AGY settings are preserved", (context) => {
  const homeDir = temporaryHome(context);
  const config = new ConfigReadiness({ homeDir, env: {}, platform: "linux", getSettings: () => PluginSettingsSchema.parse({}) });
  const profile = config.ensureProfileInitialized();
  assert.equal(profile, join(homeDir, ".local", "share", "paseo", "agy-any", "profile"));
  const settingsPath = join(profile, "antigravity-acp", "settings.json");
  writeFileSync(settingsPath, '{"userSetting":true}\n');
  config.ensureProfileInitialized();
  assert.equal(readFileSync(settingsPath, "utf8"), '{"userSetting":true}\n');
});

test("AGY executable falls back to PATH while explicit settings retain precedence", (context) => {
  const homeDir = temporaryHome(context);
  const binaries = join(homeDir, "bin");
  mkdirSync(binaries);
  const executable = join(binaries, "agy");
  writeFileSync(executable, "fixture");
  chmodSync(executable, 0o700);
  let settings = PluginSettingsSchema.parse({});
  const config = new ConfigReadiness({ homeDir, env: { PATH: binaries }, platform: "linux", getSettings: () => settings });
  assert.equal(config.resolvePaths().agyPath, executable);
  assert.equal(config.resolvePaths().agySource, "path");
  settings = PluginSettingsSchema.parse({ agyPath: join(homeDir, "missing-agy") });
  assert.equal(config.resolvePaths().agyPath, settings.agyPath);
  assert.equal(config.resolvePaths().agySource, "missing");
});

test("the Win32 defaults resolve AGY, the Gateway Key File and profile under LOCALAPPDATA", (context) => {
  const homeDir = temporaryHome(context);
  const localAppData = join(homeDir, "LocalAppData");
  const agyDir = join(localAppData, "agy", "bin");
  mkdirSync(agyDir, { recursive: true });
  const agyPath = join(agyDir, "agy.exe");
  writeFileSync(agyPath, "fixture");
  const config = new ConfigReadiness({
    homeDir,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    getSettings: () => PluginSettingsSchema.parse({}),
  });

  const rootDir = join(localAppData, "Paseo", "agy-any");
  const paths = config.resolvePaths();
  assert.equal(paths.agyPath, agyPath);
  assert.equal(paths.agySource, "default");
  assert.equal(paths.keyFilePath, join(rootDir, "anyrouter.key"));
  assert.equal(paths.profileDir, join(rootDir, "profile"));
  assert.deepEqual(config.buildAgyCommand(), [
    agyPath, "acp", "--disable-telemetry", "--gemini-dir", paths.profileDir, "--app-data-dir", "antigravity-acp",
  ]);
});

test("catalog keys ignore unrelated launch environment and reflect discovery inputs", async (context) => {
  const homeDir = temporaryHome(context);
  const defaults = PluginSettingsSchema.parse({});
  let settings = defaults;
  const config = new ConfigReadiness({ homeDir, env: {}, getSettings: () => settings });
  const [command, ...args] = config.buildAgyCommand();
  const env = { PATH: join(homeDir, "bin"), AGY_ANY_TEST_UNRELATED: "before" };
  const options = { scope: "global", launch: { command, args, env } } as const;
  const baseline = await config.getCatalogCacheKey(options);
  assert.match(baseline ?? "", /^[a-f0-9]{64}$/);

  env.AGY_ANY_TEST_UNRELATED = "after";
  assert.equal(await config.getCatalogCacheKey(options), baseline);
  assert.notEqual(await config.getCatalogCacheKey({ ...options, launch: { ...options.launch, env: { PATH: homeDir } } }), baseline);
  assert.notEqual(await config.getCatalogCacheKey({ ...options, launch: { ...options.launch, args: [...args, "--custom"] } }), baseline);
  assert.notEqual(await config.getCatalogCacheKey({ ...options, launch: { ...options.launch, command: "wrapper" } }), baseline);

  for (const overrides of [
    { models: [{ id: "fixture-model", label: "Fixture model", thinkingLevels: ["high"] }] },
    { defaultMode: "plan" },
    { defaultThinkingLevel: "low" },
    { agyPath: join(homeDir, "other-agy") },
  ]) {
    settings = PluginSettingsSchema.parse({ ...defaults, ...overrides });
    assert.notEqual(await config.getCatalogCacheKey(options), baseline, Object.keys(overrides)[0]);
  }
});

const PROBE_KEY = "fixture-opaque-credential";

function preflightFixture(context: TestContext, send: UpstreamTransport["send"]) {
  const homeDir = temporaryHome(context);
  const agyPath = join(homeDir, "fixture-agy");
  writeFileSync(agyPath, "fixture", { mode: 0o700 });
  const config = new ConfigReadiness({
    homeDir,
    env: {},
    transport: { send },
    getSettings: () => PluginSettingsSchema.parse({ agyPath, upstreamBaseUrl: "https://upstream.test" }),
    execAdapter: async (command, args) => {
      assert.equal(command, agyPath);
      assert.deepEqual(args, ["--version"]);
      return { stdout: "1.2.3\n", stderr: "" };
    },
  });
  return { config, agyPath };
}

function probeResponse(status: number, body: string) {
  return {
    status, body: Buffer.from(body), headers: {}, contentType: "application/json", retryAfter: null, headersElapsedMs: 0,
  };
}

test("the Preflight Check passes AGY, key and authenticated HTTP 200 probe", async (context) => {
  const requests: UpstreamRequestInput[] = [];
  const { config, agyPath } = preflightFixture(context, async (input) => {
    requests.push(input);
    return probeResponse(200, '{"models":[]}');
  });
  assert.ok(config.saveApiKey(PROBE_KEY).ok);

  const result = await config.runConnectionTest();
  assert.equal(result.ok, true);
  assert.deepEqual([result.agy.ok, result.key.ok, result.upstream.ok], [true, true, true]);
  assert.equal(result.agy.summary, "AGY 1.2.3");
  assert.equal(result.agy.detail, agyPath);
  assert.equal(result.upstream.summary, "AnyRouter reachable (HTTP 200)");
  assert.equal(result.upstream.detail, "https://upstream.test");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].path, "/v1beta/models");
  assert.equal(requests[0].headers.Authorization, `Bearer ${PROBE_KEY}`);
  assert.equal(requests[0].headers["x-goog-api-key"], PROBE_KEY);
  assert.equal(JSON.stringify(result).includes(PROBE_KEY), false);
});

test("the Preflight Check skips the upstream probe for missing and invalid Gateway Key Files", async (context) => {
  let probes = 0;
  const { config } = preflightFixture(context, async () => {
    probes += 1;
    return probeResponse(200, "{}");
  });
  const keyPath = config.resolvePaths().keyFilePath;
  const missing = await config.runConnectionTest();
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, "two\nlines\n");
  const invalid = await config.runConnectionTest();

  for (const result of [missing, invalid]) {
    assert.equal(result.ok, false);
    assert.equal(result.agy.ok, true);
    assert.equal(result.key.ok, false);
    assert.deepEqual(result.upstream, {
      ok: false, summary: "Skipped upstream probe", detail: "Configure a valid AnyRouter key first.",
    });
  }
  assert.match(missing.key.detail ?? "", /not found/);
  assert.match(invalid.key.detail ?? "", /one line/);
  assert.equal(probes, 0);
});

for (const [status, summary] of [
  [401, "AnyRouter rejected key (HTTP 401)"],
  [403, "AnyRouter rejected key (HTTP 403)"],
  [500, "AnyRouter returned HTTP 500"],
] as const) {
  test(`the Preflight Check classifies HTTP ${status} and redacts echoed credentials`, async (context) => {
    const { config } = preflightFixture(context, async () => probeResponse(status,
      `Problem with ${PROBE_KEY}. Authorization: Bearer ${PROBE_KEY}; x-goog-api-key=another-fixture; request ?token=query-fixture`,
    ));
    assert.ok(config.saveApiKey(PROBE_KEY).ok);

    const result = await config.runConnectionTest();
    assert.deepEqual([result.ok, result.agy.ok, result.key.ok, result.upstream.ok], [false, true, true, false]);
    assert.equal(result.upstream.summary, summary);
    assert.equal(result.upstream.detail,
      "Problem with [REDACTED]. Authorization: Bearer [REDACTED]; x-goog-api-key=[REDACTED]; request ?token=[REDACTED]",
    );
  });
}

test("the Preflight Check reports the transport error category and a safe detail", async (context) => {
  const { config } = preflightFixture(context, async () => {
    throw Object.assign(new Error("refused via http://fixture-user:fixture-pass@proxy.test:3000"), { code: "ECONNREFUSED" });
  });
  assert.ok(config.saveApiKey(PROBE_KEY).ok);

  const result = await config.runConnectionTest();
  assert.deepEqual([result.ok, result.agy.ok, result.key.ok, result.upstream.ok], [false, true, true, false]);
  assert.equal(result.upstream.summary, "Upstream probe failed (connection_refused)");
  assert.equal(result.upstream.detail, "ECONNREFUSED: refused via http://[REDACTED]@proxy.test:3000");
});
