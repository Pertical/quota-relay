import type { LimitScope } from "./limit";

/**
 * One account is one Paseo provider id: `claude`, `claude-work`, `codex`, `deepseek-harness-native`.
 * A subscription's window is shared by every agent on that provider, so the cooldown belongs to
 * the account rather than to any single agent.
 */
export interface AccountState {
  /** When the account is expected to have quota again. */
  resetAt: string;
  scope?: LimitScope;
  updatedAt: string;
  /** The model that ran out, when known: one account can meter its models apart. */
  model?: string;
  /** Set once usage data showed this quota used up, so a later reading with quota is a real change. */
  seenSpent?: boolean;
}

export type Accounts = Record<string, AccountState>;

/** Drops cooldowns that have already elapsed. Returns the original object when nothing changed. */
export function pruneAccounts(accounts: Accounts, now: Date): Accounts {
  const entries = Object.entries(accounts);
  let changed = false;
  const next: Accounts = {};
  for (const [provider, state] of entries) {
    const at = Date.parse(state.resetAt);
    if (Number.isFinite(at) && at > now.getTime()) next[provider] = state;
    else changed = true;
  }
  return changed ? next : accounts;
}

/** Removes a provider's recorded cooldown. Returns the original object when absent. */
export function clearAccount(accounts: Accounts, provider: string): Accounts {
  if (!(provider in accounts)) return accounts;
  const next = { ...accounts };
  delete next[provider];
  return next;
}

export function recordAccount(
  accounts: Accounts,
  provider: string,
  resetAt: Date | null,
  scope: LimitScope,
  now: Date,
  model?: string | null,
): Accounts {
  if (!resetAt) return accounts;
  // The latest notice is the provider's current word for the account, even when it names an
  // earlier reset than a record already kept: that record may be stale, mis-read or model-scoped.
  return {
    ...accounts,
    [provider]: { resetAt: resetAt.toISOString(), scope, updatedAt: now.toISOString(), ...(model ? { model } : {}) },
  };
}

export function coolingUntil(accounts: Accounts, provider: string, now: Date): Date | null {
  const state = accounts[provider];
  if (!state) return null;
  const at = Date.parse(state.resetAt);
  return Number.isFinite(at) && at > now.getTime() ? new Date(at) : null;
}

export function isCooling(accounts: Accounts, provider: string, now: Date): boolean {
  return coolingUntil(accounts, provider, now) !== null;
}

/** The earliest instant any recorded account frees up, for scheduling when every account is cooling. */
export function earliestReset(accounts: Accounts, now: Date): Date | null {
  let earliest: number | null = null;
  for (const state of Object.values(accounts)) {
    const at = Date.parse(state.resetAt);
    if (Number.isFinite(at) && at > now.getTime() && (earliest === null || at < earliest)) earliest = at;
  }
  return earliest === null ? null : new Date(earliest);
}
