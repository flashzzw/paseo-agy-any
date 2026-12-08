import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";

interface ConnectionRevision {
  key: string;
  connect(): Promise<ProviderConnection>;
}

interface Runtime {
  key: string;
  connection: Promise<ProviderConnection>;
  unsubscribe?: () => void;
  closing?: Promise<void>;
  sends: number;
  failed?: boolean;
}

interface PendingRequest {
  runtime: Runtime;
  type: string;
  sessionId?: string;
  openingSession?: string;
  canceled?: boolean;
  sent?: boolean;
}

export async function connectAcpRevisions(resolveRevision: () => ConnectionRevision): Promise<ProviderConnection> {
  const runtimes = new Set<Runtime>();
  const sessions = new Map<string, Runtime>();
  const requests = new Map<string, PendingRequest>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const cleanupErrors: unknown[] = [];
  let current: Runtime | undefined;
  let requiredCapabilities: readonly string[] | undefined;
  let stopped = false;
  let closePromise: Promise<void> | undefined;

  const closeRuntime = (runtime: Runtime) => {
    runtime.closing ??= runtime.connection.then(async (connection) => {
      runtime.unsubscribe?.();
      await connection.close();
    }, () => undefined).catch((error: unknown) => { cleanupErrors.push(error); }).finally(() => { runtimes.delete(runtime); });
    return runtime.closing;
  };
  const retire = () => {
    for (const runtime of runtimes) {
      if (runtime !== current && runtime.sends === 0 && ![...sessions.values()].includes(runtime) && ![...requests.values()].some((pending) => pending.runtime === runtime)) {
        void closeRuntime(runtime);
      }
    }
  };
  const receive = (runtime: Runtime, event: ProviderEvent) => {
    if (stopped) return;
    if (event.type === "session.closed" || event.type === "session.runtime_failed") {
      if (sessions.get(event.sessionId) === runtime) sessions.delete(event.sessionId);
      for (const [requestId, pending] of requests) {
        if (pending.runtime === runtime && pending.sessionId === event.sessionId && (event.type === "session.runtime_failed" || pending.type !== "session.close")) requests.delete(requestId);
      }
    }
    if ((event.type === "catalog" || event.type === "sessions" || event.type === "request.completed" || event.type === "request.failed" || event.type === "session.ready" || event.type === "session.can_stop_runtime") && event.requestId) {
      const pending = requests.get(event.requestId);
      if (pending?.runtime === runtime) {
        // ACP removes its session before awaiting close. A failed close must still
        // retire our binding and notify the owner to revoke session credentials.
        if (event.type === "request.failed" && pending.type === "session.close" && pending.sessionId && sessions.get(pending.sessionId) === runtime) {
          receive(runtime, { type: "session.closed", sessionId: pending.sessionId, error: event.error });
        }
        if (event.type === "request.failed" && pending.openingSession) sessions.delete(pending.openingSession);
        requests.delete(event.requestId);
      }
    }
    for (const listener of listeners) listener(event);
    retire();
  };
  const select = () => {
    const revision = resolveRevision();
    if (current?.key === revision.key && !current.closing && !current.failed) return current;
    const reusable = [...runtimes].find((runtime) => runtime.key === revision.key && !runtime.closing && !runtime.failed);
    if (reusable) {
      current = reusable;
    } else {
      const runtime: Runtime = { key: revision.key, connection: Promise.resolve().then(revision.connect), sends: 0 };
      runtime.connection = runtime.connection.then(async (connection) => {
        if (requiredCapabilities?.some((capability) => !connection.capabilities.includes(capability))) {
          await connection.close();
          throw new Error("The updated AGY runtime no longer supports this connection's capabilities. Reconnect the provider.");
        }
        runtime.unsubscribe = connection.onEvent((event) => receive(runtime, event));
        return connection;
      }).catch((error: unknown) => {
        runtime.failed = true;
        runtimes.delete(runtime);
        throw error;
      });
      runtimes.add(runtime);
      current = runtime;
    }
    retire();
    return current;
  };
  const initial = await select().connection;
  requiredCapabilities = initial.capabilities;

  return {
    version: initial.version,
    capabilities: initial.capabilities,
    async send(input) {
      if (stopped) throw new Error("agy·any ACP connections have closed");
      let runtime: Runtime | undefined;
      let pending: PendingRequest | undefined;
      if (input.type === "request.cancel") {
        pending = requests.get(input.requestId);
        if (!pending || (pending.type !== "catalog" && pending.type !== "sessions")) return;
        pending.canceled = true;
        runtime = pending.runtime;
      } else if (input.type === "session.open") {
        if (sessions.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
        runtime = select();
        sessions.set(input.sessionId, runtime);
      } else if ("sessionId" in input) {
        runtime = sessions.get(input.sessionId);
        if (!runtime) throw new Error(`Unknown session: ${input.sessionId}`);
      } else {
        runtime = select();
      }
      const selected = runtime;
      if ("requestId" in input && input.type !== "request.cancel") {
        pending = {
          runtime: selected, type: input.type,
          sessionId: "sessionId" in input ? input.sessionId : undefined,
          openingSession: input.type === "session.open" ? input.sessionId : undefined,
        };
        requests.set(input.requestId, pending);
      }
      selected.sends += 1;
      try {
        const connection = await selected.connection;
        if (stopped) throw new Error("agy·any ACP connections have closed");
        if ((input.type === "request.cancel" && !pending?.sent) || (input.type !== "request.cancel" && pending?.canceled)) return;
        if (pending && input.type !== "request.cancel") pending.sent = true;
        await connection.send(input);
      } catch (error) {
        if (input.type === "session.open" && sessions.get(input.sessionId) === selected) sessions.delete(input.sessionId);
        if ("requestId" in input && requests.get(input.requestId) === pending) requests.delete(input.requestId);
        throw error;
      } finally {
        if (input.type === "request.cancel" && requests.get(input.requestId) === pending) requests.delete(input.requestId);
        selected.sends -= 1;
        retire();
      }
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      closePromise ??= (async () => {
        stopped = true;
        listeners.clear();
        sessions.clear();
        requests.clear();
        await Promise.all([...runtimes].map(closeRuntime));
        if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Unable to close ACP connections");
      })();
      return closePromise;
    },
  };
}
