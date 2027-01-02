import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { ar } from "./locales/ar";
import { en } from "./locales/en";
import { es } from "./locales/es";
import { fr } from "./locales/fr";
import { ja } from "./locales/ja";
import { ko } from "./locales/ko";
import { ptBR } from "./locales/pt-BR";
import { ru } from "./locales/ru";
import { zhCN } from "./locales/zh-CN";

export const SUPPORTED_LOCALES = ["en", "zh-CN", "ja", "ko", "es", "fr", "pt-BR", "ru", "ar"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const isRtlLocale = (locale: string): boolean => /^ar(?:[-_]|$)/i.test(locale);
export const isCjkLocale = (locale: string): boolean => /^(?:zh|ja|ko)(?:[-_]|$)/i.test(locale);

export const relayMessages = defineTranslations({
  resources: {
    en,
    "zh-CN": zhCN,
    ja,
    ko,
    es,
    fr,
    "pt-BR": ptBR,
    ru,
    ar,
  },
});

export function useRelayI18n() {
  return useTranslation(relayMessages);
}

export type RelayTranslate = ReturnType<typeof useRelayI18n>["t"];

const SCOPE_KEYS = {
  session: "scope.session",
  weekly: "scope.weekly",
  daily: "scope.daily",
  model: "scope.model",
} as const;

export function localizeScope(scope: string | null | undefined, t: RelayTranslate): string | null {
  if (!scope || scope === "unknown") return null;
  const key = SCOPE_KEYS[scope as keyof typeof SCOPE_KEYS];
  return key ? t(key) : scope;
}

const ERROR_KEYS = {
  "The original session is already reviewing": "errors.alreadyReviewing",
  "The original session already reviewed the work": "errors.alreadyReviewed",
  "No replacement is recorded": "errors.noReplacement",
  "The original account is still out of quota": "errors.accountStillOut",
  "Could not read the original agent": "errors.readOriginalFailed",
  "The original agent is gone": "errors.originalGone",
  "The original agent is running": "errors.originalRunning",
  "The original session was used since the handoff": "errors.originalUsed",
  "Could not verify whether the original session was used": "errors.verifyOriginalFailed",
  "The handoff record changed": "errors.recordChanged",
  "Could not read the replacement": "errors.readReplacementFailed",
  "The replacement is still working": "errors.replacementWorking",
  "The replacement is gone": "errors.replacementGone",
  "Automatic resumes are off": "errors.resumesOff",
  "This session was handed off to another agent": "errors.alreadyHandedOffToOther",
  "Nothing is scheduled for this agent": "errors.nothingScheduled",
  "Could not read the agent": "errors.readAgentFailed",
  "The agent is gone": "errors.agentGone",
  "The agent is running": "errors.agentRunning",
  "You replied to this agent since the stop": "errors.userReplied",
  "Could not verify whether you replied to this agent": "errors.verifyReplyFailed",
  "A continue is already being sent": "errors.continueSending",
  "This session has no handoff record": "errors.noHandoffRecord",
  "Could not parse the target account": "errors.parseTargetFailed",
  "Wait for the current turn to finish before handing off": "errors.waitTurnFinish",
  "Background helper agents cannot be handed off": "errors.noBackgroundHandoff",
  "Sub-agents cannot be handed off": "errors.noSubagentHandoff",
  "This agent has no workspace": "errors.noWorkspace",
  "Could not determine the agent's provider": "errors.noProvider",
  "This session was already handed off": "errors.alreadyHandedOff",
  "A handoff is already in progress": "errors.handoffInProgress",
  "No other account with quota left is available": "errors.noEligibleAccount",
  "Could not hand off this session": "command.handoffFailed",
} as const;

export function localizeError(error: string | null | undefined, t: RelayTranslate): string | null {
  if (!error) return null;
  const key = ERROR_KEYS[error as keyof typeof ERROR_KEYS];
  if (key) return t(key);
  const sendMatch = /^Could not send \((.+)\)$/.exec(error);
  if (sendMatch) return t("errors.couldNotSend", { code: sendMatch[1] });
  return error;
}

const HISTORY_KEYS = {
  "the limit reset early": "history.resetEarly",
  "after a connection failure": "history.afterDisconnect",
  manual: "history.manual",
  "you cancelled it": "history.cancelledByUser",
  "the task moved to another agent": "history.taskMoved",
  "the agent was archived or deleted": "history.agentGone",
  "the user wrote to the agent after the stop": "history.userReplied",
  "resuming after connection failures was turned off": "history.reconnectOff",
  "the agent's recent messages could not be read": "history.messagesUnreadable",
  "replacement already archived": "history.replacementAlreadyArchived",
} as const;

export function localizeHistoryDetail(detail: string | null | undefined, t: RelayTranslate): string | null {
  if (!detail) return null;
  const key = HISTORY_KEYS[detail as keyof typeof HISTORY_KEYS];
  if (key) return t(key);
  const archived = /^(\d+) replacements? archived$/.exec(detail);
  if (archived) return t("history.replacementsArchived", { count: Number(archived[1]) });
  const gaveUpAttempts = /^(\d+) automatic continues? stopped again$/.exec(detail);
  if (gaveUpAttempts) return t("history.gaveUpAttempts", { count: Number(gaveUpAttempts[1]) });
  const gaveUpConn = /^the connection failed again after (\d+) continues?$/.exec(detail);
  if (gaveUpConn) return t("history.gaveUpConnection", { count: Number(gaveUpConn[1]) });
  const gaveUpSent = /^(\d+) continues? already sent$/.exec(detail);
  if (gaveUpSent) return t("history.gaveUpSent", { count: Number(gaveUpSent[1]) });
  const noId = /^(.+) \(no id\)$/.exec(detail);
  if (noId) return t("history.noId", { target: noId[1] });
  return detail;
}
