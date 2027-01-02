import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const JobViewSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  /** The session's title in Paseo, falling back to its workspace name when untitled. */
  title: z.string().nullable(),
  /** The project Paseo shows for this session, so same-project sessions can be grouped. */
  projectName: z.string().nullable(),
  kind: z.enum(["resume", "handoff", "confirm"]),
  handoffAgentId: z.string().nullable(),
  handoffTarget: z.string().nullable().optional(),
  handoffReason: z.enum(["limit", "manual"]).nullable().optional(),
  dueAt: z.string(),
  attempts: z.number().int().nonnegative(),
  status: z.enum(["pending", "sent"]),
  /** When the original session was sent back to review the replacement, or null. */
  returnedAt: z.string().nullable(),
  /** Set when a review turn failed or was canceled and the return may be tried again. */
  returnRetryAt: z.string().nullable().optional(),
  /** Set when the review turn completed and the replacement archive is being retried. */
  reviewedAt: z.string().nullable().optional(),
  /** Set when automatic returns stopped for this handoff; a manual Return still works. */
  returnStoppedAt: z.string().nullable().optional(),
  /** Set on confirm rows when the stopped agent is a sub-agent or hit a transient rate limit. */
  subagent: z.boolean().optional(),
  transient: z.boolean().optional(),
  /** Set when the resume waits out a connection failure instead of a usage limit. */
  cause: z.enum(["connection"]).optional(),
  /** The workspace containing this session, used for sidebar workspace badges. */
  workspaceId: z.string().nullable().optional(),
});

export type JobView = z.infer<typeof JobViewSchema>;

/**
 * Rows that still need the user or the scheduler. A handoff record supersedes any stale resume row
 * for the same source: the task already moved, so offering "Resume now" would run the old agent
 * beside the replacement.
 */
export function waitingJobs(jobs: readonly JobView[]): JobView[] {
  const moved = new Set(jobs.filter((job) => job.kind === "handoff").map((job) => job.agentId));
  return jobs.filter(
    (job) =>
      job.status === "pending" &&
      (job.kind === "resume" || job.kind === "confirm") &&
      !moved.has(job.agentId),
  );
}

export const AccountViewSchema = z.object({
  provider: z.string(),
  resetAt: z.string(),
  cooling: z.boolean(),
  scope: z.string().nullable(),
});

export const HistoryViewSchema = z.object({
  at: z.string(),
  agentId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  outcome: z.enum(["resumed", "handed-off", "returned", "reclaimed", "gave-up", "cancelled"]),
  detail: z.string().nullable(),
});

export const listRpc = defineRpc({
  name: "relay.list",
  input: z.object({}),
  output: z.object({
    jobs: z.array(JobViewSchema),
    accounts: z.array(AccountViewSchema),
    history: z.array(HistoryViewSchema),
  }),
});

export const cancelRpc = defineRpc({
  name: "relay.cancel",
  input: z.object({
    agentId: z.string(),
    /** `handoff` dismisses the handoff record; resume/confirm remove only that scheduled row. */
    kind: z.enum(["resume", "handoff", "confirm"]).optional(),
  }),
  output: z.object({ ok: z.boolean() }),
});

export const resumeNowRpc = defineRpc({
  name: "relay.resume-now",
  input: z.object({ agentId: z.string() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** Hands an agent off right now, optionally to an explicit `provider` or `provider/model` target. */
export const handoffNowRpc = defineRpc({
  name: "relay.handoff-now",
  input: z.object({
    agentId: z.string().min(1),
    target: z.string().trim().max(200).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    handoffAgentId: z.string().nullable(),
    target: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

/** Sends the original session back to review the replacement before its reset has arrived. */
export const returnNowRpc = defineRpc({
  name: "relay.return-now",
  input: z.object({ agentId: z.string() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** Clears a provider's recorded out-of-quota cooldown (for example after a manual quota reset). */
export const clearAccountRpc = defineRpc({
  name: "relay.clear-account",
  input: z.object({ provider: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

/** Checks chain entries against the providers this daemon knows, before a handoff relies on them. */
export const checkChainRpc = defineRpc({
  name: "relay.check-chain",
  input: z.object({ chain: z.string().max(400) }),
  output: z.object({
    /** Entries naming a provider this daemon does not have. */
    unknown: z.array(z.string()),
    /** Entries naming a provider that exists but is not available right now. */
    unavailable: z.array(z.string()),
    /** False when the daemon could not list its providers; nothing was checked. */
    checked: z.boolean(),
  }),
});

export const CatalogModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  /** Null when no usage report covers this model. */
  remainingPct: z.number().nullable(),
  spent: z.boolean(),
  /** The thinking levels this model offers; empty when it has none. */
  thinking: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean() })),
});

export const CatalogProviderSchema = z.object({
  provider: z.string(),
  label: z.string(),
  available: z.boolean(),
  /** Null when no usage source reports this provider. */
  remainingPct: z.number().nullable(),
  /** True only when usage is known and the reported window is still spent. */
  spent: z.boolean(),
  models: z.array(CatalogModelSchema),
  /** Agent permission modes this provider offers; empty when it reports none. */
  modes: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean() })),
});

/** Paseo's providers and models, with the usage needed to keep spent accounts out of the picker. */
export const providerCatalogRpc = defineRpc({
  name: "relay.providers",
  input: z.object({}),
  output: z.object({
    providers: z.array(CatalogProviderSchema),
    /** False when Paseo's provider list could not be read; the screen falls back to manual entry. */
    checked: z.boolean(),
  }),
});

/** Pushes a revision bump whenever jobs, accounts, or recent history change on the daemon. */
export const updatesSubscription = defineSubscription({
  name: "relay.updates",
  input: z.object({}),
  event: z.object({ rev: z.number().int().nonnegative() }),
});
