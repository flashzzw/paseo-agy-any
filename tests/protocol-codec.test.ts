import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adaptUpstreamResponse,
  decodeUpstreamSignature,
  encodeTransportSignature,
  normalizeErrorEnvelope,
  rewriteIncomingRequest,
} from "../server/protocol-codec.ts";

test("thought signatures survive persisted history, including prefix collisions and Unicode routing suffixes", () => {
  const reservedPrefix = Buffer.from("\0paseo/anyrouter/sig:v1\0original").toString("base64");
  for (const signature of ["", "YWJjZA==", "signature:route-2", "签名/路由", "YWJjZA", reservedPrefix]) {
    const wrapped = encodeTransportSignature(signature);
    assert.equal(Buffer.from(wrapped, "base64").toString("base64"), wrapped);
    assert.equal(decodeUpstreamSignature(wrapped), signature);
  }
  assert.equal(encodeTransportSignature("YWJjZA=="), "YWJjZA==");
});

test("unknown and malformed signature envelopes remain opaque", () => {
  const invalidUtf8 = Buffer.concat([Buffer.from("\0paseo/anyrouter/sig:v1\0"), Buffer.from([0xff])]).toString("base64");
  for (const signature of ["not base64", "YQ=", invalidUtf8, "YWJjZA=="]) {
    assert.equal(decodeUpstreamSignature(signature), signature);
  }
});

test("streaming requests become unary and transport signatures are unwrapped without changing contents", () => {
  const signature = "opaque-signature:route";
  const result = rewriteIncomingRequest({
    method: "POST",
    url: "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=client-secret&KeY=other&trace=yes",
    rawBody: Buffer.from(JSON.stringify({
      contents: [{ role: "model", parts: [{ text: "hello", thoughtSignature: encodeTransportSignature(signature), thought_signature: encodeTransportSignature(signature) }] }],
      generationConfig: { temperature: 0.4, thinkingConfig: { thinkingBudget: 1024, includeThoughts: true } },
      labels: { cascade_id: "12345678-ABCD-1234-1234-1234567890AB" },
    })),
    resolveThinkingLevel: () => "xhigh",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.upstreamPath, "/v1beta/models/gemini-4-neon:generateContent?trace=yes");
  assert.equal(result.convertToSse, true);
  assert.equal(result.cascadeSessionId, "12345678-abcd-1234-1234-1234567890ab");
  const payload = JSON.parse(result.body!.toString());
  assert.deepEqual(payload.contents[0].parts[0], { text: "hello", thoughtSignature: signature, thought_signature: signature });
  assert.deepEqual(payload.generationConfig, { temperature: 0.4, thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" } });
});

test("countTokens unwraps nested history without introducing generation settings", () => {
  const signature = "signature:route";
  const result = rewriteIncomingRequest({
    method: "POST", url: "/v1beta/models/gemini-4-neon:countTokens",
    rawBody: Buffer.from(JSON.stringify({ generateContentRequest: { contents: [{ parts: [{ thoughtSignature: encodeTransportSignature(signature) }] }] } })),
    resolveThinkingLevel: () => { throw new Error("countTokens must not ask for a thinking level"); },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.convertToSse, false);
  const payload = JSON.parse(result.body!.toString());
  assert.equal(payload.generateContentRequest.contents[0].parts[0].thoughtSignature, signature);
  assert.equal(payload.generationConfig, undefined);
});

test("invalid generation JSON and unsupported routes fail before forwarding", () => {
  for (const rawBody of ["not-json", "[]", "null", '{"generationConfig":[]}', '{"generationConfig":{"thinkingConfig":3}}']) {
    const result = rewriteIncomingRequest({ method: "POST", url: "/v1/models/gemini-4-neon:generateContent", rawBody: Buffer.from(rawBody), resolveThinkingLevel: () => "high" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 400);
  }
  const result = rewriteIncomingRequest({ method: "GET", url: "/admin", rawBody: null, resolveThinkingLevel: () => "high" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 404);
});

test("successful candidates wrap both signature spellings and blocked responses stay valid", () => {
  const original = "raw:route";
  const adapted = adaptUpstreamResponse({ status: 200, contentType: "application/json", adaptJson: true, body: Buffer.from(JSON.stringify({ candidates: [{ content: { parts: [{ thoughtSignature: original, thought_signature: original }] } }] })) });
  assert.equal(adapted.reason, "success");
  const parts = JSON.parse(adapted.body.toString()).candidates[0].content.parts;
  assert.equal(decodeUpstreamSignature(parts[0].thoughtSignature), original);
  assert.notEqual(parts[0].thoughtSignature, original);
  assert.equal(decodeUpstreamSignature(parts[0].thought_signature), original);
  const blocked = adaptUpstreamResponse({ status: 200, contentType: "application/json", adaptJson: true, body: Buffer.from('{"promptFeedback":{"blockReason":"SAFETY"}}') });
  assert.equal(blocked.reason, "success");
});

test("upstream successful status with malformed or empty payload becomes an observable 502", () => {
  for (const body of ["not-json", "[]", "null", "{}", '{"candidates":[]}']) {
    const adapted = adaptUpstreamResponse({ status: 200, contentType: "application/json", adaptJson: true, body: Buffer.from(body) });
    assert.equal(adapted.status, 502);
    assert.equal(adapted.reason, "invalid_response");
  }
});

test("normalized error preserves HTTP status, upstream code and vendor details", () => {
  const normalized = normalizeErrorEnvelope({ status: 524, reason: "upstream_error", rawBody: Buffer.from(JSON.stringify({ vendor: "edge", error: { code: 504, message: "timed out", details: [{ retryDelay: "2s" }] } })) });
  assert.equal(normalized.httpStatus, 524);
  assert.deepEqual(normalized.payload, { vendor: "edge", error: { code: 524, upstreamCode: 504, status: "DEADLINE_EXCEEDED", message: "timed out", details: [{ retryDelay: "2s" }] } });
});

test("normalized errors bound long raw fallback messages and mark the truncation", () => {
  const raw = `<html>${"错误页面".repeat(2000)}</html>`;
  const normalized = normalizeErrorEnvelope({ status: 524, reason: "upstream_error", rawBody: Buffer.from(raw) });
  const message = normalized.payload.error.message as string;
  assert.ok(message.length <= 2048);
  assert.match(message, /^<html>错误页面/);
  assert.match(message, /\[truncated\]$/);
  assert.equal(message.includes("�"), false);
  assert.equal(normalized.httpStatus, 524);
});
