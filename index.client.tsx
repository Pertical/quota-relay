import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Platform } from "react-native";
import { listRpc, waitingJobs } from "./shared/rpc";
import { RelayScreen, RELAY_LIST_KEY } from "./client/screen";
import { RelaySettingsScreen } from "./client/settings";
import { RELAY_ICON } from "./client/icon";

const SCREEN_ID = "quota-relay";
const TITLE = "Quota Relay";

/**
 * Poll quickly only while something is scheduled. The poll also hands the daemon a fresh SDK
 * handle after a restart, so it never stops entirely.
 */
const BUSY_POLL_MS = 15_000;
const IDLE_POLL_MS = 60_000;

function RelayItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const list = useRpc(listRpc);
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
      label={count > 0 ? `${TITLE} (${count} waiting)` : TITLE}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: TITLE, Component: RelayScreen });
  client.addSettingsScreen({ id: `${SCREEN_ID}-settings`, title: TITLE, icon: RELAY_ICON, Component: RelaySettingsScreen });
  const item = { id: SCREEN_ID, title: TITLE, Component: RelayItem };
  // Phones put footer items inside the sidebar's More sheet, which hides the waiting count. Header
  // items stay visible there, in the Plugins group.
  if (Platform.OS === "ios" || Platform.OS === "android") client.addSidebarHeaderItem(item);
  else client.addSidebarFooterItem(item);
  return () => {};
}
