import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  diagnosticsSubscription,
  getDiagnosticsRpc,
  type DiagnosticsSnapshot,
} from "../shared/contracts.ts";

export function diagnosticsQueryKey(hostId: string) {
  return ["agy-any", hostId, "diagnostics"] as const;
}

export function useDiagnostics(hostId: string) {
  const diagnosticsRpc = useRpc(getDiagnosticsRpc);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => diagnosticsQueryKey(hostId), [hostId]);

  const query = useQuery({
    queryKey,
    queryFn: () => diagnosticsRpc({}),
    refetchInterval: 15_000,
  });

  const stream = useSubscription(diagnosticsSubscription, {}, (event) => {
    queryClient.setQueryData<DiagnosticsSnapshot>(queryKey, (current) =>
      current ? { ...current, ...event } : current,
    );
  });

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey }),
    [queryClient, queryKey],
  );

  return { query, stream, refresh };
}
