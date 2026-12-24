import type { AccountState, Accounts } from "./accounts";
import type { FallbackTarget } from "./handoff";
import { MAX_RESET_HORIZON_MS, type LimitScope } from "./limit";

export interface UsageWindowInfo {
  id: string;
  label: string;
  summary: boolean;
  remainingPct: number | null;
  resetsAt: string | null;
}

/** What one account's usage sources say about the headroom it has left. */
export interface UsageInfo {
  /** 0..100 when the provider reports a percentage, otherwise null. */
  remainingPct: number | null;
  /** When the current window resets, when reported. */
  resetsAt: string | null;
  status?: string | null;
  fetchedAt?: string | null;
  windows?: UsageWindowInfo[];
}

const REFILL_MIN_PCT = 5;
const RESET_SHIFT_MS = 2 * 60_000;

type Json = Record<string, unknown>;

const record = (value: unknown): Json | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Reads `providers.listUsage()` into one entry per provider. Paseo's usage sources fill these
 * windows; this plugin never contacts a provider itself.
 */
export function parseUsage(payload: unknown): Map<string, UsageInfo> {
  const usage = new Map<string, UsageInfo>();
  const root = record(payload);
  const providers = root?.providers;
  if (!Array.isArray(providers)) return usage;
  const payloadFetchedAt = typeof root?.fetchedAt === "string" ? root.fetchedAt : null;

  for (const entry of providers) {
    const provider = record(entry);
    const id = typeof provider?.providerId === "string" ? provider.providerId : null;
    if (!id) continue;

    const status = typeof provider?.status === "string" ? provider.status : null;
    const fetchedAt = typeof provider?.fetchedAt === "string" ? provider.fetchedAt : payloadFetchedAt;
    const rawWindows = Array.isArray(provider?.windows) ? provider.windows.map(record).filter((w): w is Json => w !== null) : [];
    const parsedWindows: UsageWindowInfo[] = rawWindows.map((window) => {
      const value = remainingOf(window);
      return {
        id: typeof window.id === "string" ? window.id : "",
        label: typeof window.label === "string" ? window.label : "",
        summary: window.summary === true,
        remainingPct: value >= 0 ? value : null,
        resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : null,
      };
    });
    // The summary window is the one the usage panel pins; otherwise take the healthiest window.
    const summary = rawWindows.find((window) => window.summary === true) ?? null;
    const withPct = rawWindows.filter((window) => num(window.remainingPct) !== null || num(window.usedPct) !== null);
    const best =
      (summary && remainingOf(summary) >= 0 ? summary : null) ??
      withPct.sort((a, b) => remainingOf(b) - remainingOf(a))[0] ??
      summary ??
      null;

    const remainingValue = best ? remainingOf(best) : -1;
    const remaining = remainingValue >= 0 ? remainingValue : null;
    const resetsAt = typeof best?.resetsAt === "string" ? best.resetsAt : null;
    usage.set(id, { remainingPct: remaining, resetsAt, status, fetchedAt, windows: parsedWindows });
  }
  return usage;
}

function remainingOf(window: Json): number {
  const remaining = num(window.remainingPct);
  if (remaining !== null) return Math.min(100, Math.max(0, remaining));
  const used = num(window.usedPct);
  return used === null ? -1 : Math.min(100, Math.max(0, 100 - used));
}

/**
 * Orders eligible accounts by headroom, healthiest first. Accounts whose usage is unknown keep
 * their chain order and sit after the known ones: a guess is worse than a stated number.
 */
export function rankByHeadroom(candidates: FallbackTarget[], usage: Map<string, UsageInfo>): FallbackTarget[] {
  return candidates
    .map((target, index) => ({ target, index, headroom: usage.get(target.provider)?.remainingPct ?? null }))
    .sort((a, b) => {
      if (a.headroom === null && b.headroom === null) return a.index - b.index;
      if (a.headroom === null) return 1;
      if (b.headroom === null) return -1;
      return b.headroom - a.headroom || a.index - b.index;
    })
    .map((entry) => entry.target);
}

/**
 * A provider whose reported window still has meaningful room. Unknown usage counts as usable;
 * a spent window whose reset has already passed is treated the same way, because the report is
 * probably stale and the account has refilled.
 */
export function hasHeadroom(
  usage: Map<string, UsageInfo>,
  provider: string,
  minimumPct = 1,
  now: Date = new Date(),
): boolean {
  const info = usage.get(provider);
  if (!info || info.remainingPct === null) return true;
  if (info.remainingPct >= minimumPct) return true;
  const reset = info.resetsAt ? Date.parse(info.resetsAt) : Number.NaN;
  return Number.isFinite(reset) && reset <= now.getTime();
}

