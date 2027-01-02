import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { groupByProject } from "../shared/group";
import { candidateTargets, chainProviders, formatChain, parseChain } from "../shared/handoff";
import {
  cancelRpc,
  clearAccountRpc,
  listRpc,
  providerCatalogRpc,
  resumeNowRpc,
  returnNowRpc,
  waitingJobs,
  type JobView,
} from "../shared/rpc";
import { relaySettings, type Settings } from "../shared/settings";
import { useAutosave } from "./autosave";
import { formatCountdown } from "./format";
import { isCjkLocale, isRtlLocale, localizeError, localizeHistoryDetail, localizeScope, useRelayI18n } from "./i18n";
import { handoffToggleDetail, resumeToggleDetail } from "./toggle";
import { useRelayUpdates } from "./useRelayUpdates";

/** Shared with the sidebar row and workspace badges, so all read one query instead of polling twice. */
export const RELAY_LIST_KEY = ["quota-relay", "list"] as const;
const QUERY_KEY = RELAY_LIST_KEY;

/** The project and session name together, for labels and accessibility. */
function sessionName(job: JobView): string {
  return [job.projectName, job.title ?? job.agentId.slice(0, 8)].filter(Boolean).join(" · ");
}

function when(iso: string, locale: string, unknownLabel: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return unknownLabel;
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function RelayScreen({ theme, layout, navigation }: PluginScreenProps) {
  const { t, locale } = useRelayI18n();
  const rtl = isRtlLocale(locale);
  const cjk = isCjkLocale(locale);
  const list = useRpc(listRpc);
  const cancel = useRpc(cancelRpc);
  const clearAccount = useRpc(clearAccountRpc);
  const resumeNow = useRpc(resumeNowRpc);
  const returnNow = useRpc(returnNowRpc);
  const providerCatalog = useRpc(providerCatalogRpc);
  const settings = useSettings(relaySettings);
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  useRelayUpdates(QUERY_KEY);

  const data = useQuery({ queryKey: QUERY_KEY, queryFn: () => list({}), refetchInterval: 15_000 });
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  const cancelJob = useMutation({
    mutationFn: (job: Pick<JobView, "agentId" | "kind">) =>
      cancel({ agentId: job.agentId, kind: job.kind }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      if (!res.ok) setActionError(t("screen.cancelStale"));
      invalidate();
    },
    onError: () => setActionError(t("screen.daemonError")),
  });
  const sendNow = useMutation({
    mutationFn: (agentId: string) => resumeNow({ agentId }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      if (res.error) setActionError(localizeError(res.error, t));
      invalidate();
    },
    onError: () => setActionError(t("screen.daemonError")),
  });
  const sendReturn = useMutation({
    mutationFn: (agentId: string) => returnNow({ agentId }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      if (res.error) setActionError(localizeError(res.error, t));
      invalidate();
    },
    onError: () => setActionError(t("screen.daemonError")),
  });
  const clearCooldown = useMutation({
    mutationFn: (provider: string) => clearAccount({ provider }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      if (!res.ok) setActionError(t("screen.clearStale"));
      invalidate();
    },
    onError: () => setActionError(t("screen.daemonError")),
  });

  const { pending: pendingSettings, change } = useAutosave<Settings>(settings, (ok, changed) => {
    if (ok) {
      setActionError(null);
      return;
    }
    const keys = Object.keys(changed);
    if (keys.length === 1 && keys[0] === "autoSwitch") setActionError(t("screen.saveHandoffError"));
    else if (keys.length === 1 && keys[0] === "enabled") setActionError(t("screen.saveResumeError"));
    else setActionError(t("screen.saveError"));
  });

  const settingsReady = settings.status === "ready";
  const values: Settings | null = settingsReady ? { ...settings.values, ...pendingSettings } : null;
  const enabled = values?.enabled ?? false;
  const autoSwitch = values?.autoSwitch ?? false;
  const reconnects = values?.resumeAfterDisconnect ?? false;
  const configuredChain = values ? parseChain(values.fallbackChain) : [];
  const configuredProviders = chainProviders(configuredChain);
  const needsAccounts = Boolean(values && values.enabled && values.autoSwitch && configuredProviders.length === 0);

  const catalog = useQuery({
    queryKey: ["quota-relay", "providers"],
    queryFn: () => providerCatalog({}),
    enabled: needsAccounts,
    staleTime: (query) => (query.state.data?.checked && query.state.data.providers.length > 0 ? 5 * 60_000 : 0),
  });

  const toggleLabels = {
    loading: t("toggle.loading"),
    unavailable: t("toggle.unavailable"),
    resumesOn: t("toggle.resumesOn"),
    resumesOff: t("toggle.resumesOff"),
    handoffsPaused: t("toggle.handoffsPaused"),
    handoffsNeedResumes: t("toggle.handoffsNeedResumes"),
    handoffsOff: t("toggle.handoffsOff"),
    handoffsNeedAccounts: t("toggle.handoffsNeedAccounts"),
    handoffsZeroHops: t("toggle.handoffsZeroHops"),
    handoffsOn: (providers: string) => t("toggle.handoffsOn", { providers }),
  };

  const countdownLabels = {
    soon: t("countdown.soon"),
    minutes: (minutes: number) => t("countdown.minutes", { minutes }),
    hoursMinutes: (hours: number, minutes: number) => t("countdown.hoursMinutes", { hours, minutes }),
    hours: (hours: number) => t("countdown.hours", { hours }),
    daysHours: (days: number, hours: number) => t("countdown.daysHours", { days, hours }),
    days: (days: number) => t("countdown.days", { days }),
  };

  const outcomeLabels = {
    resumed: t("outcome.resumed"),
    "handed-off": t("outcome.handedOff"),
    returned: t("outcome.returned"),
    reclaimed: t("outcome.reclaimed"),
    "gave-up": t("outcome.gaveUp"),
    cancelled: t("outcome.cancelled"),
  } as const;

  const formatTime = (iso: string) => when(iso, locale, t("screen.unknownTime"));
  const countdown = (iso: string) => formatCountdown(iso, countdownLabels);

  const toggleResumes = () => {
    if (!values) return;
    setActionError(null);
    change({ enabled: !values.enabled });
  };
  const toggleHandoffs = () => {
    if (!values || !values.enabled) return;
    setActionError(null);
    change({ autoSwitch: !values.autoSwitch });
  };
  const quickAddAccount = (provider: string) => {
    if (!values) return;
    setActionError(null);
    change({ fallbackChain: formatChain([...configuredChain, { provider, model: null }]) });
  };

  const styles = useMemo(() => {
    const writingDirection = rtl ? ("rtl" as const) : ("ltr" as const);
    return {
      screen: { flex: 1, backgroundColor: theme.colors.surface0, direction: writingDirection },
      body: { padding: layout.compact ? 16 : 24, gap: layout.compact ? 12 : 16, direction: writingDirection },
      title: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 18 : 20,
        fontWeight: "600" as const,
        writingDirection,
      },
      section: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        letterSpacing: cjk || rtl ? 0 : 0.6,
        writingDirection,
      },
      hint: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19, writingDirection },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 12,
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
      },
      rowText: { gap: 2, flex: 1, flexShrink: 1, minWidth: 0 },
      rowMeta: { color: theme.colors.foregroundMuted, fontSize: 13, flexShrink: 0, writingDirection },
      card: { gap: 6, padding: 12, borderRadius: 10, backgroundColor: theme.colors.surface1 },
      name: { color: theme.colors.foreground, fontWeight: "600" as const, writingDirection },
      project: { color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600" as const, writingDirection },
      detail: { color: theme.colors.foregroundMuted, fontSize: 13, writingDirection },
      actions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, marginTop: 4 },
      button: {
        minHeight: 34,
        justifyContent: "center" as const,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
        flexShrink: 0,
      },
      switchButton: { minWidth: 52, alignItems: "center" as const, flexShrink: 0 },
      primary: { backgroundColor: theme.colors.accent },
      buttonText: { color: theme.colors.foreground, fontSize: 13 },
      primaryText: { color: theme.colors.accentForeground, fontSize: 13 },
      danger: { color: theme.colors.statusDanger, fontSize: 13, writingDirection },
    };
  }, [theme, layout.compact, rtl, cjk]);

  const jobs = data.data?.jobs ?? [];
  const replacementIds = new Set(
    jobs
      .filter((job) => job.kind === "handoff" && job.handoffAgentId)
      .map((job) => job.handoffAgentId as string),
  );
  const accounts = (data.data?.accounts ?? []).filter((account) => account.cooling);
  const coolingByProvider = new Map(accounts.map((account) => [account.provider, account]));
  const history = data.data?.history ?? [];
  const pending = waitingJobs(jobs);
  // Same-project sessions share one heading, so two "continue" sessions are distinguishable.
  const pendingGroups = groupByProject(pending);
  const switchReady = Boolean(values && values.enabled && values.autoSwitch && values.maxHops > 0);
  const chain = switchReady ? configuredChain : [];
  const quickCandidates = (catalog.data?.providers ?? []).filter((provider) => provider.available && !provider.spent);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.body}>
      <Text style={styles.title}>{t("title")}</Text>
      <Text style={styles.hint}>{t("screen.intro")}</Text>
      {data.isError ? <Text style={styles.danger}>{t("screen.daemonError")}</Text> : null}

      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={styles.name}>{t("screen.automaticResumes")}</Text>
          <Text style={styles.detail}>{resumeToggleDetail(settings.status, values, toggleLabels)}</Text>
        </View>
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: enabled, disabled: !settingsReady }}
          accessibilityLabel={t("screen.automaticResumes")}
          disabled={!settingsReady}
          onPress={toggleResumes}
          style={[styles.button, styles.switchButton, enabled ? styles.primary : null, !settingsReady ? { opacity: 0.5 } : null]}
        >
          <Text style={enabled ? styles.primaryText : styles.buttonText}>{enabled ? t("screen.on") : t("screen.off")}</Text>
        </Pressable>
      </View>

      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={styles.name}>{t("screen.automaticHandoffs")}</Text>
          <Text style={styles.detail}>
            {handoffToggleDetail(settings.status, values, configuredProviders, toggleLabels)}
          </Text>
        </View>
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: autoSwitch, disabled: !settingsReady || !enabled }}
          accessibilityLabel={t("screen.automaticHandoffs")}
          disabled={!settingsReady || !enabled}
          onPress={toggleHandoffs}
          style={[
            styles.button,
            styles.switchButton,
            autoSwitch ? styles.primary : null,
            !settingsReady || !enabled ? { opacity: 0.5 } : null,
          ]}
        >
          <Text style={autoSwitch ? styles.primaryText : styles.buttonText}>
            {autoSwitch ? t("screen.on") : t("screen.off")}
          </Text>
        </Pressable>
      </View>

      {needsAccounts ? (
        <View style={styles.card}>
          <Text style={styles.name}>{t("quick.title")}</Text>
          {catalog.isPending ? (
            <Text style={styles.detail}>{t("quick.loading")}</Text>
          ) : quickCandidates.length === 0 ? (
            <Text style={styles.detail}>{t("quick.empty")}</Text>
          ) : (
            <>
              <Text style={styles.detail}>{t("quick.hint")}</Text>
              <View style={styles.actions}>
                {quickCandidates.map((provider) => (
                  <Pressable
                    key={provider.provider}
                    accessibilityRole="button"
                    accessibilityLabel={t("quick.addLabel", { label: provider.label })}
                    style={styles.button}
                    onPress={() => quickAddAccount(provider.provider)}
                  >
                    <Text style={styles.buttonText}>
                      {provider.remainingPct !== null
                        ? t("quick.buttonPct", { label: provider.label, pct: Math.round(provider.remainingPct) })
                        : t("quick.button", { label: provider.label })}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </>
          )}
        </View>
      ) : null}

      {accounts.length > 0 ? (
        <>
          <Text style={styles.section}>{t("screen.accountsSection")}</Text>
          {accounts.map((account) => {
            const left = countdown(account.resetAt);
            const resetText = left
              ? t("screen.freeAgainCountdown", { countdown: left, time: formatTime(account.resetAt) })
              : t("screen.freeAgain", { time: formatTime(account.resetAt) });
            const scope = localizeScope(account.scope, t);
            return (
              <View key={account.provider} style={styles.row}>
                <View style={styles.rowText}>
                  <Text style={styles.name}>{account.provider}</Text>
                  <Text style={styles.detail}>
                    {resetText}
                    {scope ? ` · ${t("screen.limitScope", { scope })}` : ""}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("screen.clearLabel", { provider: account.provider })}
                  style={styles.button}
                  onPress={() => clearCooldown.mutate(account.provider)}
                >
                  <Text style={styles.buttonText}>{t("screen.clear")}</Text>
                </Pressable>
              </View>
            );
          })}
        </>
      ) : null}

      <Text style={styles.section}>{t("screen.scheduledSection")}</Text>
      {pending.length === 0 ? (
        <Text style={styles.hint}>
          {reconnects ? t("screen.nothingWaitingDisconnect") : t("screen.nothingWaiting")}
        </Text>
      ) : (
        pendingGroups.map((group) => (
          <View key={group.projectName ?? group.jobs[0].agentId} style={{ gap: 8 }}>
            {group.projectName ? <Text style={styles.project}>{group.projectName}</Text> : null}
            {group.jobs.map((job) => {
              const left = countdown(job.dueAt);
              const resumeText = left
                ? t("screen.resumesAtCountdown", { countdown: left, time: formatTime(job.dueAt) })
                : t("screen.resumesAt", { time: formatTime(job.dueAt) });
              return (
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
                            return t("screen.confirmSwitchAndReset", {
                              provider: job.provider,
                              time: formatTime(job.dueAt),
                            });
                          }
                          if (canSwitch) {
                            return t("screen.confirmSwitch", { provider: job.provider });
                          }
                          if (resetAhead) {
                            return t("screen.confirmResumeAt", {
                              provider: job.provider,
                              time: formatTime(job.dueAt),
                            });
                          }
                          return t("screen.confirmSend", { provider: job.provider });
                        })()
                      : `${job.provider}${job.cause === "connection" ? ` · ${t("screen.connectionFailed")}` : ""} · ${resumeText}${job.attempts > 0 ? ` · ${t("screen.attemptsSent", { count: job.attempts })}` : ""}`}
                  </Text>
                  <View style={styles.actions}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        job.kind === "confirm"
                          ? t("screen.confirmLabel", { name: sessionName(job) })
                          : t("screen.resumeNowLabel", { name: sessionName(job) })
                      }
                      style={[styles.button, styles.primary]}
                      onPress={() => sendNow.mutate(job.agentId)}
                    >
                      <Text style={styles.primaryText}>
                        {job.kind === "confirm" ? t("screen.confirm") : t("screen.resumeNow")}
                      </Text>
                    </Pressable>
                    {navigation?.openAgent ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("screen.openLabel", { name: sessionName(job) })}
                        style={styles.button}
                        onPress={() => navigation.openAgent?.({ agentId: job.agentId })}
                      >
                        <Text style={styles.buttonText}>{t("screen.open")}</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("screen.cancelLabel", { name: sessionName(job) })}
                      style={styles.button}
                      onPress={() => cancelJob.mutate(job)}
                    >
                      <Text style={styles.danger}>{t("screen.cancel")}</Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        ))
      )}

      {jobs.some((job) => job.kind === "handoff") ? (
        <Text style={styles.section}>{t("screen.handedOffSection")}</Text>
      ) : null}
      {jobs
        .filter((job) => job.kind === "handoff")
        .map((job) => (
          <View key={job.agentId} style={styles.card}>
            <Text style={styles.name}>{job.title ?? job.agentId.slice(0, 8)}</Text>
            <Text style={styles.detail}>
              {job.returnedAt
                ? job.reviewedAt
                  ? t("screen.reviewDoneArchiving")
                  : job.returnRetryAt
                    ? t("screen.reviewRetry")
                    : t("screen.reviewInProgress")
                : job.status === "pending"
                  ? job.handoffAgentId || Date.parse(job.dueAt) > Date.now() - 120_000
                    ? job.handoffReason === "manual"
                      ? t("screen.manualHandoffStarting")
                      : t("screen.startingReplacement", { provider: job.provider })
                    : t("screen.handoffInterrupted", { provider: job.provider })
                  : (() => {
                      const target = job.handoffTarget
                        ? t("screen.continuedOn", { target: job.handoffTarget })
                        : t("screen.continuedDefault");
                      if (job.handoffReason === "manual") {
                        return t("screen.manualHandoffActive", { target });
                      }
                      if (job.returnStoppedAt) {
                        return t("screen.ranOutReturnStopped", { provider: job.provider, target });
                      }
                      const cooling = coolingByProvider.get(job.provider);
                      let timing = "";
                      if (values?.reclaimAfterReset && job.returnRetryAt && Date.parse(job.returnRetryAt) > Date.now()) {
                        const left = countdown(job.returnRetryAt);
                        timing = left
                          ? t("screen.returnsAtCountdown", { countdown: left, time: formatTime(job.returnRetryAt) })
                          : t("screen.returnsAt", { time: formatTime(job.returnRetryAt) });
                      } else if (cooling) {
                        const left = countdown(cooling.resetAt);
                        timing = left
                          ? t("screen.freeAtCountdown", { countdown: left, time: formatTime(cooling.resetAt) })
                          : t("screen.freeAt", { time: formatTime(cooling.resetAt) });
                      }
                      return t("screen.ranOutActive", { provider: job.provider, target, timing });
                    })()}
            </Text>
            <View style={styles.actions}>
              {replacementIds.has(job.agentId) ||
              !job.handoffAgentId ||
              job.reviewedAt ||
              (job.returnedAt && !job.returnRetryAt) ? null : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("screen.returnLabel", { name: sessionName(job) })}
                  style={[styles.button, styles.primary]}
                  onPress={() => sendReturn.mutate(job.agentId)}
                >
                  <Text style={styles.primaryText}>{t("screen.returnBtn")}</Text>
                </Pressable>
              )}
              {navigation?.openAgent && job.handoffAgentId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("screen.openNewLabel", { name: sessionName(job) })}
                  style={styles.button}
                  onPress={() => navigation.openAgent?.({ agentId: job.handoffAgentId as string })}
                >
                  <Text style={styles.buttonText}>{t("screen.openNew")}</Text>
                </Pressable>
              ) : null}
              {navigation?.openAgent ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("screen.originalLabel", { name: sessionName(job) })}
                  style={styles.button}
                  onPress={() => navigation.openAgent?.({ agentId: job.agentId })}
                >
                  <Text style={styles.buttonText}>{t("screen.original")}</Text>
                </Pressable>
              ) : null}
              {replacementIds.has(job.agentId) ? null : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("screen.dismissLabel", { name: sessionName(job) })}
                  style={styles.button}
                  onPress={() => cancelJob.mutate({ agentId: job.agentId, kind: "handoff" })}
                >
                  <Text style={styles.danger}>{t("screen.dismiss")}</Text>
                </Pressable>
              )}
            </View>
          </View>
        ))}

      {history.length > 0 ? (
        <>
          <Text style={styles.section}>{t("screen.historySection")}</Text>
          {history.slice(0, 8).map((entry) => {
            const detail = localizeHistoryDetail(entry.detail, t);
            const content = (
              <>
                <View style={styles.rowText}>
                  <Text style={styles.name}>{entry.title ?? entry.agentId.slice(0, 8)}</Text>
                  <Text style={styles.detail}>
                    {outcomeLabels[entry.outcome]}
                    {detail ? ` · ${detail}` : ""}
                  </Text>
                </View>
                <Text style={styles.rowMeta}>{formatTime(entry.at)}</Text>
              </>
            );
            return navigation?.openAgent ? (
              <Pressable
                key={`${entry.agentId}-${entry.at}`}
                accessibilityRole="button"
                accessibilityLabel={t("screen.openLabel", { name: entry.title ?? entry.agentId.slice(0, 8) })}
                style={styles.row}
                onPress={() => navigation.openAgent?.({ agentId: entry.agentId })}
              >
                {content}
              </Pressable>
            ) : (
              <View key={`${entry.agentId}-${entry.at}`} style={styles.row}>
                {content}
              </View>
            );
          })}
        </>
      ) : null}

      {actionError ? <Text style={styles.danger}>{actionError}</Text> : null}
    </ScrollView>
  );
}
