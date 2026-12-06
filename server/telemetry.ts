import type { ProviderMetric } from "@getpaseo/plugin/server/provider";
import type {
  ActiveRequestSnapshot,
  RequestPhase,
  RequestTrace,
  ThinkingLevel,
  TraceReason,
} from "../shared/contracts.ts";

export interface TelemetryLogSink {
  info(line: string): void;
  error(line: string): void;
}

export interface TelemetryEventSnapshot {
  activeRequests: ActiveRequestSnapshot[];
  recentTraces: RequestTrace[];
}

export interface ActiveRequestStart {
  requestId: string;
  sessionId: string | null;
  model: string | null;
  action: string;
  thinkingLevel: ThinkingLevel | null;
  streaming: boolean;
}

export interface RequestFinishInput {
  requestId: string;
  phase: RequestPhase;
  status: number | null;
  upstreamStatus: number | null;
  reason: TraceReason;
  detail?: string | null;
  upstreamHeadersMs?: number | null;
}

export interface SessionTelemetryListener {
  onActiveUpdate(sessionId: string, active: ActiveRequestSnapshot | null): void;
  onRequestFinished(sessionId: string, trace: RequestTrace): void;
}

interface InternalActiveRequest extends ActiveRequestStart {
  phase: RequestPhase;
  startedAtMs: number;
  startedAtIso: string;
}

const MAX_RECENT_TRACES = 20;
const REDACTED = "[REDACTED]";
const MAX_DIAGNOSTIC_LENGTH = 240;
const DIAGNOSTIC_TRUNCATION_SUFFIX = " …";

// Keep the field name, separator and optional quotes when redacting log or JSON values.
const CREDENTIAL_FIELD = String.raw`(?:x-goog-api-key|api[_-]?key|authorization)["']?\s*[:=]`;
const CREDENTIAL_ASSIGNMENT = new RegExp(
  String.raw`(?<![\w?&])(${CREDENTIAL_FIELD}\s*)(?!["']?${CREDENTIAL_FIELD})` +
  String.raw`("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|` +
  String.raw`(?:(?:Bearer|Basic)\s+|(?!(?:Bearer|Basic)(?:\s|$)))(?:\[REDACTED\]|[^\s"'&,;}\])…])+)`,
  "gi",
);

const PHASE_LABELS: Readonly<Record<RequestPhase, string>> = {
  connect: "Connecting",
  headers: "Waiting on AnyRouter",
  body: "Reading response",
  decode: "Decoding response",
  complete: "Complete",
};

/**
 * Strip potential credentials or long raw text from diagnostic messages before logging or UI display.
 */
export function sanitizeDiagnosticDetail(raw: string | null | undefined, knownCredential?: string): string | null {
  if (!raw) {
    return null;
  }
  const redacted = raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s"']+@/gi, `$1${REDACTED}@`)
    .replace(/([?&](?:api[_-]?key|key|token|access_token)=)[^&#\s"']+/gi, `$1${REDACTED}`)
    .replace(CREDENTIAL_ASSIGNMENT, (_match: string, prefix: string, value: string) => {
      const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
      const bearer = /^Bearer\s+/i.test(quote ? value.slice(1, -1) : value);
      return `${prefix}${quote}${bearer ? "Bearer " : ""}${REDACTED}${quote}`;
    })
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, `sk-${REDACTED}`);
  const safeText = knownCredential
    ? redacted.split(REDACTED).map((part) => part.replaceAll(knownCredential, REDACTED)).join(REDACTED)
    : redacted;
  const singleLine = safeText.replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return null;
  }
  if (singleLine.length <= MAX_DIAGNOSTIC_LENGTH) {
    return singleLine;
  }
  const limit = MAX_DIAGNOSTIC_LENGTH - DIAGNOSTIC_TRUNCATION_SUFFIX.length;
  const markerStart = singleLine.lastIndexOf(REDACTED, limit);
  const end = markerStart >= 0 && markerStart + REDACTED.length > limit ? markerStart : limit;
  const prefix = singleLine.slice(0, end);
  const lastSpace = prefix.lastIndexOf(" ");
  const wholeWords = lastSpace >= 0 && singleLine[end] !== " " ? prefix.slice(0, lastSpace + 1) : prefix;
  return `${wholeWords.trimEnd()}${DIAGNOSTIC_TRUNCATION_SUFFIX}`;
}

