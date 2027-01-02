import { useSubscription } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { updatesSubscription } from "../shared/rpc";

/** Invalidates the shared relay list whenever the daemon reports a change. */
export function useRelayUpdates(queryKey: readonly unknown[]) {
  const queryClient = useQueryClient();
  useSubscription(updatesSubscription, {}, () => {
    void queryClient.invalidateQueries({ queryKey });
  });
}
