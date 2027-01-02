import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * One scheduled continuation. Nothing about the agent's environment, its credentials or its
 * conversation is stored: only what the screen shows and what the scheduler needs.
 */
export const JobSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  /**
   * `resume` waits and sends; `handoff` already created a replacement; `confirm` is a limit
   * that was only inferred from assistant prose and waits for the user to accept it.
   */
  kind: z.enum(["resume", "handoff", "confirm"]).default("resume"),
  /** The replacement agent, for a handoff. */
  handoffAgentId: z.string().nullable().default(null),
  /** The target provider/model (and optional thinking level) a handoff moved to. */
  handoffTarget: z.string().nullable().optional(),
  /** Whether a handoff was triggered by a usage limit or manually via `/handoff` / Command Center. */
  handoffReason: z.enum(["limit", "manual"]).optional(),
  /** When to send the continue, or when the handoff happened. */
  dueAt: z.string(),
  /** The agent's `lastUserMessageAt` when scheduled; a later user message cancels it. */
  baseline: z.string().nullable(),
  /** Continues already sent for this stop, so a limit that has not lifted cannot loop forever. */
  attempts: z.number().int().nonnegative().default(0),
  status: z.enum(["pending", "sent"]).default("pending"),
  sentAt: z.string().nullable().default(null),
  /**
   * When the original session was sent back to review the replacement, or null. The review turn's
   * completion is what archives the replacement chain.
   */
  returnedAt: z.string().nullable().default(null),
  /** Earliest time an automatic return may be attempted again, after a failed or unstated reset. */
  returnRetryAt: z.string().nullable().optional(),
  /** When the original's review turn completed but archiving the replacement was deferred. */
  reviewedAt: z.string().nullable().optional(),
  /** Automatic returns that did not complete a review; capped so a broken review is not re-sent forever. */
  returnAttempts: z.number().int().nonnegative().optional(),
  /** When automatic returns stopped for this record (review cancelled, tries used up, or the
   * original used since the handoff). A manual Return still works and clears it. */
  returnStoppedAt: z.string().nullable().optional(),
  /** Optional metadata on confirm rows so confirming can hand off without storing conversation text. */
  workspaceId: z.string().nullable().optional(),
  turnId: z.string().nullable().optional(),
  subagent: z.boolean().optional(),
  transient: z.boolean().optional(),
  /** Why a resume waits. Absent means a usage limit. */
  cause: z.enum(["connection"]).optional(),
  /** When the limit was hit. Present only on a limit whose quota may come back early. */
  stoppedAt: z.string().optional(),
  /** The model that ran out, when known. */
  model: z.string().optional(),
  /** Set once usage data showed this quota used up, so a later reading with quota is a real change. */
  seenSpent: z.boolean().optional(),
  /** Set when quota came back before the stated reset and the continue was moved up. */
  early: z.boolean().optional(),
  scope: z.enum(["session", "weekly", "daily", "model", "unknown"]).optional(),
});

export type Job = z.output<typeof JobSchema>;

const FileSchema = z.object({ version: z.literal(1), jobs: z.array(z.unknown()) });

/** A state file larger than this is not ours; refuse it instead of parsing memory away. */
export const MAX_STATE_BYTES = 1_000_000;
/** Sent rows are history; keep a day of them, and never let the file grow without bound. */
export const SENT_RETENTION_MS = 24 * 3_600_000;
export const MAX_SENT_JOBS = 100;

export function storePath(): string {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "quota-relay", "jobs.json");
}

/** A corrupt file is set aside, never overwritten in place: the rows in it may still matter. */
export async function quarantine(path: string, reason: unknown): Promise<void> {
  const target = `${path}.corrupt-${Date.now()}`;
  try {
    await rename(path, target);
    console.error(`[quota-relay] ${path} was unreadable (${String(reason).slice(0, 120)}); moved to ${target}`);
  } catch {
    console.error(`[quota-relay] ${path} was unreadable and could not be moved aside`);
  }
}

/** Attempts at reading a state file before giving up on it, and the pause between them. */
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 200;

/**
 * The text of a state file, or null when there is nothing usable to read. A missing file is
 * normal. A file that cannot be read (too many open files, a permission change) is retried
 * briefly; if it still fails, a copy is kept before the caller starts empty, because the next save
 * would otherwise overwrite rows that were only unreadable for a moment.
 */
export async function readStateText(path: string, label: string): Promise<string | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      if ((await stat(path)).size > MAX_STATE_BYTES) {
        await quarantine(path, "file is implausibly large");
        return null;
      }
      return await readFile(path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (attempt < READ_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
        continue;
      }
      const copy = `${path}.unreadable-${Date.now()}`;
      try {
        await copyFile(path, copy);
        console.error(`[quota-relay] could not read ${label} (${code ?? "error"}); kept a copy at ${copy}`);
      } catch {
        console.error(`[quota-relay] could not read ${label} (${code ?? "error"}), nor copy it aside`);
      }
      return null;
    }
  }
}

/** Reads the jobs that still validate; one damaged row does not hide the rest. */
export async function readJobs(path = storePath()): Promise<Job[]> {
  const raw = await readStateText(path, "jobs");
  if (raw === null) return [];
  try {
    const file = FileSchema.parse(JSON.parse(raw));
    return file.jobs.flatMap((entry) => {
      const parsed = JobSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch (error) {
    await quarantine(path, error);
    return [];
  }
}

/**
 * How long a handoff record lives after its last activity. Longer than the 7-day reset horizon, so
 * a weekly limit can still return; the source's durable marker keeps blocking a second handoff.
 */
export const HANDOFF_RETENTION_MS = 14 * 24 * 3_600_000;

/** The last time a handoff record moved: created, returned, or reviewed. */
function handoffActivity(job: Job): number {
  const times = [job.sentAt, job.dueAt, job.returnedAt, job.reviewedAt, job.returnStoppedAt]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : Number.NaN;
}

/** Sent rows and stale confirmations expire after a day; handoff records after two weeks idle; pending resumes never. */
export function pruneJobs(jobs: Job[], now: Date = new Date()): Job[] {
  const kept = jobs.filter((job) => {
    // A handoff record is active state: it waits for the original's reset, a review turn, or a
    // deferred archive, and may live for days (weekly limits). Sent-row retention does not apply,
    // but an abandoned record must not grow the file forever.
    if (job.kind === "handoff") {
      const at = handoffActivity(job);
      return !Number.isFinite(at) || now.getTime() - at < HANDOFF_RETENTION_MS;
    }
    if (job.kind === "confirm" && job.status === "pending") {
      const at = Date.parse(job.dueAt);
      return !Number.isFinite(at) || now.getTime() - at < SENT_RETENTION_MS;
    }
    if (job.status !== "sent") return true;
    const at = Date.parse(job.sentAt ?? job.dueAt);
    return !Number.isFinite(at) || now.getTime() - at < SENT_RETENTION_MS;
  });
  const sent = kept
    .filter((job) => job.status === "sent" && job.kind !== "handoff")
    .sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt))
    .slice(0, MAX_SENT_JOBS);
  const keepSent = new Set(sent.map((job) => `${job.agentId}:${job.dueAt}`));
  return kept.filter(
    (job) => job.kind === "handoff" || job.status !== "sent" || keepSent.has(`${job.agentId}:${job.dueAt}`),
  );
}

/** Atomic write, owner-only: the file names your workspaces and agents. */
export async function writeJobs(jobs: Job[], path = storePath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ version: 1, jobs: pruneJobs(jobs) }, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}