export function classifyTransportError(error: unknown): {
  status: number;
  reason: TraceReason;
  detail: string;
} {
  const err = error as { code?: string; name?: string; message?: string } | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : String(error ?? "Unknown error");

  if (code === "CONNECT_TIMEOUT") {
    return { status: 504, reason: "connect_timeout", detail: sanitizeDiagnosticDetail(message) ?? "Connection timed out" };
  }
  if (code === "REQUEST_TIMEOUT" || err?.name === "TimeoutError") {
    return { status: 504, reason: "timeout", detail: sanitizeDiagnosticDetail(message) ?? "Request timed out" };
  }
  if (code === "PROXY_ERROR") {
    return { status: 502, reason: "proxy_error", detail: sanitizeDiagnosticDetail(message) ?? "Proxy error" };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_FAIL" || code === "ENODATA") {
    return { status: 502, reason: "dns_error", detail: sanitizeDiagnosticDetail(`${code}: ${message}`) ?? code };
  }
  if (code === "ECONNREFUSED") {
    return { status: 502, reason: "connection_refused", detail: sanitizeDiagnosticDetail(`${code}: ${message}`) ?? code };
  }
  if (
    code.startsWith("ERR_TLS") ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "CERT_HAS_EXPIRED" ||
    code === "HOSTNAME_MISMATCH" ||
    /tls|ssl|certificate/i.test(message)
  ) {
    return { status: 502, reason: "tls_error", detail: sanitizeDiagnosticDetail(code ? `${code}: ${message}` : message) ?? "TLS error" };
  }
  if (code === "ECONNRESET" || code === "EPIPE" || code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    return { status: 502, reason: "transport_error", detail: sanitizeDiagnosticDetail(`${code}: ${message}`) ?? code };
  }
  return {
    status: 502,
    reason: "transport_error",
    detail: sanitizeDiagnosticDetail(code ? `${code}: ${message}` : message) ?? "Transport error",
  };
}

