import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { connectAcpRevisions } from "../server/acp-connections.ts";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function adapter(context: TestContext, capabilities = ["prompt.message", "session.configure", "request.cancel"]) {
  const inputs: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const closed = deferred<void>();
  const close = context.mock.fn(async () => {
    listeners.clear();
    closed.resolve(undefined);
  });
  const connection: ProviderConnection = {
    version: 1,
    capabilities,
    async send(input) { inputs.push(input); },
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close,
  };
  return {
    connection, inputs, close, closed: closed.promise,
    get listenerCount() { return listeners.size; },
    emit(event: ProviderEvent) { for (const listener of listeners) listener(event); },
  };
}

async function fixture(context: TestContext, initial = adapter(context)) {
  let revision = { key: "A", connect: async () => initial.connection };
  const connection = await connectAcpRevisions(() => revision);
  context.after(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => { events.push(event); });
  return {
    connection, initial, events,
    useRevision(key: string, connect: () => Promise<ProviderConnection>) { revision = { key, connect }; },
  };
}

function openInput(sessionId: string): Extract<ProviderInput, { type: "session.open" }> {
  return {
    type: "session.open", requestId: `open-${sessionId}`, sessionId, history: "skip",
    config: { cwd: "/fixture/workspace", env: {}, mcpServers: {}, settings: {}, persist: false },
  };
}

function markOpened(target: ReturnType<typeof adapter>, sessionId: string) {
  target.emit({
    type: "session.opened", requestId: `open-${sessionId}`, sessionId,
    restoration: "core", cwd: "/fixture/workspace", capabilities: target.connection.capabilities,
  });
}

function markReady(target: ReturnType<typeof adapter>, sessionId: string) {
  markOpened(target, sessionId);
  target.emit({ type: "session.ready", requestId: `open-${sessionId}`, sessionId });
}

async function flushMicrotasks() {
  for (let step = 0; step < 8; step += 1) await Promise.resolve();
}

test("one outer connection routes refreshed catalog and new sessions to B while old session operations stay on A", { timeout: 3000 }, async (context) => {
  const { connection, initial, events, useRevision } = await fixture(context);
  await connection.send(openInput("old"));
  markReady(initial, "old");
  const updated = adapter(context);
  useRevision("B", async () => updated.connection);
  await connection.send({ type: "catalog", requestId: "catalog-B" });
  updated.emit({ type: "catalog", requestId: "catalog-B", catalog: { models: [], modes: [] } });
  await connection.send(openInput("new"));
  markReady(updated, "new");
  const configure: ProviderInput = { type: "session.configure", requestId: "configure-old", sessionId: "old", changes: { model: "old-model" } };
  const close: ProviderInput = { type: "session.close", requestId: "close-old", sessionId: "old" };
  await connection.send(configure);
  initial.emit({ type: "request.completed", requestId: "configure-old" });
  await connection.send(close);
  assert.deepEqual(initial.inputs, [openInput("old"), configure, close]);
  assert.deepEqual(updated.inputs, [{ type: "catalog", requestId: "catalog-B" }, openInput("new")]);
  assert.equal(initial.close.mock.callCount(), 0);
  assert.ok(events.some((event) => event.type === "catalog" && event.requestId === "catalog-B"));
  assert.ok(events.some((event) => event.type === "session.ready" && event.sessionId === "new"));
});

test("an open that emits opened then fails releases its session binding and old adapter", { timeout: 3000 }, async (context) => {
  const { connection, initial, useRevision } = await fixture(context);
  await connection.send(openInput("retryable"));
  markOpened(initial, "retryable");
  initial.emit({ type: "request.failed", requestId: "open-retryable", error: { message: "fixture open failed" } });
  const updated = adapter(context);
  useRevision("B", async () => updated.connection);
  await connection.send(openInput("retryable"));
  markReady(updated, "retryable");
  await initial.closed;
  assert.deepEqual(updated.inputs, [openInput("retryable")]);
  assert.equal(initial.close.mock.callCount(), 1);
  assert.equal(initial.listenerCount, 0);
});

