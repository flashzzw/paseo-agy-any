import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { RequestPhase } from "../shared/contracts.ts";

export interface UpstreamRequestInput {
  baseUrl: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer | null;
  proxyUrl: string | null;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  signal: AbortSignal;
  onPhase?: (phase: RequestPhase) => void;
}

export interface UpstreamResponseResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  contentType: string;
  retryAfter: string | null;
  headersElapsedMs: number;
}

export interface UpstreamTransport {
  send(input: UpstreamRequestInput): Promise<UpstreamResponseResult>;
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

export function resolveTargetUrl(baseUrl: string, requestPath: string): URL {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw makeCodedError("INVALID_BASE_URL", `Unsupported upstream protocol: ${base.protocol}`);
  }
  const normalizedBasePath = base.pathname.replace(/\/+$/, "");
  const normalizedRequestPath = requestPath.startsWith("/") ? requestPath : `/${requestPath}`;
  return new URL(`${normalizedBasePath}${normalizedRequestPath}`, base.origin);
}

export function shouldBypassProxy(hostname: string, port: number, noProxyValue: string | undefined): boolean {
  if (!noProxyValue) {
    return false;
  }
  const normalizedHost = hostname.toLowerCase();
  const entries = noProxyValue
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === "*") {
      return true;
    }
    const [rawPattern, patternPort] = entry.includes(":") && !entry.startsWith("[")
      ? entry.split(":", 2)
      : [entry, undefined];
    if (patternPort && Number(patternPort) !== port) {
      continue;
    }
    const pattern = rawPattern.startsWith(".") ? rawPattern.slice(1) : rawPattern;
    if (!pattern) {
      continue;
    }
    if (normalizedHost === pattern || normalizedHost.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEffectiveProxyUrl(
  targetUrl: URL,
  configuredProxyUrl: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const trimmedConfigured = configuredProxyUrl.trim();
  if (trimmedConfigured) {
    return trimmedConfigured;
  }
  const defaultPort = targetUrl.protocol === "https:" ? 443 : 80;
  const port = targetUrl.port ? Number(targetUrl.port) : defaultPort;
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (shouldBypassProxy(targetUrl.hostname, port, noProxy)) {
    return null;
  }
  const envProxy =
    targetUrl.protocol === "https:"
      ? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy
      : env.HTTP_PROXY ?? env.http_proxy;
  return envProxy?.trim() || null;
}

function buildProxyAuthorization(proxyUrl: URL): string | null {
  if (!proxyUrl.username && !proxyUrl.password) {
    return null;
  }
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function parseProxyUrl(rawProxyUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawProxyUrl);
  } catch {
    throw makeCodedError("PROXY_ERROR", `Invalid proxy URL: ${rawProxyUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw makeCodedError("PROXY_ERROR", `Unsupported proxy protocol: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw makeCodedError("PROXY_ERROR", "Proxy URL is missing a hostname");
  }
  return parsed;
}

function socketHostname(hostname: string): string {
  // URL hostnames keep IPv6 brackets for HTTP authorities. Sockets use the bare address.
  return hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
}

function connectSocket(
  options: { host: string; port: number; useTls: boolean },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(makeCodedError("ABORT_ERR", "Request canceled"));
      return;
    }
    let settled = false;
    const host = socketHostname(options.host);
    const socket = options.useTls
      ? tls.connect({
          host,
          port: options.port,
          ...(host && net.isIP(host) === 0 ? { servername: host } : {}),
        })
      : net.connect({
          host,
          port: options.port,
        });

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.removeListener("error", onError);
      socket.removeListener("connect", onReady);
      socket.removeListener("secureConnect", onReady);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    const onAbort = () => fail(makeCodedError("ABORT_ERR", "Request canceled"));
    const onError = (error: Error) => fail(error);
    const onReady = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.setNoDelay(true);
      resolve(socket);
    };

    const timer = setTimeout(() => {
      fail(makeCodedError("CONNECT_TIMEOUT", `Timed out connecting to ${options.host}:${options.port}`));
    }, timeoutMs);

    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", onError);
    socket.once(options.useTls ? "secureConnect" : "connect", onReady);
  });
}

