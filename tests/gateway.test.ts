import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { PluginSettingsSchema } from "../shared/contracts.ts";
import { ConfigReadiness } from "../server/config-readiness.ts";
import { NodeGateway } from "../server/gateway.ts";
import { RequestTelemetry } from "../server/telemetry.ts";
import { ThinkingPolicy } from "../server/thinking-policy.ts";
import type { UpstreamTransport } from "../server/upstream-transport.ts";

const MODEL_PATH = "/v1beta/models/gemini-4-carbon:";
const validBody = JSON.stringify({ candidates: [{ content: { parts: [{ text: "hello" }] } }] });

async function fixture(context: TestContext, options: {
  status?: number; body?: string; contentType?: string; transport?: UpstreamTransport;
  handle?: http.RequestListener; heartbeatIntervalSeconds?: number;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "agy-gateway-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests: { path: string; body: string; headers: http.IncomingHttpHeaders }[] = [];
  const upstream = http.createServer(options.handle ?? ((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      requests.push({ path: request.url!, body, headers: request.headers });
      response.writeHead(options.status ?? 200, { "Content-Type": options.contentType ?? "application/json", "Retry-After": "2" });
      response.end(options.body ?? validBody);
    });
  }));
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const settings = PluginSettingsSchema.parse({ upstreamBaseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, heartbeatIntervalSeconds: options.heartbeatIntervalSeconds ?? 1 });
  const config = new ConfigReadiness({ homeDir: directory, env: {}, getSettings: () => settings });
  assert.equal(config.saveApiKey("fixture-upstream-key").ok, true);
  const telemetry = new RequestTelemetry({ sink: { info() {}, error() {} } });
  const thinking = new ThinkingPolicy(() => settings);
  const gateway = new NodeGateway({ config, telemetry, thinking, transport: options.transport });
  await gateway.start();
  context.after(() => gateway.close());
  return { gateway, telemetry, thinking, requests };
}

