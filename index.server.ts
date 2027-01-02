import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createEngine, type EngineApi, type WaitingJob } from "./server/engine";
import { buildProviderCatalog } from "./shared/providers";
import { checkChain, parseChain } from "./shared/handoff";
import { cancelRpc, checkChainRpc, clearAccountRpc, handoffNowRpc, listRpc, providerCatalogRpc, resumeNowRpc, returnNowRpc, updatesSubscription } from "./shared/rpc";
import { parseUsage, type UsageInfo } from "./shared/usage";
import { relaySettings, type Settings } from "./shared/settings";

/** How often a due resume is attempted. An empty schedule costs one in-memory check. */
const TICK_MS = 30_000;

/** Logs never echo provider text; it can carry request, org or key context. */
const codeOf = (error: unknown): string => {
  const value = error as { code?: unknown; name?: unknown };
  if (typeof value?.code === "string") return value.code.slice(0, 60);
  if (typeof value?.name === "string") return value.name.slice(0, 60);
  return "error";
};

const view = (job: WaitingJob) => ({
  agentId: job.agentId,
  provider: job.provider,
  title: job.title,
  projectName: job.projectName,
  kind: job.kind,
  handoffAgentId: job.handoffAgentId,
  handoffTarget: job.handoffTarget ?? null,
  handoffReason: job.handoffReason ?? null,
  dueAt: job.dueAt,
  attempts: job.attempts,
  status: job.status,
  returnedAt: job.returnedAt,
  returnRetryAt: job.returnRetryAt ?? null,
  reviewedAt: job.reviewedAt ?? null,
  returnStoppedAt: job.returnStoppedAt ?? null,
  subagent: job.subagent,
  transient: job.transient,
  cause: job.cause,
  workspaceId: job.workspaceId ?? null,
});

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(relaySettings);

  const readSettings = async (): Promise<Settings | null> => {
    const current = await settings.read().catch(() => null);
    return current?.status === "ready" ? current.values : null;
  };

  const engine = createEngine(readSettings);
  // The daemon hands the API to hook and RPC contexts; the timer reuses the last one it saw.
  let api: EngineApi | null = null;
  const remember = (paseo: unknown): EngineApi => {
    api = paseo as EngineApi;
    return api;
  };
  const report = (error: unknown) =>
    console.error("[quota-relay] tick failed", (error as { code?: string })?.code ?? "error");

  const stops: Array<() => void> = [
    server.addHook("agent.turn.after", async (event, context) => {
      const paseo = remember(context.paseo);
      await engine.onTurnAfter(paseo, event);
    }),
  ];

  server.handle(listRpc, async (_input, context) => {
    remember(context.paseo);
    const { jobs, accounts, history } = await engine.list(context.paseo);
    const now = Date.now();
    return {
      jobs: jobs.map(view),
      accounts: Object.entries(accounts).map(([provider, state]) => ({
        provider,
        resetAt: state.resetAt,
        cooling: Date.parse(state.resetAt) > now,
        scope: state.scope ?? null,
      })),
      history: history.map((entry) => ({
        at: entry.at,
        agentId: entry.agentId,
        title: entry.title,
        provider: entry.provider,
        outcome: entry.outcome,
        detail: entry.detail,
      })),
    };
  });
  server.handle(cancelRpc, async ({ agentId, kind }, context) => {
    remember(context.paseo);
    return { ok: await engine.cancel(agentId, kind) };
  });
  server.handle(resumeNowRpc, async ({ agentId }, context) => {
    const paseo = remember(context.paseo);
    return engine.resumeNow(paseo, agentId);
  });
  server.handle(handoffNowRpc, async ({ agentId, target }, context) => {
    const paseo = remember(context.paseo);
    return engine.handoffNow(paseo, agentId, target);
  });
  server.handle(returnNowRpc, async ({ agentId }, context) => {
    const paseo = remember(context.paseo);
    return engine.returnNow(paseo, agentId);
  });
  server.handle(clearAccountRpc, async ({ provider }, context) => {
    remember(context.paseo);
    return { ok: await engine.clearAccount(provider) };
  });
  server.handle(checkChainRpc, async ({ chain }, context) => {
    remember(context.paseo);
    try {
      const result = await context.paseo.providers.listAvailable();
      return { ...checkChain(parseChain(chain), result.providers), checked: true };
    } catch {
      return { unknown: [], unavailable: [], checked: false };
    }
  });

  server.handle(providerCatalogRpc, async (_input, context) => {
    remember(context.paseo);
    let entries;
    try {
      const providers = context.paseo.providers;
      const snapshot =
        typeof providers.waitForReady === "function"
          ? await providers.waitForReady({ timeoutMs: 5_000 }).catch(() => providers.snapshot({}))
          : await providers.snapshot({});
      entries = snapshot.entries;
    } catch (error) {
      console.error("[quota-relay] could not read provider catalog", codeOf(error));
      return { providers: [], checked: false };
    }

    // Usage is only a filter here: a failed or slow read leaves every account selectable.
    let usage = new Map<string, UsageInfo>();
    try {
      const payload = await Promise.race([
        context.paseo.providers.listUsage({}),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
      ]);
      usage = parseUsage(payload);
    } catch (error) {
      console.error("[quota-relay] could not read usage; every account stays selectable", codeOf(error));
    }

    // Lazy provider discovery can report entries whose status is still "loading". Showing those
    // as unavailable would leave the picker with no selectable accounts, so leave them out; if
    // every provider is still loading the client falls back to manual entry.
    const readyEntries = (entries ?? []).filter((entry) => entry.status !== "loading");
    return { providers: buildProviderCatalog(readyEntries, usage, new Date()), checked: true };
  });

  server.handle(updatesSubscription, (_input, context) => {
    remember(context.paseo);
    if (context.signal.aborted) return;
    let rev = 0;
    const stop = engine.subscribe(() => {
      rev += 1;
      void context.push({ rev }).catch(() => undefined);
    });
    context.signal.addEventListener("abort", stop, { once: true });
  });

  const timer = setInterval(() => {
    const current = api;
    if (current) void engine.tick(current).catch(report);
  }, TICK_MS);

  return () => {
    clearInterval(timer);
    for (const stop of stops) stop();
  };
}