function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === "https:" ? 443 : 80;
    const auth = buildProxyAuthorization(proxyUrl);

    void connectSocket(
      {
        host: proxyUrl.hostname,
        port: proxyPort,
        useTls: proxyUrl.protocol === "https:",
      },
      timeoutMs,
      signal,
    )
      .then((proxySocket) => {
        const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
        let settled = false;
        let headerBuffer = Buffer.alloc(0);

        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          proxySocket.removeListener("data", onData);
          proxySocket.removeListener("error", onError);
          proxySocket.removeListener("end", onEnd);
        };

        const fail = (error: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          proxySocket.destroy();
          reject(error);
        };

        const onAbort = () => fail(makeCodedError("ABORT_ERR", "Request canceled"));
        const onError = (error: Error) => fail(error);
        const onEnd = () => fail(makeCodedError("PROXY_ERROR", "Proxy closed connection during CONNECT tunnel"));

        const timer = setTimeout(() => {
          fail(makeCodedError("CONNECT_TIMEOUT", "Proxy CONNECT tunnel timed out"));
        }, remaining);

        const onData = (chunk: Buffer) => {
          headerBuffer = Buffer.concat([headerBuffer, chunk]);
          const headerEnd = headerBuffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (headerBuffer.length > 16_384) {
              fail(makeCodedError("PROXY_ERROR", "Proxy CONNECT response headers too large"));
            }
            return;
          }
          const headerText = headerBuffer.subarray(0, headerEnd).toString("latin1");
          const statusLine = headerText.split("\r\n", 1)[0] ?? "";
          const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
          const statusCode = match ? Number(match[1]) : 0;
          if (statusCode !== 200) {
            fail(makeCodedError("PROXY_ERROR", `Proxy CONNECT failed: ${statusLine || "invalid response"}`));
            return;
          }

          cleanup();
          const leftover = headerBuffer.subarray(headerEnd + 4);
          if (leftover.length > 0) {
            proxySocket.unshift(leftover);
          }

          const tlsRemaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
          const host = socketHostname(targetHost);
          const tlsSocket = tls.connect({
            socket: proxySocket,
            // Node uses host for certificate identity when SNI is absent.
            host,
            ...(host && net.isIP(host) === 0 ? { servername: host } : {}),
          });

          const tlsCleanup = () => {
            clearTimeout(tlsTimer);
            signal.removeEventListener("abort", onTlsAbort);
            tlsSocket.removeListener("error", onTlsError);
            tlsSocket.removeListener("secureConnect", onSecureConnect);
          };
          const failTls = (error: Error) => {
            if (settled) {
              return;
            }
            settled = true;
            tlsCleanup();
            tlsSocket.destroy();
            reject(error);
          };
          const onTlsAbort = () => failTls(makeCodedError("ABORT_ERR", "Request canceled"));
          const onTlsError = (error: Error) => failTls(error);
          const onSecureConnect = () => {
            if (settled) {
              return;
            }
            settled = true;
            tlsCleanup();
            tlsSocket.setNoDelay(true);
            resolve(tlsSocket);
          };
          const tlsTimer = setTimeout(() => {
            failTls(makeCodedError("CONNECT_TIMEOUT", "TLS handshake over proxy timed out"));
          }, tlsRemaining);

          signal.addEventListener("abort", onTlsAbort, { once: true });
          tlsSocket.once("error", onTlsError);
          tlsSocket.once("secureConnect", onSecureConnect);
        };

        signal.addEventListener("abort", onAbort, { once: true });
        proxySocket.on("data", onData);
        proxySocket.once("error", onError);
        proxySocket.once("end", onEnd);

        const connectLines = [
          `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
          `Host: ${targetHost}:${targetPort}`,
          ...(auth ? [`Proxy-Authorization: ${auth}`] : []),
          "",
          "",
        ];
        proxySocket.write(connectLines.join("\r\n"));
      })
      .catch(reject);
  });
}

export function createNodeUpstreamTransport(): UpstreamTransport {
  return {
    async send(input: UpstreamRequestInput): Promise<UpstreamResponseResult> {
      const startedAt = Date.now();
      const targetUrl = resolveTargetUrl(input.baseUrl, input.path);
      const isHttps = targetUrl.protocol === "https:";
      const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
      const proxyUrl = input.proxyUrl ? parseProxyUrl(input.proxyUrl) : null;

      input.onPhase?.("connect");

      let preconnectedSocket: net.Socket | null = null;
      let requestModule: typeof http | typeof https = isHttps ? https : http;
      let requestOptions: http.RequestOptions;

      const requestHeaders: Record<string, string> = { ...input.headers };
      if (input.body !== null) {
        requestHeaders["Content-Length"] = String(input.body.length);
      }

      if (proxyUrl && isHttps) {
        preconnectedSocket = await openConnectTunnel(
          proxyUrl,
          targetUrl.hostname,
          targetPort,
          input.connectTimeoutMs,
          input.signal,
        );
        requestOptions = {
          hostname: targetUrl.hostname,
          port: targetPort,
          method: input.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: requestHeaders,
          createConnection: () => preconnectedSocket!,
        };
      } else if (proxyUrl && !isHttps) {
        const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === "https:" ? 443 : 80;
        const auth = buildProxyAuthorization(proxyUrl);
        if (auth) {
          requestHeaders["Proxy-Authorization"] = auth;
        }
        preconnectedSocket = await connectSocket(
          {
            host: proxyUrl.hostname,
            port: proxyPort,
            useTls: proxyUrl.protocol === "https:",
          },
          input.connectTimeoutMs,
          input.signal,
        );
        requestModule = proxyUrl.protocol === "https:" ? https : http;
        requestOptions = {
          hostname: proxyUrl.hostname,
          port: proxyPort,
          method: input.method,
          path: targetUrl.toString(),
          headers: {
            ...requestHeaders,
            Host: targetUrl.host,
          },
          createConnection: () => preconnectedSocket!,
        };
      } else {
        preconnectedSocket = await connectSocket(
          {
            host: targetUrl.hostname,
            port: targetPort,
            useTls: isHttps,
          },
          input.connectTimeoutMs,
          input.signal,
        );
        requestOptions = {
          hostname: targetUrl.hostname,
          port: targetPort,
          method: input.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: requestHeaders,
          createConnection: () => preconnectedSocket!,
        };
      }

      return new Promise<UpstreamResponseResult>((resolve, reject) => {
        if (input.signal.aborted) {
          preconnectedSocket?.destroy();
          reject(makeCodedError("ABORT_ERR", "Request canceled"));
          return;
        }

        const remainingMs = Math.max(1, input.requestTimeoutMs - (Date.now() - startedAt));
        let settled = false;
        let currentResponse: http.IncomingMessage | null = null;

        input.onPhase?.("headers");
        const req = requestModule.request(requestOptions);

        const cleanup = () => {
          clearTimeout(totalTimer);
          input.signal.removeEventListener("abort", onAbort);
        };

        const fail = (error: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          currentResponse?.destroy();
          req.destroy();
          preconnectedSocket?.destroy();
          reject(error);
        };

        const onAbort = () => fail(makeCodedError("ABORT_ERR", "Request canceled"));

        const totalTimer = setTimeout(() => {
          fail(makeCodedError("REQUEST_TIMEOUT", "AnyRouter generation timed out"));
        }, remainingMs);

        input.signal.addEventListener("abort", onAbort, { once: true });
        req.once("error", fail);

        req.once("response", (res) => {
          currentResponse = res;
          const headersElapsedMs = Math.max(0, Date.now() - startedAt);
          const status = res.statusCode ?? 502;
          const contentTypeHeader = res.headers["content-type"];
          const contentType = Array.isArray(contentTypeHeader)
            ? contentTypeHeader[0] ?? "application/json"
            : contentTypeHeader ?? "application/json";
          const retryAfterHeader = res.headers["retry-after"];
          const retryAfter = Array.isArray(retryAfterHeader)
            ? retryAfterHeader[0] ?? null
            : retryAfterHeader ?? null;

          input.onPhase?.("body");
          const chunks: Buffer[] = [];
          let responseEnded = false;

          res.on("data", (chunk: Buffer | string) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          });

          res.once("end", () => {
            responseEnded = true;
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            resolve({
              status,
              headers: res.headers,
              body: Buffer.concat(chunks),
              contentType,
              retryAfter,
              headersElapsedMs,
            });
          });

          const finishInterruptedResponse = () => {
            if (settled || responseEnded) {
              return;
            }
            // Preserve partial upstream error payloads (e.g. truncated 524/502 error bodies).
            if (status >= 400 && !input.signal.aborted) {
              settled = true;
              cleanup();
              resolve({
                status,
                headers: res.headers,
                body: Buffer.concat(chunks),
                contentType,
                retryAfter,
                headersElapsedMs,
              });
              return;
            }
            fail(makeCodedError("ECONNRESET", "Upstream closed connection before response completed"));
          };
          res.once("close", finishInterruptedResponse);
          res.once("error", finishInterruptedResponse);
        });

        if (input.body !== null) {
          req.end(input.body);
        } else {
          req.end();
        }
      });
    },
  };
}
