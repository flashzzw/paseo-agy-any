import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatLiveSessionMetrics,
  formatTurnMetrics,
  RequestTelemetry,
  sanitizeDiagnosticDetail,
  type ActiveRequestStart,
  type RequestFinishInput,
  type TelemetryEventSnapshot,
} from "../server/telemetry.ts";
import type { ActiveRequestSnapshot, RequestTrace } from "../shared/contracts.ts";

const START = {
  requestId: "request-1",
  sessionId: "session-1",
  model: "gemini-4-neon",
  action: "generateContent",
  thinkingLevel: "high",
  streaming: true,
} satisfies ActiveRequestStart;

const SUCCESS = {
  requestId: START.requestId,
  phase: "complete",
  status: 200,
  upstreamStatus: 200,
  reason: "success",
} satisfies RequestFinishInput;

const STARTED_AT = "2026-01-01T00:00:00.000Z";

test("diagnostic detail redacts credentials and preserves context across repeated calls", () => {
  const cases = [
    ["\nDenied Bearer fixture-token._~+/=\t by upstream", "Denied Bearer [REDACTED] by upstream"],
    ["Proxy at socks5://fixture-user:fixture-pass@proxy.test:1080/", "Proxy at socks5://[REDACTED]@proxy.test:1080/"],
    ["upstream echoed sk-fixture_a-12345", "upstream echoed sk-[REDACTED]"],
    ["api_key: first-secret, API-KEY=second-secret; apikey=third-secret", "api_key: [REDACTED], API-KEY=[REDACTED]; apikey=[REDACTED]"],
    ["Authorization: Bearer sk-fixture-secret x-goog-api-key=google-secret", "Authorization: Bearer [REDACTED] x-goog-api-key=[REDACTED]"],
    ["authorization=opaque-secret", "authorization=[REDACTED]"],
    ["headers.authorization: fixture-secret, X-API-Key: fixture-secret", "headers.authorization: [REDACTED], X-API-Key: [REDACTED]"],
    ["api_key:\nAuthorization: fixture-secret", "api_key: Authorization: [REDACTED]"],
    ["Proxy-Authorization: Basic Zml4dHVyZQ==", "Proxy-Authorization: [REDACTED]"],
    ['{"apiKey":"fixture secret","Authorization":"bEaReR fixture-token","x-goog-api-key": "escaped\\" quote"}',
      '{"apiKey":"[REDACTED]","Authorization":"Bearer [REDACTED]","x-goog-api-key": "[REDACTED]"}'],
    ["api-key='quoted secret'", "api-key='[REDACTED]'"],
    ["https://example.test/?API_KEY=first&key=second&token=third&access_token=fourth&other=keep#fragment",
      "https://example.test/?API_KEY=[REDACTED]&key=[REDACTED]&token=[REDACTED]&access_token=[REDACTED]&other=keep#fragment"],
    ["Authorization: Bearer [REDACTED] and sk-[REDACTED]", "Authorization: Bearer [REDACTED] and sk-[REDACTED]"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(sanitizeDiagnosticDetail(raw), expected);
    assert.equal(sanitizeDiagnosticDetail(expected), expected);
  }
  for (const empty of [undefined, null, "", "\n\t"]) {
    assert.equal(sanitizeDiagnosticDetail(empty), null);
  }
  assert.equal(sanitizeDiagnosticDetail("x x-goog-api-key=value", "x"), "[REDACTED] [REDACTED]-goog-api-key=[REDACTED]");
  assert.equal(sanitizeDiagnosticDetail("REDACTED and api_key=value", "REDACTED"), "[REDACTED] and api_key=[REDACTED]");
});

test("diagnostic length limit keeps redaction idempotent at a credential boundary", () => {
  const diagnostic = sanitizeDiagnosticDetail(`${"x".repeat(210)} Authorization: Bearer sk-fixture-secret ${"x".repeat(30)}`);
  assert.ok(diagnostic && diagnostic.length <= 240);
  assert.equal(diagnostic.includes("fixture-secret"), false);
  assert.equal(sanitizeDiagnosticDetail(diagnostic), diagnostic);
});

test("recent traces retain the newest 20 entries and can be cleared during a request", () => {
  const telemetry = new RequestTelemetry({ sink: { info() {}, error() {} } });
  for (let index = 1; index <= 23; index += 1) {
    const requestId = `request-${index}`;
    telemetry.beginRequest({ ...START, requestId });
    telemetry.finishRequest({ ...SUCCESS, requestId });
  }
  telemetry.beginRequest({ ...START, requestId: "still-active" });
  const snapshot = telemetry.getSnapshot();
  assert.deepEqual(snapshot.recentTraces.map((trace) => trace.requestId),
    Array.from({ length: 20 }, (_, index) => `request-${23 - index}`),
  );

  const snapshots: TelemetryEventSnapshot[] = [];
  const unsubscribe = telemetry.subscribeSnapshots((update) => snapshots.push(update));
  assert.equal(telemetry.clearTraces(), 20);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0].recentTraces, []);
  assert.deepEqual(snapshots[0].activeRequests.map(({ requestId }) => requestId), ["still-active"]);
  unsubscribe();
  assert.equal(telemetry.clearTraces(), 0);
  assert.equal(snapshots.length, 1);
});