test("a configure failure after ready keeps the existing session on its original adapter", { timeout: 3000 }, async (context) => {
  const { connection, initial, useRevision } = await fixture(context);
  await connection.send(openInput("ready"));
  markReady(initial, "ready");
  const updated = adapter(context);
  useRevision("B", async () => updated.connection);
  await connection.send({ type: "catalog", requestId: "catalog-B" });
  updated.emit({ type: "request.completed", requestId: "catalog-B" });
  await connection.send({ type: "session.configure", requestId: "configure-ready", sessionId: "ready", changes: { mode: "plan" } });
  initial.emit({ type: "request.failed", requestId: "configure-ready", error: { message: "fixture configure failed" } });
  await flushMicrotasks();
  assert.equal(initial.close.mock.callCount(), 0);
  const close: ProviderInput = { type: "session.close", requestId: "close-ready", sessionId: "ready" };
  await connection.send(close);
  assert.deepEqual(initial.inputs.at(-1), close);
  assert.equal(updated.inputs.some((input) => "sessionId" in input), false);
});

test("canceling a catalog can retire its adapter without waiting for a terminal event", { timeout: 3000 }, async (context) => {
  const { connection, initial, useRevision } = await fixture(context);
  await connection.send({ type: "catalog", requestId: "catalog-A" });
  const updated = adapter(context);
  useRevision("B", async () => updated.connection);
  await connection.send({ type: "catalog", requestId: "catalog-B" });
  assert.equal(initial.close.mock.callCount(), 0);
  await connection.send({ type: "request.cancel", requestId: "catalog-A" });
  await initial.closed;
  assert.deepEqual(initial.inputs, [{ type: "catalog", requestId: "catalog-A" }, { type: "request.cancel", requestId: "catalog-A" }]);
  assert.equal(initial.listenerCount, 0);
  assert.equal(updated.close.mock.callCount(), 0);
});

test("canceling catalog before its adapter connects suppresses both catalog and redundant cancel sends", { timeout: 3000 }, async (context) => {
  const updated = adapter(context);
  const connecting = deferred<ProviderConnection>();
  const started = deferred<void>();
  context.after(() => connecting.resolve(updated.connection));
  const { connection, useRevision } = await fixture(context);
  useRevision("B", () => { started.resolve(undefined); return connecting.promise; });
  const catalog = connection.send({ type: "catalog", requestId: "catalog-B" });
  await started.promise;
  const cancel = connection.send({ type: "request.cancel", requestId: "catalog-B" });
  connecting.resolve(updated.connection);
  await Promise.all([catalog, cancel]);
  assert.deepEqual(updated.inputs, []);
  const newest = adapter(context);
  useRevision("C", async () => newest.connection);
  await connection.send({ type: "catalog", requestId: "catalog-C" });
  await updated.closed;
  assert.equal(updated.close.mock.callCount(), 1);
  assert.equal(updated.listenerCount, 0);
});

test("closing the last old session forwards completed after closed before retiring its adapter", { timeout: 3000 }, async (context) => {
  const { connection, initial, events, useRevision } = await fixture(context);
  await connection.send(openInput("last"));
  markReady(initial, "last");
  const updated = adapter(context);
  useRevision("B", async () => updated.connection);
  await connection.send({ type: "catalog", requestId: "catalog-B" });
  updated.emit({ type: "request.completed", requestId: "catalog-B" });
  await connection.send({ type: "session.close", requestId: "close-last", sessionId: "last" });
  initial.emit({ type: "session.closed", sessionId: "last" });
  await flushMicrotasks();
  assert.equal(initial.close.mock.callCount(), 0);
  assert.equal(initial.listenerCount, 1);
  initial.emit({ type: "request.completed", requestId: "close-last" });
  await initial.closed;
  assert.deepEqual(events.slice(-2), [{ type: "session.closed", sessionId: "last" }, { type: "request.completed", requestId: "close-last" }]);
  assert.equal(initial.close.mock.callCount(), 1);
  assert.equal(initial.listenerCount, 0);
});

