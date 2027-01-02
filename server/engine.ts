import { clearAccount as dropAccount, coolingUntil, isCooling, pruneAccounts, recordAccount, type Accounts } from "../shared/accounts";
import { briefRequests, candidateTargets, formatTarget, HANDOFF_LEAD, handoffPrompt, MAX_REQUESTS, parseChain, RETURN_LEAD, returnPrompt, targetSelector, type FallbackTarget } from "../shared/handoff";
import { appendHistory, readHistory } from "./history";
import { recentHistory, type HistoryEntry } from "../shared/history";
import { isConnectionFailure } from "../shared/connection";
import { coversWholeAccount, isLimitNotice, isStructuredLimit, isSubscriptionLimit, isSyntheticProviderLimit, limitScope, parseResetAt } from "../shared/limit";
import { rankTargets, reportFor, targetHeadroom } from "../shared/headroom";
import { separateQuota, sharesQuota } from "../shared/early";
import { parseUsage, reconcileAccountsWithUsage, type UsageInfo } from "../shared/usage";
import { DEFAULT_PROMPT, RECONNECT_PROMPT, relaySettings, type Settings } from "../shared/settings";
import { pruneJobs, readJobs, writeJobs, type Job } from "./jobs";
import { readAccounts, writeAccounts } from "./accounts-store";

/** Only the parts of the SDK this plugin uses. */
export interface EngineApi {
  agents: {
    /** Every agent Paseo knows, used to read the names and projects it shows. Older hosts may not provide it. */
    list?(options?: { timeout?: number }): Promise<{
      entries?: Array<{
        agent?: { id?: unknown; title?: unknown; workspaceId?: unknown } | null;
        project?: { projectName?: unknown; workspaceName?: unknown } | null;
      } | null>;
    } | null>;
    ref(agentId: string): {
      refresh(): Promise<AgentRefresh | null>;
      send(text: string): Promise<void>;
      /** Persists plugin metadata on an existing agent; older hosts may not provide it. */
      setMetadata?(patch: Record<string, unknown>): Promise<void>;
      /** Soft-deletes an agent and closes its runtime. */
      archive?(): Promise<unknown>;
      timeline: {
        refetch(options: { direction: "tail"; limit: number; wholeTurns?: boolean }): Promise<{ entries?: unknown[] } | null>;
      };
    };
  };
  providers?: {
    listUsage?(options?: { requestId?: string }): Promise<unknown>;
    snapshot?(options?: { requestId?: string }): Promise<{
      entries?: ProviderEntry[] | null;
    } | null>;
    listModels?(provider: string, options?: { requestId?: string }): Promise<{ models?: unknown } | null>;
    listModes?(provider: string, options?: { requestId?: string }): Promise<{ modes?: unknown } | null>;
  };
  workspaces?: {
    ref(workspaceId: string): {
      agents: {
        create(options: {
          idempotencyKey?: string;
          config: { provider: string; thinkingOptionId?: string; modeId?: string };
          prompt: string;
          title?: string;
          metadata?: Record<string, unknown>;
        }): Promise<{ id?: unknown } | null>;
      };
    };
  };
}

export interface AgentSnapshot {
  status?: string | null;
  archivedAt?: string | null;
  lastUserMessageAt?: string | null;
  title?: string | null;
  provider?: string | null;
  workspaceId?: string | null;
  cwd?: string | null;
  metadata?: Record<string, unknown> | null;
  labels?: Record<string, string> | null;
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
  background?: boolean | null;
  parentAgentId?: string | null;
}

type ProviderEntry = {
  provider?: unknown;
  models?: unknown;
  modes?: unknown;
  defaultModeId?: unknown;
  status?: unknown;
  enabled?: unknown;
} | null;

interface SnapshotModelLike {
  id?: unknown;
  isDefault?: unknown;
  isSelectable?: unknown;
  thinkingOptions?: unknown;
}

/** The part of the SDK the waiting list needs to read the names and projects Paseo shows. */
export interface AgentNamesApi {
  agents: Pick<EngineApi["agents"], "list">;
}

/** The part of the SDK `list()` uses for names, projects, and reconciling live usage. */
export type ListApi = AgentNamesApi & Pick<EngineApi, "providers">;

/** What a refresh reports: the agent, and the workspace placement Paseo names it by. */
export interface AgentRefresh {
  agent: AgentSnapshot;
  project?: { workspaceName?: unknown } | null;
}

/** The live Paseo values the waiting list uses, keyed by agent id. */
export interface LiveAgent {
  displayName: string | null;
  projectName: string | null;
  workspaceId: string | null;
}

/** A stored job plus the live session title and project Paseo shows for it. */
export interface WaitingJob extends Job {
  /** The inherited `title` is the session's own agent title, falling back to its workspace name. */
  projectName: string | null;
}

export type { Settings };

/** Continues sent for one stop before the plugin gives up. */
export const MAX_ATTEMPTS = 3;
/** Where to wait when a subscription limit states no reset instant. */
const FALLBACK_DELAY_MS = 15 * 60_000;
/** Resumes one account may send per tick, so agents sharing one reset do not wake together. */
const PER_ACCOUNT_PER_TICK = 2;
/** Edited files listed in a handoff brief, so the replacement knows where to look first. */
const MAX_BRIEF_FILES = 20;
/** Paseo's explicit agent title limit. */
const MAX_AGENT_TITLE_CHARS = 200;

/** Lineage keys stored on the agents a handoff creates. */
export const ORIGIN_KEY = "quota-relay.origin";
export const HOP_KEY = "quota-relay.hop";
/** The account the task left when this agent took over. */
export const FROM_KEY = "quota-relay.from";
/** The redacted requests a brief carried, so a further hop can pass them on. Stored by Paseo locally. */
export const REQUESTS_KEY = "quota-relay.requests";
/**
 * Written on the stopped agent once its task moved. The handoff record lives in the jobs file for
 * up to two weeks idle; this marker keeps a later stray turn from reopening the task after that, or
 * after the user dismisses the record.
 */
export const HANDED_OFF_KEY = "quota-relay.handedOffTo";

/** Timeline entries scanned for the user's recent requests when a handoff is written. */
const REQUEST_SCAN_ENTRIES = 200;
/** How far back to look when those hold too few requests: one long turn can fill hundreds of entries. */
const REQUEST_DEEP_SCAN_ENTRIES = 1_000;
/** A reset this close is waited for. A new agent would still be reading in when the account is back. */
const RESET_SOON_MS = 15 * 60_000;
/** Turns read back when deciding whether a newer message came from the user. */
const REPLY_SCAN_TURNS = 20;
/** Automatic review attempts per handoff before automatic returns stop. */
const MAX_RETURN_ATTEMPTS = 3;
/** A review with no turn event this long after it was sent is treated as failed. */
const REVIEW_STALL_MS = 6 * 3_600_000;
const RETURN_SOURCE_GONE = "The original agent is gone";
const RETURN_SOURCE_USED = "The original session was used since the handoff";
const RETURN_REPLACEMENT_GONE = "The replacement is gone";
/** How long a handoff waits on Paseo for a provider's models while it holds the agent's claim. */
const MODEL_LOOKUP_MS = 5_000;
/** How long creating a replacement agent may hold the handoff before it is abandoned. */
const CREATE_TIMEOUT_MS = 10_000;
/** How long a pending claim with no replacement id may sit before a restart reaps it. */
const CLAIM_TTL_MS = 2 * 60_000;
/**
 * How long a handoff waits for usage reports. Paseo answers only once its slowest source has, so the
 * usual five seconds could leave every account unknown. The whole turn hook gets 30 seconds, which
 * also has to cover creating the replacement.
 */
const HANDOFF_USAGE_MS = 15_000;
/** How long a cached provider id list is reused for vendor-prefix usage matching. */
const HOST_PROVIDERS_TTL_MS = 5 * 60_000;
/** The session's name only labels the task, so a slow answer must not hold up the stop. */
const TITLE_LOOKUP_MS = 2_000;
const RETURN_SOURCE_UNKNOWN = "Could not verify whether the original session was used";
/** How long a due resume may wait on an unreadable timeline before it is dropped. */
const UNREADABLE_GIVE_UP_MS = 60 * 60_000;

export interface TurnEvent {
  agent: {
    id: string;
    provider: string;
    title: string | null;
    workspaceId?: string | null;
    cwd?: string;
    metadata?: Record<string, unknown> | null;
    /** A hidden helper agent. Nobody watches it, so the plugin leaves it alone. */
    background?: boolean;
    /** Set on a sub-agent. Its parent owns the task, so it is never replaced by a handoff. */
    parentAgentId?: string | null;
    /** Filled in by the engine; Paseo's turn event does not carry it. */
    model?: string | null;
  };
  turnId: string | null;
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error: { message: string; code?: string } }
    | { kind: "canceled"; reason: string };
}

/** After a send, a further limit this soon counts as the same stop and consumes an attempt. */
const SAME_STOP_MS = 30 * 60_000;
/** How Paseo prefixes the timeline echo of a failed turn. */
const SYSTEM_ERROR_PREFIX = "[System Error]";
/** Waiting after a failed send, by attempt number. */
const SEND_BACKOFF_MS = [5, 15, 45].map((minutes) => minutes * 60_000);
/** How long a transient rate limit (a bare 429 with no reset) waits before the same agent continues. */
const TRANSIENT_WAIT_MS = 2 * 60_000;
/**
 * How long a connection failure waits before each continue. The agent's own client already retried
 * for a while before it reported the failure, so these cover longer outages. One continue per entry.
 */
const RECONNECT_WAIT_MS = [1, 3, 10, 30].map((minutes) => minutes * 60_000);
/** Agents on one account due at the same reset are spread out by up to this much. */
const MAX_JITTER_MS = 60_000;
/** How often a deferred replacement archive is retried while the replacement is busy. */
const RECLAIM_RETRY_MS = 60_000;

const resetsSoon = (reset: Date | null, now: Date): boolean =>
  reset !== null && reset.getTime() - now.getTime() <= RESET_SOON_MS;

/** The model an agent runs, or null when it uses the provider's default or the host does not say. */
const modelOf = (agent: AgentSnapshot | null | undefined): string | null =>
  agent?.model ?? agent?.runtimeInfo?.model ?? null;

/**
 * A continue that may be moved up when quota comes back before the stated reset. Only the first try
 * may: if the early signal was wrong, the stop it causes waits for the reset the provider states.
 */
const canComeEarly = (job: Job, now: Date): boolean =>
  job.kind === "resume" &&
  job.status === "pending" &&
  !job.cause &&
  !job.early &&
  job.attempts === 0 &&
  job.stoppedAt !== undefined &&
  Date.parse(job.dueAt) > now.getTime() + MAX_JITTER_MS;

const limitHit = (now: Date, model: string | null | undefined): Pick<Job, "stoppedAt" | "model"> => ({
  stoppedAt: now.toISOString(),
  ...(model ? { model } : {}),
});

const jitter = (): number => Math.floor(Math.random() * MAX_JITTER_MS);

/** Logs never echo provider text: it can carry request, org or key context. */
const codeOf = (error: unknown): string => {
  const value = error as { code?: unknown; name?: unknown };
  if (typeof value?.code === "string") return value.code.slice(0, 60);
  if (typeof value?.name === "string") return value.name.slice(0, 60);
  return "error";
};

/**
 * Sessions are named by their own agent title so multiple sessions in one workspace stay
 * distinct. Fall back to the workspace name only when the agent itself has no title.
 */
