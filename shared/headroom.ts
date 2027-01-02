import { targetSelector, type FallbackTarget } from "./handoff";
import { modelFamilyNames } from "./limit";
import type { UsageInfo, UsageWindowInfo } from "./usage";

/** What Paseo's usage data says about running one provider and model right now. */
export interface Headroom {
  /** `unknown` means no report covers this account, or the reports disagree about it. */
  state: "room" | "spent" | "unknown";
  /** The tightest window that applies, when the state is `room` or `spent`. */
  remainingPct: number | null;
}

/** An account with less than this left would stop again almost at once, so it counts as out. */
export const MIN_HEADROOM_PCT = 5;

const UNKNOWN: Headroom = { state: "unknown", remainingPct: null };

/** Windows for something other than agent turns: another product, inline completions, code review. */
const OTHER_PRODUCT = /_surface_|completions|code[-_ ]?review/i;
/** True for windows that meter another product rather than agent turns. */
export function isOtherProductWindow(window: UsageWindowInfo): boolean {
  return OTHER_PRODUCT.test(`${window.id} ${window.label}`);
}
/** Names that tie a window to one vendor's models when no model family is named. */
const VENDOR_NAMES = /gemini|claude|gpt|deepseek|grok|llama|qwen|kimi|glm|mistral/gi;

/** The models a window is limited to, or none when it covers the whole account. */
function windowNames(window: UsageWindowInfo): string[] {
  const text = `${window.id} ${window.label}`;
  const families = modelFamilyNames(text);
  if (families.length > 0) return families;
  return (text.match(VENDOR_NAMES) ?? []).map((name) => name.toLowerCase());
}

/** What is left in a window, optionally counting one whose reset has passed as refilled. */
function leftIn(window: UsageWindowInfo, now: Date, assumeResetElapsed = true): number | null {
  if (!assumeResetElapsed || window.remainingPct === null || window.remainingPct >= MIN_HEADROOM_PCT) {
    return window.remainingPct;
  }
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return Number.isFinite(reset) && reset <= now.getTime() ? 100 : window.remainingPct;
}

/** False for a window that meters only other models. Without a model, every window may apply. */
export function windowApplies(window: UsageWindowInfo, provider: string, model: string | null | undefined): boolean {
  if (!model) return true;
  const names = windowNames(window);
  const selector = `${provider}/${model}`.toLowerCase();
  return names.length === 0 || names.some((name) => selector.includes(name));
}

function reportHeadroom(info: UsageInfo, target: FallbackTarget, now: Date, assumeResetElapsed = true): Headroom {
  // A failed report may still carry figures, but not current ones.
  if (info.status && info.status !== "available") return UNKNOWN;
  const windows: UsageWindowInfo[] =
    info.windows && info.windows.length > 0
      ? info.windows
      : [{ id: "", label: "", summary: true, remainingPct: info.remainingPct, resetsAt: info.resetsAt }];
  // `auto` lets the provider choose, so a window for one model neither blocks nor vouches for it.
  const model = target.model && !/^(?:auto|default)$/i.test(target.model) ? target.model.toLowerCase() : null;
  const selector = `${target.provider}/${model ?? ""}`.toLowerCase();

  let tightest: number | null = null;
  let undecided = false;
  for (const window of windows) {
    if (isOtherProductWindow(window)) continue;
    const left = leftIn(window, now, assumeResetElapsed);
    if (left === null) continue;
    const names = windowNames(window);
    if (names.length > 0 && !names.some((name) => selector.includes(name))) {
      if (model === null && left < MIN_HEADROOM_PCT) undecided = true;
      continue;
    }
    if (tightest === null || left < tightest) tightest = left;
  }

  if (tightest === null) {
    // A prepaid account may report only its balances.
    const balances = info.balances ?? [];
    if (balances.length === 0) return UNKNOWN;
    return balances.some((left) => left > 0) ? { state: "room", remainingPct: null } : { state: "spent", remainingPct: 0 };
  }
  if (tightest < MIN_HEADROOM_PCT) return { state: "spent", remainingPct: tightest };
  return undecided ? UNKNOWN : { state: "room", remainingPct: tightest };
}

/**
 * The report for a provider. A usage plugin may name its source by vendor (`deepseek`) while the
 * provider has a longer id (`deepseek-harness-native`). That report is used only when no provider on
 * this host owns the shorter id: with both `claude` and `claude-work`, `claude` is another account.
 */
export function reportFor(
  usage: Map<string, UsageInfo>,
  provider: string,
  hostProviders: ReadonlySet<string> | null,
): UsageInfo | undefined {
  const own = usage.get(provider);
  if (own || !hostProviders) return own;
  const source = [...usage.keys()]
    .filter((id) => !hostProviders.has(id) && provider.startsWith(`${id}-`))
    .sort((a, b) => b.length - a.length)[0];
  return source === undefined ? undefined : usage.get(source);
}

export function targetHeadroom(
  usage: Map<string, UsageInfo>,
  target: FallbackTarget,
  options: { hostProviders?: ReadonlySet<string> | null; now?: Date; assumeResetElapsed?: boolean } = {},
): Headroom {
  const info = reportFor(usage, target.provider, options.hostProviders ?? null);
  if (!info) return UNKNOWN;
  // Paseo reports several logins of one provider under the same id, without saying which one an
  // agent would use. Only an answer they all share is an answer.
  const verdicts = [info, ...(info.others ?? [])].map((report) =>
    reportHeadroom(report, target, options.now ?? new Date(), options.assumeResetElapsed ?? true),
  );
  const [first] = verdicts;
  if (verdicts.some((verdict) => verdict.state !== first.state)) return UNKNOWN;
  const known = verdicts.map((verdict) => verdict.remainingPct).filter((left): left is number => left !== null);
  return { state: first.state, remainingPct: known.length > 0 ? Math.min(...known) : null };
}

export interface RankedTargets {
  /** Accounts to try, in order. */
  eligible: FallbackTarget[];
  /** Why the others were left out, for the log. */
  skipped: string[];
}

/**
 * The accounts to try, in list order. Only one known to be out is dropped: when no report covers an
 * account, it is assumed to have quota and keeps its place. Rebalancing is the one thing that
 * reorders, putting the most known quota first and accounts without a figure after, in list order.
 */
export function rankTargets(
  candidates: readonly FallbackTarget[],
  usage: Map<string, UsageInfo>,
  options: {
    hostProviders?: ReadonlySet<string> | null;
    now?: Date;
    mostQuotaFirst?: boolean;
    /**
     * The account this task already left because it ran out. It needs a report showing quota again,
     * or the task would bounce back to it.
     */
    cameFrom?: string | null;
  } = {},
): RankedTargets {
  const kept: Array<{ target: FallbackTarget; left: number | null }> = [];
  const skipped: string[] = [];
  for (const target of candidates) {
    const { state, remainingPct } = targetHeadroom(usage, target, options);
    if (state === "spent") skipped.push(`${targetSelector(target)} is out of quota`);
    else if (state === "unknown" && target.provider === options.cameFrom) skipped.push(`${targetSelector(target)} ran out earlier`);
    else kept.push({ target, left: remainingPct });
  }
  // Sorting is stable, so accounts that compare equal keep list order.
  if (options.mostQuotaFirst) kept.sort((a, b) => (b.left ?? -1) - (a.left ?? -1));
  return { eligible: kept.map((entry) => entry.target), skipped };
}
