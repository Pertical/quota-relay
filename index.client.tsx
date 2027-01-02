import type { PluginClientContext, PluginSidebarItemProps, PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { SidebarRow, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Platform } from "react-native";
import { formatCountdown, workspaceBadgeInfo } from "./client/format";
import { localizeError, relayMessages, useRelayI18n, type RelayTranslate } from "./client/i18n";
import { RELAY_ICON } from "./client/icon";
import { RelayScreen, RELAY_LIST_KEY } from "./client/screen";
import { RelaySettingsScreen } from "./client/settings";
import { handoffNowRpc, listRpc, updatesSubscription, waitingJobs } from "./shared/rpc";

const SCREEN_ID = "quota-relay";
const SETTINGS_ID = `${SCREEN_ID}-settings`;

/**
 * Poll quickly only while something is scheduled. The poll also hands the daemon a fresh SDK
 * handle after a restart, so it never stops entirely.
 */
const BUSY_POLL_MS = 15_000;
const IDLE_POLL_MS = 60_000;

function formatHandoffError(client: PluginClientContext, error: string | null): string {
  const fallback = error ?? "Could not hand off this session";
  if (typeof client.i18n?.t !== "function") return fallback;
  const t = ((key: string, options?: Record<string, unknown>) =>
    client.i18n.t(relayMessages, key as never, options as never)) as unknown as RelayTranslate;
  return localizeError(fallback, t) ?? fallback;
}

function RelayItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useRelayI18n();
  const list = useRpc(listRpc);
  const queryClient = useQueryClient();
  useSubscription(updatesSubscription, {}, () => {
    void queryClient.invalidateQueries({ queryKey: RELAY_LIST_KEY });
  });
  const data = useQuery({
    queryKey: RELAY_LIST_KEY,
    queryFn: () => list({}),
    refetchInterval: (query) =>
      query.state.data && waitingJobs(query.state.data.jobs).length > 0 ? BUSY_POLL_MS : IDLE_POLL_MS,
  });
  const count = data.data ? waitingJobs(data.data.jobs).length : 0;
  return (
    <SidebarRow
      icon={RELAY_ICON}
      label={count > 0 ? t("sidebar.waiting", { count }) : t("title")}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

function RelayWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const { t } = useRelayI18n();
  const list = useRpc(listRpc);
  const data = useQuery({
    queryKey: RELAY_LIST_KEY,
    queryFn: () => list({}),
    staleTime: 10_000,
  });
  const info = data.data ? workspaceBadgeInfo(data.data.jobs, workspaceId) : null;
  if (!info) return null;

  let label: string;
  if (info.kind === "confirm") {
    label = info.count > 1 ? t("badge.confirmCount", { count: info.count }) : t("badge.confirm");
  } else if (info.kind === "resume") {
    const countdown = formatCountdown(info.dueAt, {
      soon: t("countdown.soon"),
      minutes: (minutes) => t("countdown.minutes", { minutes }),
      hoursMinutes: (hours, minutes) => t("countdown.hoursMinutes", { hours, minutes }),
      hours: (hours) => t("countdown.hours", { hours }),
      daysHours: (days, hours) => t("countdown.daysHours", { days, hours }),
      days: (days) => t("countdown.days", { days }),
    });
    if (info.count > 1) {
      label = countdown
        ? t("badge.resumesCountIn", { count: info.count, countdown })
        : t("badge.resumesCount", { count: info.count });
    } else {
      label = countdown ? t("badge.resumesIn", { countdown }) : t("badge.resumesSoon");
    }
  } else if (info.kind === "reviewing") {
    label = t("badge.reviewing");
  } else {
    label =
      info.count > 1 || !info.provider
        ? t("badge.handoffCount", { count: info.count })
        : t("badge.handoff", { provider: info.provider });
  }
  return <WorkspaceRowBadge icon={RELAY_ICON} label={label} tone={info.tone} />;
}

export default function contribute(client: PluginClientContext) {
  const title = relayMessages.message("title");
  const stops: Array<(() => void) | undefined> = [];
  stops.push(client.addScreen({ id: SCREEN_ID, title, Component: RelayScreen }));
  stops.push(client.addSettingsScreen({ id: SETTINGS_ID, title, icon: RELAY_ICON, Component: RelaySettingsScreen }));
  const item = { id: SCREEN_ID, title, Component: RelayItem };
  // Phones put footer items inside the sidebar's More sheet, which hides the waiting count. Header
  // items stay visible there, in the Plugins group.
  if (Platform.OS === "ios" || Platform.OS === "android") stops.push(client.addSidebarHeaderItem(item));
  else stops.push(client.addSidebarFooterItem(item));

  stops.push(
    client.addWorkspaceRowBadgeItem?.({
      id: `${SCREEN_ID}-status`,
      title: relayMessages.message("badge.title"),
      icon: RELAY_ICON,
      Component: RelayWorkspaceBadge,
    }),
  );
  stops.push(
    client.addSlashCommand?.({
      name: "handoff",
      description: relayMessages.message("command.handoffDescription"),
      argumentHint: relayMessages.message("command.handoffHint"),
      context: "agent",
      async onSubmit(context) {
        const res = await context.rpc(handoffNowRpc, {
          agentId: context.agent.id,
          target: context.args.trim() || undefined,
        });
        if (!res.ok) throw new Error(formatHandoffError(client, res.error));
      },
    }),
  );
  stops.push(
    client.addCommandCenterItem?.({
      id: "open-quota-relay",
      title: relayMessages.message("command.openTitle"),
      icon: RELAY_ICON,
      context: "global",
      keywords: ["quota", "relay", "limit", "resume", "handoff"],
      onSelect(context) {
        context.openScreen({ screenId: SCREEN_ID });
      },
    }),
  );
  stops.push(
    client.addCommandCenterItem?.({
      id: "quota-relay-settings",
      title: relayMessages.message("command.settingsTitle"),
      icon: RELAY_ICON,
      context: "global",
      keywords: ["quota", "relay", "settings", "fallback"],
      onSelect(context) {
        context.openSettings(SETTINGS_ID);
      },
    }),
  );
  stops.push(
    client.addCommandCenterItem?.({
      id: "handoff-session",
      title: relayMessages.message("command.handoffTitle"),
      icon: RELAY_ICON,
      context: "agent",
      keywords: ["quota", "relay", "handoff", "switch", "account"],
      async onSelect(context) {
        const res = await context.rpc(handoffNowRpc, { agentId: context.agent.id });
        if (!res.ok) throw new Error(formatHandoffError(client, res.error));
      },
    }),
  );

  return () => {
    for (const stop of stops) {
      if (typeof stop === "function") stop();
    }
  };
}
