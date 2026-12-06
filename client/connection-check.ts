import type { ConnectionTestResult } from "../shared/contracts.ts";

export interface ConnectionCheckState {
  running: boolean;
  result: ConnectionTestResult | null;
  error: string | null;
}

export function createConnectionCheck() {
  let state: ConnectionCheckState = { running: false, result: null, error: null };
  const listeners = new Set<() => void>();
  const update = (next: ConnectionCheckState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async run(check: () => Promise<ConnectionTestResult>) {
      if (state.running) return;
      update({ running: true, result: null, error: null });
      try {
        update({ running: false, result: await check(), error: null });
      } catch (error) {
        update({ running: false, result: null, error: error instanceof Error ? error.message : "连接测试失败，请重试。" });
      }
    },
  };
}

export type ConnectionCheck = ReturnType<typeof createConnectionCheck>;
