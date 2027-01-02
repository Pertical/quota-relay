import type { Settings } from "../shared/settings";

export interface ToggleLabels {
  loading: string;
  unavailable: string;
  resumesOn: string;
  resumesOff: string;
  handoffsPaused: string;
  handoffsNeedResumes: string;
  handoffsOff: string;
  handoffsNeedAccounts: string;
  handoffsZeroHops: string;
  handoffsOn: (providers: string) => string;
}

const DEFAULT_LABELS: ToggleLabels = {
  loading: "Loading settings…",
  unavailable: "Settings are unavailable",
  resumesOn: "On",
  resumesOff: "Off — nothing is scheduled or sent",
  handoffsPaused: "Paused while automatic resumes are off",
  handoffsNeedResumes: "Off — turn on automatic resumes first",
  handoffsOff: "Off — stopped agents wait for their reset",
  handoffsNeedAccounts: "On — add accounts in Settings → Plugins → Quota Relay",
  handoffsZeroHops: "On — maximum handoffs is 0 in Settings → Plugins → Quota Relay",
  handoffsOn: (providers) => `On · ${providers}`,
};

export function resumeToggleDetail(
  status: string,
  values: Pick<Settings, "enabled"> | null,
  labels: ToggleLabels = DEFAULT_LABELS,
): string {
  if (!values) return status === "loading" ? labels.loading : labels.unavailable;
  return values.enabled ? labels.resumesOn : labels.resumesOff;
}

export function handoffToggleDetail(
  status: string,
  values: Pick<Settings, "enabled" | "autoSwitch" | "maxHops"> | null,
  providers: readonly string[],
  labels: ToggleLabels = DEFAULT_LABELS,
): string {
  if (!values) return status === "loading" ? labels.loading : labels.unavailable;
  if (!values.enabled) {
    return values.autoSwitch ? labels.handoffsPaused : labels.handoffsNeedResumes;
  }
  if (!values.autoSwitch) return labels.handoffsOff;
  if (providers.length === 0) return labels.handoffsNeedAccounts;
  if (values.maxHops <= 0) return labels.handoffsZeroHops;
  return labels.handoffsOn(providers.join(", "));
}
