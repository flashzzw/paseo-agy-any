import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createNodeUpstreamTransport,
  resolveEffectiveProxyUrl,
  resolveTargetUrl,
  shouldBypassProxy,
  type UpstreamRequestInput,
} from "../server/upstream-transport.ts";

async function listen(context: TestContext, server: http.Server | net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); for (const socket of sockets) socket.destroy(); }));
  return (server.address() as AddressInfo).port;
}

function requestInput(baseUrl: string, overrides: Partial<UpstreamRequestInput> = {}): UpstreamRequestInput {
  return { baseUrl, method: "POST", path: "/v1beta/models/fixture:generateContent", headers: { "Content-Type": "application/json" }, body: Buffer.from("{}"), proxyUrl: null, connectTimeoutMs: 1000, requestTimeoutMs: 2000, signal: new AbortController().signal, ...overrides };
}

test("target URL preserves configured base paths and request query parameters", () => {
  assert.equal(resolveTargetUrl("https://upstream.example/prefix/", "/v1/models?x=1").toString(), "https://upstream.example/prefix/v1/models?x=1");
  assert.throws(() => resolveTargetUrl("ftp://upstream.example", "/v1/models"));
});

test("environment proxies respect NO_PROXY host boundaries, ports and wildcard", () => {
  const env = { HTTPS_PROXY: "https://proxy.example:8443", HTTP_PROXY: "http://proxy.example:8080", NO_PROXY: ".internal.example, localhost:8080" };
  assert.equal(resolveEffectiveProxyUrl(new URL("https://api.example"), "", env), env.HTTPS_PROXY);
  assert.equal(resolveEffectiveProxyUrl(new URL("http://api.example"), "", env), env.HTTP_PROXY);
  assert.equal(resolveEffectiveProxyUrl(new URL("https://svc.internal.example"), "", env), null);
  assert.equal(resolveEffectiveProxyUrl(new URL("http://localhost:8080"), "", env), null);
  assert.equal(resolveEffectiveProxyUrl(new URL("http://localhost:8081"), "", env), env.HTTP_PROXY);
  assert.equal(shouldBypassProxy("notinternal.example", 443, "internal.example"), false);
  assert.equal(shouldBypassProxy("anywhere.example", 443, "*"), true);
  assert.equal(resolveEffectiveProxyUrl(new URL("https://api.example"), "", { https_proxy: "http://lowercase:8080" }), "http://lowercase:8080");
});

test("a direct request uses one connection and forwards status, bytes and request headers", async (context) => {
  let connections = 0;
  const phases: string[] = [];
  const server = http.createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer fixture-key");
    response.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "3" });
    response.end("fixture quota");
  });
  server.on("connection", () => { connections += 1; });
  const port = await listen(context, server);
  const result = await createNodeUpstreamTransport().send(requestInput(`http://127.0.0.1:${port}`, { headers: { Authorization: "Bearer fixture-key" }, onPhase: (phase) => phases.push(phase) }));
  assert.equal(result.status, 429);
  assert.equal(result.body.toString(), "fixture quota");
  assert.equal(result.retryAfter, "3");
  assert.equal(result.contentType, "text/plain");
  assert.deepEqual(phases, ["connect", "headers", "body"]);
  assert.equal(connections, 1, "the timeout-guarded socket must be reused rather than left idle beside a second connection");
});

test("HTTP proxy receives the absolute target URL and decoded Basic authentication", async (context) => {
  let receivedPath = "";
  let receivedAuth = "";
  let receivedHost = "";
  const proxy = http.createServer((request, response) => {
    receivedPath = request.url!;
    receivedAuth = String(request.headers["proxy-authorization"]);
    receivedHost = String(request.headers.host);
    response.end("proxied");
  });
  const port = await listen(context, proxy);
  const result = await createNodeUpstreamTransport().send(requestInput("http://fixture.invalid:9000", { proxyUrl: `http://user:p%40ss@127.0.0.1:${port}` }));
  assert.equal(result.body.toString(), "proxied");
  assert.equal(receivedPath, "http://fixture.invalid:9000/v1beta/models/fixture:generateContent");
  assert.equal(receivedAuth, `Basic ${Buffer.from("user:p@ss").toString("base64")}`);
  assert.equal(receivedHost, "fixture.invalid:9000");
});

test("HTTPS requests negotiate CONNECT with proxy credentials and reject denied tunnels", async (context) => {
  let target = "";
  let authorization = "";
  const proxy = http.createServer();
  proxy.on("connect", (request, socket) => {
    target = request.url!;
    authorization = String(request.headers["proxy-authorization"]);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
  });
  const port = await listen(context, proxy);
  await assert.rejects(createNodeUpstreamTransport().send(requestInput("https://fixture.invalid:8443", { proxyUrl: `http://fixture:secret@127.0.0.1:${port}` })), { code: "PROXY_ERROR" });
  assert.equal(target, "fixture.invalid:8443");
  assert.equal(authorization, `Basic ${Buffer.from("fixture:secret").toString("base64")}`);
});