test("active requests publish phase and elapsed-time snapshots before finishing with a safe trace", () => {
  let now = Date.parse(STARTED_AT);
  const errors: string[] = [];
  const telemetry = new RequestTelemetry({ now: () => now, sink: { info() {}, error: (line) => errors.push(line) } });
  const snapshots: TelemetryEventSnapshot[] = [];
  const unsubscribe = telemetry.subscribeSnapshots((snapshot) => snapshots.push(snapshot));

  telemetry.beginRequest(START);
  assert.deepEqual(snapshots[0], {
    activeRequests: [{ ...START, phase: "connect", startedAt: STARTED_AT, elapsedMs: 0 }],
    recentTraces: [],
  });
  now += 250;
  telemetry.updatePhase(START.requestId, "headers");
  now += 500;
  telemetry.tickActive(START.requestId);
  assert.deepEqual(snapshots.slice(1).map(({ activeRequests: [active] }) => [active.phase, active.elapsedMs]), [
    ["headers", 250], ["headers", 750],
  ]);

  const trace = telemetry.finishRequest({
    ...SUCCESS, status: 503, upstreamStatus: 503, reason: "upstream_error", upstreamHeadersMs: 250,
    detail: "Upstream unavailable. api_key=fixture-credential",
  });
  assert.deepEqual(trace, {
    ...START, timestamp: "2026-01-01T00:00:00.750Z", phase: "complete", status: 503, upstreamStatus: 503,
    reason: "upstream_error", detail: "Upstream unavailable. api_key=[REDACTED]", elapsedMs: 750, upstreamHeadersMs: 250,
  });
  assert.equal(snapshots.length, 4);
  assert.deepEqual(snapshots[3], { activeRequests: [], recentTraces: [trace] });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /api_key=\[REDACTED\]/);
  assert.equal(errors[0].includes("fixture-credential"), false);

  assert.equal(telemetry.finishRequest(SUCCESS), null);
  unsubscribe();
  telemetry.beginRequest({ ...START, requestId: "later" });
  assert.equal(snapshots.length, 4);
});

test("live session metrics format the current phase, elapsed time and thinking level", () => {
  const active: ActiveRequestSnapshot = { ...START, startedAt: STARTED_AT, phase: "headers", elapsedMs: 1250 };
  assert.deepEqual(formatLiveSessionMetrics(active), [
    { label: "AnyRouter", value: "Waiting on AnyRouter · 1.3s", tone: "default" },
    { label: "Thinking", value: "high" },
  ]);
  assert.deepEqual(formatLiveSessionMetrics({ ...active, phase: "body", thinkingLevel: null, elapsedMs: 62_000 }), [
    { label: "AnyRouter", value: "Reading response · 1m 2s", tone: "warning" },
  ]);
});

test("turn metrics aggregate generation calls and fall back to token counting when needed", () => {
  const success: RequestTrace = {
    ...START, ...SUCCESS, timestamp: STARTED_AT, detail: null, elapsedMs: 550, upstreamHeadersMs: null,
  };
  const countTokens: RequestTrace = { ...success, action: "countTokens", thinkingLevel: null, elapsedMs: 100 };
  const failed: RequestTrace = {
    ...success, reason: "upstream_error", status: 503, upstreamStatus: 503, thinkingLevel: "low", elapsedMs: 650,
  };
  assert.deepEqual(formatTurnMetrics([success, failed, countTokens]), [
    { label: "AnyRouter (2 calls)", value: "1.2s", tone: "danger" },
    { label: "Thinking", value: "low" },
    { label: "HTTP", value: "503", tone: "danger" },
  ]);
  assert.deepEqual(formatTurnMetrics([countTokens]), [
    { label: "AnyRouter", value: "100ms", tone: "ok" },
    { label: "HTTP", value: "200", tone: "ok" },
  ]);
  assert.deepEqual(formatTurnMetrics([{ ...success, reason: "client_canceled", status: null, thinkingLevel: null }]), [
    { label: "AnyRouter", value: "550ms", tone: "warning" },
  ]);
  assert.deepEqual(formatTurnMetrics([]), []);
});