function sessionDisplayName(...candidates: unknown[]): string | null {
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

interface TurnContext {
  user: string[];
  assistant: string[];
  errors: string[];
  toolCalls: number;
  reasoning: number;
  /** The assistant message the turn ended on; null when anything else came after it. */
  ending: string | null;
  /** When the turn's first item appeared, when the host reports times. */
  startedAt: number | null;
}

interface TimelineItem {
  type?: unknown;
  text?: unknown;
  message?: unknown;
  turnId?: unknown;
  timestamp?: unknown;
}

/**
 * A timeline entry is `{ provider, turnId, item: { type, text | message } }`. The item's fields are
 * lifted next to the entry's `turnId`; a flat item is accepted too.
 */
export function timelineItem(entry: unknown): TimelineItem | null {
  if (!entry || typeof entry !== "object") return null;
  const outer = entry as { item?: unknown; turnId?: unknown; timestamp?: unknown };
  if (outer.item && typeof outer.item === "object") {
    return { ...(outer.item as TimelineItem), turnId: outer.turnId, timestamp: outer.timestamp };
  }
  return outer as TimelineItem;
}

/** The file an edit or write tool call changed, from a timeline item. */
function editedPath(item: TimelineItem | null): string | null {
  if (item?.type !== "tool_call") return null;
  const detail = (item as { detail?: { type?: unknown; filePath?: unknown } }).detail;
  if (detail?.type !== "edit" && detail?.type !== "write") return null;
  return typeof detail.filePath === "string" && detail.filePath.length > 0 ? detail.filePath : null;
}

/** Rejects when `work` takes longer than `ms`, so a hung daemon call cannot hold a claim forever. */
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out`), { code: "TIMEOUT" })), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const backoff = (attempts: number): number => SEND_BACKOFF_MS[Math.min(Math.max(attempts, 1), SEND_BACKOFF_MS.length) - 1];
/** The wait after `sent` continues for one connection failure. */
const reconnectWait = (sent: number): number => RECONNECT_WAIT_MS[Math.min(sent, RECONNECT_WAIT_MS.length - 1)];

const maxAttempts = (cause: Job["cause"]): number => (cause === "connection" ? RECONNECT_WAIT_MS.length : MAX_ATTEMPTS);
const promptFor = (job: Job): string => (job.cause === "connection" ? RECONNECT_PROMPT : DEFAULT_PROMPT);

type HandoffResult =
  | { kind: "ok"; id: string; target: FallbackTarget }
  | { kind: "ambiguous"; target: FallbackTarget }
  | { kind: "failed" };

interface EngineState {
  jobs: Job[] | null;
  accounts: Accounts | null;
  history: HistoryEntry[] | null;
}

export function createEngine(
  readSettings: () => Promise<Settings | null>,
  store?: { jobs?: string; accounts?: string; history?: string },
) {
  const state: EngineState = { jobs: null, accounts: null, history: null };
  let queue: Promise<unknown> = Promise.resolve();
  let ticking = false;
  let dirty = false;
  let accountsDirty = false;
  let usageCache: { at: number; usage: Map<string, UsageInfo> } | null = null;
  let hostProvidersCache: { at: number; providers: Set<string> } | null = null;
  let loadedJobs: Promise<Job[]> | null = null;
  let loadedAccounts: Promise<Accounts> | null = null;
  let loadedHistory: Promise<HistoryEntry[]> | null = null;
  /**
   * Source agents whose handoff is being created right now. `agent.turn.after` events may
   * overlap, and the job row is written only after the replacement exists; this claim is what
   * makes the first event the only one that starts an agent.
   */
  const moving = new Set<string>();
  /** Agents with a continue prompt being sent right now, so tick and Resume now cannot double-send. */
  const sending = new Set<string>();
  /** Sources whose review prompt or archive is in flight, so overlapping events do it once. */
  const returningAgents = new Set<string>();
  const reclaiming = new Set<string>();
  /** Handoff records already backfilled with the durable source marker in this process. */
  const marked = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors must not break engine state transitions.
      }
    }
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const saveAccounts = async (next: Accounts): Promise<void> => {
    state.accounts = next;
    await persistAccounts();
    notify();
  };
  async function persistAccounts(): Promise<void> {
    if (!state.accounts) return;
    try {
      await writeAccounts(state.accounts, store?.accounts);
      accountsDirty = false;
    } catch (error) {
      accountsDirty = true;
      console.error("[quota-relay] could not save accounts", codeOf(error));
    }
  }

  /** Usage sources are read through Paseo, cached briefly, and never allowed to block a handoff. */
  async function usageSnapshot(
    api: Pick<EngineApi, "providers">,
    options: { maxAgeMs?: number; timeoutMs?: number } = {},
  ): Promise<Map<string, UsageInfo> | null> {
    const maxAgeMs = options.maxAgeMs ?? 60_000;
    const timeoutMs = options.timeoutMs ?? 5_000;
    if (maxAgeMs > 0 && usageCache && Date.now() - usageCache.at < maxAgeMs) return usageCache.usage;
    if (!api.providers?.listUsage) return null;
    try {
      const usage = await withTimeout(
        api.providers.listUsage({}).then(parseUsage),
        timeoutMs,
        "listUsage",
      );
      if (usage) usageCache = { at: Date.now(), usage };
      return usage;
    } catch (error) {
      console.error("[quota-relay] could not read usage; keeping chain order", codeOf(error));
      return null;
    }
  }

  /**
   * Provider ids on this host, fetched only when a provider has no exact usage report key and may
   * need vendor-prefix matching (such as `deepseek-harness-native` → `deepseek`).
   */
  async function hostProvidersFor(
    api: Pick<EngineApi, "providers"> | undefined,
    usage: Map<string, UsageInfo>,
    providers: readonly string[],
  ): Promise<Set<string> | null> {
    if (providers.every((provider) => usage.has(provider))) return null;
    if (hostProvidersCache && Date.now() - hostProvidersCache.at < HOST_PROVIDERS_TTL_MS) {
      return hostProvidersCache.providers;
    }
    if (!api || typeof api.providers?.snapshot !== "function") return null;
    const entries = await providerEntries(api);
    if (!entries) return null;
    const ids = new Set(entries.flatMap((entry) => (typeof entry?.provider === "string" ? [entry.provider] : [])));
    hostProvidersCache = { at: Date.now(), providers: ids };
    return ids;
  }

  /** Moves up waiting handoff returns for freed providers. Caller must already hold `serialize`. */
  async function unlockReturnsLocked(providers: Iterable<string>, now: Date): Promise<boolean> {
    const freed = new Set(providers);
    if (freed.size === 0) return false;
    let moved = false;
    for (const job of await jobs()) {
      if (
        job.kind !== "handoff" ||
        job.status !== "sent" ||
        !freed.has(job.provider) ||
        job.returnStoppedAt ||
        !job.returnRetryAt
      ) {
        continue;
      }
      if (Date.parse(job.returnRetryAt) <= now.getTime()) continue;
      job.returnRetryAt = now.toISOString();
      moved = true;
    }
    if (moved) await saveJobs();
    return moved;
  }

  async function applyAccountReconcile(
    usage: Map<string, UsageInfo> | null,
    now: Date,
    hostProviders: ReadonlySet<string> | null = null,
  ): Promise<Accounts> {
    return serialize(async () => {
      const current = await accounts();
      const next = usage
        ? reconcileAccountsWithUsage(current, usage, now, hostProviders)
        : pruneAccounts(current, now);
      if (next !== current) {
        const cleared = Object.entries(current)
          .filter(([provider, entry]) => !(provider in next) && Date.parse(entry.resetAt) > now.getTime())
          .map(([provider]) => provider);
        await saveAccounts(next);
        if (cleared.length > 0) await unlockReturnsLocked(cleared, now);
      }
      return state.accounts ?? next;
    });
  }

  async function reconcileCoolingAccounts(
    api?: Pick<EngineApi, "providers">,
    now: Date = new Date(),
    options?: { maxAgeMs?: number; timeoutMs?: number },
  ): Promise<Accounts> {
    const before = await accounts();
    if (Object.keys(before).length === 0) return before;
    const futureProviders = Object.keys(pruneAccounts(before, now));
    const usage = futureProviders.length > 0 && api ? await usageSnapshot(api, options) : null;
    const hostProviders = usage ? await hostProvidersFor(api, usage, futureProviders) : null;
    return applyAccountReconcile(usage, now, hostProviders);
  }

  async function clearAccount(provider: string): Promise<boolean> {
    return serialize(async () => {
      const current = await accounts();
      const next = dropAccount(current, provider);
      if (next === current) return false;
      const now = new Date();
      usageCache = null;
      await saveAccounts(next);
      let moved = false;
      for (const job of await jobs()) {
        if (
          job.kind === "resume" &&
          job.status === "pending" &&
          !job.cause &&
          job.provider === provider &&
          Date.parse(job.dueAt) > now.getTime() + MAX_JITTER_MS
        ) {
          job.dueAt = new Date(now.getTime() + jitter()).toISOString();
          job.early = true;
          moved = true;
        }
      }
      if (moved) await saveJobs();
      await unlockReturnsLocked([provider], now);
      console.error(`[quota-relay] cleared cooldown for ${provider}`);
      return true;
    });
  }

  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  // Sharing the initial load promise keeps a concurrent first read (for example the screen's list
  // RPC and the timer) from overwriting newer in-memory state with a stale copy from disk.
  const jobs = async (): Promise<Job[]> => {
    if (state.jobs) return state.jobs;
    loadedJobs ??= readJobs(store?.jobs);
    const loaded = await loadedJobs;
    if (!state.jobs) {
      const pruned = pruneJobs(loaded);
      state.jobs = pruned;
      if (pruned.length !== loaded.length) dirty = true;
    }
    return state.jobs;
  };
  const accounts = async (): Promise<Accounts> => {
    if (state.accounts) return state.accounts;
    loadedAccounts ??= readAccounts(store?.accounts);
    const loaded = await loadedAccounts;
    if (!state.accounts) {
      const pruned = pruneAccounts(loaded, new Date());
      state.accounts = pruned;
      if (pruned !== loaded) accountsDirty = true;
    }
    return state.accounts;
  };
  // The file is read once, but the daemon can run for days: entries leave memory as they age, not
  // only when the next outcome is written.
  const history = async (): Promise<HistoryEntry[]> => {
    if (!state.history) {
      loadedHistory ??= readHistory(store?.history);
      const loaded = await loadedHistory;
      state.history ??= loaded;
    }
    state.history = recentHistory(state.history ?? []);
    return state.history;
  };

  /** A failed write is retried, and never leaves memory claiming something the file lacks. */
  const saveJobs = async (): Promise<void> => {
    if (!state.jobs) return;
    // Expired sent rows leave memory too, not only the file.
    state.jobs = pruneJobs(state.jobs);
    try {
      await writeJobs(state.jobs, store?.jobs);
      dirty = false;
      notify();
    } catch (error) {
      dirty = true;
      console.error("[quota-relay] could not save jobs", codeOf(error));
    }
  };

  const record = async (entry: HistoryEntry): Promise<void> => {
    try {
      const prior = await history();
      state.history = await appendHistory([entry, ...prior], store?.history);
      notify();
    } catch (error) {
      console.error("[quota-relay] could not save history", codeOf(error));
    }
  };

  const hasActiveHandoffMarker = async (api: EngineApi, agentId: string, marker: unknown): Promise<boolean> => {
    if (marker === undefined || marker === null) return false;
    if (typeof marker === "string") {
      const replacement = await withTimeout(api.agents.ref(marker).refresh(), TITLE_LOOKUP_MS, "refresh").catch(() => null);
      if (replacement?.agent?.archivedAt) {
        await api.agents.ref(agentId).setMetadata?.({ [HANDED_OFF_KEY]: null }).catch(() => undefined);
        marked.delete(agentId);
        return false;
      }
    }
    return true;
  };

  /**
   * Whether this agent's task already moved to an active replacement. The jobs file is the live
   * record; the metadata marker survives retention and dismissed rows while the replacement is
   * still active. Once that replacement is explicitly archived, clear the marker so the original
   * session can be relayed again.
   */
  const handedOff = async (api: EngineApi, agent: TurnEvent["agent"]): Promise<boolean> => {
    const current = await jobs();
    const row = current.find((entry) => entry.agentId === agent.id && entry.kind === "handoff");
    if (row) {
      if (row.reviewedAt) {
        // The original already reviewed the replacement; it owns the task again even if archiving
        // the idle replacement is still retrying. Try once to finish the archive, then let stops
        // on the original proceed instead of parking it forever.
        await reclaim(api, row);
        await api.agents.ref(agent.id).setMetadata?.({ [HANDED_OFF_KEY]: null }).catch(() => undefined);
        marked.delete(agent.id);
        return false;
      }
      if (stalePendingClaim(row, new Date())) {
        await dropRows(agent.id, (entry) => entry.kind === "handoff" && entry.status === "pending" && entry.handoffAgentId === null);
        return false;
      }
      if (await replacementChainDead(api, row, current)) {
        await releaseDeadHandoff(api, row);
        return false;
      }
      return true;
    }
    return hasActiveHandoffMarker(api, agent.id, agent.metadata?.[HANDED_OFF_KEY]);
  };

  /** Removes matching rows for one agent while keeping the rest, such as its handoff record. */
  /**
   * Removes matching rows. With a reason, a scheduled continue that will now never be sent is
   * logged and kept in history, so a resume that did not happen can be traced afterwards.
   */
  async function dropRows(
    agentId: string,
    match: (job: Job) => boolean,
    why?: { reason: string; outcome?: "cancelled" | "gave-up" },
  ): Promise<void> {
    await serialize(async () => {
      const current = await jobs();
      const dropped = current.filter((entry) => entry.agentId === agentId && match(entry));
      if (dropped.length === 0) return;
      state.jobs = current.filter((entry) => !(entry.agentId === agentId && match(entry)));
      await saveJobs();
      const unsent = dropped.find((entry) => entry.kind !== "handoff" && entry.status === "pending");
      if (!why || !unsent) return;
      console.error(`[quota-relay] dropped the continue for ${agentId}: ${why.reason}`);
      await record({
        at: new Date().toISOString(),
        agentId,
        title: unsent.title,
        provider: unsent.provider,
        outcome: why.outcome ?? "cancelled",
        detail: why.reason,
      });
    });
  }

  /** The turn's own items. Reads one whole turn and keeps it only when it is this turn. */
  async function readTurn(api: EngineApi, agentId: string, turnId: string | null): Promise<TurnContext> {
    const context: TurnContext = { user: [], assistant: [], errors: [], toolCalls: 0, reasoning: 0, ending: null, startedAt: null };
    if (!turnId) return context;
    let introduced = false;
    try {
      const page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      for (const entry of page?.entries ?? []) {
        const item = timelineItem(entry);
        if (!item) continue;
        // Older payloads omit turnId; a payload that names another turn is stale and skipped.
        if (typeof item.turnId === "string" && item.turnId !== turnId) continue;
        const at = typeof item.timestamp === "string" ? Date.parse(item.timestamp) : Number.NaN;
        if (Number.isFinite(at) && (context.startedAt === null || at < context.startedAt)) context.startedAt = at;
        if (item.type === "assistant_message" && typeof item.text === "string") {
          const text = item.text.trim();
          if (text && !item.text.startsWith(SYSTEM_ERROR_PREFIX)) {
            // "The log printed this error:" introduces a quote, not a stop.
            context.ending = introduced ? null : text;
            introduced = text.endsWith(":");
          }
          context.assistant.push(item.text);
          continue;
        }
        // Todo lists and plugin rows are bookkeeping; anything else means the turn went on.
        if (["user_message", "error", "tool_call", "reasoning"].includes(String(item.type))) {
          context.ending = null;
          introduced = false;
        }
        if (item.type === "user_message" && typeof item.text === "string") context.user.push(item.text);
        else if (item.type === "error" && typeof item.message === "string") context.errors.push(item.message);
        else if (item.type === "tool_call") context.toolCalls += 1;
        else if (item.type === "reasoning" && typeof item.text === "string" && item.text.trim().length > 0) {
          context.reasoning += 1;
        }
      }
    } catch (error) {
      console.error("[quota-relay] could not read the turn", codeOf(error));
    }
    return context;
  }

  /**
   * What the replacement needs to know, read once from the source agent's recent timeline.
   * Requests: what the user actually asked for, oldest first. The failed turn alone is not enough:
   * after a resume its message is the plugin's own continue prompt, and on a replacement it is a
   * brief, so requests a previous hop carried come first. Files: the paths the agent edited, so the
   * replacement looks there first instead of exploring. Paths only, never contents.
   */
  /**
   * What the user chose when the agent asked. Long tasks are often steered this way, with no typed
   * message at all. Only the question's last sentence is kept, so that a short answer makes sense.
   */
  function answersIn(item: TimelineItem | null | undefined): string[] {
    const call = item as { type?: unknown; name?: unknown; status?: unknown; detail?: { text?: unknown } | null } | null | undefined;
    if (call?.type !== "tool_call" || call.name !== "AskUserQuestion" || call.status !== "completed") return [];
    if (typeof call.detail?.text !== "string") return [];
    return call.detail.text.split(/\n{2,}/).flatMap((block) => {
      const cut = block.trim().lastIndexOf("\n");
      if (cut === -1) return [];
      const asked = block.trim().slice(0, cut).trim();
      const answer = block.trim().slice(cut + 1).trim();
      const question = (/[^.?!\n]*\?$/.exec(asked)?.[0] ?? asked).trim().slice(-200);
      return answer ? [`(answering "${question}") ${answer}`] : [];
    });
  }

  async function briefContext(
    api: EngineApi,
    event: TurnEvent,
    turn: TurnContext,
  ): Promise<{ requests: string[]; files: string[]; lastAssistant: string | null }> {
    const isUser = (text: string) => !isSyntheticUserMessage(text);

    let own = turn.user;
    const files = new Set<string>();
    let lastAssistant: string | null = null;
    try {
      const timeline = api.agents.ref(event.agent.id).timeline;
      const requestsIn = (entries: unknown[]): string[] =>
        entries.flatMap((entry) => {
          const item = timelineItem(entry);
          if (item?.type === "user_message" && typeof item.text === "string" && isUser(item.text)) return [item.text];
          return answersIn(item);
        });
      const recent =
        (await withTimeout(timeline.refetch({ direction: "tail", limit: REQUEST_SCAN_ENTRIES }), MODEL_LOOKUP_MS, "timeline"))
          ?.entries ?? [];
      for (const entry of recent) {
        const item = timelineItem(entry);
        const path = editedPath(item);
        if (path) files.add(path);
        if (
          item?.type === "assistant_message" &&
          typeof item.text === "string" &&
          item.text.trim() &&
          !item.text.startsWith(SYSTEM_ERROR_PREFIX)
        ) {
          lastAssistant = item.text;
        }
      }
      let scanned = requestsIn(recent);
      if (scanned.length > 0) own = scanned;
      if (recent.length >= REQUEST_SCAN_ENTRIES) {
        const older = await withTimeout(
          timeline.refetch({ direction: "tail", limit: REQUEST_DEEP_SCAN_ENTRIES }),
          MODEL_LOOKUP_MS,
          "timeline",
        );
        scanned = requestsIn(older?.entries ?? []);
        if (scanned.length > 0) own = scanned;
      }
    } catch (error) {
      console.error("[quota-relay] could not read recent requests", codeOf(error));
    }

    const carried = event.agent.metadata?.[REQUESTS_KEY];
    const inherited = Array.isArray(carried) ? carried.filter((text): text is string => typeof text === "string") : [];
    return { requests: [...inherited, ...own.filter(isUser)], files: [...files].slice(-MAX_BRIEF_FILES), lastAssistant };
  }

  /**
   * Marks the stopped agent as moved. This is the durable half of the one-handoff guard: jobs
   * expire, and the user can dismiss the handoff row, but a later turn on the source must still
   * not reopen a task that another agent is already carrying.
   */
  async function markHandedOff(api: EngineApi, agentId: string, replacement: string | true): Promise<boolean> {
    try {
      await api.agents.ref(agentId).setMetadata?.({ [HANDED_OFF_KEY]: replacement });
      return true;
    } catch (error) {
      // A host that cannot store metadata still keeps the jobs row; this marker is best effort.
      console.error("[quota-relay] could not mark the source as handed off", codeOf(error));
      return false;
    }
  }

  /** A provider's default model, or its first selectable one, from a snapshot or model list. */
  function pickModel(models: unknown): string | null {
    if (!Array.isArray(models)) return null;
    const selectable = models.filter((model): model is { id: string; isDefault?: unknown } => {
      if (!model || typeof model !== "object") return false;
      const entry = model as SnapshotModelLike;
      return (
        typeof entry.id === "string" &&
        entry.id.trim().length > 0 &&
        entry.isSelectable !== false
      );
    });
    const preferred = selectable.find((model) => model.isDefault === true) ?? selectable[0];
    return preferred ? preferred.id.trim() : null;
  }

  /**
   * Drops a thinking level the model does not offer, so the replacement starts at the model's default
   * instead of failing to start. A model the list does not describe keeps the level as chosen.
   */
  function withThinking(target: FallbackTarget, models: unknown): FallbackTarget {
    const { thinking, ...rest } = target;
    if (!thinking || !Array.isArray(models)) return target;
    const model = models.find((entry: SnapshotModelLike | null) => entry?.id === target.model) as SnapshotModelLike | undefined;
    if (!model) return target;
    const levels: unknown[] = Array.isArray(model.thinkingOptions) ? model.thinkingOptions : [];
    if (levels.some((level) => (level as { id?: unknown } | null)?.id === thinking)) return target;
    console.error(`[quota-relay] ${targetSelector(target)} has no thinking level "${thinking}"; using its default`);
    return rest;
  }

  /**
   * Drops an agent mode the provider does not offer, so a replacement starts at the provider's
   * default instead of failing to start. Providers that do not report modes keep the chosen id.
   */
  function withMode(target: FallbackTarget, entry: ProviderEntry): FallbackTarget {
    if (!target.mode || !entry || !Array.isArray(entry.modes)) return target;
    const offered = entry.modes.some(
      (mode) => Boolean(mode && typeof mode === "object" && (mode as { id?: unknown }).id === target.mode),
    );
    if (offered) return target;
    console.error(`[quota-relay] ${targetSelector(target)} has no mode "${target.mode}"; using the provider default`);
    const { mode: _mode, ...rest } = target;
    return rest;
  }

  async function resolveMode(
    api: EngineApi,
    target: FallbackTarget,
    entry: ProviderEntry,
  ): Promise<FallbackTarget> {
    if (!target.mode) return target;
    let resolvedEntry = entry;
    if ((!resolvedEntry || !Array.isArray(resolvedEntry.modes)) && api.providers?.listModes) {
      try {
        const result = await withTimeout(api.providers.listModes(target.provider), MODEL_LOOKUP_MS, "listModes");
        if (result && Array.isArray(result.modes)) {
          resolvedEntry = { ...(resolvedEntry ?? { provider: target.provider }), modes: result.modes };
        }
      } catch (error) {
        console.error(`[quota-relay] could not list modes for ${target.provider}`, codeOf(error));
      }
    }
    return withMode(target, resolvedEntry);
  }

  /**
   * Paseo's agent create requires a `provider/model` selector. A chain entry that names only a
   * provider ("default model") is resolved through the provider snapshot or model list. Hosts in
   * tests that expose no provider catalog keep the historical bare provider value.
   */
  async function resolveTarget(
    api: EngineApi,
    target: FallbackTarget,
    entries: ProviderEntry[] | null,
  ): Promise<FallbackTarget | null> {
    const entry = entries?.find((item) => item?.provider === target.provider) ?? null;
    const listed = entry?.models;
    if (target.model) return resolveMode(api, withThinking(target, listed), entry);
    const providers = api.providers;
    if (!providers || (typeof providers.snapshot !== "function" && typeof providers.listModels !== "function")) {
      return target;
    }
    let models = listed;
    let model = pickModel(models);
    if (!model && providers.listModels) {
      try {
        const result = await withTimeout(providers.listModels(target.provider), MODEL_LOOKUP_MS, "listModels");
        models = result?.models;
        model = pickModel(models);
      } catch (error) {
        console.error(`[quota-relay] could not list models for ${target.provider}`, codeOf(error));
      }
    }
    if (!model) {
      console.error(`[quota-relay] no model available for ${target.provider}; skipping it`);
      return null;
    }
    return resolveMode(api, withThinking({ ...target, model }, models), entry);
  }

  /** Paseo's providers on this host, or null when they cannot be read. */
  async function providerEntries(api: Pick<EngineApi, "providers">): Promise<ProviderEntry[] | null> {
    if (typeof api.providers?.snapshot !== "function") return null;
    try {
      const snapshot = await withTimeout(api.providers.snapshot({}), MODEL_LOOKUP_MS, "snapshot");
      return snapshot?.entries ?? null;
    } catch (error) {
      console.error("[quota-relay] could not read the provider list", codeOf(error));
      return null;
    }
  }

  /**
   * The turn event's title can be empty or stale after a rename. Label the task with the agent's
   * live title, falling back to the event title and then the workspace name when untitled.
   */
  async function withSessionName(api: EngineApi, event: TurnEvent): Promise<TurnEvent> {
    try {
      const live = await withTimeout(api.agents.ref(event.agent.id).refresh(), TITLE_LOOKUP_MS, "refresh");
      const title = sessionDisplayName(live?.agent?.title, event.agent.title, live?.project?.workspaceName);
      return { ...event, agent: { ...event.agent, title, model: modelOf(live?.agent) } };
    } catch (error) {
      console.error(`[quota-relay] could not read the name of ${event.agent.id}`, codeOf(error));
      return event;
    }
  }

  async function handoff(
    api: EngineApi,
    event: TurnEvent,
    settings: Settings,
    turn: TurnContext,
    hop: number,
    manual?: { targets: FallbackTarget[] | null },
  ): Promise<HandoffResult> {
    const chain = parseChain(settings.fallbackChain);
    const now = new Date();
    const [usage, entries] = await Promise.all([
      usageSnapshot(api, { timeoutMs: HANDOFF_USAGE_MS }).then((read) => read ?? new Map<string, UsageInfo>()),
      providerEntries(api),
    ]);
    const hostProviders = entries
      ? new Set(entries.flatMap((entry) => (typeof entry?.provider === "string" ? [entry.provider] : [])))
      : null;
    if (hostProviders) hostProvidersCache = { at: Date.now(), providers: hostProviders };
    const free = await applyAccountReconcile(usage, now, hostProviders);
    const explicit = manual?.targets ?? null;
    const autoDiscover = Boolean(manual && !explicit && chain.length === 0);
    const rawCandidates = explicit
      ? explicit
      : chain.length > 0
        ? candidateTargets(chain, event.agent.provider)
        : autoDiscover
          ? (entries ?? [])
              .filter(
                (entry): entry is { provider: string; models?: unknown; status?: unknown; enabled?: unknown } =>
                  typeof entry?.provider === "string" &&
                  entry.provider !== event.agent.provider &&
                  entry.enabled !== false &&
                  entry.status === "ready",
              )
              .map((entry) => ({ provider: entry.provider, model: null }))
          : [];
    const resolvable: FallbackTarget[] = [];
    const skipped: string[] = [];
    for (const candidate of rawCandidates) {
      if (explicit) {
        resolvable.push(candidate);
        continue;
      }
      const entry = entries?.find((item) => item?.provider === candidate.provider);
      if (isCooling(free, candidate.provider, now)) {
        skipped.push(`${targetSelector(candidate)} is out of quota`);
      } else if (entry && (entry.enabled === false || entry.status === "error" || entry.status === "unavailable")) {
        skipped.push(`${targetSelector(candidate)} is not available`);
      } else {
        // The model comes first: one provider can meter its models separately.
        resolvable.push(candidate);
      }
    }
    const candidates = (
      await Promise.all(resolvable.map((candidate) => resolveTarget(api, candidate, entries)))
    ).filter((target): target is FallbackTarget => target !== null);
    const cameFrom = event.agent.metadata?.[FROM_KEY];
    const ranked = explicit
      ? { eligible: candidates, skipped: [] }
      : rankTargets(candidates, usage, {
          hostProviders,
          now,
          mostQuotaFirst: settings.rebalance || autoDiscover,
          cameFrom: typeof cameFrom === "string" ? cameFrom : null,
        });
    if (ranked.eligible.length === 0) {
      const why = [...skipped, ...ranked.skipped].join("; ") || "no other account is listed";
      console.error(`[quota-relay] ${event.agent.id} stays on its account: ${why}`);
    }
    const workspaceId = event.agent.workspaceId ?? null;
    if (ranked.eligible.length === 0 || !api.workspaces || !workspaceId) return { kind: "failed" };

    const context = await briefContext(api, event, turn);
    const requests = briefRequests(context.requests);
    const prompt = handoffPrompt({
      sourceAgentId: event.agent.id,
      sourceProvider: event.agent.provider,
      sourceCwd: event.agent.cwd ?? null,
      note: settings.handoffNote,
      requests,
      files: context.files,
      // Off by default: the replacement may be a different vendor, and assistant text can
      // contain anything the agent read. The brief tells it to inspect the working tree instead.
      lastAssistant: settings.handoffIncludeLastMessage ? lastRealAssistant(turn.assistant) ?? context.lastAssistant : null,
      conversationAgentId: settings.handoffReadConversation ? event.agent.id : null,
      reason: manual ? "manual" : "limit",
    });

    const base = event.agent.title ?? "Untitled";
    const turnKey = event.turnId ?? now.toISOString();
    for (let index = 0; index < ranked.eligible.length; index += 1) {
      const target = ranked.eligible[index];
      const suffix = ` → ${target.provider}`;
      const maxBase = Math.max(1, MAX_AGENT_TITLE_CHARS - suffix.length);
      const clippedBase = base.length > maxBase ? `${base.slice(0, maxBase - 1).trimEnd()}…` : base;
      const rawTitle = `${clippedBase}${suffix}`;
      const title = rawTitle.length > MAX_AGENT_TITLE_CHARS ? `${rawTitle.slice(0, MAX_AGENT_TITLE_CHARS - 1).trimEnd()}…` : rawTitle;
      let created: { id?: unknown } | null = null;
      try {
        created = await withTimeout(
          api.workspaces.ref(workspaceId).agents.create({
            // A retried hook for the same stop must not start a second replacement.
            idempotencyKey:
              index === 0
                ? `quota-relay:${event.agent.id}:${turnKey}`
                : `quota-relay:${event.agent.id}:${turnKey}:${targetSelector(target)}`,
            config: {
              provider: targetSelector(target),
              ...(target.thinking ? { thinkingOptionId: target.thinking } : {}),
              ...(target.mode ? { modeId: target.mode } : {}),
            },
            prompt,
            title,
            metadata: {
              [ORIGIN_KEY]: event.agent.id,
              [HOP_KEY]: hop + 1,
              [FROM_KEY]: event.agent.provider,
              // The replacement's own first message is the brief, so the next hop reads the requests here.
              [REQUESTS_KEY]: requests,
            },
          }),
          CREATE_TIMEOUT_MS,
          "agents.create",
        );
      } catch (error) {
        if ((error as { code?: unknown })?.code === "TIMEOUT") {
          // The host may still finish creating this agent. Trying another target would start a
          // second replacement for one stop, so leave the handoff ambiguous for the user to check.
          console.error(`[quota-relay] handoff to ${targetSelector(target)} timed out; leaving it ambiguous`);
          return { kind: "ambiguous", target };
        }
        console.error(`[quota-relay] could not hand off to ${targetSelector(target)}`, codeOf(error));
        continue;
      }

      const id = created && typeof created === "object" && typeof created.id === "string" ? created.id : null;
      if (!id) {
        // The agent may exist without an id we can record; scheduling a resume as well would put
        // two agents on one task, so stop here and let the user look.
        console.error(`[quota-relay] handoff to ${targetSelector(target)} returned no agent id`);
        return { kind: "ambiguous", target };
      }
      console.error(`[quota-relay] handed ${event.agent.id} off to ${targetSelector(target)} as ${id}`);
      return { kind: "ok", id, target };
    }
    return { kind: "failed" };
  }

  /** When to continue: the stated reset, a short wait for a blip, the account's own cooldown, or a fixed delay. */
  async function dueWhen(provider: string, reset: Date | null, transient: boolean, now: Date): Promise<Date> {
    if (transient) return new Date(now.getTime() + TRANSIENT_WAIT_MS);
    const free = await accounts();
    // The reset this notice states is the provider's latest word for this account; it wins over an
    // older record. Without one, only this account's own cooldown counts.
    if (reset) return reset;
    const own = coolingUntil(free, provider, now);
    if (own) return own;
    return new Date(now.getTime() + FALLBACK_DELAY_MS);
  }

  /** Moves matching continues up to now, because their quota came back before the stated reset. */
  async function bringForward(match: (job: Job) => boolean, now: Date, why: string): Promise<void> {
    await serialize(async () => {
      let moved = false;
      for (const job of await jobs()) {
        if (!canComeEarly(job, now) || !match(job)) continue;
        job.dueAt = new Date(now.getTime() + jitter()).toISOString();
        job.early = true;
        moved = true;
        console.error(`[quota-relay] ${job.provider} has quota before its stated reset (${why}); continuing ${job.agentId}`);
      }
      if (moved) await saveJobs();
    });
  }

  /**
   * Watches the accounts of waiting agents in Paseo's usage data. Only a change from used up to quota
   * left counts: a limit the data does not show would otherwise look free from the start.
   */
  async function checkEarlyResets(api: EngineApi, now: Date): Promise<void> {
    const waiting = (await jobs()).filter((job) => canComeEarly(job, now));
    if (waiting.length === 0) return;
    const usage = await usageSnapshot(api, { maxAgeMs: 60_000, timeoutMs: 3_000 });
    if (!usage) return;
    const hostProviders = await hostProvidersFor(api, usage, waiting.map((job) => job.provider));
    const quotaOf = (job: Job) =>
      targetHeadroom(
        usage,
        { provider: job.provider, model: job.model ?? null },
        { hostProviders, now, assumeResetElapsed: false },
      ).state;
    const freshRoomReport = (job: Job): boolean => {
      const info = reportFor(usage, job.provider, hostProviders);
      const ownMs = info?.ownFetchedAt ? Date.parse(info.ownFetchedAt) : Number.NaN;
      const stoppedMs = job.stoppedAt ? Date.parse(job.stoppedAt) : Number.NaN;
      return !Number.isFinite(ownMs) || !Number.isFinite(stoppedMs) || ownMs > stoppedMs;
    };
    const spent = waiting.filter((job) => !job.seenSpent && quotaOf(job) === "spent");
    if (spent.length > 0) {
      await serialize(async () => {
        const ids = new Set(spent.map((job) => job.agentId));
        for (const job of await jobs()) if (ids.has(job.agentId) && canComeEarly(job, now)) job.seenSpent = true;
        await saveJobs();
      });
    }
    await bringForward(
      (job) => job.seenSpent === true && quotaOf(job) === "room" && freshRoomReport(job),
      now,
      "usage data",
    );
  }

  /** A completed turn shows its account has quota: clears the cooldown and frees waiting agents. */
  async function quotaWorks(api: EngineApi, event: TurnEvent, turn: TurnContext, now: Date): Promise<void> {
    const provider = event.agent.provider;
    const cooling = (await accounts())[provider];
    const waiting = (await jobs()).some((job) => job.provider === provider && canComeEarly(job, now));
    if (!(cooling && isCooling({ [provider]: cooling }, provider, now)) && !waiting) return;
    const refreshed = await withTimeout(api.agents.ref(event.agent.id).refresh(), TITLE_LOOKUP_MS, "refresh").catch(() => null);
    const model = modelOf(refreshed?.agent);
    // A turn already running when the limit hit can still finish; that proves nothing.
    const startedAfter = (at: string): boolean => turn.startedAt !== null && turn.startedAt > Date.parse(at);

    await serialize(async () => {
      const current = await accounts();
      const cooldown = current[provider];
      if (!cooldown || separateQuota(provider, cooldown.model, model)) return;
      if (cooldown.model && !sharesQuota(provider, cooldown.model, model)) return;
      if (turn.startedAt !== null && !startedAfter(cooldown.updatedAt)) return;
      const next = dropAccount(current, provider);
      usageCache = null;
      await saveAccounts(next);
      await unlockReturnsLocked([provider], now);
      console.error(`[quota-relay] cleared cooldown for ${provider}: turn completed`);
    });
    // Without knowing the model, the finished turn may have used other quota.
    if (!refreshed?.agent) return;
    await bringForward(
      (job) =>
        job.provider === provider &&
        job.agentId !== event.agent.id &&
        sharesQuota(provider, job.model, model) &&
        startedAfter(job.stoppedAt as string),
      now,
      "another agent finished a turn",
    );
  }

  /** The replacement agents a handoff chain produced, in order. A missing row ends the walk. */
  function replacementChain(job: Job, current: Job[]): string[] {
    const ids: string[] = [];
    const seen = new Set([job.agentId]);
    let next = job.handoffAgentId;
    while (next && !seen.has(next) && ids.length < 10) {
      const id = next;
      seen.add(id);
      ids.push(id);
      next = current.find((entry) => entry.agentId === id && entry.kind === "handoff")?.handoffAgentId ?? null;
    }
    return ids;
  }

  /** True when another handoff row produced this job's agent as a replacement further down a chain. */
  function isIntermediateHandoff(job: Job, current: Job[]): boolean {
    return current.some(
      (entry) =>
        entry.kind === "handoff" &&
        entry.agentId !== job.agentId &&
        replacementChain(entry, current).includes(job.agentId),
    );
  }

  /** True when an ancestor handoff is actively reviewing (or awaiting archive for) this replacement. */
  function underActiveReview(agentId: string, current: Job[]): boolean {
    return current.some(
      (entry) =>
        entry.kind === "handoff" &&
        entry.returnedAt !== null &&
        !entry.returnRetryAt &&
        replacementChain(entry, current).includes(agentId),
    );
  }

  /** True when every replacement in a handoff's chain is archived or gone. */
  async function replacementChainDead(api: EngineApi, job: Job, current: Job[]): Promise<boolean> {
    if (!job.handoffAgentId) return false;
    const chain = replacementChain(job, current);
    if (chain.length === 0) return false;
    for (const id of chain) {
      let refreshed: AgentRefresh | null = null;
      try {
        refreshed = await withTimeout(api.agents.ref(id).refresh(), TITLE_LOOKUP_MS, "refresh");
      } catch (error) {
        console.error(`[quota-relay] could not check replacement ${id}`, codeOf(error));
        return false;
      }
      const agent = refreshed?.agent ?? null;
      if (agent && !agent.archivedAt) return false;
    }
    return true;
  }

  /** True for an old pending intent whose in-process create is no longer running. */
  function stalePendingClaim(job: Job, now: Date): boolean {
    if (job.kind !== "handoff" || job.status !== "pending" || job.handoffAgentId !== null) return false;
    if (moving.has(job.agentId)) return false;
    const claimedAt = Date.parse(job.dueAt);
    return Number.isFinite(claimedAt) && now.getTime() - claimedAt > CLAIM_TTL_MS;
  }

  /** Drops a handoff whose replacements are all archived and clears the source's durable marker. */
  async function releaseDeadHandoff(api: EngineApi, job: Job): Promise<void> {
    await dropRows(job.agentId, (entry) => entry.kind === "handoff");
    await api.agents.ref(job.agentId).setMetadata?.({ [HANDED_OFF_KEY]: null }).catch(() => undefined);
    marked.delete(job.agentId);
    console.error(`[quota-relay] replacement for ${job.agentId} is archived; unlocked the source`);
  }

  function lastRealAssistant(messages: readonly string[]): string | null {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const text = messages[index];
      if (text.trim() && !text.startsWith(SYSTEM_ERROR_PREFIX)) return text;
    }
    return null;
  }

  /** The files the replacement edited and, only when the user opted in, its last message. */
  async function replacementContext(
    api: EngineApi,
    agentId: string,
  ): Promise<{ files: string[]; lastAssistant: string | null }> {
    const files = new Set<string>();
    let lastAssistant: string | null = null;
    try {
      const page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: REQUEST_SCAN_ENTRIES });
      for (const entry of page?.entries ?? []) {
        const item = timelineItem(entry);
        const path = editedPath(item);
        if (path) files.add(path);
        if (
          item?.type === "assistant_message" &&
          typeof item.text === "string" &&
          item.text.trim() &&
          !item.text.startsWith(SYSTEM_ERROR_PREFIX)
        ) {
          lastAssistant = item.text;
        }
      }
    } catch (error) {
      console.error("[quota-relay] could not read the replacement's work", codeOf(error));
    }
    return { files: [...files].slice(-MAX_BRIEF_FILES), lastAssistant };
  }

  /**
   * A user-role message Paseo or an agent inserted, not something the person typed. Providers
   * deliver background task hand-backs this way; they must not stop an automatic return, because
   * the task is still the plugin's to manage.
   */
  function isAutomaticUserMessage(text: string): boolean {
    const trimmed = text.trimStart();
    return (
      trimmed.startsWith("<task-notification>") ||
      trimmed.startsWith("<agent-message") ||
      trimmed.startsWith("Another Claude session sent a message:")
    );
  }

  /** User-role timeline rows that the plugin, Paseo, or a provider inserted, not the person. */
  function isSyntheticUserMessage(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    return (
      trimmed === DEFAULT_PROMPT ||
      trimmed === RECONNECT_PROMPT ||
      trimmed.startsWith(HANDOFF_LEAD) ||
      trimmed.startsWith(RETURN_LEAD) ||
      trimmed.startsWith(SYSTEM_ERROR_PREFIX) ||
      isAutomaticUserMessage(trimmed)
    );
  }

  /**
   * What happened in the user-role timeline since `since`: a person typed a message, only
   * automatic/plugin messages arrived, or it could not be determined. Paseo bumps
   * `lastUserMessageAt` for automatic task hand-backs too, so reading the newest entry alone would
   * let a background notification hide a real reply. Entries are ordered oldest first and carry
   * timestamps; when timestamps are missing, the newest user message is the best available proxy.
   */
  async function userReplySince(
    api: EngineApi,
    agentId: string,
    since: string | null,
  ): Promise<"user" | "automatic" | "unknown"> {
    if (!since) return "automatic";
    let page: { entries?: unknown[] } | null = null;
    try {
      // With whole turns, the limit counts turns, not entries.
      page = await api.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: REPLY_SCAN_TURNS,
        wholeTurns: true,
      });
    } catch (error) {
      console.error(`[quota-relay] could not read ${agentId}'s recent messages`, codeOf(error));
      return "unknown";
    }
    const messages: Array<{ text: string; at: number | null }> = [];
    for (const entry of page?.entries ?? []) {
      const item = timelineItem(entry);
      if (item?.type !== "user_message" || typeof item.text !== "string" || !item.text.trim()) continue;
      const at = typeof item.timestamp === "string" ? Date.parse(item.timestamp) : Number.NaN;
      messages.push({ text: item.text, at: Number.isFinite(at) ? at : null });
    }
    const sinceMs = Date.parse(since);
    const dated = Number.isFinite(sinceMs) ? messages.filter((message) => message.at !== null) : [];
    if (dated.length > 0) {
      const after = dated.filter((message) => message.at! > sinceMs);
      // Callers ask only after Paseo moved `lastUserMessageAt` past `since`. When the timeline
      // read shows nothing newer to classify, trust Paseo: a message was recorded.
      if (after.length === 0) return "user";
      return after.some((message) => !isSyntheticUserMessage(message.text)) ? "user" : "automatic";
    }
    const latest = messages.at(-1);
    if (!latest) return "user";
    return isSyntheticUserMessage(latest.text) ? "automatic" : "user";
  }

  /**
   * When a replacement hits a subscription limit and the root original session already has quota
   * back, return straight to the original instead of spawning a redundant hop-2 agent (or waiting
   * out the replacement's cooldown). Returns true only when the return prompt was sent.
   */
  async function directReturnOnReplacementLimit(
    api: EngineApi,
    agentId: string,
    settings: Settings,
    now: Date,
  ): Promise<boolean> {
    const current = await jobs();
    const root = current.find(
      (entry) =>
        entry.kind === "handoff" &&
        entry.status === "sent" &&
        entry.handoffAgentId !== null &&
        !entry.returnStoppedAt &&
        !entry.reviewedAt &&
        (entry.returnedAt === null || Boolean(entry.returnRetryAt)) &&
        !isIntermediateHandoff(entry, current) &&
        replacementChain(entry, current).at(-1) === agentId,
    );
    if (!root) return false;

    if (coolingUntil(await accounts(), root.provider, now)) {
      await reconcileCoolingAccounts(api, now, { maxAgeMs: 15_000, timeoutMs: 3_000 });
    }
    const liveRoot = (await jobs()).find(
      (entry) => entry.agentId === root.agentId && entry.kind === "handoff",
    );
    if (
      !liveRoot ||
      liveRoot.returnStoppedAt ||
      liveRoot.reviewedAt ||
      (liveRoot.returnedAt !== null && !liveRoot.returnRetryAt)
    ) {
      return false;
    }
    if (liveRoot.returnRetryAt && Date.parse(liveRoot.returnRetryAt) > now.getTime()) return false;
    if (coolingUntil(await accounts(), liveRoot.provider, now)) return false;

    if (api.providers?.listUsage) {
      const usage = await usageSnapshot(api, { maxAgeMs: 60_000, timeoutMs: 3_000 });
      if (usage) {
        const hostProviders = await hostProvidersFor(api, usage, [liveRoot.provider]);
        if (
          targetHeadroom(
            usage,
            { provider: liveRoot.provider, model: liveRoot.model ?? null },
            { hostProviders, now },
          ).state === "spent"
        ) {
          return false;
        }
      }
    }

    const returned = await sendReturn(api, liveRoot, settings, now);
    if (returned.ok) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff");
      return true;
    }
    if (returned.error === RETURN_SOURCE_USED) {
      await stopAutomaticReturns(liveRoot.agentId, "the original session was used since the handoff", now);
    } else if (returned.error === RETURN_SOURCE_UNKNOWN) {
      await deferAutomaticReturn(liveRoot, now);
    } else if (returned.error === RETURN_SOURCE_GONE) {
      await dropRows(liveRoot.agentId, (entry) => entry.kind === "handoff");
    }
    return false;
  }

  /**
   * Sends the original session back to its task after the account has quota again. The original
   * gets a brief about the replacement's work; its next completed turn archives the chain. A
   * refusal is not an error to the user: the tick retries until the account and agents are ready.
   */
  async function sendReturn(
    api: EngineApi,
    job: Job,
    settings: Settings,
    now: Date,
    manual = false,
  ): Promise<{ ok: boolean; error: string | null }> {
    if (job.returnedAt && !job.returnRetryAt) return { ok: false, error: "The original session is already reviewing" };
    if (job.reviewedAt) return { ok: false, error: "The original session already reviewed the work" };
    if (!job.handoffAgentId) return { ok: false, error: "No replacement is recorded" };
    // A tick and a Return click may race; only one prompt may start the review.
    if (returningAgents.has(job.agentId)) {
      return { ok: false, error: "The original session is already reviewing" };
    }
    returningAgents.add(job.agentId);
    try {
      return await performReturn(api, job, settings, now, manual);
    } finally {
      returningAgents.delete(job.agentId);
    }
  }

  async function performReturn(
    api: EngineApi,
    job: Job,
    settings: Settings,
    now: Date,
    manual: boolean,
  ): Promise<{ ok: boolean; error: string | null }> {
    // A missing cooldown record means the reset has already passed (or was never stated).
    let free = await accounts();
    if (coolingUntil(free, job.provider, now)) {
      free = await reconcileCoolingAccounts(api, now, { maxAgeMs: manual ? 0 : 15_000, timeoutMs: 3_000 });
    }
    if (coolingUntil(free, job.provider, now)) {
      return { ok: false, error: "The original account is still out of quota" };
    }

    let source: AgentRefresh | null = null;
    try {
      source = await withTimeout(api.agents.ref(job.agentId).refresh(), TITLE_LOOKUP_MS, "refresh");
    } catch (error) {
      console.error(`[quota-relay] could not refresh the source ${job.agentId}`, codeOf(error));
      return { ok: false, error: "Could not read the original agent" };
    }
    const sourceAgent = source?.agent ?? null;
    if (!sourceAgent || sourceAgent.archivedAt) return { ok: false, error: RETURN_SOURCE_GONE };
    if (sourceAgent.status === "running") return { ok: false, error: "The original agent is running" };
    if (
      !manual &&
      job.sentAt &&
      sourceAgent.lastUserMessageAt &&
      Date.parse(sourceAgent.lastUserMessageAt) > Date.parse(job.sentAt)
    ) {
      // `lastUserMessageAt` also moves for automatic task hand-backs. Only a message the person
      // typed keeps the plugin out; a hand-back still leaves the task in the plugin's hands.
      const reply = await userReplySince(api, job.agentId, job.sentAt);
      if (reply === "user") {
        // The user already wrote to the source. An automatic return would override their work; a
        // manual Return click is explicit, so it may proceed.
        return { ok: false, error: RETURN_SOURCE_USED };
      }
      if (reply === "unknown") {
        return { ok: false, error: RETURN_SOURCE_UNKNOWN };
      }
    }

    // Read the chain fresh: a replacement may have handed off further while the source was being
    // refreshed, and the caller's snapshot may be older than the record.
    const liveJobs = await jobs();
    const liveJob = liveJobs.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
    if (
      !liveJob ||
      liveJob.returnedAt !== job.returnedAt ||
      (liveJob.returnRetryAt ?? null) !== (job.returnRetryAt ?? null) ||
      liveJob.handoffAgentId !== job.handoffAgentId
    ) {
      return { ok: false, error: "The handoff record changed" };
    }
    const chain = replacementChain(liveJob, liveJobs);
    if (chain.length === 0) return { ok: false, error: "No replacement is recorded" };

    let latest: { id: string; agent: AgentSnapshot } | null = null;
    for (const id of chain) {
      let refreshed: AgentRefresh | null = null;
      try {
        refreshed = await withTimeout(api.agents.ref(id).refresh(), TITLE_LOOKUP_MS, "refresh");
      } catch (error) {
        console.error(`[quota-relay] could not refresh the replacement ${id}`, codeOf(error));
        return { ok: false, error: "Could not read the replacement" };
      }
      const agent = refreshed?.agent ?? null;
      if (!agent || agent.archivedAt) continue;
      // Reviewing a moving target can lose work the replacement is still writing.
      if (agent.status === "running") return { ok: false, error: "The replacement is still working" };
      latest = { id, agent };
    }
    if (!latest) return { ok: false, error: RETURN_REPLACEMENT_GONE };

    const context = await replacementContext(api, latest.id);
    const prompt = returnPrompt({
      replacementProvider: latest.agent.provider ?? null,
      replacementAgentId: latest.id,
      cwd: latest.agent.cwd ?? null,
      files: context.files,
      // The same privacy switch as the handoff brief: the replacement may have run on another
      // vendor, and its last message can contain anything it read.
      lastAssistant: settings.handoffIncludeLastMessage ? context.lastAssistant : null,
      conversationAgentId: settings.handoffReadConversation ? latest.id : null,
    });

    // The user may have dismissed the record while the brief was being prepared.
    const live = (await jobs()).find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
    if (
      !live ||
      live.returnedAt !== job.returnedAt ||
      (live.returnRetryAt ?? null) !== (job.returnRetryAt ?? null) ||
      live.handoffAgentId !== job.handoffAgentId
    ) {
      return { ok: false, error: "The handoff record changed" };
    }

    const liveTitle = sessionDisplayName(sourceAgent.title, source?.project?.workspaceName);
    // Record the return before sending: a fast review turn can fire before send() resolves, and its
    // turn hook must recognize it as the return rather than an ordinary turn.
    const reviewSentAt = now.toISOString();
    let rollback: {
      returnedAt: string | null;
      returnRetryAt: string | null;
      returnAttempts: number | undefined;
      returnStoppedAt: string | null;
      title: string | null;
    } | null = null;
    const marked = await serialize(async () => {
      const list = await jobs();
      const target = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
      if (
        !target ||
        target.returnedAt !== job.returnedAt ||
        (target.returnRetryAt ?? null) !== (job.returnRetryAt ?? null) ||
        target.handoffAgentId !== job.handoffAgentId
      ) {
        return false;
      }
      rollback = {
        returnedAt: target.returnedAt,
        returnRetryAt: target.returnRetryAt ?? null,
        returnAttempts: target.returnAttempts,
        returnStoppedAt: target.returnStoppedAt ?? null,
        title: target.title,
      };
      if (liveTitle && target.title !== liveTitle) target.title = liveTitle;
      target.returnedAt = reviewSentAt;
      target.returnRetryAt = null;
      // A manual Return is the user taking the return back into their hands: start counting anew.
      if (manual) {
        target.returnAttempts = 0;
        target.returnStoppedAt = null;
      }
      await saveJobs();
      return true;
    });
    if (!marked) return { ok: false, error: "The handoff record changed" };

    try {
      await api.agents.ref(job.agentId).send(prompt);
    } catch (error) {
      console.error(`[quota-relay] could not return ${job.agentId} to its task`, codeOf(error));
      const prior = rollback as {
        returnedAt: string | null;
        returnRetryAt: string | null;
        returnAttempts: number | undefined;
        returnStoppedAt: string | null;
        title: string | null;
      } | null;
      await serialize(async () => {
        const list = await jobs();
        const target = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
        if (!target || target.returnedAt !== reviewSentAt || target.returnRetryAt || target.reviewedAt) return;
        if (prior) {
          target.returnedAt = prior.returnedAt;
          target.returnRetryAt = prior.returnRetryAt;
          target.returnAttempts = prior.returnAttempts;
          target.returnStoppedAt = prior.returnStoppedAt;
          target.title = prior.title;
        }
        await saveJobs();
      }).catch(() => undefined);
      return { ok: false, error: `Could not send (${codeOf(error)})` };
    }

    await serialize(async () => {
      const list = await jobs();
      const target = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
      if (!target) return;
      // A fast failed review may already have set a retry marker; keep its state.
      if (liveTitle && target.title !== liveTitle) target.title = liveTitle;
      await saveJobs();
      await record({
        at: reviewSentAt,
        agentId: job.agentId,
        title: target.title,
        provider: job.provider,
        outcome: "returned",
        detail: latest?.agent.provider ?? null,
      });
    });
    console.error(`[quota-relay] returned ${job.agentId} to review ${latest.id}`);
    return { ok: true, error: null };
  }

  /**
   * Archives the replacement chain and forgets the handoff once the original has reviewed the
   * work. A running replacement defers the whole archive: hiding an agent mid-turn would stop the
   * work being reviewed. Archive is a soft delete, so the replacement's history stays available.
   */
  async function reclaim(api: EngineApi, job: Job): Promise<boolean> {
    // Overlapping turn events may both see the completed review; archive once.
    if (reclaiming.has(job.agentId)) return false;
    reclaiming.add(job.agentId);
    try {
      return await performReclaim(api, job);
    } finally {
      reclaiming.delete(job.agentId);
    }
  }

  async function performReclaim(api: EngineApi, job: Job): Promise<boolean> {
    const current = await jobs();
    const live = current.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
    if (!live) return false;
    const chain = replacementChain(live, current);
    if (chain.length === 0) return false;

    const snapshots = new Map<string, AgentSnapshot>();
    for (const id of chain) {
      let refreshed: AgentRefresh | null = null;
      try {
        refreshed = await withTimeout(api.agents.ref(id).refresh(), TITLE_LOOKUP_MS, "refresh");
      } catch (error) {
        console.error(`[quota-relay] could not refresh the replacement ${id}`, codeOf(error));
        return false;
      }
      const agent = refreshed?.agent ?? null;
      if (agent && !agent.archivedAt && agent.status === "running") return false;
      if (agent) snapshots.set(id, agent);
    }

    let archived = 0;
    for (const id of chain) {
      const agent = snapshots.get(id);
      if (!agent || agent.archivedAt) continue;
      const ref = api.agents.ref(id);
      if (!ref.archive) {
        console.error(`[quota-relay] this host cannot archive the replacement ${id}`);
        return false;
      }
      try {
        await ref.archive();
        archived += 1;
      } catch (error) {
        console.error(`[quota-relay] could not archive the replacement ${id}`, codeOf(error));
        return false;
      }
    }

    // Remember that the review completed before clearing the marker or removing the row, so a
    // crash between those steps is retried by the tick instead of stranding the record.
    const afterArchive = (await jobs()).find(
      (entry) => entry.agentId === job.agentId && entry.kind === "handoff",
    );
    if (!afterArchive || !(await markReviewDone(afterArchive, new Date()))) return false;

    try {
      await api.agents.ref(job.agentId).setMetadata?.({ [HANDED_OFF_KEY]: null });
    } catch (error) {
      console.error("[quota-relay] could not clear the handoff marker", codeOf(error));
      // A host without entity metadata rejects setMetadata even though no marker was ever written.
      // Only keep retrying when the marker is actually still present on the source.
      try {
        const refreshed = await api.agents.ref(job.agentId).refresh();
        const marker = refreshed?.agent?.metadata?.[HANDED_OFF_KEY];
        if (marker !== undefined && marker !== null) return false;
      } catch (refreshError) {
        console.error(`[quota-relay] could not check the handoff marker on ${job.agentId}`, codeOf(refreshError));
        return false;
      }
    }

    await serialize(async () => {
      const list = await jobs();
      const remove = new Set([job.agentId, ...chain]);
      state.jobs = list.filter((entry) => !remove.has(entry.agentId));
      await saveJobs();
    });
    marked.delete(job.agentId);

    await serialize(() =>
      record({
        at: new Date().toISOString(),
        agentId: job.agentId,
        title: afterArchive.title,
        provider: job.provider,
        outcome: "reclaimed",
        detail: archived > 0 ? `${archived} replacement${archived === 1 ? "" : "s"} archived` : "replacement already archived",
      }),
    );
    console.error(`[quota-relay] reclaimed ${job.agentId}; archived ${archived} replacement(s)`);
    return true;
  }

  /**
   * A review turn that failed or was canceled did not finish the review. Keep `returnedAt` as
   * history, but mark the return retryable so the task is not left permanently marked as
   * reviewing. A manual Return ignores `returnRetryAt` and can retry at once.
   */
  async function markReturnFailed(
    job: Job,
    now: Date,
    why: "failed" | "canceled" | "stalled" = "failed",
    notBefore: Date | null = null,
  ): Promise<void> {
    await serialize(async () => {
      const list = await jobs();
      const target = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
      if (!target || target.returnedAt === null || target.returnRetryAt || target.reviewedAt) return;
      target.returnAttempts = (target.returnAttempts ?? 0) + 1;
      // A cancelled review is the user's call, and a review that keeps failing will not be fixed by
      // sending the same brief again. Either stops automatic returns; Return still works by hand.
      if (why === "canceled" || target.returnAttempts >= MAX_RETURN_ATTEMPTS) {
        target.returnedAt = null;
        target.returnRetryAt = null;
        target.returnStoppedAt = now.toISOString();
        await saveJobs();
        const reason = why === "canceled" ? "the review was cancelled" : `${target.returnAttempts} reviews did not complete`;
        console.error(`[quota-relay] stopped automatic returns for ${job.agentId}: ${reason}`);
        return;
      }
      const fallbackRetry = now.getTime() + FALLBACK_DELAY_MS;
      const retryAt = notBefore ? Math.max(fallbackRetry, notBefore.getTime()) : fallbackRetry;
      target.returnRetryAt = new Date(retryAt).toISOString();
      await saveJobs();
    });
  }

  /** Stops automatic returns for a record without touching a review in progress. */
  async function stopAutomaticReturns(agentId: string, reason: string, now: Date): Promise<void> {
    await serialize(async () => {
      const target = (await jobs()).find((entry) => entry.agentId === agentId && entry.kind === "handoff");
      if (!target || target.returnStoppedAt) return;
      target.returnRetryAt = null;
      target.returnStoppedAt = now.toISOString();
      await saveJobs();
      console.error(`[quota-relay] stopped automatic returns for ${agentId}: ${reason}`);
    });
  }

  /**
   * Backs off an automatic return whose reply check could not be read, and stops after the same
   * attempt cap so a broken timeline does not poll every tick forever. A manual Return still works.
   */
  async function deferAutomaticReturn(job: Job, now: Date): Promise<void> {
    await serialize(async () => {
      const target = (await jobs()).find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
      if (!target || target.returnStoppedAt) return;
      target.returnAttempts = (target.returnAttempts ?? 0) + 1;
      if (target.returnAttempts >= MAX_RETURN_ATTEMPTS) {
        target.returnedAt = null;
        target.returnRetryAt = null;
        target.returnStoppedAt = now.toISOString();
        await saveJobs();
        console.error(`[quota-relay] stopped automatic returns for ${job.agentId}: could not verify the original session`);
        return;
      }
      target.returnRetryAt = new Date(now.getTime() + FALLBACK_DELAY_MS).toISOString();
      await saveJobs();
    });
  }

  /** The review turn completed, but archiving needs another pass (for example, a replacement is busy). */
  async function markReviewDone(job: Job, now: Date): Promise<boolean> {
    return serialize(async () => {
      const list = await jobs();
      const target = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
      if (!target || target.returnedAt === null) return false;
      target.reviewedAt = now.toISOString();
      await saveJobs();
      return true;
    });
  }

  async function attemptHandoff(
    api: EngineApi,
    event: TurnEvent,
    settings: Settings,
    turn: TurnContext,
    hop: number,
    reset: Date | null,
    now: Date,
    options: {
      requireConfirm?: boolean;
      manual?: { targets: FallbackTarget[] | null };
      onCreated?: (id: string | null, target: string) => void;
    } = {},
  ): Promise<"handed-off" | "already-moving" | "failed" | "cancelled"> {
    // Turn events may overlap. The first claim creates the only replacement; a parallel event
    // stops here and lets that handoff record its outcome instead of starting a second agent.
    if (moving.has(event.agent.id)) return "already-moving";
    moving.add(event.agent.id);
    try {
      let replaced: Job[] = [];
      // Record the intent before the replacement exists. A plugin reload or crash after the
      // agent is created must not leave the source free to start a second one.
      const claim = await serialize(async (): Promise<"claimed" | "already-moving" | "cancelled"> => {
        const current = await jobs();
        if (current.some((entry) => entry.agentId === event.agent.id && entry.kind === "handoff" && !entry.reviewedAt)) {
          return "already-moving";
        }
        if (
          options.requireConfirm &&
          !current.some((entry) => entry.agentId === event.agent.id && entry.kind === "confirm" && entry.status === "pending")
        ) {
          return "cancelled";
        }
        replaced = current.filter((entry) => entry.agentId === event.agent.id);
        state.jobs = [
          ...current.filter((entry) => entry.agentId !== event.agent.id),
          {
            agentId: event.agent.id,
            provider: event.agent.provider,
            title: event.agent.title,
            kind: "handoff",
            handoffAgentId: null,
            handoffReason: options.manual ? "manual" : "limit",
            dueAt: now.toISOString(),
            baseline: null,
            attempts: 0,
            status: "pending",
            sentAt: null,
            returnedAt: null,
            workspaceId: event.agent.workspaceId ?? null,
            ...(event.agent.model ? { model: event.agent.model } : {}),
          },
        ];
        await saveJobs();
        return "claimed";
      });
      if (claim !== "claimed") return claim;

      const moved = await handoff(api, event, settings, turn, hop, options.manual);
      if (moved.kind !== "failed") {
        const recorded = await serialize(async () => {
          const current = await jobs();
          const row = current.find((entry) => entry.agentId === event.agent.id && entry.kind === "handoff");
          // The user may have dismissed the in-flight record. Do not resurrect it.
          if (!row) return false;
          row.handoffAgentId = moved.kind === "ok" ? moved.id : null;
          row.handoffTarget = formatTarget(moved.target);
          row.handoffReason = options.manual ? "manual" : "limit";
          row.dueAt = now.toISOString();
          row.attempts = 1;
          row.status = "sent";
          row.sentAt = now.toISOString();
          // A stated reset is also tracked in the account cooldown, but keeping it on the row
          // means a lost accounts file cannot cut the wait short. A manual handoff on an account
          // that is not cooling stays on the replacement until the user clicks Return.
          if (options.manual && !reset) {
            row.returnRetryAt = null;
            row.returnStoppedAt = now.toISOString();
          } else {
            row.returnRetryAt = (reset ?? new Date(now.getTime() + FALLBACK_DELAY_MS)).toISOString();
          }
          state.jobs = current;
          await saveJobs();
          await record({
            at: now.toISOString(),
            agentId: event.agent.id,
            title: event.agent.title,
            provider: event.agent.provider,
            outcome: "handed-off",
            detail: moved.kind === "ok" ? formatTarget(moved.target) : `${formatTarget(moved.target)} (no id)`,
          });
          return true;
        });
        if (!recorded) {
          // The record was dismissed while the replacement was being created. Do not leave a
          // durable marker with no record to return it from; stop the orphaned replacement if
          // this host can archive it.
          console.error(`[quota-relay] handoff record for ${event.agent.id} disappeared while creating its replacement`);
          if (moved.kind === "ok") {
            try {
              await api.agents.ref(moved.id).archive?.();
            } catch (error) {
              console.error(`[quota-relay] could not archive the orphaned replacement ${moved.id}`, codeOf(error));
            }
          }
          return "cancelled";
        }
        // The row is the durable block; mark after it so a crash in between is repaired by the
        // next tick's backfill instead of leaving an id in metadata with no Open-able record.
        if (await markHandedOff(api, event.agent.id, moved.kind === "ok" ? moved.id : true)) {
          marked.add(event.agent.id);
        } else {
          marked.delete(event.agent.id);
        }
        options.onCreated?.(moved.kind === "ok" ? moved.id : null, formatTarget(moved.target));
        return "handed-off";
      }

      // The replacement was not created. Remove the intent row and restore any prior rows so
      // attempt counts and pending resumes/confirmations are not lost.
      const hadIntent = await serialize(async () => {
        const current = await jobs();
        const next = current.filter(
          (entry) =>
            !(
              entry.agentId === event.agent.id &&
              entry.kind === "handoff" &&
              entry.status === "pending" &&
              entry.handoffAgentId === null
            ),
        );
        const removed = next.length !== current.length;
        if (removed && replaced.length > 0 && !next.some((entry) => entry.agentId === event.agent.id)) {
          next.push(...replaced);
        }
        state.jobs = next;
        if (removed) await saveJobs();
        return removed;
      });
      return hadIntent ? "failed" : "cancelled";
    } finally {
      moving.delete(event.agent.id);
    }
  }

  async function onTurnAfter(api: EngineApi, event: TurnEvent): Promise<void> {
    const settings = await readSettings();
    if (!settings?.enabled) return;
    if (event.agent.background) return;
    // The original was sent back to review the replacement. Its first completed turn means the
    // review is done: archive the chain and forget the handoff. A limit or a failed turn keeps the
    // record, and makes the return retryable: the account may have run out again, or the review
    // may need another attempt, while the replacement is still the only way the task is moving.
    let returning = (await jobs()).find(
      (entry) =>
        entry.agentId === event.agent.id &&
        entry.kind === "handoff" &&
        entry.returnedAt !== null &&
        !entry.returnRetryAt &&
        !entry.reviewedAt,
    );
    const now = new Date();
    if (event.outcome.kind === "canceled") {
      if (returning) await markReturnFailed(returning, now, "canceled");
      return;
    }

    const turn = await readTurn(api, event.agent.id, event.turnId);
    const failed = event.outcome.kind === "failed" ? event.outcome.error : null;

    // Only a stop the provider itself reported may act unattended. Prose from the assistant is a
    // proposal, queued for the user instead: a repo file or a tool result the agent quoted must
    // not be able to send prompts or start agents on another vendor. Known provider-synthetic
    // notices emitted as normal replies qualify only when the turn ended on one: a limit usually
    // lands in the middle of work, and a notice the agent worked on past was not this turn's stop.
    // Paseo echoes every failed turn into the timeline as `[System Error] …`, with no turnId, so a
    // turn that ends right after (a queued background-task notification) reads that echo as its
    // own. The failed turn already reported the stop; the echo is not new prose.
    const assistantMessages = turn.assistant.filter(
      (text) => !text.startsWith(SYSTEM_ERROR_PREFIX) && text.trim().length > 0,
    );
    const synthetic =
      turn.ending !== null && isSyntheticProviderLimit(event.agent.provider, turn.ending) ? turn.ending : null;
    const structured =
      (failed && isStructuredLimit(failed.message, failed.code)
        ? failed.message.trim() || failed.code || "limit reached"
        : null) ??
      turn.errors.find((text) => isLimitNotice(text)) ??
      synthetic;
    // Only the failed turn's own error counts: an error inside a turn that went on was recovered.
    const disconnected =
      settings.resumeAfterDisconnect && !structured && failed !== null && isConnectionFailure(failed.message, failed.code);
    // A stop the provider reported outranks limit-looking prose in the same turn.
    const heuristic = structured || disconnected
      ? null
      : assistantMessages.find((text) => isLimitNotice(text)) ?? null;
    const notice = structured ?? heuristic;
    const turnSucceeded =
      event.outcome.kind === "completed" &&
      !notice &&
      turn.errors.length === 0 &&
      (assistantMessages.length > 0 || turn.toolCalls > 0);

    // The review had started working, so its brief arrived. Sending it again after the reset would
    // restart a review that may be long finished: one turn can run on for hours. Close the return and
    // treat this as any other stop.
    if (returning && structured && turn.toolCalls > 0 && (await reclaim(api, returning))) {
      event = { ...event, agent: { ...event.agent, metadata: { ...event.agent.metadata, [HANDED_OFF_KEY]: null } } };
      returning = undefined;
    }

    if (returning) {
      const reset = notice && structured ? parseResetAt(notice, now) : null;
      if (notice && structured && coversWholeAccount(event.agent.provider, limitScope(notice))) {
        const source = await api.agents.ref(event.agent.id).refresh().catch(() => null);
        await serialize(async () => {
          const current = await accounts();
          const next = recordAccount(current, event.agent.provider, reset, limitScope(notice), now, modelOf(source?.agent));
          if (next !== current) {
            usageCache = null;
            await saveAccounts(next);
          }
        });
      } else if (turnSucceeded) {
        await quotaWorks(api, event, turn, now);
      }
      // A prose-only limit is untrusted elsewhere, so it cannot stand in for a successful review.
      if (event.outcome.kind === "completed" && notice === null) {
        if (!(await reclaim(api, returning))) await markReviewDone(returning, now);
      } else {
        await markReturnFailed(returning, now, "failed", reset);
      }
      return;
    }

    if (notice || disconnected) event = await withSessionName(api, event);

    if (!notice) {
      if (turnSucceeded) {
        await dropRows(event.agent.id, (entry) => entry.kind === "confirm" && entry.status === "pending");
        await quotaWorks(api, event, turn, now);
      }
      if (disconnected && !(await handedOff(api, event.agent))) {
        await scheduleResume(api, event, now, { cause: "connection" });
      }
      return;
    }

    const reset = parseResetAt(notice, now);
    const provider = event.agent.provider;
    const hop = Number(event.agent.metadata?.[HOP_KEY] ?? 0);

    // A cooldown inferred from prose could park an account for hours; only a reported stop counts.
    if (structured && coversWholeAccount(provider, limitScope(notice))) {
      await serialize(async () => {
        const current = await accounts();
        const next = recordAccount(current, provider, reset, limitScope(notice), now, event.agent.model);
        if (next !== current) {
          usageCache = null;
          await saveAccounts(next);
        }
      });
    }

    // One stop, one replacement. A later turn on the source (an automatic follow-up, a retry, or
    // a message the user sent after the handoff) must never reopen the task: resuming it would
    // run the old agent beside the replacement, and a second limit would create a duplicate.
    if (await handedOff(api, event.agent)) {
      console.error(`[quota-relay] ${event.agent.id} was already handed off; ignoring this stop`);
      return;
    }

    if (!structured) {
      await serialize(async () => {
        const current = await jobs();
        // A handoff may have been recorded while this notice was being read. A resume that a
        // reported stop scheduled outranks prose: replacing it would leave nothing to send.
        if (
          current.some(
            (entry) =>
              entry.agentId === event.agent.id &&
              (entry.kind === "handoff" || (entry.kind === "resume" && entry.status === "pending")),
          )
        ) {
          return;
        }
        state.jobs = [
          ...current.filter((entry) => entry.agentId !== event.agent.id),
          {
            agentId: event.agent.id,
            provider,
            title: event.agent.title,
            kind: "confirm",
            handoffAgentId: null,
            // The reset the notice names, so a confirmation waits for it instead of sending into a
            // limit that has not lifted. Without one, a confirmation sends at once.
            dueAt: (reset && reset.getTime() > now.getTime() ? reset : now).toISOString(),
            baseline: null,
            attempts: 0,
            status: "pending",
            sentAt: null,
            returnedAt: null,
            workspaceId: event.agent.workspaceId ?? null,
            turnId: event.turnId ?? null,
            subagent: Boolean(event.agent.parentAgentId),
            transient: !isSubscriptionLimit(notice, undefined, reset),
            scope: limitScope(notice),
          },
        ];
        await saveJobs();
      });
      return;
    }

    // A bare 429 clears in minutes: moving the task to another vendor would cost far more than
    // waiting. A sub-agent belongs to its parent, so it is resumed in place, never replaced.
    const transient = !isSubscriptionLimit(notice, failed?.code, reset);
    if (!transient && settings.reclaimAfterReset && !event.agent.parentAgentId) {
      if (await directReturnOnReplacementLimit(api, event.agent.id, settings, now)) return;
    }
    const canMove =
      settings.autoSwitch &&
      parseChain(settings.fallbackChain).length > 0 &&
      !transient &&
      !event.agent.parentAgentId &&
      !resetsSoon(reset ?? coolingUntil(await accounts(), provider, now), now);

    if (canMove && Number.isFinite(hop) && hop < settings.maxHops) {
      const result = await attemptHandoff(api, event, settings, turn, hop, reset, now);
      if (result !== "failed") return;
    }

    await scheduleResume(api, event, now, { reset, transient });
  }

  /** Queues the next continue for a reported stop, or gives up once its tries are used. */
  async function scheduleResume(
    api: EngineApi,
    event: TurnEvent,
    now: Date,
    stop: { cause: "connection" } | { cause?: undefined; reset: Date | null; transient: boolean },
  ): Promise<void> {
    const provider = event.agent.provider;
    const baseline =
      (await withTimeout(api.agents.ref(event.agent.id).refresh(), TITLE_LOOKUP_MS, "refresh").catch(() => null))?.agent
        ?.lastUserMessageAt ?? now.toISOString();
    await serialize(async () => {
      const current = await jobs();
      // A handoff recorded while this event was reading must not be replaced by a resume row: the
      // source would then become resumable beside the replacement, and its next limit would hand
      // the same task off a second time.
      if (current.some((entry) => entry.agentId === event.agent.id && entry.kind === "handoff" && !entry.reviewedAt)) return;
      const prior = current.find((job) => job.agentId === event.agent.id && job.kind === "resume");
      // A limit already waiting for its reset outranks a dropped connection: replacing it would
      // send into the limit within minutes.
      if (stop.cause === "connection" && prior?.kind === "resume" && prior.status === "pending" && !prior.cause) return;
      // Tries are counted per cause, so an unstable network cannot use up a limit's tries.
      let attempts = 0;
      if (prior && prior.cause === stop.cause) {
        if (prior.status === "sent" && prior.sentAt !== null && now.getTime() - Date.parse(prior.sentAt) < SAME_STOP_MS) {
          attempts = prior.attempts;
        } else if (prior.status === "pending") {
          // A continue still being sent can fail before the sender records its attempt. Count it for
          // both limit and connection stops, or a fast repeated limit never reaches the cap.
          // With no network a turn can also fail while a reconnect waits, so connection stops count
          // that in-flight send too.
          attempts = prior.attempts + (sending.has(event.agent.id) ? 1 : 0);
        }
      }
      if (attempts >= maxAttempts(stop.cause)) {
        state.jobs = current.filter((job) => job.agentId !== event.agent.id);
        await saveJobs();
        console.error(`[quota-relay] giving up on ${event.agent.id}`);
        await record({
          at: now.toISOString(),
          agentId: event.agent.id,
          title: event.agent.title,
          provider,
          outcome: "gave-up",
          detail:
            stop.cause === "connection"
              ? `the connection failed again after ${attempts} continues`
              : `${attempts} automatic continues stopped again`,
        });
        return;
      }

      const base =
        stop.cause === "connection"
          ? new Date(now.getTime() + reconnectWait(attempts))
          : await dueWhen(provider, stop.reset, stop.transient, now);
      const due = new Date(base.getTime() + jitter());

      state.jobs = [
        ...current.filter((job) => job.agentId !== event.agent.id),
        {
          agentId: event.agent.id,
          provider,
          title: event.agent.title,
          kind: "resume",
          handoffAgentId: null,
          dueAt: due.toISOString(),
          baseline,
          attempts,
          status: "pending",
          sentAt: null,
          returnedAt: null,
          workspaceId: event.agent.workspaceId ?? null,
          ...(stop.cause ? { cause: stop.cause } : stop.transient ? {} : limitHit(now, event.agent.model)),
        },
      ];
      await saveJobs();
    });
  }

  /** Sends every due resume whose agent is idle and has not heard from the user since. */
  async function tick(api: EngineApi): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      // Load before flushing so expired entries pruned on startup are persisted on the first tick.
      const schedule = await jobs();
      const currentAccounts = await accounts();
      if (dirty) await serialize(saveJobs);
      if (accountsDirty) await serialize(persistAccounts);
      // The common case is nothing waiting: answer it from memory, without a settings read.
      const hasResume = schedule.some((job) => job.kind === "resume" && job.status === "pending");
      // A handoff row always deserves a pass: it may need its durable marker backfilled, even when
      // automatic returns are off and it has no replacement id.
      const hasHandoff = schedule.some((job) => job.kind === "handoff");
      const hasCooling = Object.keys(currentAccounts).length > 0;
      if (!hasResume && !hasHandoff && !hasCooling) return;
      if (!hasResume && !hasHandoff && hasCooling) {
        await reconcileCoolingAccounts(api, new Date(), { maxAgeMs: 60_000, timeoutMs: 3_000 });
        return;
      }
      const settings = await readSettings();
      if (!settings?.enabled) return;
      // Sent handoffs recorded before the marker existed get it once, so dismissing or pruning the
      // row cannot let the source be revived later. A pending row is an in-flight handoff; it is
      // already the durable block, and its marker is written with the replacement id when done.
      for (const job of schedule.filter(
        (entry) =>
          entry.kind === "handoff" &&
          entry.status === "sent" &&
          entry.returnedAt === null &&
          !entry.reviewedAt &&
          !marked.has(entry.agentId),
      )) {
        // An ambiguous handoff has no replacement id; `true` still blocks a second one.
        if (await markHandedOff(api, job.agentId, job.handoffAgentId ?? true)) marked.add(job.agentId);
      }
      const now = new Date();
      await reconcileCoolingAccounts(api, now, { maxAgeMs: 60_000, timeoutMs: 3_000 });
      await checkEarlyResets(api, now);

      // An archived replacement unlocks its source even when automatic returns are off.
      for (const job of await jobs()) {
        if (stalePendingClaim(job, now)) {
          await dropRows(job.agentId, (entry) => entry.kind === "handoff" && entry.status === "pending" && entry.handoffAgentId === null);
          console.error(`[quota-relay] dropped a stale handoff claim for ${job.agentId}`);
          continue;
        }
        if (job.kind !== "handoff" || job.handoffAgentId === null) continue;
        const list = await jobs();
        const live = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
        if (live && (await replacementChainDead(api, live, list))) await releaseDeadHandoff(api, live);
      }

      const current = await jobs();
      const perAccount = new Map<string, number>();
      // A source whose task already moved must never be resumed from a stale row (for example one
      // written before the one-handoff guard, or by a race). Keep the handoff record for the UI.
      const handedOffAgents = new Set(
        current.filter((entry) => entry.kind === "handoff").map((entry) => entry.agentId),
      );

      for (const job of current.filter(
        (entry) => entry.kind === "resume" && entry.status === "pending" && Date.parse(entry.dueAt) <= now.getTime(),
      )) {
        if (handedOffAgents.has(job.agentId)) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
          continue;
        }
        if (underActiveReview(job.agentId, current)) continue;
        if (job.cause === "connection" && !settings.resumeAfterDisconnect) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "resuming after connection failures was turned off" });
          continue;
        }
        if (job.attempts >= maxAttempts(job.cause)) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: `${job.attempts} continues already sent`, outcome: "gave-up" });
          continue;
        }
        // A shared reset must not turn into a burst: each account sends at most N per tick.
        if ((perAccount.get(job.provider) ?? 0) >= PER_ACCOUNT_PER_TICK) continue;

        let refreshed: AgentRefresh | null = null;
        try {
          refreshed = await api.agents.ref(job.agentId).refresh();
        } catch (error) {
          console.error(`[quota-relay] could not refresh ${job.agentId}`, codeOf(error));
          continue;
        }
        const snapshot = refreshed?.agent ?? null;
        if (!snapshot || snapshot.archivedAt) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "the agent was archived or deleted" });
          continue;
        }
        // Someone is already working in this agent; do not interrupt or queue behind it.
        if (snapshot.status === "running") continue;
        // A handoff marker outlives the jobs row. A stale resume row must not revive the source
        // after its record was dismissed or pruned unless its replacement has been archived.
        if (await hasActiveHandoffMarker(api, job.agentId, snapshot.metadata?.[HANDED_OFF_KEY])) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
          continue;
        }
        // The user wrote to the agent after this stop, so the stop is theirs to handle.
        if (job.baseline && snapshot.lastUserMessageAt && Date.parse(snapshot.lastUserMessageAt) > Date.parse(job.baseline)) {
          const reply = await userReplySince(api, job.agentId, job.baseline);
          if (reply === "user") {
            await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "the user wrote to the agent after the stop" });
            continue;
          }
          // If the timeline could not be read, keep the row and retry; dropping it on a transient
          // failure would lose the resume for good. A read that keeps failing ends the wait.
          if (reply === "unknown") {
            if (now.getTime() - Date.parse(job.dueAt) > UNREADABLE_GIVE_UP_MS) {
              await dropRows(job.agentId, (entry) => entry.kind !== "handoff", {
                reason: "the agent's recent messages could not be read",
              });
            }
            continue;
          }
        }
        // Paseo may name a session after the stop that scheduled this row. Keep that name.
        const liveTitle = sessionDisplayName(snapshot.title, refreshed?.project?.workspaceName);

        // A cancel, a re-plan, or a handoff may have landed while this loop awaited; never send
        // for a stale row, and never revive a source whose task already moved.
        if (moving.has(job.agentId)) continue;
        const list = await jobs();
        if (list.some((entry) => entry.agentId === job.agentId && entry.kind === "handoff")) continue;
        if (underActiveReview(job.agentId, list)) continue;
        const live = list.find(
          (entry) =>
            entry.agentId === job.agentId &&
            entry.kind === "resume" &&
            entry.dueAt === job.dueAt &&
            entry.status === "pending",
        );
        if (!live) continue;
        if (moving.has(job.agentId)) continue;
        if (sending.has(job.agentId)) continue;
        sending.add(job.agentId);
        try {
          try {
            await api.agents.ref(job.agentId).send(promptFor(job));
          } catch (error) {
            // A failed send is an attempt too, with a longer wait each time; otherwise every tick
            // would retry a broken provider.
            await serialize(async () => {
              const list = await jobs();
              const target = list.find(
                (entry) =>
                  entry.agentId === job.agentId &&
                  entry.kind === "resume" &&
                  entry.dueAt === job.dueAt &&
                  entry.status === "pending",
              );
              if (!target) return;
              target.attempts += 1;
              const wait = target.cause === "connection" ? reconnectWait(target.attempts) : backoff(target.attempts);
              target.dueAt = new Date(Date.now() + wait).toISOString();
              await saveJobs();
            });
            console.error(`[quota-relay] could not continue ${job.agentId}`, codeOf(error));
            continue;
          }

          perAccount.set(job.provider, (perAccount.get(job.provider) ?? 0) + 1);
          await serialize(async () => {
            const list = await jobs();
            const target = list.find(
              (entry) =>
                entry.agentId === job.agentId &&
                entry.kind === "resume" &&
                entry.dueAt === job.dueAt &&
                entry.status === "pending",
            );
            if (!target) return;
            // A rename is the current displayed name; keep it for the history row we are about to write.
            if (liveTitle && target.title !== liveTitle) target.title = liveTitle;
            target.status = "sent";
            target.sentAt = new Date().toISOString();
            target.attempts += 1;
            await saveJobs();
            await record({
              at: target.sentAt,
              agentId: job.agentId,
              title: target.title,
              provider: job.provider,
              outcome: "resumed",
              detail: target.cause === "connection" ? "after a connection failure" : target.early ? "the limit reset early" : null,
            });
          });
          console.error(`[quota-relay] continued ${job.agentId}`);
        } finally {
          sending.delete(job.agentId);
        }
      }

      // A completed review whose archive was deferred (a replacement was still working, or the
      // archive failed) keeps retrying without sending the review prompt again.
      for (const job of current.filter(
        (entry) => entry.kind === "handoff" && entry.returnedAt !== null && entry.reviewedAt,
      )) {
        const last = Date.parse(job.reviewedAt as string);
        if (Number.isFinite(last) && now.getTime() - last < RECLAIM_RETRY_MS) continue;
        if (!(await reclaim(api, job))) await markReviewDone(job, now);
      }

      // A review whose turn event never arrived (a plugin reload or daemon restart mid-review, or a
      // crash between archiving and recording it) would otherwise read as "in progress" forever.
      for (const job of current.filter(
        (entry) =>
          entry.kind === "handoff" &&
          entry.returnedAt !== null &&
          !entry.returnRetryAt &&
          !entry.reviewedAt &&
          now.getTime() - Date.parse(entry.returnedAt) > REVIEW_STALL_MS,
      )) {
        let source: AgentRefresh | null = null;
        try {
          source = await api.agents.ref(job.agentId).refresh();
        } catch (error) {
          console.error(`[quota-relay] could not refresh the source ${job.agentId}`, codeOf(error));
          continue;
        }
        if (source?.agent?.status === "running") continue;
        await markReturnFailed(job, now, "stalled");
      }

      // A handoff waits for the stopped account's reset. Once that account has quota again and
      // every replacement is idle, the original is sent back to review the work; its next
      // completed turn archives the chain. Manual returns use the same path from the screen.
      if (settings.reclaimAfterReset) {
        for (const job of current.filter(
          (entry) => {
            if (entry.kind !== "handoff" || entry.handoffAgentId === null) return false;
            if (entry.returnStoppedAt) return false;
            const retryPending = entry.returnRetryAt !== undefined && entry.returnRetryAt !== null;
            // A non-null returnedAt without a retry marker is a review in progress.
            if (entry.returnedAt !== null && !retryPending) return false;
            // An intermediate replacement is archived when the root returns; do not also send it a
            // review. Once a manual return is already under way, let it finish or retry.
            if (entry.returnedAt === null && isIntermediateHandoff(entry, current)) return false;
            const chain = replacementChain(entry, current);
            const descendantReviewing = chain.some((id) => {
              const row = current.find((candidate) => candidate.agentId === id && candidate.kind === "handoff");
              return row !== undefined && row.returnedAt !== null;
            });
            if (descendantReviewing) return false;
            if (!retryPending) return true;
            const retryAt = Date.parse(entry.returnRetryAt as string);
            return Number.isFinite(retryAt) && retryAt <= now.getTime();
          },
        )) {
          if ((perAccount.get(job.provider) ?? 0) >= PER_ACCOUNT_PER_TICK) continue;
          const result = await sendReturn(api, job, settings, now);
          if (result.ok) {
            perAccount.set(job.provider, (perAccount.get(job.provider) ?? 0) + 1);
          } else if (result.error === RETURN_SOURCE_GONE || result.error === RETURN_REPLACEMENT_GONE) {
            // Nothing can ever return to an archived original, or review a chain whose replacements
            // are all archived; stop polling it. Clear the marker when every replacement is gone so
            // the original session can be relayed again if it hits a later limit.
            if (result.error === RETURN_REPLACEMENT_GONE) {
              await releaseDeadHandoff(api, job);
            } else {
              await dropRows(job.agentId, (entry) => entry.kind === "handoff");
            }
            const what = result.error === RETURN_SOURCE_GONE ? "the original agent is gone" : "every replacement is gone";
            console.error(`[quota-relay] dropped the handoff record for ${job.agentId}: ${what}`);
          } else if (result.error === RETURN_SOURCE_USED) {
            await stopAutomaticReturns(job.agentId, "the original session was used since the handoff", now);
          } else if (result.error === RETURN_SOURCE_UNKNOWN) {
            await deferAutomaticReturn(job, now);
          }
        }
      }
    } finally {
      ticking = false;
    }
  }

  /**
   * The names and projects Paseo currently shows for its agents. A limit often lands before Paseo
   * has titled the session, so a task saved then carries no title; the live list has the name by
   * the time a waiting row is read. A failed read is not fatal: stored titles remain.
   */
  async function liveAgents(api: AgentNamesApi): Promise<Map<string, LiveAgent>> {
    const agents = new Map<string, LiveAgent>();
    if (!api.agents.list) return agents;
    try {
      const result = await api.agents.list({ timeout: 2_000 });
      for (const entry of result?.entries ?? []) {
        const id = entry?.agent?.id;
        if (typeof id !== "string") continue;
        const projectName = entry?.project?.projectName;
        const workspaceId = entry?.agent?.workspaceId;
        agents.set(id, {
          displayName: sessionDisplayName(entry?.agent?.title, entry?.project?.workspaceName),
          projectName: typeof projectName === "string" && projectName.trim() ? projectName : null,
          workspaceId: typeof workspaceId === "string" && workspaceId.trim() ? workspaceId : null,
        });
      }
    } catch (error) {
      console.error("[quota-relay] could not read agent names; keeping stored titles", codeOf(error));
    }
    return agents;
  }

  async function list(api?: ListApi): Promise<{ jobs: WaitingJob[]; accounts: Accounts; history: HistoryEntry[] }> {
    const current = await jobs();
    const [live, currentAccounts] = await Promise.all([
      api ? liveAgents(api) : Promise.resolve(new Map<string, LiveAgent>()),
      reconcileCoolingAccounts(api, new Date(), { maxAgeMs: 15_000, timeoutMs: 2_000 }),
    ]);
    return {
      // The waiting list names the session as Paseo shows it now, not as it was at the stop.
      jobs: current.map((job) => {
        const agent = live.get(job.agentId);
        // A live session with no name is not a reason to resurrect the old one.
        return {
          ...job,
          title: agent ? agent.displayName : job.title,
          projectName: agent?.projectName ?? null,
          workspaceId: agent?.workspaceId ?? job.workspaceId ?? null,
        };
      }),
      accounts: currentAccounts,
      // History shows the name Paseo uses now, falling back to the name saved with the outcome.
      history: (await history()).map((entry) => {
        const title = live.get(entry.agentId)?.displayName ?? entry.title;
        return title === entry.title ? entry : { ...entry, title };
      }),
    };
  }

  /**
   * Removes a scheduled row, or a handoff record when `kind` is `handoff`. Cancelling a resume or
   * confirm must not delete a handoff written concurrently by another turn; only Dismiss does.
   */
  async function cancel(agentId: string, kind?: Job["kind"]): Promise<boolean> {
    return serialize(async () => {
      const current = await jobs();
      if (kind === "handoff") {
        const row = current.find((entry) => entry.agentId === agentId && entry.kind === "handoff");
        // Dismissing an intermediate replacement would break its chain; let the root finish first.
        if (row && isIntermediateHandoff(row, current)) return false;
      }
      const next = current.filter((job) => {
        if (job.agentId !== agentId) return true;
        if (kind === "handoff") return false;
        if (kind) return job.kind !== kind;
        return job.kind === "handoff";
      });
      const changed = next.length !== current.length;
      const unsent = current.find((job) => !next.includes(job) && job.kind !== "handoff" && job.status === "pending");
      state.jobs = next;
      if (changed) await saveJobs();
      if (unsent) {
        await record({
          at: new Date().toISOString(),
          agentId,
          title: unsent.title,
          provider: unsent.provider,
          outcome: "cancelled",
          detail: "you cancelled it",
        });
      }
      return changed;
    });
  }

  /** Sends now for a scheduled or inferred stop, after re-checking every guard a tick uses. */
  async function performResumeNow(api: EngineApi, agentId: string): Promise<{ ok: boolean; error: string | null }> {
    const settings = await readSettings();
    if (!settings?.enabled) return { ok: false, error: "Automatic resumes are off" };

    let current = await jobs();
    // The task already moved. Continuing the source here would run it beside the replacement and
    // the next limit would hand the same task off again. Drop any stale resume row, keep the record.
    const handoffRow = current.find((entry) => entry.agentId === agentId && entry.kind === "handoff");
    if (handoffRow) {
      if (handoffRow.reviewedAt) {
        await reclaim(api, handoffRow);
        await api.agents.ref(agentId).setMetadata?.({ [HANDED_OFF_KEY]: null }).catch(() => undefined);
        marked.delete(agentId);
        current = await jobs();
      } else if (stalePendingClaim(handoffRow, new Date())) {
        await dropRows(agentId, (entry) => entry.kind === "handoff" && entry.status === "pending" && entry.handoffAgentId === null);
        current = await jobs();
      } else if (await replacementChainDead(api, handoffRow, current)) {
        await releaseDeadHandoff(api, handoffRow);
        current = await jobs();
      } else {
        await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
        return { ok: false, error: "This session was handed off to another agent" };
      }
    }
    if (underActiveReview(agentId, current)) {
      return { ok: false, error: "The original session is already reviewing" };
    }

    const job = current.find((entry) => entry.agentId === agentId && entry.status === "pending");
    if (!job) return { ok: false, error: "Nothing is scheduled for this agent" };

    let refreshed: AgentRefresh | null = null;
    try {
      refreshed = await api.agents.ref(agentId).refresh();
    } catch {
      return { ok: false, error: "Could not read the agent" };
    }
    const snapshot = refreshed?.agent ?? null;
    if (!snapshot || snapshot.archivedAt) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the agent was archived or deleted" });
      return { ok: false, error: "The agent is gone" };
    }
    if (await hasActiveHandoffMarker(api, agentId, snapshot.metadata?.[HANDED_OFF_KEY])) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
      return { ok: false, error: "This session was handed off to another agent" };
    }
    // Confirming a heuristic limit either hands off (when auto-switch is enabled and eligible)
    // or schedules a resume for the stated reset instead of sending into an active limit.
    if (job.kind === "confirm") {
      const now = new Date();
      const dueMs = Date.parse(job.dueAt);
      const reset = Number.isFinite(dueMs) && dueMs > now.getTime() ? new Date(dueMs) : null;
      const scope = job.scope ?? "unknown";
      const hop = Number(snapshot.metadata?.[HOP_KEY] ?? 0);
      const workspaceId = snapshot.workspaceId ?? job.workspaceId ?? null;
      const chain = parseChain(settings.fallbackChain);
      const canMove =
        settings.autoSwitch &&
        !job.transient &&
        !job.subagent &&
        Number.isFinite(hop) &&
        hop < settings.maxHops &&
        Boolean(workspaceId) &&
        Boolean(api.workspaces) &&
        candidateTargets(chain, job.provider).length > 0 &&
        !resetsSoon(reset ?? coolingUntil(await accounts(), job.provider, now), now);
      if (canMove && snapshot.status === "running") {
        return { ok: false, error: "The agent is running" };
      }
      if (reset && coversWholeAccount(job.provider, scope)) {
        await serialize(async () => {
          const list = await jobs();
          const stillConfirm = list.some(
            (entry) => entry.agentId === agentId && entry.kind === "confirm" && entry.status === "pending",
          );
          if (!stillConfirm || list.some((entry) => entry.agentId === agentId && entry.kind === "handoff")) return;
          const currentAccounts = await accounts();
          const next = recordAccount(currentAccounts, job.provider, reset, scope, now, modelOf(snapshot));
          if (next !== currentAccounts) {
            usageCache = null;
            await saveAccounts(next);
          }
        });
      }
      if (canMove) {
        const liveTitle = sessionDisplayName(snapshot.title, refreshed?.project?.workspaceName) ?? job.title;
        const turn = await readTurn(api, agentId, job.turnId ?? null);
        const syntheticEvent: TurnEvent = {
          agent: {
            id: agentId,
            provider: job.provider,
            title: liveTitle,
            workspaceId,
            cwd: snapshot.cwd ?? undefined,
            metadata: snapshot.metadata ?? null,
            parentAgentId: null,
            model: modelOf(snapshot),
          },
          turnId: job.turnId ?? null,
          outcome: { kind: "completed" },
        };
        const result = await attemptHandoff(api, syntheticEvent, settings, turn, hop, reset, now, {
          requireConfirm: true,
        });
        if (result === "handed-off") return { ok: true, error: null };
        if (result === "already-moving") return { ok: false, error: "This session was handed off to another agent" };
        if (result === "cancelled") return { ok: false, error: "Nothing is scheduled for this agent" };

        const base = await dueWhen(job.provider, reset, Boolean(job.transient), now);
        const scheduled = await serialize(async () => {
          const list = await jobs();
          if (list.some((entry) => entry.agentId === agentId && entry.kind === "handoff")) return false;
          state.jobs = [
            ...list.filter((entry) => entry.agentId !== agentId),
            {
              agentId,
              provider: job.provider,
              title: liveTitle,
              kind: "resume",
              handoffAgentId: null,
              dueAt: new Date(base.getTime() + jitter()).toISOString(),
              baseline: snapshot.lastUserMessageAt ?? now.toISOString(),
              attempts: 0,
              status: "pending",
              sentAt: null,
              returnedAt: null,
              workspaceId: workspaceId ?? null,
              ...(job.transient ? {} : limitHit(now, modelOf(snapshot))),
            },
          ];
          await saveJobs();
          return true;
        });
        return scheduled
          ? { ok: true, error: null }
          : { ok: false, error: "This session was handed off to another agent" };
      }
      const waitUntil = reset ?? coolingUntil(await accounts(), job.provider, now);
      if (waitUntil && waitUntil.getTime() > now.getTime()) {
        const liveTitle = sessionDisplayName(snapshot.title, refreshed?.project?.workspaceName);
        const scheduled = await serialize(async () => {
          const list = await jobs();
          const target = list.find((entry) => entry.agentId === agentId && entry.kind === "confirm" && entry.status === "pending");
          if (!target || list.some((entry) => entry.agentId === agentId && entry.kind === "handoff")) return false;
          if (liveTitle && target.title !== liveTitle) target.title = liveTitle;
          target.kind = "resume";
          target.dueAt = new Date(waitUntil.getTime() + jitter()).toISOString();
          target.baseline = snapshot.lastUserMessageAt ?? now.toISOString();
          if (!target.transient) Object.assign(target, limitHit(now, modelOf(snapshot)));
          await saveJobs();
          return true;
        });
        return scheduled ? { ok: true, error: null } : { ok: false, error: "Nothing is scheduled for this agent" };
      }
    }
    if (snapshot.status === "running") return { ok: false, error: "The agent is running" };
    if (job.baseline && snapshot.lastUserMessageAt && Date.parse(snapshot.lastUserMessageAt) > Date.parse(job.baseline)) {
      const reply = await userReplySince(api, agentId, job.baseline);
      if (reply === "user") {
        await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the user wrote to the agent after the stop" });
        return { ok: false, error: "You replied to this agent since the stop" };
      }
      if (reply === "unknown") return { ok: false, error: "Could not verify whether you replied to this agent" };
    }

    const liveTitle = sessionDisplayName(snapshot.title, refreshed?.project?.workspaceName);

    // A handoff may have been recorded, or still be creating its replacement, while this agent
    // was being refreshed. Never send the continue prompt into that window.
    if (moving.has(agentId)) return { ok: false, error: "This session was handed off to another agent" };
    const liveList = await jobs();
    const activeHandoff = liveList.find(
      (entry) =>
        entry.agentId === agentId &&
        entry.kind === "handoff" &&
        !entry.reviewedAt &&
        !stalePendingClaim(entry, new Date()),
    );
    if (activeHandoff) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
      return { ok: false, error: "This session was handed off to another agent" };
    }
    if (underActiveReview(agentId, liveList)) {
      return { ok: false, error: "The original session is already reviewing" };
    }
    if (moving.has(agentId)) return { ok: false, error: "This session was handed off to another agent" };

    try {
      await api.agents.ref(agentId).send(promptFor(job));
    } catch (error) {
      return { ok: false, error: `Could not send (${codeOf(error)})` };
    }

    await serialize(async () => {
      const list = await jobs();
      const target = list.find(
        (entry) =>
          entry.agentId === agentId &&
          entry.kind === job.kind &&
          entry.dueAt === job.dueAt &&
          entry.status === "pending",
      );
      if (!target) return;
      if (liveTitle && target.title !== liveTitle) target.title = liveTitle;
      target.status = "sent";
      target.sentAt = new Date().toISOString();
      target.attempts += 1;
      await saveJobs();
      await record({
        at: target.sentAt,
        agentId,
        title: target.title,
        provider: target.provider,
        outcome: "resumed",
        detail: "manual",
      });
    });
    return { ok: true, error: null };
  }

  async function resumeNow(api: EngineApi, agentId: string): Promise<{ ok: boolean; error: string | null }> {
    if (sending.has(agentId)) return { ok: false, error: "A continue is already being sent" };
    sending.add(agentId);
    try {
      return await performResumeNow(api, agentId);
    } finally {
      sending.delete(agentId);
    }
  }

  /** Sends the original session back now, without waiting for the account's reset. */
  async function returnNow(api: EngineApi, agentId: string): Promise<{ ok: boolean; error: string | null }> {
    const settings = await readSettings();
    if (!settings?.enabled) return { ok: false, error: "Automatic resumes are off" };

    const current = await jobs();
    const job = current.find((entry) => entry.agentId === agentId && entry.kind === "handoff");
    if (!job) return { ok: false, error: "This session has no handoff record" };
    if (job.returnedAt && !job.returnRetryAt) return { ok: false, error: "The original session is already reviewing" };
    const ancestorReturning = current.some(
      (entry) =>
        entry.kind === "handoff" &&
        entry.agentId !== agentId &&
        entry.returnedAt !== null &&
        replacementChain(entry, current).includes(agentId),
    );
    if (ancestorReturning) return { ok: false, error: "The handoff record changed" };
    const result = await sendReturn(api, job, settings, new Date(), true);
    if (result.error === RETURN_REPLACEMENT_GONE) await releaseDeadHandoff(api, job);
    else if (result.error === RETURN_SOURCE_GONE) await dropRows(agentId, (entry) => entry.kind === "handoff");
    return result;
  }

  /** Hands an agent off immediately on user request, even when automatic switching is off. */
  async function handoffNow(
    api: EngineApi,
    agentId: string,
    targetText?: string,
  ): Promise<{ ok: boolean; handoffAgentId: string | null; target: string | null; error: string | null }> {
    const trimmed = targetText?.trim() ?? "";
    const explicitTargets = trimmed ? parseChain(trimmed) : null;
    if (trimmed && (!explicitTargets || explicitTargets.length === 0)) {
      return { ok: false, handoffAgentId: null, target: null, error: "Could not parse the target account" };
    }
    const settings = (await readSettings()) ?? relaySettings.schema.parse({});
    let refreshed: AgentRefresh | null = null;
    try {
      refreshed = await api.agents.ref(agentId).refresh();
    } catch {
      return { ok: false, handoffAgentId: null, target: null, error: "Could not read the agent" };
    }
    const snapshot = refreshed?.agent ?? null;
    if (!snapshot || snapshot.archivedAt) {
      return { ok: false, handoffAgentId: null, target: null, error: "The agent is gone" };
    }
    if (snapshot.status === "running") {
      return { ok: false, handoffAgentId: null, target: null, error: "Wait for the current turn to finish before handing off" };
    }
    if (snapshot.background) {
      return { ok: false, handoffAgentId: null, target: null, error: "Background helper agents cannot be handed off" };
    }
    if (
      snapshot.parentAgentId ||
      (typeof snapshot.labels?.["paseo.parent-agent-id"] === "string" &&
        snapshot.labels["paseo.parent-agent-id"].trim().length > 0)
    ) {
      return { ok: false, handoffAgentId: null, target: null, error: "Sub-agents cannot be handed off" };
    }
    const workspaceId = snapshot.workspaceId ?? null;
    if (!workspaceId) {
      return { ok: false, handoffAgentId: null, target: null, error: "This agent has no workspace" };
    }
    const provider = snapshot.provider ?? null;
    if (!provider) {
      return { ok: false, handoffAgentId: null, target: null, error: "Could not determine the agent's provider" };
    }
    const liveTitle = sessionDisplayName(snapshot.title, refreshed?.project?.workspaceName);
    const now = new Date();
    const syntheticEvent: TurnEvent = {
      agent: {
        id: agentId,
        provider,
        title: liveTitle,
        workspaceId,
        cwd: snapshot.cwd ?? undefined,
        metadata: snapshot.metadata ?? null,
        parentAgentId: null,
        model: modelOf(snapshot),
      },
      turnId: `manual-${now.toISOString()}`,
      outcome: { kind: "completed" },
    };
    if (await handedOff(api, syntheticEvent.agent)) {
      return { ok: false, handoffAgentId: null, target: null, error: "This session was already handed off" };
    }
    const hop = Number(snapshot.metadata?.[HOP_KEY] ?? 0);
    const reset = coolingUntil(await accounts(), provider, now);
    const emptyTurn: TurnContext = { user: [], assistant: [], errors: [], toolCalls: 0, reasoning: 0, ending: null, startedAt: null };
    let created: { id: string | null; target: string } | null = null;
    const result = await attemptHandoff(api, syntheticEvent, settings, emptyTurn, Number.isFinite(hop) ? hop : 0, reset, now, {
      manual: { targets: explicitTargets },
      onCreated: (id, target) => {
        created = { id, target };
      },
    });
    if (result === "handed-off" && created) {
      const done = created as { id: string | null; target: string };
      return { ok: true, handoffAgentId: done.id, target: done.target, error: null };
    }
    if (result === "already-moving") {
      return { ok: false, handoffAgentId: null, target: null, error: "A handoff is already in progress" };
    }
    return { ok: false, handoffAgentId: null, target: null, error: "No other account with quota left is available" };
  }

  return { onTurnAfter, tick, list, cancel, resumeNow, returnNow, handoffNow, clearAccount, subscribe };
}