test("HTTPS verifies DNS and IP identities with no IP SNI, directly and through CONNECT", async (context) => {
  const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
  const certificate = readFileSync(join(fixtures, "localhost-cert.pem"), "utf8");
  const key = readFileSync(join(fixtures, "localhost-key.pem"), "utf8");
  const originalCertificates = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...originalCertificates, certificate]);
  context.after(() => tls.setDefaultCACertificates(originalCertificates));
  const warnings: NodeJS.ErrnoException[] = [];
  const onWarning = (warning: NodeJS.ErrnoException) => { if (warning.code === "DEP0123") warnings.push(warning); };
  process.on("warning", onWarning);
  context.after(() => process.off("warning", onWarning));

  const transport = createNodeUpstreamTransport();
  const headers = { Authorization: "Bearer upstream-fixture" };
  const connectAuthorities: string[] = [];
  const upstream = https.createServer({ key, cert: certificate }, (request, response) => {
    assert.equal(request.headers["proxy-authorization"], undefined);
    assert.equal(request.headers.authorization, "Bearer upstream-fixture");
    response.end("encrypted response");
  });
  const serverNames: tls.TLSSocket["servername"][] = [];
  upstream.on("secureConnection", (socket: tls.TLSSocket) => serverNames.push(socket.servername));
  const upstreamPort = await listen(context, upstream);
  const direct = await transport.send(requestInput(`https://127.0.0.1:${upstreamPort}`, { headers }));
  assert.equal(direct.body.toString(), "encrypted response");
  assert.deepEqual(serverNames, [false]);

  for (const secureProxy of [false, true]) {
    const proxy = secureProxy ? https.createServer({ key, cert: certificate }) : http.createServer();
    proxy.on("connect", (request, client, head) => {
      connectAuthorities.push(request.url!);
      assert.equal(request.headers["proxy-authorization"], `Basic ${Buffer.from("user:fixture").toString("base64")}`);
      const target = net.connect(upstreamPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) target.write(head);
        target.pipe(client);
        client.pipe(target);
      });
      target.on("error", () => client.destroy());
      client.on("error", () => target.destroy());
      client.on("close", () => target.destroy());
    });
    const proxyPort = await listen(context, proxy);
    const proxyUrl = `${secureProxy ? "https" : "http"}://user:fixture@127.0.0.1:${proxyPort}`;
    for (const host of ["fixture.invalid", "127.0.0.1"]) {
      const result = await transport.send(requestInput(`https://${host}:${upstreamPort}`, { proxyUrl, headers }));
      assert.equal(result.body.toString(), "encrypted response");
      assert.equal(connectAuthorities.at(-1), `${host}:${upstreamPort}`);
      assert.equal(serverNames.at(-1), net.isIP(host) ? false : host);
    }
    await assert.rejects(transport.send(requestInput(`https://127.0.0.2:${upstreamPort}`, { proxyUrl, headers })), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    assert.equal(connectAuthorities.at(-1), `127.0.0.2:${upstreamPort}`);
  }
  assert.equal(connectAuthorities.length, 6);
  await setImmediate();
  assert.deepEqual(warnings, []);
});

test("header waits respect the overall timeout and release the request", async (context) => {
  const server = http.createServer(() => {});
  const port = await listen(context, server);
  await assert.rejects(createNodeUpstreamTransport().send(requestInput(`http://127.0.0.1:${port}`, { requestTimeoutMs: 40 })), { code: "REQUEST_TIMEOUT" });
});

test("an unresponsive CONNECT handshake respects its connection timeout", async (context) => {
  const proxy = net.createServer(() => {});
  const port = await listen(context, proxy);
  await assert.rejects(createNodeUpstreamTransport().send(requestInput("https://fixture.invalid", { proxyUrl: `http://127.0.0.1:${port}`, connectTimeoutMs: 40 })), { code: "CONNECT_TIMEOUT" });
});

test("abort interrupts an in-flight request and rejects before connecting when already canceled", async (context) => {
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => { requestStarted = resolve; });
  const server = http.createServer(() => requestStarted());
  const port = await listen(context, server);
  const controller = new AbortController();
  const pending = createNodeUpstreamTransport().send(requestInput(`http://127.0.0.1:${port}`, { signal: controller.signal }));
  const rejected = assert.rejects(pending, { code: "ABORT_ERR" });
  await started;
  controller.abort();
  await rejected;
  await assert.rejects(createNodeUpstreamTransport().send(requestInput(`http://127.0.0.1:${port}`, { signal: controller.signal })), { code: "ABORT_ERR" });
});

test("a partial upstream error retains received bytes but a partial success rejects", async (context) => {
  for (const status of [524, 200]) {
    const server = http.createServer((_request, response) => {
      response.writeHead(status, { "Content-Type": "text/plain", "Content-Length": "100" });
      response.write("partial upstream error", () => response.socket?.end());
    });
    const port = await listen(context, server);
    const pending = createNodeUpstreamTransport().send(requestInput(`http://127.0.0.1:${port}`));
    if (status === 524) {
      const result = await pending;
      assert.equal(result.status, 524);
      assert.equal(result.body.toString(), "partial upstream error");
    } else {
      await assert.rejects(pending, { code: "ECONNRESET" });
    }
  }
});