test("a failed close releases the old adapter and allows the same session on the new revision", { timeout: 3000 }, async (context) => {
  const { connection, initial, events, useRevision } = await fixture(context);
  await connection.send(openInput("retry-close"));
  markReady(initial, "retry-close");
  const updated = adapter(context);
  useRevision("B", async () => updated.connection);
  await connection.send({ type: "catalog", requestId: "catalog-B" });
  updated.emit({ type: "request.completed", requestId: "catalog-B" });
  await connection.send({ type: "session.close", requestId: "failed-close", sessionId: "retry-close" });
  initial.emit({ type: "request.failed", requestId: "failed-close", error: { message: "fixture close failed" } });
  assert.deepEqual(events.slice(-2), [
    { type: "session.closed", sessionId: "retry-close", error: { message: "fixture close failed" } },
    { type: "request.failed", requestId: "failed-close", error: { message: "fixture close failed" } },
  ]);
  await connection.send(openInput("retry-close"));
  markReady(updated, "retry-close");
  await initial.closed;
  assert.equal(initial.close.mock.callCount(), 1);
  assert.deepEqual(updated.inputs.at(-1), openInput("retry-close"));
});

test("a failed updated adapter can reconnect while the previous session remains usable", { timeout: 3000 }, async (context) => {
  const { connection, initial, useRevision } = await fixture(context);
  await connection.send(openInput("old"));
  markReady(initial, "old");
  const updated = adapter(context);
  let attempts = 0;
  useRevision("B", async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("fixture connect failed");
    return updated.connection;
  });
  await assert.rejects(connection.send({ type: "catalog", requestId: "catalog-failed" }), /fixture connect failed/);
  const configure: ProviderInput = { type: "session.configure", requestId: "configure-old", sessionId: "old", changes: { mode: "plan" } };
  await connection.send(configure);
  initial.emit({ type: "request.completed", requestId: "configure-old" });
  await connection.send({ type: "catalog", requestId: "catalog-retry" });
  assert.equal(attempts, 2);
  assert.deepEqual(initial.inputs.at(-1), configure);
  assert.equal(initial.close.mock.callCount(), 0);
  assert.deepEqual(updated.inputs, [{ type: "catalog", requestId: "catalog-retry" }]);
});

test("outer close waits for pending connect and releases both adapters without sending queued work", { timeout: 3000 }, async (context) => {
  const updated = adapter(context);
  const connecting = deferred<ProviderConnection>();
  const started = deferred<void>();
  context.after(() => connecting.resolve(updated.connection));
  const { connection, initial, events, useRevision } = await fixture(context);
  await connection.send(openInput("old"));
  markReady(initial, "old");
  useRevision("B", () => { started.resolve(undefined); return connecting.promise; });
  const pending = connection.send({ type: "catalog", requestId: "catalog-B" });
  const rejected = assert.rejects(pending, /closed/);
  await started.promise;
  const closing = connection.close();
  const countBeforeClose = events.length;
  initial.emit({ type: "session.closed", sessionId: "old" });
  connecting.resolve(updated.connection);
  await Promise.all([closing, rejected]);
  await connection.close();
  assert.deepEqual(updated.inputs, []);
  assert.equal(events.length, countBeforeClose);
  assert.equal(initial.close.mock.callCount(), 1);
  assert.equal(updated.close.mock.callCount(), 1);
  assert.equal(initial.listenerCount, 0);
  assert.equal(updated.listenerCount, 0);
  await assert.rejects(connection.send({ type: "catalog", requestId: "after-close" }), /closed/);
});

test("an updated adapter that loses a negotiated capability fails explicitly without breaking old sessions", { timeout: 3000 }, async (context) => {
  const { connection, initial, useRevision } = await fixture(context);
  await connection.send(openInput("old"));
  markReady(initial, "old");
  const incompatible = adapter(context, ["prompt.message"]);
  useRevision("B", async () => incompatible.connection);
  await assert.rejects(connection.send({ type: "catalog", requestId: "catalog-B" }), /no longer supports.*capabilities.*Reconnect/i);
  assert.deepEqual(incompatible.inputs, []);
  assert.equal(incompatible.close.mock.callCount(), 1);
  assert.equal(incompatible.listenerCount, 0);
  assert.deepEqual(connection.capabilities, initial.connection.capabilities);
  const configure: ProviderInput = { type: "session.configure", requestId: "configure-old", sessionId: "old", changes: { mode: "plan" } };
  await connection.send(configure);
  assert.deepEqual(initial.inputs.at(-1), configure);
  assert.equal(initial.close.mock.callCount(), 0);
});
