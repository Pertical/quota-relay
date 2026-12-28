import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { groupByProject } from "../shared/group";
import { candidateTargets, parseChain } from "../shared/handoff";
import { cancelRpc, clearAccountRpc, listRpc, resumeNowRpc, returnNowRpc, waitingJobs, type JobView } from "../shared/rpc";
import { relaySettings } from "../shared/settings";

/** Shared with the sidebar row, so both read one query instead of polling twice. */
export const RELAY_LIST_KEY = ["quota-relay", "list"] as const;
const QUERY_KEY = RELAY_LIST_KEY;

const OUTCOME_LABELS = {
  resumed: "Continue sent",
  "handed-off": "Handed off",
  returned: "Returned to original",
  reclaimed: "Replacement archived",
  "gave-up": "Gave up",
  cancelled: "Cancelled",
} as const;

/** The project and session name together, for labels and accessibility. */
function sessionName(job: JobView): string {
  return [job.projectName, job.title ?? job.agentId.slice(0, 8)].filter(Boolean).join(" · ");
}

function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function RelayScreen({ theme, layout, navigation }: PluginScreenProps) {
  const list = useRpc(listRpc);
  const cancel = useRpc(cancelRpc);
  const clearAccount = useRpc(clearAccountRpc);
  const resumeNow = useRpc(resumeNowRpc);
  const returnNow = useRpc(returnNowRpc);
  const settings = useSettings(relaySettings);
  const queryClient = useQueryClient();
  const [saveError, setSaveError] = useState<string | null>(null);

  const data = useQuery({ queryKey: QUERY_KEY, queryFn: () => list({}), refetchInterval: 15_000 });
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  const cancelJob = useMutation({
    mutationFn: (job: Pick<JobView, "agentId" | "kind">) =>
      cancel({ agentId: job.agentId, kind: job.kind }),
    onSuccess: invalidate,
  });
  const sendNow = useMutation({ mutationFn: (agentId: string) => resumeNow({ agentId }), onSuccess: invalidate });
  const sendReturn = useMutation({ mutationFn: (agentId: string) => returnNow({ agentId }), onSuccess: invalidate });
  const clearCooldown = useMutation({
    mutationFn: (provider: string) => clearAccount({ provider }),
    onSuccess: invalidate,
  });

  const settingsReady = settings.status === "ready";
  const enabled = settingsReady && settings.values.enabled;
  const reconnects = settingsReady && settings.values.resumeAfterDisconnect;
  const toggle = () => {
    if (settings.status !== "ready" || settings.saving) return;
    setSaveError(null);
    void settings.save({ ...settings.values, enabled: !settings.values.enabled }, settings.revision).then(async (ok) => {
      if (!ok) {
        setSaveError("Could not save the automatic resume setting");
        await settings.reload().catch(() => undefined);
      }
    });
  };

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      body: { padding: layout.compact ? 16 : 24, gap: layout.compact ? 12 : 16 },
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 18 : 20, fontWeight: "600" as const },
      section: { color: theme.colors.foregroundMuted, fontSize: 12, letterSpacing: 0.6 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 12,
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
      },
      card: { gap: 6, padding: 12, borderRadius: 10, backgroundColor: theme.colors.surface1 },
      name: { color: theme.colors.foreground, fontWeight: "600" as const },
      project: { color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600" as const },
      detail: { color: theme.colors.foregroundMuted, fontSize: 13 },
      actions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, marginTop: 4 },
      button: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 },
      primary: { backgroundColor: theme.colors.accent },
      buttonText: { color: theme.colors.foreground, fontSize: 13 },
      primaryText: { color: theme.colors.accentForeground, fontSize: 13 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
    }),
    [theme, layout.compact],
  );

  const jobs = data.data?.jobs ?? [];
  const accounts = (data.data?.accounts ?? []).filter((account) => account.cooling);
  const history = data.data?.history ?? [];
  // A refused resume returns its reason; a transport failure throws.
  const sendError = sendNow.data?.error ?? (sendNow.error ? "Could not reach the daemon" : null);
  const returnError = sendReturn.data?.error ?? (sendReturn.error ? "Could not reach the daemon" : null);
  const cancelError = cancelJob.error
    ? "Could not reach the daemon"
    : cancelJob.data && !cancelJob.data.ok
      ? "Nothing to cancel; the list was out of date"
      : null;
  const clearError = clearCooldown.error
    ? "Could not reach the daemon"
    : clearCooldown.data && !clearCooldown.data.ok
      ? "Nothing to clear; the list was out of date"
      : null;
  const actionError = sendError ?? returnError ?? cancelError ?? clearError ?? saveError;
  const pending = waitingJobs(jobs);
  // Same-project sessions share one heading, so two "continue" sessions are distinguishable.
  const pendingGroups = groupByProject(pending);
  const switchReady = settingsReady && settings.values.autoSwitch && settings.values.maxHops > 0;
  const chain = switchReady ? parseChain(settings.values.fallbackChain) : [];

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.body}>
      <Text style={styles.title}>Quota Relay</Text>
      <Text style={styles.hint}>
        When an agent stops at a usage limit, it continues after the reset, or moves to another
        account if switching is on in settings.
      </Text>

      <View style={styles.row}>
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={styles.name}>Automatic resumes</Text>
          <Text style={styles.detail}>
            {settingsReady
              ? enabled
                ? "On"
                : "Off — nothing is scheduled or sent"
              : settings.status === "loading"
                ? "Loading settings…"
                : "Settings are unavailable"}
          </Text>
        </View>
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: enabled }}
          accessibilityLabel="Automatic resumes"
          disabled={!settingsReady || settings.saving}
          onPress={toggle}
          style={[styles.button, enabled ? styles.primary : null, !settingsReady ? { opacity: 0.5 } : null]}
        >
          <Text style={enabled ? styles.primaryText : styles.buttonText}>{enabled ? "On" : "Off"}</Text>
        </Pressable>
      </View>

      {accounts.length > 0 ? (
        <>
          <Text style={styles.section}>Accounts out of quota</Text>
          {accounts.map((account) => (
            <View key={account.provider} style={styles.row}>
              <View style={{ gap: 2, flexShrink: 1 }}>
                <Text style={styles.name}>{account.provider}</Text>
                <Text style={styles.detail}>
                  free again at {when(account.resetAt)}
                  {account.scope && account.scope !== "unknown" ? ` · ${account.scope} limit` : ""}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Clear out-of-quota status for ${account.provider}`}
                style={styles.button}
                onPress={() => clearCooldown.mutate(account.provider)}
              >
                <Text style={styles.buttonText}>Clear</Text>
              </Pressable>
            </View>
          ))}
        </>
      ) : null}

      <Text style={styles.section}>Scheduled</Text>
      {pending.length === 0 ? (
        <Text style={styles.hint}>Nothing waiting. This fills when an agent stops at a usage limit{reconnects ? " or loses its connection" : ""}.</Text>
      ) : (
        pendingGroups.map((group) => (
          <View key={group.projectName ?? group.jobs[0].agentId} style={{ gap: 8 }}>
            {group.projectName ? <Text style={styles.project}>{group.projectName}</Text> : null}
            {group.jobs.map((job) => (
              <View key={job.agentId} style={styles.card}>
                <Text style={styles.name}>{job.title ?? job.agentId.slice(0, 8)}</Text>
                <Text style={styles.detail}>
                  {job.kind === "confirm"
                    ? (() => {
                        const canSwitch =
                          switchReady &&
                          !job.transient &&
                          !job.subagent &&
                          candidateTargets(chain, job.provider).length > 0;
                        const resetAhead = Date.parse(job.dueAt) > Date.now();
                        if (canSwitch && resetAhead) {
                          return `${job.provider} · limit seen in the agent's message — confirm to switch accounts, or resume at ${when(job.dueAt)}`;
                        }
                        if (canSwitch) {
                          return `${job.provider} · limit seen in the agent's message — confirm to switch accounts`;
                        }
                        if (resetAhead) {
                          return `${job.provider} · limit seen in the agent's message — confirm to resume at ${when(job.dueAt)}`;
                        }
                        return `${job.provider} · limit seen in the agent's message — confirm to send`;
                      })()
                    : `${job.provider}${job.cause === "connection" ? " · connection failed" : ""} · resumes at ${when(job.dueAt)}${job.attempts > 0 ? ` · ${job.attempts} sent` : ""}`}
                </Text>
                <View style={styles.actions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={job.kind === "confirm" ? `Confirm the limit for ${sessionName(job)}` : `Resume ${sessionName(job)} now`}
                    style={[styles.button, styles.primary]}
                    onPress={() => sendNow.mutate(job.agentId)}
                  >
                    <Text style={styles.primaryText}>{job.kind === "confirm" ? "Confirm" : "Resume now"}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Cancel the resume for ${sessionName(job)}`}
                    style={styles.button}
                    onPress={() => cancelJob.mutate(job)}
                  >
                    <Text style={styles.danger}>Cancel</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        ))
      )}

      {jobs.some((job) => job.kind === "handoff") ? <Text style={styles.section}>Handed off</Text> : null}
      {jobs
        .filter((job) => job.kind === "handoff")
        .map((job) => (
          <View key={job.agentId} style={styles.card}>
            <Text style={styles.name}>{job.title ?? job.agentId.slice(0, 8)}</Text>
            <Text style={styles.detail}>
              {job.returnedAt
                ? job.reviewedAt
                  ? "reviewed the replacement · archiving it once it is idle"
                  : job.returnRetryAt
                    ? "returned to the original session · the review did not complete — retry"
                    : "returned to the original session · review in progress"
                : job.status === "pending"
                  ? job.handoffAgentId || Date.parse(job.dueAt) > Date.now() - 120_000
                    ? `${job.provider} ran out · starting a new agent`
                    : `${job.provider} ran out · the handoff was interrupted; check for a new agent before dismissing`
                  : job.returnStoppedAt
                    ? `${job.provider} ran out · a new agent continues the task · automatic return stopped, use Return`
                    : `${job.provider} ran out · a new agent continues the task`}
            </Text>
            <View style={styles.actions}>
              {!job.handoffAgentId || job.reviewedAt || (job.returnedAt && !job.returnRetryAt) ? null : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Return ${sessionName(job)} to its original session`}
                  style={[styles.button, styles.primary]}
                  onPress={() => sendReturn.mutate(job.agentId)}
                >
                  <Text style={styles.primaryText}>Return</Text>
                </Pressable>
              )}
              {navigation?.openAgent && job.handoffAgentId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open the agent continuing ${sessionName(job)}`}
                  style={styles.button}
                  onPress={() => navigation.openAgent?.({ agentId: job.handoffAgentId as string })}
                >
                  <Text style={styles.buttonText}>Open</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Dismiss the handoff record for ${sessionName(job)}`}
                style={styles.button}
                onPress={() => cancelJob.mutate({ agentId: job.agentId, kind: "handoff" })}
              >
                <Text style={styles.danger}>Dismiss</Text>
              </Pressable>
            </View>
          </View>
        ))}

      {history.length > 0 ? (
        <>
          <Text style={styles.section}>Last 24 hours</Text>
          {history.slice(0, 8).map((entry) => (
            <View key={`${entry.agentId}-${entry.at}`} style={styles.row}>
              <View style={{ gap: 2, flexShrink: 1 }}>
                <Text style={styles.name}>{entry.title ?? entry.agentId.slice(0, 8)}</Text>
                <Text style={styles.detail}>
                  {OUTCOME_LABELS[entry.outcome]}
                  {entry.detail ? ` · ${entry.detail}` : ""}
                </Text>
              </View>
              <Text style={styles.detail}>{when(entry.at)}</Text>
            </View>
          ))}
        </>
      ) : null}

      {actionError ? <Text style={styles.danger}>{actionError}</Text> : null}
    </ScrollView>
  );
}
