import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { chainSchema } from "./handoff";

const schema = z.object({
  /** Turn automatic scheduling and sending on or off without uninstalling. */
  enabled: z.boolean().default(true),
  /**
   * When the running account runs out, continue the task on the next account in the chain
   * instead of waiting. Off by default: a handoff starts a new agent and spends its tokens.
   */
  autoSwitch: z.boolean().default(false),
  /** Ordered `provider` or `provider/model` entries, comma separated. */
  fallbackChain: chainSchema,
  /**
   * Choose the eligible account with the most quota left instead of the next in chain order.
   * Uses Paseo's usage sources; accounts with unknown usage keep chain order.
   */
  rebalance: z.boolean().default(false),
  /** How many accounts one task may visit. 1 means a single handoff. */
  maxHops: z.number().int().min(0).max(5).default(1),
  /** Extra instructions added to the handoff brief. */
  handoffNote: z.string().trim().max(2000).nullable().default(null),
  /**
   * Include the stopped agent's last message in the handoff brief. Off by default: the
   * replacement may run on another vendor, and that text can contain anything the agent saw.
   */
  handoffIncludeLastMessage: z.boolean().default(false),
  /**
   * Tell the new agent how to read the stopped agent's conversation in Paseo. Off by default for the
   * same reason: the whole conversation may then reach another vendor, without redaction.
   */
  handoffReadConversation: z.boolean().default(false),
  /**
   * Only move a task to an account whose usage report shows quota left. Off by default: many
   * providers and relays report nothing, and could then never take over.
   */
  requireKnownUsage: z.boolean().default(false),
  /**
   * When the stopped account's window resets, send the original session back to review the
   * replacement's work, then archive the replacement chain. Off by default: it spends the
   * original account's tokens and archives agents.
   */
  reclaimAfterReset: z.boolean().default(false),
  /**
   * Also continue an agent whose turn failed because the connection did. Off by default: it sends
   * prompts for a reason other than a usage limit.
   */
  resumeAfterDisconnect: z.boolean().default(false),
});

export type Settings = z.output<typeof schema>;

export const relaySettings = defineSettings({
  id: "quota-relay",
  scope: "host",
  version: 1,
  schema,
});

export const MAX_HOPS_LIMIT = 5;

export const DEFAULT_PROMPT =
  "Continue the unfinished work from where it stopped. " +
  "Don't redo finished work, interrupt anything still running, or restart what the user canceled.";

/** A dropped response can leave an edit or a command half done, so this one asks for a check first. */
export const RECONNECT_PROMPT =
  "The connection failed and cut off your last turn. First check what it already finished, such as " +
  "edited files and commands that ran. " +
  DEFAULT_PROMPT;
