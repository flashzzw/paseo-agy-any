import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RequestPhase, ThinkingLevel, TraceReason } from "../shared/contracts.ts";
import type { ConfigReadiness } from "./config-readiness.ts";
import {
  adaptUpstreamResponse,
  normalizeErrorEnvelope,
  rewriteIncomingRequest,
} from "./protocol-codec.ts";
import { classifyTransportError, type RequestTelemetry } from "./telemetry.ts";
import { UnavailableModelError, type ThinkingPolicy } from "./thinking-policy.ts";
import { createNodeUpstreamTransport, type UpstreamTransport } from "./upstream-transport.ts";

const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds gateway limit");
  }
}

export interface SessionTokenBinding {
  sessionId: string | null;
}

export interface NodeGatewayOptions {
  config: ConfigReadiness;
  thinking: ThinkingPolicy;
  telemetry: RequestTelemetry;
  transport?: UpstreamTransport;
  host?: string;
}

function constantTimeMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) {
    return false;
  }
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (actualBytes.length !== expectedBytes.length) {
    return false;
  }
  return timingSafeEqual(actualBytes, expectedBytes);
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  const expectedLength = contentLengthHeader === undefined ? null : Number(contentLengthHeader);
  if (expectedLength !== null) {
    if (!Number.isInteger(expectedLength) || expectedLength < 0) {
      throw new Error("Invalid Content-Length header");
    }
    if (expectedLength > MAX_REQUEST_BODY_BYTES) {
      throw new RequestBodyTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  // Keep the socket writable when iteration exits early so the client receives the error response.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    totalBytes += buffer.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new RequestBodyTooLargeError();
    }
    chunks.push(buffer);
  }
  if (expectedLength !== null && totalBytes !== expectedLength) {
    throw new Error("Incomplete request body");
  }
  return Buffer.concat(chunks, totalBytes);
}

function sendJsonError(
  res: http.ServerResponse,
  status: number,
  reason: TraceReason,
  fallbackMessage: string,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const normalized = normalizeErrorEnvelope({ status, reason, fallbackMessage });
  res.writeHead(normalized.httpStatus, {
    "Content-Type": "application/json",
    "Content-Length": String(normalized.jsonBytes.length),
    Connection: "close",
  });
  res.end(normalized.jsonBytes);
}

