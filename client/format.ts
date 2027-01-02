import type { JobView } from "../shared/rpc";

export type CountdownParts =
  | { kind: "soon" }
  | { kind: "minutes"; minutes: number }
  | { kind: "hours"; hours: number; minutes: number }
  | { kind: "days"; days: number; hours: number };

export function countdownParts(iso: string, nowMs = Date.now()): CountdownParts | null {
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return null;
  const diff = target - nowMs;
  if (diff <= 0) return null;
  if (diff < 60_000) return { kind: "soon" };
  const totalMinutes = Math.round(diff / 60_000);
  if (totalMinutes < 60) return { kind: "minutes", minutes: Math.max(1, totalMinutes) };
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return { kind: "hours", hours: totalHours, minutes };
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return { kind: "days", days, hours };
}

export function formatCountdown(
  iso: string,
  format?: {
    soon: string;
    minutes: (minutes: number) => string;
    hoursMinutes: (hours: number, minutes: number) => string;
    hours: (hours: number) => string;
    daysHours: (days: number, hours: number) => string;
    days: (days: number) => string;
  },
  nowMs = Date.now(),
): string | null {
  const parts = countdownParts(iso, nowMs);
  if (!parts) return null;
  const labels = format ?? {
    soon: "in <1m",
    minutes: (minutes: number) => `in ${minutes}m`,
    hoursMinutes: (hours: number, minutes: number) => `in ${hours}h ${minutes}m`,
    hours: (hours: number) => `in ${hours}h`,
    daysHours: (days: number, hours: number) => `in ${days}d ${hours}h`,
    days: (days: number) => `in ${days}d`,
  };
  if (parts.kind === "soon") return labels.soon;
  if (parts.kind === "minutes") return labels.minutes(parts.minutes);
  if (parts.kind === "hours") {
    return parts.minutes > 0 ? labels.hoursMinutes(parts.hours, parts.minutes) : labels.hours(parts.hours);
  }
  return parts.hours > 0 ? labels.daysHours(parts.days, parts.hours) : labels.days(parts.days);
}

export type WorkspaceBadgeInfo =
  | { kind: "confirm"; count: number; tone: "warning" }
  | { kind: "resume"; count: number; dueAt: string; tone: "info" }
  | { kind: "reviewing"; count: number; tone: "success" }
  | { kind: "handoff"; count: number; provider: string | null; tone: "success" };

function targetProviderShort(job: JobView): string | null {
  const raw = job.handoffTarget ?? "";
  const slash = raw.indexOf("/");
  const base = slash >= 0 ? raw.slice(0, slash) : raw;
  const space = base.indexOf(" ");
  const clean = (space >= 0 ? base.slice(0, space) : base).trim();
  return clean || null;
}

/**
 * Picks the single highest-priority badge for one workspace: confirm warnings win over pending
 * resumes, which win over active handoffs.
 */
export function workspaceBadgeInfo(jobs: readonly JobView[], workspaceId: string): WorkspaceBadgeInfo | null {
  const matching = jobs.filter((job) => job.workspaceId === workspaceId);
  if (matching.length === 0) return null;
  const moved = new Set(matching.filter((job) => job.kind === "handoff").map((job) => job.agentId));
  const confirms = matching.filter(
    (job) => job.kind === "confirm" && job.status === "pending" && !moved.has(job.agentId),
  );
  if (confirms.length > 0) return { kind: "confirm", count: confirms.length, tone: "warning" };

  const resumes = matching
    .filter((job) => job.kind === "resume" && job.status === "pending" && !moved.has(job.agentId))
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  if (resumes.length > 0) return { kind: "resume", count: resumes.length, dueAt: resumes[0].dueAt, tone: "info" };

  const handoffs = matching.filter((job) => job.kind === "handoff");
  if (handoffs.length === 0) return null;
  const reviewing = handoffs.filter((job) => Boolean(job.returnedAt && !job.returnRetryAt));
  if (reviewing.length > 0) return { kind: "reviewing", count: reviewing.length, tone: "success" };
  const replacementIds = new Set(
    handoffs.map((job) => job.handoffAgentId).filter((id): id is string => Boolean(id)),
  );
  const roots = handoffs.filter((job) => !replacementIds.has(job.agentId));
  const active = roots.length > 0 ? roots : handoffs;
  const byAgent = new Map(handoffs.map((job) => [job.agentId, job]));
  let leaf = active[0];
  const seen = new Set<string>([leaf.agentId]);
  while (leaf.handoffAgentId) {
    const next = byAgent.get(leaf.handoffAgentId);
    if (!next || seen.has(next.agentId)) break;
    seen.add(next.agentId);
    leaf = next;
  }
  return { kind: "handoff", count: active.length, provider: targetProviderShort(leaf), tone: "success" };
}
