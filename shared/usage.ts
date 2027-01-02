import type { AccountState, Accounts } from "./accounts";
import { isOtherProductWindow, reportFor, targetHeadroom, windowApplies } from "./headroom";
import { isModelWindowName, MAX_RESET_HORIZON_MS, type LimitScope } from "./limit";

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
  /** The provider's own report timestamp, when it supplied one (not the list-level oldest time). */
  ownFetchedAt?: string | null;
  windows?: UsageWindowInfo[];
  /** What is left in each reported balance. */
  balances?: number[];
  /** Reports for other logins under the same provider id. */
  others?: UsageInfo[];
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
    const ownFetchedAt = typeof provider?.fetchedAt === "string" ? provider.fetchedAt : null;
    const fetchedAt = ownFetchedAt ?? payloadFetchedAt;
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
    const balances = (Array.isArray(provider?.balances) ? provider.balances : [])
      .map((balance) => num(record(balance)?.remaining))
      .filter((left): left is number => left !== null);
    const { others = [], ...prior } = usage.get(id) ?? {};
    usage.set(id, {
      remainingPct: remaining,
      resetsAt,
      status,
      fetchedAt,
      ownFetchedAt,
      windows: parsedWindows,
      balances,
      ...(usage.has(id) ? { others: [...others, prior as UsageInfo] } : {}),
    });
  }
  return usage;
}

function remainingOf(window: Json): number {
  const remaining = num(window.remainingPct);
  if (remaining !== null) return Math.min(100, Math.max(0, remaining));
  const used = num(window.usedPct);
  return used === null ? -1 : Math.min(100, Math.max(0, 100 - used));
}

const isModelWindow = (window: UsageWindowInfo): boolean =>
  isModelWindowName(`${window.id} ${window.label}`);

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
  provider = "",
): "clear" | { resetAt: string } | "keep" {
  if (!info) return "keep";
  if (info.status && info.status !== "available") return "keep";
  // With several logins under one id, a refilled one may not be the account that ran out.
  if (info.others && info.others.length > 0) return "keep";
  const fetchedMs = info.fetchedAt ? Date.parse(info.fetchedAt) : Number.NaN;
  const updatedMs = Date.parse(state.updatedAt);
  if (!Number.isFinite(fetchedMs) || (Number.isFinite(updatedMs) && fetchedMs <= updatedMs)) {
    return "keep";
  }

  const rawWindows =
    info.windows && info.windows.length > 0
      ? info.windows
      : [{ id: "", label: "", summary: true, remainingPct: info.remainingPct, resetsAt: info.resetsAt }];
  // A window for other models or other products says nothing about the one that ran out.
  const numeric = rawWindows.filter(
    (window) => !isOtherProductWindow(window) && window.remainingPct !== null && windowApplies(window, provider, state.model),
  );
  if (numeric.length === 0) return "keep";

  const scope: LimitScope = state.scope ?? "unknown";
  const scoped = scope !== "unknown" ? numeric.filter((window) => windowMatchesScope(window, scope)) : [];
  const spent = numeric.filter((window) => isSpent(window, now));
  const blockingSpent = scope === "model" ? spent : spent.filter((window) => !isModelWindow(window));

  if (blockingSpent.length > 0) {
    const relevant =
      scoped.find((window) => blockingSpent.includes(window)) ??
      (blockingSpent.length === 1 ? blockingSpent[0] : null);
    // Without the model, a window for one vendor's models may not be the one that ran out.
    const certain =
      relevant !== null &&
      (scope === "model" || state.model !== undefined || windowApplies(relevant, provider, "unknown"));
    if (certain && relevant.resetsAt) {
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
  hostProviders: ReadonlySet<string> | null = null,
): Accounts {
  let changed = false;
  const next: Accounts = {};
  for (const [provider, recorded] of Object.entries(accounts)) {
    let state = recorded;
    const at = Date.parse(state.resetAt);
    if (!Number.isFinite(at) || at <= now.getTime()) {
      changed = true;
      continue;
    }
    // Hosts stamp a usage list with the age of its oldest report, so one account that is rarely
    // refreshed makes every other look stale. Going from used up to quota left needs no timestamp,
    // as long as the report actually shows quota left rather than an elapsed cached reset.
    const { state: quota } = targetHeadroom(
      usage,
      { provider, model: state.model ?? null },
      { hostProviders, now, assumeResetElapsed: false },
    );
    const info = reportFor(usage, provider, hostProviders);
    if (quota === "room" && state.seenSpent) {
      const ownMs = info?.ownFetchedAt ? Date.parse(info.ownFetchedAt) : Number.NaN;
      const updatedMs = Date.parse(state.updatedAt);
      // A provider-stamped report older than this cooldown cannot prove quota came back. A list
      // timestamp can be old just because another account was rarely refreshed, so only trust an
      // explicitly stamped provider report for this check.
      if (!(Number.isFinite(ownMs) && Number.isFinite(updatedMs) && ownMs <= updatedMs)) {
        changed = true;
        continue;
      }
    }
    if (quota === "spent" && !state.seenSpent) {
      changed = true;
      state = { ...state, seenSpent: true };
    }
    const decision = reconcileAccountWithUsage(state, info, now, provider);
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