function sendReply(
  res: http.ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  retryAfter: string | null,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const headers: http.OutgoingHttpHeaders = {
    "Content-Type": contentType,
    "Content-Length": String(body.length),
    Connection: "close",
  };
  if (retryAfter) {
    headers["Retry-After"] = retryAfter;
  }
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * See ADR-0002: write a normalized JSON error chunk with no `data:` prefix and end the socket
 * cleanly without emitting the chunked `0\r\n\r\n` terminator so AGY parses it as a stream failure.
 */
function sendTruncatedStreamError(
  res: http.ServerResponse,
  status: number,
  reason: TraceReason,
  rawBody?: Buffer,
  fallbackMessage?: string,
): number {
  const normalized = normalizeErrorEnvelope({
    status,
    reason,
    rawBody,
    fallbackMessage,
  });
  if (!res.destroyed && !res.writableEnded) {
    const chunk = Buffer.concat([normalized.jsonBytes, Buffer.from("\n\n", "ascii")]);
    res.write(chunk, () => {
      // Close the TCP write half after flushing the error chunk so no `0\r\n\r\n` trailer is sent.
      res.socket?.end();
    });
  }
  return normalized.httpStatus;
}

/**
 * In-process Node Unary Gateway serving local AGY sessions on 127.0.0.1:0.
 */
export class NodeGateway {
  private readonly config: ConfigReadiness;
  private readonly thinking: ThinkingPolicy;
  private readonly telemetry: RequestTelemetry;
  private readonly transport: UpstreamTransport;
  private readonly host: string;
  private readonly server: http.Server;
  private readonly tokens = new Map<string, SessionTokenBinding>();
  private readonly activeControllers = new Map<AbortController, string | null>();
  private readonly fallbackToken: string;
  private startedPort: number | null = null;
  private stopping = false;

  constructor(options: NodeGatewayOptions) {
    this.config = options.config;
    this.thinking = options.thinking;
    this.telemetry = options.telemetry;
    this.transport = options.transport ?? createNodeUpstreamTransport();
    this.host = options.host ?? "127.0.0.1";
    this.fallbackToken = randomBytes(24).toString("base64url");
    this.tokens.set(this.fallbackToken, { sessionId: null });
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => {
        const message = "AnyRouter gateway could not handle the request";
        if (res.headersSent) {
          if (String(res.getHeader("Content-Type")).startsWith("text/event-stream")) {
            sendTruncatedStreamError(res, 500, "transport_error", undefined, message);
          } else {
            res.destroy();
          }
        } else if (error instanceof UnavailableModelError) {
          sendJsonError(res, 400, "invalid_request", error.message);
        } else {
          sendJsonError(res, 500, "transport_error", message);
        }
        req.resume();
      });
    });
  }

  get defaultToken(): string {
    return this.fallbackToken;
  }

  get port(): number {
    if (this.startedPort === null) {
      throw new Error("NodeGateway has not started yet");
    }
    return this.startedPort;
  }

  get url(): string {
    return `http://${this.host}:${this.port}`;
  }

  registerSessionToken(sessionId: string): string {
    const token = randomBytes(24).toString("base64url");
    this.tokens.set(token, { sessionId });
    return token;
  }

  revokeSessionToken(token: string): void {
    if (token !== this.fallbackToken) {
      this.tokens.delete(token);
    }
  }

  cancelSession(sessionId: string): void {
    for (const [controller, owner] of this.activeControllers) {
      if (owner === sessionId) controller.abort();
    }
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.startedPort !== null) {
      return { host: this.host, port: this.startedPort, url: this.url };
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, this.host, () => {
        this.server.removeListener("error", reject);
        const address = this.server.address() as AddressInfo | null;
        if (!address || typeof address === "string") {
          reject(new Error("Unable to determine bound NodeGateway port"));
          return;
        }
        this.startedPort = address.port;
        resolve();
      });
    });
    return { host: this.host, port: this.startedPort!, url: this.url };
  }

  async close(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    for (const controller of this.activeControllers.keys()) {
      controller.abort();
    }
    this.activeControllers.clear();
    if (this.startedPort === null) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private authenticate(req: http.IncomingMessage): SessionTokenBinding | null {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const googleHeader = typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : undefined;
    for (const [token, binding] of this.tokens.entries()) {
      if (constantTimeMatch(authHeader, `Bearer ${token}`) || constantTimeMatch(googleHeader, token)) {
        return binding;
      }
    }
    return null;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.stopping) {
      sendJsonError(res, 503, "shutdown", "AnyRouter gateway is stopping");
      return;
    }

    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "POST") {
      sendJsonError(res, 405, "invalid_request", `Unsupported HTTP method: ${method}`);
      return;
    }

    const binding = this.authenticate(req);
    if (!binding) {
      sendJsonError(res, 401, "auth_error", "Invalid local gateway credentials");
      return;
    }

    let settings: ReturnType<ConfigReadiness["currentSettings"]>;
    let paths: ReturnType<ConfigReadiness["resolvePaths"]>;
    let keyResult: ReturnType<ConfigReadiness["readApiKey"]>;
    try {
      settings = this.config.currentSettings();
      paths = this.config.resolvePaths(settings);
      keyResult = this.config.readApiKey(paths.keyFilePath);
    } catch {
      sendJsonError(res, 503, "invalid_request", "agy·any configuration is unavailable. Review the plugin settings before retrying.");
      req.resume();
      return;
    }
    if (!keyResult.ok) {
      sendJsonError(
        res,
        401,
        "auth_error",
        `Enter your AnyRouter API key on one line in ${paths.keyFilePath}`,
      );
      return;
    }

    let rawBody: Buffer | null = null;
    if (method === "POST") {
      try {
        rawBody = await readRequestBody(req);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          sendJsonError(res, 413, "invalid_request", error.message);
          req.resume();
        } else {
          sendJsonError(res, 400, "invalid_request", "Invalid Gemini request");
        }
        return;
      }
    }

    const rewritten = rewriteIncomingRequest({
      method,
      url: req.url ?? "/",
      rawBody,
      resolveThinkingLevel: (model): ThinkingLevel =>
        this.thinking.effectiveLevel(binding.sessionId, model),
    });

    if (!rewritten.ok) {
      sendJsonError(res, rewritten.status, rewritten.reason, rewritten.message);
      return;
    }

    const requestId = randomBytes(8).toString("hex");
    const sessionId = binding.sessionId ?? rewritten.cascadeSessionId;
    this.telemetry.beginRequest({
      requestId,
      sessionId,
      model: rewritten.model,
      action: rewritten.action,
      thinkingLevel: rewritten.thinkingLevel,
      streaming: rewritten.convertToSse,
    });

    const controller = new AbortController();
    this.activeControllers.set(controller, sessionId);

    let clientDisconnected = false;
    let phase: RequestPhase = "connect";
    let status: number | null = null;
    let upstreamStatus: number | null = null;
    let upstreamHeadersMs: number | null = null;
    let reason: TraceReason = "shutdown";
    let detail: string | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let metricsTickTimer: ReturnType<typeof setInterval> | null = null;

    const onResponseClosed = () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        controller.abort();
      }
    };
    res.once("close", onResponseClosed);

    try {
      if (rewritten.convertToSse) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Transfer-Encoding": "chunked",
          "Cache-Control": "no-cache",
          Connection: "close",
        });
        res.write(": keepalive\n\n");
        const heartbeatMs = Math.max(1000, settings.heartbeatIntervalSeconds * 1000);
        heartbeatTimer = setInterval(() => {
          if (!res.destroyed && !res.writableEnded && !controller.signal.aborted) {
            res.write(": keepalive\n\n");
          }
        }, heartbeatMs);
      }

      // Periodically refresh live session metrics while waiting on long unary generations.
      metricsTickTimer = setInterval(() => {
        if (!controller.signal.aborted) {
          this.telemetry.tickActive(requestId);
        }
      }, 2000);

      const upstreamHeaders: Record<string, string> = {
        Authorization: `Bearer ${keyResult.key}`,
        "x-goog-api-key": keyResult.key,
        Accept: "application/json",
        "Accept-Encoding": "identity",
      };
      if (rewritten.body !== null) {
        upstreamHeaders["Content-Type"] = "application/json";
      }

      const upstreamResponse = await this.transport.send({
        baseUrl: paths.upstreamBaseUrl,
        method: rewritten.method,
        path: rewritten.upstreamPath,
        headers: upstreamHeaders,
        body: rewritten.body,
        proxyUrl: paths.effectiveProxyUrl,
        connectTimeoutMs: settings.connectTimeoutSeconds * 1000,
        requestTimeoutMs: settings.requestTimeoutSeconds * 1000,
        signal: controller.signal,
        onPhase: (nextPhase) => {
          phase = nextPhase;
          this.telemetry.updatePhase(requestId, nextPhase);
        },
      });

      upstreamStatus = upstreamResponse.status;
      upstreamHeadersMs = upstreamResponse.headersElapsedMs;

      if (rewritten.adaptJson && upstreamResponse.status === 200) {
        phase = "decode";
        this.telemetry.updatePhase(requestId, "decode");
      }

      const adapted = adaptUpstreamResponse({
        status: upstreamResponse.status,
        body: upstreamResponse.body,
        contentType: upstreamResponse.contentType,
        adaptJson: rewritten.adaptJson,
      });

      reason = adapted.reason;
      detail = adapted.detail ?? null;

      if (rewritten.convertToSse) {
        if (adapted.reason === "success" && adapted.status === 200) {
          status = 200;
          phase = "complete";
          if (!res.destroyed && !res.writableEnded) {
            res.write(Buffer.concat([Buffer.from("data: ", "ascii"), adapted.body, Buffer.from("\n\n", "ascii")]));
            res.end();
          }
        } else {
          const errorBody = adapted.reason === "upstream_error" ? adapted.body : Buffer.alloc(0);
          const errorStatus = adapted.status >= 400 || adapted.status === 200 ? adapted.status : 502;
          status = sendTruncatedStreamError(res, errorStatus, adapted.reason, errorBody);
        }
      } else if (adapted.reason === "invalid_response") {
        status = 502;
        sendJsonError(res, 502, "invalid_response", "AnyRouter returned an invalid Gemini JSON response");
      } else {
        status = adapted.status;
        phase = adapted.reason === "success" ? "complete" : phase;
        sendReply(res, adapted.status, adapted.body, adapted.contentType, upstreamResponse.retryAfter);
      }
    } catch (error) {
      if (this.stopping) {
        reason = "shutdown";
        detail = "Gateway stopped";
        if (!rewritten.convertToSse) {
          status = 503;
          sendJsonError(res, 503, "shutdown", "AnyRouter gateway is stopping");
        } else {
          res.socket?.end();
        }
      } else if (clientDisconnected || (error as { code?: string })?.code === "ABORT_ERR") {
        reason = "client_canceled";
        detail = "Client disconnected";
        res.destroy();
      } else {
        const classified = classifyTransportError(error);
        status = classified.status;
        reason = classified.reason;
        detail = classified.detail;
        if (rewritten.convertToSse) {
          status = sendTruncatedStreamError(res, classified.status, classified.reason);
        } else {
          sendJsonError(res, classified.status, classified.reason, classified.detail);
        }
      }
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (metricsTickTimer) {
        clearInterval(metricsTickTimer);
      }
      res.removeListener("close", onResponseClosed);
      this.activeControllers.delete(controller);
      this.telemetry.finishRequest({
        requestId,
        phase,
        status,
        upstreamStatus,
        reason,
        detail,
        upstreamHeadersMs,
      });
    }
  }
}