export function formatElapsed(elapsedMs: number): string {
  if (elapsedMs < 1000) {
    return `${elapsedMs}ms`;
  }
  if (elapsedMs < 60_000) {
    return `${(elapsedMs / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(elapsedMs / 60_000);
  const seconds = Math.round((elapsedMs % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

export function formatLiveSessionMetrics(active: ActiveRequestSnapshot): ProviderMetric[] {
  const metrics: ProviderMetric[] = [
    {
      label: "AnyRouter",
      value: `${PHASE_LABELS[active.phase]} · ${formatElapsed(active.elapsedMs)}`,
      tone: active.elapsedMs >= 60_000 ? "warning" : "default",
    },
  ];
  if (active.thinkingLevel) {
    metrics.push({ label: "Thinking", value: active.thinkingLevel });
  }
  return metrics;
}

export function formatTurnMetrics(traces: readonly RequestTrace[]): ProviderMetric[] {
  if (traces.length === 0) {
    return [];
  }
  const generationTraces = traces.filter((trace) => trace.action !== "countTokens");
  const primary = generationTraces.length > 0 ? generationTraces : traces;
  const totalMs = primary.reduce((acc, trace) => acc + trace.elapsedMs, 0);
  const latest = primary[primary.length - 1];
  const metrics: ProviderMetric[] = [
    {
      label: primary.length > 1 ? `AnyRouter (${primary.length} calls)` : "AnyRouter",
      value: formatElapsed(totalMs),
      tone: latest.reason === "success" ? "ok" : latest.reason === "client_canceled" ? "warning" : "danger",
    },
  ];
  if (latest.thinkingLevel) {
    metrics.push({ label: "Thinking", value: latest.thinkingLevel });
  }
  if (latest.status !== null) {
    metrics.push({
      label: "HTTP",
      value: String(latest.status),
      tone: latest.status >= 200 && latest.status < 300 ? "ok" : "danger",
    });
  }
  return metrics;
}

export class RequestTelemetry {
  private readonly sink: TelemetryLogSink;
  private readonly now: () => number;
  private readonly maxTraces: number;
  private readonly active = new Map<string, InternalActiveRequest>();
  private readonly traces: RequestTrace[] = [];
  private readonly snapshotListeners = new Set<(snapshot: TelemetryEventSnapshot) => void>();
  private readonly sessionListeners = new Set<SessionTelemetryListener>();

  constructor(options?: { sink?: TelemetryLogSink; now?: () => number; maxTraces?: number }) {
    this.sink = options?.sink ?? {
      info: (line) => console.log(line),
      error: (line) => console.error(line),
    };
    this.now = options?.now ?? (() => Date.now());
    this.maxTraces = options?.maxTraces ?? MAX_RECENT_TRACES;
  }

  private toActiveSnapshot(entry: InternalActiveRequest): ActiveRequestSnapshot {
    return {
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      model: entry.model,
      action: entry.action,
      thinkingLevel: entry.thinkingLevel,
      phase: entry.phase,
      streaming: entry.streaming,
      startedAt: entry.startedAtIso,
      elapsedMs: Math.max(0, Math.round(this.now() - entry.startedAtMs)),
    };
  }

  private notifySnapshots(): void {
    if (this.snapshotListeners.size === 0) {
      return;
    }
    const snapshot = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber failures so telemetry never disrupts request forwarding.
      }
    }
  }

  private latestActiveForSession(sessionId: string): ActiveRequestSnapshot | null {
    let latest: InternalActiveRequest | null = null;
    for (const entry of this.active.values()) {
      if (entry.sessionId === sessionId) {
        if (!latest || entry.startedAtMs >= latest.startedAtMs) {
          latest = entry;
        }
      }
    }
    return latest ? this.toActiveSnapshot(latest) : null;
  }

  private notifySessionActive(sessionId: string | null): void {
    if (!sessionId || this.sessionListeners.size === 0) {
      return;
    }
    const active = this.latestActiveForSession(sessionId);
    for (const listener of this.sessionListeners) {
      try {
        listener.onActiveUpdate(sessionId, active);
      } catch {
        // Never allow observer errors into gateway request flow.
      }
    }
  }

  beginRequest(start: ActiveRequestStart): void {
    const startedAtMs = this.now();
    this.active.set(start.requestId, {
      ...start,
      phase: "connect",
      startedAtMs,
      startedAtIso: new Date(startedAtMs).toISOString(),
    });
    this.notifySnapshots();
    this.notifySessionActive(start.sessionId);
  }

  updatePhase(requestId: string, phase: RequestPhase): void {
    const entry = this.active.get(requestId);
    if (!entry) {
      return;
    }
    entry.phase = phase;
    this.notifySnapshots();
    this.notifySessionActive(entry.sessionId);
  }

  /** Push a fresh elapsed-time tick for long-waiting active requests. */
  tickActive(requestId: string): void {
    const entry = this.active.get(requestId);
    if (!entry) {
      return;
    }
    this.notifySnapshots();
    this.notifySessionActive(entry.sessionId);
  }

  finishRequest(input: RequestFinishInput): RequestTrace | null {
    const entry = this.active.get(input.requestId);
    if (!entry) {
      return null;
    }
    this.active.delete(input.requestId);
    const finishedMs = this.now();
    const trace: RequestTrace = {
      requestId: entry.requestId,
      timestamp: new Date(finishedMs).toISOString(),
      sessionId: entry.sessionId,
      model: entry.model,
      action: entry.action,
      thinkingLevel: entry.thinkingLevel,
      streaming: entry.streaming,
      phase: input.phase,
      status: input.status,
      upstreamStatus: input.upstreamStatus,
      reason: input.reason,
      detail: sanitizeDiagnosticDetail(input.detail),
      elapsedMs: Math.max(0, Math.round(finishedMs - entry.startedAtMs)),
      upstreamHeadersMs:
        input.upstreamHeadersMs === undefined || input.upstreamHeadersMs === null
          ? null
          : Math.max(0, Math.round(input.upstreamHeadersMs)),
    };

    this.traces.unshift(trace);
    if (this.traces.length > this.maxTraces) {
      this.traces.length = this.maxTraces;
    }

    const logLine = `[agy-any] ${JSON.stringify({ event: "request_finished", ...trace })}`;
    if (trace.reason === "success") {
      this.sink.info(logLine);
    } else {
      this.sink.error(logLine);
    }

    this.notifySnapshots();
    this.notifySessionActive(entry.sessionId);
    if (entry.sessionId) {
      for (const listener of this.sessionListeners) {
        try {
          listener.onRequestFinished(entry.sessionId, trace);
        } catch {
          // Ignore observer errors.
        }
      }
    }
    return trace;
  }

  clearTraces(): number {
    const cleared = this.traces.length;
    this.traces.length = 0;
    this.notifySnapshots();
    return cleared;
  }

  getSnapshot(): TelemetryEventSnapshot {
    const activeRequests = [...this.active.values()].map((entry) => this.toActiveSnapshot(entry));
    return {
      activeRequests,
      recentTraces: [...this.traces],
    };
  }

  subscribeSnapshots(listener: (snapshot: TelemetryEventSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  subscribeSession(listener: SessionTelemetryListener): () => void {
    this.sessionListeners.add(listener);
    return () => {
      this.sessionListeners.delete(listener);
    };
  }
}
