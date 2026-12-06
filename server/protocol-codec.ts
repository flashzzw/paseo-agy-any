import type { ThinkingLevel, TraceReason } from "../shared/contracts.ts";

const GENERATE_ACTION = "generateContent";
const STREAM_ACTION = "streamGenerateContent";
const COUNT_TOKENS_ACTION = "countTokens";

const SIGNATURE_PREFIX = Buffer.from("\x00paseo/anyrouter/sig:v1\x00", "utf8");
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const MAX_RAW_ERROR_MESSAGE_LENGTH = 2048;
const TRUNCATED_ERROR_SUFFIX = "… [truncated]";

export const CHUNKED_TERMINATOR = Buffer.from("0\r\n\r\n", "ascii");

const GRPC_STATUS_BY_HTTP: Readonly<Record<number, string>> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  413: "RESOURCE_EXHAUSTED",
  429: "RESOURCE_EXHAUSTED",
  500: "INTERNAL",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
  524: "DEADLINE_EXCEEDED",
};

const FALLBACK_MESSAGES: Partial<Readonly<Record<TraceReason, string>>> = {
  timeout: "AnyRouter generation timed out",
  connect_timeout: "Timed out connecting to AnyRouter",
  dns_error: "DNS resolution failed for AnyRouter",
  tls_error: "TLS handshake failed with AnyRouter",
  proxy_error: "Proxy connection to AnyRouter failed",
  connection_refused: "Connection refused by AnyRouter",
  connection_error: "Cannot connect to AnyRouter",
  invalid_response: "AnyRouter returned an invalid Gemini JSON response",
  transport_error: "AnyRouter gateway unavailable",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeStrictBase64(value: string): Buffer | null {
  if (value.length % 4 !== 0 || !STRICT_BASE64_RE.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    return null;
  }
  return decoded;
}

/**
 * AGY expects canonical base64 for thought signatures, while AnyRouter may append routing data.
 * Wrap non-canonical or prefix-colliding values in a versioned base64 envelope.
 */
export function encodeTransportSignature(value: string): string {
  const raw = decodeStrictBase64(value);
  if (raw !== null && !raw.subarray(0, SIGNATURE_PREFIX.length).equals(SIGNATURE_PREFIX)) {
    return value;
  }
  return Buffer.concat([SIGNATURE_PREFIX, Buffer.from(value, "utf8")]).toString("base64");
}

/**
 * Unwrap a versioned transport signature back into the original AnyRouter signature.
 */
export function decodeUpstreamSignature(value: string): string {
  const raw = decodeStrictBase64(value);
  if (raw === null || !raw.subarray(0, SIGNATURE_PREFIX.length).equals(SIGNATURE_PREFIX)) {
    return value;
  }
  try {
    return UTF8_DECODER.decode(raw.subarray(SIGNATURE_PREFIX.length));
  } catch {
    return value;
  }
}

export function translateSignatures(contents: unknown, translate: (value: string) => string): void {
  if (!Array.isArray(contents)) {
    return;
  }
  for (const content of contents) {
    if (!isPlainObject(content) || !Array.isArray(content.parts)) {
      continue;
    }
    for (const part of content.parts) {
      if (!isPlainObject(part)) {
        continue;
      }
      for (const field of ["thoughtSignature", "thought_signature"] as const) {
        if (typeof part[field] === "string") {
          part[field] = translate(part[field]);
        }
      }
    }
  }
}

export interface RewriteIncomingRequestInput {
  method: string;
  url: string;
  rawBody: Buffer | null;
  resolveThinkingLevel: (model: string | null) => ThinkingLevel;
}

export type RewriteIncomingRequestResult =
  | {
      ok: true;
      method: string;
      upstreamPath: string;
      body: Buffer | null;
      model: string | null;
      action: string;
      convertToSse: boolean;
      adaptJson: boolean;
      thinkingLevel: ThinkingLevel | null;
      cascadeSessionId: string | null;
    }
  | {
      ok: false;
      status: number;
      reason: TraceReason;
      message: string;
    };

function isSupportedGeminiPath(pathname: string): boolean {
  return (
    pathname.startsWith("/v1beta/models/") ||
    pathname.startsWith("/v1/models/") ||
    pathname === "/v1beta/models" ||
    pathname === "/v1/models"
  );
}

function buildFilteredQuery(rawQuery: string, stripAlt: boolean): string {
  if (!rawQuery) {
    return "";
  }
  const kept = new URLSearchParams();
  const parsed = new URLSearchParams(rawQuery);
  for (const [name, value] of parsed.entries()) {
    if (name.toLowerCase() === "key") {
      continue;
    }
    if (stripAlt && name === "alt") {
      continue;
    }
    kept.append(name, value);
  }
  return kept.toString();
}

export function rewriteIncomingRequest(input: RewriteIncomingRequestInput): RewriteIncomingRequestResult {
  let target: URL;
  try {
    target = new URL(input.url, "http://127.0.0.1");
  } catch {
    return {
      ok: false,
      status: 400,
      reason: "invalid_request",
      message: "Invalid Gemini request",
    };
  }

  if (!isSupportedGeminiPath(target.pathname)) {
    return {
      ok: false,
      status: 404,
      reason: "invalid_request",
      message: "Unsupported Gemini endpoint",
    };
  }

  const colonIndex = target.pathname.lastIndexOf(":");
  const resource = colonIndex === -1 ? "" : target.pathname.slice(0, colonIndex);
  const action = colonIndex === -1 ? "other" : target.pathname.slice(colonIndex + 1);
  const model = resource ? resource.slice(resource.lastIndexOf("/") + 1) : null;

  const convertToSse = input.method === "POST" && action === STREAM_ACTION;
  const adaptJson = input.method === "POST" && (action === STREAM_ACTION || action === GENERATE_ACTION);

  const basePath = convertToSse ? `${resource}:${GENERATE_ACTION}` : target.pathname;
  const query = buildFilteredQuery(target.search.slice(1), convertToSse);
  const upstreamPath = query ? `${basePath}?${query}` : basePath;

  if (input.method !== "POST") {
    return {
      ok: true,
      method: input.method,
      upstreamPath,
      body: null,
      model,
      action: action === STREAM_ACTION || action === GENERATE_ACTION || action === COUNT_TOKENS_ACTION ? action : "other",
      convertToSse: false,
      adaptJson: false,
      thinkingLevel: null,
      cascadeSessionId: null,
    };
  }

  const rawBody = input.rawBody ?? Buffer.alloc(0);
  if (!adaptJson && action !== COUNT_TOKENS_ACTION) {
    return {
      ok: true,
      method: input.method,
      upstreamPath,
      body: rawBody,
      model,
      action: "other",
      convertToSse: false,
      adaptJson: false,
      thinkingLevel: null,
      cascadeSessionId: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return {
      ok: false,
      status: 400,
      reason: "invalid_request",
      message: "Invalid Gemini request",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      status: 400,
      reason: "invalid_request",
      message: "Invalid Gemini request",
    };
  }

  let cascadeSessionId: string | null = null;
  if (isPlainObject(parsed.labels) && typeof parsed.labels.cascade_id === "string") {
    const candidate = parsed.labels.cascade_id.trim();
    if (UUID_RE.test(candidate)) {
      cascadeSessionId = candidate.toLowerCase();
    }
  }

  const history =
    action === COUNT_TOKENS_ACTION && isPlainObject(parsed.generateContentRequest)
      ? parsed.generateContentRequest
      : parsed;
  translateSignatures(history.contents, decodeUpstreamSignature);

  let thinkingLevel: ThinkingLevel | null = null;
  if (adaptJson) {
    thinkingLevel = input.resolveThinkingLevel(model);
    if (parsed.generationConfig !== undefined && !isPlainObject(parsed.generationConfig)) {
      return {
        ok: false,
        status: 400,
        reason: "invalid_request",
        message: "Invalid Gemini request",
      };
    }
    const generationConfig = isPlainObject(parsed.generationConfig) ? parsed.generationConfig : {};
    parsed.generationConfig = generationConfig;

    if (generationConfig.thinkingConfig !== undefined && !isPlainObject(generationConfig.thinkingConfig)) {
      return {
        ok: false,
        status: 400,
        reason: "invalid_request",
        message: "Invalid Gemini request",
      };
    }
    const thinkingConfig = isPlainObject(generationConfig.thinkingConfig)
      ? generationConfig.thinkingConfig
      : {};
    generationConfig.thinkingConfig = thinkingConfig;

    delete thinkingConfig.thinkingBudget;
    thinkingConfig.thinkingLevel = thinkingLevel.toUpperCase();
  }

  return {
    ok: true,
    method: input.method,
    upstreamPath,
    body: Buffer.from(JSON.stringify(parsed), "utf8"),
    model,
    action,
    convertToSse,
    adaptJson,
    thinkingLevel,
    cascadeSessionId,
  };
}

export interface AdaptUpstreamResponseInput {
  status: number;
  body: Buffer;
  contentType: string;
  adaptJson: boolean;
}

export interface AdaptedUpstreamResponse {
  status: number;
  body: Buffer;
  contentType: string;
  reason: "success" | "upstream_error" | "invalid_response";
  detail?: string;
}

export function adaptUpstreamResponse(input: AdaptUpstreamResponseInput): AdaptedUpstreamResponse {
  if (!input.adaptJson || input.status !== 200) {
    return {
      status: input.status,
      body: input.body,
      contentType: input.contentType,
      reason: input.status >= 200 && input.status < 300 ? "success" : "upstream_error",
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(input.body.toString("utf8"));
  } catch {
    return {
      status: 502,
      body: Buffer.alloc(0),
      contentType: "application/json",
      reason: "invalid_response",
      detail: "Upstream 200 response was not valid JSON",
    };
  }

  if (!isPlainObject(payload)) {
    return {
      status: 502,
      body: Buffer.alloc(0),
      contentType: "application/json",
      reason: "invalid_response",
      detail: "Upstream 200 response was not a JSON object",
    };
  }

  if (isPlainObject(payload.error)) {
    return {
      status: 200,
      body: input.body,
      contentType: input.contentType,
      reason: "upstream_error",
    };
  }

  const candidates = payload.candidates;
  const feedback = payload.promptFeedback;
  const hasCandidates = Array.isArray(candidates) && candidates.length > 0;
  const hasBlockReason = isPlainObject(feedback) && Boolean(feedback.blockReason);
  if (!hasCandidates && !hasBlockReason) {
    return {
      status: 502,
      body: Buffer.alloc(0),
      contentType: "application/json",
      reason: "invalid_response",
      detail: "Upstream 200 response omitted candidates and promptFeedback.blockReason",
    };
  }

  if (Array.isArray(candidates)) {
    const contents = candidates
      .filter((candidate): candidate is Record<string, unknown> => isPlainObject(candidate))
      .map((candidate) => candidate.content);
    translateSignatures(contents, encodeTransportSignature);
  }

  return {
    status: 200,
    body: Buffer.from(JSON.stringify(payload), "utf8"),
    contentType: "application/json",
    reason: "success",
  };
}

export interface NormalizeErrorEnvelopeInput {
  status: number;
  reason: TraceReason;
  rawBody?: Buffer;
  fallbackMessage?: string;
}

export interface NormalizedErrorEnvelope {
  httpStatus: number;
  payload: { error: Record<string, unknown> };
  jsonBytes: Buffer;
}

/**
 * Single source of truth for Gemini error envelopes across local validation errors,
 * non-streaming transport errors, and AGY Stream Error Frames.
 */
export function normalizeErrorEnvelope(input: NormalizeErrorEnvelopeInput): NormalizedErrorEnvelope {
  const rawText = input.rawBody?.toString("utf8") ?? "";
  let payload: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (isPlainObject(parsed)) {
        payload = parsed;
      }
    } catch {
      payload = null;
    }
  }

  let errorObject: Record<string, unknown>;
  let envelope: { error: Record<string, unknown> };
  if (payload && isPlainObject(payload.error)) {
    errorObject = { ...payload.error };
    envelope = { ...payload, error: errorObject };
  } else {
    errorObject = {};
    envelope = { error: errorObject };
  }

  const upstreamCode = errorObject.code;
  let effectiveStatus = input.status;
  if (effectiveStatus === 200) {
    effectiveStatus =
      typeof upstreamCode === "number" &&
      Number.isInteger(upstreamCode) &&
      upstreamCode >= 400 &&
      upstreamCode <= 599
        ? upstreamCode
        : 502;
  } else if (effectiveStatus < 400 || effectiveStatus > 599) {
    effectiveStatus = 502;
  }

  if ("code" in errorObject && upstreamCode !== effectiveStatus && !("upstreamCode" in errorObject)) {
    errorObject.upstreamCode = upstreamCode;
  }
  errorObject.code = effectiveStatus;
  if (typeof errorObject.status !== "string" || errorObject.status.length === 0) {
    errorObject.status = GRPC_STATUS_BY_HTTP[effectiveStatus] ?? "UNKNOWN";
  }
  if (typeof errorObject.message !== "string") {
    const fallback =
      input.fallbackMessage ??
      FALLBACK_MESSAGES[input.reason] ??
      `AnyRouter request failed (HTTP ${effectiveStatus})`;
    if (rawText.length > MAX_RAW_ERROR_MESSAGE_LENGTH) {
      const prefix = rawText.slice(0, MAX_RAW_ERROR_MESSAGE_LENGTH - TRUNCATED_ERROR_SUFFIX.length);
      errorObject.message = `${prefix.replace(/[\ud800-\udbff]$/, "")}${TRUNCATED_ERROR_SUFFIX}`;
    } else {
      errorObject.message = rawText || fallback;
    }
  }

  return {
    httpStatus: effectiveStatus,
    payload: envelope,
    jsonBytes: Buffer.from(JSON.stringify(envelope), "utf8"),
  };
}

export function formatChunkedFrame(data: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`, "ascii"), data, Buffer.from("\r\n", "ascii")]);
}

export function formatSseKeepaliveChunk(): Buffer {
  return formatChunkedFrame(Buffer.from(": keepalive\n\n", "utf8"));
}

export function formatSseDataChunk(jsonBytes: Buffer): Buffer {
  return formatChunkedFrame(Buffer.concat([Buffer.from("data: ", "ascii"), jsonBytes, Buffer.from("\n\n", "ascii")]));
}

/**
 * See ADR-0002: AGY expects raw normalized JSON error chunks with no `data:` prefix
 * followed by socket destruction without `0\r\n\r\n`.
 */
export function formatStreamErrorChunk(normalizedJsonBytes: Buffer): Buffer {
  return formatChunkedFrame(Buffer.concat([normalizedJsonBytes, Buffer.from("\n\n", "ascii")]));
}
