import type { Settings } from "../shared/settings";

export function resumeToggleDetail(status: string, values: Pick<Settings, "enabled"> | null): string {
  if (!values) return status === "loading" ? "Loading settings…" : "Settings are unavailable";
  return values.enabled ? "On" : "Off — nothing is scheduled or sent";
}

export function handoffToggleDetail(
  status: string,
  values: Pick<Settings, "enabled" | "autoSwitch" | "maxHops"> | null,
  providers: readonly string[],
): string {
  if (!values) return status === "loading" ? "Loading settings…" : "Settings are unavailable";
  if (!values.enabled) {
    return values.autoSwitch ? "Paused while automatic resumes are off" : "Off — turn on automatic resumes first";
  }
  if (!values.autoSwitch) return "Off — stopped agents wait for their reset";
  if (providers.length === 0) return "On — add accounts in Settings → Quota Relay";
  if (values.maxHops <= 0) return "On — maximum handoffs is 0 in Settings → Quota Relay";
  return `On · ${providers.join(", ")}`;
}