function rawRequest(gateway: NodeGateway, path: string, body = "{}", token = gateway.defaultToken): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(gateway.port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.setTimeout(4000, () => socket.destroy(new Error("Fixture request timed out")));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve(Buffer.concat(chunks)));
    socket.once("connect", () => socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`));
  });
}

function readChunked(raw: Buffer): { status: number; body: string; terminated: boolean } {
  const headerEnd = raw.indexOf("\r\n\r\n");
  const headers = raw.subarray(0, headerEnd).toString();
  const status = Number(headers.match(/^HTTP\/1.1 (\d+)/)![1]);
  assert.match(headers, /transfer-encoding: chunked/i);
  let cursor = headerEnd + 4;
  const body: Buffer[] = [];
  while (cursor < raw.length) {
    const end = raw.indexOf("\r\n", cursor);
    assert.notEqual(end, -1);
    const length = Number.parseInt(raw.subarray(cursor, end).toString(), 16);
    assert.equal(Number.isNaN(length), false);
    if (length === 0) return { status, body: Buffer.concat(body).toString(), terminated: true };
    cursor = end + 2;
    assert.ok(raw.length >= cursor + length + 2);
    body.push(raw.subarray(cursor, cursor + length));
    cursor += length + 2;
  }
  return { status, body: Buffer.concat(body).toString(), terminated: false };
}

async function streamError(gateway: NodeGateway) {
  const raw = await rawRequest(gateway, `${MODEL_PATH}streamGenerateContent?alt=sse`);
  const decoded = readChunked(raw);
  assert.equal(decoded.status, 200);
  assert.equal(decoded.terminated, false, "AGY errors require an intentionally incomplete chunked response");
  assert.match(decoded.body, /^: keepalive\n\n/);
  assert.equal(decoded.body.includes("data:"), false);
  return JSON.parse(decoded.body.split("\n").find((line) => line.startsWith("{"))!);
}

test("legacy unary HTTP errors preserve upstream status, exact bytes and retry hint", async (context) => {
  const { gateway } = await fixture(context, { status: 524, body: "\nedge timed out\n", contentType: "text/plain" });
  const response = await fetch(`${gateway.url}${MODEL_PATH}generateContent`, { method: "POST", headers: { Authorization: `Bearer ${gateway.defaultToken}` }, body: "{}" });
  assert.equal(response.status, 524);
  assert.equal(await response.text(), "\nedge timed out\n");
  assert.equal(response.headers.get("retry-after"), "2");
});

test("legacy stream error retains status 524 and text in a bare JSON frame", async (context) => {
  const { gateway } = await fixture(context, { status: 524, body: "edge timed out", contentType: "text/plain" });
  const { error } = await streamError(gateway);
  assert.equal(error.code, 524);
  assert.equal(error.message, "edge timed out");
});

test("legacy stream error uses the HTTP status when the payload code differs", async (context) => {
  const { gateway } = await fixture(context, { status: 524, body: '{"error":{"code":504,"message":"edge timed out"}}' });
  const { error } = await streamError(gateway);
  assert.equal(error.code, 524);
  assert.equal(error.upstreamCode, 504);
});

test("legacy quota envelopes retain vendor details for both HTTP 429 and HTTP 200", async (context) => {
  const payload = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded", details: [{ retryDelay: "2s" }] } };
  for (const status of [429, 200]) {
    const { gateway } = await fixture(context, { status, body: JSON.stringify(payload) });
    assert.deepEqual(await streamError(gateway), payload);
    if (status === 200) {
      const response = await fetch(`${gateway.url}${MODEL_PATH}generateContent`, { method: "POST", headers: { Authorization: `Bearer ${gateway.defaultToken}` }, body: "{}" });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), payload);
    }
  }
});

test("successful streams send heartbeat then unary data with a complete chunked terminator", async (context) => {
  const { gateway, requests, telemetry } = await fixture(context);
  const result = readChunked(await rawRequest(gateway, `${MODEL_PATH}streamGenerateContent?alt=sse&key=untrusted`));
  assert.equal(result.status, 200);
  assert.equal(result.terminated, true);
  assert.match(result.body, /^: keepalive\n\ndata: /);
  assert.equal(requests[0].path, `${MODEL_PATH}generateContent`);
  assert.equal(requests[0].headers.authorization, "Bearer fixture-upstream-key");
  assert.equal(JSON.parse(requests[0].body).generationConfig.thinkingConfig.thinkingLevel, "HIGH");
  assert.equal(telemetry.getSnapshot().recentTraces[0].reason, "success");
});

test("stream headers and repeated heartbeats arrive before delayed unary completion", async (context) => {
  let release!: () => void;
  const completed = new Promise<void>((resolve) => { release = resolve; });
  context.after(() => release());
  const { gateway } = await fixture(context, { handle: (_request, response) => { void completed.then(() => response.end(validBody)); } });
  const response = await fetch(`${gateway.url}${MODEL_PATH}streamGenerateContent?alt=sse`, { method: "POST", headers: { Authorization: `Bearer ${gateway.defaultToken}` }, body: "{}" });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /: keepalive/);
  const second = await reader.read();
  assert.match(new TextDecoder().decode(second.value), /: keepalive/);
  release();
  while (!(await reader.read()).done) {}
});

test("invalid and revoked tokens never contact the upstream; google header supports session tokens", async (context) => {
  const { gateway, requests } = await fixture(context);
  const token = gateway.registerSessionToken("session-123");
  const denied = await fetch(`${gateway.url}${MODEL_PATH}generateContent`, { method: "POST", headers: { Authorization: "Bearer wrong" }, body: "{}" });
  assert.equal(denied.status, 401);
  assert.equal(requests.length, 0);
  const accepted = await fetch(`${gateway.url}${MODEL_PATH}generateContent`, { method: "POST", headers: { "x-goog-api-key": token }, body: "{}" });
  assert.equal(accepted.status, 200);
  await accepted.text();
  assert.equal(requests.length, 1);
  gateway.revokeSessionToken(token);
  const revoked = await fetch(`${gateway.url}${MODEL_PATH}generateContent`, { method: "POST", headers: { "x-goog-api-key": token }, body: "{}" });
  assert.equal(revoked.status, 401);
  assert.equal(requests.length, 1);
});

test("oversized declared and chunked bodies receive a complete 413 without reaching upstream", async (context) => {
  const { gateway, requests } = await fixture(context);
  const megabyte = 1024 * 1024;
  const chunk = Buffer.concat([Buffer.from(`${megabyte.toString(16)}\r\n`), Buffer.alloc(megabyte, "x"), Buffer.from("\r\n")]);

  for (const chunked of [false, true]) {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(gateway.port, "127.0.0.1");
      const framing = chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${64 * megabyte + 1}`;
      const chunks: Buffer[] = [];
      socket.setTimeout(4000, () => socket.destroy(new Error("Fixture request timed out")));
      socket.on("data", (part) => chunks.push(part));
      socket.once("error", reject);
      socket.once("end", () => resolve(Buffer.concat(chunks).toString()));
      socket.once("connect", () => {
        socket.write(`POST ${MODEL_PATH}generateContent HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${gateway.defaultToken}\r\n${framing}\r\n\r\n`);
        if (!chunked) return;

        // Leave the upload unfinished to verify the server replies without waiting for the body to end.
        const writeChunk = (remaining: number) => {
          socket.write(chunk, (error) => {
            if (!error && remaining > 1) writeChunk(remaining - 1);
          });
        };
        writeChunk(65);
      });
    });
    const headerEnd = raw.indexOf("\r\n\r\n");
    const headers = raw.slice(0, headerEnd);
    const body = raw.slice(headerEnd + 4);
    assert.match(headers, /^HTTP\/1\.1 413 /);
    assert.match(headers, /content-type: application\/json/i);
    assert.match(headers, /connection: close/i);
    assert.equal(JSON.parse(body).error.code, 413);
    assert.match(JSON.parse(body).error.message, /exceeds gateway limit/);
  }
  assert.equal(requests.length, 0);
});