const isModelWindow = (window: UsageWindowInfo): boolean =>
  /opus|sonnet|haiku|model/i.test(`${window.id} ${window.label}`);

function windowMatchesScope(window: UsageWindowInfo, scope: LimitScope): boolean {
  const name = `${window.id} ${window.label}`;
  if (scope === "session") return /5[-_ ]?h(?:our)?|five[-_ ]?hour|session|rolling/i.test(name);
  if (scope === "weekly") return /week|7[-_ ]?d|seven[-_ ]?day/i.test(name);
  if (scope === "daily") return /day|daily|24[-_ ]?h/i.test(name);
  if (scope === "model") return isModelWindow(window);
  return false;
}

const resetElapsed = (window: UsageWindowInfo, now: Date): boolean => {
  const at = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return Number.isFinite(at) && at <= now.getTime();
};

const isSpent = (window: UsageWindowInfo, now: Date): boolean =>
  window.remainingPct !== null && window.remainingPct < 1 && !resetElapsed(window, now);

const hasRefilled = (window: UsageWindowInfo, now: Date): boolean =>
  window.remainingPct !== null && (window.remainingPct >= REFILL_MIN_PCT || resetElapsed(window, now));

/**
 * Reconciles a recorded out-of-quota cooldown against a newer usage report from Paseo (for example
 * after a reset card refills a Claude window early). Stale or incomplete reports leave it intact.
 */
export function reconcileAccountWithUsage(
  state: AccountState,
  info: UsageInfo | undefined,
  now: Date,
): "clear" | { resetAt: string } | "keep" {
  if (!info) return "keep";
  if (info.status && info.status !== "available") return "keep";
  const fetchedMs = info.fetchedAt ? Date.parse(info.fetchedAt) : Number.NaN;
  const updatedMs = Date.parse(state.updatedAt);
  if (!Number.isFinite(fetchedMs) || (Number.isFinite(updatedMs) && fetchedMs <= updatedMs)) {
    return "keep";
  }

  const rawWindows =
    info.windows && info.windows.length > 0
      ? info.windows
      : [{ id: "", label: "", summary: true, remainingPct: info.remainingPct, resetsAt: info.resetsAt }];
  const numeric = rawWindows.filter((window) => window.remainingPct !== null);
  if (numeric.length === 0) return "keep";

  const scope: LimitScope = state.scope ?? "unknown";
  const scoped = scope !== "unknown" ? numeric.filter((window) => windowMatchesScope(window, scope)) : [];
  const spent = numeric.filter((window) => isSpent(window, now));
  const blockingSpent = scope === "model" ? spent : spent.filter((window) => !isModelWindow(window));

  if (blockingSpent.length > 0) {
    const relevant =
      scoped.find((window) => blockingSpent.includes(window)) ??
      (blockingSpent.length === 1 ? blockingSpent[0] : null);
    if (relevant?.resetsAt) {
      const newResetMs = Date.parse(relevant.resetsAt);
      if (
        Number.isFinite(newResetMs) &&
        newResetMs > now.getTime() &&
        newResetMs - now.getTime() <= MAX_RESET_HORIZON_MS &&
        Math.abs(newResetMs - Date.parse(state.resetAt)) > RESET_SHIFT_MS
      ) {
        return { resetAt: new Date(newResetMs).toISOString() };
      }
    }
    return "keep";
  }

  if (scope === "model") {
    return scoped.length > 0 && scoped.every((window) => hasRefilled(window, now)) ? "clear" : "keep";
  }
  if (scoped.length > 0) {
    return scoped.every((window) => hasRefilled(window, now)) ? "clear" : "keep";
  }
  return numeric.every((window) => hasRefilled(window, now)) ? "clear" : "keep";
}

/** Prunes elapsed cooldowns and reconciles active ones against usage. Returns `accounts` if unchanged. */
export function reconcileAccountsWithUsage(
  accounts: Accounts,
  usage: Map<string, UsageInfo>,
  now: Date,
): Accounts {
  let changed = false;
  const next: Accounts = {};
  for (const [provider, state] of Object.entries(accounts)) {
    const at = Date.parse(state.resetAt);
    if (!Number.isFinite(at) || at <= now.getTime()) {
      changed = true;
      continue;
    }
    const decision = reconcileAccountWithUsage(state, usage.get(provider), now);
    if (decision === "clear") {
      changed = true;
      continue;
    }
    if (decision === "keep") {
      next[provider] = state;
      continue;
    }
    changed = true;
    next[provider] = { ...state, resetAt: decision.resetAt, updatedAt: now.toISOString() };
  }
  return changed ? next : accounts;
}
