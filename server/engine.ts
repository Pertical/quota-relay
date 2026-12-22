import { coolingUntil, isCooling, pruneAccounts, recordAccount, type Accounts } from "../shared/accounts";
import { briefRequests, candidateTargets, HANDOFF_LEAD, handoffPrompt, parseChain, returnPrompt, targetSelector, type FallbackTarget } from "../shared/handoff";
import { appendHistory, readHistory } from "./history";
import { recentHistory, type HistoryEntry } from "../shared/history";
import { isLimitNotice, isStructuredLimit, isSubscriptionLimit, limitScope, parseResetAt } from "../shared/limit";
import { parseUsage, rankByHeadroom, type UsageInfo } from "../shared/usage";
import { DEFAULT_PROMPT, type Settings } from "../shared/settings";
import { pruneJobs, readJobs, writeJobs, type Job } from "./jobs";
import { readAccounts, writeAccounts } from "./accounts-store";

/** Only the parts of the SDK this plugin uses. */
export interface EngineApi {
  agents: {
    /** Every agent Paseo knows, used to read the names and projects it shows. Older hosts may not provide it. */
    list?(options?: { timeout?: number }): Promise<{
      entries?: Array<{
        agent?: { id?: unknown; title?: unknown } | null;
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
    listUsage(options?: { requestId?: string }): Promise<unknown>;
  };
  workspaces?: {
    ref(workspaceId: string): {
      agents: {
        create(options: {
          idempotencyKey?: string;
          config: { provider: string };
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
  cwd?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** The part of the SDK the waiting list needs to read the names and projects Paseo shows. */
export interface AgentNamesApi {
  agents: Pick<EngineApi["agents"], "list">;
}

/** What a refresh reports: the agent, and the workspace placement Paseo names it by. */
export interface AgentRefresh {
  agent: AgentSnapshot;
  project?: { workspaceName?: unknown } | null;
}

/** The live Paseo values the waiting list uses, keyed by agent id. */
export interface LiveAgent {
  displayName: string | null;
  projectName: string | null;
}

/** A stored job plus the live session name and project Paseo shows for it. */
export interface WaitingJob extends Job {
  /** The inherited `title` is the session name Paseo displays, not the agent's first line. */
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

/** Lineage keys stored on the agents a handoff creates. */
export const ORIGIN_KEY = "quota-relay.origin";
export const HOP_KEY = "quota-relay.hop";
/** The redacted requests a brief carried, so a further hop can pass them on. Stored by Paseo locally. */
export const REQUESTS_KEY = "quota-relay.requests";
/**
 * Written on the stopped agent once its task moved. The handoff record lives in the jobs file for
 * a day; this marker keeps a later stray turn from reopening the task after that, or after the
 * user dismisses the record.
 */
export const HANDED_OFF_KEY = "quota-relay.handedOffTo";

/** Timeline entries scanned for the user's recent requests when a handoff is written. */
const REQUEST_SCAN_ENTRIES = 200;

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
/** Agents on one account due at the same reset are spread out by up to this much. */
const MAX_JITTER_MS = 60_000;

const jitter = (): number => Math.floor(Math.random() * MAX_JITTER_MS);

/** Logs never echo provider text: it can carry request, org or key context. */
const codeOf = (error: unknown): string => {
  const value = error as { code?: unknown; name?: unknown };
  if (typeof value?.code === "string") return value.code.slice(0, 60);
  if (typeof value?.name === "string") return value.name.slice(0, 60);
  return "error";
};

/**
 * Paseo displays a session by its workspace name; the agent title is text generated from the
 * first user message. Fall back to that title only when this host does not report a workspace.
 */
function sessionDisplayName(workspaceName: unknown, agentTitle: unknown): string | null {
  for (const value of [workspaceName, agentTitle]) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

interface TurnContext {
  user: string[];
  assistant: string[];
  errors: string[];
}

interface TimelineItem {
  type?: unknown;
  text?: unknown;
  message?: unknown;
  turnId?: unknown;
}

/**
 * A timeline entry is `{ provider, turnId, item: { type, text | message } }`. The item's fields are
 * lifted next to the entry's `turnId`; a flat item is accepted too.
 */
export function timelineItem(entry: unknown): TimelineItem | null {
  if (!entry || typeof entry !== "object") return null;
  const outer = entry as { item?: unknown; turnId?: unknown };
  if (outer.item && typeof outer.item === "object") return { ...(outer.item as TimelineItem), turnId: outer.turnId };
  return outer as TimelineItem;
}

/** The file an edit or write tool call changed, from a timeline item. */
function editedPath(item: TimelineItem | null): string | null {
  if (item?.type !== "tool_call") return null;
  const detail = (item as { detail?: { type?: unknown; filePath?: unknown } }).detail;
  if (detail?.type !== "edit" && detail?.type !== "write") return null;
  return typeof detail.filePath === "string" && detail.filePath.length > 0 ? detail.filePath : null;
}

const backoff = (attempts: number): number => SEND_BACKOFF_MS[Math.min(Math.max(attempts, 1), SEND_BACKOFF_MS.length) - 1];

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
  let usageCache: { at: number; usage: Map<string, UsageInfo> } | null = null;
  /**
   * Source agents whose handoff is being created right now. `agent.turn.after` events may
   * overlap, and the job row is written only after the replacement exists; this claim is what
   * makes the first event the only one that starts an agent.
   */
  const moving = new Set<string>();
  /** Sources whose review prompt or archive is in flight, so overlapping events do it once. */
  const returningAgents = new Set<string>();
  const reclaiming = new Set<string>();
  /** Handoff records already backfilled with the durable source marker in this process. */
  const marked = new Set<string>();

  /** Usage sources are read through Paseo, cached briefly, and never allowed to block a handoff. */
  async function usageSnapshot(api: EngineApi): Promise<Map<string, UsageInfo> | null> {
    if (usageCache && Date.now() - usageCache.at < 60_000) return usageCache.usage;
    if (!api.providers) return null;
    try {
      const usage = await Promise.race([
        api.providers.listUsage({}).then(parseUsage),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      if (usage) usageCache = { at: Date.now(), usage };
      return usage;
    } catch (error) {
      console.error("[quota-relay] could not read usage; keeping chain order", codeOf(error));
      return null;
    }
  }

  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const jobs = async (): Promise<Job[]> => (state.jobs ??= await readJobs(store?.jobs));
  const accounts = async (): Promise<Accounts> => (state.accounts ??= pruneAccounts(await readAccounts(store?.accounts), new Date()));
  // The file is read once, but the daemon can run for days: entries leave memory as they age, not
  // only when the next outcome is written.
  const history = async (): Promise<HistoryEntry[]> =>
    (state.history = recentHistory(state.history ?? (await readHistory(store?.history))));

  /** A failed write is retried, and never leaves memory claiming something the file lacks. */
  const saveJobs = async (): Promise<void> => {
    if (!state.jobs) return;
    // Expired sent rows leave memory too, not only the file.
    state.jobs = pruneJobs(state.jobs);
    try {
      await writeJobs(state.jobs, store?.jobs);
      dirty = false;
    } catch (error) {
      dirty = true;
      console.error("[quota-relay] could not save jobs", codeOf(error));
    }
  };

  const record = async (entry: HistoryEntry): Promise<void> => {
    try {
      const prior = await history();
      state.history = await appendHistory([entry, ...prior], store?.history);
    } catch (error) {
      console.error("[quota-relay] could not save history", codeOf(error));
    }
  };

  /**
   * Whether this agent's task already moved to a replacement. The jobs file is the live record;
   * the metadata marker survives its one-day retention and a dismissed handoff row. Both must be
   * checked: a later turn on the source must never resume it beside the replacement.
   */
  const handedOff = async (agent: TurnEvent["agent"]): Promise<boolean> => {
    const marker = agent.metadata?.[HANDED_OFF_KEY];
    if (marker !== undefined && marker !== null) return true;
    return (await jobs()).some((entry) => entry.agentId === agent.id && entry.kind === "handoff");
  };

  /** Removes matching rows for one agent while keeping the rest, such as its handoff record. */
  /**
   * Removes matching rows. With a reason, a scheduled continue that will now never be sent is
   * logged and kept in history, so a resume that did not happen can be traced afterwards.
   */
  const dropRows = async (
    agentId: string,
    match: (job: Job) => boolean,
    why?: { reason: string; outcome?: "cancelled" | "gave-up" },
  ): Promise<void> => {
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
  };

  /** The turn's own items. Reads one whole turn and keeps it only when it is this turn. */
  async function readTurn(api: EngineApi, agentId: string, turnId: string | null): Promise<TurnContext> {
    const context: TurnContext = { user: [], assistant: [], errors: [] };
    if (!turnId) return context;
    try {
      const page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      for (const entry of page?.entries ?? []) {
        const item = timelineItem(entry);
        if (!item) continue;
        // Older payloads omit turnId; a payload that names another turn is stale and skipped.
        if (typeof item.turnId === "string" && item.turnId !== turnId) continue;
        if (item.type === "assistant_message" && typeof item.text === "string") context.assistant.push(item.text);
        else if (item.type === "user_message" && typeof item.text === "string") context.user.push(item.text);
        else if (item.type === "error" && typeof item.message === "string") context.errors.push(item.message);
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
  async function briefContext(api: EngineApi, event: TurnEvent, turn: TurnContext): Promise<{ requests: string[]; files: string[] }> {
    const isUser = (text: string) => text.trim() !== DEFAULT_PROMPT && !text.trimStart().startsWith(HANDOFF_LEAD);

    let own = turn.user;
    const files = new Set<string>();
    try {
      const page = await api.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: REQUEST_SCAN_ENTRIES });
      const scanned: string[] = [];
      for (const entry of page?.entries ?? []) {
        const item = timelineItem(entry);
        if (item?.type === "user_message" && typeof item.text === "string") scanned.push(item.text);
        const path = editedPath(item);
        if (path) files.add(path);
      }
      if (scanned.length > 0) own = scanned;
    } catch (error) {
      console.error("[quota-relay] could not read recent requests", codeOf(error));
    }

    const carried = event.agent.metadata?.[REQUESTS_KEY];
    const inherited = Array.isArray(carried) ? carried.filter((text): text is string => typeof text === "string") : [];
    return { requests: [...inherited, ...own.filter(isUser)], files: [...files].slice(-MAX_BRIEF_FILES) };
  }

  /**
   * Marks the stopped agent as moved. This is the durable half of the one-handoff guard: jobs
   * expire, and the user can dismiss the handoff row, but a later turn on the source must still
   * not reopen a task that another agent is already carrying.
   */
  async function markHandedOff(api: EngineApi, agentId: string, replacement: string | true): Promise<void> {
    try {
      await api.agents.ref(agentId).setMetadata?.({ [HANDED_OFF_KEY]: replacement });
    } catch (error) {
      // A host that cannot store metadata still keeps the jobs row; this marker is best effort.
      console.error("[quota-relay] could not mark the source as handed off", codeOf(error));
    }
  }

  async function handoff(
    api: EngineApi,
    event: TurnEvent,
    settings: Settings,
    turn: TurnContext,
    hop: number,
  ): Promise<HandoffResult> {
    const chain = parseChain(settings.fallbackChain);
    const now = new Date();
    const free = await accounts();
    const candidates = candidateTargets(chain, event.agent.provider, {
      cooling: (provider) => isCooling(free, provider, now),
    });
    // Rebalancing only reorders the eligible accounts; the chain still decides who is eligible.
    const ranked = settings.rebalance
      ? rankByHeadroom(candidates, (await usageSnapshot(api)) ?? new Map())
      : candidates;
    const target = ranked[0] ?? null;
    const workspaceId = event.agent.workspaceId ?? null;
    if (!target || !api.workspaces || !workspaceId) return { kind: "failed" };

    const context = await briefContext(api, event, turn);
    const requests = briefRequests(context.requests);
    const prompt = handoffPrompt({
      sourceTitle: event.agent.title,
      sourceProvider: event.agent.provider,
      sourceCwd: event.agent.cwd ?? null,
      note: settings.handoffNote,
      requests,
      files: context.files,
      // Off by default: the replacement may be a different vendor, and assistant text can
      // contain anything the agent read. The brief tells it to inspect the working tree instead.
      lastAssistant: settings.handoffIncludeLastMessage ? turn.assistant.at(-1) ?? null : null,
    });

    let created: { id?: unknown } | null = null;
    try {
      created = await api.workspaces.ref(workspaceId).agents.create({
        // A retried hook for the same stop must not start a second replacement.
        idempotencyKey: `quota-relay:${event.agent.id}:${event.turnId ?? now.toISOString()}`,
        config: { provider: targetSelector(target) },
        prompt,
        title: `${event.agent.title ?? "Untitled"} → ${target.provider}`,
        metadata: {
          [ORIGIN_KEY]: event.agent.id,
          [HOP_KEY]: hop + 1,
          "quota-relay.from": event.agent.provider,
          // The replacement's own first message is the brief, so the next hop reads the requests here.
          [REQUESTS_KEY]: requests,
        },
      });
    } catch (error) {
      console.error(`[quota-relay] could not hand off to ${targetSelector(target)}`, codeOf(error));
      return { kind: "failed" };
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

  /** When to continue: the stated reset, a short wait for a blip, the account's own cooldown, or a fixed delay. */
  async function dueWhen(provider: string, reset: Date | null, transient: boolean, now: Date): Promise<Date> {
    if (reset) return reset;
    if (transient) return new Date(now.getTime() + TRANSIENT_WAIT_MS);
    const free = await accounts();
    // Only this account's own reset counts; another account freeing up says nothing about this one.
    const own = coolingUntil(free, provider, now);
    if (own) return own;
    return new Date(now.getTime() + FALLBACK_DELAY_MS);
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
        if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
          lastAssistant = item.text;
        }
      }
    } catch (error) {
      console.error("[quota-relay] could not read the replacement's work", codeOf(error));
    }
    return { files: [...files].slice(-MAX_BRIEF_FILES), lastAssistant };
  }

  /** The newest user message in an agent's recent timeline, to tell a person from a hand-back. */
  async function latestUserMessage(api: EngineApi, agentId: string): Promise<string | null> {
    try {
      const page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: REQUEST_SCAN_ENTRIES });
      let latest: string | null = null;
      for (const entry of page?.entries ?? []) {
        const item = timelineItem(entry);
        if (item?.type === "user_message" && typeof item.text === "string" && item.text.trim()) latest = item.text;
      }
      return latest;
    } catch (error) {
      console.error("[quota-relay] could not read the original's last message", codeOf(error));
      return null;
    }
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
    if (job.returnedAt) return { ok: false, error: "The original session is already reviewing" };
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
    const free = await accounts();
    if (coolingUntil(free, job.provider, now)) {
      return { ok: false, error: "The original account is still out of quota" };
    }

    let source: AgentRefresh | null = null;
    try {
      source = await api.agents.ref(job.agentId).refresh();
    } catch (error) {
      console.error(`[quota-relay] could not refresh the source ${job.agentId}`, codeOf(error));
      return { ok: false, error: "Could not read the original agent" };
    }
    const sourceAgent = source?.agent ?? null;
    if (!sourceAgent || sourceAgent.archivedAt) return { ok: false, error: "The original agent is gone" };
    if (sourceAgent.status === "running") return { ok: false, error: "The original agent is running" };
    if (
      !manual &&
      job.sentAt &&
      sourceAgent.lastUserMessageAt &&
      Date.parse(sourceAgent.lastUserMessageAt) > Date.parse(job.sentAt)
    ) {
      // `lastUserMessageAt` also moves for automatic task hand-backs. Only a message the person
      // typed keeps the plugin out; a hand-back still leaves the task in the plugin's hands.
      const lastUser = await latestUserMessage(api, job.agentId);
      if (!lastUser || !isAutomaticUserMessage(lastUser)) {
        // The user already wrote to the source. An automatic return would override their work; a
        // manual Return click is explicit, so it may proceed.
        return { ok: false, error: "The original session was used since the handoff" };
      }
    }

    // Read the chain fresh: a replacement may have handed off further while the source was being
    // refreshed, and the caller's snapshot may be older than the record.
    const liveJobs = await jobs();
    const liveJob = liveJobs.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
    if (!liveJob || liveJob.returnedAt !== null || liveJob.handoffAgentId !== job.handoffAgentId) {
      return { ok: false, error: "The handoff record changed" };
    }
    const chain = replacementChain(liveJob, liveJobs);
    if (chain.length === 0) return { ok: false, error: "No replacement is recorded" };

    let latest: { id: string; agent: AgentSnapshot } | null = null;
    for (const id of chain) {
      let refreshed: AgentRefresh | null = null;
      try {
        refreshed = await api.agents.ref(id).refresh();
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
    if (!latest) return { ok: false, error: "The replacement is gone" };

    const context = await replacementContext(api, latest.id);
    const prompt = returnPrompt({
      replacementProvider: latest.agent.provider ?? null,
      replacementTitle: latest.agent.title ?? null,
      cwd: latest.agent.cwd ?? null,
      files: context.files,
      // The same privacy switch as the handoff brief: the replacement may have run on another
      // vendor, and its last message can contain anything it read.
      lastAssistant: settings.handoffIncludeLastMessage ? context.lastAssistant : null,
    });

    // The user may have dismissed the record while the brief was being prepared.
    const live = (await jobs()).find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
    if (!live || live.returnedAt !== null || live.handoffAgentId !== job.handoffAgentId) {
      return { ok: false, error: "The handoff record changed" };
    }

    try {
      await api.agents.ref(job.agentId).send(prompt);
    } catch (error) {
      console.error(`[quota-relay] could not return ${job.agentId} to its task`, codeOf(error));
      return { ok: false, error: `Could not send (${codeOf(error)})` };
    }

    await serialize(async () => {
      const list = await jobs();
      const target = list.find((entry) => entry.agentId === job.agentId && entry.kind === "handoff");
      if (!target) return;
      target.returnedAt = now.toISOString();
      await saveJobs();
      await record({
        at: now.toISOString(),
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
    const chain = replacementChain(job, current);
    if (chain.length === 0) return false;

    const snapshots = new Map<string, AgentSnapshot>();
    for (const id of chain) {
      let refreshed: AgentRefresh | null = null;
      try {
        refreshed = await api.agents.ref(id).refresh();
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

    await serialize(async () => {
      const list = await jobs();
      const remove = new Set([job.agentId, ...chain]);
      state.jobs = list.filter((entry) => !remove.has(entry.agentId));
      await saveJobs();
    });

    try {
      await api.agents.ref(job.agentId).setMetadata?.({ [HANDED_OFF_KEY]: null });
    } catch (error) {
      console.error("[quota-relay] could not clear the handoff marker", codeOf(error));
    }

    await record({
      at: new Date().toISOString(),
      agentId: job.agentId,
      title: job.title,
      provider: job.provider,
      outcome: "reclaimed",
      detail: archived > 0 ? `${archived} replacement${archived === 1 ? "" : "s"} archived` : "replacement already archived",
    });
    console.error(`[quota-relay] reclaimed ${job.agentId}; archived ${archived} replacement(s)`);
    return true;
  }

  async function onTurnAfter(api: EngineApi, event: TurnEvent): Promise<void> {
    const settings = await readSettings();
    if (!settings?.enabled) return;
    if (event.outcome.kind === "canceled") return;
    if (event.agent.background) return;

    const turn = await readTurn(api, event.agent.id, event.turnId);
    const failed = event.outcome.kind === "failed" ? event.outcome.error : null;

    // Only a stop the provider itself reported may act unattended. Prose from the assistant is a
    // proposal, queued for the user instead: a repo file or a tool result the agent quoted must
    // not be able to send prompts or start agents on another vendor.
    const structured =
      (failed && isStructuredLimit(failed.message, failed.code) ? failed.message : null) ??
      turn.errors.find((text) => isLimitNotice(text)) ??
      null;
    // Paseo echoes every failed turn into the timeline as `[System Error] …`, with no turnId, so a
    // turn that ends right after (a queued background-task notification) reads that echo as its
    // own. The failed turn already reported the stop; the echo is not new prose.
    const heuristic = structured
      ? null
      : turn.assistant.find((text) => !text.startsWith(SYSTEM_ERROR_PREFIX) && isLimitNotice(text)) ?? null;
    const notice = structured ?? heuristic;
    const now = new Date();

    // The original was sent back to review the replacement. Its first completed turn means the
    // review is done: archive the chain and forget the handoff. A limit or a failed turn keeps the
    // record: the account may have run out again, and the replacement may still be the only way
    // the task is moving.
    const returning = (await jobs()).find(
      (entry) => entry.agentId === event.agent.id && entry.kind === "handoff" && entry.returnedAt !== null,
    );
    if (returning) {
      if (notice && structured) {
        await serialize(async () => {
          const current = await accounts();
          const next = recordAccount(current, event.agent.provider, parseResetAt(notice, now), limitScope(notice), now);
          if (next !== current) {
            state.accounts = next;
            await writeAccounts(next, store?.accounts).catch((error) =>
              console.error("[quota-relay] could not save accounts", codeOf(error)),
            );
          }
        });
      }
      if (event.outcome.kind === "completed" && !notice) {
        await reclaim(api, returning);
      }
      return;
    }

    if (!notice) return;

    const reset = parseResetAt(notice, now);
    const provider = event.agent.provider;
    const hop = Number(event.agent.metadata?.[HOP_KEY] ?? 0);

    // A cooldown inferred from prose could park an account for hours; only a reported stop counts.
    if (structured) {
      await serialize(async () => {
        const current = await accounts();
        const next = recordAccount(current, provider, reset, limitScope(notice), now);
        if (next !== current) {
          state.accounts = next;
          await writeAccounts(next, store?.accounts).catch((error) =>
            console.error("[quota-relay] could not save accounts", codeOf(error)),
          );
        }
      });
    }

    // One stop, one replacement. A later turn on the source (an automatic follow-up, a retry, or
    // a message the user sent after the handoff) must never reopen the task: resuming it would
    // run the old agent beside the replacement, and a second limit would create a duplicate.
    if (await handedOff(event.agent)) {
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
          },
        ];
        await saveJobs();
      });
      return;
    }

    // A bare 429 clears in minutes: moving the task to another vendor would cost far more than
    // waiting. A sub-agent belongs to its parent, so it is resumed in place, never replaced.
    const transient = !isSubscriptionLimit(notice, failed?.code, reset);
    const canMove = settings.autoSwitch && !transient && !event.agent.parentAgentId;

    if (canMove && Number.isFinite(hop) && hop < settings.maxHops) {
      // Turn events may overlap. The first claim creates the only replacement; a parallel event
      // stops here and lets that handoff record its outcome instead of starting a second agent.
      if (moving.has(event.agent.id)) return;
      moving.add(event.agent.id);
      try {
        // Record the intent before the replacement exists. A plugin reload or crash after the
        // agent is created must not leave the source free to start a second one.
        const claimed = await serialize(async () => {
          const current = await jobs();
          if (current.some((entry) => entry.agentId === event.agent.id && entry.kind === "handoff")) {
            return false;
          }
          state.jobs = [
            ...current.filter((entry) => entry.agentId !== event.agent.id),
            {
              agentId: event.agent.id,
              provider,
              title: event.agent.title,
              kind: "handoff",
              handoffAgentId: null,
              dueAt: now.toISOString(),
              baseline: null,
              attempts: 0,
              status: "pending",
              sentAt: null,
              returnedAt: null,
            },
          ];
          await saveJobs();
          return true;
        });
        if (!claimed) return;

        const moved = await handoff(api, event, settings, turn, hop);
        if (moved.kind !== "failed") {
          await serialize(async () => {
            const current = await jobs();
            const row = current.find((entry) => entry.agentId === event.agent.id && entry.kind === "handoff");
            // The user may have dismissed the in-flight record. Do not resurrect it.
            if (!row) return;
            row.handoffAgentId = moved.kind === "ok" ? moved.id : null;
            row.dueAt = now.toISOString();
            row.attempts = 1;
            row.status = "sent";
            row.sentAt = now.toISOString();
            state.jobs = current;
            await saveJobs();
            await record({
              at: now.toISOString(),
              agentId: event.agent.id,
              title: event.agent.title,
              provider,
              outcome: "handed-off",
              detail: moved.kind === "ok" ? targetSelector(moved.target) : `${targetSelector(moved.target)} (no id)`,
            });
          });
          // The row is the durable block; mark after it so a crash in between is repaired by the
          // next tick's backfill instead of leaving an id in metadata with no Open-able record.
          await markHandedOff(api, event.agent.id, moved.kind === "ok" ? moved.id : true);
          return;
        }

        // The replacement was not created. Remove the intent row so the resume fallback can run.
        await serialize(async () => {
          const current = await jobs();
          state.jobs = current.filter(
            (entry) =>
              !(
                entry.agentId === event.agent.id &&
                entry.kind === "handoff" &&
                entry.status === "pending" &&
                entry.handoffAgentId === null
              ),
          );
          await saveJobs();
        });
      } finally {
        moving.delete(event.agent.id);
      }
    }

    await serialize(async () => {
      const current = await jobs();
      // A handoff recorded while this event was reading must not be replaced by a resume row: the
      // source would then become resumable beside the replacement, and its next limit would hand
      // the same task off a second time.
      if (current.some((entry) => entry.agentId === event.agent.id && entry.kind === "handoff")) return;
      const prior = current.find((job) => job.agentId === event.agent.id);
      const sameStop =
        prior?.status === "sent" && prior.sentAt !== null && now.getTime() - Date.parse(prior.sentAt) < SAME_STOP_MS;
      const attempts = sameStop ? prior.attempts : 0;
      if (attempts >= MAX_ATTEMPTS) {
        state.jobs = current.filter((job) => job.agentId !== event.agent.id);
        await saveJobs();
        console.error(`[quota-relay] giving up on ${event.agent.id}`);
        await record({
          at: now.toISOString(),
          agentId: event.agent.id,
          title: event.agent.title,
          provider,
          outcome: "gave-up",
          detail: `${attempts} automatic continues stopped again`,
        });
        return;
      }

      const base = await dueWhen(provider, reset, transient, now);
      const due = new Date(base.getTime() + jitter());
      const baseline = (await api.agents.ref(event.agent.id).refresh().catch(() => null))?.agent?.lastUserMessageAt ?? null;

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
      if (dirty) await saveJobs();
      // The common case is nothing waiting: answer it from memory, without a settings read.
      const schedule = await jobs();
      const hasResume = schedule.some((job) => job.kind === "resume" && job.status === "pending");
      // A handoff row always deserves a pass: it may need its durable marker backfilled, even when
      // automatic returns are off and it has no replacement id.
      const hasHandoff = schedule.some((job) => job.kind === "handoff");
      if (!hasResume && !hasHandoff) return;
      const settings = await readSettings();
      if (!settings?.enabled) return;
      // Sent handoffs recorded before the marker existed get it once, so dismissing or pruning the
      // row cannot let the source be revived later. A pending row is an in-flight handoff; it is
      // already the durable block, and its marker is written with the replacement id when done.
      for (const job of schedule.filter(
        (entry) => entry.kind === "handoff" && entry.status === "sent" && !marked.has(entry.agentId),
      )) {
        marked.add(job.agentId);
        // An ambiguous handoff has no replacement id; `true` still blocks a second one.
        await markHandedOff(api, job.agentId, job.handoffAgentId ?? true);
      }
      const now = new Date();
      await serialize(async () => {
        state.accounts = pruneAccounts(await accounts(), now);
      });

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
        if (job.attempts >= MAX_ATTEMPTS) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: `${MAX_ATTEMPTS} continues already sent`, outcome: "gave-up" });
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
        // after its record was dismissed or pruned.
        const marked = snapshot.metadata?.[HANDED_OFF_KEY];
        if (marked !== undefined && marked !== null) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
          continue;
        }
        // The user wrote to the agent after this stop, so the stop is theirs to handle.
        if (job.baseline && snapshot.lastUserMessageAt && Date.parse(snapshot.lastUserMessageAt) > Date.parse(job.baseline)) {
          await dropRows(job.agentId, (entry) => entry.kind !== "handoff", { reason: "the user wrote to the agent after the stop" });
          continue;
        }
        // Paseo may name a session after the stop that scheduled this row. Keep that name.
        const liveTitle = sessionDisplayName(refreshed?.project?.workspaceName, snapshot.title);

        // A cancel, a re-plan, or a handoff may have landed while this loop awaited; never send
        // for a stale row, and never revive a source whose task already moved.
        if (moving.has(job.agentId)) continue;
        const list = await jobs();
        if (list.some((entry) => entry.agentId === job.agentId && entry.kind === "handoff")) continue;
        const live = list.find(
          (entry) =>
            entry.agentId === job.agentId &&
            entry.kind === "resume" &&
            entry.dueAt === job.dueAt &&
            entry.status === "pending",
        );
        if (!live) continue;

        try {
          await api.agents.ref(job.agentId).send(DEFAULT_PROMPT);
        } catch (error) {
          // A failed send is an attempt too, with a longer wait each time; otherwise every tick
          // would retry a broken provider.
          await serialize(async () => {
            const list = await jobs();
            const target = list.find(
              (entry) => entry.agentId === job.agentId && entry.dueAt === job.dueAt && entry.status === "pending",
            );
            if (!target) return;
            target.attempts += 1;
            target.dueAt = new Date(Date.now() + backoff(target.attempts)).toISOString();
            await saveJobs();
          });
          console.error(`[quota-relay] could not continue ${job.agentId}`, codeOf(error));
          continue;
        }

        perAccount.set(job.provider, (perAccount.get(job.provider) ?? 0) + 1);
        await serialize(async () => {
          const list = await jobs();
          const target = list.find(
            (entry) => entry.agentId === job.agentId && entry.dueAt === job.dueAt && entry.status === "pending",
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
            detail: null,
          });
        });
        console.error(`[quota-relay] continued ${job.agentId}`);
      }

      // A handoff waits for the stopped account's reset. Once that account has quota again and
      // every replacement is idle, the original is sent back to review the work; its next
      // completed turn archives the chain. Manual returns use the same path from the screen.
      if (settings.reclaimAfterReset) {
        for (const job of current.filter(
          (entry) => entry.kind === "handoff" && entry.returnedAt === null && entry.handoffAgentId !== null,
        )) {
          if ((perAccount.get(job.provider) ?? 0) >= PER_ACCOUNT_PER_TICK) continue;
          const result = await sendReturn(api, job, settings, now);
          if (result.ok) perAccount.set(job.provider, (perAccount.get(job.provider) ?? 0) + 1);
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
        agents.set(id, {
          displayName: sessionDisplayName(entry?.project?.workspaceName, entry?.agent?.title),
          projectName: typeof projectName === "string" && projectName.trim() ? projectName : null,
        });
      }
    } catch (error) {
      console.error("[quota-relay] could not read agent names; keeping stored titles", codeOf(error));
    }
    return agents;
  }

  async function list(api?: AgentNamesApi): Promise<{ jobs: WaitingJob[]; accounts: Accounts; history: HistoryEntry[] }> {
    const current = await jobs();
    const live = api ? await liveAgents(api) : new Map<string, LiveAgent>();
    return {
      // The waiting list names the session as Paseo shows it now, not as it was at the stop.
      jobs: current.map((job) => {
        const agent = live.get(job.agentId);
        // A live session with no name is not a reason to resurrect the old one.
        return { ...job, title: agent ? agent.displayName : job.title, projectName: agent?.projectName ?? null };
      }),
      accounts: await accounts(),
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
      const next = current.filter((job) => {
        if (job.agentId !== agentId) return true;
        if (kind === "handoff") return false;
        return job.kind === "handoff";
      });
      const changed = next.length !== current.length;
      state.jobs = next;
      if (changed) await saveJobs();
      return changed;
    });
  }

  /** Sends now for a scheduled or inferred stop, after re-checking every guard a tick uses. */
  async function resumeNow(api: EngineApi, agentId: string): Promise<{ ok: boolean; error: string | null }> {
    const settings = await readSettings();
    if (!settings?.enabled) return { ok: false, error: "Automatic resumes are off" };

    const current = await jobs();
    // The task already moved. Continuing the source here would run it beside the replacement and
    // the next limit would hand the same task off again. Drop any stale resume row, keep the record.
    if (current.some((entry) => entry.agentId === agentId && entry.kind === "handoff")) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
      return { ok: false, error: "This session was handed off to another agent" };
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
    const marked = snapshot.metadata?.[HANDED_OFF_KEY];
    if (marked !== undefined && marked !== null) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
      return { ok: false, error: "This session was handed off to another agent" };
    }
    // Confirming a limit whose reset is still ahead schedules the continue for that reset: sending
    // now would only stop again and spend one of the tries.
    if (job.kind === "confirm" && Date.parse(job.dueAt) > Date.now()) {
      const scheduled = await serialize(async () => {
        const list = await jobs();
        const target = list.find((entry) => entry.agentId === agentId && entry.kind === "confirm" && entry.status === "pending");
        if (!target || list.some((entry) => entry.agentId === agentId && entry.kind === "handoff")) return false;
        target.kind = "resume";
        target.dueAt = new Date(Date.parse(target.dueAt) + jitter()).toISOString();
        target.baseline = snapshot.lastUserMessageAt ?? null;
        await saveJobs();
        return true;
      });
      return scheduled ? { ok: true, error: null } : { ok: false, error: "Nothing is scheduled for this agent" };
    }
    if (snapshot.status === "running") return { ok: false, error: "The agent is running" };
    if (job.baseline && snapshot.lastUserMessageAt && Date.parse(snapshot.lastUserMessageAt) > Date.parse(job.baseline)) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the user wrote to the agent after the stop" });
      return { ok: false, error: "You replied to this agent since the stop" };
    }

    const liveTitle = sessionDisplayName(refreshed?.project?.workspaceName, snapshot.title);

    // A handoff may have been recorded, or still be creating its replacement, while this agent
    // was being refreshed. Never send the continue prompt into that window.
    if (moving.has(agentId)) return { ok: false, error: "This session was handed off to another agent" };
    if ((await jobs()).some((entry) => entry.agentId === agentId && entry.kind === "handoff")) {
      await dropRows(agentId, (entry) => entry.kind !== "handoff", { reason: "the task moved to another agent" });
      return { ok: false, error: "This session was handed off to another agent" };
    }

    try {
      await api.agents.ref(agentId).send(DEFAULT_PROMPT);
    } catch (error) {
      return { ok: false, error: `Could not send (${codeOf(error)})` };
    }

    await serialize(async () => {
      const list = await jobs();
      const target = list.find((entry) => entry.agentId === agentId && entry.status === "pending");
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

  /** Sends the original session back now, without waiting for the account's reset. */
  async function returnNow(api: EngineApi, agentId: string): Promise<{ ok: boolean; error: string | null }> {
    const settings = await readSettings();
    if (!settings?.enabled) return { ok: false, error: "Automatic resumes are off" };

    const current = await jobs();
    const job = current.find((entry) => entry.agentId === agentId && entry.kind === "handoff");
    if (!job) return { ok: false, error: "This session has no handoff record" };
    if (job.returnedAt) return { ok: false, error: "The original session is already reviewing" };
    return sendReturn(api, job, settings, new Date(), true);
  }

  return { onTurnAfter, tick, list, cancel, resumeNow, returnNow };
}