test("client cancellation aborts the upstream and records canceled telemetry", async (context) => {
  let markStarted!: () => void;
  let markAborted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
  const transport: UpstreamTransport = { send: ({ signal }) => new Promise((_resolve, reject) => {
    markStarted();
    signal.addEventListener("abort", () => { markAborted(); reject(Object.assign(new Error("canceled"), { code: "ABORT_ERR" })); }, { once: true });
  }) };
  const { gateway, telemetry } = await fixture(context, { transport });
  const controller = new AbortController();
  const response = await fetch(`${gateway.url}${MODEL_PATH}streamGenerateContent?alt=sse`, { method: "POST", headers: { Authorization: `Bearer ${gateway.defaultToken}` }, body: "{}", signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(response.text());
  await aborted;
  await delay(0);
  assert.equal(telemetry.getSnapshot().activeRequests.length, 0);
  assert.equal(telemetry.getSnapshot().recentTraces[0].reason, "client_canceled");
});

test("canceling one session aborts only its upstream request", async (context) => {
  const pendingRequests: { signal: AbortSignal; finish: () => void }[] = [];
  const transport: UpstreamTransport = { send: ({ signal }) => new Promise((resolve, reject) => {
    pendingRequests.push({ signal, finish: () => resolve({ status: 200, body: Buffer.from(validBody), headers: {}, contentType: "application/json", retryAfter: null, headersElapsedMs: 1 }) });
    signal.addEventListener("abort", () => reject(Object.assign(new Error("canceled"), { code: "ABORT_ERR" })), { once: true });
  }) };
  const { gateway, telemetry } = await fixture(context, { transport });
  const firstToken = gateway.registerSessionToken("first-session");
  const secondToken = gateway.registerSessionToken("second-session");
  const first = await fetch(`${gateway.url}${MODEL_PATH}streamGenerateContent?alt=sse`, { method: "POST", headers: { Authorization: `Bearer ${firstToken}` }, body: "{}" });
  const second = await fetch(`${gateway.url}${MODEL_PATH}streamGenerateContent?alt=sse`, { method: "POST", headers: { Authorization: `Bearer ${secondToken}` }, body: "{}" });
  assert.equal(pendingRequests.length, 2);
  gateway.cancelSession("first-session");
  assert.equal(pendingRequests[0].signal.aborted, true);
  assert.equal(pendingRequests[1].signal.aborted, false);
  pendingRequests[1].finish();
  assert.match(await second.text(), /data: /);
  await first.body!.cancel();
  await delay(0);
  const traces = telemetry.getSnapshot().recentTraces;
  assert.equal(traces.find((trace) => trace.sessionId === "first-session")?.reason, "client_canceled");
  assert.equal(traces.find((trace) => trace.sessionId === "second-session")?.reason, "success");
});
